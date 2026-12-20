import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	AssistantMessageComponent,
	type ExtensionAPI,
	type ExtensionUIContext,
	getAgentDir,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { describeCall, diffStat, errorTail, parseQuietArg, savedQuiet } from "./utils.ts";

// Quiet mode: an Amp-like transcript, on by default and optional (/quiet off).
// Thinking disappears and every tool call is one line; Ctrl+O (expand tools)
// brings all of it back.
//
// pi's own extension points do not reach this far: registerToolRenderer()
// fixes a row's frame when the row is created, so it cannot be toggled live,
// always leaves a blank line above the row, and extensions cannot hide
// thinking. So this wraps the two transcript components, like context-tokens
// wraps the footer. The classes are pi's own because extensions import
// @earendil-works/pi-coding-agent as pi's loaded module. The wrappers read
// private fields; if a pi update renames them, the worst case is a row with
// less detail, and /quiet off always returns to pi's original rendering.

const STATE_FILE = join(getAgentDir(), "quiet-mode.json");
const ERROR_LINES = 3;

let quiet = false; // Until session_start loads the saved choice.
let ui: ExtensionUIContext | undefined;

/** Quiet applies until the user expands tool output with Ctrl+O. */
const active = () => quiet && ui !== undefined && !ui.getToolsExpanded();

// The private fields the wrappers read. Plain shapes, because TypeScript reduces
// an intersection with a class that declares the same names private to never.
type ToolRow = {
	toolName: string;
	args: unknown;
	expanded: boolean;
	isPartial: boolean;
	outputPad?: number;
	result?: { content?: unknown; details?: unknown; isError?: boolean };
	setExpanded(expanded: boolean): void;
};

type AssistantRow = {
	hideThinkingBlock: boolean;
	hiddenThinkingLabel: string;
	hasToolCalls: boolean;
	lastMessage?: unknown;
	updateContent(message: unknown): void;
};

// One wrapper per process: /reload re-runs this module, so the original method
// is kept on the prototype under a global symbol and wrapped afresh each time.
function wrap(proto: object, name: string, make: (original: any) => (...args: any[]) => unknown): void {
	const target = proto as Record<string | symbol, unknown>;
	const key = Symbol.for(`hypr.quiet-mode.${name}`);
	if (!Object.hasOwn(target, key)) target[key] = target[name];
	target[name] = make(target[key]);
}

/** "✓ Edit a.ts +2 -1", plus the end of the output when the call failed. */
function toolLines(row: ToolRow, width: number): string[] {
	const theme = ui!.theme;
	const failed = !row.isPartial && row.result?.isError === true;
	const icon = row.isPartial ? theme.fg("muted", "•") : failed ? theme.fg("error", "✗") : theme.fg("success", "✓");
	const stat = row.isPartial || failed ? "" : diffStat(row.result?.details);
	const pad = " ".repeat(row.outputPad ?? 1);
	const suffix = stat ? ` ${theme.fg("dim", stat)}` : "";
	// Cut the description, not the diff stat, when the line is too long.
	const room = Math.max(1, width - pad.length - 2 - (stat ? stat.length + 1 : 0));
	const call = truncateToWidth(describeCall(row.toolName, row.args, homedir()), room, "…");
	const lines = [`${pad}${icon} ${theme.fg("muted", call)}${suffix}`];
	if (failed) {
		for (const line of errorTail(row.result?.content, ERROR_LINES)) lines.push(`${pad}  ${theme.fg("error", line)}`);
	}
	return lines.map((line) => truncateToWidth(line, width, "…"));
}

function wrapToolRows(): void {
	const proto = ToolExecutionComponent.prototype;
	// pi keeps joined output while a child returns the same array, so an unchanged row returns its last one.
	const shown = new WeakMap<ToolRow, string[]>();
	wrap(proto, "render", (original) => function (this: ToolRow, width: number) {
		if (!active() || this.expanded) return original.call(this, width);
		const lines = toolLines(this, width);
		const last = shown.get(this);
		if (last && last.length === lines.length && last.every((line, i) => line === lines[i])) return last;
		shown.set(this, lines);
		return lines;
	});
	// The original looks up clicks in its own layout, which a quiet row never drew.
	wrap(proto, "handleMouse", (original) => function (this: ToolRow, event: { type: string; button?: string }) {
		if (!active() || this.expanded) return original.call(this, event);
		if (event.type !== "click" || event.button !== "left") return undefined;
		this.setExpanded(true);
		return { handled: true };
	});
}

function wrapAssistantRows(): void {
	const proto = AssistantMessageComponent.prototype;
	// Hidden thinking with an empty label draws nothing. Set both only for this call, so
	// Ctrl+T and the hideThinkingBlock setting keep their own value for when quiet is off.
	wrap(proto, "updateContent", (original) => function (this: AssistantRow, ...args: unknown[]) {
		if (!active()) return original.apply(this, args);
		const { hideThinkingBlock, hiddenThinkingLabel } = this;
		this.hideThinkingBlock = true;
		this.hiddenThinkingLabel = "";
		try {
			return original.apply(this, args);
		} finally {
			this.hideThinkingBlock = hideThinkingBlock;
			this.hiddenThinkingLabel = hiddenThinkingLabel;
		}
	});
	// Quiet tool rows have no blank line above them, so consecutive calls form one list;
	// text that introduces calls adds the separating line itself.
	wrap(proto, "render", (original) => function (this: AssistantRow, width: number) {
		const lines: string[] = original.call(this, width);
		return active() && this.hasToolCalls && lines.length > 0 ? [...lines, ""] : lines;
	});
	// pi calls setExpanded() on every transcript row that has it when Ctrl+O is pressed.
	// Assistant messages have none; adding it lets Ctrl+O reveal thinking in quiet mode.
	(proto as unknown as Record<string, unknown>).setExpanded = function (this: AssistantRow) {
		if (quiet && this.lastMessage) this.updateContent(this.lastMessage);
	};
}

function loadState(): boolean {
	try {
		return savedQuiet(readFileSync(STATE_FILE, "utf8"));
	} catch {
		return savedQuiet(undefined); // No file until /quiet is first used.
	}
}

export default function quietModeExtension(pi: ExtensionAPI): void {
	wrapToolRows();
	wrapAssistantRows();

	// Setting the label is the public call that makes pi rebuild every assistant message.
	const refresh = () => ui?.setHiddenThinkingLabel();

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		ui = ctx.ui;
		quiet = loadState();
		refresh(); // A resumed transcript may have been drawn before this event.
	});

	pi.registerCommand("quiet", {
		description: "Toggle the quiet view: no thinking, one line per tool call (/quiet [on|off])",
		handler: async (args, ctx) => {
			const next = parseQuietArg(args, quiet);
			if (next === undefined) {
				ctx.ui.notify("Usage: /quiet [on|off]", "warning");
				return;
			}
			quiet = next;
			refresh();
			try {
				writeFileSync(STATE_FILE, `${JSON.stringify({ quiet })}\n`);
			} catch (error) {
				ctx.ui.notify(`Quiet mode not saved: ${(error as Error).message}`, "warning");
			}
			ctx.ui.notify(quiet ? "Quiet view on (Ctrl+O shows everything)" : "Quiet view off", "info");
		},
	});
}
