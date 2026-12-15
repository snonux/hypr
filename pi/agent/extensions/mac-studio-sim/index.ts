import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	type Model,
	parseStreamingJson,
	type SimpleStreamOptions,
	streamSimple,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	batchSpeedup,
	generationRate,
	type PaceStats,
	paceStream,
	PromptCache,
	prefillSeconds,
	serializeMessage,
	serializePrompt,
	type Point,
	type SimParams,
} from "./sim.ts";

const PROVIDER = "mac-studio-sim";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODELS_JSON = path.resolve(HERE, "..", "..", "models.json");

// A preset multiplies the measured speeds; batchSpeedup replaces the
// concurrency table (MTP changes how well streams batch).
type Preset = { prefill?: number; generation?: number; batchSpeedup?: Point[] };
interface SimConfig {
	label: string;
	upstream: { provider: string; model: string };
	upstreamRouting?: Record<string, unknown>; // OpenRouter routing for the sim model only
	simModelId: string;
	charsPerToken: number; // starting estimate; recalibrated from upstream usage
	overheadMs: number;
	measured: { source: string; prefill: Point[]; generation: Point[] };
	presets: Record<"quant" | "mtp" | "table", Record<string, Preset>>;
	defaults: Record<"quant" | "mtp" | "table", string>;
	cache: { maxEntries: number; kvBytesPerToken: number; ssdRestoreGBps: number };
	imageTokens: number;
}

const config = JSON.parse(readFileSync(path.join(HERE, "config.json"), "utf8")) as SimConfig;

const state = {
	enabled: true,
	choice: { ...config.defaults },
	promptCharsPerToken: config.charsPerToken, // recalibrated from upstream usage.input
	outputCharsPerToken: config.charsPerToken, // recalibrated from upstream usage.output
	last: undefined as undefined | { ctx: number; cached: number; restored: boolean; stats: PaceStats },
	// Session totals of simulated vs upstream timing, for /macsim. Reset on session_start.
	totals: emptyTotals(),
};

function emptyTotals() {
	return { requests: 0, limited: 0, limitedTtft: 0, limitedGen: 0, tokens: 0, simGenMs: 0, upGenMs: 0, simTtftMs: 0, upTtftMs: 0, simTotalMs: 0, upTotalMs: 0 };
}
const cache = new PromptCache(config.cache.maxEntries);
let ui: ExtensionContext["ui"] | undefined;

function params(): SimParams {
	let p = 1;
	let g = 1;
	let batch: Point[] = [];
	for (const key of ["quant", "mtp", "table"] as const) {
		const f = config.presets[key][state.choice[key]] ?? {};
		p *= f.prefill ?? 1;
		g *= f.generation ?? 1;
		if (f.batchSpeedup) batch = f.batchSpeedup;
	}
	return {
		overheadMs: config.overheadMs,
		prefill: config.measured.prefill,
		generation: config.measured.generation,
		prefillFactor: p,
		generationFactor: g,
		batchSpeedup: batch,
	};
}

// --- Requests in flight, shared by every pi process (subagents run as children) ---

// One empty file per request in flight, named <pid>-<seq>. The directory can
// vanish under a running pi (tmp cleanup), so it is (re)created per request and
// every failure degrades to "this request runs alone" instead of failing it.
const LEASE_DIR = path.join(process.env.XDG_RUNTIME_DIR || tmpdir(), "mac-studio-sim");
// No request runs this long; an older lease outlived its process (or its PID was reused).
const LEASE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
let leaseSeq = 0;

function acquireLease(): () => void {
	const file = path.join(LEASE_DIR, `${process.pid}-${leaseSeq++}`);
	try {
		mkdirSync(LEASE_DIR, { recursive: true });
		writeFileSync(file, "");
	} catch {
		return () => {};
	}
	return () => {
		try {
			unlinkSync(file);
		} catch {}
	};
}

function activeRequests(): number {
	let names: string[];
	try {
		names = readdirSync(LEASE_DIR);
	} catch {
		return 1;
	}
	let n = 0;
	for (const name of names) {
		const file = path.join(LEASE_DIR, name);
		if (leaseAlive(name, file)) n++;
		else
			try {
				unlinkSync(file); // left behind by a dead process
			} catch {}
	}
	return n;
}

function leaseAlive(name: string, file: string): boolean {
	try {
		process.kill(Number(name.split("-")[0]), 0);
		return Date.now() - statSync(file).mtimeMs < LEASE_MAX_AGE_MS;
	} catch {
		return false;
	}
}

// --- Prompt cache shared by every pi process ----------------------------------------
// oMLX's cache serves every client, and its SSD tier survives restarts. Subagents
// run as separate pi processes, so each process also writes its sessions' latest
// prefix to a file (one per session, <pid>-<session hash>) and reads the other
// processes' files, which outlive pi itself like oMLX's SSD cache does. Failures
// only cost cache hits, never the request.
const CACHE_DIR = path.join(process.env.XDG_RUNTIME_DIR || tmpdir(), "mac-studio-sim-cache");

function persistPrefix(session: string, text: string): void {
	const id = createHash("sha1").update(session).digest("hex").slice(0, 12);
	try {
		mkdirSync(CACHE_DIR, { recursive: true });
		writeFileSync(path.join(CACHE_DIR, `${process.pid}-${id}`), text);
		pruneSharedPrefixes();
	} catch {}
}

// Prefixes cached by other pi processes, live or gone.
function sharedPrefixes(): string[] {
	const texts: string[] = [];
	try {
		for (const name of readdirSync(CACHE_DIR)) {
			if (name.startsWith(`${process.pid}-`)) continue; // ours are in memory
			texts.push(readFileSync(path.join(CACHE_DIR, name), "utf8"));
		}
	} catch {}
	return texts;
}

// Keeps the newest cache.maxEntries files, like a bounded SSD cache.
function pruneSharedPrefixes(): void {
	const files = readdirSync(CACHE_DIR)
		.map((name) => ({ file: path.join(CACHE_DIR, name), at: statSync(path.join(CACHE_DIR, name)).mtimeMs }))
		.sort((x, y) => y.at - x.at);
	for (const { file } of files.slice(config.cache.maxEntries)) unlinkSync(file);
}

// Seconds to load a cached prefix of `tokens` back from SSD: its KV bytes at
// the SSD's read speed, and never more than prefilling it again would take.
function restoreSeconds(tokens: number, p: SimParams): number {
	const load = (tokens * config.cache.kvBytesPerToken) / (config.cache.ssdRestoreGBps * 1e9);
	return Math.min(load, prefillSeconds(0, tokens, p));
}

// --- Status line ---------------------------------------------------------------

// Binary K like context sizes are quoted (65536 = 64K).
const kTok = (n: number) => (n >= 1024 ? `${Math.round(n / 1024)}K` : `${Math.round(n)}`);

// "cached 9K", or "cached 9K from ssd" when the prefix had to be restored.
const cachedText = (tokens: number, restored: boolean) => `cached ${kTok(tokens)}${restored ? " from ssd" : ""}`;

function showStatus(text: string | undefined): void {
	ui?.setStatus(PROVIDER, text);
}

function statusText(): string {
	const parts = [config.label];
	if (!state.enabled) return `${config.label} | off (raw upstream speed)`;
	const last = state.last;
	if (!last) return `${parts[0]} | ready`;
	const s = last.stats;
	parts.push(`ctx ${kTok(last.ctx)}`, cachedText(last.cached, last.restored));
	// ttftMs is 0 only when nothing was shown (it includes the 150 ms overhead).
	if (s.ttftMs > 0) parts.push(`TTFT ${sec(s.ttftMs)}`);
	if (s.aborted) parts.push("aborted");
	else if (s.final?.stopReason === "error") parts.push("error");
	const sim = rate(s.genTokens, s.genMs);
	if (sim) {
		const up = rate(s.genTokens, s.upstreamGenMs);
		parts.push(`${sim} tok/s${up ? ` (upstream ${up})` : ""}`);
	}
	if (s.upstreamTotalMs !== undefined) parts.push(`${signedSec(s.totalMs - s.upstreamTotalMs)} vs upstream`);
	if (s.upstreamLimited) parts.push(`upstream-limited${limitedWhere(s)}`);
	return parts.join(" | ");
}

// Which phase upstream held back: " (TTFT)", " (gen)", " (TTFT+gen)", or "" when
// only the sum of both small waits was noticeable.
function limitedWhere(s: PaceStats): string {
	const where = [s.upstreamLimitedTtft && "TTFT", s.upstreamLimitedGen && "gen"].filter(Boolean);
	return where.length ? ` (${where.join("+")})` : "";
}

const sec = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
// Rounded before the sign is chosen, so -40 ms reads "+0.0s", not "-0.0s".
const signedSec = (ms: number) => {
	const tenths = Math.round(ms / 100);
	return `${tenths >= 0 ? "+" : "-"}${(Math.abs(tenths) / 10).toFixed(1)}s`;
};
// tok/s, or undefined when the span is too short to measure (one burst).
const rate = (tokens: number, ms: number) => (ms >= 50 && tokens > 0 ? Math.round(tokens / (ms / 1000)) : undefined);

function slowdown(simTokS: number | undefined, upTokS: number | undefined): string {
	if (!simTokS || !upTokS) return "";
	return simTokS < upTokS ? ` (${(upTokS / simTokS).toFixed(1)}x slower)` : " (upstream-limited)";
}

// Simulated vs actual upstream timing: last request and session totals.
function throttleText(): string[] {
	const lines: string[] = [];
	const s = state.last?.stats;
	if (s) {
		const simGen = rate(s.genTokens, s.genMs);
		const upGen = rate(s.genTokens, s.upstreamGenMs);
		const ttft =
			s.upstreamTtftMs === undefined
				? `TTFT ${sec(s.ttftMs)} sim`
				: `TTFT ${sec(s.ttftMs)} sim vs ${sec(s.upstreamTtftMs)} upstream (${signedSec(s.ttftMs - s.upstreamTtftMs)})`;
		const gen = simGen
			? `gen ${simGen} tok/s sim vs ${upGen ?? "burst"} upstream${slowdown(simGen, upGen)}`
			: s.genTokens > 0
				? "gen too short to measure"
				: "no generation";
		const turn =
			s.upstreamTotalMs === undefined
				? `turn ${sec(s.totalMs)}`
				: `turn ${sec(s.totalMs)} vs ${sec(s.upstreamTotalMs)} (${signedSec(s.totalMs - s.upstreamTotalMs)} added)`;
		const waited = s.lagMs > 0 ? ` | waited on upstream ${sec(s.ttftLagMs)} before first token, ${sec(s.genLagMs)} during gen` : "";
		lines.push(`last: ${ttft} | ${gen} | ${turn} | ~${Math.round(s.genTokens)} tokens${waited}`);
	}
	const t = state.totals;
	if (t.requests > 0) {
		const simGen = rate(t.tokens, t.simGenMs);
		const upGen = rate(t.tokens, t.upGenMs);
		lines.push(
			`session: ${t.requests} requests, ${signedSec(t.simTotalMs - t.upTotalMs)} added | ` +
				`TTFT avg ${sec(t.simTtftMs / t.requests)} sim vs ${sec(t.upTtftMs / t.requests)} upstream | ` +
				`gen ${simGen ?? "-"} vs ${upGen ?? "-"} tok/s${slowdown(simGen, upGen)} | upstream-limited ${t.limited} (TTFT ${t.limitedTtft}, gen ${t.limitedGen})`,
		);
	}
	return lines;
}

// --- Provider --------------------------------------------------------------------

function streamMacStudio(model: Model<any>, context: Context, options?: SimpleStreamOptions) {
	const upstreamModel: Model<any> = {
		...model,
		id: config.upstream.model,
		provider: config.upstream.provider,
		api: upstreamApi,
	};
	const imagePad = Math.round(config.imageTokens * config.charsPerToken);
	const session = options?.sessionId ?? "default";
	const prompt = serializePrompt(context, imagePad);
	if (!state.enabled) return rawStream(upstreamModel, context, options, session, prompt, imagePad);

	const cpt = state.promptCharsPerToken;
	const promptTokens = prompt.length / cpt;
	const hit = cache.lookup(session, prompt, sharedPrefixes());
	const cachedTokens = Math.min(hit.chars / cpt, promptTokens);
	const p = params();
	const restore = hit.hot ? 0 : restoreSeconds(cachedTokens, p);
	const prefill = p.overheadMs / 1000 + restore + prefillSeconds(cachedTokens, promptTokens, p);
	showStatus(`${config.label} | ctx ${kTok(promptTokens)} | ${cachedText(cachedTokens, restore > 0)} | prefill ~${prefill.toFixed(1)}s`);

	const out = createAssistantMessageEventStream();
	const release = acquireLease();
	const upstreamAbort = linkedAbort(options?.signal);
	paceStream({
		upstream: streamSimple(upstreamModel, context, { ...options, signal: upstreamAbort.signal }),
		push: (e) => out.push(e),
		signal: options?.signal,
		params: p,
		promptTokens,
		cachedTokens,
		restoreSeconds: restore,
		charsPerToken: state.outputCharsPerToken,
		load: activeRequests,
		parsePartialJson: (json) => parseStreamingJson(json),
	})
		.then((stats) => {
			recordResult(stats, { session, prompt, imagePad, promptTokens, cachedTokens, restored: restore > 0 });
			showStatus(statusText());
		})
		.catch((error) => out.push({ type: "error", reason: "error", error: pacerError(model, error) }))
		.finally(() => {
			upstreamAbort.close();
			release();
			out.end();
		});
	return out;
}

// /macsim off: upstream at raw speed, but the simulated cache is kept current.
// On the real Mac these turns would be cached, so /macsim on should not start
// with a cold prefill.
function rawStream(upstreamModel: Model<any>, context: Context, options: SimpleStreamOptions | undefined, session: string, prompt: string, imagePad: number) {
	const raw = streamSimple(upstreamModel, context, options);
	void raw.result().then((final) => remember(session, prompt + serializeMessage(final, imagePad)));
	return raw;
}

// The upstream request's own abort signal: Esc (the caller's signal) is
// forwarded to it, and close() cuts it when pacing ends for any reason (a
// no-op if upstream already finished), so no OpenRouter request outlives us.
function linkedAbort(callerSignal: AbortSignal | undefined): { signal: AbortSignal; close: () => void } {
	const controller = new AbortController();
	const forward = () => controller.abort();
	if (callerSignal?.aborted) controller.abort();
	else callerSignal?.addEventListener("abort", forward, { once: true });
	return {
		signal: controller.signal,
		close: () => {
			callerSignal?.removeEventListener("abort", forward);
			controller.abort();
		},
	};
}

function remember(session: string, text: string): void {
	cache.remember(session, text);
	persistPrefix(session, text);
}

type Request = { session: string; prompt: string; imagePad: number; promptTokens: number; cachedTokens: number; restored: boolean };

// After a request: remember the prompt plus response for the next cache lookup,
// recalibrate chars/token from upstream's usage, keep the last request's numbers
// for the footer and add it to the session totals for /macsim.
function recordResult(stats: PaceStats, r: Request): void {
	const final = stats.final;
	if (final) {
		remember(r.session, r.prompt + serializeMessage(final, r.imagePad));
		calibrate(final, r.prompt.length, stats.aborted);
		const u = final.usage;
		const input = u.input + u.cacheRead + u.cacheWrite;
		const ctx = input > 0 ? input + u.output : r.promptTokens + stats.genTokens;
		state.last = { ctx, cached: r.cachedTokens, restored: r.restored, stats };
	}
	// Only completed requests count, so both sides cover the same work.
	if (stats.aborted || stats.upstreamTotalMs === undefined || stats.upstreamTtftMs === undefined) return;
	const t = state.totals;
	t.requests++;
	if (stats.upstreamLimited) t.limited++;
	if (stats.upstreamLimitedTtft) t.limitedTtft++;
	if (stats.upstreamLimitedGen) t.limitedGen++;
	t.tokens += stats.genTokens;
	t.simGenMs += stats.genMs;
	t.upGenMs += stats.upstreamGenMs;
	t.simTtftMs += stats.ttftMs;
	t.upTtftMs += stats.upstreamTtftMs;
	t.simTotalMs += stats.totalMs;
	t.upTotalMs += stats.upstreamTotalMs;
}

// Chars per token from upstream's reported usage, clamped to a sane range: the
// prompt side from input tokens, the output side (text, thinking, tool-call
// JSON, which pace generation) from output tokens. Aborted answers are skipped:
// their shown content is shorter than what upstream billed.
function calibrate(final: AssistantMessage, promptChars: number, aborted: boolean): void {
	const clamp = (x: number) => Math.min(6, Math.max(2, x));
	const u = final.usage;
	const input = u.input + u.cacheRead + u.cacheWrite;
	if (input > 0) state.promptCharsPerToken = clamp(promptChars / input);
	if (aborted || u.output < 20) return; // too few tokens to measure
	let chars = 0;
	for (const b of final.content) {
		if (b.type === "text") chars += b.text.length;
		else if (b.type === "thinking") chars += b.thinking.length;
		else if (b.type === "toolCall") chars += JSON.stringify(b.arguments).length;
	}
	if (chars > 0) state.outputCharsPerToken = clamp(chars / u.output);
}

// The error message pi stores when the pacer itself fails (not upstream).
function pacerError(model: Model<any>, error: unknown): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "error",
		errorMessage: `mac-studio-sim: ${error instanceof Error ? error.message : String(error)}`,
		timestamp: Date.now(),
	};
}

// Reuse the upstream model exactly as models.json defines it.
const models = JSON.parse(readFileSync(MODELS_JSON, "utf8"));

type Compat = Record<string, any> | undefined;
// Same merge as pi's model registry: model compat over provider compat, with the
// OpenRouter and Vercel routing objects merged key by key.
function mergeCompat(base: Compat, override: Compat): Compat {
	if (!override) return base;
	const merged: Record<string, any> = { ...base, ...override };
	for (const key of ["openRouterRouting", "vercelGatewayRouting"]) {
		if (base?.[key] || override[key]) merged[key] = { ...base?.[key], ...override[key] };
	}
	return merged;
}
const upstreamProvider = models.providers?.[config.upstream.provider];
const upstreamModelConfig = upstreamProvider?.models?.find((m: { id: string }) => m.id === config.upstream.model);
const upstreamApi: string = upstreamModelConfig?.api ?? upstreamProvider?.api ?? "openai-completions";

function describe(): string {
	const p = params();
	const depths = [4096, 16384, 65536, 131072, 262144];
	const ttft = depths.map((d) => `${kTok(d)} ${(p.overheadMs / 1000 + prefillSeconds(0, d, p)).toFixed(1)}s`).join(", ");
	const tps = depths.map((d) => `${kTok(d)} ${Math.round(generationRate(d, p))}`).join(", ");
	const batch = [2, 4, 8].map((n) => `${n}x ${batchSpeedup(n, p).toFixed(2)}`).join(", ");
	return [
		statusText(),
		...throttleText(),
		`simulation ${state.enabled ? "on" : "off"}; preset quant=${state.choice.quant} mtp=${state.choice.mtp} table=${state.choice.table}` +
			` (prefill x${p.prefillFactor.toFixed(2)}, generation x${p.generationFactor.toFixed(2)})`,
		`cold TTFT: ${ttft}`,
		`generation tok/s: ${tps}`,
		`parallel streams, aggregate speedup: ${batch}; requests in flight ${activeRequests()}`,
		`chars/token: prompt ${state.promptCharsPerToken.toFixed(2)}, output ${state.outputCharsPerToken.toFixed(2)}; upstream ${config.upstream.provider}/${config.upstream.model}`,
	].join("\n");
}

const USAGE = "/macsim [on|off|miss|quant 4bit|8bit|mtp on|off|table ssd|ram]";

export default function macStudioSim(pi: ExtensionAPI): void {
	if (!upstreamModelConfig) {
		// Nothing to wrap; stay out of the way.
		console.warn(`mac-studio-sim: ${config.upstream.provider}/${config.upstream.model} not found in models.json`);
		return;
	}

	pi.registerProvider(PROVIDER, {
		name: "Mac Studio simulator",
		// Same request settings as the upstream provider (headers, auth, key).
		baseUrl: upstreamProvider.baseUrl,
		apiKey: upstreamProvider.apiKey,
		headers: upstreamProvider.headers,
		authHeader: upstreamProvider.authHeader,
		api: PROVIDER,
		models: [
			{
				...upstreamModelConfig,
				id: config.simModelId,
				name: `${upstreamModelConfig.name} [${config.label}]`,
				api: PROVIDER,
				// pi's merge, plus the sim's own OpenRouter routing (lowest latency
				// first, so OpenRouter holds back the simulated TTFT less often).
				compat: mergeCompat(
					mergeCompat(upstreamProvider.compat, upstreamModelConfig.compat),
					config.upstreamRouting ? { openRouterRouting: config.upstreamRouting } : undefined,
				),
			},
		],
		streamSimple: streamMacStudio,
	});

	const refresh = (ctx: ExtensionContext) => {
		ui = ctx.ui;
		showStatus(ctx.model?.provider === PROVIDER ? statusText() : undefined);
	};
	pi.on("session_start", async (_event, ctx) => {
		// A new session (also /new, /resume) starts its own numbers.
		state.last = undefined;
		state.totals = emptyTotals();
		refresh(ctx);
	});
	pi.on("model_select", async (_event, ctx) => refresh(ctx));

	pi.registerCommand("macsim", {
		description: `Mac Studio speed simulation: ${USAGE}`,
		handler: async (args, ctx) => handleMacsim(args, ctx),
	});
}

// /macsim: change a setting (if given), then show the footer, the simulated vs
// upstream comparison and the model's numbers.
function handleMacsim(args: string, ctx: ExtensionContext): void {
	ui = ctx.ui;
	const [cmd, value] = args.trim().split(/\s+/);
	const choose = (key: "quant" | "mtp" | "table", v: string | undefined) => {
		if (!v || !config.presets[key][v]) {
			ctx.ui.notify(`${key}: one of ${Object.keys(config.presets[key]).join(", ")}`, "error");
			return false;
		}
		state.choice[key] = v;
		return true;
	};
	switch (cmd) {
		case undefined:
		case "":
		case "show":
			break;
		case "on":
		case "off":
			state.enabled = cmd === "on";
			break;
		case "miss":
			cache.forceMiss();
			ctx.ui.notify("Next request will be a cold prefill (cache miss).", "info");
			break;
		case "4bit":
		case "8bit":
			state.choice.quant = cmd;
			break;
		case "quant":
		case "mtp":
		case "table":
			if (!choose(cmd, value)) return;
			break;
		default:
			ctx.ui.notify(USAGE, "error");
			return;
	}
	showStatus(ctx.model?.provider === PROVIDER ? statusText() : undefined);
	ctx.ui.notify(describe(), "info");
}
