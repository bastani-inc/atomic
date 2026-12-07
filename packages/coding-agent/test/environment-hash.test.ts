import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { computeEnvironmentHash } from "../src/core/resume/env-hash.js";
import { WorkspaceSnapshotError } from "../src/core/workspace/errors.js";

const scratch: string[] = [];

afterEach(() => {
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function checkout(files: Readonly<Record<string, string>> = {}): string {
	const root = mkdtempSync(join(tmpdir(), "atomic-env-hash-"));
	scratch.push(root);
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), content);
	}
	return root;
}

// Expected values are SHA-256 digests of the documented input text, worked out once outside this code:
// "atomic-env-v1\n", then for each present input in name order "<path>\0<sha256 of its content>\n".
const NO_INPUTS = "0539571fca375628efb05431926a69500c1afcd5804dfec57fcd6ccf2e2d0d7b";
const ONE_LOCKFILE = "67f059cccc8d040834c893477cedfb2219b69f6cc6e4d000ee82c81aca8eb642";
const NVMRC_AND_LOCKFILE = "3294b58b6d22a8657502250fd33937fc4d471f647b6294b87ee237ee7dfe75e2";

describe("a checkout's environment hash", () => {
	test("a checkout with none of the inputs hashes to the fixed empty value", async () => {
		assert.equal(await computeEnvironmentHash(checkout({ "README.md": "hello\n" })), NO_INPUTS);
	});

	test("each present input adds its path and content digest, in name order", async () => {
		assert.equal(await computeEnvironmentHash(checkout({ "package-lock.json": "{}\n" })), ONE_LOCKFILE);
		assert.equal(
			await computeEnvironmentHash(checkout({ "package-lock.json": "{}\n", ".nvmrc": "18\n" })),
			NVMRC_AND_LOCKFILE,
		);
	});

	test("an input path that runs through a file instead of a folder counts as absent", async () => {
		const root = checkout({ ".devcontainer": "not a folder\n", "package-lock.json": "{}\n" });
		assert.equal(await computeEnvironmentHash(root), ONE_LOCKFILE);
	});

	test("an input name that is a folder counts as absent", async () => {
		const root = checkout({ "package-lock.json/inside.txt": "x\n" });
		assert.equal(await computeEnvironmentHash(root), NO_INPUTS);
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"an input that exists but can't be read stops the hash with an unreadable-path error naming it",
		async () => {
			const root = checkout({ "package-lock.json": "{}\n" });
			const lockfile = join(root, "package-lock.json");
			chmodSync(lockfile, 0o000);
			try {
				await assert.rejects(computeEnvironmentHash(root), (error: unknown) => {
					assert.ok(error instanceof WorkspaceSnapshotError);
					assert.equal(error.code, "unreadable-path");
					assert.equal(error.subject, lockfile);
					return true;
				});
			} finally {
				chmodSync(lockfile, 0o644);
			}
		},
	);
});
