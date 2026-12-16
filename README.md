# commandcode-cpa-plugin

CLIProxyAPI native plugin for Command Code (Go plan) accounts: quota cards, multi-account credentials and model registration.

This is the CPA-side plugin. The pi → CPA shim lives in [pi-cpa-provider](https://github.com/tungmv/pi-cpa-provider).

## What it does

- Parses `~/.config/cliproxyapi/auths/commandcode.json` into one credential per account.
- Serves `/v1/quota` through CPA's quota provider, so every subscription gets its own card.
- Publishes the Command Code model catalog under the compat provider key. The roster is discovered, not hardcoded: the shim fetches Command Code's own client catalog (`https://api.commandcode.ai/provider/v1/models?view=client`, the same registry `cmd --list-models` reads) and keeps the open-weight, Go-eligible rows; the plugin reads that list back for CPA. A newly released model appears with no code change. `staticCatalog` in `main.go` is only the floor used before, or if, the shim does not answer. The `models:` list under `openai-compatibility` in `config.yaml` does not gate this — CPA routes by prefix.

  Refresh follows the harness's own rules, reverse-engineered from `command-code`'s bundle: conditional GET (`if-none-match: "<catalogVersion>"`, 304 = unchanged), `schemaVersion` must be 1, cadence is the catalog's `refreshAfterSeconds` clamped to 60s–24h, exponential backoff on failures (honouring `Retry-After` on 429/503), 4× slower polling while idle and 20% jitter. `CMD_DISABLE_REMOTE_MODEL_CATALOG=1` pins the static roster, exactly as it does in the harness.
- Uses the C ABI + JSON envelope only — no dependency on CPA's Go module. Inference still flows through CPA's `openai-compatibility` channel pointing at the shim.
- Embeds the commandcode2api shim (`shim/app.mjs`) and auto-starts it when CPA loads the plugin — no separate shim service to run (see below).

## API v1

Command Code retired its previous API on 2026-12-15. The shim speaks the current v1 wire (`POST /v1/generate`, `/v1/billing/credits`, `/v1/usage/summary`) and pins `cli_version` to the minimum the Go plan accepts (1.96.3). Two details matter:

- `User-Agent: cli` is required. The Go plan rejects any other UA with 403 "This method is not allowed", even with a valid key. That restriction is Command Code's plan policy, not something the plugin can configure away — Go is meant for the Command Code harness (CLI, desktop app, VS Code). API use from other harnesses needs GOAT or above, or MOAT.
- Models the upstream catalog lists but refuses at inference (`meta/muse-ember*`) are filtered out, so the picker does not offer dead entries.

## Bundled shim

The commandcode2api shim (`shim/app.mjs`) is embedded into the plugin binary. When CPA loads the plugin, the plugin starts the shim as a child process (`node`, extracted to `~/.cache/cliproxy-commandcode-shim/app.mjs`) and stops it on shutdown — deploying the plugin is enough, no separate `commandcode2api` service is needed. If a shim is already healthy on the configured port, the plugin reuses it instead of spawning a second one.

Accounts come from the plugin config itself (`accounts:` below), which the plugin
passes to the shim as `COMMANDCODE_ACCOUNTS`. Nothing else has to exist: no shim
`.env`, no `commandcode2api` systemd unit. If a shim is already healthy on the
configured port, the plugin reuses it instead of spawning a second one.

Later sources still win when you need them: the shim's own `.env`
(`~/apps/commandcode2api/.env`), then the plugin config. Overrides:

- `COMMANDCODE_SHIM_AUTOSTART=0` — never spawn; expect an externally managed shim.
- `COMMANDCODE_SHIM_ENV_FILE=/path/.env` / plugin config `shim_env_file:` — shim env file.
- `COMMANDCODE_NODE=/path/node` / plugin config `node_path:` — node binary.
- `COMMANDCODE_SHIM_PORT=` / `.env` `PORT` — shim port (default 18611).

## Build

```bash
CGO_ENABLED=1 go build -buildmode=c-shared -o commandcode.so .
```

The plugin is built against the CPA v8 plugin ABI (`schema_version: 10`, ABI 1). Rebuild after a major CPA upgrade.

## Configure CPA

```yaml
plugins:
  enabled: true
  dir: "/home/YOU/apps/commandcode-cpa-plugin"
  configs:
    commandcode:
      enabled: true
      # Namespace used by the compat channel. Keep in sync with
      # openai-compatibility[].prefix in CPA config.
      prefix: "commandcode"
      # The Go-plan keys the embedded shim serves. Names must match the tokens the
      # compat channel sends as cc_<name>. This replaces a shim .env entirely.
      accounts: "main=user_aaa,acc2=user_bbb"
      # Optional overrides
      # base_url: "http://127.0.0.1:18611/v1"
      # cli_version: "1.96.3"
```

`dir` must contain `commandcode.so`. Credentials come from `~/.config/cliproxyapi/auths/commandcode.json`:

```json
{
  "type": "commandcode",
  "base_url": "http://127.0.0.1:18611/v1",
  "accounts": [
    { "name": "main", "api_key": "cc_main", "label": "Command Code (main)" }
  ]
}
```

`api_key` is the shim token, never the upstream `user_…` key.

## Verify without CPA

`abi_test.c` drives the `.so` exactly like CPA's `pluginhost` (`RTLD_NOW|RTLD_LOCAL`, ABI 1):

```bash
gcc -o /tmp/abi_test abi_test.c -ldl
/tmp/abi_test ./commandcode.so cc_main
```

It exercises `plugin.register`, `quota.identifier`, `quota.describe`, `quota.fetch`, `auth.parse`, and unsupported-method handling. `quota.fetch` needs the shim running on `127.0.0.1:18611`; the other methods work offline.

## Layout

- `main.go` — plugin implementation (C ABI, JSON envelope)
- `abi_test.c` — standalone dlopen harness
- `build.sh` — build + optional CPA reload

## License

MIT. Not affiliated with CommandCode or CLIProxyAPI.
