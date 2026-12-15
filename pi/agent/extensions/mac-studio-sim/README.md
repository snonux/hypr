# Mac Studio Sim

Makes the OpenRouter Qwen4 35B-A3B model feel like it will on a Mac Studio
M5 Max 64 GB running oMLX. The answers are OpenRouter's, unchanged; only the
timing changes: time to first token follows a simulated prefill (with prompt
cache hits and misses), and tokens stream at simulated generation speed.

```bash
pimac        # = pi --model mac-studio-sim/qwen4-35b-a3b
```

The footer shows what the simulated Mac did on the last request, next to
what OpenRouter actually delivered:

```text
sim M5 Max 64GB | ctx 9K | cached 0 | TTFT 2.1s | 107 tok/s (upstream 137) | +1.1s vs upstream
```

`107 tok/s (upstream 137)` is the simulated generation speed and the speed
OpenRouter streamed the same tokens at; `+1.1s vs upstream` is how much longer
the turn took than OpenRouter needed. While a request is in prefill the footer
shows `prefill ~1.9s` instead.

`upstream-limited` means OpenRouter was slower than the simulated Mac for a
noticeable part of the turn (over 250 ms and over 10% of it), so that part
shows OpenRouter's speed; the real Mac would have been faster. The suffix says
where: `(TTFT)` when OpenRouter's first token came after the simulated
prefill, `(gen)` when it streamed slower than the simulated `g(d)`, or both.

## How it works

The extension registers a `mac-studio-sim` provider whose model copies the
metadata of `openrouter/qwen/qwen4-35b-a3b` from `models.json`. Its stream
calls that real model through pi's model registry (OpenRouter's own auth and
compat, plus `upstreamRouting` from `config.json`, lowest latency first),
buffers the upstream events and re-emits them on a simulated clock:

- the first content event waits until simulated prefill is done
- text, thinking and tool-call argument deltas are released at `g(d)`;
  large deltas are split so they stream instead of appearing at once
- nothing is shown before OpenRouter has delivered it
- the final message is OpenRouter's, so content and usage are unchanged
  (pi 1.x records the simulated duration, not OpenRouter's)
- on Esc, the timer and the OpenRouter request stop together, and the
  stored message holds only the text that was shown (its usage and cost are
  OpenRouter's, which has usually billed the whole answer by then)
- an OpenRouter error before any output (auth, rate limit) is shown at once,
  without waiting out the simulated prefill

Prompt cache, modeled on oMLX's paged cache with its SSD tier. Each prompt
plus its response is kept (the newest 32 in each pi process) and the longest
prefix the next prompt shares with any of them counts as cached; only the rest
is prefilled. A hit on the session's own latest prompt is hot and exact; any
other hit (a subagent sharing the system prompt and tools, an older branch,
after a restart) counts in whole 1024-character blocks, like oMLX's paged
blocks, and first loads its KV from SSD (`cached 9K from ssd` in the footer).
Under one block in common is no hit. Other pi processes (subagents run as
separate processes) see each session's latest prompt through block hashes in
`$XDG_RUNTIME_DIR/mac-studio-sim-cache`, which also outlive pi, like oMLX's
SSD cache outlives a restart.

What is cached is what the Mac would have prefilled: after Esc during prefill,
or an OpenRouter error before any output (which pi retries), only the part the
simulated prefill got through, so the retry pays for the rest. pi leaves
errored and aborted answers out of the next prompt, and so does the cache.
After compaction only the system prompt and tools stay cached; a changed
system prompt or tool list (on pi 1.x, a tool added mid-session, unless the
model accepts system messages mid-conversation) or `/macsim miss` makes a
request cold. Earlier turns' thinking stays in the prompt: pi sends it back
and Qwen4's chat template keeps it by default (`preserve_thinking`).

Requests in flight are counted across processes (one file each in
`$XDG_RUNTIME_DIR/mac-studio-sim`, touched every 5 s while it runs; one left
behind by a crashed pi stops counting after 30 s). With N active, prefill runs
at `p/N` and each stream generates at `g * speedup(N) / N`, with the measured
aggregate speedup (MTP batches worse: 1.15x at 2 streams vs 1.65x without).

Token counts: the prompt is estimated from its characters, each image as
1000 tokens (`imageTokens`), and both chars-per-token ratios (prompt text and
output) are recalibrated from OpenRouter's reported usage after each request:
the prompt ratio from the last prompt, the output ratio from all answers so far
(a short tool call alone would drag it down). Qwen4 output comes out at ~4.2
chars/token.

Needs pi 1.x: providers get the system prompt and tools as system messages in
the transcript, and the upstream call goes through `ctx.modelRegistry`.

## Timing model

Timing comes from a measured benchmark table in `config.json`, as oMLX's
benchmark reports it: per context length, the average cold prefill tok/s and
the generation tok/s. Between rows it interpolates (cost per prompt token
constant between rows, time per generated token linear in depth), so every
measured point is reproduced exactly. Past the last row both keep their trend.
A cached prefix saves exactly its own cold prefill; the 150 ms overhead is
paid by every request.

The table is Qwen4-35B-A3B at 4-bit (oQ4e) on an M5 Max with the 40-core GPU
and 64 GB, oMLX 0.8.6rc1, MTP off, n-gram table in RAM
(https://github.com/jundot/omlx/issues/6205), the closest match found for this
machine. Presets multiply it:

| preset | prefill | generation | basis |
|--------|---------|------------|-------|
| `mtp on` (default) | x0.8 | x1.15 | prefill: an independent 64 GB run with MTP measured 4,709-4,892 tok/s at 35K, vs ~6,000 without; generation: +15-29% reported for MTP on similar models (estimate) |
| `table ssd` (default) | x1 | x0.9 | your estimate, unmeasured |
| `8bit` | x0.95 | x0.72 | measured on Qwen3.5-35B-A3B; no Qwen4 8-bit run found |

With the defaults:

| context | cold TTFT | +5K tokens on a cached prefix | generation |
|---------|-----------|-------------------------------|------------|
| 16K     | 3.3 s     | 1.2 s                         | 126 tok/s  |
| 64K     | 13.8 s    | 1.2 s                         | 116 tok/s  |
| 128K    | 28.2 s    | 1.3 s                         | 107 tok/s  |
| 256K    | 58.9 s    | 1.4 s                         | 92 tok/s   |

When your Mac arrives, run oMLX's benchmark with your real settings and paste
its rows into `measured` (set the matching presets to x1): the simulation then
reproduces your machine at every measured context length.

## How close is this to the real Mac?

Close at short and medium contexts, but not exact. What it cannot reproduce:

- **OpenRouter is the floor.** Nothing is shown before OpenRouter sends it. On
  cached follow-up turns the Mac would answer in ~0.2 s, OpenRouter takes
  ~0.5-1 s, so short agent turns feel up to ~0.5 s slower than the Mac (the
  footer says `upstream-limited (TTFT)`). The sim model routes to the
  lowest-latency OpenRouter provider to keep this small.
- **Answers are OpenRouter's FP8 model, not your local 4-bit quant.** Quality,
  wording, answer length and tool-call reliability can differ somewhat; MTP
  acceptance (and so its speedup) also depends on the content.
- **Past 64K is extrapolated.** No run of this configuration goes further. A
  32-core, 36 GB M5 Max run slowed down far more past 64K (1,870 tok/s prefill
  at 128K), likely from memory pressure; 64 GB should not hit that, unmeasured.
- **The MTP and n-gram-table factors are estimates**, and so is the 8-bit preset.
- **The benchmark is a single community run** (its upload was rejected by
  oMLX's plausibility check as unusually fast; the independent 35K figure
  agrees within ~20%).
- **Memory limits are not simulated.** Qwen4's KV cache is small (10 sparse
  attention layers, ~25 KB/token), so at 4-bit even a 1M context should fit in
  64 GB with the n-gram table on SSD (~20 GB weights + ~26 GB KV); with the
  table in RAM (~32 GB weights) roughly 600K. Estimates, unmeasured. 8-bit with the table in RAM does not fit at all.
- **Not modeled:** image encoding time (images count as a fixed 1000 tokens), oMLX's 8-request concurrency cap,
  SSD cache eviction under memory pressure, and whether oMLX can reuse a
  partial prefix of Qwen4's hybrid (linear-attention) layers at any position.

## /macsim

```text
/macsim                 show the last request, session totals, settings and sample numbers
/macsim on | off        off = raw OpenRouter speed (the simulated cache stays current)
/macsim miss            next request is a cold prefill
/macsim quant 4bit|8bit 8bit: prefill x0.95, generation x0.72 (also /macsim 8bit)
/macsim mtp on|off      on: prefill x0.8, generation x1.15, worse batching
/macsim table ssd|ram   n-gram table on SSD: generation x0.9
```

Besides the footer line, `/macsim` compares the simulation with OpenRouter:

```text
last: TTFT 0.8s sim vs 0.8s upstream (+0.0s) | gen 110 tok/s sim vs 143 upstream (1.3x slower) | turn 2.1s vs 1.8s (+0.3s added) | ~150 tokens | waited on upstream 0.6s before first token, 0.2s during gen
session: 2 requests, +1.4s added | TTFT avg 1.5s sim vs 1.5s upstream | gen 108 vs 138 tok/s (1.3x slower) | upstream-limited 2 (TTFT 1, gen 1)
```

`1.3x slower` is how far generation was throttled below OpenRouter's speed;
`+0.3s added` is the delay the simulation added to the turn. The session line
covers completed requests only (no aborts) and restarts with each new session.

These choices last for the running pi process. To change the defaults or
retune once the real machine arrives, edit `config.json` and `/reload`.

## Tests

```bash
node --test pi/agent/extensions/mac-studio-sim/sim.test.ts
```

They check that the timing reproduces every measured row (in any order), the
presets and the batch speedups; that the transcript's system messages make
the header (replayed, or in place), errored answers are left out and images
count at a fixed size; the
shared block cache; and they run the pacer against a fake upstream on a
virtual clock: event order, content and usage are unchanged, nothing shows
before upstream delivers it, OpenRouter's own timing is measured and a slow
first token is told apart from slow streaming, tool calls arrive intact, abort
reaches upstream through the same linked signal as in pi and keeps upstream's
usage, a prefill cut short is not counted as cached, a broken or failing
upstream always ends the stream with one error, and two requests in flight
halve prefill speed. `index.ts` (pi wiring, files, footer) is checked by
running pi.
