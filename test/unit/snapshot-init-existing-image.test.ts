import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
	SnapshotError,
	type SnapshotMountController,
} from "../../packages/coding-agent/src/core/snapshots/index.js";

const IMAGE_BYTES = 16 * 1024 * 1024;
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function mountController(): SnapshotMountController {
	const mounted = new Map<string, string>();
	return {
		async createImage({ imagePath, sizeBytes }) {
			writeFileSync(imagePath, Buffer.alloc(sizeBytes, 0));
		},
		async mount({ imagePath, mountPoint }) {
			mkdirSync(mountPoint, { recursive: true });
			mounted.set(resolve(mountPoint), resolve(imagePath));
		},
		async unmount({ mountPoint }) {
			mounted.delete(resolve(mountPoint));
		},
		async isMounted(mountPoint) {
			return mounted.has(resolve(mountPoint));
		},
		async mountedImagePath(mountPoint) {
			return mounted.get(resolve(mountPoint));
		},
	};
}

describe("init on a worktree that already has an image", () => {
	test("keeps the image and says how to mount it or replace it; force: true replaces it", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-init-again-"));
		roots.push(root);
		const snapshots = {
			on: true,
			storage: pathToFileURL(join(root, "store")).toString(),
			imageSizeBytes: IMAGE_BYTES,
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			mountController: mountController(),
		};
		mkdirSync(join(root, "store"), { recursive: true });
		const common = { agentDir: join(root, "agent"), env: {}, snapshots };
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE_BYTES, envHash: "sha256:again", ...common });
		const work = join(root, "work");
		const first = await initSnapshotWorktree({ cwd: work, baseId: prepared.base.baseId, chain: "c1", ...common });
		const edited = Buffer.alloc(IMAGE_BYTES, 0x5c);
		writeFileSync(first.imagePath, edited);

		await assert.rejects(
			initSnapshotWorktree({ cwd: work, baseId: prepared.base.baseId, chain: "c1", ...common }),
			(error: unknown) =>
				error instanceof SnapshotError &&
				error.code === "chain-conflict" &&
				error.message.includes(`"${first.imagePath}" already holds a worktree image`) &&
				error.message.includes("atomic snapshots restore --into") &&
				error.message.endsWith("call initSnapshotWorktree again with `force: true`."),
		);
		assert.deepEqual(readFileSync(first.imagePath), edited, "the image was replaced");

		await initSnapshotWorktree({ cwd: work, baseId: prepared.base.baseId, chain: "c1", force: true, ...common });
		assert.notDeepEqual(readFileSync(first.imagePath), edited, "force: true kept the old image");
	});
});
