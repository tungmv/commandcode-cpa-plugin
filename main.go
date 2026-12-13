package main

/*
CLIProxyAPI quota provider plugin for Command Code (commandcode.ai) Go-plan keys.

Pure C ABI + JSON envelope, so it needs no dependency on the CLIProxyAPI module:
the host only exchanges bytes with us. Inference keeps flowing through the
openai-compatibility channel that already exists in config.yaml, into the
commandcode2api shim. That shim (shim/app.mjs) is embedded into this binary
and auto-started by the plugin, so no separate shim service has to run.

The compat auth's API key arrives in QuotaFetchRequest.Attributes["api_key"], so
the key is read from the credential itself and never duplicated in plugin config.

Build (on the target, x86_64):
  CGO_ENABLED=1 go build -buildmode=c-shared -o commandcode.so .
*/

/*
#include <stdint.h>
#include <stdlib.h>

typedef struct {
	void* ptr;
	size_t len;
} cliproxy_buffer;

typedef int (*cliproxy_host_call_fn)(void*, const char*, const uint8_t*, size_t, cliproxy_buffer*);
typedef void (*cliproxy_host_free_fn)(void*, size_t);

typedef struct {
	uint32_t abi_version;
	void* host_ctx;
	cliproxy_host_call_fn call;
	cliproxy_host_free_fn free_buffer;
} cliproxy_host_api;

typedef int (*cliproxy_plugin_call_fn)(char*, uint8_t*, size_t, cliproxy_buffer*);
typedef void (*cliproxy_plugin_free_fn)(void*, size_t);
typedef void (*cliproxy_plugin_shutdown_fn)(void);

typedef struct {
	uint32_t abi_version;
	cliproxy_plugin_call_fn call;
	cliproxy_plugin_free_fn free_buffer;
	cliproxy_plugin_shutdown_fn shutdown;
} cliproxy_plugin_api;

extern int cliproxyPluginCall(char*, uint8_t*, size_t, cliproxy_buffer*);
extern void cliproxyPluginFree(void*, size_t);
extern void cliproxyPluginShutdown(void);
*/
import "C"

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

// embeddedShim is the commandcode2api shim source (shim/app.mjs), embedded so
// the plugin is self-contained: when CPA loads the .so, the plugin starts the
// shim itself and no separate commandcode2api service has to be managed.

//go:embed shim/app.mjs
var embeddedShim []byte

var debugTrace = os.Getenv("COMMANDCODE_PLUGIN_DEBUG") == "1"

const (
	// Mirrors sdk/pluginabi: native export shape and the plugin.register JSON contract.
	abiVersion    uint32 = 1
	schemaVersion uint32 = 10

	// The provider key CPA synthesizes for an openai-compatibility entry named
	// "commandcode" is util.OpenAICompatibleProviderKey(name) = "openai-compatible-" + lower(name).
	// Declaring it under supported_providers is what binds this quota card to that credential.
	// A custom compat channel name is also declared below via the config prefix.
	pluginID      = "commandcode"
	defaultPrefix = pluginID
	defaultBase   = "https://api.commandcode.ai"
	defaultClient = "0.52.1"
)

// Method names from sdk/pluginabi/types.go.
const (
	mRegister     = "plugin.register"
	mQuiesce      = "plugin.quiesce"
	mReconfigure  = "plugin.reconfigure"
	mShutdown     = "plugin.shutdown"
	mQuotaIdent   = "quota.identifier"
	mQuotaDesc    = "quota.describe"
	mQuotaFetch   = "quota.fetch"
	mQuotaReset   = "quota.reset"
	mAuthIdent    = "auth.identifier"
	mAuthParse    = "auth.parse"
	mAuthLogin    = "auth.login.start"
	mAuthPoll     = "auth.login.poll"
	mAuthRefresh  = "auth.refresh"
	mModelStatic  = "model.static"
	mModelForAuth = "model.for_auth"
)

var (
	baseURL     atomic.Value // string
	cliVer      atomic.Value // string
	modelPrefix atomic.Value // string
	shimEnvFile atomic.Value // string
	shimNode    atomic.Value // string
	shimAccts   atomic.Value // string
	shutdownF   atomic.Bool

	shimMu  sync.Mutex
	shimCmd *exec.Cmd
)

func cfgString(store *atomic.Value, def string) string {
	if v, ok := store.Load().(string); ok && strings.TrimSpace(v) != "" {
		return v
	}
	return def
}

// cfgPrefix is the model namespace this plugin's credentials expose. CPA adds it
// to every model ID (and strips it again before sending upstream), so setting a
// distinct prefix per deployment is what makes two otherwise identical shims
// routable side by side.
func cfgPrefix() string {
	return cfgString(&modelPrefix, defaultPrefix)
}

func init() {
	baseURL.Store(defaultBase)
	cliVer.Store(defaultClient)
	modelPrefix.Store(defaultPrefix)
	shimEnvFile.Store("")
	shimNode.Store("")
	shimAccts.Store("")
}

// ---- ABI types (mirrors sdk/pluginapi JSON) -------------------------------

type envelope struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *envelopeErr    `json:"error,omitempty"`
}

type envelopeErr struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type metadata struct {
	Name             string `json:"Name"`
	Version          string `json:"Version"`
	Author           string `json:"Author"`
	GitHubRepository string `json:"GitHubRepository"`
}

type capabilities struct {
	ModelProvider bool `json:"model_provider"`
	QuotaProvider bool `json:"quota_provider"`
	AuthProvider  bool `json:"auth_provider"`
}

type registration struct {
	SchemaVersion uint32       `json:"schema_version"`
	Metadata      metadata     `json:"metadata"`
	Capabilities  capabilities `json:"capabilities"`
}

type authData struct {
	Provider   string            `json:"provider"`
	ID         string            `json:"id,omitempty"`
	FileName   string            `json:"file_name,omitempty"`
	Label      string            `json:"label,omitempty"`
	Prefix     string            `json:"prefix,omitempty"`
	Metadata   map[string]any    `json:"metadata,omitempty"`
	Attributes map[string]string `json:"attributes,omitempty"`
}

// CPA marshals AuthParseRequest with Go field names (no json tags upstream), so the
// wire uses PascalCase. Accept both spellings so a future tag change can't break it.
type authParseRequest struct {
	ProviderKey string `json:"ProviderKey"`
	Provider    string `json:"Provider"`
	Path        string `json:"Path"`
	FileName    string `json:"FileName"`
	RawJSON     []byte `json:"RawJSON"`
}

type authParseResponse struct {
	Handled bool     `json:"handled"`
	Auth    authData `json:"auth"`
}

// An auth file may carry several accounts; each becomes its own credential so
// CPA can route and show quota per subscription.
type authParseMultiResponse struct {
	Handled bool       `json:"handled"`
	Auths   []authData `json:"auths"`
}

const defaultBaseURL = "http://127.0.0.1:18611/v1"

type identifierResponse struct {
	Identifier string `json:"identifier"`
}

type describeResponse struct {
	SupportedProviders []string `json:"supported_providers,omitempty"`
	DisplayName        string   `json:"display_name,omitempty"`
	SupportsReset      bool     `json:"supports_reset,omitempty"`
}

type fetchRequest struct {
	AuthIndex   string            `json:"auth_index"`
	AuthID      string            `json:"auth_id"`
	Provider    string            `json:"provider"`
	Metadata    map[string]any    `json:"metadata"`
	Attributes  map[string]string `json:"attributes"`
	StorageJSON []byte            `json:"storage_json"`
}

type subscription struct {
	Plan     string `json:"plan,omitempty"`
	TierName string `json:"tierName,omitempty"`
}

type bucket struct {
	Window            string  `json:"window,omitempty"`
	RemainingFraction float64 `json:"remainingFraction"`
	ResetTime         string  `json:"resetTime,omitempty"`
	Description       string  `json:"description,omitempty"`
}

type group struct {
	DisplayName string   `json:"displayName,omitempty"`
	Buckets     []bucket `json:"buckets,omitempty"`
}

type metric struct {
	Key      string  `json:"key"`
	Label    string  `json:"label"`
	Value    float64 `json:"value"`
	Unit     string  `json:"unit,omitempty"`
	Format   string  `json:"format,omitempty"`
	Currency string  `json:"currency,omitempty"`
}

type fetchResponse struct {
	Subscription       *subscription `json:"subscription,omitempty"`
	Summary            []metric      `json:"summary,omitempty"`
	ServerTimeOffsetMs int64         `json:"serverTimeOffsetMs,omitempty"`
	Groups             []group       `json:"groups,omitempty"`
}

// ---- commandcode2api /v1/quota shape --------------------------------------

type quotaWindow struct {
	Used      float64 `json:"used"`
	Cap       float64 `json:"cap"`
	Remaining float64 `json:"remaining"`
	ResetsAt  string  `json:"resets_at"`
	Exceeded  bool    `json:"exceeded"`
}

type quotaEnvelope struct {
	Credits struct {
		Available float64 `json:"available"`
		Monthly   float64 `json:"monthly"`
	} `json:"credits"`
	Windows struct {
		FiveHour *quotaWindow `json:"five_hour"`
		Weekly   *quotaWindow `json:"weekly"`
	} `json:"windows"`
	Period struct {
		Requests  int64   `json:"requests"`
		TokensIn  int64   `json:"tokens_in"`
		TokensOut int64   `json:"tokens_out"`
		UsdCost   float64 `json:"usd_market_cost"`
	} `json:"period"`
}

// staticCatalog is served when the embedded shim cannot answer (first load before
// the shim is up, or the shim is externally managed and unreachable). The live
// roster comes from the shim's /v1/models, which refreshes itself from Command
// Code's own client catalog — so this list only has to be a sane floor, not
// kept in step with every model release.
type modelEntry struct {
	name  string
	alias string
	ctx   int64
	max   int64
	input []string
}

var staticCatalog = []modelEntry{
	{"deepseek/deepseek-v4.1-flash", "deepseek-v4.1-flash", 1000000, 131072, []string{"text"}},
	{"deepseek/deepseek-v4.1-flash-fast", "deepseek-v4.1-flash-fast", 1000000, 131072, []string{"text"}},
	{"deepseek/deepseek-v4.1-flash-ultrafast", "deepseek-v4.1-flash-ultrafast", 1048576, 131072, []string{"text"}},
	{"deepseek/deepseek-v4-pro", "deepseek-v4-pro", 1000000, 131072, []string{"text"}},
	{"deepseek/deepseek-v4-flash", "deepseek-v4-flash", 1000000, 131072, []string{"text"}},
	{"moonshotai/Kimi-K3", "kimi-k3", 1000000, 65536, []string{"text", "image"}},
	{"moonshotai/Kimi-K2.7-Code", "kimi-k2.7-code", 256000, 65536, []string{"text", "image"}},
	{"moonshotai/Kimi-K2.7-Code-Highspeed", "kimi-k2.7-code-highspeed", 262000, 65536, []string{"text", "image"}},
	{"moonshotai/Kimi-K2.6", "kimi-k2.6", 256000, 65536, []string{"text", "image"}},
	{"moonshotai/Kimi-K2.5", "kimi-k2.5", 256000, 65536, []string{"text", "image"}},
	{"zai-org/GLM-5.2", "glm-5.2", 1000000, 131072, []string{"text"}},
	{"zai-org/GLM-5.2-Fast", "glm-5.2-fast", 1000000, 65536, []string{"text"}},
	{"zai-org/GLM-5.1", "glm-5.1", 200000, 32768, []string{"text"}},
	{"zai-org/GLM-5", "glm-5", 200000, 32768, []string{"text"}},
	{"MiniMaxAI/MiniMax-M3", "minimax-m3", 1000000, 131072, []string{"text", "image"}},
	{"MiniMaxAI/MiniMax-M2.7", "minimax-m2.7", 200000, 65536, []string{"text"}},
	{"MiniMaxAI/MiniMax-M2.5", "minimax-m2.5", 200000, 65536, []string{"text"}},
	{"xiaomi/mimo-v2.5-pro", "mimo-v2.5-pro", 1000000, 131072, []string{"text"}},
	{"xiaomi/mimo-v2.5", "mimo-v2.5", 1000000, 131072, []string{"text"}},
	{"Qwen/Qwen3.7-Max", "qwen3.7-max", 1000000, 131072, []string{"text"}},
	{"Qwen/Qwen3.7-Plus", "qwen3.7-plus", 1000000, 131072, []string{"text", "image"}},
	{"Qwen/Qwen3.6-Max-Preview", "qwen3.6-max-preview", 200000, 32768, []string{"text"}},
	{"Qwen/Qwen3.6-Plus", "qwen3.6-plus", 200000, 32768, []string{"text"}},
	{"stepfun/Step-3.7-Flash", "step-3.7-flash", 256000, 65536, []string{"text", "image"}},
	{"stepfun/Step-3.5-Flash", "step-3.5-flash", 1000000, 131072, []string{"text"}},
	{"tencent/Hy3", "hy3", 262144, 65536, []string{"text"}},
	{"nvidia/nemotron-3-ultra-550b-a55b", "nemotron-3-ultra", 1000000, 131072, []string{"text"}},
	{"thinkingmachines/inkling", "inkling", 256000, 65536, []string{"text", "image"}},
	{"meta/muse-ember", "muse-ember", 1048576, 65536, []string{"text", "image"}},
	{"meta/muse-ember-1.1", "muse-ember-1.1", 1048576, 65536, []string{"text", "image"}},
	{"meta/muse-ember-1.1:free", "muse-ember-1.1:free", 1048576, 65536, []string{"text", "image"}},
	{"stealth/glyph-cluster:free", "glyph", 262144, 65536, []string{"text"}},
	{"stealth/tinsel-alpha:free", "tinsel", 1048576, 65536, []string{"text", "image"}},
	{"stealth/crux-alpha:free", "crux", 1048576, 65536, []string{"text", "image"}},
}

// configuredProviders returns the distinct compat provider keys and model
// prefixes this deployment claims. Keeping both in one list means the plugin
// config has a single `prefix` value governing routing and quota binding.
func configuredProviders() []string {
	seen := map[string]bool{}
	out := []string{}
	add := func(prefix string) {
		prefix = strings.ToLower(strings.TrimSpace(prefix))
		if prefix == "" {
			return
		}
		provider := "openai-compatible-" + prefix
		if !seen[provider] {
			seen[provider] = true
			out = append(out, provider)
		}
	}
	add(pluginID)
	add(cfgPrefix())
	return out
}

// supportedProviders declares every provider key whose credentials this quota
// plugin claims, including the bare plugin ID so the quota card still works
// when queried directly by plugin name.
func supportedProviders() []string {
	return append(configuredProviders(), pluginID)
}

// ---- Plugin entry points --------------------------------------------------

func main() {}

//export cliproxy_plugin_init
func cliproxy_plugin_init(host *C.cliproxy_host_api, plugin *C.cliproxy_plugin_api) C.int {
	if plugin == nil {
		return 1
	}
	plugin.abi_version = C.uint32_t(abiVersion)
	plugin.call = C.cliproxy_plugin_call_fn(C.cliproxyPluginCall)
	plugin.free_buffer = C.cliproxy_plugin_free_fn(C.cliproxyPluginFree)
	plugin.shutdown = C.cliproxy_plugin_shutdown_fn(C.cliproxyPluginShutdown)
	return 0
}

//export cliproxyPluginCall
func cliproxyPluginCall(method *C.char, request *C.uint8_t, requestLen C.size_t, response *C.cliproxy_buffer) C.int {
	if response != nil {
		response.ptr = nil
		response.len = 0
	}
	if method == nil {
		writeResponse(response, errorEnvelope("invalid_method", "method is required"))
		return 1
	}
	var raw []byte
	if request != nil && requestLen > 0 {
		raw = C.GoBytes(unsafe.Pointer(request), C.int(requestLen))
	}
	out, errHandle := handleMethod(C.GoString(method), raw)
	if debugTrace {
		// Opt-in tracing: shows exactly which RPCs the host drives and with what.
		func() {
			const maxShow = 700
			req := string(raw)
			if len(req) > maxShow {
				req = req[:maxShow] + "…"
			}
			resp := string(out)
			if len(resp) > 300 {
				resp = resp[:300] + "…"
			}
			fmt.Fprintf(os.Stderr, "[commandcode plugin] %s req=%dB resp=%dB err=%v\n  REQ: %s\n  RESP: %s\n", C.GoString(method), len(raw), len(out), errHandle, req, resp)
		}()
	}
	if errHandle != nil {
		writeResponse(response, errorEnvelope("plugin_error", errHandle.Error()))
		return 1
	}
	writeResponse(response, out)
	return 0
}

//export cliproxyPluginFree
func cliproxyPluginFree(ptr unsafe.Pointer, length C.size_t) {
	if ptr != nil {
		C.free(ptr)
	}
}

//export cliproxyPluginShutdown
func cliproxyPluginShutdown() {
	shutdownF.Store(true)
	stopShim()
}

func handleMethod(method string, request []byte) ([]byte, error) {
	switch method {
	case mRegister, mReconfigure:
		// Plugin config may override the upstream base URL / CLI version.
		base, ver, prefix, shimEnv, shimNodePath, shimAccounts := parseConfig(request)
		if base != "" {
			baseURL.Store(base)
		}
		if ver != "" {
			cliVer.Store(ver)
		}
		if prefix != "" {
			modelPrefix.Store(prefix)
		}
		if shimEnv != "" {
			shimEnvFile.Store(shimEnv)
		}
		if shimNodePath != "" {
			shimNode.Store(shimNodePath)
		}
		if shimAccounts != "" {
			shimAccts.Store(shimAccounts)
		}
		go ensureShim(false)
		return okEnvelope(registration{
			SchemaVersion: schemaVersion,
			Metadata: metadata{
				Name:             pluginID,
				Version:          "1.0.0",
				Author:           "tungmv",
				GitHubRepository: "https://github.com/tungmv/commandcode-cpa-plugin",
			},
			Capabilities: capabilities{ModelProvider: true, QuotaProvider: true, AuthProvider: true},
		})
	case mQuiesce:
		return okEnvelope(map[string]any{})
	case mShutdown:
		stopShim()
		return okEnvelope(map[string]any{})
	case mQuotaIdent:
		return okEnvelope(identifierResponse{Identifier: pluginID})
	case mAuthIdent:
		return okEnvelope(identifierResponse{Identifier: pluginID})
	case mAuthParse:
		return parseAuth(request)
	case mModelStatic, mModelForAuth:
		return modelsResponse(), nil
	case mAuthLogin, mAuthPoll, mAuthRefresh:
		return errorEnvelope("unsupported", "no interactive login needed; drop a credential file into the auth dir"), nil
	case mQuotaDesc:
		return okEnvelope(describeResponse{
			SupportedProviders: supportedProviders(),
			DisplayName:        "Command Code",
			SupportsReset:      false,
		})
	case mQuotaFetch:
		return fetchQuota(request)
	case mQuotaReset:
		return errorEnvelope("unsupported", "Command Code does not support quota reset"), nil
	default:
		return errorEnvelope("unknown_method", "unknown method: "+method), nil
	}
}

// plugin.register and plugin.reconfigure send {"config_yaml": <bytes>, ...},
// where the YAML subtree arrives base64-encoded because it is a []byte field.
// Older callers (and the local ABI harness) may send raw YAML instead, so both
// shapes are accepted.
func parseConfig(raw []byte) (base, ver, prefix, shimEnv, shimNodePath, shimAccounts string) {
	var doc struct {
		ConfigYAML   []byte `json:"config_yaml"`
		BaseURL      string `json:"base_url"`
		BaseURLCam   string `json:"baseUrl"`
		CLIVersion   string `json:"cli_version"`
		Version      string `json:"version"`
		Prefix       string `json:"prefix"`
		ShimEnvFile  string `json:"shim_env_file"`
		ShimNodePath string `json:"node_path"`
		Accounts     string `json:"accounts"`
	}
	trimmed := bytes.TrimSpace(raw)
	// config_yaml is YAML, so a JSON decode of the scalars usually fails; that is
	// fine. Only treat the payload as YAML when it does not look like JSON.
	if len(trimmed) > 0 {
		_ = json.Unmarshal(trimmed, &doc)
	}
	cfgYAML := doc.ConfigYAML
	if len(bytes.TrimSpace(cfgYAML)) == 0 && len(trimmed) > 0 && trimmed[0] != '{' {
		cfgYAML = trimmed
	}
	base = strings.TrimRight(strings.TrimSpace(firstNonEmpty(doc.BaseURL, doc.BaseURLCam, yamlScalar(cfgYAML, "base_url", "baseUrl"))), "/")
	ver = strings.TrimSpace(firstNonEmpty(doc.CLIVersion, doc.Version, yamlScalar(cfgYAML, "cli_version", "version")))
	prefix = strings.TrimSpace(firstNonEmpty(doc.Prefix, yamlScalar(cfgYAML, "prefix", "model_prefix", "modelPrefix")))
	shimEnv = strings.TrimSpace(firstNonEmpty(doc.ShimEnvFile, yamlScalar(cfgYAML, "shim_env_file", "shimEnvFile", "env_file")))
	shimNodePath = strings.TrimSpace(firstNonEmpty(doc.ShimNodePath, yamlScalar(cfgYAML, "node_path", "nodePath", "shim_node", "node")))
	shimAccounts = strings.TrimSpace(firstNonEmpty(doc.Accounts, yamlScalar(cfgYAML, "accounts", "shim_accounts", "shimAccounts")))
	return base, ver, prefix, shimEnv, shimNodePath, shimAccounts
}

// yamlScalar reads a top-level `key: value` from the plugin config subtree.
// CPA sends YAML (not JSON) in config_yaml, so the JSON fallback above alone
// would silently ignore every override.
func yamlScalar(raw []byte, keys ...string) string {
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		i := strings.Index(line, ":")
		if i < 0 {
			continue
		}
		key := strings.TrimSpace(line[:i])
		for _, want := range keys {
			if !strings.EqualFold(key, want) {
				continue
			}
			value := strings.TrimSpace(line[i+1:])
			if c := strings.Index(value, " #"); c >= 0 {
				value = strings.TrimSpace(value[:c])
			}
			value = strings.Trim(value, "\"'")
			if value != "" {
				return value
			}
		}
	}
	return ""
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// ---- Embedded commandcode2api shim ---------------------------------------
//
// The plugin embeds the shim (shim/app.mjs) and starts it as a child process
// when CPA loads the plugin (and lazily on quota fetch), so deploying the
// plugin is enough: no separate commandcode2api systemd service has to run.
// If a shim is already healthy on the configured port (e.g. an externally
// managed one), the plugin leaves it alone. Set COMMANDCODE_SHIM_AUTOSTART=0
// to opt out entirely, COMMANDCODE_SHIM_ENV_FILE / COMMANDCODE_NODE to point
// at a specific .env file / node binary; the plugin config keys shim_env_file
// and node_path do the same.

func shimLogf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "[commandcode plugin] shim: "+format+"\n", args...)
}

func parseEnvFile(path string) map[string]string {
	out := map[string]string{}
	data, err := os.ReadFile(path)
	if err != nil {
		return out
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		line = strings.TrimPrefix(line, "export ")
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		i := strings.Index(line, "=")
		if i <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:i])
		value := strings.TrimSpace(line[i+1:])
		value = strings.Trim(value, "\"'")
		out[key] = value
	}
	return out
}

func findShimEnvFile() string {
	candidates := []string{
		cfgString(&shimEnvFile, ""),
		os.Getenv("COMMANDCODE_SHIM_ENV_FILE"),
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		candidates = append(candidates, filepath.Join(home, "apps", "commandcode2api", ".env"))
	}
	if cwd, err := os.Getwd(); err == nil && cwd != "" {
		candidates = append(candidates, filepath.Join(cwd, "apps", "commandcode2api", ".env"))
	}
	for _, c := range candidates {
		if c == "" {
			continue
		}
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return c
		}
	}
	return ""
}

// shimTarget resolves the loopback host/port the shim should be on, honouring
// COMMANDCODE_SHIM_PORT and the .env PORT/HOST when present.
func shimTarget(envMap map[string]string) (host, port string) {
	host = strings.TrimSpace(envMap["HOST"])
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	port = strings.TrimSpace(firstNonEmpty(os.Getenv("COMMANDCODE_SHIM_PORT"), envMap["PORT"]))
	if port == "" {
		port = "18611"
	}
	return host, port
}

func shimHealthy(host, port string) bool {
	client := &http.Client{Timeout: 800 * time.Millisecond}
	res, err := client.Get("http://" + host + ":" + port + "/health")
	if err != nil {
		return false
	}
	defer func() { _, _ = io.Copy(io.Discard, res.Body); _ = res.Body.Close() }()
	return res.StatusCode == http.StatusOK
}

func extractShim() (string, error) {
	dir, err := os.UserCacheDir()
	if err != nil || dir == "" {
		dir = os.TempDir()
	}
	dir = filepath.Join(dir, "cliproxy-commandcode-shim")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	path := filepath.Join(dir, "app.mjs")
	if existing, err := os.ReadFile(path); err == nil && bytes.Equal(existing, embeddedShim) {
		return path, nil
	}
	if err := os.WriteFile(path, embeddedShim, 0o600); err != nil {
		return "", err
	}
	return path, nil
}

func ensureShim(wait bool) {
	if os.Getenv("COMMANDCODE_SHIM_AUTOSTART") == "0" {
		return
	}
	shimMu.Lock()
	defer shimMu.Unlock()
	if shimCmd != nil {
		return
	}
	envMap := map[string]string{}
	envFile := findShimEnvFile()
	if envFile != "" {
		envMap = parseEnvFile(envFile)
	}
	host, port := shimTarget(envMap)
	if shimHealthy(host, port) {
		return // an externally managed shim already serves this port
	}
	script, errExtract := extractShim()
	if errExtract != nil {
		shimLogf("extract failed: %v", errExtract)
		return
	}
	node := firstNonEmpty(cfgString(&shimNode, ""), os.Getenv("COMMANDCODE_NODE"))
	if node == "" {
		if p, errLook := exec.LookPath("node"); errLook == nil {
			node = p
		} else {
			node = "/usr/bin/node"
		}
	}
	// Child env: inherit ours, overlay the .env file (it stays the source of
	// truth for accounts), and pin PORT when it came from the environment.
	env := map[string]string{}
	for _, kv := range os.Environ() {
		if i := strings.Index(kv, "="); i > 0 {
			env[kv[:i]] = kv[i+1:]
		}
	}
	for k, v := range envMap {
		env[k] = v
	}
	// Plugin config beats the .env file, so one config.yaml entry owns the account
	// list: no separate shim .env or systemd unit has to exist.
	if accts := cfgString(&shimAccts, ""); accts != "" {
		env["COMMANDCODE_ACCOUNTS"] = accts
	}
	if p := os.Getenv("COMMANDCODE_SHIM_PORT"); p != "" {
		env["PORT"] = p
	}
	envList := make([]string, 0, len(env))
	for k, v := range env {
		envList = append(envList, k+"="+v)
	}
	cmd := exec.Command(node, script)
	cmd.Env = envList
	if envFile != "" {
		cmd.Dir = filepath.Dir(envFile)
	}
	cmd.Stdout = os.Stderr
	cmd.Stderr = os.Stderr
	// Die with CPA instead of lingering as an orphan if the host exits hard.
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGTERM}
	if errStart := cmd.Start(); errStart != nil {
		shimLogf("start failed (node=%s): %v", node, errStart)
		return
	}
	shimCmd = cmd
	shimLogf("started pid=%d node=%s script=%s port=%s", cmd.Process.Pid, node, script, port)
	go func(c *exec.Cmd) {
		errWait := c.Wait()
		shimMu.Lock()
		if shimCmd == c {
			shimCmd = nil
		}
		shimMu.Unlock()
		shimLogf("exited pid=%d err=%v", c.Process.Pid, errWait)
	}(cmd)
	if wait {
		for waited := 0; waited < 5000; waited += 200 {
			if shutdownF.Load() {
				break
			}
			if shimHealthy(host, port) {
				return
			}
			time.Sleep(200 * time.Millisecond)
		}
	}
}

func stopShim() {
	shimMu.Lock()
	cmd := shimCmd
	shimMu.Unlock()
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Signal(syscall.SIGTERM)
	}
}

// ---- Quota fetch ----------------------------------------------------------

// A tiny real auth file lets the quota dashboard list these credentials: CPA's
// /v8/management/credentials endpoint enumerates auth *files*, and config-based
// openai-compatibility keys are runtime-only so they never appear there. The
// file is inert for inference (the compat channel still serves models); it only
// carries the shim base URL + per-account tokens so each quota card finds its data.
//
// Single account:
//
//	{"type":"commandcode", "base_url":"http://127.0.0.1:18611/v1",
//	 "api_key":"cc_main", "label":"Command Code"}
//
// Several accounts, each becoming its own credential:
//
//	{"type":"commandcode", "base_url":"http://127.0.0.1:18611/v1",
//	 "accounts":[{"name":"main","api_key":"cc_main"},
//	             {"name":"backup","api_key":"cc_backup"}]}
func parseAuth(request []byte) ([]byte, error) {
	var req authParseRequest
	if len(request) == 0 {
		return okEnvelope(authParseResponse{})
	}
	_ = json.Unmarshal(request, &req)
	providers := configuredProviders()
	requested := strings.ToLower(strings.TrimSpace(firstNonEmpty(req.ProviderKey, req.Provider)))
	matched := requested == pluginID
	for _, provider := range providers {
		if requested == provider {
			matched = true
			break
		}
	}
	if !matched {
		return okEnvelope(authParseResponse{})
	}

	var doc struct {
		Type     string `json:"type"`
		BaseURL  string `json:"base_url"`
		APIKey   string `json:"api_key"`
		Label    string `json:"label"`
		Accounts []struct {
			Name   string `json:"name"`
			APIKey string `json:"api_key"`
			Label  string `json:"label"`
		} `json:"accounts"`
	}
	if errJSON := json.Unmarshal(req.RawJSON, &doc); errJSON != nil {
		return errorEnvelope("invalid_auth_file", errJSON.Error()), nil
	}
	base := firstNonEmpty(doc.BaseURL, defaultBaseURL)

	build := func(name, token, label, id, fileName string) authData {
		return authData{
			Provider: pluginID,
			ID:       id,
			FileName: fileName,
			Label:    firstNonEmpty(label, name, "Command Code"),
			Prefix:   cfgPrefix(),
			Attributes: map[string]string{
				"path":         req.Path,
				"source":       req.Path,
				"base_url":     base,
				"api_key":      token,
				"account":      name,
				"runtime_only": "true",
			},
			Metadata: map[string]any{
				"type":  pluginID,
				"email": firstNonEmpty(label, name, "Command Code Go plan"),
			},
		}
	}

	// Multi-account file: one credential per declared account.
	if len(doc.Accounts) > 0 {
		out := make([]authData, 0, len(doc.Accounts))
		for i, acct := range doc.Accounts {
			name := firstNonEmpty(acct.Name, "account"+itoa(i+1))
			out = append(out, build(
				name,
				firstNonEmpty(acct.APIKey, "cc_"+name),
				firstNonEmpty(acct.Label, "Command Code "+name),
				req.Path+"#"+name,
				name+".json",
			))
		}
		return okEnvelope(authParseMultiResponse{Handled: true, Auths: out})
	}

	// Single-account file keeps working unchanged.
	name := firstNonEmpty(doc.Label, "default")
	return okEnvelope(authParseResponse{Handled: true, Auth: build(name, doc.APIKey, doc.Label, req.Path, req.FileName)})
}

// catalogRoster is the list CPA publishes: the shim's live /v1/models roster when
// it answers, otherwise staticCatalog. One fetch per call is cheap (loopback) and
// keeps the plugin free of a second roster to maintain.
func catalogRoster() []modelEntry {
	host, port := shimTarget(parseEnvFile(findShimEnvFile()))
	doc, err := getJSON[struct {
		Data []struct {
			ID              string   `json:"id"`
			Name            string   `json:"name"`
			ContextLength   int64    `json:"context_length"`
			MaxCompletion   int64    `json:"max_completion_tokens"`
			InputModalities []string `json:"input_modalities"`
		} `json:"data"`
	}]("http://"+host+":"+port+"/v1/models", "")
	if err != nil || len(doc.Data) == 0 {
		return staticCatalog
	}
	out := make([]modelEntry, 0, len(doc.Data))
	for _, m := range doc.Data {
		out = append(out, modelEntry{
			name:  firstNonEmpty(m.Name, m.ID),
			alias: m.ID,
			ctx:   m.ContextLength,
			max:   m.MaxCompletion,
			input: m.InputModalities,
		})
	}
	return out
}

// Advertise the shared roster so routing and model lists stay identical for
// every account; the shim serves the same catalog regardless of which key is
// used, only the credit balance differs.
func modelsResponse() []byte {
	roster := catalogRoster()
	models := make([]map[string]any, 0, len(roster))
	for _, m := range roster {
		models = append(models, map[string]any{
			"ID":                       m.alias,
			"Object":                   "model",
			"OwnedBy":                  "command-code",
			"Name":                     m.name,
			"ContextLength":            m.ctx,
			"MaxCompletionTokens":      m.max,
			"SupportedInputModalities": m.input,
		})
	}
	// Static models are published under every compat provider key this
	// deployment claims. CPA applies auth.Prefix itself, so IDs stay bare.
	providers := configuredProviders()
	registrations := make([]map[string]any, 0, len(providers))
	for _, provider := range providers {
		registrations = append(registrations, map[string]any{
			"provider": provider,
			"models":   models,
		})
	}
	raw, _ := okEnvelope(map[string]any{
		"Provider":      pluginID,
		"Models":        models,
		"Registrations": registrations,
	})
	return raw
}

func fetchQuota(request []byte) ([]byte, error) {
	var req fetchRequest
	if len(request) > 0 {
		_ = json.Unmarshal(request, &req)
	}
	// The embedded shim may not be up yet if quota is fetched before the
	// register-time spawn finished; bring it up (or reuse the healthy
	// externally managed one) so the quota call below does not race it.
	ensureShim(true)
	// The quota card comes from the local commandcode2api shim, not from CommandCode
	// directly: the shim is the only component holding the real user_... key. The
	// credential's api_key attribute is just the loopback token CPA uses to reach the
	// shim, so dialling CommandCode with it returns 401.
	//
	// attrs["base_url"] is the compat channel URL, e.g. http://127.0.0.1:18611/v1;
	// quota is served one level up at /v1/quota.
	// The host forwards the raw auth file as StorageJSON, and only exposes a
	// subset of the parsed attributes in the list endpoint. Read the file first.
	var doc struct {
		BaseURL string `json:"base_url"`
		APIKey  string `json:"api_key"`
	}
	if len(req.StorageJSON) > 0 {
		_ = json.Unmarshal(req.StorageJSON, &doc)
	}
	base := strings.TrimSpace(firstNonEmpty(doc.BaseURL, req.Attributes["base_url"]))
	token := strings.TrimSpace(firstNonEmpty(doc.APIKey, req.Attributes["api_key"]))
	base = strings.TrimSuffix(strings.TrimRight(base, "/"), "/v1")
	if base == "" {
		return errorEnvelope("no_credential", "base_url not present on credential"), nil
	}

	q, errQ := getJSON[quotaEnvelope](base+"/v1/quota", token)
	if errQ != nil {
		return errorEnvelope("upstream_error", errQ.Error()), nil
	}

	buckets := make([]bucket, 0, 2)
	appendBucket(&buckets, "5h", q.Windows.FiveHour)
	appendBucket(&buckets, "weekly", q.Windows.Weekly)

	resp := fetchResponse{
		Subscription: &subscription{Plan: "go", TierName: "Command Code Go"},
		Summary: []metric{
			{Key: "credits_available", Label: "Credits available", Value: round4(q.Credits.Available), Unit: "credits", Format: "number"},
		},
		Groups: []group{{DisplayName: "Go plan limits", Buckets: buckets}},
	}
	if q.Period.Requests > 0 || q.Period.TokensIn > 0 {
		resp.Summary = append(resp.Summary,
			metric{Key: "period_requests", Label: "Requests this period", Value: float64(q.Period.Requests), Format: "number"},
			metric{Key: "period_tokens", Label: "Tokens this period", Value: float64(q.Period.TokensIn + q.Period.TokensOut), Format: "number"},
			metric{Key: "period_cost", Label: "Market cost this period", Value: round6(q.Period.UsdCost), Unit: "USD", Format: "currency", Currency: "USD"},
		)
	}
	return okEnvelope(resp)
}

func appendBucket(out *[]bucket, window string, w *quotaWindow) {
	if w == nil || w.Cap <= 0 {
		return
	}
	*out = append(*out, bucket{
		Window:            window,
		RemainingFraction: fraction(w.Used, w.Cap),
		ResetTime:         w.ResetsAt,
		Description:       "spend " + fx(w.Used) + " of " + fx(w.Cap) + " credit cap",
	})
}

func getJSON[T any](url, key string) (*T, error) {
	httpReq, errNew := http.NewRequest(http.MethodGet, url, nil)
	if errNew != nil {
		return nil, errNew
	}
	httpReq.Header.Set("Accept", "application/json")
	if key != "" {
		httpReq.Header.Set("Authorization", "Bearer "+key)
	}

	clientHTTP := &http.Client{Timeout: 15 * time.Second}
	res, errDo := clientHTTP.Do(httpReq)
	if errDo != nil {
		return nil, errDo
	}
	defer func() { _, _ = io.Copy(io.Discard, res.Body); _ = res.Body.Close() }()

	body, errRead := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if errRead != nil {
		return nil, errRead
	}
	if res.StatusCode != http.StatusOK {
		return nil, &httpError{status: res.StatusCode, body: string(body)}
	}
	out := new(T)
	if errJSON := json.Unmarshal(body, out); errJSON != nil {
		return nil, errJSON
	}
	return out, nil
}

type httpError struct {
	status int
	body   string
}

func (e *httpError) Error() string {
	b := e.body
	if len(b) > 240 {
		b = b[:240]
	}
	return "HTTP " + itoa(e.status) + ": " + b
}

// fraction returns remaining/cap, clamped, so a fully-consumed window reads 0.
func fraction(used, cap float64) float64 {
	if cap <= 0 {
		return 1
	}
	f := (cap - used) / cap
	if f < 0 {
		return 0
	}
	if f > 1 {
		return 1
	}
	return round4(f)
}

func msToISO(ms int64) string {
	if ms <= 0 {
		return ""
	}
	return time.UnixMilli(ms).UTC().Format(time.RFC3339)
}

func fx(v float64) string { return strings.TrimRight(strings.TrimRight(itoa6(v), "0"), ".") }

func itoa6(v float64) string {
	b, _ := json.Marshal(round6(v))
	return string(b)
}

func itoa(v int) string { b, _ := json.Marshal(v); return string(b) }

func round4(v float64) float64 { return float64(int64(v*10000+0.5)) / 10000 }

func round6(v float64) float64 { return float64(int64(v*1000000+0.5)) / 1000000 }

// ---- Envelope helpers -----------------------------------------------------

func okEnvelope(v any) ([]byte, error) {
	raw, errMarshal := json.Marshal(v)
	if errMarshal != nil {
		return nil, errMarshal
	}
	return json.Marshal(envelope{OK: true, Result: raw})
}

func errorEnvelope(code, message string) []byte {
	raw, _ := json.Marshal(envelope{OK: false, Error: &envelopeErr{Code: code, Message: message}})
	return raw
}

func writeResponse(response *C.cliproxy_buffer, raw []byte) {
	if response == nil || len(raw) == 0 {
		return
	}
	ptr := C.CBytes(raw)
	if ptr == nil {
		return
	}
	response.ptr = ptr
	response.len = C.size_t(len(raw))
}
