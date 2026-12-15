# Context Tokens

pi's footer shows the context fill only as a percentage: `0.9%/1.0M (auto)`.
This extension shows the tokens in the window first: `9.0k/1.0M 0.9% (auto)`.
It uses the footer's own formatting (`950`, `9.0k`, `120k`, `1.0M`) and colours.

pi has no setting for this, and replacing the footer with `ctx.ui.setFooter()`
would mean re-implementing cost, cache, model and routing display. So the
extension wraps the built-in `FooterComponent.render` and rewrites only the
context segment, taking the extra characters out of the padding before the
model name. If a pi update changes the footer so the segment is not found, pi's
own footer is shown unchanged.

## Test

```bash
node --test pi/agent/extensions/context-tokens/utils.test.ts
```
