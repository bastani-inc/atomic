import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	buildCompactBaseBlobFromLocalImage,
	isSnapshotError,
} from "../../packages/coding-agent/src/core/snapshots/index.js";

const reportedDigest = vi.hoisted(() => ({ value: undefined as string | undefined }));

vi.mock("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js")>();
	return {
		...real,
		loadNativeBlockdiff: () => {
			const binding = real.loadNativeBlockdiff();
			return {
				...binding,
				blockdiffCreate: async (options: Parameters<typeof binding.blockdiffCreate>[0]) => {
					const created = await binding.blockdiffCreate(options);
					return reportedDigest.value === undefined ? created : { ...created, bdiffSha256: reportedDigest.value };
				},
			};
		},
	};
});

const tempDirs: string[] = [];

afterEach(() => {
	reportedDigest.value = undefined;
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function makeImage(): { readonly imagePath: string; readonly workDir: string } {
	const dir = mkdtempSync(join(tmpdir(), "atomic-base-compact-"));
	tempDirs.push(dir);
	const imagePath = join(dir, "base.img");
	const image = Buffer.alloc(4 * 1024 * 1024);
	for (let i = 0; i < 256 * 1024; i += 1) {
		image[1024 * 1024 + i] = (i * 7) & 0xff;
	}
	writeFileSync(imagePath, image);
	const workDir = join(dir, "work");
	mkdirSync(workDir);
	return { imagePath, workDir };
}

describe("compact base object", () => {
	test("is not built when its compressed bytes do not match the digest of the diff it records", async () => {
		const { imagePath, workDir } = makeImage();
		const wrong = "2".repeat(64);
		reportedDigest.value = wrong;

		await assert.rejects(
			buildCompactBaseBlobFromLocalImage(imagePath, workDir, "zstd"),
			(error) =>
				isSnapshotError(error) &&
				error.code === "corrupt" &&
				error.message.startsWith(
					`The .bdiff file changed while it was being compressed (expected SHA-256 ${wrong}, read `,
				),
		);
		assert.deepEqual(
			readdirSync(workDir).filter((name) => name.endsWith(".zst") || name.endsWith(".tmp")),
			[],
		);
	});

	test("is built when the digest matches", async () => {
		const { imagePath, workDir } = makeImage();
		const compact = await buildCompactBaseBlobFromLocalImage(imagePath, workDir, "zstd");
		assert.equal(compact.compactEncoding, "bdiff+zstd");
		assert.match(compact.compactRawSha256, /^[0-9a-f]{64}$/);
	});
});
