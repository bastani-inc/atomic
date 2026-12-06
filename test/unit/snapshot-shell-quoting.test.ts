import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { quoteShellWord } from "../../packages/coding-agent/src/core/snapshots/index.js";

describe("paths in the commands snapshot messages print", () => {
	test("on Windows, a path keeps its backslashes and is quoted only when it has a space", () => {
		assert.equal(quoteShellWord("D:\\work\\repo", "win32"), "D:\\work\\repo");
		assert.equal(quoteShellWord("D:\\work\\my repo", "win32"), '"D:\\work\\my repo"');
		assert.equal(quoteShellWord('D:\\odd"name', "win32"), '"D:\\odd""name"');
	});

	test("elsewhere, a path with a space, quote, dollar sign or backslash is quoted for a POSIX shell", () => {
		assert.equal(quoteShellWord("/home/me/repo", "linux"), "/home/me/repo");
		assert.equal(quoteShellWord("/home/me/my repo", "darwin"), '"/home/me/my repo"');
		assert.equal(quoteShellWord("/home/me/$HOME\\x", "linux"), '"/home/me/\\$HOME\\\\x"');
	});
});
