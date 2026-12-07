import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { sweepStaleImageTempFiles, tempOwnerTag } from "../../packages/coding-agent/src/core/snapshots/markers.js";

const mounts = vi.hoisted(() => ({ unreadable: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		readFile: (async (path: unknown, ...rest: unknown[]) => {
			if (mounts.unreadable && path === "/proc/self/mountinfo") throw new Error("EACCES: mountinfo");
			return (actual.readFile as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
		}) as typeof actual.readFile,
	};
});

const roots: string[] = [];

afterEach(() => {
	mounts.unreadable = false;
	while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function staleLeftover(): Promise<string> {
	const root = mkdtempSync(join(tmpdir(), "atomic-sweep-mount-list-"));
	roots.push(root);
	const leftover = join(root, `.atomic-fscheck-4194399-${await tempOwnerTag()}-x`);
	mkdirSync(join(leftover, "inner"), { recursive: true });
	writeFileSync(join(leftover, "inner", "file"), "x");
	return leftover;
}

describe.runIf(process.platform === "linux")("cleaning up after a killed save on Linux", () => {
	test("removes nothing when it can't read the list of mounts", async () => {
		const leftover = await staleLeftover();
		mounts.unreadable = true;
		await sweepStaleImageTempFiles([join(leftover, "..")]);
		assert.ok(
			existsSync(join(leftover, "inner", "file")),
			"without the list of mounts, a leftover may hold a mounted copy",
		);
	});

	test("removes a leftover that holds no mount once it can read the list", async () => {
		const leftover = await staleLeftover();
		await sweepStaleImageTempFiles([join(leftover, "..")]);
		assert.equal(existsSync(leftover), false);
	});
});
