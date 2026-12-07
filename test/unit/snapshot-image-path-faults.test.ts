import assert from "node:assert/strict";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { initSnapshotWorktree, isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
} from "../helpers/snapshot-image-fixtures.js";
import { systemError } from "../helpers/worktree-snapshot-faults.js";

/** Paths whose next `lstat` fails with an error code, and folders whose real path is somewhere else. */
const faults = vi.hoisted(() => ({
	lstatFails: new Map<string, string>(),
	realPaths: new Map<string, string>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: (async (path: Parameters<typeof actual.lstat>[0], ...rest: unknown[]) => {
			const code = faults.lstatFails.get(String(path));
			if (code !== undefined) {
				faults.lstatFails.delete(String(path));
				throw systemError(code, "lstat", String(path));
			}
			return (actual.lstat as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof actual.lstat,
		realpath: (async (path: Parameters<typeof actual.realpath>[0], ...rest: unknown[]) => {
			const real = faults.realPaths.get(String(path));
			if (real !== undefined) return real;
			return (actual.realpath as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof actual.realpath,
	};
});

afterEach(() => {
	faults.lstatFails.clear();
	faults.realPaths.clear();
	removeSnapshotSandboxes();
});

async function prepared() {
	const sandbox = createSnapshotSandbox("atomic-image-path-");
	const controller = createMockMount().controller;
	const common = { snapshots: snapshotSettings(sandbox, controller), agentDir: sandbox.agentDir, env: {} };
	const base = (await prepareTestBase(sandbox, controller)).base;
	mkdirSync(sandbox.imageDir, { recursive: true });
	const imageDir = realpathSync(sandbox.imageDir);
	const folder = join(imageDir, "sub");
	mkdirSync(folder, { recursive: true });
	const init = () =>
		initSnapshotWorktree({
			cwd: sandbox.mount("a"),
			baseId: base.baseId,
			chain: "image-path-chain",
			imagePath: join(folder, "w.img"),
			...common,
			snapshots: { ...common.snapshots, imageDir },
		});
	return { imageDir, folder, init };
}

describe("a worktree image path given to init", () => {
	test("is refused when a folder on the way resolves outside snapshots.imageDir without being a link", async () => {
		const { imageDir, folder, init } = await prepared();
		faults.realPaths.set(folder, "/elsewhere/sub");
		const error = await init().then(
			() => assert.fail("init went through"),
			(caught: unknown) => caught,
		);
		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "invalid-setting");
		assert.equal(
			error.message,
			`The image path "${join(folder, "w.img")}" goes through "${folder}", which is "/elsewhere/sub", and Atomic ` +
				`writes worktree images only into folders inside snapshots.imageDir (${imageDir}). Choose a path in ` +
				`${imageDir} that goes through no link, or leave --image (imagePath) out to use the default one there.`,
		);
		assert.equal(error.retryable, false);
	});

	test("is refused when a folder on the way can't be looked at", async () => {
		const { folder, init } = await prepared();
		faults.lstatFails.set(folder, "EACCES");
		await assert.rejects(init());
	});

	test("goes on past a part that isn't there because a file stands where a folder would be", async () => {
		const { folder, init } = await prepared();
		faults.lstatFails.set(join(folder, "w.img"), "ENOTDIR");
		const made = await init();
		assert.equal(made.imagePath, join(folder, "w.img"));
	});
});
