import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import {
	manifestObjectKey,
	type SnapshotChainHead,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

function chainHead(generation: number): SnapshotChainHead {
	return {
		version: 1,
		generation,
		writerId: "writer",
		snapshotId: `snap-${generation}`,
		manifestKey: manifestObjectKey(`snap-${generation}`),
		manifestSha256: "0".repeat(64),
		baseFingerprint: "base-1",
		updatedAt: new Date(0).toISOString(),
	};
}

const chainId = "wt-0123456789abcdef01234567";

describe("local snapshot store chain head reads", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-head-read-"));
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	it("returns a head's bytes with that head's own version while other writes replace it", async () => {
		const store = new LocalSnapshotObjectStore(join(tempDir, "store"));
		// A version names one head; one that two heads happened to share (a reused file id, same size and time) proves nothing.
		const generationOfEtag = new Map<string, number>();
		const shared = new Set<string>();
		const record = (etag: string | undefined, generation: number) => {
			assert.ok(etag, "a local chain head has a version");
			if (generationOfEtag.has(etag)) shared.add(etag);
			generationOfEtag.set(etag, generation);
		};
		const first = await store.compareAndSwapHead(chainId, chainHead(1), { expectedHeadGeneration: 0 });
		record(first.etag, 1);

		const lastGeneration = 300;
		let writing = true;
		const writer = (async () => {
			try {
				for (let generation = 2; generation <= lastGeneration; generation++) {
					const swapped = await store.compareAndSwapHead(chainId, chainHead(generation), {
						expectedHeadGeneration: generation - 1,
					});
					record(swapped.etag, generation);
				}
			} finally {
				writing = false;
			}
		})();
		const reads: { readonly etag: string; readonly generation: number }[] = [];
		const readers = Array.from({ length: 4 }, async () => {
			while (writing) {
				const state = await store.getHead(chainId);
				if (state === undefined) continue;
				assert.ok(state.etag, "a local chain head has a version");
				reads.push({ etag: state.etag, generation: state.head.generation });
			}
		});
		await Promise.all([writer, ...readers]);

		assert.ok(reads.length > 0);
		const mismatched = reads.filter(
			({ etag, generation }) => !shared.has(etag) && generationOfEtag.get(etag) !== generation,
		);
		assert.deepEqual(
			mismatched,
			[],
			`${mismatched.length} of ${reads.length} reads paired a head with another version`,
		);
	});
});
