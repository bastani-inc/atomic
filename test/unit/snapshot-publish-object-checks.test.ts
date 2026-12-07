import assert from "node:assert/strict";
import { readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import {
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshots,
	rollbackSnapshot,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

/** Runs right after the store sets a file's times, and right after it next looks at a file. */
const io = vi.hoisted(() => ({
	afterUtimes: undefined as ((path: string) => void) | undefined,
	afterStatOf: undefined as { readonly path: string; readonly run: () => void } | undefined,
}));
/** Runs the armed hook once, right after the store looks at its path. */
function afterLook(path: string): void {
	const hook = io.afterStatOf;
	if (hook && path === hook.path) {
		io.afterStatOf = undefined;
		hook.run();
	}
}

vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		utimes: (async (path: Parameters<typeof fs.utimes>[0], atime: Date | number, mtime: Date | number) => {
			await fs.utimes(path, atime, mtime);
			io.afterUtimes?.(String(path));
		}) as typeof fs.utimes,
		stat: (async (path: Parameters<typeof fs.stat>[0], options?: Parameters<typeof fs.stat>[1]) => {
			const stats = await fs.stat(path, options);
			afterLook(String(path));
			return stats;
		}) as typeof fs.stat,
		// The local store reads an object's times with `lstat`.
		lstat: (async (path: Parameters<typeof fs.lstat>[0], options?: Parameters<typeof fs.lstat>[1]) => {
			const stats = await fs.lstat(path, options);
			afterLook(String(path));
			return stats;
		}) as typeof fs.lstat,
	};
});

afterEach(() => {
	vi.restoreAllMocks();
	io.afterUtimes = undefined;
	io.afterStatOf = undefined;
	removeSnapshotSandboxes();
});

const SOURCE = "fork-source";
/** Longer ago than half of the hour that storage cleanup leaves a new object alone. */
const TWO_HOURS_AGO = () => new Date(Date.now() - 2 * 60 * 60 * 1000);

/**
 * A chain whose generation 1 (and, with `generations: 2`, generation 2) is saved, with `afterStamp` armed to run once,
 * right after the next re-stamp of generation 1's first data object reads its times back.
 */
async function chainWith(afterStamp: (dataFile: string) => void, generations: 1 | 2 = 1) {
	const sandbox = createSnapshotSandbox("atomic-publish-checks-");
	const mock = createMockMount();
	const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: SOURCE, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	const saved = await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common });
	if (!saved.saved) throw saved.error;
	if (generations === 2) {
		writeImageBlock(init.imagePath, BLOCK * 9, 0xbb);
		assert.equal((await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common })).saved, true);
	}
	const manifest = JSON.parse(
		readFileSync(join(sandbox.storeDir, "manifests", `${saved.snapshotId}.json`), "utf8"),
	) as { diff: { chunks: { dataKey: string }[] } };
	const dataKey = manifest.diff.chunks[0]!.dataKey;
	// The store opens objects by their real path; on macOS the temporary folder is reached through the /var link.
	const dataFile = join(realpathSync(sandbox.storeDir), ...dataKey.split("/"));
	// The re-stamp sets the object's times and then reads them back; `afterStamp` runs once that read is done.
	io.afterUtimes = (path) => {
		if (path !== dataFile) return;
		io.afterUtimes = undefined;
		io.afterStatOf = { path, run: () => afterStamp(path) };
	};
	const outcomeOf = (run: Promise<unknown>) =>
		run.then(
			(report) => ({ report: report as { readonly snapshotId?: string; readonly status?: string } }),
			(error: unknown) => ({ error }),
		);
	const headOf = async (chain: string) => (await listSnapshots({ cwd: mountA, chain, ...common })).head;
	return { sandbox, mock, common, dataKey, dataFile, outcomeOf, headOf };
}

/** A fork within one storage of the chain's head, with `afterStamp` run as it re-stamps a data object, before it publishes. */
async function forkWith(afterStamp: (dataFile: string) => void, beforeFork: () => void = () => {}) {
	const env = await chainWith(afterStamp);
	beforeFork();
	const outcome = await env.outcomeOf(forkSnapshot({ fromChain: SOURCE, chain: "forked", ...env.common }));
	return { outcome, head: await env.headOf("forked"), dataKey: env.dataKey };
}

/**
 * A storage that, like an object store whose answers carry no Date header, doesn't report its clock on writes, and
 * with `orWriteTime`, can't say when the manifest it last wrote was written either, when first asked.
 */
function withoutStoreClock(options: { readonly orWriteTime?: boolean } = {}): void {
	const putIfAbsent = LocalSnapshotObjectStore.prototype.putIfAbsent;
	const head = LocalSnapshotObjectStore.prototype.head;
	let lastManifest: string | undefined;
	vi.spyOn(LocalSnapshotObjectStore.prototype, "putIfAbsent").mockImplementation(async function (
		this: LocalSnapshotObjectStore,
		...args: Parameters<typeof putIfAbsent>
	) {
		if (args[0].startsWith("manifests/")) lastManifest = args[0];
		const { storeNow: _storeNow, ...result } = await putIfAbsent.apply(this, args);
		return result;
	});
	if (options.orWriteTime !== true) return;
	vi.spyOn(LocalSnapshotObjectStore.prototype, "head").mockImplementation(async function (
		this: LocalSnapshotObjectStore,
		...args: Parameters<typeof head>
	) {
		if (args[0] !== lastManifest) return await head.apply(this, args);
		// Only the publish's own look: what reads the generation afterwards finds it.
		lastManifest = undefined;
		return undefined;
	});
}

describe("a fork within one storage checks the objects it re-stamped again before it publishes", () => {
	test("and publishes when they are still there, even when their stamps are older than half the grace period", async () => {
		const { outcome, head } = await forkWith((dataFile) => utimesSync(dataFile, TWO_HOURS_AGO(), TWO_HOURS_AGO()));
		assert.ok("report" in outcome, String("error" in outcome ? outcome.error : ""));
		assert.equal(head?.snapshotId, outcome.report.snapshotId);
	});

	test("and publishes without stamping them again when they were stamped within half the grace period", async () => {
		const env = await chainWith(() => {});
		const putIfAbsent = LocalSnapshotObjectStore.prototype.putIfAbsent;
		const touch = LocalSnapshotObjectStore.prototype.touch;
		let published = false;
		const restamped: string[] = [];
		vi.spyOn(LocalSnapshotObjectStore.prototype, "putIfAbsent").mockImplementation(async function (
			this: LocalSnapshotObjectStore,
			...args: Parameters<typeof putIfAbsent>
		) {
			const result = await putIfAbsent.apply(this, args);
			if (args[0].startsWith("manifests/")) published = true;
			return result;
		});
		vi.spyOn(LocalSnapshotObjectStore.prototype, "touch").mockImplementation(async function (
			this: LocalSnapshotObjectStore,
			...args: Parameters<typeof touch>
		) {
			if (published) restamped.push(args[0]);
			return await touch.apply(this, args);
		});

		const forked = await forkSnapshot({ fromChain: SOURCE, chain: "forked", ...env.common });

		assert.equal((await env.headOf("forked"))?.snapshotId, forked.snapshotId);
		assert.deepEqual(restamped, []);
	});

	test("and publishes nothing when one was removed meanwhile, saying the fork can be retried", async () => {
		const { outcome, head, dataKey } = await forkWith((dataFile) => rmSync(dataFile));
		assert.ok("error" in outcome, "the fork published");
		const error = outcome.error;
		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "base-unavailable");
		assert.equal(error.retryable, true);
		assert.equal(
			error.message,
			`Fork target object "${dataKey}" disappeared before head publish; fork aborted safely.`,
		);
		assert.equal(head, undefined);
	});

	test("and publishes nothing when one no longer holds its bytes", async () => {
		const { outcome, head, dataKey } = await forkWith((dataFile) => {
			const bytes = readFileSync(dataFile);
			bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
			writeFileSync(dataFile, bytes);
			utimesSync(dataFile, TWO_HOURS_AGO(), TWO_HOURS_AGO());
		});
		assert.ok("error" in outcome, "the fork published");
		// The store's own refusal reaches the caller as it is.
		const error = outcome.error as { readonly code?: unknown; readonly message?: unknown };
		assert.equal(error.code, "corrupt");
		assert.ok(String(error.message).startsWith(`Checksum mismatch touching "${dataKey}"`), String(error.message));
		assert.equal(head, undefined);
	});
});

describe("with a storage that doesn't report its clock, the time a new generation was written is read from storage", () => {
	test("so a fork still publishes nothing when an object it re-stamped long ago was removed meanwhile", async () => {
		withoutStoreClock();
		const { outcome, head, dataKey } = await forkWith((dataFile) => {
			utimesSync(dataFile, TWO_HOURS_AGO(), TWO_HOURS_AGO());
			io.afterStatOf = { path: dataFile, run: () => rmSync(dataFile) };
		});
		assert.ok("error" in outcome, "the fork published");
		assert.ok(isSnapshotError(outcome.error), String(outcome.error));
		assert.equal(
			outcome.error.message,
			`Fork target object "${dataKey}" disappeared before head publish; fork aborted safely.`,
		);
		assert.equal(head, undefined);
	});

	test("so a rollback still publishes nothing when an object it re-stamped long ago was removed meanwhile", async () => {
		withoutStoreClock();
		const env = await chainWith((dataFile) => utimesSync(dataFile, TWO_HOURS_AGO(), TWO_HOURS_AGO()), 2);
		// Removed once the rollback has read it and mounted the image it built, before it publishes.
		const mountC = env.sandbox.mount("c");
		const mount = env.mock.controller.mount.bind(env.mock.controller);
		env.mock.controller.mount = async (context) => {
			await mount(context);
			if (context.mountPoint === mountC) rmSync(env.dataFile);
		};
		const outcome = await env.outcomeOf(
			rollbackSnapshot({ cwd: mountC, chain: SOURCE, generation: 1, ...env.common }),
		);
		assert.ok("error" in outcome, "the rollback published");
		assert.ok(isSnapshotError(outcome.error), String(outcome.error));
		assert.equal(
			outcome.error.message,
			`Rollback object "${env.dataKey}" disappeared before head CAS; rollback aborted safely.`,
		);
		assert.equal((await env.headOf(SOURCE))?.generation, 2);
	});

	test("and when storage can't say when the new generation was written either, a fork checks every object and publishes", async () => {
		const { outcome, head: published } = await forkWith(
			() => {},
			() => withoutStoreClock({ orWriteTime: true }),
		);
		assert.ok("report" in outcome, String("error" in outcome ? outcome.error : ""));
		assert.equal(published?.snapshotId, outcome.report.snapshotId);
	});

	test("and when storage can't say when the new generation was written either, a rollback checks every object and publishes", async () => {
		const env = await chainWith(() => {}, 2);
		withoutStoreClock({ orWriteTime: true });
		const outcome = await env.outcomeOf(
			rollbackSnapshot({ cwd: env.sandbox.mount("c"), chain: SOURCE, generation: 1, ...env.common }),
		);
		assert.ok("report" in outcome, String("error" in outcome ? outcome.error : ""));
		assert.equal(outcome.report.status, "restored");
		assert.equal((await env.headOf(SOURCE))?.generation, 3);
	});
});
