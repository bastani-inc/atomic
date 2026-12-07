import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

const FIXED_UUID = "00000000-0000-0000-0000-000000000001";
let afterStatHook: { readonly path: string; readonly run: () => Promise<void> } | undefined;

vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	return {
		...actual,
		randomUUID: () => FIXED_UUID,
	};
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		open: async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			const filePath = String(args[0]);
			if (afterStatHook === undefined || filePath !== afterStatHook.path) return handle;
			const originalStat = handle.stat.bind(handle);
			return new Proxy(handle, {
				get(target, prop, receiver) {
					if (prop === "stat") {
						return async (...statArgs: Parameters<typeof originalStat>) => {
							const info = await originalStat(...statArgs);
							if (afterStatHook !== undefined && filePath === afterStatHook.path) {
								const hook = afterStatHook;
								afterStatHook = undefined;
								await hook.run();
							}
							return info;
						};
					}
					const value = Reflect.get(target, prop, receiver);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		},
	};
});

import { SnapshotVerifiedMemo } from "../../packages/coding-agent/src/core/snapshot-storage/verified-memo.js";

describe("SnapshotVerifiedMemo exclusive temp file acquisition and bounded reads", () => {
	let tempDir: string;

	beforeEach(async () => {
		// boundCacheRoot resolves cacheDir via realpath (on macOS tmpdir() goes through /var -> /private/var).
		tempDir = await realpath(await mkdtemp(join(tmpdir(), "atomic-verified-memo-excl-")));
		afterStatHook = undefined;
	});

	afterEach(async () => {
		afterStatHook = undefined;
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

	it("enforces the 64 KiB read bound during the read itself, including when the file grows after handle.stat", async () => {
		const cacheDir = join(tempDir, "cache-bound");
		const memoDir = join(cacheDir, "verified-memo");
		await mkdir(memoDir, { recursive: true, mode: 0o700 });

		const location = "location-bound";
		const key = "data/bound";
		const sha = "b".repeat(64);
		const fileName = `${createHash("sha256").update(`${location}\0${key}`).digest("hex")}.json`;
		const target = join(memoDir, fileName);

		const baseJson = JSON.stringify({
			version: 2,
			location,
			key,
			sha256: sha,
			size: 1,
			token: "etag-bound",
			verifiedAt: "2026-12-07T00:00:00.000Z",
		});

		// Exactly 64 KiB is accepted.
		const exactLimit = `${baseJson}${" ".repeat(64 * 1024 - Buffer.byteLength(baseJson))}`;
		assert.equal(Buffer.byteLength(exactLimit), 64 * 1024);
		await writeFile(target, exactLimit, { mode: 0o600 });
		assert.equal(await new SnapshotVerifiedMemo(location, cacheDir).has(key, sha, 1, '"etag-bound"'), true);

		// 64 KiB + 1 byte is rejected as a cache miss.
		await writeFile(target, `${exactLimit} `, { mode: 0o600 });
		assert.equal(await new SnapshotVerifiedMemo(location, cacheDir).has(key, sha, 1, '"etag-bound"'), false);

		// Small file at handle.stat that grows past 64 KiB before handle.read is rejected as a cache miss.
		await writeFile(target, baseJson, { mode: 0o600 });
		let grewAfterStat = false;
		afterStatHook = {
			path: target,
			run: async () => {
				grewAfterStat = true;
				await appendFile(target, " ".repeat(70 * 1024));
			},
		};
		assert.equal(await new SnapshotVerifiedMemo(location, cacheDir).has(key, sha, 1, '"etag-bound"'), false);
		assert.equal(grewAfterStat, true);
	});
});
