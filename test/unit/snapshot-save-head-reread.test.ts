import assert from "node:assert/strict";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	initSnapshotWorktree,
	isSnapshotError,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";
import { systemError } from "../helpers/worktree-snapshot-faults.js";

/** A step taken just before a path is checked, and a path whose next opening fails. */
const faults = vi.hoisted(() => ({
	beforeCheck: undefined as ((path: string) => void) | undefined,
	failNextOpen: undefined as { path: string; code: string } | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		// The local store checks an object with `lstat` before it opens it; `stat` stays hooked for any other check.
		lstat: (async (path: Parameters<typeof actual.lstat>[0], ...rest: unknown[]) => {
			faults.beforeCheck?.(String(path));
			return (actual.lstat as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof actual.lstat,
		stat: (async (path: Parameters<typeof actual.stat>[0], ...rest: unknown[]) => {
			faults.beforeCheck?.(String(path));
			return (actual.stat as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof actual.stat,
		open: (async (path: Parameters<typeof actual.open>[0], ...rest: unknown[]) => {
			const failure = faults.failNextOpen;
			if (failure !== undefined && String(path) === failure.path) {
				faults.failNextOpen = undefined;
				throw systemError(failure.code, "open", failure.path);
			}
			return (actual.open as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof actual.open,
	};
});

afterEach(() => {
	faults.beforeCheck = undefined;
	faults.failNextOpen = undefined;
	removeSnapshotSandboxes();
});

const CHAIN = "reread-chain";

async function savedChain() {
	const sandbox = createSnapshotSandbox("atomic-head-reread-");
	const mock = createMockMount();
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!gen1.saved) throw gen1.error;
	return { sandbox, common, mountA, imageA: init.imagePath, gen1 };
}

function storePath(sandbox: SnapshotSandbox, ...parts: string[]): string {
	return join(realpathSync(sandbox.storeDir), ...parts);
}

/** Runs `step` once, the first time `path` is about to be checked. */
function onceBefore(path: string, step: () => void): (seen: string) => void {
	let done = false;
	return (seen) => {
		if (done || seen !== path) return;
		done = true;
		step();
	};
}

describe("a save that finds its head's manifest missing and reads the head again", () => {
	test("reports a read of the head that fails as that failure, not as a missing head", async () => {
		const env = await savedChain();
		const manifest = storePath(env.sandbox, "manifests", `${env.gen1.snapshotId}.json`);
		rmSync(manifest);
		faults.beforeCheck = onceBefore(manifest, () => {
			faults.failNextOpen = { path: storePath(env.sandbox, "heads", `${CHAIN}.json`), code: "EIO" };
		});
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const report = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(!report.saved && isSnapshotError(report.error));
		assert.equal(report.error.code, "unreachable");
	});

	test("reports a save cancelled while it reads the head as cancelled", async () => {
		const env = await savedChain();
		const manifest = storePath(env.sandbox, "manifests", `${env.gen1.snapshotId}.json`);
		rmSync(manifest);
		const controller = new AbortController();
		faults.beforeCheck = onceBefore(manifest, () => controller.abort());
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const report = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common, signal: controller.signal });
		assert.ok(!report.saved && isSnapshotError(report.error));
		assert.equal(report.error.code, "aborted");
	});

	test("reports a head that is gone as missing", async () => {
		const env = await savedChain();
		const manifest = storePath(env.sandbox, "manifests", `${env.gen1.snapshotId}.json`);
		rmSync(manifest);
		faults.beforeCheck = onceBefore(manifest, () => rmSync(storePath(env.sandbox, "heads", `${CHAIN}.json`)));
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const report = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(!report.saved && isSnapshotError(report.error));
		assert.equal(report.error.code, "chain-conflict");
		assert.equal(report.error.conflict, "head-missing");
	});
});
