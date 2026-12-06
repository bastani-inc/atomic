import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";

const probed = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js")>();
	return {
		...actual,
		loadNativeBlockdiff: () => {
			const native = actual.loadNativeBlockdiff();
			return new Proxy(native, {
				get(target, property, receiver) {
					if (property === "blockdiffProbe") {
						return (path: string) => {
							probed.paths.push(path);
							return target.blockdiffProbe(path);
						};
					}
					return Reflect.get(target, property, receiver);
				},
			});
		},
	};
});

const { snapshotStatus } = await import("../../packages/coding-agent/src/core/snapshots/index.js");

describe("atomic snapshots status reads the image folder's file system", () => {
	const dirs: string[] = [];
	afterEach(() => {
		probed.paths = [];
		while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
	});

	it("probes the image folder's nearest existing parent before the image folder exists, never the current folder", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-status-probe-"));
		dirs.push(root);
		const cwd = join(root, "repo");
		const imageParent = join(root, "dev-drive");
		mkdirSync(cwd);
		mkdirSync(imageParent);
		const imageDir = join(imageParent, "atomic", "images");

		const status = await snapshotStatus({
			cwd,
			agentDir: join(root, "agent"),
			env: { ATOMIC_SNAPSHOTS_IMAGE_DIR: imageDir },
		});

		assert.equal(status.imageDir, imageDir);
		assert.ok(probed.paths.length > 0);
		assert.deepEqual(new Set(probed.paths), new Set([imageParent]));
	});
});
