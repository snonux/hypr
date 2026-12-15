// Run with: node --test pi/agent/extensions/qwen-coder-hint/index.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { QWEN_TOOL_DISCIPLINE, withQwenHint } from "./index.ts";

test("appends the hint for Qwen Coder models", () => {
	assert.equal(withQwenHint("base", "QuantTrio/Qwen3-Coder-30B-A3B-Instruct-AWQ"), `base\n\n${QWEN_TOOL_DISCIPLINE}`);
	assert.ok(withQwenHint("base", "Qwen/Qwen2.5-Coder-32B-Instruct-AWQ"));
});

test("leaves other models alone", () => {
	assert.equal(withQwenHint("base", "Qwen/Qwen3.8-27B-FP8"), undefined);
	assert.equal(withQwenHint("base", undefined), undefined);
});

test("does not append the hint twice", () => {
	assert.equal(withQwenHint(`base\n\n${QWEN_TOOL_DISCIPLINE}`, "Qwen3-Coder"), undefined);
});
