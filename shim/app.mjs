#!/usr/bin/env node
/**
 * commandcode2api — Command Code (commandcode.ai) Go-plan shim for CLIProxyAPI.
 *
 * The Go plan ($1/mo) has no Provider API access: POST /provider/v1/chat/completions
 * answers 403 upgrade_required. The only inference path the plan grants is the
 * endpoint Command Code's own CLI uses on every turn, POST /v1/generate, which
 * speaks a custom JSONL envelope rather than OpenAI chat.
 *
 * The Go plan gate keys on User-Agent: cli. Any other UA gets 403 "This method is
 * not allowed" — that is the plan's harness restriction, not an auth failure.
 *
 * This shim is the translator: it serves an OpenAI-compatible /v1/chat/completions
 * and re-frames /v1/generate events back into OpenAI chunks. CLIProxyAPI then
 * mounts it as an ordinary `openai-compatibility` upstream, exactly like muse2api,
 * and every client format CPA speaks (chat / responses / messages) works from it.
 *
 * Ported from the pi extension safzanpirani/tungmv `pi-commandcode-provider`
 * (docs/wire-protocol.md is the reverse-engineered protocol spec). This keeps the
 * parts that matter for a gateway — envelope, message/tool conversion, reasoning
 * replay, NDJSON events, usage — and drops the pi-only surface: the transcript
 * replay and the text-mode tool-call markup recovery, which are about rescuing a
 * harness that sent the prompt through pi rather than proxying an API.
 *
 * No dependencies; needs Node >= 20 (global fetch, streaming Response).
 */

import http from "node:http";
import crypto from "node:crypto";

const PORT = Number(process.env.PORT || 18611);
const HOST = process.env.HOST || "127.0.0.1";
const BASE_URL = process.env.COMMANDCODE_BASE_URL || "https://api.commandcode.ai";
// Command Code retired the old /alpha/* wire on 2026-12-15: the Go plan now only
// answers API v1, and older clients get 403 "This method is not allowed".
const ENDPOINT = "/v1/generate";
// The gateway fingerprints the CLI and the Go plan requires CLI >= 1.96.0.
const CLI_VERSION = process.env.COMMANDCODE_CLI_VERSION || "1.96.3";
// Clients authenticating to this shim. Empty = open on $HOST (fine for loopback).
const SHIM_KEYS = (process.env.SHIM_API_KEYS || "").split(",").map((s) => s.trim()).filter(Boolean);
const ZDR = process.env.CMD_ZDR === "1";

// Multi-account: COMMANDCODE_ACCOUNTS is a comma-separated list of
// `name=key` or `name=key@proxyURL`, or just `key`. Each account is a separate
// Go-plan subscription with its own credit balance and 5h/weekly windows.
//
// Routing: a client picks an account by presenting that account's shim token as
// its bearer key. CLIProxyAPI does this for us — one openai-compatibility
// api-key-entry per account, each carrying its own loopback token, round-robined
// by routing.strategy — and each entry gets its own quota card.
//
// The legacy single COMMANDCODE_API_KEY still works and becomes account "default".
function parseAccounts() {
	const out = [];
	const push = (name, key, proxyUrl) => {
		const k = String(key || "").trim();
		if (!k) return;
		const n = String(name || "").trim() || `account${out.length + 1}`;
		if (out.some((a) => a.name === n)) {
			console.error(`commandcode2api: ignoring duplicate account name ${n}`);
			return;
		}
		out.push({ name: n, key: k, proxyUrl: proxyUrl ? proxyUrl.trim() : "" });
	};

	for (const raw of (process.env.COMMANDCODE_ACCOUNTS || "").split(",")) {
		const entry = raw.trim();
		if (!entry) continue;
		const eq = entry.indexOf("=");
		if (eq < 0) {
			push(`account${out.length + 1}`, entry, "");
			continue;
		}
		const name = entry.slice(0, eq).trim();
		const rest = entry.slice(eq + 1);
		const at = rest.lastIndexOf("@");
		// A proxy URL is the only place an "@" can appear after the key.
		if (at > 0 && /^[a-z0-9+]+:\/\//i.test(rest.slice(at + 1))) {
			push(name, rest.slice(0, at), rest.slice(at + 1));
		} else {
			push(name, rest, "");
		}
	}

	const legacy = (process.env.COMMANDCODE_API_KEY || "").trim();
	if (legacy && !out.some((a) => a.key === legacy)) push("default", legacy, "");
	return out;
}

const ACCOUNTS = parseAccounts();
if (ACCOUNTS.length === 0) {
	console.error("commandcode2api: no accounts. Set COMMANDCODE_ACCOUNTS (name=key[,...]) or COMMANDCODE_API_KEY");
	process.exit(1);
}

/** Shim token that a client presents to target this account. Stable across restarts. */
function tokenFor(account) {
	return `cc_${account.name}`;
}

/** Round-robin cursor for requests that do not name an account. */
let rrCursor = 0;

/**
 * Resolve which account serves this request. An explicit shim token wins; an
 * unknown token is a 401 rather than a silent fallback, so a misconfigured
 * client cannot quietly spend the wrong subscription. Open mode (no
 * SHIM_API_KEYS) keeps working by round-robining.
 */
function resolveAccount(presented) {
	if (presented) {
		const hit = ACCOUNTS.find((a) => tokenFor(a) === presented || a.key === presented);
		return hit || null;
	}
	const acct = ACCOUNTS[rrCursor % ACCOUNTS.length];
	rrCursor += 1;
	return acct;
}

/**
 * Fallback roster, used until (or if) the live catalog cannot be fetched. Command
 * Code also serves its claude, gpt and gemini frontier models through the same
 * envelope, but those bill real plan credits and are cheaper through their native
 * providers, so they stay out. `name` is the canonical upstream id; `alias` is what
 * CPA clients send.
 */
const STATIC_MODELS = [
	{ name: "deepseek/deepseek-v4.1-flash", alias: "deepseek-v4.1-flash", reasoning: true, input: ["text"], ctx: 1_000_000, max: 131_072 },
	{ name: "deepseek/deepseek-v4.1-flash-fast", alias: "deepseek-v4.1-flash-fast", reasoning: true, input: ["text"], ctx: 1_000_000, max: 131_072 },
	{ name: "deepseek/deepseek-v4.1-flash-ultrafast", alias: "deepseek-v4.1-flash-ultrafast", reasoning: true, input: ["text"], ctx: 1_048_576, max: 131_072 },
	{ name: "deepseek/deepseek-v4-pro", alias: "deepseek-v4-pro", reasoning: true, input: ["text"], ctx: 1_000_000, max: 131_072 },
	{ name: "deepseek/deepseek-v4-flash", alias: "deepseek-v4-flash", reasoning: true, input: ["text"], ctx: 1_000_000, max: 131_072 },
	{ name: "moonshotai/Kimi-K3", alias: "kimi-k3", reasoning: true, input: ["text", "image"], ctx: 1_000_000, max: 65_536 },
	{ name: "moonshotai/Kimi-K2.7-Code", alias: "kimi-k2.7-code", reasoning: true, input: ["text", "image"], ctx: 256_000, max: 65_536 },
	{ name: "moonshotai/Kimi-K2.7-Code-Highspeed", alias: "kimi-k2.7-code-highspeed", reasoning: true, input: ["text", "image"], ctx: 262_000, max: 65_536 },
	{ name: "moonshotai/Kimi-K2.6", alias: "kimi-k2.6", reasoning: false, input: ["text", "image"], ctx: 256_000, max: 65_536 },
	{ name: "moonshotai/Kimi-K2.5", alias: "kimi-k2.5", reasoning: false, input: ["text", "image"], ctx: 256_000, max: 65_536 },
	{ name: "zai-org/GLM-5.2", alias: "glm-5.2", reasoning: true, input: ["text"], ctx: 1_000_000, max: 131_072 },
	{ name: "zai-org/GLM-5.2-Fast", alias: "glm-5.2-fast", reasoning: false, input: ["text"], ctx: 1_000_000, max: 65_536 },
	{ name: "zai-org/GLM-5.1", alias: "glm-5.1", reasoning: true, input: ["text"], ctx: 200_000, max: 32_768 },
	{ name: "zai-org/GLM-5", alias: "glm-5", reasoning: true, input: ["text"], ctx: 200_000, max: 32_768 },
	{ name: "MiniMaxAI/MiniMax-M3", alias: "minimax-m3", reasoning: true, input: ["text", "image"], ctx: 1_000_000, max: 131_072 },
	{ name: "MiniMaxAI/MiniMax-M2.7", alias: "minimax-m2.7", reasoning: true, input: ["text"], ctx: 200_000, max: 65_536 },
	{ name: "MiniMaxAI/MiniMax-M2.5", alias: "minimax-m2.5", reasoning: true, input: ["text"], ctx: 200_000, max: 65_536 },
	{ name: "xiaomi/mimo-v2.5-pro", alias: "mimo-v2.5-pro", reasoning: true, input: ["text"], ctx: 1_000_000, max: 131_072 },
	{ name: "xiaomi/mimo-v2.5", alias: "mimo-v2.5", reasoning: true, input: ["text"], ctx: 1_000_000, max: 131_072 },
	{ name: "Qwen/Qwen3.7-Max", alias: "qwen3.7-max", reasoning: true, input: ["text"], ctx: 1_000_000, max: 131_072 },
	{ name: "Qwen/Qwen3.7-Plus", alias: "qwen3.7-plus", reasoning: true, input: ["text", "image"], ctx: 1_000_000, max: 131_072 },
	{ name: "Qwen/Qwen3.6-Max-Preview", alias: "qwen3.6-max-preview", reasoning: true, input: ["text"], ctx: 200_000, max: 32_768 },
	{ name: "Qwen/Qwen3.6-Plus", alias: "qwen3.6-plus", reasoning: true, input: ["text"], ctx: 200_000, max: 32_768 },
	{ name: "stepfun/Step-3.7-Flash", alias: "step-3.7-flash", reasoning: true, input: ["text", "image"], ctx: 256_000, max: 65_536 },
	{ name: "stepfun/Step-3.5-Flash", alias: "step-3.5-flash", reasoning: true, input: ["text"], ctx: 1_000_000, max: 131_072 },
	{ name: "tencent/Hy3", alias: "hy3", reasoning: true, input: ["text"], ctx: 262_144, max: 65_536 },
	{ name: "nvidia/nemotron-3-ultra-550b-a55b", alias: "nemotron-3-ultra", reasoning: true, input: ["text"], ctx: 1_000_000, max: 131_072 },
	{ name: "thinkingmachines/inkling", alias: "inkling", reasoning: true, input: ["text", "image"], ctx: 256_000, max: 65_536 },
	// Free tier: billed at zero credits, so these are safe smoke-test targets and
	// cost nothing when an agent loops on them. Verified zero delta on all accounts.
	{ name: "recursive/flint-v1.1:free", alias: "flint", reasoning: true, input: ["text"], ctx: 262_144, max: 65_536 },
	{ name: "reflection/beam-contributor:free", alias: "beam", reasoning: true, input: ["text"], ctx: 262_144, max: 65_536 },
	{ name: "stealth/glyph-cluster:free", alias: "glyph", reasoning: true, input: ["text"], ctx: 262_144, max: 65_536 },
	{ name: "stealth/tinsel-alpha:free", alias: "tinsel", reasoning: true, input: ["text", "image"], ctx: 1_048_576, max: 65_536 },
	// The :free window closed on 2026-12-15 (403 "The free Muse Ember 1.1 window
	// has ended") and the paid variant is geo-blocked, so neither is listed.
	{ name: "stealth/crux-alpha:free", alias: "crux", reasoning: true, input: ["text", "image"], ctx: 1_048_576, max: 65_536 },
];

let MODELS = STATIC_MODELS;
let BY_LOOKUP = new Map();

function indexModels() {
	BY_LOOKUP = new Map();
	for (const m of MODELS) {
		BY_LOOKUP.set(m.name, m);
		BY_LOOKUP.set(m.alias, m);
		BY_LOOKUP.set(m.name.toLowerCase(), m);
		// Also accept the bare tail: "deepseek-v4.1-flash".
		BY_LOOKUP.set(m.name.split("/").pop().toLowerCase(), m);
		BY_LOOKUP.set(m.alias.split("/").pop().toLowerCase(), m);
	}
}

indexModels();

/**
 * The roster is the gateway's own client catalog (`cmd --list-models` reads the
 * same registry), so a model Command Code ships appears here without a code
 * change. Only the open-weight/Go-eligible rows are kept, matching the intent of
 * STATIC_MODELS: frontier models stay out because they bill plan credits and are
 * cheaper through their native providers. There is no auth on this endpoint.
 */
// Meta geo-blocks its Muse Ember models at inference (403, Geographic Use
// Policy) and the catalog carries no geo field, so they are kept out by id
// prefix. The :free variants are not exempt: their free window has also closed.
// Widen to "meta/muse-" if the Spark models 403 the same way.
const isGeoBlocked = (id) => id.startsWith("meta/muse-ember");

const CATALOG_URL = `${BASE_URL}/provider/v1/models?view=client`;
const CATALOG_SCHEMA_VERSION = 1;
const CATALOG_TIMEOUT_MS = 10_000;
const CATALOG_POLL_FLOOR_MS = 60_000;
const CATALOG_POLL_CEILING_MS = 24 * 60 * 60_000;
const CATALOG_POLL_BACKGROUND_FACTOR = 4;
const CATALOG_BACKOFF_CAP_FACTOR = 4;
const CATALOG_JITTER = 0.2;
// Same switch the harness honours (command-code dist/cli.mjs).
const CATALOG_DISABLE_ENV = "CMD_DISABLE_REMOTE_MODEL_CATALOG";
let catalogVersion = null;
let catalogRefreshSeconds = null;
let catalogFailures = 0;
let catalogRetryAfterMs;
let catalogLastCheckedAt;
let catalogTimer;
let catalogInFlight;

const catalogDisabled = () => process.env[CATALOG_DISABLE_ENV] === "1" || process.env[CATALOG_DISABLE_ENV] === "true";

function parseRetryAfterMs(header) {
	if (!header) return undefined;
	const raw = header.trim();
	if (/^\d+$/.test(raw)) return 1000 * Number(raw);
	const at = Date.parse(raw);
	return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

function catalogRows(doc) {
	// The harness rejects a body whose schemaVersion is not 1; do the same so a
	// future catalog shape is a loud failure, not a silently half-read roster.
	if (doc?.schemaVersion !== CATALOG_SCHEMA_VERSION) throw new Error(`unsupported catalog schemaVersion ${doc?.schemaVersion}`);
	if (!Array.isArray(doc.data)) throw new Error("catalog data is not an array");
	// The picker predicate: open-weight rows the Go plan can run, minus
	// geo-blocked ids (the catalog carries no geo field).
	return doc.data
		.filter((m) => m?.id && !isGeoBlocked(m.id) && m.category === "opensource" && m.minimumPlan === "individual-go")
		.map((m) => ({
			name: m.id,
			alias: m.id.split("/").pop(),
			reasoning: (m.reasoningEfforts?.length ?? 0) > 0,
			input: (m.inputModalities ?? ["text"]).filter((k) => k === "text" || k === "image"),
			ctx: m.context_length || 128_000,
			max: m.maxOutputTokens || 65_536,
		}));
}

async function refreshCatalog() {
	if (catalogDisabled() || catalogInFlight) return catalogInFlight ?? false;
	catalogInFlight = (async () => {
		const headers = { accept: "application/json" };
		// Conditional GET: an unchanged catalog answers 304 and is re-adopted for free.
		if (catalogVersion) headers["if-none-match"] = `"${catalogVersion}"`;
		let counted = false;
		const fail = (retryAfterMs) => {
			if (!counted) catalogFailures += 1;
			counted = true;
			catalogRetryAfterMs = retryAfterMs;
		};
		try {
			const res = await fetch(CATALOG_URL, { headers, signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
			catalogLastCheckedAt = Date.now();
			if (res.status === 304) {
				catalogFailures = 0;
				catalogRetryAfterMs = undefined;
				return true;
			}
			if (!res.ok) {
				fail(res.status === 429 || res.status === 503 ? parseRetryAfterMs(res.headers.get("retry-after")) : undefined);
				throw new Error(`catalog HTTP ${res.status}`);
			}
			const doc = await res.json();
			const rows = catalogRows(doc);
			if (!rows.length) throw new Error("catalog returned no usable models");
			MODELS = rows;
			catalogVersion = doc.catalogVersion ?? null;
			catalogRefreshSeconds = doc.refreshAfterSeconds ?? null;
			catalogFailures = 0;
			catalogRetryAfterMs = undefined;
			indexModels();
			console.log(`catalog: ${rows.length} models (version ${catalogVersion})`);
			return true;
		} catch (err) {
			// Keep the previous roster: a transient failure must not empty the picker.
			fail(catalogRetryAfterMs);
			console.log(`catalog: refresh failed (${err.message}); keeping ${MODELS.length} models`);
			return false;
		} finally {
			catalogInFlight = undefined;
		}
	})();
	return catalogInFlight;
}

// Cadence mirrors the harness: refreshAfterSeconds clamped to 60s..24h,
// exponential backoff on failures (Retry-After honoured), 4x slower while idle,
// 20% jitter so many shims do not hit the gateway in lockstep.
function catalogIntervalMs() {
	if (typeof catalogRefreshSeconds === "number" && catalogRefreshSeconds > 0) {
		return Math.min(CATALOG_POLL_CEILING_MS, Math.max(CATALOG_POLL_FLOOR_MS, catalogRefreshSeconds * 1000));
	}
	return 60 * 60_000;
}

function scheduleCatalogRefresh({ background = false } = {}) {
	clearTimeout(catalogTimer);
	catalogTimer = undefined;
	if (catalogDisabled()) return;
	const interval = catalogIntervalMs();
	const cap = interval * CATALOG_BACKOFF_CAP_FACTOR;
	const jitter = 1 + CATALOG_JITTER * Math.random();
	let delay;
	if (catalogFailures > 0) {
		delay = Math.min(cap, Math.max(Math.min(cap, interval * 2 ** catalogFailures), catalogRetryAfterMs ?? 0) * jitter);
	} else {
		const target = background ? interval * CATALOG_POLL_BACKGROUND_FACTOR : interval;
		const elapsed = catalogLastCheckedAt === undefined ? 0 : Math.max(0, Date.now() - catalogLastCheckedAt);
		delay = Math.max(0, target - Math.min(target, elapsed)) * jitter;
	}
	catalogTimer = setTimeout(() => {
		catalogTimer = undefined;
		void refreshCatalog().then(() => scheduleCatalogRefresh({ background }));
	}, delay);
	catalogTimer.unref?.();
}

function resolveModel(id) {
	if (!id) return null;
	const direct = BY_LOOKUP.get(id) || BY_LOOKUP.get(id.toLowerCase());
	if (direct) return direct;
	const stripped = id.replace(/^commandcode\//, "");
	return BY_LOOKUP.get(stripped) || BY_LOOKUP.get(stripped.toLowerCase()) || null;
}

// ---- OpenAI request -> /v1/generate envelope ------------------------------

/**
 * The envelope is schema-strict: omitting any config field returns a 400 listing
 * the missing paths. The values are not load-bearing for routing — the gateway
 * splices them into the system-prompt preamble — so neutral defaults are correct
 * for a headless proxy.
 */
function envelopeConfig() {
	return {
		workingDir: process.cwd(),
		date: new Date().toISOString().slice(0, 10),
		environment: "production",
		structure: [],
		isGitRepo: false,
		currentBranch: "",
		mainBranch: "",
		gitStatus: "",
		recentCommits: [],
	};
}

function textOf(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((p) => p && (p.type === "text" || typeof p.text === "string"))
		.map((p) => p.text ?? "")
		.join("");
}

/**
 * Messages use the Vercel AI SDK ModelMessage[] schema — not Anthropic content
 * blocks and not OpenAI tool messages. Wrong shape returns
 * "Invalid prompt: The messages do not match the ModelMessage[] schema."
 */
function convertMessages(messages) {
	const out = [];
	const toolNameById = new Map();

	for (const msg of messages) {
		if (!msg || typeof msg !== "object") continue;
		const role = msg.role;

		if (role === "user") {
			const content = [];
			if (typeof msg.content === "string") {
				if (msg.content) content.push({ type: "text", text: msg.content });
			} else if (Array.isArray(msg.content)) {
				for (const part of msg.content) {
					if (!part || typeof part !== "object") continue;
					if (part.type === "text") {
						if (part.text) content.push({ type: "text", text: part.text });
					} else if (part.type === "image_url" && part.image_url?.url) {
						const url = part.image_url.url;
						const mt = /^data:([^;,]+)/.exec(url)?.[1] ?? "image/png";
						content.push({ type: "image", image: url, mediaType: mt });
					} else if (part.type === "input_image" && part.image_url) {
						const url = part.image_url;
						const mt = /^data:([^;,]+)/.exec(url)?.[1] ?? "image/png";
						content.push({ type: "image", image: url, mediaType: mt });
					}
				}
			}
			if (content.length) out.push({ role: "user", content });
		} else if (role === "assistant") {
			const content = [];
			// Replay prior thinking as a reasoning block. DeepSeek rejects a
			// thinking-mode tool loop that arrives without it.
			if (msg.reasoning_content || msg.reasoning) {
				const text = msg.reasoning_content ?? msg.reasoning;
				if (text) content.push({ type: "reasoning", text });
			}
			const body = textOf(msg.content);
			if (body) content.push({ type: "text", text: body });
			for (const call of msg.tool_calls ?? []) {
				const id = call.id ?? `call_${crypto.randomUUID()}`;
				const name = call.function?.name ?? call.name ?? "";
				if (!name) continue;
				toolNameById.set(id, name);
				let input = call.function?.arguments ?? call.input ?? {};
				if (typeof input === "string") {
					try {
						input = JSON.parse(input);
					} catch {
						input = {};
					}
				}
				content.push({ type: "tool-call", toolCallId: id, toolName: name, input });
			}
			if (content.length) out.push({ role: "assistant", content });
		} else if (role === "tool" || role === "toolResult") {
			const callId = msg.tool_call_id ?? msg.toolCallId;
			const raw = msg.content;
			const value = typeof raw === "string" ? raw : textOf(raw);
			const isError = msg.is_error === true || msg.isError === true;
			const block = {
				type: "tool-result",
				toolCallId: callId ?? "",
				toolName: msg.name ?? toolNameById.get(callId) ?? "unknown",
				output: { type: isError ? "error-text" : "text", value },
			};
			// Consecutive tool results merge into a single role:"tool" message.
			const last = out[out.length - 1];
			if (last && last.role === "tool" && callId) last.content.push(block);
			else out.push({ role: "tool", content: [block] });
		}
	}
	return out;
}

function buildEnvelope(req, model) {
	const messages = Array.isArray(req.messages) ? req.messages : [];
	let system = typeof req.instructions === "string" ? req.instructions : "";
	const chat = [];
	for (const msg of messages) {
		if (msg?.role === "system" || msg?.role === "developer") {
			const t = textOf(msg.content);
			if (t) system = system ? `${system}\n\n${t}` : t;
		} else {
			chat.push(msg);
		}
	}

	const tools = (Array.isArray(req.tools) ? req.tools : [])
		.map((t) => {
			const fn = t?.function ?? t;
			if (!fn?.name) return null;
			// The gateway wants snake_case input_schema and translates to Vercel itself.
			return {
				name: fn.name,
				description: fn.description ?? "",
				input_schema: fn.parameters ?? fn.input_schema ?? { type: "object", properties: {} },
			};
		})
		.filter(Boolean);

	const params = {
		model: model.name,
		system,
		messages: convertMessages(chat),
		tools,
		max_tokens: Number(req.max_completion_tokens ?? req.max_tokens ?? model.max),
		stream: true,
	};
	const temperature = req.temperature ?? req.default_parameters?.temperature;
	if (temperature !== undefined && temperature !== null) params.temperature = Number(temperature);
	if (req.reasoning_effort) params.reasoning_effort = req.reasoning_effort;

	return {
		config: envelopeConfig(),
		memory: null,
		taste: null,
		skills: null,
		permissionMode: "standard",
		params,
	};
}

// ---- NDJSON --------------------------------------------------------------

async function* ndjson(body) {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buf = "";
	const flush = () => {
		const lines = [];
		let nl;
		while ((nl = buf.indexOf("\n")) >= 0) {
			lines.push(buf.slice(0, nl));
			buf = buf.slice(nl + 1);
		}
		return lines;
	};
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		buf += decoder.decode(value, { stream: true });
		for (const line of flush()) {
			const t = line.trim();
			if (!t) continue;
			try {
				yield JSON.parse(t);
			} catch {
				/* keep-alive or partial frame */
			}
		}
	}
	buf += decoder.decode();
	for (const line of flush()) {
		const t = line.trim();
		if (!t) continue;
		try {
			yield JSON.parse(t);
		} catch {
			/* ignore */
		}
	}
}

// ---- Response -> OpenAI chunks -------------------------------------------

function usageFrom(u) {
	// The gateway reports inputTokens as the TOTAL (cached + uncached), per the
	// Vercel AI SDK convention. OpenAI's prompt_tokens is also the total, with
	// cached_tokens as a subset detail, so the mapping is direct here. (Pi's
	// internal Usage shape instead expects them disjoint.)
	const input = u?.inputTokens ?? u?.input_tokens ?? 0;
	const output = u?.outputTokens ?? u?.output_tokens ?? 0;
	const cached =
		u?.cachedInputTokens ?? u?.inputTokenDetails?.cacheReadTokens ?? u?.raw?.prompt_cache_hit_tokens ?? 0;
	return {
		prompt_tokens: input,
		completion_tokens: output,
		total_tokens: input + output,
		prompt_tokens_details: { cached_tokens: cached },
		completion_tokens_details: { reasoning_tokens: u?.reasoningTokens ?? 0 },
	};
}

/**
 * Consume the gateway NDJSON stream and yield OpenAI chat-completion chunks.
 *
 * Reasoning is emitted as `reasoning_content` alongside `content`. That field is
 * the whole point of the shim: CPA's built-in openai->claude translator reads
 * only `reasoning_content`, so without it /v1/messages would lose thinking blocks.
 */
async function* toOpenAIChunks(events, ctx) {
	const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
	const created = Math.floor(Date.now() / 1000);
	const envelope = (delta, finish = null) => ({
		id,
		object: "chat.completion.chunk",
		created,
		model: ctx.modelName,
		choices: [{ index: 0, delta, finish_reason: finish }],
	});

	const toolByEventId = new Map();
	const textIds = new Set();
	let toolIndex = 0;
	let usage = null;
	let finishReason = null;
	let sawTerminal = false;
	let started = false;

	for await (const ev of events) {
		if (!ev || typeof ev !== "object" || !ev.type) continue;
		switch (ev.type) {
			case "start": {
				started = true;
				yield envelope({ role: "assistant", content: "" });
				break;
			}
			case "reasoning-delta": {
				const delta = ev.text ?? ev.delta ?? "";
				if (!delta) break;
				ctx.message.reasoning += delta;
				yield envelope({ reasoning_content: delta });
				break;
			}
			case "text-delta": {
				const delta = ev.text ?? ev.delta ?? "";
				if (!delta) break;
				textIds.add(ev.id);
				ctx.message.content += delta;
				yield envelope({ content: delta });
				break;
			}
			case "tool-input-start": {
				const eid = ev.id ?? ev.toolCallId;
				if (!eid) break;
				const idx = toolIndex++;
				const callId = callIdFor(eid);
				toolByEventId.set(eid, { idx, callId, name: ev.toolName ?? ev.name ?? "", args: "", sentName: false, done: false });
				ctx.message.toolCalls.set(idx, { id: callId, name: toolByEventId.get(eid).name, args: "" });
				break;
			}
			case "tool-input-delta": {
				const eid = ev.id ?? ev.toolCallId;
				const t = toolByEventId.get(eid);
				if (!t) break;
				const delta = ev.delta ?? ev.argsText ?? "";
				if (!delta) break;
				t.args += delta;
				const call = ctx.message.toolCalls.get(t.idx);
				if (call) call.args += delta;
				yield envelope({
					tool_calls: [
						{
							index: t.idx,
							id: t.callId,
							type: "function",
							function: { name: t.sentName ? undefined : t.name, arguments: delta },
						},
					],
				});
				t.sentName = true;
				break;
			}
			case "tool-input-end":
			case "tool-call": {
				const eid = ev.id ?? ev.toolCallId;
				if (!eid) break;
				let t = toolByEventId.get(eid);
				const fullInput = ev.input ?? ev.args;
				if (!t) {
					// Some streams skip the per-delta events and only send tool-call.
					const idx = toolIndex++;
					const callId = callIdFor(eid);
					t = { idx, callId, name: ev.toolName ?? ev.name ?? "", args: "", sentName: true, done: false };
					toolByEventId.set(eid, t);
					ctx.message.toolCalls.set(idx, { id: callId, name: t.name, args: "" });
				}
				if (t.done) break;
				t.done = true;
				if (fullInput && typeof fullInput === "object") {
					const json = JSON.stringify(fullInput);
					const call = ctx.message.toolCalls.get(t.idx);
					if (call) call.args = json;
					if (!t.args) {
						yield envelope({
							tool_calls: [{ index: t.idx, id: t.callId, type: "function", function: { name: t.name, arguments: json } }],
						});
					}
					t.args = json;
				}
				break;
			}
			case "finish-step":
			case "finish": {
				sawTerminal = true;
				if (ev.usage ?? ev.totalUsage) usage = usageFrom(ev.usage ?? ev.totalUsage);
				const r = ev.finishReason ?? ev.rawFinishReason;
				if (r === "length") finishReason = "length";
				else if (r === "tool-calls" || r === "tool_calls" || r === "tool_use") finishReason = "tool_calls";
				else if (ctx.message.toolCalls.size > 0) finishReason = "tool_calls";
				else finishReason = "stop";
				break;
			}
			case "error": {
				const detail = ev.message ?? (typeof ev.error === "string" ? ev.error : JSON.stringify(ev.error ?? {}));
				throw new Error(`Command Code stream error: ${detail}`);
			}
		}
	}

	if (!sawTerminal) throw new Error("Command Code stream ended before a terminal event");

	// Finalize the assistant message for the non-streaming path / logging.
	ctx.message.role = "assistant";
	ctx.finishReason = finishReason;
	ctx.usage = usage;

	const final = envelope({}, finishReason);
	if (usage) final.usage = usage;
	yield final;
	if (started) yield "data: [DONE]\n\n";
}

/**
 * The gateway rejects a replayed call_id longer than 64 chars, and these upstream
 * ids already carry a "call_" prefix, so normalise rather than prefix blindly.
 */
function callIdFor(eid) {
	const raw = String(eid);
	const id = /^call[_-]/i.test(raw) ? raw : `call_${raw}`;
	return id.length <= 64 ? id : id.slice(0, 64);
}

function finalizeMessage(ctx) {
	const content = ctx.message.content || null;
	const tool_calls = [];
	for (const [, call] of [...ctx.message.toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
		let args = call.args;
		try {
			JSON.parse(args || "{}");
		} catch {
			args = "{}";
		}
		tool_calls.push({ id: call.id, type: "function", function: { name: call.name, arguments: args || "{}" } });
	}
	const message = { role: "assistant", content };
	if (ctx.message.reasoning) message.reasoning_content = ctx.message.reasoning;
	if (tool_calls.length) message.tool_calls = tool_calls;
	return message;
}

// ---- HTTP ----------------------------------------------------------------

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

function send(res, status, obj) {
	const body = JSON.stringify(obj);
	res.writeHead(status, { ...JSON_HEADERS, "content-length": Buffer.byteLength(body) });
	res.end(body);
}

function openAIError(res, status, message, type = "api_error", code) {
	send(res, status, { error: { message, type, code, param: null } });
}

async function readBody(req) {
	const chunks = [];
	let size = 0;
	for await (const c of req) {
		size += c.length;
		if (size > 128 * 1024 * 1024) throw new Error("request body too large");
		chunks.push(c);
	}
	return Buffer.concat(chunks).toString("utf8");
}

async function upstream(envelope, signal, sessionId, account) {
	const opts = {
		method: "POST",
		headers: {
			Authorization: `Bearer ${account.key}`,
			"Content-Type": "application/json",
			Accept: "application/x-ndjson",
			// The Go plan gate keys on this exact User-Agent; Node's default is rejected.
			"User-Agent": "cli",
			"x-cli-environment": "production",
			"x-command-code-version": CLI_VERSION,
			"x-session-id": sessionId,
			...(ZDR ? { "x-cmd-zdr": "1" } : {}),
		},
		body: JSON.stringify(envelope),
		signal,
	};
	const res = await fetch(`${BASE_URL}${ENDPOINT}`, opts);
	res.__account = account.name;
	return res;
}

function newCtx(modelName) {
	return {
		modelName,
		message: { content: "", reasoning: "", toolCalls: new Map() },
		usage: null,
		finishReason: "stop",
	};
}

async function handleChat(req, res, account) {
	let parsed;
	try {
		parsed = JSON.parse(await readBody(req) || "{}");
	} catch {
		return openAIError(res, 400, "invalid JSON body", "invalid_request_error");
	}

	const model = resolveModel(parsed.model);
	if (!model) {
		return openAIError(res, 404, `model not supported by commandcode shim: ${parsed.model}`, "invalid_request_error", "model_not_found");
	}

	const ac = new AbortController();
	res.on("close", () => {
		if (!res.writableEnded) ac.abort();
	});

	const envelope = buildEnvelope(parsed, model);
	const sessionId = req.headers["x-session-id"] || crypto.randomUUID();

	let up;
	let usedAccount = account;
	try {
		up = await upstream(envelope, ac.signal, sessionId, account);
	} catch (err) {
		if (ac.signal.aborted) return;
		return openAIError(res, 502, `Command Code request failed: ${err?.message ?? err}`);
	}

	// Fail over when this subscription is out of credit or its key is dead. Another
	// account may still have headroom, so the request should not die on one plan.
	// Credit exhaustion and auth failures are the only cases worth crossing
	// subscriptions for; a 5xx or a bad request is the upstream's, not the key's.
	if (!up.ok && (up.status === 401 || up.status === 403 || up.status === 429)) {
		const detail = await up.text().catch(() => "");
		const tried = new Set([account.name]);
		for (const alt of ACCOUNTS) {
			if (tried.has(alt.name)) continue;
			tried.add(alt.name);
			let retry;
			try {
				retry = await upstream(envelope, ac.signal, sessionId, alt);
			} catch {
				if (ac.signal.aborted) return;
				continue;
			}
			if (retry.ok && retry.body) {
				up = retry;
				usedAccount = alt;
				break;
			}
			await retry.text().catch(() => "");
		}
		if (usedAccount === account) {
			const status = up.status === 429 ? 429 : up.status;
			return openAIError(
				res,
				status,
				`Command Code ${up.status} on every account: ${detail.slice(0, 600) || up.statusText}`,
				up.status === 403 ? "permission_error" : "api_error",
			);
		}
	}

	if (!up.ok || !up.body) {
		const detail = await up.text().catch(() => "");
		const status = up.status === 401 || up.status === 403 ? up.status : 502;
		return openAIError(res, status, `Command Code ${up.status}: ${detail.slice(0, 800) || up.statusText}`, status === 403 ? "permission_error" : "api_error");
	}
	res.setHeader("x-commandcode-account", usedAccount.name);

	const ctx = newCtx(model.name);
	const wantUsage = parsed.stream_options?.include_usage === true;
	const events = toOpenAIChunks(ndjson(up.body), ctx);

	if (!parsed.stream) {
		// Aggregate the same chunk generator into a single chat.completion.
		try {
			for await (const chunk of events) {
				if (typeof chunk === "string") continue;
			}
		} catch (err) {
			if (ac.signal.aborted) return;
			return openAIError(res, 502, String(err?.message ?? err));
		}
		const out = {
			id: `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
			object: "chat.completion",
			created: Math.floor(Date.now() / 1000),
			model: model.name,
			choices: [{ index: 0, message: finalizeMessage(ctx), finish_reason: ctx.finishReason }],
			usage: ctx.usage ?? usageFrom(null),
		};
		const body = JSON.stringify(out);
		res.writeHead(200, { ...JSON_HEADERS, "content-length": Buffer.byteLength(body) });
		return res.end(body);
	}

	res.writeHead(200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-cache",
		connection: "keep-alive",
		"x-accel-buffering": "no",
	});

	try {
		for await (const chunk of events) {
			if (typeof chunk === "string") {
				// The terminal usage frame is requested by include_usage only.
				if (wantUsage && ctx.usage) res.write(`data: ${JSON.stringify({ usage: ctx.usage, choices: [] })}\n\n`);
				res.write(chunk);
				continue;
			}
			if (!wantUsage && chunk.usage) delete chunk.usage;
			res.write(`data: ${JSON.stringify(chunk)}\n\n`);
		}
	} catch (err) {
		if (!ac.signal.aborted) {
			res.write(`data: ${JSON.stringify({ error: { message: String(err?.message ?? err), type: "api_error" } })}\n\n`);
			res.write("data: [DONE]\n\n");
		}
	}
	res.end();
}

function handleModels(res) {
	send(res, 200, {
		object: "list",
		data: MODELS.map((m) => ({
			id: m.alias,
			object: "model",
			created: 0,
			owned_by: "command-code",
			// The plugin reads this list back to publish the CPA-side roster, so
			// everything it needs is here: the canonical upstream id and modality /
			// window metadata. Nothing else needs its own copy of the roster.
			name: m.name,
			context_length: m.ctx,
			max_completion_tokens: m.max,
			input_modalities: m.input,
			reasoning: m.reasoning,
			supported_endpoints: ["/chat/completions"],
		})),
		model_catalog_version: catalogVersion,
		// Present so the plugin can tell a fresh catalog from the static floor
		// without asking the shim twice.
		model_catalog_source: catalogVersion ? "catalog" : "static",
	});
}

/**
 * Quota for one account. The Go plan has two independent gates: a monthly credit
 * balance, and two sliding windows (5-hour and weekly) with their own caps. Both
 * endpoints are authenticated with the same user_... key, so no cookie is needed.
 */
async function quotaFor(account) {
	const grab = async (path) => {
		const r = await fetch(`${BASE_URL}${path}`, {
			headers: {
				Authorization: `Bearer ${account.key}`,
				Accept: "application/json",
				"x-cli-environment": "production",
				"x-command-code-version": CLI_VERSION,
			},
			signal: AbortSignal.timeout(15_000),
		});
		if (!r.ok) throw new Error(`${path} -> ${r.status}`);
		return r.json();
	};

	const [credits, summary] = await Promise.all([
		grab("/v1/billing/credits"),
		grab("/v1/usage/summary"),
	]);

	const fmt = (w) => {
		if (!w) return null;
		const cap = w.cap ?? 0;
		const used = w.used ?? 0;
		return {
			used,
			cap,
			remaining: Math.max(0, cap - used),
			percent_used: cap > 0 ? Number(((used / cap) * 100).toFixed(2)) : null,
			exceeded: w.exceeded === true,
			// v1 sends epoch ms; the old wire sent an ISO string.
			resets_at: w.resetAt ? new Date(w.resetAt).toISOString() : null,
		};
	};

	const c = credits.credits ?? {};
	const wl = credits.windowLimits ?? {};
	const available = (c.monthlyCredits ?? 0) + (c.purchasedCredits ?? 0) + (c.freeCredits ?? 0);
	const five = fmt(wl.fiveHour);
	const weekly = fmt(wl.weekly);

	// The binding constraint right now: whichever window or balance runs out first.
	const candidates = [];
	if (five) candidates.push({ scope: "5h", remaining: five.remaining, resets_at: five.resets_at });
	if (weekly) candidates.push({ scope: "weekly", remaining: weekly.remaining, resets_at: weekly.resets_at });
	candidates.push({ scope: "credits", remaining: available, resets_at: summary.periodStart ?? null });
	const tightest = candidates.reduce((a, b) => (b.remaining < a.remaining ? b : a));

	return {
		account: account.name,
		plan: "go",
		at: new Date().toISOString(),
		credits: {
			monthly: c.monthlyCredits ?? 0,
			purchased: c.purchasedCredits ?? 0,
			free: c.freeCredits ?? 0,
			available,
			below_threshold: c.belowThreshold === true,
		},
		windows: { limited: wl.limited === true, five_hour: five, weekly },
		period: {
			basis: summary.periodBasis,
			start: summary.periodStart ?? null,
			requests: summary.totalCount ?? 0,
			success_rate: summary.successRate ?? null,
			tokens_in: summary.totalTokensIn ?? 0,
			tokens_out: summary.totalTokensOut ?? 0,
			credits_spent: summary.totalCredits ?? 0,
			usd_market_cost: summary.totalCost ?? 0,
		},
		tightest,
	};
}

/** Serve quota for one account, or every account in aggregate. */
async function handleQuota(res, account, url) {
	const wantAll = url.searchParams.get("all") === "1" || url.searchParams.get("all") === "true";
	const targets = wantAll ? ACCOUNTS : [account];

	if (targets.length === 1 && !wantAll) {
		try {
			return send(res, 200, await quotaFor(targets[0]));
		} catch (e) {
			return openAIError(res, 502, `quota lookup failed: ${e?.message ?? e}`);
		}
	}

	// All accounts: one failing subscription must not hide the others.
	const settled = await Promise.allSettled(targets.map((a) => quotaFor(a)));
	const accounts = settled.map((r, i) =>
		r.status === "fulfilled"
			? r.value
			: { account: targets[i].name, error: String(r.reason?.message ?? r.reason) },
	);
	const healthy = accounts.filter((a) => !a.error);
	send(res, 200, {
		at: new Date().toISOString(),
		count: accounts.length,
		healthy: healthy.length,
		credits_total: Number(healthy.reduce((s, a) => s + (a.credits?.available ?? 0), 0).toFixed(6)),
		accounts,
	});
}

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
	const presented = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();

	// An account token both authenticates and selects the subscription. Extra
	// SHIM_API_KEYS are accepted as plain auth with no account affinity.
	const account = presented ? resolveAccount(presented) : null;
	const extraOk = presented ? SHIM_KEYS.includes(presented) : false;
	if (presented && !account && !extraOk) {
		return openAIError(res, 401, "invalid api key", "authentication_error");
	}
	if (!presented && !extraOk && !ACCOUNTS.length) {
		return openAIError(res, 401, "api key required", "authentication_error");
	}

	if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
		return send(res, 200, {
			status: "ok",
			service: "commandcode2api",
			models: MODELS.length,
			accounts: ACCOUNTS.map((a) => ({ name: a.name, token: tokenFor(a), proxy: Boolean(a.proxyUrl) })),
		});
	}
	if (req.method === "GET" && (url.pathname === "/v1/quota" || url.pathname === "/quota")) {
		return handleQuota(res, account ?? ACCOUNTS[0], url);
	}
	if (url.pathname === "/v1/models" || url.pathname === "/models") {
		if (req.method !== "GET") return openAIError(res, 405, "method not allowed", "invalid_request_error");
		return handleModels(res);
	}
	if (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions") {
		if (req.method !== "POST") return openAIError(res, 405, "method not allowed", "invalid_request_error");
		return handleChat(req, res, account ?? resolveAccount(null));
	}
	return openAIError(res, 404, `unknown path ${url.pathname}`, "invalid_request_error");
});

server.requestTimeout = 0;
server.headersTimeout = 0;
server.listen(PORT, HOST, () => {
	console.log(
		`commandcode2api listening on http://${HOST}:${PORT} (models=${MODELS.length}, accounts=${ACCOUNTS.length} [${ACCOUNTS.map((a) => a.name).join(", ")}], cli=${CLI_VERSION}, zdr=${ZDR ? "on" : "off"})`,
	);
	// Refresh now, then poll on the catalog's own cadence: the catalog is the
	// roster's source of truth, so the shim never hardcodes how often it changes.
	void refreshCatalog().then(() => scheduleCatalogRefresh());
});

for (const sig of ["SIGINT", "SIGTERM"]) {
	process.on(sig, () => {
		server.close(() => process.exit(0));
		setTimeout(() => process.exit(0), 3000).unref();
	});
}
