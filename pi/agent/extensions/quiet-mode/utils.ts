// Pure text helpers of quiet mode, free of pi imports so node --test can run them.

/** Tools whose one text argument is a file or directory. */
const PATH_TOOLS = new Set(["read", "edit", "write", "ls"]);
const SEARCH_TOOLS = new Set(["grep", "find"]);

/**
 * Collapse text to one printable line. Tool arguments and output come from the
 * model or from commands, so control characters (escape sequences included)
 * are dropped instead of being passed to the terminal.
 */
export function oneLine(text: string): string {
	return text
		.replace(/\s+/g, " ")
		.replace(/[\x00-\x1f\x7f-\x9f]/g, "")
		.trim();
}

function shortenHome(path: string, home?: string): string {
	return home && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path;
}

/**
 * One line saying what a tool call does, e.g. "$ make test" or "Read ~/a.ts".
 * Arguments stream in, so any of them can still be missing or incomplete.
 */
export function describeCall(toolName: string, rawArgs: unknown, home?: string): string {
	const args = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
	const text = (value: unknown) => (typeof value === "string" ? oneLine(value) : "");
	const path = shortenHome(text(args.path) || text(args.file_path), home);
	const verb = toolName.charAt(0).toUpperCase() + toolName.slice(1);

	if (toolName === "bash" || toolName === "powershell") return `$ ${text(args.command)}`.trim();
	if (PATH_TOOLS.has(toolName)) return `${verb} ${path}`.trim();
	if (SEARCH_TOOLS.has(toolName)) return `${verb} ${text(args.pattern)}${path ? ` in ${path}` : ""}`.trim();
	// Extension and MCP tools: their own name, plus the first text argument as a hint.
	return `${oneLine(toolName)} ${Object.values(args).map(text).find(Boolean) ?? ""}`.trim();
}

/** "+2 -1" from the numbered diff that pi's edit tool puts in its result details. */
export function diffStat(details: unknown): string {
	const diff = (details as { diff?: unknown } | undefined)?.diff;
	if (typeof diff !== "string") return "";
	const lines = diff.split("\n");
	return `+${lines.filter((l) => l.startsWith("+")).length} -${lines.filter((l) => l.startsWith("-")).length}`;
}

/** The last `max` non-empty lines of a failed result: where commands report what went wrong. */
export function errorTail(content: unknown, max: number): string[] {
	if (!Array.isArray(content)) return [];
	return content
		.flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? part.text.split("\n") : []))
		.map(oneLine)
		.filter(Boolean)
		.slice(-max);
}

/** New state for `/quiet [on|off]`; undefined when the argument is not understood. */
export function parseQuietArg(arg: string, current: boolean): boolean | undefined {
	switch (arg.trim().toLowerCase()) {
		case "":
			return !current;
		case "on":
			return true;
		case "off":
			return false;
		default:
			return undefined;
	}
}

/**
 * Whether to start quiet, given the text of the state file. Quiet is the
 * default, so a missing or unreadable file means on; only a saved "off" wins.
 */
export function savedQuiet(stateText: string | undefined): boolean {
	try {
		return JSON.parse(stateText ?? "")?.quiet !== false;
	} catch {
		return true;
	}
}
