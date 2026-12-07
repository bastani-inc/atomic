import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { blockdiffCreate } from "@bastani/atomic-natives";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
	advanceKeptCopy,
	type CheckpointHead,
	keepCheckpointClone,
	keptIdleReference,
	keptLowerLayersCheckedAt,
	keptStackParent,
	sealStagedCheckpoint,
	stageCheckpointClone,
} from "../../packages/coding-agent/src/core/snapshots/checkpoint-clone.js";
import { isSnapshotError, SnapshotError } from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	CHECKPOINT_BINDING_FILENAME,
	readCheckpointBinding,
	retryWindowsSharingError,
	writeCheckpointBinding,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { loadNativeBlockdiff } from "../../packages/coding-agent/src/core/snapshots/native-blockdiff.js";

const realPlatform = process.platform;

const waits = vi.hoisted(() => ({ delays: [] as number[] }));

const sim = vi.hoisted(() => ({
	bypassAclCheck: false,
	forceNotPrivate: false,
}));

type FaultOp =
	| "readFile:binding"
	| "stat:image"
	| "open:parent"
	| "handle.stat:parent"
	| "handle.chmod:parent"
	| "lstat:parent"
	| "rename:binding";

const fault = vi.hoisted(() => ({
	op: undefined as FaultOp | undefined,
	errors: [] as string[],
	skip: 0,
	tries: 0,
	openedHandles: 0,
	closedHandles: 0,
	onFault: undefined as ((op: FaultOp, filePath: string) => void) | undefined,
}));

function errno(code: string, op: string, filePath: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: simulated Windows sharing error, ${op} '${filePath}'`), { code });
}

function nextFault(op: FaultOp, filePath: string): NodeJS.ErrnoException | undefined {
	if (fault.op !== op) return undefined;
	if (fault.skip > 0) {
		fault.skip -= 1;
		return undefined;
	}
	fault.tries += 1;
	const code = fault.errors.shift();
	if (code === undefined) return undefined;
	fault.onFault?.(op, filePath);
	return errno(code, op, filePath);
}

vi.mock("../../packages/coding-agent/src/core/snapshots/image-platform.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/image-platform.js")>();
	return {
		...actual,
		measureImageHostSpace: async (...args: Parameters<typeof actual.measureImageHostSpace>) => {
			if (sim.bypassAclCheck) {
				return { freeBytes: 1024 * 1024 * 1024, neededBytes: 0, imageBytes: args[1], allocatedBytes: args[2] };
			}
			return actual.measureImageHostSpace(...args);
		},
	};
});

vi.mock("@bastani/atomic-timers", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@bastani/atomic-timers")>();
	return {
		...actual,
		sleepFor: async (delayMs: number, options?: { readonly signal?: AbortSignal }) => {
			waits.delays.push(delayMs);
			options?.signal?.throwIfAborted();
		},
	};
});

vi.mock("../../packages/coding-agent/src/core/snapshots/private-state.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/private-state.js")>();
	return {
		...actual,
		assertPrivateStateFolder: async (folder: string) => {
			if (sim.forceNotPrivate) {
				throw new SnapshotError({
					code: "state-folder-not-private",
					message: `Atomic won't use the snapshot state folder "${folder}" because it is owned by another account.`,
					retryable: false,
				});
			}
			if (sim.bypassAclCheck) return true;
			return actual.assertPrivateStateFolder(folder);
		},
		ensurePrivateStateFolder: async (folder: string) => {
			if (sim.forceNotPrivate) {
				throw new SnapshotError({
					code: "state-folder-not-private",
					message: `Atomic won't use the snapshot state folder "${folder}" because it is owned by another account.`,
					retryable: false,
				});
			}
			if (sim.bypassAclCheck) return;
			return actual.ensurePrivateStateFolder(folder);
		},
	};
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		readFile: (async (...args: Parameters<typeof actual.readFile>) => {
			const p = String(args[0]);
			if (basename(p) === CHECKPOINT_BINDING_FILENAME) {
				const err = nextFault("readFile:binding", p);
				if (err !== undefined) throw err;
			}
			return actual.readFile(...args);
		}) as typeof actual.readFile,
		stat: (async (...args: Parameters<typeof actual.stat>) => {
			const p = String(args[0]);
			if (basename(p) === "worktree.img") {
				const err = nextFault("stat:image", p);
				if (err !== undefined) throw err;
			}
			return actual.stat(...args);
		}) as typeof actual.stat,
		open: (async (...args: Parameters<typeof actual.open>) => {
			const p = String(args[0]);
			const isParent = basename(p).startsWith("checkpoint-") && basename(p).endsWith(".img");
			if (isParent) {
				const err = nextFault("open:parent", p);
				if (err !== undefined) throw err;
			}
			const handle = await actual.open(...args);
			if (isParent) {
				fault.openedHandles += 1;
				const origClose = handle.close.bind(handle);
				let closed = false;
				handle.close = (async () => {
					if (!closed) {
						closed = true;
						fault.closedHandles += 1;
					}
					return origClose();
				}) as typeof handle.close;
				const origStat = handle.stat.bind(handle);
				handle.stat = (async (...sArgs: Parameters<typeof origStat>) => {
					const err = nextFault("handle.stat:parent", p);
					if (err !== undefined) throw err;
					return origStat(...sArgs);
				}) as typeof handle.stat;
				const origChmod = handle.chmod.bind(handle);
				handle.chmod = (async (...cArgs: Parameters<typeof origChmod>) => {
					const err = nextFault("handle.chmod:parent", p);
					if (err !== undefined) throw err;
					return origChmod(...cArgs);
				}) as typeof handle.chmod;
			}
			return handle;
		}) as typeof actual.open,
		lstat: (async (...args: Parameters<typeof actual.lstat>) => {
			const p = String(args[0]);
			const isParent = basename(p).startsWith("checkpoint-") && basename(p).endsWith(".img");
			if (isParent) {
				const err = nextFault("lstat:parent", p);
				if (err !== undefined) throw err;
			}
			return actual.lstat(...args);
		}) as typeof actual.lstat,
		rename: (async (...args: Parameters<typeof actual.rename>) => {
			const to = String(args[1]);
			if (basename(to) === CHECKPOINT_BINDING_FILENAME) {
				const err = nextFault("rename:binding", to);
				if (err !== undefined) throw err;
			}
			return actual.rename(...args);
		}) as typeof actual.rename,
	};
});

const tempDirs: string[] = [];

function onPlatform(platform: NodeJS.Platform): void {
	Object.defineProperty(process, "platform", { value: platform, configurable: true });
	sim.bypassAclCheck = platform !== realPlatform;
}

function resetFault(): void {
	fault.op = undefined;
	fault.errors = [];
	fault.skip = 0;
	fault.tries = 0;
	fault.openedHandles = 0;
	fault.closedHandles = 0;
	fault.onFault = undefined;
	waits.delays = [];
	sim.forceNotPrivate = false;
}

beforeEach(() => {
	resetFault();
	onPlatform("win32");
});

afterEach(() => {
	resetFault();
	onPlatform(realPlatform);
	for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function mkHead(gen: number): CheckpointHead {
	return {
		chain: "chain-win",
		generation: gen,
		snapshotId: `snap-${gen}`,
		manifestSha256: createHash("sha256").update(`snap-${gen}`).digest("hex"),
	};
}

function sha256File(p: string): string {
	return createHash("sha256").update(readFileSync(p)).digest("hex");
}

async function setupBoundCopy(): Promise<{ dir: string; stateDir: string; imagePath: string; keptPath: string }> {
	onPlatform(realPlatform);
	const dir = mkdtempSync(join(tmpdir(), "atomic-kept-win-sharing-"));
	tempDirs.push(dir);
	const stateDir = join(dir, "wt-state");
	mkdirSync(stateDir, { mode: 0o700 });
	const basePath = join(dir, "base.img");
	writeFileSync(basePath, Buffer.alloc(16 * 4096, 0x22));
	const imagePath = join(stateDir, "worktree.img");
	copyFileSync(basePath, imagePath);
	const layer = join(dir, "layer-1.bdiff");
	await blockdiffCreate({ bdiffOutput: layer, targetFile: imagePath, baseFile: basePath, engine: "auto" });
	const advanced = await advanceKeptCopy({
		stateDir,
		imagePath,
		head: mkHead(1),
		bdiffPath: layer,
		basePath,
		baseRawSha256: sha256File(basePath),
		lowerLayersCheckedAt: "2026-12-07T10:00:00.000Z",
	});
	assert.deepEqual(advanced, { kept: true });
	const [clone] = readdirSync(stateDir).filter((n) => n.startsWith("checkpoint-") && n.endsWith(".img"));
	assert.ok(clone !== undefined);
	onPlatform("win32");
	return { dir, stateDir, imagePath, keptPath: join(stateDir, clone) };
}

describe("checkpoint binding and kept-copy lookup under Windows transient sharing errors", () => {
	const lookupOps: readonly FaultOp[] = [
		"readFile:binding",
		"stat:image",
		"open:parent",
		"handle.stat:parent",
		"lstat:parent",
	];
	const sharingCodes = ["EPERM", "EBUSY", "EACCES"] as const;

	for (const op of lookupOps) {
		for (const code of sharingCodes) {
			test(`retries transient Windows ${code} on ${op} and returns the verified kept parent`, async () => {
				const { stateDir, imagePath, keptPath } = await setupBoundCopy();
				resetFault();

				fault.op = op;
				fault.errors = [code, code];
				const parent = await keptStackParent(stateDir, mkHead(1), imagePath);

				assert.equal(parent, keptPath);
				assert.equal(fault.tries, 3);
				assert.deepEqual(waits.delays, [15, 30]);
				assert.equal(fault.openedHandles, fault.closedHandles, "every opened handle is closed across retries");
			});
		}
	}

	test("surfaces a retryable SnapshotError instead of reporting 'no binding' when Windows sharing refusal persists", async () => {
		const { stateDir, imagePath } = await setupBoundCopy();

		for (const op of lookupOps) {
			resetFault();
			fault.op = op;
			fault.errors = Array.from({ length: 10 }, () => "EBUSY");

			let caught: unknown;
			try {
				await keptStackParent(stateDir, mkHead(1), imagePath);
			} catch (error) {
				caught = error;
			}
			assert.ok(isSnapshotError(caught), `${op}: expected SnapshotError, got ${String(caught)}`);
			assert.equal(caught.code, "io");
			assert.equal(caught.retryable, true);
			assert.match(caught.message, /EBUSY/);
			assert.deepEqual(waits.delays, [15, 30, 60, 120, 250, 500, 1000]);
			assert.equal(fault.tries, 8);
			assert.equal(fault.openedHandles, fault.closedHandles, `${op}: no handle leak on exhaustion`);
		}
	});

	test("retries transient Windows EPERM on keptIdleReference and keptLowerLayersCheckedAt", async () => {
		const { stateDir, imagePath, keptPath } = await setupBoundCopy();

		resetFault();
		fault.op = "readFile:binding";
		fault.errors = ["EPERM"];
		const checked = await keptLowerLayersCheckedAt(stateDir, mkHead(1), imagePath);
		assert.equal(checked?.toISOString(), "2026-12-07T10:00:00.000Z");
		assert.deepEqual(waits.delays, [15]);

		resetFault();
		fault.op = "open:parent";
		fault.errors = ["EACCES"];
		const idle = await keptIdleReference(stateDir, mkHead(1), imagePath);
		assert.equal(idle, keptPath);
		assert.deepEqual(waits.delays, [15]);
	});

	test("returns undefined immediately without retries on ENOENT, corrupt JSON, or hard-linked parent", async () => {
		const { dir, stateDir, imagePath, keptPath } = await setupBoundCopy();

		// ENOENT on readFile: 1 attempt, 0 sleeps
		resetFault();
		fault.op = "readFile:binding";
		fault.errors = ["ENOENT"];
		assert.equal(await keptStackParent(stateDir, mkHead(1), imagePath), undefined);
		assert.equal(fault.tries, 1);
		assert.deepEqual(waits.delays, []);

		// ENOENT on open:parent: 1 attempt, 0 sleeps
		resetFault();
		fault.op = "open:parent";
		fault.errors = ["ENOENT"];
		assert.equal(await keptStackParent(stateDir, mkHead(1), imagePath), undefined);
		assert.equal(fault.tries, 1);
		assert.deepEqual(waits.delays, []);

		// Hard-linked parent: rejected immediately with 0 sleeps
		resetFault();
		const alias = join(dir, "hardlink.img");
		linkSync(keptPath, alias);
		assert.equal(await keptStackParent(stateDir, mkHead(1), imagePath), undefined);
		assert.deepEqual(waits.delays, []);
		rmSync(alias);

		// Corrupt checkpoint.json: rejected immediately with 0 sleeps
		resetFault();
		writeFileSync(join(stateDir, CHECKPOINT_BINDING_FILENAME), "{not-json");
		assert.equal(await readCheckpointBinding(stateDir), undefined);
		assert.deepEqual(waits.delays, []);
	});

	test("does not retry sharing errnos on non-Windows platforms", async () => {
		const { stateDir, imagePath } = await setupBoundCopy();
		onPlatform("linux");
		resetFault();
		fault.op = "open:parent";
		fault.errors = ["EACCES"];

		assert.equal(await keptStackParent(stateDir, mkHead(1), imagePath), undefined);
		assert.equal(fault.tries, 1);
		assert.deepEqual(waits.delays, []);
	});

	test("propagates state-folder-not-private without retrying or swallowing", async () => {
		const { stateDir, imagePath } = await setupBoundCopy();
		resetFault();
		sim.forceNotPrivate = true;

		let caught: unknown;
		try {
			await keptStackParent(stateDir, mkHead(1), imagePath);
		} catch (error) {
			caught = error;
		}
		assert.ok(isSnapshotError(caught));
		assert.equal(caught.code, "state-folder-not-private");
		assert.deepEqual(waits.delays, []);
	});

	test("writeCheckpointBinding retries transient Windows rename refusal and unlinks temp file on exhaustion", async () => {
		const { stateDir } = await setupBoundCopy();
		const binding = (await readCheckpointBinding(stateDir))!;

		// Transient rename failure succeeds on retry
		resetFault();
		fault.op = "rename:binding";
		fault.errors = ["EPERM", "EBUSY"];
		await writeCheckpointBinding(stateDir, binding);
		assert.equal(fault.tries, 3);
		assert.deepEqual(waits.delays, [15, 30]);

		// Exhausted rename failure throws retryable SnapshotError and leaves no .atomic-marker-*.tmp behind
		resetFault();
		fault.op = "rename:binding";
		fault.errors = Array.from({ length: 10 }, () => "EPERM");
		let caught: unknown;
		try {
			await writeCheckpointBinding(stateDir, binding);
		} catch (error) {
			caught = error;
		}
		assert.ok(isSnapshotError(caught));
		assert.equal(caught.code, "io");
		assert.equal(caught.retryable, true);
		assert.deepEqual(
			readdirSync(stateDir).filter((n) => n.startsWith(".atomic-marker-")),
			[],
		);
	});

	test("stage, seal, and keepCheckpointClone survive transient Windows sharing errors on read-only verification", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-ckpt-win-sharing-"));
		tempDirs.push(dir);
		const stateDir = join(dir, "wt-state");
		mkdirSync(stateDir, { mode: 0o700 });
		const imagePath = join(stateDir, "worktree.img");
		writeFileSync(imagePath, Buffer.alloc(8192, 0x33));
		const copyPath = join(stateDir, ".atomic-copy.img");
		writeFileSync(copyPath, Buffer.alloc(8192, 0x33));

		resetFault();
		fault.op = "open:parent";
		fault.errors = ["EBUSY"];
		const staged = await stageCheckpointClone(stateDir, copyPath);
		assert.ok(staged !== undefined);
		assert.deepEqual(waits.delays, [15]);

		rmSync(copyPath);

		resetFault();
		fault.op = "lstat:parent";
		fault.errors = ["EPERM"];
		const sealed = await sealStagedCheckpoint(staged);
		assert.ok(sealed !== undefined);
		assert.deepEqual(waits.delays, [15]);

		resetFault();
		fault.op = "handle.stat:parent";
		fault.errors = ["EACCES"];
		await keepCheckpointClone(stateDir, sealed, mkHead(3), imagePath, "2026-12-07T10:00:00.000Z");
		assert.deepEqual(waits.delays, [15]);

		resetFault();
		assert.equal(await keptStackParent(stateDir, mkHead(3), imagePath), sealed.path);
	});

	test("keepCheckpointClone cleans up staged file and rethrows SnapshotError when Windows sharing refusal persists", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-ckpt-win-exhaust-"));
		tempDirs.push(dir);
		const stateDir = join(dir, "wt-state");
		mkdirSync(stateDir, { mode: 0o700 });
		const imagePath = join(stateDir, "worktree.img");
		writeFileSync(imagePath, Buffer.alloc(8192, 0x44));
		const copyPath = join(stateDir, ".atomic-copy.img");
		writeFileSync(copyPath, Buffer.alloc(8192, 0x44));

		const staged = await stageCheckpointClone(stateDir, copyPath);
		assert.ok(staged !== undefined);
		rmSync(copyPath);

		resetFault();
		fault.op = "open:parent";
		fault.errors = Array.from({ length: 10 }, () => "EBUSY");
		let caught: unknown;
		try {
			await keepCheckpointClone(stateDir, staged, mkHead(3), imagePath, "2026-12-07T10:00:00.000Z");
		} catch (error) {
			caught = error;
		}
		assert.ok(isSnapshotError(caught));
		assert.equal(caught.code, "io");
		assert.equal(caught.retryable, true);
		assert.deepEqual(
			readdirSync(stateDir).filter((n) => n.startsWith("checkpoint-") && n.endsWith(".img")),
			[],
		);
	});

	test("retryWindowsSharingError stops waiting immediately when aborted", async () => {
		const stop = new AbortController();
		stop.abort();
		let tries = 0;
		let caught: unknown;
		try {
			await retryWindowsSharingError(
				async () => {
					tries += 1;
					throw errno("EBUSY", "open", "checkpoint.json");
				},
				"checkpoint.json",
				"read",
				stop.signal,
			);
		} catch (error) {
			caught = error;
		}
		assert.equal((caught as Error).name, "AbortError");
		assert.equal(tries, 0);
		assert.deepEqual(waits.delays, []);
	});

	for (const failOp of ["handle.chmod:parent", "handle.stat:parent"] as const) {
		test(`advanceKeptCopy keeps the verified handle on ${failOp} retry and rejects a pathname swapped meanwhile`, async () => {
			onPlatform(realPlatform);
			const dir = mkdtempSync(join(tmpdir(), "atomic-kept-win-swap-"));
			tempDirs.push(dir);
			const stateDir = join(dir, "wt-state");
			mkdirSync(stateDir, { mode: 0o700 });
			const basePath = join(dir, "base.img");
			writeFileSync(basePath, Buffer.alloc(16 * 4096, 0x22));
			const imagePath = join(stateDir, "worktree.img");
			copyFileSync(basePath, imagePath);
			const layer = join(dir, "layer-1.bdiff");
			await blockdiffCreate({ bdiffOutput: layer, targetFile: imagePath, baseFile: basePath, engine: "auto" });
			// Warm the cached native binding on the host platform before simulating win32.
			loadNativeBlockdiff();

			onPlatform("win32");
			resetFault();
			fault.op = failOp;
			// For handle.stat:parent, skip the initial pre-chmod stat so the fault hits the post-chmod stat.
			fault.skip = failOp === "handle.stat:parent" ? 1 : 0;
			fault.errors = ["EPERM"];
			let swapped = false;
			let blockedByOpenHandle = false;
			fault.onFault = (_op, copyPath) => {
				if (swapped || blockedByOpenHandle) return;
				const decoy = join(dir, "attacker-decoy.img");
				writeFileSync(decoy, Buffer.alloc(16 * 4096, 0xee));
				try {
					renameSync(decoy, copyPath);
					swapped = true;
				} catch (error) {
					rmSync(decoy, { force: true });
					if (realPlatform !== "win32") throw error;
					blockedByOpenHandle = true;
				}
			};

			const result = await advanceKeptCopy({
				stateDir,
				imagePath,
				head: mkHead(1),
				bdiffPath: layer,
				basePath,
				baseRawSha256: sha256File(basePath),
				lowerLayersCheckedAt: "2026-12-07T10:00:00.000Z",
			});

			assert.equal(fault.openedHandles, 1, "must never reopen copyPath by pathname after initial verification");
			assert.equal(fault.closedHandles, 1, "verified handle closed cleanly");
			if (swapped) {
				assert.deepEqual(result, { kept: false }, "swapped copy must be rejected and never bound");
				assert.equal(await readCheckpointBinding(stateDir), undefined);
				assert.deepEqual(
					readdirSync(stateDir).filter((n) => n.startsWith("checkpoint-") && n.endsWith(".img")),
					[],
				);
			} else {
				// On real Windows, keeping the verified handle open also prevents replacing copyPath mid-retry.
				assert.equal(blockedByOpenHandle, true, "swap either ran or was blocked by the held handle on Windows");
				assert.deepEqual(result, { kept: true });
			}
		});
	}
});
