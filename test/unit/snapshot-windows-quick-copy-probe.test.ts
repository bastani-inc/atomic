import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { probeQuickImageCopy } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";

/**
 * A Windows ReFS volume at the native boundary: it reports `reportedCluster` as its cluster size, and a block clone
 * answers true only when the file holds at least one of its real `cluster`s, the only part a clone shares.
 */
const volume = vi.hoisted(() => ({ cluster: 64 * 1024, reportedCluster: 64 * 1024, probeSizes: [] as number[] }));

vi.mock("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js")>();
	return {
		...real,
		loadNativeBlockdiff: () => ({
			blockdiffProbe: async () => ({ fsType: "refs", clusterSize: volume.reportedCluster }),
			blockdiffCloneFile: async (source: string) => {
				const size = statSync(source).size;
				volume.probeSizes.push(size);
				return size >= volume.cluster;
			},
		}),
	};
});

const tempDirs: string[] = [];
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

afterEach(() => {
	Object.defineProperty(process, "platform", platform);
	volume.cluster = 64 * 1024;
	volume.reportedCluster = 64 * 1024;
	volume.probeSizes.length = 0;
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** Probes a new folder as Windows would. */
async function probeOnWindows() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-win-probe-")));
	tempDirs.push(dir);
	Object.defineProperty(process, "platform", { ...platform, value: "win32" });
	return await probeQuickImageCopy(dir);
}

describe("the Windows quick-copy probe", () => {
	test("on a 64 KiB-cluster ReFS volume, clones a probe that holds whole clusters and reports quick copies", async () => {
		const probe = await probeOnWindows();

		assert.equal(probe.supported, true);
		assert.ok(volume.probeSizes[0]! >= 2 * 64 * 1024, `probe of ${volume.probeSizes[0]} bytes`);
	});

	test("when the clone shares no cluster (a volume whose clusters are larger than it reports), reports no quick copy", async () => {
		volume.cluster = 1024 * 1024;
		volume.reportedCluster = 4096;

		const probe = await probeOnWindows();

		assert.equal(probe.supported, false);
	});
});
