import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";

const refusals = vi.hoisted(() => ({ remaining: 0, calls: 0 }));

vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		async rename(from: string, to: string) {
			refusals.calls += 1;
			if (refusals.remaining > 0) {
				refusals.remaining -= 1;
				throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), {
					code: "EPERM",
				});
			}
			return await fs.rename(from, to);
		},
	};
});
vi.resetModules();
const { renameNewFile } = await import("../../packages/coding-agent/src/core/snapshots/image-platform.js");
const { SnapshotError } = await import("../../packages/coding-agent/src/core/snapshots/index.js");

const realPlatform = process.platform;
const roots: string[] = [];

function onPlatform(platform: NodeJS.Platform): void {
	Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

function newFile(): { readonly from: string; readonly to: string } {
	const root = mkdtempSync(join(tmpdir(), "snap-rename-"));
	roots.push(root);
	const from = join(root, ".atomic-clone-1.tmp");
	writeFileSync(from, "image bytes");
	return { from, to: join(root, "worktree.vhdx") };
}

afterEach(() => {
	onPlatform(realPlatform);
	vi.useRealTimers();
	refusals.remaining = 0;
	refusals.calls = 0;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("moving a file Atomic just wrote into place", () => {
	test("on Windows, a file another program holds for a moment is moved once it lets go", async () => {
		onPlatform("win32");
		const { from, to } = newFile();
		refusals.remaining = 2;

		await renameNewFile(from, to);

		assert.equal(readFileSync(to, "utf8"), "image bytes");
		assert.equal(existsSync(from), false);
		assert.equal(refusals.calls, 3);
	});

	test("on Windows, a file held for good stops with the file and the fix instead of the raw error", async () => {
		onPlatform("win32");
		vi.useFakeTimers();
		const { from, to } = newFile();
		refusals.remaining = Number.POSITIVE_INFINITY;

		const moved = renameNewFile(from, to).then(
			() => undefined,
			(error: unknown) => error,
		);
		await vi.runAllTimersAsync();
		const error = await moved;

		assert.ok(error instanceof SnapshotError, String(error));
		assert.equal(error.code, "io");
		assert.match(error.message, /another program, usually an antivirus scan, kept it open/u);
		assert.ok(error.message.includes(`"${to}"`), error.message);
		assert.doesNotMatch(error.message, /operation not permitted/u);
		assert.equal(readFileSync(from, "utf8"), "image bytes");
	});

	test("elsewhere, a refused rename fails at once with its own error", async () => {
		onPlatform("linux");
		const { from, to } = newFile();
		refusals.remaining = 1;

		await assert.rejects(renameNewFile(from, to), /EPERM/u);
		assert.equal(refusals.calls, 1);
	});
});
