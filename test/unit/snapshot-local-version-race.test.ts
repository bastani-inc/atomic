import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

interface PathHook {
	readonly path: string;
	readonly run: () => Promise<void>;
}

let onOpenHook: PathHook | undefined;
let onOpenThrowHook: { readonly path: string; readonly error: () => Error } | undefined;
let onFirstReadHook: PathHook | undefined;
let onPostOpenLstatHook: PathHook | undefined;
let openCount = 0;
let sawOpenForPath: string | undefined;

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			const filePath = String(args[0]);
			if (
				sawOpenForPath === filePath &&
				onPostOpenLstatHook !== undefined &&
				filePath === onPostOpenLstatHook.path
			) {
				const hook = onPostOpenLstatHook;
				onPostOpenLstatHook = undefined;
				await hook.run();
			}
			return actual.lstat(...args);
		},
		open: async (...args: Parameters<typeof actual.open>) => {
			openCount += 1;
			const filePath = String(args[0]);
			if (onOpenThrowHook !== undefined && filePath === onOpenThrowHook.path) {
				const hook = onOpenThrowHook;
				onOpenThrowHook = undefined;
				throw hook.error();
			}
			if (onOpenHook !== undefined && filePath === onOpenHook.path) {
				const hook = onOpenHook;
				onOpenHook = undefined;
				await hook.run();
			}
			const handle = await actual.open(...args);
			sawOpenForPath = filePath;
			if (onFirstReadHook === undefined || filePath !== onFirstReadHook.path) return handle;
			const originalRead = handle.read.bind(handle);
			return new Proxy(handle, {
				get(target, prop, receiver) {
					if (prop === "read") {
						return async (...readArgs: Parameters<typeof originalRead>) => {
							const result = await originalRead(...readArgs);
							if (onFirstReadHook !== undefined && filePath === onFirstReadHook.path) {
								const hook = onFirstReadHook;
								onFirstReadHook = undefined;
								await hook.run();
							}
							return result;
						};
					}
					const value = Reflect.get(target, prop, receiver);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		},
	};
});

import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { chainHeadObjectKey, dataObjectKey } from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

function sha256Hex(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

describe("LocalSnapshotObjectStore readLocalVersion single-open and consistency", () => {
	let tempDir: string;
	let store: LocalSnapshotObjectStore;

	beforeEach(async () => {
		const realTmp = await realpath(tmpdir());
		const baseTmp =
			process.platform !== "win32" && Buffer.byteLength(join(realTmp, "al-XXXXXX", "s", "heads", "c.json")) > 95
				? await realpath("/tmp")
				: realTmp;
		// LocalSnapshotObjectStore binds its root via realpath (on macOS tmpdir() and /tmp go through /private).
		tempDir = await realpath(await mkdtemp(join(baseTmp, "al-")));
		onOpenHook = undefined;
		onOpenThrowHook = undefined;
		onFirstReadHook = undefined;
		onPostOpenLstatHook = undefined;
		openCount = 0;
		sawOpenForPath = undefined;
		store = new LocalSnapshotObjectStore(join(tempDir, "s"));
		await store.open();
	});

	afterEach(async () => {
		onOpenHook = undefined;
		onOpenThrowHook = undefined;
		onFirstReadHook = undefined;
		onPostOpenLstatHook = undefined;
		sawOpenForPath = undefined;
		await store.close();
		await rm(tempDir, { recursive: true, force: true });
	});

	it("retries when a non-data object is modified in place during hashing so stamp and digest match one version", async () => {
		const key = chainHeadObjectKey("chain-1");
		const targetPath = join(tempDir, "s", ...key.split("/"));
		const v1 = '{"generation":1}';
		const v2 = '{"generation":1,"extra":"updated-in-place-with-longer-body"}';
		await store.putIfAbsent(key, new TextEncoder().encode(v1), {
			sha256: sha256Hex(v1),
			size: Buffer.byteLength(v1),
		});

		let mutatedDuringRead = false;
		onFirstReadHook = {
			path: targetPath,
			run: async () => {
				await writeFile(targetPath, v2);
				mutatedDuringRead = true;
			},
		};
		const meta = await store.head(key);
		assert.equal(mutatedDuringRead, true);
		assert.ok(meta !== undefined);
		assert.equal(meta.size, Buffer.byteLength(v2));
		assert.ok(meta.etag?.includes(sha256Hex(v2)), `expected etag for v2 (${sha256Hex(v2)}), got ${meta.etag}`);
	});

	it.skipIf(process.platform === "win32")(
		"refuses a symlink, FIFO, or Unix socket without following links, blocking, or misreporting unmapped EOPNOTSUPP",
		async () => {
			const key = chainHeadObjectKey("c");
			const targetPath = join(tempDir, "s", ...key.split("/"));
			const body = '{"generation":1}';
			await store.putIfAbsent(key, new TextEncoder().encode(body), {
				sha256: sha256Hex(body),
				size: Buffer.byteLength(body),
			});
			const secret = join(tempDir, "secret.json");
			await writeFile(secret, '{"secret":true}');

			// Swap regular file to symlink right before open.
			let swappedToSymlink = false;
			onOpenHook = {
				path: targetPath,
				run: async () => {
					const linkStage = `${targetPath}.link`;
					await symlink(secret, linkStage, "file");
					await rename(linkStage, targetPath);
					swappedToSymlink = true;
				},
			};
			assert.equal(await store.head(key), undefined);
			assert.equal(swappedToSymlink, true);

			// Replace symlink with a FIFO and verify head() does not block.
			await rm(targetPath, { force: true });
			execFileSync("mkfifo", [targetPath]);
			assert.equal(await store.head(key), undefined);

			// Replace FIFO with a Unix domain socket and verify head() returns undefined (Linux ENXIO and macOS -102 EOPNOTSUPP).
			await rm(targetPath, { force: true });
			assert.ok(Buffer.byteLength(targetPath) <= 95, `socket path too long for macOS: ${targetPath}`);
			const sockServer = createServer();
			await new Promise<void>((resolve, reject) => {
				sockServer.once("error", reject);
				sockServer.listen(targetPath, () => resolve());
			});
			try {
				assert.equal(await store.head(key), undefined);

				// Simulate macOS libuv's unmapped Darwin EOPNOTSUPP (`code: "Unknown system error -102"`, `errno: -EOPNOTSUPP`) on a socket.
				let simulatedSocketErr = false;
				onOpenThrowHook = {
					path: targetPath,
					error: () => {
						simulatedSocketErr = true;
						return Object.assign(new Error("Unknown system error -102"), {
							errno: -osConstants.errno.EOPNOTSUPP,
							code: "Unknown system error -102",
							syscall: "open",
							path: targetPath,
						});
					},
				};
				assert.equal(await store.head(key), undefined);
				assert.equal(simulatedSocketErr, true);
			} finally {
				await new Promise<void>((resolve) => sockServer.close(() => resolve()));
			}

			// The same EOPNOTSUPP error on a regular file must still surface as unreachable, not missing.
			await rm(targetPath, { force: true });
			await writeFile(targetPath, body);
			let simulatedRegularErr = false;
			onOpenThrowHook = {
				path: targetPath,
				error: () => {
					simulatedRegularErr = true;
					return Object.assign(new Error("Unknown system error -102"), {
						errno: -osConstants.errno.EOPNOTSUPP,
						code: "Unknown system error -102",
						syscall: "open",
						path: targetPath,
					});
				},
			};
			await assert.rejects(
				() => store.head(key),
				(err: unknown) => err instanceof SnapshotStoreError && err.code === "unreachable",
			);
			assert.equal(simulatedRegularErr, true);
		},
	);

	it.skipIf(process.platform === "win32")(
		"binds Windows post-open head reads to the opened file identity when a symlink is swapped or unlinked",
		async () => {
			const key = chainHeadObjectKey("chain-3");
			const targetPath = join(tempDir, "s", ...key.split("/"));
			const benign = '{"generation":1}';
			const secret = '{"secret":"do-not-leak-this-hash"}';
			const secretPath = join(tempDir, "win-secret.json");
			const benignStage = join(tempDir, "win-benign-stage.json");
			await writeFile(secretPath, secret);
			await writeFile(benignStage, benign);
			await store.putIfAbsent(key, new TextEncoder().encode(benign), {
				sha256: sha256Hex(benign),
				size: Buffer.byteLength(benign),
			});

			const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			try {
				// Case 1: regular file replaced with symlink right before open, then swapped back to regular before post-open lstat.
				sawOpenForPath = undefined;
				let case1SwappedToLink = false;
				let case1RestoredBenign = false;
				onOpenHook = {
					path: targetPath,
					run: async () => {
						const linkStage = `${targetPath}.link`;
						await symlink(secretPath, linkStage, "file");
						await rename(linkStage, targetPath);
						case1SwappedToLink = true;
					},
				};
				onPostOpenLstatHook = {
					path: targetPath,
					run: async () => {
						await rename(benignStage, targetPath);
						case1RestoredBenign = true;
					},
				};
				const meta = await store.head(key);
				assert.equal(case1SwappedToLink, true);
				assert.equal(case1RestoredBenign, true);
				assert.ok(meta !== undefined);
				assert.ok(meta.etag?.includes(sha256Hex(benign)), `leaked secret hash: ${meta.etag}`);
				assert.equal(meta.etag?.includes(sha256Hex(secret)), false);

				// Case 2: symlink opened, then unlinked before post-open lstat -> returns undefined.
				sawOpenForPath = undefined;
				let case2SwappedToLink = false;
				let case2Unlinked = false;
				onOpenHook = {
					path: targetPath,
					run: async () => {
						const linkStage = `${targetPath}.link`;
						await symlink(secretPath, linkStage, "file");
						await rename(linkStage, targetPath);
						case2SwappedToLink = true;
					},
				};
				onPostOpenLstatHook = {
					path: targetPath,
					run: async () => {
						await rm(targetPath, { force: true });
						case2Unlinked = true;
					},
				};
				assert.equal(await store.head(key), undefined);
				assert.equal(case2SwappedToLink, true);
				assert.equal(case2Unlinked, true);
			} finally {
				if (originalPlatform !== undefined) Object.defineProperty(process, "platform", originalPlatform);
			}
		},
	);

	it("stats data objects without opening them and refuses missing data objects", async () => {
		const payload = new TextEncoder().encode("immutable-chunk-data");
		const digest = sha256Hex("immutable-chunk-data");
		const key = dataObjectKey(digest);
		await store.putIfAbsent(key, payload, { sha256: digest, size: payload.byteLength });

		openCount = 0;
		const meta = await store.head(key);
		assert.ok(meta !== undefined);
		assert.equal(meta.size, payload.byteLength);
		assert.equal(openCount, 0);
		assert.equal(await store.head(dataObjectKey("0".repeat(64))), undefined);
		assert.equal(openCount, 0);
	});
});
