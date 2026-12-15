// Pure timing, prompt-cache and pacing logic for the mac-studio-sim extension.
// No runtime imports from pi, so `node --test` can run it directly.
import { createHash } from "node:crypto";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Message,
	SystemMessage,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	TranscriptContext,
} from "@earendil-works/pi-ai";

// Timing comes from a measured benchmark table, the way oMLX's benchmark reports
// it, rather than from a fitted formula: between rows it interpolates, beyond
// the last row it extrapolates the last trend. Pasting your own oMLX benchmark
// into config.json therefore reproduces your machine at every measured point.
export type Point = [number, number];

export interface SimParams {
	overheadMs: number; // fixed cost per request (tokenize, schedule, first step)
	prefill: Point[]; // [context tokens, average cold prefill tok/s], ascending
	generation: Point[]; // [context tokens, generation tok/s], ascending
	prefillFactor: number; // preset multiplier on prefill speed (quant, MTP, ...)
	generationFactor: number; // preset multiplier on generation speed
	batchSpeedup: Point[]; // [requests in flight, aggregate generation speedup], ascending
}

// A benchmark table as pasted into config.json, made safe to interpolate:
// rows that are not two finite positive numbers are dropped, the rest sorted
// by context and deduplicated (the last row for a context wins).
export function cleanTable(rows: unknown): Point[] {
	if (!Array.isArray(rows)) return [];
	const byX = new Map<number, number>();
	for (const r of rows) {
		if (Array.isArray(r) && r.length === 2 && r.every((v) => typeof v === "number" && Number.isFinite(v) && v > 0)) byX.set(r[0], r[1]);
	}
	return [...byX.entries()].sort((a, b) => a[0] - b[0]);
}

// Linear interpolation over ascending points. Outside the range: flat before the
// first point; after the last, the last segment's slope continues when
// `extend` is set, else flat.
function interpolate(points: Point[], x: number, extend: boolean): number {
	if (x <= points[0][0]) return points[0][1];
	for (let i = 1; i < points.length; i++) {
		const [x1, y1] = points[i];
		if (x <= x1) {
			const [x0, y0] = points[i - 1];
			return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
		}
	}
	const [xa, ya] = points[points.length - 2] ?? [0, points[0][1]];
	const [xb, yb] = points[points.length - 1];
	const slope = extend && xb > xa ? Math.max(0, (yb - ya) / (xb - xa)) : 0;
	return yb + slope * (x - xb);
}

// Compute seconds to cold-prefill d tokens, overhead excluded. A benchmark row
// gives cold TTFT = ctx / avg tok/s, which includes the overhead; the curve
// starts at (0, 0) and is kept non-decreasing. Between rows the cost per token
// is constant. Past the last row the cost per token keeps growing with depth
// at the rate seen over the last two segments (attention, and Qwen4's sparse
// attention indexer, scan all earlier tokens), so W grows quadratically.
function prefillWork(d: number, p: SimParams): number {
	let prev = 0;
	const points: Point[] = [[0, 0]];
	for (const [ctx, tps] of p.prefill) {
		prev = Math.max(prev, ctx / tps - p.overheadMs / 1000);
		points.push([ctx, prev]);
	}
	const n = points.length;
	if (d <= points[n - 1][0] || n < 3) return interpolate(points, d, true);
	const cost = (i: number) => (points[i][1] - points[i - 1][1]) / (points[i][0] - points[i - 1][0]); // s/token
	const mid = (i: number) => (points[i][0] + points[i - 1][0]) / 2;
	const growth = Math.max(0, (cost(n - 1) - cost(n - 2)) / (mid(n - 1) - mid(n - 2)));
	const [xl, wl] = points[n - 1];
	const costAtLast = cost(n - 1) + growth * (xl - mid(n - 1));
	const dx = d - xl;
	return wl + costAtLast * dx + (growth * dx * dx) / 2;
}

// Seconds to prefill from depth d0 to d1 (cache hit up to d0), single request,
// overhead excluded. Chunked prefill pays for each token at its own depth, so a
// cached prefix saves exactly its own cold cost.
export function prefillSeconds(d0: number, d1: number, p: SimParams): number {
	if (d1 <= d0) return 0;
	return (prefillWork(d1, p) - prefillWork(d0, p)) / p.prefillFactor;
}

// Generation tok/s for one stream at depth d with n requests in flight.
// Time per token (1/rate) is interpolated: it grows about linearly with depth.
// n streams share the machine: each gets single * speedup(n) / n.
export function generationRate(d: number, p: SimParams, n = 1): number {
	const secPerToken = interpolate(p.generation.map(([ctx, tps]): Point => [ctx, 1 / tps]), d, true);
	const single = p.generationFactor / secPerToken;
	return n <= 1 ? single : (single * batchSpeedup(n, p)) / n;
}

// Aggregate generation speedup with n requests in flight, interpolated in
// log-log space (speedup ~ n^k between rows); past the last row the last k holds.
export function batchSpeedup(n: number, p: SimParams): number {
	const points: Point[] = [[1, 1], ...p.batchSpeedup.filter(([k]) => k > 1)].map(([k, v]): Point => [Math.log(k), Math.log(v)]);
	if (points.length < 2) return 1;
	return Math.exp(interpolate(points, Math.log(n), true));
}

// --- Prompt serialization (same text every time, so prefixes line up) -------
// The text stands in for the prompt oMLX would tokenize: what matters is that
// it changes exactly where the real prompt changes, so prefixes line up.
//
// pi-ai hands a provider a transcript (normalizeContext): the system prompt and
// tool set are `role: "system"` messages (the leading one, plus later deltas that
// add text, patch named `sections` or add and remove tools). A model whose compat
// sets `supportsMidConvoSystemMessages` gets the later ones in place; any other
// model gets one leading system message replayed from all of them, so a tool
// change rewrites the start of its prompt (a cache miss on the real Mac too).

const isSystem = (m: Message): m is SystemMessage => m.role === "system";

function systemText(m: SystemMessage): string {
	const text = typeof m.content === "string" ? m.content : m.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
	const sections = Object.entries(m.sections ?? {}).map(([name, v]) => (v === null ? `<section ${name} removed>` : v));
	return [text, ...sections].filter((x) => x.length > 0).join("\n\n");
}

function toolsText(tools: readonly Tool[]): string {
	return tools.map((t) => `<tool>${t.name}\n${t.description}\n${JSON.stringify(t.parameters)}</tool>`).join("\n");
}

function header(system: string, tools: readonly Tool[]): string {
	return `<system>\n${system}\n</system>\n<tools>\n${toolsText(tools)}\n</tools>\n`;
}

// One leading system message replayed from all of them, like pi-ai's
// getCurrentSystemMessage: content appended, sections patched by name, tools resolved.
function replaySystem(messages: SystemMessage[]): string {
	const content: string[] = [];
	const sections = new Map<string, string>();
	const tools = new Map<string, Tool>();
	for (const m of messages) {
		const text = systemText({ ...m, sections: undefined });
		if (text.length > 0) content.push(text);
		for (const [name, v] of Object.entries(m.sections ?? {})) v === null ? sections.delete(name) : sections.set(name, v);
		for (const t of m.toolsRemoved ?? []) tools.delete(t.name);
		for (const t of m.toolsAdded ?? []) tools.set(t.name, t);
	}
	return header([...content, ...sections.values()].join("\n\n"), [...tools.values()]);
}

// Images: a fixed tag per image, counted as a fixed number of tokens (imageTokens)
// by promptTokens(), so the cached text does not change when chars/token is recalibrated.
const IMAGE = "\u{F8FF}"; // private-use marker: never in real text
function imageText(data: string, mimeType: string): string {
	return `${IMAGE}image ${mimeType} ${data.length} ${data.slice(-32)}${IMAGE}`;
}

// Image tags in serialized text, and the text chars outside them.
export function countImages(text: string): { images: number; textChars: number } {
	let imageChars = 0;
	let images = 0;
	for (let i = text.indexOf(IMAGE); i >= 0; i = text.indexOf(IMAGE, i + 1)) {
		const end = text.indexOf(IMAGE, i + 1);
		if (end < 0) break;
		imageChars += end - i + 1;
		images++;
		i = end;
	}
	return { images, textChars: text.length - imageChars };
}

// Tokens in serialized text: images at their fixed count, the rest at charsPerToken.
export function promptTokens(text: string, charsPerToken: number, imageTokens: number): number {
	const { images, textChars } = countImages(text);
	return textChars / charsPerToken + images * imageTokens;
}

// withThinking = false leaves out the message's thinking blocks, as a chat
// template does that strips thinking from earlier turns (see serializePrompt).
export function serializeMessage(m: Message, withThinking = true): string {
	const parts: string[] = [];
	if (isSystem(m)) {
		// A later system message sent in place (supportsMidConvoSystemMessages).
		parts.push(systemText(m));
		if (m.toolsAdded?.length) parts.push(toolsText(m.toolsAdded));
		for (const t of m.toolsRemoved ?? []) parts.push(`<tool ${t.name} removed>`);
	} else if (m.role === "user") {
		if (typeof m.content === "string") parts.push(m.content);
		else for (const b of m.content) parts.push(b.type === "text" ? b.text : imageText(b.data, b.mimeType));
	} else if (m.role === "assistant") {
		for (const b of m.content) {
			if (b.type === "text") parts.push(b.text);
			else if (b.type === "thinking") {
				if (withThinking) parts.push(`<think>${b.thinking}</think>`);
			}
			else parts.push(`<call ${b.name}>${JSON.stringify(b.arguments)}</call>`);
		}
	} else {
		parts.push(`<result ${m.toolName}>`);
		for (const b of m.content) parts.push(b.type === "text" ? b.text : imageText(b.data, b.mimeType));
	}
	return `<${m.role}>\n${parts.join("\n")}\n</${m.role}>\n`;
}

// How a model's chat template renders the thinking of earlier answers:
// "keep" renders all of it (Qwen4, preserve_thinking); "turn" keeps it only
// within the current user turn, between tool calls, and drops it from every
// answer before the latest user message (Gemma 4, per Google's prompt
// formatting guide). With "turn" a new user message rewrites the prompt from
// the previous turn's first thinking block on, so the cache misses from there.
export type ThinkingHistory = "keep" | "turn";

// The prompt as the model would receive it. pi drops errored and aborted
// assistant messages before sending (pi-ai transform-messages), so they are
// left out here too.
// Takes only the messages, so tests can build one without pi-ai's normalizeContext.
export function serializePrompt(
	context: Pick<TranscriptContext, "messages">,
	midConvoSystem = false,
	thinking: ThinkingHistory = "keep",
): string {
	const messages = context.messages.filter(
		(m) => !(m.role === "assistant" && (m.stopReason === "error" || m.stopReason === "aborted")),
	);
	const lastUser = thinking === "turn" ? messages.map((m) => m.role).lastIndexOf("user") : -1;
	const stale = new Set<Message>(messages.slice(0, Math.max(0, lastUser)).filter((m) => m.role === "assistant"));
	const body = (ms: Message[]) => ms.map((m) => serializeMessage(m, !stale.has(m))).join("");
	if (!midConvoSystem) return replaySystem(messages.filter(isSystem)) + body(messages.filter((m) => !isSystem(m)));
	// In place: the leading system message is the header, later ones stay where they are.
	const [first, ...rest] = messages;
	return first && isSystem(first) ? replaySystem([first]) + body(rest) : header("", []) + body(messages);
}

export function commonPrefixLength(a: string, b: string): number {
	const n = Math.min(a.length, b.length);
	let i = 0;
	while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
	return i;
}

// Chained hashes of fixed-size blocks: hash i covers the text up to the end of
// block i, so two texts share exactly their leading equal hashes. Comparing
// these is cheap and they are small to store, unlike the full text.
export function blockHashes(text: string, blockChars: number): string[] {
	const hashes: string[] = [];
	let prev = "";
	for (let i = blockChars; i <= text.length; i += blockChars) {
		prev = createHash("sha1").update(prev).update(text.slice(i - blockChars, i)).digest("hex").slice(0, 16);
		hashes.push(prev);
	}
	return hashes;
}

function sharedBlocks(a: readonly string[], b: readonly string[]): number {
	const n = Math.min(a.length, b.length);
	let i = 0;
	while (i < n && a[i] === b[i]) i++;
	return i;
}

// Prompt (KV) cache, modeled on oMLX's paged cache: prefixes of earlier prompts
// (each with its response) are kept and shared by every session, like oMLX's
// block-level prefix sharing with an SSD tier. A hit on this session's latest
// prompt is hot (its KV is still in memory) and exact; a hit on any other
// prefix (another session, a subagent, an older branch, or a pi restart) is
// counted in whole blocks and has to be restored. Hits under one block (a
// shared "<system>" tag) do not count.
export interface CacheHit {
	chars: number; // length of the cached prefix of the prompt
	hot: boolean; // true when it is this session's latest prompt (no restore)
}

export class PromptCache {
	// Oldest first. Only each session's latest entry keeps its text (for the
	// exact hot match); the others keep block hashes only, to bound memory.
	private entries: { session: string; hashes: string[]; text?: string }[] = [];
	private missPending = false;
	private readonly maxEntries: number;
	readonly blockChars: number;

	constructor(maxEntries = 32, blockChars = 1024) {
		this.maxEntries = maxEntries;
		this.blockChars = blockChars;
	}

	forceMiss(): void {
		this.missPending = true;
	}

	// `others` are block hashes cached by other processes (subagents run as separate pi processes).
	lookup(session: string, prompt: string, others: Iterable<readonly string[]> = []): CacheHit {
		if (this.missPending) {
			this.missPending = false;
			return { chars: 0, hot: false };
		}
		const latest = this.latestEntry(session);
		let hot = latest?.text === undefined ? 0 : commonPrefixLength(latest.text, prompt);
		if (hot < this.blockChars) hot = 0;
		const mine = blockHashes(prompt, this.blockChars);
		let blocks = 0;
		for (const e of this.entries) if (e !== latest) blocks = Math.max(blocks, sharedBlocks(e.hashes, mine));
		for (const hashes of others) blocks = Math.max(blocks, sharedBlocks(hashes, mine));
		const cold = blocks * this.blockChars;
		return cold > hot ? { chars: cold, hot: false } : { chars: hot, hot: hot > 0 };
	}

	// Returns the stored block hashes, for sharing with other processes.
	remember(session: string, promptPlusResponse: string): string[] {
		const hashes = blockHashes(promptPlusResponse, this.blockChars);
		// An entry of this session that the new text extends is superseded; its
		// other entries (older branches) stay, without their text.
		const extended = (e: { hashes: string[]; text?: string }) =>
			sharedBlocks(e.hashes, hashes) === e.hashes.length && (e.text === undefined || promptPlusResponse.startsWith(e.text));
		this.entries = this.entries.filter((e) => e.session !== session || !extended(e));
		for (const e of this.entries) if (e.session === session) e.text = undefined;
		this.entries.push({ session, hashes, text: promptPlusResponse });
		if (this.entries.length > this.maxEntries) this.entries.shift();
		return hashes;
	}

	private latestEntry(session: string) {
		for (let i = this.entries.length - 1; i >= 0; i--) if (this.entries[i].session === session) return this.entries[i];
		return undefined;
	}
}

// --- Pacing -------------------------------------------------------------------

export interface Clock {
	now(): number; // ms
	sleep(ms: number, signal?: AbortSignal): Promise<void>; // resolves early on abort
}

export const realClock: Clock = {
	now: () => performance.now(),
	sleep: (ms, signal) =>
		new Promise((resolve) => {
			if (ms <= 0 || signal?.aborted) return resolve();
			const timer = setTimeout(done, ms);
			function done() {
				clearTimeout(timer);
				signal?.removeEventListener("abort", done);
				resolve();
			}
			signal?.addEventListener("abort", done, { once: true });
		}),
};

export interface PaceOptions {
	upstream: AsyncIterable<AssistantMessageEvent>;
	push: (event: AssistantMessageEvent) => void;
	signal?: AbortSignal;
	params: SimParams;
	promptTokens: number; // d1
	cachedTokens: number; // d0
	restoreSeconds?: number; // loading the cached prefix back from SSD, before prefill
	charsPerToken: number;
	load: () => number; // requests in flight on the simulated machine, including this one
	parsePartialJson: (json: string) => Record<string, any>;
	clock?: Clock;
	frameMs?: number; // smallest emit interval when a delta is split
}

export interface PaceStats {
	ttftMs: number; // request start to first content event
	prefillMs: number; // simulated prefill incl. overhead
	// Single-request seconds of prefill work (overhead, restore, prefill) planned
	// and left undone: left > 0 when Esc or an early upstream error cut it short,
	// and then only part of the prompt is in the simulated KV cache.
	prefillWork: number;
	prefillWorkLeft: number;
	genTokens: number; // estimated generated tokens (text + thinking + tool args)
	genMs: number; // first to last content event
	upstreamLimited: boolean; // lagMs is a noticeable part of the turn
	// Where the waiting happened, so the footer can say what upstream held back:
	upstreamLimitedTtft: boolean; // upstream's first token came after the simulated prefill
	upstreamLimitedGen: boolean; // upstream streamed slower than the simulated g(d)
	lagMs: number; // time spent waiting on upstream beyond the simulated schedule (ttft + gen)
	ttftLagMs: number; // part of lagMs before the first content event
	genLagMs: number; // part of lagMs after it
	aborted: boolean;
	// What upstream itself delivered, for comparison (same definitions, ms from request start).
	upstreamTtftMs?: number; // first content event arrived
	upstreamGenMs: number; // first to last content event arrival
	upstreamTotalMs?: number; // done/error arrived
	totalMs: number; // done/error emitted to pi
	final?: AssistantMessage; // the message pi stores (upstream's, or the shown part on abort)
}

type Queued = { event: AssistantMessageEvent; at: number };

function emptyUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

// pi-ai 1.x stamps `durationMs` on the final message as its stream delivers it,
// but only when it is not set yet. Upstream's own stream has already stamped
// OpenRouter's duration, so forward a copy without it, and pi records the
// simulated duration.
function untimed(message: AssistantMessage): AssistantMessage {
	if (message.durationMs === undefined) return message;
	const { durationMs: _, ...rest } = message;
	return rest;
}

// Prompt tokens whose KV exists after `computeSeconds` of single-request
// prefill compute starting at the cached depth: the inverse of prefillSeconds,
// for a prefill cut short (Esc, early upstream error).
export function prefilledTokens(cachedTokens: number, promptTokens: number, computeSeconds: number, p: SimParams): number {
	if (computeSeconds <= 0) return cachedTokens;
	if (prefillSeconds(cachedTokens, promptTokens, p) <= computeSeconds) return promptTokens;
	let lo = cachedTokens;
	let hi = promptTokens;
	for (let i = 0; i < 40; i++) {
		const mid = (lo + hi) / 2;
		if (prefillSeconds(cachedTokens, mid, p) <= computeSeconds) lo = mid;
		else hi = mid;
	}
	return lo;
}

// The upstream request's own abort signal: Esc (the caller's signal) is
// forwarded to it, and close() cuts it when pacing ends for any reason (a
// no-op if upstream already finished), so no upstream request outlives pacing.
export function linkedAbort(callerSignal: AbortSignal | undefined): { signal: AbortSignal; close: () => void } {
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

// Re-emits upstream events on a simulated Mac clock. Content and usage are
// unchanged; large deltas are split into frame-sized pieces so they stream.
export function paceStream(o: PaceOptions): Promise<PaceStats> {
	return new Pacer(o).run();
}

// One paced request. Phases: read upstream into a queue (in the background),
// hold for the simulated prefill, then release each queued event no earlier
// than upstream delivered it and no faster than g(d).
class Pacer {
	private readonly o: PaceOptions;
	private readonly clock: Clock;
	private readonly frameMs: number;
	private readonly t0: number;
	private readonly stats: PaceStats = {
		ttftMs: 0,
		prefillMs: 0,
		prefillWork: 0,
		prefillWorkLeft: 0,
		genTokens: 0,
		genMs: 0,
		upstreamLimited: false,
		upstreamLimitedTtft: false,
		upstreamLimitedGen: false,
		lagMs: 0,
		ttftLagMs: 0,
		genLagMs: 0,
		aborted: false,
		upstreamGenMs: 0,
		totalMs: 0,
	};

	// Upstream side: buffered events and their arrival times.
	private readonly queue: Queued[] = [];
	private upstreamDone = false;
	private wake: (() => void) | undefined;
	private upFirst: number | undefined; // first content event arrived
	private upLast: number | undefined; // last content event arrived
	private upDone: number | undefined; // done/error arrived
	private upUsage: AssistantMessage["usage"] | undefined; // latest usage upstream reported

	// Emitted side: the message pi sees and the simulated clock.
	private output: AssistantMessage | undefined;
	private readonly partialJson = new Map<number, string>();
	private depth: number;
	private simTime = 0; // when the simulated Mac would emit the next event
	private firstContentAt: number | undefined;
	private lastContentAt: number;

	constructor(o: PaceOptions) {
		this.o = o;
		this.clock = o.clock ?? realClock;
		this.frameMs = o.frameMs ?? 50;
		this.t0 = this.clock.now();
		this.lastContentAt = this.t0;
		this.depth = o.promptTokens;
	}

	async run(): Promise<PaceStats> {
		void this.readUpstream();
		this.o.signal?.addEventListener("abort", this.notify, { once: true });
		await this.prefill();
		if (this.aborted()) {
			this.finishAbort();
			return this.finish();
		}
		this.simTime = this.clock.now();
		return this.generate();
	}

	private readonly notify = () => {
		this.wake?.();
		this.wake = undefined;
	};

	private aborted(): boolean {
		return this.o.signal?.aborted === true;
	}

	// Buffers every upstream event with its arrival time, and records upstream's
	// own TTFT, generation span and finish for the simulated-vs-actual report.
	private async readUpstream(): Promise<void> {
		try {
			for await (const event of this.o.upstream) {
				const at = this.clock.now();
				if (event.type === "done" || event.type === "error") this.upDone = at;
				else if (event.type !== "start") {
					this.upFirst ??= at;
					this.upLast = at;
				}
				const message = event.type === "done" ? event.message : event.type === "error" ? event.error : event.partial;
				this.upUsage = message.usage;
				this.queue.push({ event, at });
				this.notify();
			}
		} catch (error) {
			// Providers report failures as an error event, but a throwing iterator must
			// not become an unhandled rejection (that would take pi down): queue it as one.
			const reason = error instanceof Error ? error.message : String(error);
			this.upDone = this.clock.now();
			this.queue.push({ event: { type: "error", reason: "error", error: this.failure(`upstream failed: ${reason}`) }, at: this.upDone });
		} finally {
			this.upstreamDone = true;
			this.notify();
		}
	}

	// Next upstream event, waiting for one; undefined when upstream ended or on abort.
	private async next(): Promise<Queued | undefined> {
		while (this.queue.length === 0 && !this.upstreamDone && !this.aborted()) {
			await new Promise<void>((resolve) => (this.wake = resolve));
		}
		return this.aborted() ? undefined : this.queue.shift();
	}

	// Simulated prefill, in single-request seconds of work shared with the other
	// requests in flight. `start` carries no content, so it is forwarded at once.
	private async prefill(): Promise<void> {
		const { params, cachedTokens, promptTokens } = this.o;
		let work = params.overheadMs / 1000 + (this.o.restoreSeconds ?? 0) + prefillSeconds(cachedTokens, promptTokens, params);
		this.stats.prefillWork = work;
		const started = this.clock.now();
		while (work > 0 && !this.aborted()) {
			while (this.queue[0]?.event.type === "start") this.forwardStart(this.queue.shift()!.event);
			// An upstream error before any content (auth, rate limit, bad request) has
			// nothing to pace, and the real Mac would not have it: show it at once.
			if (this.queue[0]?.event.type === "error") break;
			const n = Math.max(1, this.o.load());
			const stepMs = Math.min(work * n * 1000, this.frameMs);
			await this.clock.sleep(stepMs, this.o.signal);
			work -= stepMs / 1000 / n;
		}
		this.stats.prefillMs = this.clock.now() - started;
		this.stats.prefillWorkLeft = Math.max(0, work);
	}

	private forwardStart(event: AssistantMessageEvent): void {
		if (event.type !== "start") return;
		this.output = { ...event.partial, content: [], usage: { ...event.partial.usage } };
		this.o.push({ type: "start", partial: this.output });
	}

	// Releases queued events until done, error, upstream end or abort.
	private async generate(): Promise<PaceStats> {
		for (;;) {
			const item = await this.next();
			if (!item) {
				if (this.aborted()) this.finishAbort();
				else {
					// Without a done or error event pi would wait for the result forever.
					const error = this.failure("upstream stream ended without a done or error event");
					this.stats.final = error;
					this.o.push({ type: "error", reason: "error", error });
				}
				return this.finish();
			}
			this.waitForUpstream(item.at);
			if (await this.release(item.event)) return this.finish();
		}
	}

	// Emits one upstream event on the simulated clock. Returns true when the
	// stream has ended (done, error or abort).
	private async release(event: AssistantMessageEvent): Promise<boolean> {
		switch (event.type) {
			case "start":
				this.forwardStart(event);
				return false;
			case "text_start":
			case "thinking_start":
			case "toolcall_start":
				this.startBlock(event);
				return false;
			case "text_delta":
			case "thinking_delta":
			case "toolcall_delta":
				if (await this.streamDelta(event)) return false;
				this.finishAbort();
				return true;
			case "text_end":
			case "thinking_end":
			case "toolcall_end":
				this.endBlock(event);
				return false;
			case "done": {
				const message = untimed(event.message);
				this.stats.final = message;
				this.o.push({ ...event, message });
				return true;
			}
			case "error":
				if (this.aborted()) this.finishAbort();
				else {
					const error = untimed(event.error);
					this.stats.final = error;
					this.o.push({ ...event, error });
				}
				return true;
		}
	}

	// An event that arrived after the simulated schedule moves the clock to its
	// arrival: the Mac would have been faster, so we waited on upstream. Every
	// wait counts, even small ones: a steadily slow upstream is many short waits.
	// finish() ignores totals too small to notice (jitter). Waiting before
	// anything was shown stretches TTFT; after that, generation.
	private waitForUpstream(at: number): void {
		if (at <= this.simTime) return;
		const lag = at - this.simTime;
		this.stats.lagMs += lag;
		if (this.firstContentAt === undefined) this.stats.ttftLagMs += lag;
		else this.stats.genLagMs += lag;
		this.simTime = at;
	}

	private emitContent(event: AssistantMessageEvent): void {
		const now = this.clock.now();
		if (this.firstContentAt === undefined) {
			this.firstContentAt = now;
			this.stats.ttftMs = now - this.t0;
		}
		this.lastContentAt = now;
		this.o.push(event);
	}

	private requireOutput(): AssistantMessage {
		if (!this.output) throw new Error("upstream sent content before start");
		return this.output;
	}

	// Opens an empty block; its content arrives through paced deltas.
	private startBlock(event: Extract<AssistantMessageEvent, { type: "text_start" | "thinking_start" | "toolcall_start" }>): void {
		const output = this.requireOutput();
		let block: TextContent | ThinkingContent | ToolCall;
		if (event.type === "text_start") block = { type: "text", text: "" };
		else if (event.type === "thinking_start") block = { type: "thinking", thinking: "" };
		else {
			const call = event.partial.content[event.contentIndex] as ToolCall;
			block = { type: "toolCall", id: call.id, name: call.name, arguments: {} };
			this.partialJson.set(event.contentIndex, "");
		}
		output.content[event.contentIndex] = block;
		this.emitContent({ type: event.type, contentIndex: event.contentIndex, partial: output } as AssistantMessageEvent);
	}

	// Releases one upstream delta in frame-sized pieces at g(d), advancing the
	// depth as tokens are generated. Returns false when aborted part-way.
	private async streamDelta(event: Extract<AssistantMessageEvent, { type: "text_delta" | "thinking_delta" | "toolcall_delta" }>): Promise<boolean> {
		const output = this.requireOutput();
		const chars = Array.from(event.delta);
		let i = 0;
		while (i < chars.length) {
			const rate = generationRate(this.depth, this.o.params, Math.max(1, this.o.load()));
			const pieceChars = Math.max(1, Math.ceil(((rate * this.frameMs) / 1000) * this.o.charsPerToken));
			const piece = chars.slice(i, i + pieceChars).join("");
			i += pieceChars;
			const tokens = Array.from(piece).length / this.o.charsPerToken;
			this.simTime += (tokens / rate) * 1000;
			this.depth += tokens;
			this.stats.genTokens += tokens;
			await this.clock.sleep(this.simTime - this.clock.now(), this.o.signal);
			if (this.aborted()) return false;
			this.appendPiece(output.content[event.contentIndex], event.contentIndex, piece);
			this.emitContent({ type: event.type, contentIndex: event.contentIndex, delta: piece, partial: output });
		}
		return true;
	}

	private appendPiece(block: AssistantMessage["content"][number], index: number, piece: string): void {
		if (block.type === "text") block.text += piece;
		else if (block.type === "thinking") block.thinking += piece;
		else {
			const acc = (this.partialJson.get(index) ?? "") + piece;
			this.partialJson.set(index, acc);
			block.arguments = this.o.parsePartialJson(acc);
		}
	}

	// Copies upstream's finished block: exact text, signatures, parsed arguments.
	private endBlock(event: Extract<AssistantMessageEvent, { type: "text_end" | "thinking_end" | "toolcall_end" }>): void {
		const output = this.requireOutput();
		const i = event.contentIndex;
		const src = event.partial.content[i];
		this.partialJson.delete(i);
		if (event.type === "toolcall_end") {
			output.content[i] = { ...event.toolCall, arguments: structuredClone(event.toolCall.arguments) };
			this.emitContent({ type: event.type, contentIndex: i, toolCall: event.toolCall, partial: output });
		} else if (event.type === "text_end") {
			output.content[i] = { ...(src as TextContent), text: event.content };
			this.emitContent({ type: event.type, contentIndex: i, content: event.content, partial: output });
		} else {
			output.content[i] = { ...(src as ThinkingContent), thinking: event.content };
			this.emitContent({ type: event.type, contentIndex: i, content: event.content, partial: output });
		}
	}

	// Ends the stream as aborted, keeping only the content already shown.
	private finishAbort(): void {
		this.stats.aborted = true;
		const error: AssistantMessage = { ...this.failure("Request was aborted"), stopReason: "aborted" };
		this.stats.final = error;
		this.o.push({ type: "error", reason: "aborted", error });
	}

	// An error message holding the content shown so far. Usage is upstream's latest:
	// OpenRouter has usually finished (and billed) the whole answer by the time the
	// paced output is cut short, so zero usage would hide real cost.
	private failure(errorMessage: string): AssistantMessage {
		const base: AssistantMessage = this.output ?? {
			role: "assistant",
			content: [],
			api: "openai-completions",
			provider: "",
			model: "",
			usage: emptyUsage(),
			stopReason: "error",
			timestamp: Date.now(),
		};
		const usage = structuredClone(this.upUsage ?? base.usage);
		return { ...base, content: [...base.content], usage, stopReason: "error", errorMessage };
	}

	private finish(): PaceStats {
		this.o.signal?.removeEventListener("abort", this.notify);
		const s = this.stats;
		s.genMs = this.firstContentAt === undefined ? 0 : this.lastContentAt - this.firstContentAt;
		s.totalMs = this.clock.now() - this.t0;
		if (this.upFirst !== undefined) {
			s.upstreamTtftMs = this.upFirst - this.t0;
			s.upstreamGenMs = (this.upLast ?? this.upFirst) - this.upFirst;
		}
		if (this.upDone !== undefined) s.upstreamTotalMs = this.upDone - this.t0;
		// Waiting counts when it is noticeable: over 250 ms and over 10% of the turn.
		const noticeable = (lagMs: number) => lagMs > 250 && lagMs > 0.1 * s.totalMs;
		s.upstreamLimited = noticeable(s.lagMs);
		s.upstreamLimitedTtft = noticeable(s.ttftLagMs);
		s.upstreamLimitedGen = noticeable(s.genLagMs);
		return s;
	}
}
