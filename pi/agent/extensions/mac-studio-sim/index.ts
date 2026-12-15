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
	generationRate,
	type PaceStats,
	paceStream,
	PromptCache,
	prefillSeconds,
	serializeMessage,
	serializePrompt,
	type SimParams,
} from "./sim.ts";

const PROVIDER = "mac-studio-sim";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODELS_JSON = path.resolve(HERE, "..", "..", "models.json");

type Factors = { prefill?: number; generation?: number };
interface SimConfig {
	label: string;
	upstream: { provider: string; model: string };
	simModelId: string;
	charsPerToken: number;
	overheadMs: number;
	prefill: { P0: number; K: number };
	generation: { G0: number; J: number };
	presets: Record<"quant" | "mtp" | "table", Record<string, Factors>>;
	defaults: Record<"quant" | "mtp" | "table", string>;
	concurrencyExponent: number;
	imageTokens: number;
}

const config = JSON.parse(readFileSync(path.join(HERE, "config.json"), "utf8")) as SimConfig;

const state = {
	enabled: true,
	choice: { ...config.defaults },
	promptCharsPerToken: config.charsPerToken, // recalibrated from upstream usage
	last: undefined as undefined | { ctx: number; cached: number; stats: PaceStats },
	// Session totals of simulated vs upstream timing, for /macsim. Reset on session_start.
	totals: emptyTotals(),
};

function emptyTotals() {
	return { requests: 0, limited: 0, limitedTtft: 0, limitedGen: 0, tokens: 0, simGenMs: 0, upGenMs: 0, simTtftMs: 0, upTtftMs: 0, simTotalMs: 0, upTotalMs: 0 };
}
const cache = new PromptCache();
let ui: ExtensionContext["ui"] | undefined;

function params(): SimParams {
	let p = 1;
	let g = 1;
	for (const key of ["quant", "mtp", "table"] as const) {
		const f = config.presets[key][state.choice[key]] ?? {};
		p *= f.prefill ?? 1;
		g *= f.generation ?? 1;
	}
	return {
		P0: config.prefill.P0 * p,
		K: config.prefill.K,
		G0: config.generation.G0 * g,
		J: config.generation.J,
		overheadMs: config.overheadMs,
		concurrencyExponent: config.concurrencyExponent,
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

// --- Status line ---------------------------------------------------------------

const kTok = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}K` : `${Math.round(n)}`);

function showStatus(text: string | undefined): void {
	ui?.setStatus(PROVIDER, text);
}

function statusText(): string {
	const parts = [config.label];
	if (!state.enabled) return `${config.label} | off (raw upstream speed)`;
	const last = state.last;
	if (!last) return `${parts[0]} | ready`;
	const s = last.stats;
	parts.push(`ctx ${kTok(last.ctx)}`, `cached ${kTok(last.cached)}`);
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
	const cachedTokens = Math.min(cache.cachedChars(session, prompt) / cpt, promptTokens);
	const p = params();
	const prefill = p.overheadMs / 1000 + prefillSeconds(cachedTokens, promptTokens, p);
	showStatus(`${config.label} | ctx ${kTok(promptTokens)} | cached ${kTok(cachedTokens)} | prefill ~${prefill.toFixed(1)}s`);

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
		charsPerToken: config.charsPerToken,
		load: activeRequests,
		parsePartialJson: (json) => parseStreamingJson(json),
	})
		.then((stats) => {
			recordResult(stats, session, prompt, imagePad, promptTokens, cachedTokens);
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
	void raw.result().then((final) => cache.remember(session, prompt + serializeMessage(final, imagePad)));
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

// After a request: remember the prompt plus response for the next cache lookup,
// recalibrate chars/token from upstream's usage, keep the last request's numbers
// for the footer and add it to the session totals for /macsim.
function recordResult(stats: PaceStats, session: string, prompt: string, imagePad: number, promptTokens: number, cachedTokens: number): void {
	const final = stats.final;
	if (final) {
		cache.remember(session, prompt + serializeMessage(final, imagePad));
		const u = final.usage;
		const input = u.input + u.cacheRead + u.cacheWrite;
		if (input > 0) state.promptCharsPerToken = Math.min(6, Math.max(2, prompt.length / input));
		state.last = { ctx: input > 0 ? input + u.output : promptTokens + stats.genTokens, cached: cachedTokens, stats };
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
	const ttft = (d: number) => `${(p.overheadMs / 1000 + prefillSeconds(0, d, p)).toFixed(1)}s`;
	const tps = (d: number) => `${Math.round(generationRate(d, p))}`;
	return [
		statusText(),
		...throttleText(),
		`simulation ${state.enabled ? "on" : "off"}; preset quant=${state.choice.quant} mtp=${state.choice.mtp} table=${state.choice.table}`,
		`P0 ${Math.round(p.P0)} tok/s, G0 ${Math.round(p.G0)} tok/s, overhead ${p.overheadMs} ms, upstream ${config.upstream.provider}/${config.upstream.model}`,
		`cold TTFT: 16K ${ttft(16384)}, 64K ${ttft(65536)}, 128K ${ttft(131072)}`,
		`generation: 16K ${tps(16384)}, 64K ${tps(65536)}, 128K ${tps(131072)}, 256K ${tps(262144)} tok/s`,
		`prompt chars/token ${state.promptCharsPerToken.toFixed(2)}, requests in flight ${activeRequests()}`,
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
				compat: mergeCompat(upstreamProvider.compat, upstreamModelConfig.compat),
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
