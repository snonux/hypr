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
sim M5 Max 64GB | ctx 10K | cached 0 | TTFT 2.5s | 123 tok/s (upstream 256) | +3.9s vs upstream
```

`123 tok/s (upstream 256)` is the simulated generation speed and the speed
OpenRouter streamed the same tokens at; `+3.9s vs upstream` is how much longer
the turn took than OpenRouter needed. While a request is in prefill the footer
shows `prefill ~1.9s` instead.

`upstream-limited` means OpenRouter was slower than the simulated Mac for a
noticeable part of the turn (over 250 ms and over 10% of it), so that part
shows OpenRouter's speed; the real Mac would have been faster. The suffix says
where: `(TTFT)` when OpenRouter's first token came after the simulated
prefill, `(gen)` when it streamed slower than the simulated `g(d)`, or both.

## How it works

The extension registers a `mac-studio-sim` provider. Its stream calls the
real `openrouter/qwen/qwen4-35b-a3b` model (copied from `models.json`, same
API key, compat and routing), buffers the upstream events and re-emits them on
a simulated clock:

- the first content event waits until simulated prefill is done
- text, thinking and tool-call argument deltas are released at `g(d)`;
  large deltas are split so they stream instead of appearing at once
- nothing is shown before OpenRouter has delivered it
- the final message is OpenRouter's, so content and usage are unchanged
- on Esc, the timer and the OpenRouter request stop together, and the
  stored message holds only the text that was shown (its usage and cost are
  OpenRouter's, which has usually billed the whole answer by then)
- an OpenRouter error before any output (auth, rate limit) is shown at once,
  without waiting out the simulated prefill

Prompt cache: per session, the previous prompt plus its response is kept.
The longest common prefix with the next prompt counts as cached; only the rest
is prefilled. Compaction, a changed system prompt or tool list, or
`/macsim miss` make the next request cold. Subagents (separate `pi` processes)
have their own cache but share the machine: requests in flight are counted
across processes, and with N active, prefill runs at `p/N` and each stream
generates at `g * N^0.65 / N` (measured: 1.69x aggregate at 2 streams,
2.35x at 4).

Token counts: the prompt is estimated from its characters, with the
chars-per-token ratio recalibrated from OpenRouter's reported usage after
each request; generated tokens use `charsPerToken` (3.6).

## Timing model

With `d` = tokens in context:

```text
prefill     p(d) = P0 / (1 + K*d)    P0 = 4500 tok/s, K = 3.0e-5
            t(d0 -> d1) = ((d1 - d0) + K*(d1^2 - d0^2)/2) / P0
generation  g(d) = G0 / (1 + J*d)    G0 = 140 tok/s, J = 1.4e-5
overhead    150 ms per request
```

The constants are fitted to a measured oMLX run of Qwen3.5-35B-A3B 4-bit on an
M5 Max with a 40-core GPU and 128 GB (oMLX 0.2.23,
https://omlx.ai/benchmarks/w0rkpvrd); there is no Qwen4 or 64 GB run yet.

| context | cold TTFT measured | model | tok/s measured | model |
|---------|--------------------|-------|----------------|-------|
| 8K      | 2.0 s              | 2.2 s | 124            | 126   |
| 32K     | 9.8 s              | 11.0 s| 99             | 96    |
| 64K     | 27.5 s             | 29.0 s| 71             | 73    |
| 128K    | 90.8 s             | 86.5 s| 49             | 49    |

5K new tokens on 120K cached take ~5.3 s. Limits:

- Past 128K the model is too fast: at ~195K it gives ~177 s TTFT and ~37 tok/s
  where the benchmark measured ~226 s and 25 tok/s.
- A 32-core M5 Max would be roughly 0.8x (extrapolated).
- The `mtp` and `table` presets are unverified guesses; G0 = 140 already
  matches the measured speed without them.
- The cache keeps one prefix per session. oMLX keeps many prefixes, shared
  across sessions, with an SSD tier, so subagents and returning to an older
  branch are colder here than on the Mac, while an SSD reload (a few seconds
  at 128K) costs nothing here.
- Memory: at 4-bit the weights take ~19 GB and each 1K tokens of context
  ~85 MB, so one 256K context fits in 64 GB but four 128K streams do not.

## /macsim

```text
/macsim                 show the last request, session totals, settings and sample numbers
/macsim on | off        off = raw OpenRouter speed (the simulated cache stays current)
/macsim miss            next request is a cold prefill
/macsim quant 4bit|8bit 8bit: P0 x 0.95, G0 x 0.72 (measured; also /macsim 8bit)
/macsim mtp on|off      off: G0 / 1.15
/macsim table ssd|ram   ram: G0 / 0.9
```

Besides the footer line, `/macsim` compares the simulation with OpenRouter:

```text
last: TTFT 1.1s sim vs 1.1s upstream (+0.0s) | gen 112 tok/s sim vs 182 upstream (1.6x slower) | turn 2.4s vs 1.9s (+0.5s added) | ~142 tokens | waited on upstream 0.8s before first token, 0.1s during gen
session: 2 requests, +4.4s added | TTFT avg 1.8s sim vs 1.1s upstream | gen 121 vs 237 tok/s (2.0x slower) | upstream-limited 1 (TTFT 1, gen 0)
```

`1.6x slower` is how far generation was throttled below OpenRouter's speed;
`+0.5s added` is the delay the simulation added to the turn. The session line
covers completed requests only (no aborts) and restarts with each new session.

These choices last for the running pi process. To change the defaults or
retune once the real machine arrives, edit `config.json` and `/reload`.

## Tests

```bash
node --test pi/agent/extensions/mac-studio-sim/sim.test.ts
```

They check the timing model against the numbers above and run the pacer
against a fake upstream on a virtual clock: event order, content and usage are
unchanged, nothing shows before upstream delivers it, OpenRouter's own timing
is measured and a slow first token is told apart from slow streaming, tool calls
arrive intact, abort stops both sides and keeps upstream's usage, a broken or
failing upstream always ends the stream with one error, and two requests in
flight halve prefill speed.
