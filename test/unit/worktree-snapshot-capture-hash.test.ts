import assert from "node:assert/strict";
import type { Hash } from "node:crypto";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { captureWorktreeSnapshot } from "../../packages/coding-agent/src/core/worktree-snapshot/capture.ts";
import {
	captureIndexPath,
	defaultWorktreeSnapshotStoreDir,
} from "../../packages/coding-agent/src/core/worktree-snapshot/paths.ts";
import { GitSandbox } from "../helpers/worktree-snapshot.js";

/** The size of every chunk this process hands to a SHA-256 or other `node:crypto` hash, in bytes. */
const { hashed } = vi.hoisted(() => ({ hashed: [] as number[] }));
vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	const counting = ((...args: Parameters<typeof actual.createHash>) => {
		const hash = actual.createHash(...args);
		const update = hash.update.bind(hash) as (
			data: string | NodeJS.ArrayBufferView,
			encoding?: BufferEncoding,
		) => Hash;
		hash.update = ((data: string | NodeJS.ArrayBufferView, encoding?: BufferEncoding) => {
			hashed.push(typeof data === "string" ? Buffer.byteLength(data, encoding) : data.byteLength);
			return update(data, encoding);
		}) as Hash["update"];
		return hash;
	}) as typeof actual.createHash;
	return { ...actual, default: { ...actual, createHash: counting }, createHash: counting };
});

let sandbox: GitSandbox;
beforeEach(() => {
	sandbox = new GitSandbox();
});
afterEach(() => {
	vi.unstubAllEnvs();
	sandbox.dispose();
});

async function capture(clone: string): Promise<void> {
	const result = await captureWorktreeSnapshot(clone);
	assert.equal(result.status, "captured");
}

test("a capture hashes its private index off the main thread, and records the index's SHA-256 (#7133)", async () => {
	const files: Record<string, string> = {};
	for (let index = 0; index < 3_000; index++) files[`d${index % 30}/f${index}.txt`] = `${index}\n`;
	const { clone } = await sandbox.remoteWithClone("repo", files);
	await capture(clone);
	sandbox.write(join(clone, "d0/f0.txt"), "changed\n");
	hashed.length = 0;

	// Checks the recorded private index, updates it and records its new hash.
	await capture(clone);

	const gitDir = await sandbox.git(clone, "rev-parse", "--absolute-git-dir");
	const index = captureIndexPath(defaultWorktreeSnapshotStoreDir(), gitDir, clone);
	const indexBytes = statSync(index).size;
	assert.ok(indexBytes > 100_000, `a private index of ${indexBytes} bytes`);
	const largest = Math.max(0, ...hashed);
	assert.ok(
		largest < indexBytes / 2,
		`the main thread hashed ${largest} bytes at once; the private index has ${indexBytes}`,
	);
	const record = JSON.parse(readFileSync(`${index}.json`, "utf8")) as { index: string };
	assert.equal(record.index, createHash("sha256").update(readFileSync(index)).digest("hex"));
});
