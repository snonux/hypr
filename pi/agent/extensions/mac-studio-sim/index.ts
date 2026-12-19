import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AssistantMessage,
	type TranscriptContext,
	createAssistantMessageEventStream,
	type Model,
	parseStreamingJson,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	batchSpeedup,
	cleanTable,
	countImages,
	generationRate,
	linkedAbort,
	type PaceStats,
	paceStream,
	PromptCache,
	prefilledTokens,
	prefillSeconds,
	promptTokens,
	serializeMessage,
	serializePrompt,
	type Point,
	type SimParams,
	type ThinkingHistory,
} from "./sim.ts";

const PROVIDER = "mac-studio-sim";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODELS_JSON = path.resolve(HERE, "..", "..", "models.json");

// A preset multiplies the measured speeds; batchSpeedup replaces the
// concurrency table (MTP or DFlash change how well streams batch).
type Preset = { prefill?: number; generation?: number; batchSpeedup?: Point[] };

// One simulated model: its upstream, its measured oMLX table and its presets.
// Preset groups are per model (Qwen4 has mtp and table, Gemma 4 has spec).
interface ModelConfig {
	upstream: { provider: string; model: string };
	upstreamRouting?: Record<string, unknown>; // OpenRouter routing for this sim model only
	contextWindow?: number; // what fits in the simulated Mac's memory, if less than upstream's window
	charsPerToken: number; // starting estimate; recalibrated from upstream usage
	kvBytesPerToken: number; // KV cache size, for restoring a prefix from SSD
	thinkingHistory?: ThinkingHistory; // how the chat template renders earlier thinking
	measured: { source: string; prefill: Point[]; generation: Point[] };
	presets: Record<string, Record<string, Preset>>;
	defaults: Record<string, string>;
}
interface SimConfig {
	label: string;
	overheadMs: number;
	imageTokens: number;
	cache: { maxEntries: number; blockChars: number; ssdRestoreGBps: number };
	models: Record<string, ModelConfig>; // keyed by sim model id
}

const config = JSON.parse(readFileSync(path.join(HERE, "config.json"), "utf8")) as SimConfig;

// Weight of the configured chars/token in the output calibration, in tokens:
// a few short answers barely move it, a few thousand tokens of output outweigh it.
const OUTPUT_PRIOR_TOKENS = 200;

// On/off is one switch for every sim model; everything else is per model.
const state = { enabled: true };

// A sim model at runtime: its config and benchmark tables, the preset choice,
// the chars/token calibration, its own prompt cache (KV of one model is no use
// to another) and the numbers of its last request and of the session.
type SimModel = ReturnType<typeof newSimModel>;

function newSimModel(id: string, cfg: ModelConfig) {
	// Benchmark tables as pasted into config.json may be unsorted or hold bad rows;
	// cleanTable sorts and filters them. Empty tables leave nothing to simulate.
	const measured = { prefill: cleanTable(cfg.measured?.prefill), generation: cleanTable(cfg.measured?.generation) };
	const problems = [
		measured.prefill.length === 0 && "measured.prefill has no valid [context, tok/s] row",
		measured.generation.length === 0 && "measured.generation has no valid [context, tok/s] row",
		measured.prefill.length !== (cfg.measured?.prefill?.length ?? 0) && "some measured.prefill rows were invalid and ignored",
		measured.generation.length !== (cfg.measured?.generation?.length ?? 0) && "some measured.generation rows were invalid and ignored",
	].filter((x): x is string => typeof x === "string");
	return {
		id,
		cfg,
		measured,
		problems,
		cache: new PromptCache(config.cache.maxEntries, config.cache.blockChars),
		// Each model shares its prefixes with other pi processes in its own directory.
		cacheDir: path.join(CACHE_ROOT, id),
		choice: { ...cfg.defaults },
		promptCharsPerToken: cfg.charsPerToken, // recalibrated from upstream usage.input
		outputCharsPerToken: cfg.charsPerToken, // recalibrated from upstream usage.output
		// Output chars and tokens of all answers so far, starting with a prior of
		// OUTPUT_PRIOR_TOKENS at the configured ratio (see calibrate).
		outputSample: { chars: cfg.charsPerToken * OUTPUT_PRIOR_TOKENS, tokens: OUTPUT_PRIOR_TOKENS },
		last: undefined as undefined | { ctx: number; cached: number; restored: boolean; stats: PaceStats },
		// Session totals of simulated vs upstream timing, for /macsim. Reset on session_start.
		totals: emptyTotals(),
	};
}

function emptyTotals() {
	return { requests: 0, limited: 0, limitedTtft: 0, limitedGen: 0, tokens: 0, simGenMs: 0, upGenMs: 0, simTtftMs: 0, upTtftMs: 0, simTotalMs: 0, upTotalMs: 0 };
}

let ui: ExtensionContext["ui"] | undefined;
// pi's model registry, from the first session_start: upstream requests go through
// it, so the upstream provider resolves its own auth, headers and request hooks.
let registry: ExtensionContext["modelRegistry"] | undefined;

function params(m: SimModel): SimParams {
	let p = 1;
	let g = 1;
	let batch: Point[] = [];
	for (const [key, value] of Object.entries(m.choice)) {
		const f = m.cfg.presets[key]?.[value] ?? {};
		p *= f.prefill ?? 1;
		g *= f.generation ?? 1;
		if (f.batchSpeedup) batch = cleanTable(f.batchSpeedup);
	}
	return {
		overheadMs: config.overheadMs,
		prefill: m.measured.prefill,
		generation: m.measured.generation,
		prefillFactor: p,
		generationFactor: g,
		batchSpeedup: batch,
	};
}

// --- Requests in flight, shared by every pi process (subagents run as children) ---
// Counted across all sim models: both would run on the same Mac and share its GPU.

// One empty file per request in flight, named <pid>-<seq>. The directory can
// vanish under a running pi (tmp cleanup), so it is (re)created per request and
// every failure degrades to "this request runs alone" instead of failing it.
const LEASE_DIR = path.join(process.env.XDG_RUNTIME_DIR || tmpdir(), "mac-studio-sim");
// A held lease is touched every few seconds; one not touched for LEASE_MAX_AGE_MS
// belongs to a process that died mid-request, even if its PID was reused since.
const LEASE_REFRESH_MS = 5_000;
const LEASE_MAX_AGE_MS = 30_000;
let leaseSeq = 0;

function acquireLease(): () => void {
	const file = path.join(LEASE_DIR, `${process.pid}-${leaseSeq++}`);
	try {
		mkdirSync(LEASE_DIR, { recursive: true });
		writeFileSync(file, "");
	} catch {
		return () => {};
	}
	const heartbeat = setInterval(() => {
		try {
			const now = new Date();
			utimesSync(file, now, now);
		} catch {}
	}, LEASE_REFRESH_MS);
	heartbeat.unref?.();
	return () => {
		clearInterval(heartbeat);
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
// prefix to a file (one per session, <pid>-<session hash>, in the model's own
// directory under CACHE_ROOT) and reads the other processes' files, which outlive
// pi itself like oMLX's SSD cache does. Failures only cost cache hits, never the
// request.
const CACHE_ROOT = path.join(process.env.XDG_RUNTIME_DIR || tmpdir(), "mac-studio-sim-cache");

// The files hold block hashes (see PromptCache), one per line: small, and
// compared without the text. Each file is read again only when it changed.
function persistPrefix(m: SimModel, session: string, hashes: string[]): void {
	const id = createHash("sha1").update(session).digest("hex").slice(0, 12);
	try {
		mkdirSync(m.cacheDir, { recursive: true });
		writeFileSync(path.join(m.cacheDir, `${process.pid}-${id}`), hashes.join("\n"));
		pruneSharedPrefixes(m.cacheDir);
	} catch {}
}

// Keyed by full path, so the models' directories do not mix.
const sharedSeen = new Map<string, { mtimeMs: number; hashes: string[] }>();

// Block hashes of this model cached by other pi processes, live or gone. A file
// that vanishes or fails to read (pruned meanwhile) is skipped; the others still count.
function sharedPrefixes(m: SimModel): string[][] {
	let files: string[] = [];
	try {
		files = readdirSync(m.cacheDir)
			.filter((name) => !name.startsWith(`${process.pid}-`)) // ours are in memory
			.map((name) => path.join(m.cacheDir, name));
	} catch {}
	const result: string[][] = [];
	for (const file of files) {
		try {
			const mtimeMs = statSync(file).mtimeMs;
			let seen = sharedSeen.get(file);
			if (seen?.mtimeMs !== mtimeMs) {
				const text = readFileSync(file, "utf8");
				seen = { mtimeMs, hashes: text ? text.split("\n") : [] };
				sharedSeen.set(file, seen);
			}
			result.push(seen.hashes);
		} catch {}
	}
	for (const file of sharedSeen.keys()) if (path.dirname(file) === m.cacheDir && !files.includes(file)) sharedSeen.delete(file);
	return result;
}

// Keeps the newest cache.maxEntries files per model, like a bounded SSD cache.
function pruneSharedPrefixes(dir: string): void {
	const files: { file: string; at: number }[] = [];
	for (const name of readdirSync(dir)) {
		try {
			files.push({ file: path.join(dir, name), at: statSync(path.join(dir, name)).mtimeMs });
		} catch {}
	}
	files.sort((x, y) => y.at - x.at);
	for (const { file } of files.slice(config.cache.maxEntries)) {
		try {
			unlinkSync(file);
		} catch {}
	}
}

// Seconds to load a cached prefix of `tokens` back from SSD: its KV bytes at
// the SSD's read speed, and never more than prefilling it again would take.
function restoreSeconds(m: SimModel, tokens: number, p: SimParams): number {
	const load = (tokens * m.cfg.kvBytesPerToken) / (config.cache.ssdRestoreGBps * 1e9);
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

// The footer for the selected model, or none when it is not a sim model.
function showStatusFor(model: { provider: string; id: string } | undefined): void {
	const m = model?.provider === PROVIDER ? sims.get(model.id) : undefined;
	showStatus(m ? statusText(m) : undefined);
}

function statusText(m: SimModel): string {
	const parts = [config.label];
	if (!state.enabled) return `${config.label} | off (raw upstream speed)`;
	const last = m.last;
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
function throttleText(m: SimModel): string[] {
	const lines: string[] = [];
	const s = m.last?.stats;
	if (s) lines.push(lastRequestText(s));
	const t = m.totals;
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

function lastRequestText(s: PaceStats): string {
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
	return `last: ${ttft} | ${gen} | ${turn} | ~${Math.round(s.genTokens)} tokens${waited}`;
}

// --- Provider --------------------------------------------------------------------

// The upstream model as pi resolves it, with the sim model's own OpenRouter
// routing on top, if it has one (lowest latency first, so OpenRouter holds back
// the simulated TTFT less often).
function upstreamModel(m: SimModel): Model<any> {
	const { provider, model } = m.cfg.upstream;
	const found = registry?.find(provider, model);
	if (!found) throw new Error(`${provider}/${model} not found in pi's model registry`);
	if (!m.cfg.upstreamRouting) return found;
	return { ...found, compat: mergeCompat(found.compat, { openRouterRouting: m.cfg.upstreamRouting }) };
}

// The upstream request, through pi's registry. pi resolved apiKey, headers and
// env for mac-studio-sim (the provider-level ones, which belong to one upstream
// only); they are dropped so each upstream provider resolves its own. Everything
// else (signal, session, reasoning, request hooks) passes through.
function upstreamStream(m: SimModel, context: TranscriptContext, options: SimpleStreamOptions | undefined, signal: AbortSignal | undefined) {
	const { apiKey: _k, headers: _h, env: _e, ...rest } = (options ?? {}) as SimpleStreamOptions & { env?: unknown };
	if (!registry) throw new Error("no model registry yet (session not started)");
	return registry.streamSimple(upstreamModel(m), context, { ...rest, signal });
}

function streamMacStudio(model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions) {
	const m = sims.get(model.id);
	if (!m) throw new Error(`mac-studio-sim: unknown model ${model.id}`);
	const session = options?.sessionId ?? "default";
	// The upstream API applies its model's compat when it builds the real request.
	const upstreamCompat = registry?.find(m.cfg.upstream.provider, m.cfg.upstream.model)?.compat as { supportsMidConvoSystemMessages?: boolean } | undefined;
	const prompt = serializePrompt(context, upstreamCompat?.supportsMidConvoSystemMessages, m.cfg.thinkingHistory);
	if (!state.enabled) return rawStream(m, context, options, session, prompt);

	const r = planRequest(m, session, prompt);
	const prefill = r.params.overheadMs / 1000 + r.restore + prefillSeconds(r.cachedTokens, r.promptTokens, r.params);
	showStatus(`${config.label} | ctx ${kTok(r.promptTokens)} | ${cachedText(r.cachedTokens, r.restore > 0)} | prefill ~${prefill.toFixed(1)}s`);

	const out = createAssistantMessageEventStream();
	const release = acquireLease();
	const upstreamAbort = linkedAbort(options?.signal);
	paceStream({
		// Started on first read, so a setup failure (no registry, unknown model)
		// becomes the pacer's error event and the lease and link are still released.
		upstream: (async function* () {
			yield* upstreamStream(m, context, options, upstreamAbort.signal);
		})(),
		push: (e) => out.push(e),
		signal: options?.signal,
		params: r.params,
		promptTokens: r.promptTokens,
		cachedTokens: r.cachedTokens,
		restoreSeconds: r.restore,
		charsPerToken: m.outputCharsPerToken,
		load: activeRequests,
		parsePartialJson: (json) => parseStreamingJson(json),
	})
		.then((stats) => {
			recordResult(m, stats, r);
			showStatus(statusText(m));
		})
		.catch((error) => out.push({ type: "error", reason: "error", error: pacerError(model, error) }))
		.finally(() => {
			upstreamAbort.close();
			release();
			out.end();
		});
	return out;
}

// What the simulated Mac does with this prompt: its tokens, how much of it is
// cached, and whether that prefix must first be loaded back from SSD.
function planRequest(m: SimModel, session: string, prompt: string): Request {
	const tokens = (text: string) => promptTokens(text, m.promptCharsPerToken, config.imageTokens);
	const hit = m.cache.lookup(session, prompt, sharedPrefixes(m));
	const p = params(m);
	const cachedTokens = tokens(prompt.slice(0, hit.chars));
	return {
		session,
		prompt,
		promptTokens: tokens(prompt),
		cachedTokens,
		cachedChars: hit.chars,
		restore: hit.hot ? 0 : restoreSeconds(m, cachedTokens, p),
		params: p,
	};
}

// /macsim off: upstream at raw speed, but the simulated cache is kept current.
// On the real Mac these turns would be cached, so /macsim on should not start
// with a cold prefill.
function rawStream(m: SimModel, context: TranscriptContext, options: SimpleStreamOptions | undefined, session: string, prompt: string) {
	const raw = upstreamStream(m, context, options, options?.signal);
	void raw.result().then((final) => remember(m, session, prompt + serializeMessage(final)));
	return raw;
}

function remember(m: SimModel, session: string, text: string): void {
	persistPrefix(m, session, m.cache.remember(session, text));
}

// One paced request: its prompt, what was cached, and the simulation settings used.
type Request = {
	session: string;
	prompt: string;
	promptTokens: number;
	cachedTokens: number;
	cachedChars: number;
	restore: number; // seconds to load the cached prefix from SSD (0 when hot)
	params: SimParams;
};

// After a request: remember what is now in the simulated KV cache, recalibrate
// chars/token from upstream's usage, keep the last request's numbers for the
// footer and add it to the session totals for /macsim.
function recordResult(m: SimModel, stats: PaceStats, r: Request): void {
	const final = stats.final;
	if (final) {
		rememberPrefilled(m, stats, r, final);
		calibrate(m, final, r.prompt, stats.aborted);
		const u = final.usage;
		const input = u.input + u.cacheRead + u.cacheWrite;
		const ctx = input > 0 ? input + u.output : r.promptTokens + stats.genTokens;
		m.last = { ctx, cached: r.cachedTokens, restored: r.restore > 0, stats };
	}
	// Only completed requests count, so both sides cover the same work.
	if (stats.aborted || stats.upstreamTotalMs === undefined || stats.upstreamTtftMs === undefined) return;
	const t = m.totals;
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

// A finished prefill leaves the whole prompt plus what was generated in the KV
// cache (thinking included: a "turn" template drops it only once a new user
// message arrives). One cut short (Esc during prefill, or an upstream error
// before any output, which pi then retries) leaves only the cached prefix plus
// the part the simulated Mac got through; the retry must pay for the rest.
function rememberPrefilled(m: SimModel, stats: PaceStats, r: Request, final: AssistantMessage): void {
	if (stats.prefillWorkLeft <= 0) {
		remember(m, r.session, r.prompt + serializeMessage(final));
		return;
	}
	const fixed = r.params.overheadMs / 1000 + r.restore; // paid before any token is prefilled
	const done = stats.prefillWork - stats.prefillWorkLeft - fixed;
	const tokens = prefilledTokens(r.cachedTokens, r.promptTokens, done, r.params);
	const chars = Math.floor(Math.min(r.prompt.length, r.cachedChars + (tokens - r.cachedTokens) * m.promptCharsPerToken));
	if (chars > r.cachedChars) remember(m, r.session, r.prompt.slice(0, chars));
}

// Chars per token from upstream's reported usage, clamped to a sane range: the
// prompt side from this prompt's input tokens, the output side (text, thinking,
// tool-call JSON, which pace generation) from the output tokens of all answers
// so far. A short tool call is billed for its call syntax but shows few chars
// (one came out at 1.25), so a single answer must not set the ratio. Aborted
// answers are skipped: their shown content is shorter than what upstream billed.
// An upstream that reports no usage leaves both ratios at their last value.
function calibrate(m: SimModel, final: AssistantMessage, prompt: string, aborted: boolean): void {
	const clamp = (x: number) => Math.min(6, Math.max(2, x));
	const u = final.usage;
	// Images count as imageTokens each; the ratio is for the text around them.
	const { images, textChars } = countImages(prompt);
	const textTokens = u.input + u.cacheRead + u.cacheWrite - images * config.imageTokens;
	if (textTokens > 0) m.promptCharsPerToken = clamp(textChars / textTokens);
	if (aborted || u.output <= 0) return;
	let chars = 0;
	for (const b of final.content) {
		if (b.type === "text") chars += b.text.length;
		else if (b.type === "thinking") chars += b.thinking.length;
		else if (b.type === "toolCall") chars += JSON.stringify(b.arguments).length;
	}
	m.outputSample.chars += chars;
	m.outputSample.tokens += u.output;
	m.outputCharsPerToken = clamp(m.outputSample.chars / m.outputSample.tokens);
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

// --- Models ----------------------------------------------------------------------
// Each sim model is listed with its upstream model's metadata from models.json
// (context window, cost, reasoning, compat), so pi sizes and prices it the same.
// A model whose upstream is missing there, or whose tables are empty, is skipped
// with a warning; the others still load.
const modelsJson = JSON.parse(readFileSync(MODELS_JSON, "utf8"));
const sims = new Map<string, SimModel>();
// provider and model are models.json entries, as pi reads them (untyped JSON).
const simEntries: { provider: any; model: any; sim: SimModel }[] = [];

for (const [id, cfg] of Object.entries(config.models ?? {})) {
	const provider = modelsJson.providers?.[cfg.upstream?.provider];
	const model = provider?.models?.find((x: { id: string }) => x.id === cfg.upstream.model);
	if (!model) {
		console.warn(`mac-studio-sim: ${id}: ${cfg.upstream?.provider}/${cfg.upstream?.model} not found in models.json`);
		continue;
	}
	const sim = newSimModel(id, cfg);
	for (const problem of sim.problems) console.warn(`mac-studio-sim: config.json: ${id}: ${problem}`);
	if (sim.measured.prefill.length === 0 || sim.measured.generation.length === 0) continue; // nothing to simulate with
	sims.set(id, sim);
	simEntries.push({ provider, model, sim });
}

function describe(m: SimModel): string {
	const p = params(m);
	const depths = [4096, 16384, 65536, 131072, 262144];
	const ttft = depths.map((d) => `${kTok(d)} ${(p.overheadMs / 1000 + prefillSeconds(0, d, p)).toFixed(1)}s`).join(", ");
	const tps = depths.map((d) => `${kTok(d)} ${Math.round(generationRate(d, p))}`).join(", ");
	const batch = [2, 4, 8].map((n) => `${n}x ${batchSpeedup(n, p).toFixed(2)}`).join(", ");
	const preset = Object.entries(m.choice).map(([k, v]) => `${k}=${v}`).join(" ");
	return [
		statusText(m),
		...throttleText(m),
		`${m.id}: simulation ${state.enabled ? "on" : "off"}; preset ${preset}` +
			` (prefill x${p.prefillFactor.toFixed(2)}, generation x${p.generationFactor.toFixed(2)})`,
		`cold TTFT: ${ttft}`,
		`generation tok/s: ${tps}`,
		`parallel streams, aggregate speedup: ${batch}; requests in flight ${activeRequests()}`,
		`chars/token: prompt ${m.promptCharsPerToken.toFixed(2)}, output ${m.outputCharsPerToken.toFixed(2)}; upstream ${m.cfg.upstream.provider}/${m.cfg.upstream.model}`,
	].join("\n");
}

// "/macsim [on|off|miss|quant 4bit|8bit|spec dflash|off]" for the given model's preset groups.
function usage(m: SimModel): string {
	const groups = Object.entries(m.cfg.presets).map(([key, values]) => `${key} ${Object.keys(values).join("|")}`);
	return `/macsim [on|off|miss|${groups.join("|")}]`;
}

export default function macStudioSim(pi: ExtensionAPI): void {
	if (simEntries.length === 0) return; // nothing to wrap; stay out of the way

	// pi lists a provider as configured by its own endpoint and key, and a provider
	// has only one: the first sim model's upstream provides them. Requests go
	// through pi's registry to each model's own upstream (upstreamStream), which
	// resolves its own auth, so the other upstreams are not affected.
	const first = simEntries[0].provider;
	pi.registerProvider(PROVIDER, {
		name: "Mac Studio simulator",
		baseUrl: first.baseUrl,
		apiKey: first.apiKey,
		headers: first.headers,
		authHeader: first.authHeader,
		api: PROVIDER,
		models: simEntries.map(({ provider, model, sim }) => ({
			...model,
			id: sim.id,
			name: `${model.name} [${config.label}]`,
			// The Mac's memory, not the cloud's, bounds the context: pi then compacts where the Mac would have to.
			contextWindow: Math.min(model.contextWindow, sim.cfg.contextWindow ?? model.contextWindow),
			api: PROVIDER,
			// pi's merge, so the sim model reports the upstream model's behavior.
			compat: mergeCompat(provider.compat, model.compat),
		})),
		streamSimple: streamMacStudio,
	});

	const refresh = (ctx: ExtensionContext) => {
		ui = ctx.ui;
		registry = ctx.modelRegistry;
		showStatusFor(ctx.model);
	};
	pi.on("session_start", async (_event, ctx) => {
		// A new session (also /new, /resume) starts its own numbers.
		for (const m of sims.values()) {
			m.last = undefined;
			m.totals = emptyTotals();
		}
		refresh(ctx);
	});
	pi.on("model_select", async (_event, ctx) => refresh(ctx));

	pi.registerCommand("macsim", {
		description: "Mac Studio speed simulation: /macsim [on|off|miss|<preset> <value>], /macsim alone lists them",
		handler: async (args, ctx) => handleMacsim(args, ctx),
	});
}

// The sim model /macsim talks about: the selected one, else the first.
function currentSim(ctx: ExtensionContext): SimModel {
	const selected = ctx.model?.provider === PROVIDER ? sims.get(ctx.model.id) : undefined;
	return selected ?? simEntries[0].sim;
}

// /macsim: change a setting (if given), then show the footer, the simulated vs
// upstream comparison and the model's numbers. Preset groups are the selected
// model's own (quant, mtp, table for Qwen4; quant, spec for Gemma 4).
function handleMacsim(args: string, ctx: ExtensionContext): void {
	ui = ctx.ui;
	const m = currentSim(ctx);
	const [cmd, value] = args.trim().split(/\s+/);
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
			m.cache.forceMiss();
			ctx.ui.notify(`Next ${m.id} request will be a cold prefill (cache miss).`, "info");
			break;
		case "4bit":
		case "8bit":
			if (!choosePreset(m, "quant", cmd, ctx)) return;
			break;
		default:
			if (!m.cfg.presets[cmd]) {
				ctx.ui.notify(usage(m), "error");
				return;
			}
			if (!choosePreset(m, cmd, value, ctx)) return;
	}
	showStatusFor(ctx.model);
	ctx.ui.notify(describe(m), "info");
}

function choosePreset(m: SimModel, key: string, value: string | undefined, ctx: ExtensionContext): boolean {
	const group = m.cfg.presets[key];
	if (!group || !value || !group[value]) {
		ctx.ui.notify(group ? `${key}: one of ${Object.keys(group).join(", ")}` : usage(m), "error");
		return false;
	}
	m.choice[key] = value;
	return true;
}
