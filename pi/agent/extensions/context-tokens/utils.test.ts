// Run with: node --test pi/agent/extensions/context-tokens/utils.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatTokens, rewriteFooterLines } from "./utils.ts";

const DIM = "\x1b[2m";
const RESET = "\x1b[22m";

// The stats line as pi 1.10 renders it: dim stats, padding, dim model.
function statsLine(segment: string, pad: number): string {
	return `${DIM}↑310 ↓19 R8.7k CH96.6% $0.000 ${segment} (auto)${RESET}${DIM}${" ".repeat(pad)}(mac-studio-sim) qwen4-35b-a3b • high${RESET}`;
}

test("formatTokens matches pi's footer format", () => {
	assert.deepEqual([950, 1000, 9200, 99_400, 120_000, 1_000_000, 12_000_000].map(formatTokens), [
		"950", "1.0k", "9.2k", "99k", "120k", "1.0M", "12M",
	]);
});

test("shows tokens before the percentage and keeps the line width", () => {
	const lines = ["~/git/hypr (main)", statsLine("0.9%/1.0M", 40)];
	const out = rewriteFooterLines(lines, { tokens: 9200, percent: 0.92, contextWindow: 1_000_000 });
	assert.ok(out);
	assert.equal(out.lines[1], statsLine("9.2k/1.0M 0.9%", 35));
	assert.equal(out.lines[1]!.length, lines[1]!.length);
	assert.deepEqual(out.needsTruncate, []);
	assert.equal(out.lines[0], lines[0]);
});

test("asks for truncation when the padding is too short", () => {
	const out = rewriteFooterLines([statsLine("45.0%/262k", 3)], { tokens: 118_000, percent: 45, contextWindow: 262_144 });
	assert.ok(out);
	assert.match(out.lines[0]!, /118k\/262k 45\.0%/);
	assert.deepEqual(out.needsTruncate, [0]);
});

test("keeps pi's lines when usage is unknown or the segment is missing", () => {
	const lines = [statsLine("?/1.0M", 40)];
	assert.equal(rewriteFooterLines(lines, { tokens: null, percent: null, contextWindow: 1_000_000 }), undefined);
	assert.equal(rewriteFooterLines(["something else"], { tokens: 10, percent: 1, contextWindow: 1000 }), undefined);
});
