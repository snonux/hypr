import { type ExtensionAPI, FooterComponent } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { rewriteFooterLines, type ContextUsage } from "./utils.ts";

// The footer shows the context fill as tokens, not only as a percentage:
// "9.2k/1.0M 0.9% (auto)" instead of "0.9%/1.0M (auto)".
//
// pi has no setting for this, and ctx.ui.setFooter() would replace the whole
// footer (cost, cache, model, routing, extension statuses), so this wraps the
// built-in FooterComponent.render and edits only the context segment. The
// class is pi's own: extensions import @earendil-works/pi-coding-agent as a
// virtual module that is pi's loaded index, so patching its prototype changes
// the footer pi draws. If a pi update changes the footer, rewriteFooterLines
// finds no segment and pi's original lines are shown unchanged.

// One wrapper per process: /reload re-runs this module, so the original render
// is kept under a global symbol instead of wrapping the wrapper again.
const ORIGINAL = Symbol.for("hypr.context-tokens.originalRender");

type FooterInternals = { sessionStats?: { contextUsage?: ContextUsage } };

export default function contextTokensExtension(_pi: ExtensionAPI): void {
	const proto = FooterComponent.prototype as FooterComponent & Record<symbol, unknown>;
	const original = (proto[ORIGINAL] as FooterComponent["render"] | undefined) ?? proto.render;
	proto[ORIGINAL] = original;

	proto.render = function (this: FooterComponent, width: number): string[] {
		const lines = original.call(this, width);
		// render() just filled the private stats cache; read the same usage it showed.
		const usage = (this as unknown as FooterInternals).sessionStats?.contextUsage;
		if (!usage) return lines;
		const result = rewriteFooterLines(lines, usage);
		if (!result) return lines;
		for (const row of result.needsTruncate) result.lines[row] = truncateToWidth(result.lines[row]!, width, "");
		return result.lines;
	};
}
