# Quiet Mode

An Amp-like view of the transcript: thinking is hidden and every tool
call is one line, so the conversation reads as text. On by default; `/quiet off` brings
back pi's normal view.

```text
 ✓ Write x.txt
 ✓ Edit x.txt +1 -1
 ✓ Read x.txt
 ✗ $ ls -la /nonexistent-dir
   ls: cannot access '/nonexistent-dir': No such file or directory
   Command exited with code 2
```

| Input | Effect |
|-------|--------|
| `/quiet` | Toggle the quiet view |
| `/quiet on`, `/quiet off` | Set it explicitly |
| `Ctrl+O` | Show everything (thinking and full tool output), and back |
| click on a tool line | Expand that call only |

- `•` is a running call, `✓` a finished one, `✗` a failed one. Failures always
  show the last three lines of their output; edits show added and removed lines.
- The switch works immediately, also on what is already on screen and while the
  model is answering. It changes only the display, never what the model sees.
- The choice is kept in `~/.pi/agent/quiet-mode.json` (not in git) and applies
  to new sessions. Sessions already running keep their own view until `/reload`.
- `Ctrl+T` (pi's thinking toggle) has no visible effect while the view is quiet;
  its setting applies again after `/quiet off` or `Ctrl+O`.
- Images returned by tools are hidden until the call is expanded.

Pi's startup banner is separate: set `"quietStartup": true` in
`settings.json` to hide it.

The extension wraps pi's tool and assistant message components (checked with
pi 1.11.0); see the comments in `index.ts` for why the extension API is not enough.

Tests: `node --test pi/agent/extensions/quiet-mode/utils.test.ts`
