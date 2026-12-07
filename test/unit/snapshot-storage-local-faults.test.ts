import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { renameSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { renameReplacing, sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import {
	dataObjectKey,
	manifestObjectKey,
	type SnapshotChainHead,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

type Hook = ((path: string) => Promise<void> | void) | undefined;
type OpenHook =
	| ((
			path: string,
			handle: Awaited<ReturnType<typeof import("node:fs/promises").open>>,
	  ) =>
			| Promise<Awaited<ReturnType<typeof import("node:fs/promises").open>>>
			| Awaited<ReturnType<typeof import("node:fs/promises").open>>)
	| undefined;

const faults = vi.hoisted(() => ({
	/** Runs after a successful read, so a paused reader holds what it read. */
	readFile: undefined as Hook,
	lstat: undefined as Hook,
	unlink: undefined as Hook,
	/** Runs before the rename, with its source path. */
	rename: undefined as Hook,
	/** Runs after open resolves, letting a test wrap the returned FileHandle. */
	open: undefined as OpenHook,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
		const content = await actual.readFile(...args);
		await faults.readFile?.(String(args[0]));
		return content;
	}) as typeof actual.readFile;
	const lstat = (async (...args: Parameters<typeof actual.lstat>) => {
		await faults.lstat?.(String(args[0]));
		return actual.lstat(...args);
	}) as typeof actual.lstat;
	const unlink = (async (...args: Parameters<typeof actual.unlink>) => {
		await faults.unlink?.(String(args[0]));
		return actual.unlink(...args);
	}) as typeof actual.unlink;
	const rename = (async (...args: Parameters<typeof actual.rename>) => {
		await faults.rename?.(String(args[0]));
		return actual.rename(...args);
	}) as typeof actual.rename;
	const open = (async (...args: Parameters<typeof actual.open>) => {
		const handle = await actual.open(...args);
		return faults.open ? await faults.open(String(args[0]), handle) : handle;
	}) as typeof actual.open;
	const replaced = { readFile, lstat, unlink, rename, open };
	return { ...actual, ...replaced, default: { ...actual, ...replaced } };
});

function errnoError(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: injected`), { code });
}

function chainHead(generation: number, writerId: string): SnapshotChainHead {
	return {
		version: 1,
		generation,
		writerId,
		snapshotId: `snap-${writerId}-${generation}`,
		manifestKey: manifestObjectKey(`snap-${writerId}-${generation}`),
		manifestSha256: "0".repeat(64),
		baseFingerprint: "base-1",
		updatedAt: new Date(0).toISOString(),
	};
}

function gate(): { readonly reached: Promise<void>; readonly hold: () => Promise<void>; readonly release: () => void } {
	let release!: () => void;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let markReached!: () => void;
	const reached = new Promise<void>((resolve) => {
		markReached = resolve;
	});
	return {
		reached,
		hold: async () => {
			markReached();
			await released;
		},
		release,
	};
}

/** Replaces `path` with a new file holding `content`, as a program outside the store would. */
async function replaceFile(path: string, content: Uint8Array): Promise<void> {
	const staged = `${path}.outside`;
	await writeFile(staged, content);
	renameSync(staged, path);
}

const isAbort = (error: unknown): boolean =>
	error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

const chainId = "wt-0123456789abcdef01234567";
/**
 * The native module. On Windows a replacing rename goes through its POSIX-semantics rename first, so a test that
 * injects a refusal into Node's rename refuses that one too.
 */
const natives = createRequire(import.meta.url)("@bastani/atomic-natives") as {
	renameReplacingAsync?: (from: string, to: string) => Promise<boolean>;
};
const headFile = `${sep}heads${sep}${chainId}.json`;
const inTrash = `${sep}.trash${sep}`;

describe("local snapshot store under slow writers and failing file calls", () => {
	let tempDir: string;
	let rootDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-faults-"));
		rootDir = join(tempDir, "store");
	});

	afterEach(async () => {
		faults.readFile = undefined;
		faults.lstat = undefined;
		faults.unlink = undefined;
		faults.rename = undefined;
		faults.open = undefined;
		await rm(tempDir, { recursive: true, force: true });
	});

	it("keeps a slow writer's chain head lock however old it gets, so a second writer cannot publish the same generation", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		await store.compareAndSwapHead(chainId, chainHead(1, "seed"), { expectedHeadGeneration: 0 });

		const slowRead = gate();
		faults.readFile = async (path) => {
			if (!path.endsWith(headFile)) return;
			faults.readFile = undefined;
			await slowRead.hold();
		};
		const slow = store.compareAndSwapHead(chainId, chainHead(2, "slow"), { expectedHeadGeneration: 1 });
		await slowRead.reached;
		const longAgo = new Date(Date.now() - 600_000);
		await utimes(join(rootDir, ".locks", `head-${chainId}.lock`), longAgo, longAgo);

		await assert.rejects(
			() =>
				store.compareAndSwapHead(chainId, chainHead(2, "fast"), {
					expectedHeadGeneration: 1,
					signal: AbortSignal.timeout(300),
				}),
			isAbort,
		);
		slowRead.release();
		await slow;
		assert.equal((await store.getHead(chainId))?.head.writerId, "slow");
		await store.compareAndSwapHead(chainId, chainHead(3, "fast"), { expectedHeadGeneration: 2 });
		assert.equal((await store.getHead(chainId))?.head.generation, 3);
	});

	it("gives up waiting for the chain head lock after the usual time even when the wall clock steps back two hours", {
		timeout: 60_000,
	}, async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		await store.compareAndSwapHead(chainId, chainHead(1, "seed"), { expectedHeadGeneration: 0 });
		const slowRead = gate();
		faults.readFile = async (path) => {
			if (!path.endsWith(headFile)) return;
			faults.readFile = undefined;
			await slowRead.hold();
		};
		const slow = store.compareAndSwapHead(chainId, chainHead(2, "slow"), { expectedHeadGeneration: 1 });
		await slowRead.reached;
		const realNow = Date.now.bind(Date);
		let readings = 0;
		// The waiting writer's first reading of the wall clock is the real time; every later one is two hours behind it.
		const steppedBack = vi
			.spyOn(Date, "now")
			.mockImplementation(() => (readings++ === 0 ? realNow() : realNow() - 2 * 60 * 60 * 1000));
		const started = performance.now();
		try {
			await assert.rejects(
				() => store.compareAndSwapHead(chainId, chainHead(2, "fast"), { expectedHeadGeneration: 1 }),
				(error: unknown) => error instanceof SnapshotStoreError && /Timed out waiting/u.test(error.message),
			);
		} finally {
			steppedBack.mockRestore();
			slowRead.release();
			await slow;
		}
		assert.ok(performance.now() - started < 20_000, `waited ${Math.round(performance.now() - started)} ms`);
	});

	it("lets the next writer in at once when the process holding the chain head lock is killed", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		await store.compareAndSwapHead(chainId, chainHead(1, "seed"), { expectedHeadGeneration: 0 });
		const lockPath = join(rootDir, ".locks", `head-${chainId}.lock`);
		const natives = createRequire(import.meta.url).resolve("@bastani/atomic-natives");
		const holder = spawn(
			process.execPath,
			[
				"-e",
				"const lock = require(process.argv[1]).tryAdvisoryLock(process.argv[2], 0); if (!lock) process.exit(2); process.stdout.write('locked\\n'); setInterval(() => {}, 1000);",
				natives,
				lockPath,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		const exited = new Promise<void>((resolve) => holder.once("exit", () => resolve()));
		await new Promise<void>((resolve, reject) => {
			holder.stdout.on("data", (chunk: Buffer) => {
				if (chunk.toString().includes("locked")) resolve();
			});
			holder.once("exit", (code) => reject(new Error(`lock holder exited early with ${code}`)));
		});

		await assert.rejects(
			() =>
				store.compareAndSwapHead(chainId, chainHead(2, "next"), {
					expectedHeadGeneration: 1,
					signal: AbortSignal.timeout(300),
				}),
			isAbort,
		);
		holder.kill("SIGKILL");
		await exited;
		await store.compareAndSwapHead(chainId, chainHead(2, "next"), { expectedHeadGeneration: 1 });
		assert.equal((await store.getHead(chainId))?.head.writerId, "next");
	});

	it.skipIf(process.platform === "win32")(
		"checks the root again after waiting for the chain head lock, before reading or writing the head",
		async () => {
			const store = new LocalSnapshotObjectStore(rootDir);
			await store.compareAndSwapHead(chainId, chainHead(1, "seed"), { expectedHeadGeneration: 0 });
			const outside = join(tempDir, "outside");
			await mkdir(join(outside, "heads"), { recursive: true });
			const planted = `${JSON.stringify(chainHead(1, "planted"))}\n`;
			await writeFile(join(outside, "heads", `${chainId}.json`), planted);

			const firstRead = gate();
			faults.readFile = async (path) => {
				if (!path.endsWith(headFile)) return;
				faults.readFile = undefined;
				await firstRead.hold();
			};
			// Each write's outcome is recorded as it settles: the waiting one can be refused at its next lock attempt, as soon
			// as the root is replaced, before the first one is released and the test looks at either.
			const outcome = (write: Promise<unknown>) =>
				write.then(
					(value) => ({ refused: false as const, value }),
					(error: unknown) => ({ refused: true as const, error }),
				);
			const first = outcome(store.compareAndSwapHead(chainId, chainHead(2, "first"), { expectedHeadGeneration: 1 }));
			await firstRead.reached;
			const second = outcome(
				store.compareAndSwapHead(chainId, chainHead(2, "second"), { expectedHeadGeneration: 1 }),
			);
			await new Promise((resolve) => setTimeout(resolve, 100));
			await rename(rootDir, join(tempDir, "store-moved"));
			await symlink(outside, rootDir, "junction");
			firstRead.release();

			const isReplacedRoot = (error: unknown): boolean =>
				error instanceof SnapshotStoreError && error.code === "unreachable" && !error.retryable;
			for (const settled of [await first, await second]) {
				assert.equal(settled.refused, true, "a write under the replaced root is refused");
				assert.ok(settled.refused && isReplacedRoot(settled.error), String(settled.refused && settled.error));
			}
			assert.equal(await readFile(join(outside, "heads", `${chainId}.json`), "utf8"), planted);
			assert.match(await readFile(join(tempDir, "store-moved", "heads", `${chainId}.json`), "utf8"), /"seed"/u);
		},
	);

	it("keeps an object whose trashed copy cannot be checked, and reports the delete as failed", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const payload = new TextEncoder().encode("payload");
		const sha256 = sha256Bytes(payload);
		const key = dataObjectKey(sha256);
		await store.putIfAbsent(key, payload, { sha256, size: payload.byteLength });
		faults.lstat = (path) => {
			if (path.includes(inTrash)) {
				faults.lstat = undefined;
				throw errnoError("EIO");
			}
		};
		const result = await store.deleteMany([{ key, ifMatchEtag: '"stale"' }]);
		assert.deepEqual(result.deleted, []);
		assert.deepEqual(
			result.failed.map((failure) => failure.key),
			[key],
		);
		assert.deepEqual(await store.get(key, { expectedSha256: sha256 }), payload);
	});

	it("reports a delete whose final removal fails as failed and keeps the object readable", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const payload = new TextEncoder().encode("payload");
		const sha256 = sha256Bytes(payload);
		const key = dataObjectKey(sha256);
		const put = await store.putIfAbsent(key, payload, { sha256, size: payload.byteLength });
		faults.unlink = (path) => {
			if (path.includes(inTrash)) {
				faults.unlink = undefined;
				throw errnoError("EBUSY");
			}
		};
		const result = await store.deleteMany([{ key, ifMatchEtag: put.etag }]);
		assert.deepEqual(result.deleted, []);
		assert.deepEqual(
			result.failed.map((failure) => failure.key),
			[key],
		);
		assert.deepEqual(await store.get(key, { expectedSha256: sha256 }), payload);
	});

	it("puts back a folder that replaced the object while a conditional delete was moving it", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const encoder = new TextEncoder();
		const first = encoder.encode("first object");
		const firstSha256 = sha256Bytes(first);
		const put = await store.putIfAbsent("manifests/a", first, { sha256: firstSha256, size: first.byteLength });
		const child = encoder.encode("child object");
		const childSha256 = sha256Bytes(child);
		faults.rename = async (path) => {
			if (!path.endsWith(`${sep}manifests${sep}a`)) return;
			faults.rename = undefined;
			assert.deepEqual((await store.deleteMany(["manifests/a"])).deleted, ["manifests/a"]);
			await store.putIfAbsent("manifests/a/b", child, { sha256: childSha256, size: child.byteLength });
		};
		const result = await store.deleteMany([
			{ key: "manifests/a", ifUnmodifiedSince: new Date(Date.now() + 3_600_000) },
		]);
		assert.deepEqual(result.deleted, []);
		assert.deepEqual(
			result.failed.map((failure) => [failure.key, failure.code]),
			[["manifests/a", "invalid-key"]],
		);
		assert.ok(put.created);
		assert.deepEqual(await store.get("manifests/a/b", { expectedSha256: childSha256 }), child);
	});

	it("lets one of two writers replacing the same version through, and refuses the other, holding one lock from the check to the rename", async () => {
		const first = new LocalSnapshotObjectStore(rootDir);
		const second = new LocalSnapshotObjectStore(rootDir);
		const damaged = Buffer.from("damaged manifest");
		const put = await first.putIfAbsent("manifests/m", damaged, {
			sha256: sha256Bytes(damaged),
			size: damaged.byteLength,
		});
		const firstRepair = Buffer.from("first writer's repair");
		const secondRepair = Buffer.from("second writer's repair");
		// The first writer stops between its check and its rename; Node's rename is the one taken, on every OS.
		const paused = gate();
		let held = false;
		faults.rename = async (source) => {
			if (held || !source.includes(".put-")) return;
			held = true;
			await paused.hold();
		};
		const nativeRename = natives.renameReplacingAsync;
		natives.renameReplacingAsync = async () => false;
		const outcome = (write: Promise<unknown>) =>
			write.then(
				() => "replaced",
				(error: unknown) => error,
			);
		try {
			const firstWrite = outcome(
				first.putConditional("manifests/m", firstRepair, {
					sha256: sha256Bytes(firstRepair),
					size: firstRepair.byteLength,
					ifMatchEtag: put.etag,
				}),
			);
			await paused.reached;
			const secondWrite = outcome(
				second.putConditional("manifests/m", secondRepair, {
					sha256: sha256Bytes(secondRepair),
					size: secondRepair.byteLength,
					ifMatchEtag: put.etag,
				}),
			);
			// The second writer goes as far as it can while the first is stopped: without the lock it replaces the object.
			await Promise.race([secondWrite, new Promise((resolve) => setTimeout(resolve, 1000))]);
			paused.release();
			const outcomes = [await firstWrite, await secondWrite];
			assert.equal(outcomes.filter((result) => result === "replaced").length, 1, String(outcomes));
			const refused = outcomes.find((result) => result !== "replaced");
			assert.ok(
				refused instanceof SnapshotStoreError &&
					refused.code === "precondition-failed" &&
					/changed before conditional overwrite/u.test(refused.message),
				String(refused),
			);
			assert.equal(await readFile(join(rootDir, "manifests", "m"), "utf8"), "first writer's repair");
		} finally {
			natives.renameReplacingAsync = nativeRename;
			await first.close();
			await second.close();
		}
	});

	it("explains a probe write that is not allowed in plain words, without internal operation names", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		faults.rename = (path) => {
			if (path.includes(".atomic-tmp-")) throw errnoError("EACCES");
		};
		const nativeRename = natives.renameReplacingAsync;
		natives.renameReplacingAsync = async () => false;
		try {
			await assert.rejects(
				() => store.writeProbe(new TextEncoder().encode("probe")),
				(error: unknown) =>
					error instanceof SnapshotStoreError &&
					error.code === "access-denied" &&
					error.message.startsWith(`Atomic can't write to ${rootDir}: permission denied (access-denied). `) &&
					!/writeProbe|putIfAbsent|\.atomic-probe/u.test(error.message),
			);
		} finally {
			natives.renameReplacingAsync = nativeRename;
		}
	});

	it("closes a staged temp file once and removes it when handle.close fails during putIfAbsent", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const payload = new TextEncoder().encode("staged payload");
		const sha256 = sha256Bytes(payload);
		const key = dataObjectKey(sha256);
		let closeCalls = 0;
		const events: string[] = [];
		faults.open = (path, handle) => {
			if (!path.includes(".put-")) return handle;
			const origClose = handle.close.bind(handle);
			handle.close = async () => {
				closeCalls += 1;
				events.push("close");
				await origClose();
				throw errnoError("EIO");
			};
			return handle;
		};
		faults.unlink = (path) => {
			if (path.includes(".put-")) events.push("unlink");
		};

		await assert.rejects(
			() => store.putIfAbsent(key, payload, { sha256, size: payload.byteLength }),
			(error: unknown) => error instanceof SnapshotStoreError && error.code === "unreachable",
		);
		assert.equal(closeCalls, 1);
		assert.deepEqual(events, ["close", "unlink"]);
		assert.deepEqual(await readdir(join(rootDir, ".tmp")), []);
		assert.equal(await store.head(key), undefined);
	});

	it("closes the staged temp handle once before unlinking it when verification rejects a mismatched payload", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const payload = new TextEncoder().encode("actual bytes");
		const wrongSha = sha256Bytes(new TextEncoder().encode("other bytes"));
		const key = dataObjectKey(wrongSha);
		let closeCalls = 0;
		const events: string[] = [];
		faults.open = (path, handle) => {
			if (!path.includes(".put-")) return handle;
			const origClose = handle.close.bind(handle);
			handle.close = async () => {
				closeCalls += 1;
				await origClose();
				events.push("close");
			};
			return handle;
		};
		faults.unlink = (path) => {
			if (path.includes(".put-")) events.push("unlink");
		};

		await assert.rejects(
			() => store.putIfAbsent(key, payload, { sha256: wrongSha, size: payload.byteLength }),
			(error: unknown) => error instanceof SnapshotStoreError && error.code === "corrupt",
		);
		assert.equal(closeCalls, 1);
		assert.deepEqual(events, ["close", "unlink"]);
		assert.deepEqual(await readdir(join(rootDir, ".tmp")), []);
		assert.equal(await store.head(key), undefined);
	});
});

describe("local snapshot store replacing a file Windows holds open", () => {
	let tempDir: string;
	let rootDir: string;
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

	const nativeRename = natives.renameReplacingAsync;
	let nativeRenames: string[];

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-held-"));
		rootDir = join(tempDir, "store");
		// Windows retries a rename refused while another handle has the file open; the refusal is injected below.
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		// The rename that replaces an open file is refused here, as on a file system without POSIX renames, so each
		// attempt falls back to Node's rename, where the faults below apply.
		nativeRenames = [];
		natives.renameReplacingAsync = async (from) => {
			nativeRenames.push(from);
			return false;
		};
	});

	afterEach(async () => {
		Object.defineProperty(process, "platform", platform);
		natives.renameReplacingAsync = nativeRename;
		faults.rename = undefined;
		await rm(tempDir, { recursive: true, force: true });
	});

	it("replaces a chain head with the rename that keeps readers going, without Node's rename", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		await store.compareAndSwapHead(chainId, chainHead(1, "writer"), { expectedHeadGeneration: 0 });
		natives.renameReplacingAsync = async (from, to) => {
			nativeRenames.push(from);
			renameSync(from, to);
			return true;
		};
		faults.rename = (source) => {
			if (source.includes(`${sep}heads${sep}`)) throw errnoError("EPERM");
		};

		await store.compareAndSwapHead(chainId, chainHead(2, "writer"), { expectedHeadGeneration: 1 });
		assert.equal((await store.getHead(chainId))?.head.generation, 2);
		assert.ok(nativeRenames.some((from) => from.includes(`${sep}heads${sep}`)));
	});

	it("falls back to Node's rename, tried again while held, where that rename is refused", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		await store.compareAndSwapHead(chainId, chainHead(1, "writer"), { expectedHeadGeneration: 0 });
		nativeRenames = [];
		let refusals = 0;
		faults.rename = (source) => {
			if (source.includes(`${sep}heads${sep}`) && refusals < 2) {
				refusals += 1;
				throw errnoError("EPERM");
			}
		};

		await store.compareAndSwapHead(chainId, chainHead(2, "writer"), { expectedHeadGeneration: 1 });
		assert.equal((await store.getHead(chainId))?.head.generation, 2);
		assert.equal(refusals, 2);
		assert.equal(
			nativeRenames.filter((from) => from.includes(`${sep}heads${sep}`)).length,
			3,
			"asked first each time",
		);
	});

	/** Refuses the first rename out of a path matching `from` with EBUSY, after running `meanwhile`. */
	function holdFirstRename(from: RegExp, meanwhile: () => Promise<void>): void {
		let held = false;
		faults.rename = async (source) => {
			if (held || !from.test(source)) return;
			held = true;
			await meanwhile();
			throw errnoError("EBUSY");
		};
	}

	it("a conditional overwrite held back gives way to a writer that replaced the object meanwhile", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const original = Buffer.from("original manifest");
		const put = await store.putIfAbsent("manifests/m", original, {
			sha256: sha256Bytes(original),
			size: original.byteLength,
		});
		const first = Buffer.from("first writer's manifest");
		const second = Buffer.from("second writer's manifest");
		// A writer outside the store's lock (another conditional overwrite waits for it) replaces the file meanwhile.
		holdFirstRename(/\.put-/u, () => replaceFile(join(rootDir, "manifests", "m"), second));

		await assert.rejects(
			store.putConditional("manifests/m", first, {
				sha256: sha256Bytes(first),
				size: first.byteLength,
				ifMatchEtag: put.etag,
			}),
			(error: unknown) => error instanceof SnapshotStoreError && error.code === "precondition-failed",
		);
		assert.equal(await readFile(join(rootDir, "manifests", "m"), "utf8"), "second writer's manifest");
	});

	it("a conditional overwrite checks again after a refused native rename, before Node's rename", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const original = Buffer.from("original manifest");
		const put = await store.putIfAbsent("manifests/m", original, {
			sha256: sha256Bytes(original),
			size: original.byteLength,
		});
		const first = Buffer.from("first writer's manifest");
		const second = Buffer.from("second writer's manifest");
		let raced = false;
		natives.renameReplacingAsync = async (from) => {
			nativeRenames.push(from);
			if (!raced && from.includes(".put-")) {
				// While the first writer's native rename is under way, a writer outside the store's lock replaces the file.
				raced = true;
				await replaceFile(join(rootDir, "manifests", "m"), second);
			}
			return false;
		};

		await assert.rejects(
			store.putConditional("manifests/m", first, {
				sha256: sha256Bytes(first),
				size: first.byteLength,
				ifMatchEtag: put.etag,
			}),
			(error: unknown) => error instanceof SnapshotStoreError && error.code === "precondition-failed",
		);
		assert.equal(await readFile(join(rootDir, "manifests", "m"), "utf8"), "second writer's manifest");
	});

	it("a destination the native rename refuses outright is not renamed by Node's rename either", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		await store.compareAndSwapHead(chainId, chainHead(1, "writer"), { expectedHeadGeneration: 0 });
		natives.renameReplacingAsync = async () => {
			throw new Error("the destination's folder is a link, junction or other reparse point, or not a folder");
		};
		const nodeRenames: string[] = [];
		faults.rename = (source) => {
			nodeRenames.push(source);
		};

		await assert.rejects(store.compareAndSwapHead(chainId, chainHead(2, "writer"), { expectedHeadGeneration: 1 }));
		assert.deepEqual(
			nodeRenames.filter((source) => source.includes(`${sep}heads${sep}`)),
			[],
		);
		assert.equal((await store.getHead(chainId))?.head.generation, 1);
	});

	it("a repair of a corrupt object held back keeps the copy another writer put in place meanwhile", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const payload = Buffer.from("chunk bytes");
		const sha256 = sha256Bytes(payload);
		const key = dataObjectKey(sha256);
		const path = join(rootDir, ...key.split("/"));
		await mkdir(join(path, ".."), { recursive: true });
		await writeFile(path, "corrupt bytes");
		let installed: number | undefined;
		holdFirstRename(/[\\/]\.tmp[\\/]|\.atomic-|\.put-|\.upload-/u, async () => {
			const other = join(tempDir, "other-writer");
			await writeFile(other, payload);
			await rename(other, path);
			installed = (await stat(path)).ino;
		});

		const put = await store.putIfAbsent(key, payload, { sha256, size: payload.byteLength });
		assert.equal(put.created, false);
		assert.ok(installed !== undefined, "the repair's rename was held back");
		assert.equal((await stat(path)).ino, installed, "the other writer's copy is the one in place");
	});

	it("a conditional overwrite that the rename keeping readers going carried out is reported as done", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const original = Buffer.from("original manifest");
		const put = await store.putIfAbsent("manifests/m", original, {
			sha256: sha256Bytes(original),
			size: original.byteLength,
		});
		natives.renameReplacingAsync = async (from, to) => {
			nativeRenames.push(from);
			renameSync(from, to);
			return true;
		};
		faults.rename = (source) => {
			if (source.includes(".put-")) throw errnoError("EPERM");
		};
		const repair = Buffer.from("repaired manifest");

		const replaced = await store.putConditional("manifests/m", repair, {
			sha256: sha256Bytes(repair),
			size: repair.byteLength,
			ifMatchEtag: put.etag,
		});
		assert.equal(replaced.created, true);
		assert.equal(await readFile(join(rootDir, "manifests", "m"), "utf8"), "repaired manifest");
		assert.ok(nativeRenames.some((from) => from.includes(".put-")));
	});

	/** A new file to rename over `to.txt`, with Node's renames of it refused with `code` the first `refusals` times. */
	async function refusedRename(code: string, refusals: number) {
		const from = join(tempDir, "from.txt");
		const to = join(tempDir, "to.txt");
		await writeFile(from, "new");
		await writeFile(to, "old");
		const tries = { count: 0 };
		faults.rename = (source) => {
			if (source !== from) return;
			tries.count += 1;
			if (tries.count <= refusals) throw errnoError(code);
		};
		const rename = (signal?: AbortSignal) =>
			renameReplacing(from, to, signal ? { signal } : {}).then(
				(renamed) => ({ renamed, error: undefined as unknown }),
				(error: unknown) => ({ renamed: undefined, error }),
			);
		return { rename, tries, content: () => readFile(to, "utf8") };
	}

	it("tries Node's rename again while Windows refuses it with EPERM, EACCES or EBUSY, and not after any other error", async () => {
		for (const code of ["EPERM", "EACCES", "EBUSY"]) {
			const held = await refusedRename(code, 1);
			const outcome = await held.rename();
			assert.equal(outcome.renamed, true, `${code}: ${String(outcome.error)}`);
			assert.equal(held.tries.count, 2, `${code}: tried again`);
			assert.equal(await held.content(), "new", code);
		}
		const other = await refusedRename("ENOSPC", 1);
		const outcome = await other.rename();
		assert.equal((outcome.error as NodeJS.ErrnoException | undefined)?.code, "ENOSPC");
		assert.equal(other.tries.count, 1, "not tried again");
		assert.equal(await other.content(), "old");
	});

	it("gives up on a rename Windows keeps refusing after its retries, with the refusal", async () => {
		const refused = await refusedRename("EPERM", Number.POSITIVE_INFINITY);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		let outcome: Awaited<ReturnType<typeof refused.rename>>;
		try {
			const pending = refused.rename();
			for (let waited = 0; waited < 20_000; waited += 500) await vi.advanceTimersByTimeAsync(500);
			outcome = await pending;
		} finally {
			vi.useRealTimers();
		}
		assert.equal((outcome.error as NodeJS.ErrnoException | undefined)?.code, "EPERM");
		assert.equal(refused.tries.count, 10, "the first try and nine more, about 7 seconds apart in all");
		assert.equal(await refused.content(), "old");
	});

	it("stops waiting to try a refused rename again as soon as it is cancelled", async () => {
		const refused = await refusedRename("EBUSY", Number.POSITIVE_INFINITY);
		const controller = new AbortController();
		const started = performance.now();
		setTimeout(() => controller.abort(new Error("caller stopped")), 50);
		const outcome = await refused.rename(controller.signal);
		assert.equal((outcome.error as Error | undefined)?.message, "caller stopped");
		assert.ok(performance.now() - started < 2_000, "it didn't wait out the retries");
		assert.equal(await refused.content(), "old");
	});
});

describe("renaming over a file outside Windows", () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-rename-posix-"));
		Object.defineProperty(process, "platform", { ...platform, value: "linux" });
	});

	afterEach(async () => {
		Object.defineProperty(process, "platform", platform);
		faults.rename = undefined;
		await rm(tempDir, { recursive: true, force: true });
	});

	it("reports a refused rename at once, without trying again", async () => {
		const from = join(tempDir, "from.txt");
		const to = join(tempDir, "to.txt");
		await writeFile(from, "new");
		faults.rename = (source) => {
			if (source === from) throw errnoError("EPERM");
		};
		let attempts = 0;
		await assert.rejects(
			renameReplacing(from, to, {
				beforeEachAttempt: async () => {
					attempts += 1;
					return true;
				},
			}),
			{ code: "EPERM" },
		);
		assert.equal(attempts, 1);
	});
});
