// Pure helpers for the context-tokens extension, kept free of pi imports so
// `node --test` can run them without pi's module loader.

/** What pi's FooterComponent caches as contextUsage (only the fields used here). */
export interface ContextUsage {
	tokens: number | null;
	percent: number | null;
	contextWindow: number;
}

/** Same compact format as pi's footer: 950, 9.2k, 120k, 1.0M, 12M. */
export function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	return `${Math.round(count / 1_000_000)}M`;
}

/** The context segment exactly as pi 1.10's footer renders it: "0.9%/1.0M". */
export function builtinSegment(usage: ContextUsage): string | undefined {
	if (usage.percent === null || usage.percent === undefined) return undefined;
	return `${usage.percent.toFixed(1)}%/${formatTokens(usage.contextWindow)}`;
}

/** The replacement: tokens in the window first, then the percentage. "9.2k/1.0M 0.9%". */
export function tokenSegment(usage: ContextUsage): string | undefined {
	if (usage.tokens === null || usage.tokens === undefined || usage.percent === null || usage.percent === undefined) {
		return undefined;
	}
	return `${formatTokens(usage.tokens)}/${formatTokens(usage.contextWindow)} ${usage.percent.toFixed(1)}%`;
}

/**
 * Rewrites the footer lines in place of a copy. Returns undefined (keep pi's
 * lines) when the usage is unknown, e.g. right after a compaction, or when the
 * built-in segment is not found, so a future footer layout degrades to pi's
 * own output instead of a garbled one.
 *
 * The new segment is longer, so the same number of spaces is taken out of the
 * padding run that right-aligns the model name. Without enough padding the
 * caller truncates the line (needsTruncate).
 */
export function rewriteFooterLines(
	lines: readonly string[],
	usage: ContextUsage,
): { lines: string[]; needsTruncate: number[] } | undefined {
	const from = builtinSegment(usage);
	const to = tokenSegment(usage);
	if (!from || !to) return undefined;

	// "%/" pins the match to the context segment; "CH96.6%" is followed by a space.
	const row = lines.findIndex((line) => line.includes(from));
	if (row < 0) return undefined;

	const line = lines[row]!;
	const at = line.indexOf(from);
	let rewritten = line.slice(0, at) + to + line.slice(at + from.length);
	const grow = to.length - from.length;
	const needsTruncate: number[] = [];

	// pi keeps at least two spaces before the model name; keep that minimum.
	const afterSegment = at + to.length;
	const padding = / {2,}/g;
	padding.lastIndex = afterSegment;
	const run = padding.exec(rewritten);
	if (run && run[0].length - grow >= 2) {
		rewritten = rewritten.slice(0, run.index) + rewritten.slice(run.index + grow);
	} else {
		needsTruncate.push(row);
	}

	const out = [...lines];
	out[row] = rewritten;
	return { lines: out, needsTruncate };
}
