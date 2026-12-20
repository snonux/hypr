# Mac Studio Sim

Makes a cloud model feel like it will on a Mac Studio M5 Max 64 GB running
oMLX. The answers are the cloud model's, unchanged; only the timing changes:
time to first token follows a simulated prefill (with prompt cache hits and
misses), and tokens stream at simulated generation speed. Four models:

| model | answers from | on the simulated Mac |
|-------|--------------|----------------------|
| `mac-studio-sim/qwen4-35b-a3b` | OpenRouter `qwen/qwen4-35b-a3b` | MoE, 3B active: ~5,000 tok/s prefill, ~125 tok/s generation |
| `mac-studio-sim/gemma4-31b` | Ollama cloud `gemma4:31b-cloud` (your subscription, `OLLAMA_API_KEY`) | dense 31B: ~700 tok/s prefill, ~38 tok/s with DFlash (~26 without) |
| `mac-studio-sim/mistral5-nano-95b-a7b` | OpenRouter `mistralai/mistral-5-nano` | 3-bit oQ3e-mtp with Lightning MTP on. Estimated prose pacing on a 64 GB M5 Max is 1,860 tok/s prefill and 63.4 tok/s generation at 4K, falling to 1,550 and 51.9 at the 196,608-token simulation cap. See [Mistral 5 Nano](#mistral-5-nano). |
| `mac-studio-sim/muse-glimmer-1.5-30b` | OpenRouter `meta/muse-glimmer-1.5` with tool calling, paced with the published 1.5 measurements through 128K | dense 30B, INT4 with the DFlash-2 drafter: ~1,400 tok/s prefill falling to ~810 at 128K, ~56 tok/s generation falling to ~46 (Meta's M5 Max figures; ~28 without the drafter). The upstream requires reasoning, so the model configuration uses OpenRouter’s default when Pi sends no explicit reasoning level. |

```bash
pimac        # = pi --model mac-studio-sim/qwen4-35b-a3b
pimacg       # = pi --model mac-studio-sim/gemma4-31b
pimacm       # = pi --model mac-studio-sim/mistral5-nano-95b-a7b
pimacgl      # = pi --model mac-studio-sim/muse-glimmer-1.5-30b
```

Each model has its own benchmark table, presets, chars/token calibration and
prompt cache in `config.json` under `models`; the simulated Mac, the request
overhead and the cache size are shared. Below, "upstream" is the model's cloud
provider (OpenRouter or Ollama cloud).

The footer shows what the simulated Mac did on the last request, next to
what upstream actually delivered:

```text
sim M5 Max 64GB | ctx 9K | cached 0 | TTFT 2.1s | 107 tok/s (upstream 137) | +1.1s vs upstream
```

`107 tok/s (upstream 137)` is the simulated generation speed and the speed
upstream streamed the same tokens at; `+1.1s vs upstream` is how much longer
the turn took than upstream needed. While a request is in prefill the footer
shows `prefill ~1.9s` instead.

`upstream-limited` means upstream was slower than the simulated Mac for a
noticeable part of the turn (over 250 ms and over 10% of it), so that part
shows upstream's speed; the real Mac would have been faster. The suffix says
where: `(TTFT)` when upstream's first token came after the simulated
prefill, `(gen)` when it streamed slower than the simulated `g(d)`, or both.

## How it works

The extension registers a `mac-studio-sim` provider whose models copy the
metadata of their upstream models from `models.json`
(`openrouter/qwen/qwen4-35b-a3b`, `ollama-cloud/gemma4:31b-cloud`). Its stream
calls the real model through pi's model registry (the upstream provider's own
auth and compat, plus Qwen4's `upstreamRouting` from `config.json`, lowest
latency first on OpenRouter), buffers the upstream events and re-emits them on
a simulated clock:

- the first content event waits until simulated prefill is done
- text, thinking and tool-call argument deltas are released at `g(d)`;
  large deltas are split so they stream instead of appearing at once
- nothing is shown before upstream has delivered it
- the final message is upstream's, so content and usage are unchanged
  (pi 1.x records the simulated duration, not upstream's)
- on Esc, the timer and the upstream request stop together, and the
  stored message holds only the text that was shown (its usage and cost are
  upstream's, which has usually billed the whole answer by then)
- an upstream error before any output (auth, rate limit) is shown at once,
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
`$XDG_RUNTIME_DIR/mac-studio-sim-cache/<model>`, which also outlive pi, like
oMLX's SSD cache outlives a restart. Each model has its own cache: KV of one
model is no use to the other.

What is cached is what the Mac would have prefilled: after Esc during prefill,
or an upstream error before any output (which pi retries), only the part the
simulated prefill got through, so the retry pays for the rest. pi leaves
errored and aborted answers out of the next prompt, and so does the cache.
After compaction only the system prompt and tools stay cached; a changed
system prompt or tool list (on pi 1.x, a tool added mid-session, unless the
model accepts system messages mid-conversation) or `/macsim miss` makes a
request cold.

Earlier thinking (`thinkingHistory` in `config.json`): Qwen4's chat template
keeps it by default (`preserve_thinking`, `"keep"`). Gemma 4 keeps it only
within a user turn, between tool calls, and drops all of it once a new user
message arrives (Google's Gemma 4 prompt formatting guide, `"turn"`). So with
Gemma every new user message changes the prompt at the previous turn's first
thinking block, and everything from there (that turn's tool calls and results)
is prefilled again: at ~700 tok/s, a turn with 20K tokens of tool output costs
~30 s before the next answer starts.

Requests in flight are counted across processes and models (one file each in
`$XDG_RUNTIME_DIR/mac-studio-sim`, touched every 5 s while it runs; one left
behind by a crashed pi stops counting after 30 s). With N active, prefill runs
at `p/N` and each stream generates at `g * speedup(N) / N`, with the measured
aggregate speedup (MTP batches worse: 1.15x at 2 streams vs 1.65x without).

Token counts: the prompt is estimated from its characters, each image as
1000 tokens (`imageTokens`), and both chars-per-token ratios (prompt text and
output) are recalibrated from upstream's reported usage after each request:
the prompt ratio from the last prompt, the output ratio from all answers so far
(a short tool call alone would drag it down). Qwen4 output comes out at ~4.2
chars/token, Gemma 4 at ~4.0. Each model calibrates on its own.

Needs pi 1.x: providers get the system prompt and tools as system messages in
the transcript, and the upstream call goes through `ctx.modelRegistry`.

## Timing model

The timing tables in `config.json` store the average cold prefill and
generation rates at each context length. The simulator interpolates cost per
prompt token between prefill rows and time per generated token across decode
rows. It reproduces each table point exactly. Past the last row both rates
continue along the same trend.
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

### Gemma 4 31B

Dense 31B, so every token reads all the weights: prefill is ~8x and
generation ~4x slower than Qwen4's 3B-active MoE. The table is
gemma-4-31B-it-MLX-4bit on an M5 Max with the 40-core GPU and 64 GB, oMLX
0.6.4, TurboQuant KV 4-bit, MTP and DFlash off (omlx.ai community benchmarks
`6nxtdtv9` and `rmeiy1bw`; rows at 1K, 4K and 16K only). Presets:

| preset | prefill | generation | basis |
|--------|---------|------------|-------|
| `spec dflash` (default) | x1 | x1.48 | measured: DFlash with the 31B drafter, same machine (64 GB, oMLX 0.7.0rc1, `dfthfco9`): 38.0 tok/s at 4K vs 25.6 without; prefill 751 vs 738 tok/s |
| `spec off` | x1 | x1 | the table as measured; batch speedup 1.64x at 2 streams (4-bit run), 2.37x/2.66x at 4/8 (8-bit run) |
| `8bit` | x0.8 | x0.55 | 8-bit runs on a 128 GB M5 Max (oMLX 0.3.x, so partly older software) vs the 4-bit table |

With the defaults:

| context | cold TTFT | +5K tokens on a cached prefix | generation |
|---------|-----------|-------------------------------|------------|
| 4K      | 5.6 s     | 7.7 s                         | 38 tok/s   |
| 16K     | 24 s      | 8.4 s                         | 35 tok/s   |
| 32K     | 53 s      | 9.8 s                         | 31 tok/s   |
| 64K     | 124 s     | 12.6 s                        | 26 tok/s   |
| 128K    | 322 s     | 18.3 s                        | 20 tok/s   |

Cached follow-up turns are what make it usable as an agent: a tool result of a
few K tokens costs several seconds, a cold 16K prompt (a fresh session whose
system prompt is not cached yet) ~24 s. Past 16K is extrapolated; at 32K it
gives 621 tok/s average prefill and 21 tok/s generation without DFlash, close
to a 64 GB qat-OptiQ run that lost 12% prefill and 18% generation from 16K to
32K (598 and 19 tok/s from this table).

### Your own Mac

When your Mac arrives, run oMLX's benchmark with your real settings and paste
its rows into the model's `measured` (set the matching presets to x1): the
simulation then reproduces your machine at every measured context length.

## How close is this to the real Mac?

Close at short and medium contexts, but not exact. What it cannot reproduce
(written for Qwen4; Gemma 4 differences at the end):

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

For Gemma 4:

- **Upstream is Ollama cloud**, no provider routing. Ollama cloud is far faster
  than the simulated Mac here (~500 tok/s streaming), so it rarely limits the
  simulation, except for its ~0.5-1 s first token on cached turns.
- **The DFlash factor is one 4K run on Python code**; drafts are accepted less
  often on prose and thinking, so real agent turns may stream slower than
  38 tok/s. `/macsim spec off` gives the measured 26 tok/s floor. DFlash also
  needs ~9 GB more memory (27.8 GB peak vs 18.8 GB) and an oMLX 0.7 build.
- **Only 16K is measured**; 32K agrees with another run (above), beyond that
  is the trend. An 8-bit run without TurboQuant fell to 8 tok/s at 32K, so long
  contexts may be slower than shown if TurboQuant KV is off.
- **Memory:** weights ~19 GB at 4-bit. KV is estimated at ~160 KB/token
  without TurboQuant (from peak memory growth in the 8-bit runs; also used for
  SSD restore time), so 256K would need ~42 GB more and does not fit in 64 GB;
  TurboQuant KV 4-bit cuts that to a quarter. Not simulated, as for Qwen4.
- **The thinking drop at each new user message** follows Google's guide; the
  stock chat template has had bugs here, and oMLX may render it differently.

### Mistral 5 Nano

The prose baseline is the 64 GB M4 Max (40-core GPU) running the 3-bit
oQ3e-mtp build in oMLX 0.8.7 with Lightning MTP. The English novel test
measured 920.3 prefill and 54.6 generation tok/s at 1,024 tokens, and 928.7
and 56.4 at 4,096 tokens. [oMLX M4 Max baseline](https://omlx.ai/benchmarks/performance/jpt2xxna)

The short-context estimate applies a 2× prefill factor. This rounds down
the 4K ratio between the slower 64 GB M5 Max Python run and the M4 Max
prose baseline. Those Python runs measured 1,899–3,128 prefill and 89.6–99.6
generation tok/s at 4K. They use a different workload and oMLX version.
The estimate scales prose generation by Apple's 614/546 GB/s memory
bandwidth ratio. Lightning MTP is already included in the baseline.
[M5 Max run 1](https://omlx.ai/benchmarks/performance/3v38vob2) ·
[M5 Max run 2](https://omlx.ai/benchmarks/performance/vo3oejn3) ·
[Apple chip comparison](https://www.apple.com/mac/compare/?modelList=MacBook-Pro-16-M5-Max%2CMacBook-Pro-16-M4-Max)

Beyond 4K, the estimates borrow the relative changes through 200K from
an M5 Pro run of the same 3-bit build with Python prompts, 8-bit Affine
KV and MTP off. The simulator uses the 200K ratios at its 196,608-token
cap. Memory fit at that cap on the 64 GB M5 Max is unverified.
[oMLX M5 Pro context curve](https://omlx.ai/benchmarks/performance/jp53i00e)

## /macsim

```text
/macsim                 show the last request, session totals, settings and sample numbers
/macsim on | off        off = raw upstream speed, all models (the simulated cache stays current)
/macsim miss            next request is a cold prefill

Qwen4 (mac-studio-sim/qwen4-35b-a3b):
/macsim quant 4bit|8bit 8bit: prefill x0.95, generation x0.72 (also /macsim 8bit)
/macsim mtp on|off      on: prefill x0.8, generation x1.15, worse batching
/macsim table ssd|ram   n-gram table on SSD: generation x0.9

Gemma 4 (mac-studio-sim/gemma4-31b):
/macsim quant 4bit|8bit 8bit: prefill x0.8, generation x0.55 (also /macsim 8bit)
/macsim spec dflash|off dflash: generation x1.48, worse batching
```

Settings apply to the selected sim model (or Qwen4 when another model is selected).

Besides the footer line, `/macsim` compares the simulation with upstream:

```text
last: TTFT 0.8s sim vs 0.8s upstream (+0.0s) | gen 110 tok/s sim vs 143 upstream (1.3x slower) | turn 2.1s vs 1.8s (+0.3s added) | ~150 tokens | waited on upstream 0.6s before first token, 0.2s during gen
session: 2 requests, +1.4s added | TTFT avg 1.5s sim vs 1.5s upstream | gen 108 vs 138 tok/s (1.3x slower) | upstream-limited 2 (TTFT 1, gen 1)
```

`1.3x slower` is how far generation was throttled below upstream's speed;
`+0.3s added` is the delay the simulation added to the turn. The session line
covers completed requests only (no aborts) and restarts with each new session.

These choices last for the running pi process. Totals and the last request
are kept per model. To change the defaults or
retune once the real machine arrives, edit `config.json` and `/reload`.

## Tests

```bash
node --test pi/agent/extensions/mac-studio-sim/sim.test.ts
```

They check that the timing reproduces every measured row (in any order), the
presets and the batch speedups, for both models (Gemma's 32K against the
independent run); that the transcript's system messages make the header
(replayed, or in place), earlier thinking is kept or dropped per model,
errored answers are left out and images count at a fixed size; the
shared block cache; and they run the pacer against a fake upstream on a
virtual clock: event order, content and usage are unchanged, nothing shows
before upstream delivers it, OpenRouter's own timing is measured and a slow
first token is told apart from slow streaming, tool calls arrive intact, abort
reaches upstream through the same linked signal as in pi and keeps upstream's
usage, a prefill cut short is not counted as cached, a broken or failing
upstream always ends the stream with one error, and two requests in flight
halve prefill speed. `index.ts` (pi wiring, files, footer) is checked by
running pi.
