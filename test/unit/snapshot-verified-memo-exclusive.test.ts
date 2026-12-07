import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

const FIXED_UUID = "00000000-0000-0000-0000-000000000001";

vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	return {
		...actual,
		randomUUID: () => FIXED_UUID,
	};
});

import { SnapshotVerifiedMemo } from "../../packages/coding-agent/src/core/snapshot-storage/verified-memo.js";

describe("SnapshotVerifiedMemo exclusive temp file acquisition", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-verified-memo-excl-"));
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	it("does not unlink a pre-existing temporary path when exclusive open fails with EEXIST", async () => {
		const cacheDir = join(tempDir, "cache");
		const memoDir = join(cacheDir, "verified-memo");
		await mkdir(memoDir, { recursive: true, mode: 0o700 });

		const location = "location-excl";
		const key = "data/excl";
		const sha = "a".repeat(64);
		const fileName = `${createHash("sha256").update(`${location}\0${key}`).digest("hex")}.json`;
		const target = join(memoDir, fileName);
		const collidingTmp = `${target}.${process.pid}.${FIXED_UUID}.tmp`;
		await writeFile(collidingTmp, "owned-by-another-writer", { mode: 0o600 });

		const memo = new SnapshotVerifiedMemo(location, cacheDir);
		await memo.record(key, sha, 1, '"etag-1"');

		assert.equal(await readFile(collidingTmp, "utf8"), "owned-by-another-writer");
		await assert.rejects(() => readFile(target, "utf8"), { code: "ENOENT" });
	});
});
