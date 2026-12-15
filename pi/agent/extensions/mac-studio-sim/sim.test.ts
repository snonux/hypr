// Run with: node --test pi/agent/extensions/mac-studio-sim/sim.test.ts
// (Node 22.18+ strips TypeScript types natively.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AssistantMessage, AssistantMessageEvent, Message, TranscriptContext } from "@earendil-works/pi-ai";
import { getEventListeners } from "node:events";
import {
	batchSpeedup,
	blockHashes,
	cleanTable,
	type Clock,
	commonPrefixLength,
	countImages,
	generationRate,
	linkedAbort,
	paceStream,
	PromptCache,
	prefilledTokens,
	prefillSeconds,
	promptTokens,
	serializePrompt,
	type SimParams,
} from "./sim.ts";

const config = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8"));
// Most tests run on Qwen4, the first model; Gemma 4 has its own tests below.
const cfg = config.models["qwen4-35b-a3b"];
const gemma = config.models["gemma4-31b"];
// The measured table as is (MTP off, n-gram table in RAM, 4-bit): what the benchmark ran.
const measured: SimParams = {
	overheadMs: config.overheadMs,
	prefill: cfg.measured.prefill,
	generation: cfg.measured.generation,
	prefillFactor: 1,
	generationFactor: 1,
	batchSpeedup: cfg.presets.mtp.off.batchSpeedup,
};
// The default preset (4-bit, MTP on, n-gram table on SSD), as index.ts builds it.
const mtpOn = cfg.presets.mtp.on;
const P: SimParams = {
	...measured,
	prefillFactor: mtpOn.prefill,
	generationFactor: mtpOn.generation * cfg.presets.table.ssd.generation,
	batchSpeedup: mtpOn.batchSpeedup,
};
const ttft = (d0: number, d1: number, p = P) => p.overheadMs / 1000 + prefillSeconds(d0, d1, p);
const near = (actual: number, expected: number, tol: number, what: string) =>
	assert.ok(Math.abs(actual - expected) <= tol, `${what}: ${actual.toFixed(3)} not within ${tol} of ${expected}`);

// --- Timing model against the measured table ---------------------------------------

test("cold TTFT reproduces every measured row (context / avg prefill tok/s)", () => {
	for (const [ctx, tps] of measured.prefill) near(ttft(0, ctx, measured), ctx / tps, 1e-9, `TTFT at ${ctx}`);
	// Interpolated between rows and extrapolated past the last one, always increasing.
	let prev = 0;
	for (let d = 0; d <= 1_048_576; d += 4096) {
		const t = ttft(0, d, measured);
		assert.ok(t >= prev, `TTFT never decreases (${d})`);
		prev = t;
	}
});

test("a cached prefix saves exactly its own cold prefill", () => {
	near(prefillSeconds(120_000, 125_000, measured), prefillSeconds(0, 125_000, measured) - prefillSeconds(0, 120_000, measured), 1e-9, "split");
	assert.equal(prefillSeconds(5000, 5000, measured), 0);
	// 5K new tokens on 120K cached: ~5,600 tok/s at that depth (extrapolated trend).
	near(prefillSeconds(120_000, 125_000, measured), 0.9, 0.15, "5K on 120K");
});

test("generation reproduces every measured row and slows past the last", () => {
	for (const [ctx, tps] of measured.generation) near(generationRate(ctx, measured), tps, 1e-9, `tok/s at ${ctx}`);
	near(generationRate(0, measured), 123.3, 1e-9, "flat before the first row");
	// Past 64K: time per token keeps the 32K-64K trend.
	const at256 = generationRate(262_144, measured);
	assert.ok(at256 < 112 && at256 > 70, `256K extrapolated: ${at256.toFixed(1)}`);
});

test("default preset: MTP prefill matches the independent 64 GB measurement at 35K", () => {
	// Reddit via agihunt.info: oMLX with Lightning MTP, 35K cold prompt, 4709-4892 tok/s.
	const avg = 35_000 / ttft(0, 35_000);
	assert.ok(avg > 4500 && avg < 5100, `avg prefill ${avg.toFixed(0)} tok/s`);
	near(generationRate(4096, P), 125.8 * 1.15 * 0.9, 1e-9, "MTP x1.15, n-gram table on SSD x0.9");
});

test("parallel streams follow the measured batch speedup", () => {
	near(batchSpeedup(2, measured), 1.65, 1e-9, "MTP off, 2x");
	near(batchSpeedup(4, measured), 2.45, 1e-9, "MTP off, 4x");
	near(batchSpeedup(8, P), 2.04, 1e-9, "MTP on, 8x");
	const f = Math.log(3 / 2) / Math.log(4 / 2); // where 3 sits between 2 and 4 in log space
	near(batchSpeedup(3, P), Math.exp(Math.log(1.15) + f * (Math.log(1.68) - Math.log(1.15))), 1e-9, "log-log between rows");
	near(generationRate(0, P, 2), (generationRate(0, P) * 1.15) / 2, 1e-9, "per stream = single * speedup / n");
});

test("Gemma 4 31B: measured rows, DFlash default, 32K close to an independent 64 GB run", () => {
	const g: SimParams = {
		overheadMs: config.overheadMs,
		prefill: gemma.measured.prefill,
		generation: gemma.measured.generation,
		prefillFactor: 1,
		generationFactor: 1,
		batchSpeedup: gemma.presets.spec.off.batchSpeedup,
	};
	for (const [ctx, tps] of g.prefill) near(ttft(0, ctx, g), ctx / tps, 1e-9, `TTFT at ${ctx}`);
	for (const [ctx, tps] of g.generation) near(generationRate(ctx, g), tps, 1e-9, `tok/s at ${ctx}`);
	// The default (4-bit, DFlash) reproduces the DFlash run at 4K: 38.0 tok/s.
	assert.deepEqual(gemma.defaults, { quant: "4bit", spec: "dflash" });
	const dflash = { ...g, generationFactor: gemma.presets.spec.dflash.generation, batchSpeedup: gemma.presets.spec.dflash.batchSpeedup };
	near(generationRate(4096, dflash), 38.0, 0.2, "DFlash at 4K");
	// Past 16K is extrapolated. A 64 GB qat-OptiQ run lost 12% prefill and 18%
	// generation from 16K to 32K: 680.6 * 0.88 = 598 and 23.5 * 0.82 = 19.3.
	near(32768 / ttft(0, 32768, g), 598, 40, "avg prefill at 32K");
	near(generationRate(32768, g), 19.3, 2.5, "generation at 32K");
});

test("benchmark tables are sorted and cleaned before use", () => {
	assert.deepEqual(cleanTable([[8192, 6153], [1024, 3591], [4096, -1], ["x", 2], [2048]]), [[1024, 3591], [8192, 6153]]);
	assert.deepEqual(cleanTable(undefined), []);
	const reversed = { ...measured, prefill: cleanTable([...measured.prefill].reverse()) };
	near(ttft(0, 32768, reversed), ttft(0, 32768, measured), 1e-9, "row order does not matter");
});

// --- Prompt serialization -------------------------------------------------------------

// pi-ai hands providers a transcript: the system prompt and tools are system messages.
const bash = { name: "bash", description: "run", parameters: { type: "object" } as any };
const sys = (content: string, extra: Record<string, unknown> = {}) => ({ role: "system", content, timestamp: 0, ...extra }) as Message;
const transcript = (messages: Message[]): Pick<TranscriptContext, "messages"> => ({ messages });
const ctxOf = (system: string, msgs: Message[]) => transcript([sys(system, { toolsAdded: [bash] }), ...msgs]);
const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 0 });
const reply = (text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage => ({ ...msg(), content: [{ type: "text", text }], stopReason });

test("the leading system message becomes the header: prompt, sections, tools", () => {
	const plain = serializePrompt(ctxOf("sys", [user("hello")]));
	assert.equal(plain, `<system>\nsys\n</system>\n<tools>\n<tool>bash\nrun\n{"type":"object"}</tool>\n</tools>\n<user>\nhello\n</user>\n`);
	assert.equal(serializePrompt(ctxOf("sys", [user("hello")]), true), plain, "same with mid-conversation system messages");
	assert.equal(serializePrompt(transcript([user("hi")])), serializePrompt(transcript([sys(""), user("hi")])), "no system message: empty header");
	// Text content blocks and sections, as pi-ai's getSystemMessageText renders them.
	const blocks = serializePrompt(transcript([sys("", { content: [{ type: "text", text: "sys" }], sections: { rules: "<rules>x</rules>" } })]));
	assert.match(blocks, /^<system>\nsys\n\n<rules>x<\/rules>\n<\/system>/);
});

test("a later system message: replayed into the head, or kept in place when the model accepts it", () => {
	const msgs = [sys("sys", { toolsAdded: [bash] }), user("hello"), reply("hi"), sys("", { toolsAdded: [{ ...bash, name: "edit" }] }), user("next")];
	const before = serializePrompt(transcript(msgs.slice(0, 3)));
	// Collapsed (default): the new tool lands in the head, so the conversation
	// after it is no longer a cached prefix (only the head up to the old tools is).
	const collapsed = serializePrompt(transcript(msgs));
	assert.ok(commonPrefixLength(before, collapsed) < before.indexOf("<user>"), "tool change invalidates the cached conversation");
	assert.match(collapsed, /<tool>edit/);
	// In place: everything before the new system message stays a prefix.
	const inPlace = serializePrompt(transcript(msgs), true);
	assert.ok(inPlace.startsWith(serializePrompt(transcript(msgs.slice(0, 3)), true)));
	assert.match(inPlace, /<system>\n\n<tool>edit/);
});

test("thinking history: kept by Qwen4, dropped at the next user message by Gemma 4", () => {
	const think = (thinking: string, text: string): AssistantMessage => ({ ...msg(), content: [{ type: "thinking", thinking }, { type: "text", text }], stopReason: "toolUse" });
	const result = { role: "toolResult" as const, toolCallId: "1", toolName: "bash", content: [{ type: "text" as const, text: "ok" }], isError: false, timestamp: 0 };
	const turn1 = [user("q1"), think("plan A", "a1"), result, think("plan B", "a2")];
	// Within the user turn (between tool calls) both keep all thinking.
	for (const mode of ["keep", "turn"] as const) assert.match(serializePrompt(ctxOf("sys", turn1), false, mode), /plan A[\s\S]*plan B/);
	// A new user message: "turn" drops the earlier thinking, so the prompt changes at
	// the first thinking block (cache miss from there), "keep" stays a prefix.
	const before = serializePrompt(ctxOf("sys", turn1), false, "turn");
	const after = serializePrompt(ctxOf("sys", [...turn1, user("q2")]), false, "turn");
	assert.doesNotMatch(after, /plan/);
	assert.match(after, /a1[\s\S]*a2[\s\S]*q2/);
	assert.equal(commonPrefixLength(before, after), before.indexOf("<think>plan A"));
	const keep = serializePrompt(ctxOf("sys", [...turn1, user("q2")]), false, "keep");
	assert.ok(keep.startsWith(serializePrompt(ctxOf("sys", turn1), false, "keep")));
});

test("errored and aborted assistant messages are left out, as pi drops them before sending", () => {
	const kept = serializePrompt(ctxOf("sys", [user("q"), reply("answer")]));
	assert.equal(serializePrompt(ctxOf("sys", [user("q"), reply("partial", "aborted")])), serializePrompt(ctxOf("sys", [user("q")])));
	assert.equal(serializePrompt(ctxOf("sys", [user("q"), reply("oops", "error")])), serializePrompt(ctxOf("sys", [user("q")])));
	assert.match(kept, /answer/);
});

test("images count as imageTokens each, whatever chars/token is", () => {
	const img = { type: "image" as const, data: "A".repeat(50_000), mimeType: "image/png" };
	const text = serializePrompt(ctxOf("sys", [{ role: "user", content: [{ type: "text", text: "look" }, img], timestamp: 0 }]));
	assert.equal(countImages(text).images, 1);
	const withoutImage = serializePrompt(ctxOf("sys", [{ role: "user", content: [{ type: "text", text: "look" }], timestamp: 0 }]));
	for (const cpt of [3, 4.2]) {
		const extra = promptTokens(text, cpt, 1000) - promptTokens(withoutImage, cpt, 1000);
		near(extra, 1000 + 1 / cpt, 1e-9, `image at ${cpt} chars/token (plus one newline)`);
	}
});

// --- Prompt cache ----------------------------------------------------------------------

const B = 64; // small blocks keep the test texts short
const textOf = (ch: string, blocks: number) => ch.repeat(blocks * B);

test("cache: own latest prompt is an exact hot hit; others count whole blocks, from ssd", () => {
	const cache = new PromptCache(32, B);
	const head = textOf("h", 3); // system prompt and tools: 3 blocks
	assert.deepEqual(cache.lookup("s", head + "question"), { chars: 0, hot: false }, "first request is a miss");
	cache.remember("s", head + "question" + "answer");
	const next = head + "question" + "answer" + "follow-up";
	assert.deepEqual(cache.lookup("s", next), { chars: (head + "question" + "answer").length, hot: true }, "exact, not block-rounded");

	// A subagent (other session) shares the head: whole blocks only, restored from ssd.
	assert.deepEqual(cache.lookup("sub", head + "subagent task"), { chars: 3 * B, hot: false });
	// Other processes' block hashes count too.
	const other = blockHashes(textOf("x", 5), B);
	assert.deepEqual(cache.lookup("t", textOf("x", 5) + "more", [other]), { chars: 5 * B, hot: false });
	// Less than a block in common (a shared "<system>" tag) is no hit.
	assert.deepEqual(cache.lookup("u", "h".repeat(B - 1) + "z".repeat(5 * B)), { chars: 0, hot: false });

	cache.forceMiss();
	assert.equal(cache.lookup("s", next).chars, 0, "forced miss");
	assert.equal(cache.lookup("s", next).hot, true, "only the next request misses");
});

test("cache: a session keeps its latest prefix, older branches stay until evicted", () => {
	const cache = new PromptCache(2, B);
	const a = textOf("a", 2);
	cache.remember("s", a);
	cache.remember("s", a + textOf("b", 2)); // extends the first: replaces it
	cache.remember("s", a + textOf("c", 2)); // a new branch: both kept
	assert.deepEqual(cache.lookup("s", a + textOf("b", 2) + "x"), { chars: 4 * B, hot: false }, "older branch, from ssd");
	assert.deepEqual(cache.lookup("s", a + textOf("c", 2) + "x"), { chars: 4 * B + 0, hot: true });
	cache.remember("t", textOf("z", 2)); // evicts the oldest entry (max 2)
	assert.equal(cache.lookup("s", a + textOf("b", 2) + "x").chars, 2 * B);
});

test("prefilledTokens inverts prefillSeconds for a prefill cut short", () => {
	const t = prefillSeconds(10_000, 60_000, P);
	near(prefilledTokens(10_000, 60_000, t / 2, P), 10_000 + 25_000, 2_000, "half the work, about half the tokens (flat Qwen4 curve)");
	near(prefillSeconds(10_000, prefilledTokens(10_000, 60_000, t / 3, P), P), t / 3, 1e-6, "exact inverse");
	assert.equal(prefilledTokens(10_000, 60_000, 0, P), 10_000);
	assert.equal(prefilledTokens(10_000, 60_000, t * 2, P), 60_000);
});

test("linkedAbort forwards Esc, and close() cuts upstream and drops its listener", () => {
	const caller = new AbortController();
	const link = linkedAbort(caller.signal);
	assert.equal(getEventListeners(caller.signal, "abort").length, 1);
	link.close();
	assert.equal(link.signal.aborted, true, "close() aborts upstream (pacing ended, e.g. pacer failure)");
	assert.equal(getEventListeners(caller.signal, "abort").length, 0, "no listener left on the caller's signal");
	const caller2 = new AbortController();
	const link2 = linkedAbort(caller2.signal);
	caller2.abort();
	assert.equal(link2.signal.aborted, true, "Esc reaches upstream");
	assert.equal(linkedAbort(caller2.signal).signal.aborted, true, "already aborted caller");
});

// --- Pacing with a fake upstream on a virtual clock --------------------------------------

class FakeClock implements Clock {
	t = 0;
	private timers: { at: number; resolve: () => void }[] = [];
	private scheduled = false;
	now() {
		return this.t;
	}
	sleep(ms: number, signal?: AbortSignal) {
		return new Promise<void>((resolve) => {
			if (ms <= 0 || signal?.aborted) return resolve();
			const timer = { at: this.t + ms, resolve };
			this.timers.push(timer);
			signal?.addEventListener("abort", () => {
				this.timers = this.timers.filter((x) => x !== timer);
				resolve();
			});
			this.schedule();
		});
	}
	// Advance to the earliest timer once everything runnable has run.
	private schedule() {
		if (this.scheduled) return;
		this.scheduled = true;
		setImmediate(() => {
			this.scheduled = false;
			this.timers.sort((a, b) => a.at - b.at);
			const next = this.timers.shift();
			if (!next) return;
			this.t = Math.max(this.t, next.at);
			next.resolve();
			if (this.timers.length) this.schedule();
		});
	}
}

function msg(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-completions",
		provider: "openrouter",
		model: "qwen/qwen4-35b-a3b",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 0,
	};
}

type Step = { delay: number; make: () => AssistantMessageEvent; arrived?: string };

// Builds an upstream event sequence that mutates one partial message, like pi's providers.
class Script {
	m = msg();
	steps: Step[] = [];
	start(delay = 0) {
		this.steps.push({ delay, make: () => ({ type: "start", partial: this.m }) });
		return this;
	}
	text(chunks: string[], gap: number, firstDelay = gap) {
		const idx = this.reserve();
		this.steps.push({ delay: firstDelay, make: () => ((this.m.content[idx] = { type: "text", text: "" }), { type: "text_start", contentIndex: idx, partial: this.m }) });
		for (const c of chunks)
			this.steps.push({ delay: gap, arrived: c, make: () => ((this.m.content[idx] as any).text += c, { type: "text_delta", contentIndex: idx, delta: c, partial: this.m }) });
		this.steps.push({ delay: 0, make: () => ({ type: "text_end", contentIndex: idx, content: (this.m.content[idx] as any).text, partial: this.m }) });
		return this;
	}
	thinking(chunks: string[], gap: number) {
		const idx = this.reserve();
		this.steps.push({ delay: gap, make: () => ((this.m.content[idx] = { type: "thinking", thinking: "", thinkingSignature: "reasoning_content" }), { type: "thinking_start", contentIndex: idx, partial: this.m }) });
		for (const c of chunks)
			this.steps.push({ delay: gap, arrived: c, make: () => ((this.m.content[idx] as any).thinking += c, { type: "thinking_delta", contentIndex: idx, delta: c, partial: this.m }) });
		this.steps.push({ delay: 0, make: () => ({ type: "thinking_end", contentIndex: idx, content: (this.m.content[idx] as any).thinking, partial: this.m }) });
		return this;
	}
	tool(id: string, name: string, jsonChunks: string[], gap: number) {
		const idx = this.reserve();
		this.steps.push({ delay: gap, make: () => ((this.m.content[idx] = { type: "toolCall", id, name, arguments: {}, partialArgs: "" } as any), { type: "toolcall_start", contentIndex: idx, partial: this.m }) });
		for (const c of jsonChunks)
			this.steps.push({
				delay: gap,
				arrived: c,
				make: () => {
					const b = this.m.content[idx] as any;
					b.partialArgs += c;
					b.arguments = tryParse(b.partialArgs);
					return { type: "toolcall_delta", contentIndex: idx, delta: c, partial: this.m };
				},
			});
		this.steps.push({
			delay: 0,
			make: () => {
				const b = this.m.content[idx] as any;
				b.arguments = JSON.parse(b.partialArgs);
				delete b.partialArgs;
				return { type: "toolcall_end", contentIndex: idx, toolCall: { type: "toolCall", id, name, arguments: b.arguments }, partial: this.m };
			},
		});
		return this;
	}
	done(reason: "stop" | "toolUse" = "stop") {
		this.steps.push({
			delay: 0,
			make: () => {
				this.m.usage = { input: 1000, output: 42, cacheRead: 64000, cacheWrite: 0, totalTokens: 65042, cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0, total: 0.6 } };
				this.m.stopReason = reason;
				return { type: "done", reason, message: this.m };
			},
		});
		return this;
	}
	private slots = 0;
	private reserve() {
		return this.slots++;
	}
	// Plays the script on the clock; records when each delta's text was delivered.
	async *play(clock: Clock, signal: AbortSignal | undefined, delivered: { at: number; text: string }[], seen: { aborted: boolean }) {
		for (const s of this.steps) {
			await clock.sleep(s.delay, signal);
			if (signal?.aborted) {
				seen.aborted = true;
				yield { type: "error", reason: "aborted", error: { ...this.m, stopReason: "aborted", errorMessage: "aborted" } } as AssistantMessageEvent;
				return;
			}
			const event = s.make();
			if (s.arrived) delivered.push({ at: clock.now(), text: s.arrived });
			yield event;
		}
	}
}

function tryParse(s: string): Record<string, unknown> {
	for (let end = s.length; end > 0; end--) {
		for (const suffix of ["", '"}', "}", '"]}', "]}"]) {
			try {
				return JSON.parse(s.slice(0, end) + suffix);
			} catch {}
		}
	}
	return {};
}

type Got = { at: number; event: AssistantMessageEvent; snapshot: string };

// `upstream` replaces the script's playback, for upstreams that misbehave.
async function run(
	script: Script,
	opts: { promptTokens: number; cachedTokens: number; load?: () => number; abortAt?: number; upstream?: (clock: Clock) => AsyncIterable<AssistantMessageEvent> },
) {
	const clock = new FakeClock();
	const controller = new AbortController();
	const delivered: { at: number; text: string }[] = [];
	const seen = { aborted: false };
	const got: Got[] = [];
	if (opts.abortAt !== undefined) clock.sleep(opts.abortAt).then(() => controller.abort());
	// Upstream gets its own signal, linked to Esc and closed when pacing ends,
	// exactly as index.ts wires it.
	const link = linkedAbort(controller.signal);
	const stats = await paceStream({
		upstream: opts.upstream ? opts.upstream(clock) : script.play(clock, link.signal, delivered, seen),
		// Snapshot the partial at emit time: what the TUI would render then.
		push: (event) => got.push({ at: clock.now(), event, snapshot: JSON.stringify("partial" in event ? event.partial.content : null) }),
		signal: controller.signal,
		params: P,
		promptTokens: opts.promptTokens,
		cachedTokens: opts.cachedTokens,
		charsPerToken: 3.6,
		load: opts.load ?? (() => 1),
		parsePartialJson: tryParse,
		clock,
	}).finally(() => link.close());
	return { stats, got, delivered, seen, clock };
}

// Merge consecutive deltas for the same block so split deltas compare equal.
function normalize(events: AssistantMessageEvent[]) {
	const out: { type: string; idx?: number; delta?: string }[] = [];
	for (const e of events) {
		const idx = "contentIndex" in e ? e.contentIndex : undefined;
		const prev = out[out.length - 1];
		if (e.type.endsWith("_delta") && prev && prev.type === e.type && prev.idx === idx) prev.delta += (e as any).delta;
		else out.push({ type: e.type, idx, delta: e.type.endsWith("_delta") ? (e as any).delta : undefined });
	}
	return out;
}

async function reference(build: () => Script) {
	const events: AssistantMessageEvent[] = [];
	for await (const e of build().play({ now: () => 0, sleep: async () => {} }, undefined, [], { aborted: false })) events.push(e);
	return events;
}

const longText = "The quick brown fox jumps over the lazy dog. ".repeat(40); // ~1800 chars, ~500 tokens
const buildChat = () => new Script().start(10).thinking(["Let me ", "think."], 5).text(longText.match(/.{1,40}/gs)!, 5).done();

test("fast upstream: TTFT equals simulated prefill, then paced at g(d); content and usage unchanged", async () => {
	const { stats, got, delivered } = await run(buildChat(), { promptTokens: 65536, cachedTokens: 0 });
	const ref = await reference(buildChat);

	assert.deepEqual(normalize(got.map((g) => g.event)), normalize(ref), "same event order and content");
	const done = got.at(-1)!.event;
	assert.equal(done.type, "done");
	assert.deepEqual((done as any).message, (ref.at(-1) as any).message, "final message identical, usage included");
	assert.equal(got.filter((g) => g.event.type === "start").length, 1, "exactly one start");

	near(stats.ttftMs / 1000, ttft(0, 65536), 0.06, "TTFT");
	assert.equal(stats.upstreamLimited, false);
	assert.equal(stats.upstreamLimitedTtft || stats.upstreamLimitedGen, false);
	const rate = stats.genTokens / (stats.genMs / 1000);
	near(rate, generationRate(65536, P), 3, "paced tok/s at 64K depth");
	assert.ok(stats.genTokens > 400 && stats.genTokens < 600, `generated tokens ${stats.genTokens}`);

	// Upstream's own timing is measured too: first content (thinking_start) at 10 + 5 ms, then
	// 2 thinking deltas, text_start and one delta per text chunk, 5 ms apart.
	assert.equal(stats.upstreamTtftMs, 15);
	near(stats.upstreamGenMs, 5 * (3 + longText.match(/.{1,40}/gs)!.length), 1, "upstream generation span");
	assert.ok(stats.upstreamTotalMs! < 500, `upstream finished at ${stats.upstreamTotalMs} ms`);
	near(stats.totalMs, stats.ttftMs + stats.genMs, 1, "sim turn = TTFT + generation");
	const expectedAdded = ttft(0, 65536) * 1000 + (stats.genTokens / generationRate(65536, P)) * 1000 - stats.upstreamTotalMs!;
	near(stats.totalMs - stats.upstreamTotalMs!, expectedAdded, 300, "simulation added the prefill and pacing delay (ms)");

	// Never emit text before upstream delivered it.
	assertNeverAhead(got, delivered);
	// The partial never shows text that has not been emitted yet.
	let shown = "";
	for (const g of got) if (g.event.type === "text_delta") {
		shown += g.event.delta;
		assert.ok(g.snapshot.includes(JSON.stringify(shown).slice(1, -1)), "partial matches emitted text");
		assert.ok(!g.snapshot.includes(JSON.stringify(longText).slice(1, -1)) || shown === longText, "partial does not leak future text");
	}
});

function assertNeverAhead(got: Got[], delivered: { at: number; text: string }[]) {
	let emitted = 0;
	for (const g of got) {
		if (!g.event.type.endsWith("_delta")) continue;
		emitted += (g.event as any).delta.length;
		const available = delivered.filter((d) => d.at <= g.at).reduce((n, d) => n + d.text.length, 0);
		assert.ok(emitted <= available, `emitted ${emitted} chars at ${g.at} ms but upstream had delivered ${available}`);
	}
}

test("slow upstream is passed through and flagged upstream-limited", async () => {
	// Small cached prompt (sim TTFT ~0.35 s) but upstream needs 3 s for the first token,
	// then delivers 4 chars every 100 ms (~11 tok/s, far below the simulated ~140).
	const build = () => new Script().start(0).text(Array(30).fill("abcd"), 100, 3000).done();
	const { stats, got, delivered } = await run(build(), { promptTokens: 2000, cachedTokens: 1000 });
	assert.ok(stats.ttftMs >= 3000, `TTFT ${stats.ttftMs} waits for upstream`);
	assert.equal(stats.upstreamLimited, true);
	assert.equal(stats.upstreamLimitedTtft, true, "first token waited on upstream");
	assert.equal(stats.upstreamLimitedGen, true, "streaming waited on upstream");
	assert.equal(stats.upstreamTtftMs, 3000);
	assert.ok(stats.totalMs - stats.upstreamTotalMs! < 100, "slow upstream: almost no delay added");
	assertNeverAhead(got, delivered);
	assert.deepEqual(normalize(got.map((g) => g.event)), normalize(await reference(build)));
});

test("slow first token but fast streaming is flagged as TTFT-limited only", async () => {
	// Cached prompt (sim TTFT ~0.35 s), upstream's first token at 1.5 s, then a long
	// answer at 5 ms per 40-char chunk, far faster than the simulated ~140 tok/s.
	const build = () => new Script().start(0).text(longText.match(/.{1,40}/gs)!, 5, 1500).done();
	const { stats } = await run(build(), { promptTokens: 2000, cachedTokens: 1000 });
	assert.equal(stats.upstreamLimitedTtft, true);
	assert.equal(stats.upstreamLimitedGen, false, "generation was paced by the simulation");
	near(stats.ttftLagMs, 1500 - stats.prefillMs, 60, "wait before the first token");
	assert.ok(stats.genLagMs < 50, `only the 5 ms gap after text_start waits on upstream (${stats.genLagMs} ms)`);
	assert.ok(stats.genMs > 5 * stats.upstreamGenMs, "simulated generation slower than upstream");
});

test("tool call arguments stream in pieces and arrive intact and valid", async () => {
	const args = { path: "src/main.go", content: "package main\n\nfunc main() {\n\tprintln(\"hi\")\n}\n".repeat(30) };
	const json = JSON.stringify(args);
	const build = () => new Script().start(0).text(["Writing the file."], 5).tool("call_1", "write", [json], 5).done("toolUse");
	const { got } = await run(build(), { promptTokens: 4000, cachedTokens: 3500 });

	const deltas = got.filter((g) => g.event.type === "toolcall_delta");
	assert.ok(deltas.length > 5, `one big upstream delta is released in ${deltas.length} pieces`);
	assert.equal(deltas.map((g) => (g.event as any).delta).join(""), json);
	for (const g of deltas) assert.ok(!g.snapshot.includes("partialArgs"), "upstream's internal partialArgs never leaks");
	const end = got.find((g) => g.event.type === "toolcall_end")!.event as any;
	assert.deepEqual(end.toolCall, { type: "toolCall", id: "call_1", name: "write", arguments: args });
	const done = got.at(-1)!.event as any;
	assert.equal(done.reason, "toolUse");
	assert.deepEqual(done.message.content[1], { type: "toolCall", id: "call_1", name: "write", arguments: args });
});

test("abort during prefill cancels the timer and the upstream request", async () => {
	// Upstream is still streaming (100 ms per chunk) when Esc is pressed at 2 s.
	const build = () => new Script().start(0).text(longText.match(/.{1,40}/gs)!, 100).done();
	const { stats, got, seen, clock } = await run(build(), { promptTokens: 131072, cachedTokens: 0, abortAt: 2000 });
	assert.equal(stats.aborted, true);
	assert.ok(clock.now() < 2200, `stopped at ${clock.now()} ms, not after the 35 s prefill`);
	const last = got.at(-1)!.event as any;
	assert.equal(last.type, "error");
	assert.equal(last.reason, "aborted");
	assert.equal(got.filter((g) => g.event.type === "error" || g.event.type === "done").length, 1, "exactly one terminal event");
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(seen.aborted, true, "upstream saw the abort (through linkedAbort)");
	// Only about 2 s of the cold 128K prefill was done: the rest must not count as cached.
	assert.ok(stats.prefillWorkLeft > stats.prefillWork * 0.8, `prefill work left ${stats.prefillWorkLeft.toFixed(1)} of ${stats.prefillWork.toFixed(1)} s`);
});

test("abort mid-generation keeps only the text already shown", async () => {
	const { got } = await run(buildChat(), { promptTokens: 1000, cachedTokens: 0, abortAt: 1500 });
	const last = got.at(-1)!.event as any;
	assert.equal(last.type, "error");
	const shown = got.filter((g) => g.event.type === "text_delta").map((g) => (g.event as any).delta).join("");
	assert.ok(shown.length > 0 && shown.length < longText.length, `shown ${shown.length} chars before abort`);
	assert.equal(last.error.content.find((b: any) => b.type === "text").text, shown);
	// Upstream had already finished (and billed) the answer; its usage is kept.
	assert.equal(last.error.usage.output, 42);
	assert.equal(last.error.usage.cost.total, 0.6);
});

test("upstream ending without done or error still ends the stream with an error", async () => {
	// No .done(): pi would otherwise wait for the result forever.
	const { got, stats } = await run(new Script().start(0).text(["Hello there."], 5), { promptTokens: 1000, cachedTokens: 0 });
	const last = got.at(-1)!.event as any;
	assert.equal(last.type, "error");
	assert.match(last.error.errorMessage, /ended without/);
	assert.equal(last.error.content[0].text, "Hello there.", "content shown so far is kept");
	assert.equal(stats.final, last.error);
});

test("a throwing upstream becomes an error event, not an unhandled rejection", async () => {
	const upstream = async function* (clock: Clock) {
		const m = msg();
		yield { type: "start", partial: m } as AssistantMessageEvent;
		await clock.sleep(10);
		throw new Error("socket hang up");
	};
	const { got } = await run(new Script(), { promptTokens: 1000, cachedTokens: 0, upstream });
	const last = got.at(-1)!.event as any;
	assert.equal(last.type, "error");
	assert.match(last.error.errorMessage, /socket hang up/);
	assert.equal(got.filter((g) => g.event.type === "error" || g.event.type === "done").length, 1);
});

test("an upstream error before any content is shown at once, not after the prefill", async () => {
	const upstream = async function* (clock: Clock) {
		const m = msg();
		yield { type: "start", partial: m } as AssistantMessageEvent;
		await clock.sleep(200);
		yield { type: "error", reason: "error", error: { ...m, stopReason: "error", errorMessage: "429 rate limited" } } as AssistantMessageEvent;
	};
	// Cold 128K prompt: ~36 s of simulated prefill that must not delay the error.
	const { got, clock } = await run(new Script(), { promptTokens: 131072, cachedTokens: 0, upstream });
	const last = got.at(-1)!;
	assert.equal(last.event.type, "error");
	assert.ok(last.at < 400, `error shown at ${last.at} ms`);
	assert.ok(clock.now() < 400);
});

test("an early upstream error leaves the prefill unfinished, so pi's retry is not a cache hit", async () => {
	const upstream = async function* (clock: Clock) {
		const m = msg();
		yield { type: "start", partial: m } as AssistantMessageEvent;
		await clock.sleep(200);
		yield { type: "error", reason: "error", error: { ...m, stopReason: "error", errorMessage: "503" } } as AssistantMessageEvent;
	};
	const { stats } = await run(new Script(), { promptTokens: 65536, cachedTokens: 0, upstream });
	assert.ok(stats.prefillWorkLeft > 0.9 * stats.prefillWork, "almost all of the ~14 s prefill is left");
	const fast = await run(buildChat(), { promptTokens: 4096, cachedTokens: 0 });
	assert.equal(fast.stats.prefillWorkLeft, 0, "a normal request finishes its prefill");
});

test("the final message drops upstream's durationMs, so pi 1.x times the simulated stream", async () => {
	const upstream = async function* () {
		const m = msg();
		yield { type: "start", partial: m } as AssistantMessageEvent;
		yield { type: "done", reason: "stop", message: { ...m, durationMs: 1234 } } as unknown as AssistantMessageEvent;
	};
	const { got } = await run(new Script(), { promptTokens: 1000, cachedTokens: 0, upstream });
	const done = got.at(-1)!.event as any;
	assert.equal(done.type, "done");
	assert.equal("durationMs" in done.message, false);
	assert.deepEqual(done.message, msg(), "everything else unchanged");
});

test("parallel requests: with 2 in flight, prefill takes twice as long", async () => {
	const { stats } = await run(buildChat(), { promptTokens: 32768, cachedTokens: 0, load: () => 2 });
	near(stats.prefillMs / 1000, 2 * ttft(0, 32768), 0.1, "prefill with N=2");
});
