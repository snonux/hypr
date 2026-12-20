// Run with: node --test pi/agent/extensions/quiet-mode/utils.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { describeCall, diffStat, errorTail, oneLine, parseQuietArg, savedQuiet } from "./utils.ts";

test("bash calls show the command on one line", () => {
	assert.equal(describeCall("bash", { command: "cd /tmp &&\n\tmake  test" }), "$ cd /tmp && make test");
});

test("file calls show a capitalised verb and the path", () => {
	assert.equal(describeCall("read", { path: "/home/x/a.ts" }, "/home/x"), "Read ~/a.ts");
	assert.equal(describeCall("edit", { file_path: "b.ts" }), "Edit b.ts");
	assert.equal(describeCall("read", { path: "/home/xy/a.ts" }, "/home/x"), "Read /home/xy/a.ts");
});

test("search calls show what is searched and where", () => {
	assert.equal(describeCall("grep", { pattern: "foo", path: "src" }), "Grep foo in src");
	assert.equal(describeCall("ls", {}), "Ls");
});

test("unknown tools keep their name and show their first text argument", () => {
	assert.equal(describeCall("web_search", { count: 3, query: "pi agent" }), "web_search pi agent");
	assert.equal(describeCall("noargs", {}), "noargs");
});

test("partial or malformed arguments do not throw", () => {
	for (const args of [undefined, null, "x", { command: 3 }, { path: null }]) {
		assert.equal(describeCall("bash", args), "$");
		assert.equal(describeCall("read", args), "Read");
	}
});

test("escape sequences and control characters cannot reach the terminal", () => {
	assert.equal(oneLine("a\x1b[31mb\x07\r\nc\x9b"), "a[31mb c");
});

test("diffStat counts added and removed lines of pi's numbered diff", () => {
	assert.equal(diffStat({ diff: " 1 a\n-2 b\n+2 c\n+3 d\n   ..." }), "+2 -1");
	assert.equal(diffStat({}), "");
	assert.equal(diffStat(undefined), "");
});

test("errorTail keeps the last non-empty lines of a failure", () => {
	const content = [{ type: "text", text: "one\ntwo\n\nthree\n\nCommand exited with code 1\n" }, { type: "image" }];
	assert.deepEqual(errorTail(content, 2), ["three", "Command exited with code 1"]);
	assert.deepEqual(errorTail(undefined, 2), []);
});

test("/quiet toggles without argument and rejects unknown ones", () => {
	assert.equal(parseQuietArg("", false), true);
	assert.equal(parseQuietArg(" ", true), false);
	assert.equal(parseQuietArg("on", true), true);
	assert.equal(parseQuietArg("OFF", true), false);
	assert.equal(parseQuietArg("maybe", true), undefined);
});

test("quiet is the default; only a saved off turns it off", () => {
	assert.equal(savedQuiet(undefined), true);
	assert.equal(savedQuiet("not json"), true);
	assert.equal(savedQuiet("null"), true);
	assert.equal(savedQuiet('{"quiet":true}'), true);
	assert.equal(savedQuiet('{"quiet":false}'), false);
});
