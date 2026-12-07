import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { bindDirectory } from "../../packages/coding-agent/src/core/snapshot-storage/bound-directory.js";

const roots: string[] = [];

afterEach(() => {
	while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("binding a directory", () => {
	test("release resolves on every platform, and a second release shares the first", async () => {
		const root = await realpath(mkdtempSync(join(tmpdir(), "atomic-bound-directory-")));
		roots.push(root);
		const bound = await bindDirectory(root);
		assert.ok(bound !== undefined);
		const released = bound.release();
		assert.ok(released instanceof Promise, "release returns a promise callers can chain on");
		assert.equal(await released, undefined);
		assert.equal(await bound.release(), undefined);
	});
});
