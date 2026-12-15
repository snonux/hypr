// Pure timing, prompt-cache and pacing logic for the mac-studio-sim extension.
// No runtime imports from pi, so `node --test` can run it directly.
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Message,
	TextContent,
	ThinkingContent,
	ToolCall,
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

export function serializeHeader(context: Context): string {
	const tools = (context.tools ?? [])
		.map((t) => `<tool>${t.name}\n${t.description}\n${JSON.stringify(t.parameters)}</tool>`)
		.join("\n");
	return `<system>\n${context.systemPrompt ?? ""}\n</system>\n<tools>\n${tools}\n</tools>\n`;
}

function imageText(data: string, mimeType: string, padChars: number): string {
	const tag = `<image ${mimeType} ${data.length} ${data.slice(-32)}>`;
	return tag + "·".repeat(Math.max(0, padChars - tag.length));
}

export function serializeMessage(m: Message, imagePadChars: number): string {
	const parts: string[] = [];
	if (m.role === "user") {
		if (typeof m.content === "string") parts.push(m.content);
		else
			for (const b of m.content)
				parts.push(b.type === "text" ? b.text : imageText(b.data, b.mimeType, imagePadChars));
	} else if (m.role === "assistant") {
		for (const b of m.content) {
			if (b.type === "text") parts.push(b.text);
			else if (b.type === "thinking") parts.push(`<think>${b.thinking}</think>`);
			else parts.push(`<call ${b.name}>${JSON.stringify(b.arguments)}</call>`);
		}
	} else {
		parts.push(`<result ${m.toolName}>`);
		for (const b of m.content)
			parts.push(b.type === "text" ? b.text : imageText(b.data, b.mimeType, imagePadChars));
	}
	return `<${m.role}>\n${parts.join("\n")}\n</${m.role}>\n`;
}

export function serializePrompt(context: Context, imagePadChars: number): string {
	return serializeHeader(context) + context.messages.map((m) => serializeMessage(m, imagePadChars)).join("");
}

export function commonPrefixLength(a: string, b: string): number {
	const n = Math.min(a.length, b.length);
	let i = 0;
	while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
	return i;
}

// Prompt (KV) cache, modeled on oMLX's paged cache: prefixes of earlier prompts
// (each with its response) are kept and shared by every session, like oMLX's
// block-level prefix sharing with an SSD tier. A hit on this session's latest
// prompt is hot (its KV is still in memory); a hit on any other prefix (another
// session, a subagent, an older branch, or a pi restart) has to be restored.
export interface CacheHit {
	chars: number; // length of the longest cached prefix of the prompt
	hot: boolean; // true when it is this session's latest prompt (no restore)
}

export class PromptCache {
	private entries: { session: string; text: string }[] = []; // oldest first
	private missPending = false;
	private readonly maxEntries: number;

	constructor(maxEntries = 32) {
		this.maxEntries = maxEntries;
	}

	forceMiss(): void {
		this.missPending = true;
	}

	// `others` are prefixes cached by other processes (subagents run as separate pi processes).
	lookup(session: string, prompt: string, others: Iterable<string> = []): CacheHit {
		if (this.missPending) {
			this.missPending = false;
			return { chars: 0, hot: false };
		}
		const latest = this.latest(session);
		const hot = latest === undefined ? 0 : commonPrefixLength(latest, prompt);
		let cold = 0;
		for (const e of this.entries) if (e.text !== latest) cold = Math.max(cold, commonPrefixLength(e.text, prompt));
		for (const text of others) cold = Math.max(cold, commonPrefixLength(text, prompt));
		return cold > hot ? { chars: cold, hot: false } : { chars: hot, hot: hot > 0 };
	}

	remember(session: string, promptPlusResponse: string): void {
		this.entries = this.entries.filter((e) => e.session !== session || !promptPlusResponse.startsWith(e.text));
		this.entries.push({ session, text: promptPlusResponse });
		if (this.entries.length > this.maxEntries) this.entries.shift();
	}

	latest(session: string): string | undefined {
		for (let i = this.entries.length - 1; i >= 0; i--) if (this.entries[i].session === session) return this.entries[i].text;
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
			case "done":
				this.stats.final = event.message;
				this.o.push(event);
				return true;
			case "error":
				if (this.aborted()) this.finishAbort();
				else {
					this.stats.final = event.error;
					this.o.push(event);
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
