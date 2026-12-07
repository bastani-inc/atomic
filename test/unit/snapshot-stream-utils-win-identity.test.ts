import assert from "node:assert/strict";
import { mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

let beforeLstatHook: ((path: string) => Promise<void>) | undefined;

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			if (beforeLstatHook !== undefined) {
				const hook = beforeLstatHook;
				beforeLstatHook = undefined;
				await hook(String(args[0]));
			}
			return actual.lstat(...args);
		},
	};
});

import { readFileByteRange } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";

describe("readFileByteRange Windows post-open path identity binding", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-stream-win-id-"));
		beforeLstatHook = undefined;
	});

	afterEach(async () => {
		beforeLstatHook = undefined;
		await rm(tempDir, { recursive: true, force: true });
	});

	it.skipIf(process.platform === "win32")(
		"refuses a symlink target when the symlink is replaced with a regular file or unlinked before post-open lstat",
		async () => {
			const secretPath = join(tempDir, "secret.bin");
			const benignStage = join(tempDir, "benign-stage.bin");
			const targetA = join(tempDir, "target-swap.bin");
			const targetB = join(tempDir, "target-unlink.bin");
			await writeFile(secretPath, Buffer.from("SECRET-BYTES"));
			await writeFile(benignStage, Buffer.from("BENIGN-BYTES"));
			await symlink(secretPath, targetA, "file");
			await symlink(secretPath, targetB, "file");

			const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			try {
				// Case 1: symlink opened, then replaced with a regular file before lstat.
				// Must never return SECRET-BYTES; retrying binds to the regular file BENIGN-BYTES.
				beforeLstatHook = async (p) => {
					if (p === targetA) await rename(benignStage, targetA);
				};
				const slice = await readFileByteRange(targetA, { start: 0, endInclusive: 11 }, "file://test", "k-swap");
				assert.equal(Buffer.from(slice).toString("utf8"), "BENIGN-BYTES");

				// Case 2: symlink opened, then unlinked before lstat (ENOENT).
				// Must reject instead of returning SECRET-BYTES.
				beforeLstatHook = async (p) => {
					if (p === targetB) await rm(targetB, { force: true });
				};
				await assert.rejects(
					() => readFileByteRange(targetB, { start: 0, endInclusive: 11 }, "file://test", "k-unlink"),
					{
						code: "ENOENT",
					},
				);
			} finally {
				if (originalPlatform !== undefined) Object.defineProperty(process, "platform", originalPlatform);
			}
		},
	);
});
