# Qwen Coder Hint

Qwen Coder models (for example `QuantTrio/Qwen3-Coder-30B-A3B-Instruct-AWQ`
and `Qwen/Qwen2.5-Coder-32B-Instruct-AWQ` on the Hyperstack VMs) were trained
on agent frameworks that finish a task by calling a `submit` tool. pi has no
such tool, so the call fails with `Tool submit not found`.

This extension appends a short note to the system prompt of every Qwen Coder
model, on any provider: there is no `submit` tool; answer directly, or run
`ask done <id>` for a tracked task. It uses the `before_agent_start` hook and
adds the note only once.

It replaces `nemotron-tool-repair`, which also repaired Nemotron 3 Super's
XML-style tool calls. Nemotron support was dropped on the move to pi 1.x:
its stream wrapper read `context.tools`, which providers no longer receive
since pi 0.86 (tools travel in the transcript's system messages).

## Test

```bash
node --test pi/agent/extensions/qwen-coder-hint/index.test.ts
```
