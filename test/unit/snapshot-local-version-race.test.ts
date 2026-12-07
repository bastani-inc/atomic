import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

let onOpenHook: ((path: string) => Promise<void>) | undefined;
let onFirstReadHook: ((path: string) => Promise<void>) | undefined;
let onPostOpenLstatHook: ((path: string) => Promise<void>) | undefined;
let sawOpenForHook = false;

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			if (sawOpenForHook && onPostOpenLstatHook !== undefined) {
				const hook = onPostOpenLstatHook;
				onPostOpenLstatHook = undefined;
				await hook(String(args[0]));
			}
			return actual.lstat(...args);
		},
		open: async (...args: Parameters<typeof actual.open>) => {
			const filePath = String(args[0]);
			if (onOpenHook !== undefined) {
				const hook = onOpenHook;
				onOpenHook = undefined;
				await hook(filePath);
			}
			const handle = await actual.open(...args);
			sawOpenForHook = true;
			if (onFirstReadHook === undefined) return handle;
			const originalRead = handle.read.bind(handle);
			return new Proxy(handle, {
				get(target, prop, receiver) {
					if (prop === "read") {
						return async (...readArgs: Parameters<typeof originalRead>) => {
							const result = await originalRead(...readArgs);
							if (onFirstReadHook !== undefined) {
								const hook = onFirstReadHook;
								onFirstReadHook = undefined;
								await hook(filePath);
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

import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { chainHeadObjectKey, dataObjectKey } from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

function sha256Hex(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

describe("LocalSnapshotObjectStore readLocalVersion single-open and consistency", () => {
	let tempDir: string;
	let store: LocalSnapshotObjectStore;

	beforeEach(async () => {
		const baseTmp =
			process.platform !== "win32" && Buffer.byteLength(join(tmpdir(), "al-XXXXXX", "s", "heads", "c.json")) > 95
				? "/tmp"
				: tmpdir();
		tempDir = await mkdtemp(join(baseTmp, "al-"));
		onOpenHook = undefined;
		onFirstReadHook = undefined;
		onPostOpenLstatHook = undefined;
		sawOpenForHook = false;
		store = new LocalSnapshotObjectStore(join(tempDir, "s"));
		await store.open();
	});

	afterEach(async () => {
		onOpenHook = undefined;
		onFirstReadHook = undefined;
		onPostOpenLstatHook = undefined;
		sawOpenForHook = false;
		await store.close();
		await rm(tempDir, { recursive: true, force: true });
	});

	it("retries when a non-data object is modified in place during hashing so stamp and digest match one version", async () => {
		const key = chainHeadObjectKey("chain-1");
		const v1 = '{"generation":1}';
		const v2 = '{"generation":1,"extra":"updated-in-place-with-longer-body"}';
		await store.putIfAbsent(key, new TextEncoder().encode(v1), {
			sha256: sha256Hex(v1),
			size: Buffer.byteLength(v1),
		});

		onFirstReadHook = async (filePath) => {
			await writeFile(filePath, v2);
		};
		const meta = await store.head(key);
		assert.ok(meta !== undefined);
		assert.equal(meta.size, Buffer.byteLength(v2));
		assert.ok(meta.etag?.includes(sha256Hex(v2)), `expected etag for v2 (${sha256Hex(v2)}), got ${meta.etag}`);
	});

	it.skipIf(process.platform === "win32")(
		"refuses a symlink or FIFO swapped into place before open without following links or blocking",
		async () => {
			const key = chainHeadObjectKey("c");
			const body = '{"generation":1}';
			await store.putIfAbsent(key, new TextEncoder().encode(body), {
				sha256: sha256Hex(body),
				size: Buffer.byteLength(body),
			});
			const secret = join(tempDir, "secret.json");
			await writeFile(secret, '{"secret":true}');

			// Swap regular file to symlink right before open.
			onOpenHook = async (filePath) => {
				const linkStage = `${filePath}.link`;
				await symlink(secret, linkStage, "file");
				await rename(linkStage, filePath);
			};
			assert.equal(await store.head(key), undefined);

			// Replace symlink with a FIFO and verify head() does not block.
			const targetPath = join(tempDir, "s", ...key.split("/"));
			await rm(targetPath, { force: true });
			execFileSync("mkfifo", [targetPath]);
			assert.equal(await store.head(key), undefined);

			// Replace FIFO with a Unix domain socket and verify head() returns undefined (not unreachable/ENXIO).
			await rm(targetPath, { force: true });
			assert.ok(Buffer.byteLength(targetPath) <= 95, `socket path too long for macOS: ${targetPath}`);
			const sockServer = createServer();
			await new Promise<void>((resolve, reject) => {
				sockServer.once("error", reject);
				sockServer.listen(targetPath, () => resolve());
			});
			try {
				assert.equal(await store.head(key), undefined);
			} finally {
				await new Promise<void>((resolve) => sockServer.close(() => resolve()));
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"binds Windows post-open head reads to the opened file identity when a symlink is swapped or unlinked",
		async () => {
			const key = chainHeadObjectKey("chain-3");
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
			const targetPath = join(tempDir, "s", ...key.split("/"));
			try {
				// Case 1: regular file replaced with symlink right before open, then swapped back to regular before post-open lstat.
				sawOpenForHook = false;
				onOpenHook = async (filePath) => {
					if (filePath !== targetPath) return;
					const linkStage = `${filePath}.link`;
					await symlink(secretPath, linkStage, "file");
					await rename(linkStage, filePath);
				};
				onPostOpenLstatHook = async (filePath) => {
					if (filePath === targetPath) await rename(benignStage, filePath);
				};
				const meta = await store.head(key);
				assert.ok(meta !== undefined);
				assert.ok(meta.etag?.includes(sha256Hex(benign)), `leaked secret hash: ${meta.etag}`);
				assert.equal(meta.etag?.includes(sha256Hex(secret)), false);

				// Case 2: symlink opened, then unlinked before post-open lstat -> returns undefined.
				sawOpenForHook = false;
				onOpenHook = async (filePath) => {
					if (filePath !== targetPath) return;
					const linkStage = `${filePath}.link`;
					await symlink(secretPath, linkStage, "file");
					await rename(linkStage, filePath);
				};
				onPostOpenLstatHook = async (filePath) => {
					if (filePath === targetPath) await rm(filePath, { force: true });
				};
				assert.equal(await store.head(key), undefined);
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

		let opened = false;
		onOpenHook = async () => {
			opened = true;
		};
		const meta = await store.head(key);
		assert.ok(meta !== undefined);
		assert.equal(meta.size, payload.byteLength);
		assert.equal(opened, false);
		assert.equal(await store.head(dataObjectKey("0".repeat(64))), undefined);
	});
});
