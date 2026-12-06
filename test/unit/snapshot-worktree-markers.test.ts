import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	chainMarkerPath,
	clearRestoreMarker,
	isSnapshotError,
	MOUNTS_INDEX_FILENAME,
	readChainMarker,
	readMountsIndex,
	readRestoreMarker,
	registerMountBinding,
	resolveWorktreeStateDir,
	restoreMarkerPath,
	type WorktreeChainMarker,
	type WorktreeRestoreMarker,
	worktreeIdForMountPoint,
	worktreeStateDir,
	writeChainMarker,
	writeRestoreMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	assertConfinedImagePath,
	clearPendingSaveMarker,
	isPathConfinedUnder,
	listingFieldsForMarker,
	pendingSaveMarkerPath,
	readPendingSaveMarker,
	recordedListingOf,
	sweepStalePidTempEntries,
	tempOwnerTag,
	writePendingSaveMarker,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";

const tempDirs: string[] = [];

/** A new temporary folder, by its real path: Atomic records worktrees by real path, and macOS links /var to /private/var. */
function makeTempDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-markers-")));
	tempDirs.push(dir);
	return dir;
}

/**
 * A worktree state folder inside a new private temporary folder. Markers are trusted only in private folders, and the
 * system temporary folder itself is shared (owned by root on Linux runners), so a state folder is never placed in it.
 */
function makeStateDir(): string {
	const stateDir = join(makeTempDir(), "state");
	mkdirSync(stateDir, { mode: 0o700 });
	return stateDir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function chainMarker(overrides: Partial<WorktreeChainMarker> = {}): WorktreeChainMarker {
	return {
		version: 2,
		worktreeId: ID_A,
		chain: "planner-1",
		storageUrl: "file:///store",
		generation: 3,
		snapshotId: "snap-1",
		manifestSha256: "a".repeat(64),
		baseId: "base-1",
		baseRawSha256: "b".repeat(64),
		imagePath: "/images/worktree.img",
		mountPoint: "/work/tree",
		imageFormat: "xfs-raw",
		imageBytes: 1024,
		updatedAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

const ID_A = `wt-${"a".repeat(24)}`;
const ID_B = `wt-${"b".repeat(24)}`;
const ID_C = `wt-${"c".repeat(24)}`;

function isCorrupt(message: string): (error: unknown) => boolean {
	return (error) =>
		isSnapshotError(error) && error.code === "corrupt" && error.retryable === false && error.message === message;
}

function writeRawFile(path: string, contents: string): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, contents);
}

describe("worktree mount bindings", () => {
	test("derives a short stable directory id from the normalized mount path", () => {
		const id = worktreeIdForMountPoint("/work/a/../tree");
		assert.match(id, /^wt-[0-9a-f]{24}$/u);
		assert.equal(id, worktreeIdForMountPoint("/work/tree"));
		assert.notEqual(id, worktreeIdForMountPoint("/work/other"));
	});

	test("reads an empty index when the file is missing, not JSON, another version, or not a map", async () => {
		const imageDir = makeTempDir();
		assert.deepEqual(await readMountsIndex(imageDir), {});

		const indexPath = join(imageDir, MOUNTS_INDEX_FILENAME);
		writeRawFile(indexPath, "{not json");
		assert.deepEqual(await readMountsIndex(imageDir), {});

		writeRawFile(indexPath, JSON.stringify({ version: 2, byMountPoint: { "/work/a": ID_A } }));
		assert.deepEqual(await readMountsIndex(imageDir), {});

		writeRawFile(indexPath, JSON.stringify({ version: 1, byMountPoint: ID_A }));
		assert.deepEqual(await readMountsIndex(imageDir), {});

		writeRawFile(indexPath, JSON.stringify({ version: 1 }));
		assert.deepEqual(await readMountsIndex(imageDir), {});

		writeRawFile(indexPath, JSON.stringify({ version: 1, byMountPoint: { "/work/a": ID_A } }));
		assert.deepEqual(await readMountsIndex(imageDir), { "/work/a": ID_A });
	});

	test("records bindings under the resolved path and keeps earlier bindings", async () => {
		const imageDir = makeTempDir();
		const mountA = join(imageDir, "mounts", "a");
		const mountB = join(imageDir, "mounts", "b");

		await registerMountBinding(imageDir, `${mountA}/../a`, ID_A);
		await registerMountBinding(imageDir, mountB, ID_B);

		assert.deepEqual(await readMountsIndex(imageDir), { [mountA]: ID_A, [mountB]: ID_B });
		const onDisk = JSON.parse(readFileSync(join(imageDir, MOUNTS_INDEX_FILENAME), "utf8")) as unknown;
		assert.deepEqual(onDisk, { version: 1, byMountPoint: { [mountA]: ID_A, [mountB]: ID_B } });

		const resolved = await resolveWorktreeStateDir(imageDir, mountA);
		const derivedA = worktreeIdForMountPoint(mountA);
		assert.deepEqual(resolved, { worktreeId: derivedA, stateDir: join(imageDir, derivedA) });

		await registerMountBinding(imageDir, mountA, ID_C);
		assert.equal((await readMountsIndex(imageDir))[mountA], ID_C);
		assert.equal((await resolveWorktreeStateDir(imageDir, mountA)).worktreeId, derivedA);
		assert.deepEqual(
			readdirSync(imageDir).filter((name) => name.endsWith(".tmp")),
			[],
		);
	});

	test("leaves the index file untouched when the binding is already recorded", async () => {
		const imageDir = makeTempDir();
		const mount = join(imageDir, "mnt");
		await registerMountBinding(imageDir, mount, ID_A);
		const before = statSync(join(imageDir, MOUNTS_INDEX_FILENAME), { bigint: true });

		await registerMountBinding(imageDir, mount, ID_A);

		const after = statSync(join(imageDir, MOUNTS_INDEX_FILENAME), { bigint: true });
		assert.equal(after.ino, before.ino);
		assert.equal(after.mtimeNs, before.mtimeNs);
	});

	test("refuses state directory names that are not worktree ids and ignores them in the index", async () => {
		const imageDir = makeTempDir();
		for (const bad of ["wt-first", "../escape", `wt-${"a".repeat(23)}`, `wt-${"A".repeat(24)}`, `${ID_A}/x`]) {
			assert.throws(() => worktreeStateDir(imageDir, bad), isCorrupt(`Invalid worktree state identifier "${bad}".`));
			await assert.rejects(
				registerMountBinding(imageDir, join(imageDir, "mnt"), bad),
				isCorrupt(`Invalid worktree state identifier "${bad}".`),
			);
		}
		assert.deepEqual(readdirSync(imageDir), []);

		const mount = join(imageDir, "mnt");
		writeRawFile(
			join(imageDir, MOUNTS_INDEX_FILENAME),
			JSON.stringify({ version: 1, byMountPoint: { [mount]: "../../etc", "/work/b": ID_B, "/work/c": 7 } }),
		);
		assert.deepEqual(await readMountsIndex(imageDir), { "/work/b": ID_B });
		assert.deepEqual(await resolveWorktreeStateDir(imageDir, mount), {
			worktreeId: worktreeIdForMountPoint(mount),
			stateDir: join(imageDir, worktreeIdForMountPoint(mount)),
		});
		assert.equal(worktreeStateDir(`${imageDir}/sub/..`, ID_A), join(imageDir, ID_A));
	});

	test("derives the state directory from the mount path even when the index names another one", async () => {
		const imageDir = makeTempDir();
		const mount = join(imageDir, "fresh");
		const resolved = await resolveWorktreeStateDir(imageDir, mount);
		const expectedId = worktreeIdForMountPoint(mount);
		assert.deepEqual(resolved, { worktreeId: expectedId, stateDir: worktreeStateDir(imageDir, expectedId) });
		assert.equal(resolved.stateDir, join(imageDir, expectedId));

		const other = join(imageDir, "other");
		writeRawFile(
			join(imageDir, MOUNTS_INDEX_FILENAME),
			JSON.stringify({ version: 1, byMountPoint: { [mount]: worktreeIdForMountPoint(other) } }),
		);
		assert.deepEqual(await resolveWorktreeStateDir(imageDir, `${mount}/.`), resolved);
	});
});

describe("worktree chain marker", () => {
	test("round-trips a marker written into a missing directory without leaving temporary files", async () => {
		const stateDir = join(makeTempDir(), "nested", "state");
		const marker = chainMarker();

		await writeChainMarker(stateDir, marker);

		assert.deepEqual(await readChainMarker(stateDir), marker);
		assert.deepEqual(readdirSync(stateDir), ["chain.json"]);
		assert.equal(chainMarkerPath(stateDir), join(stateDir, "chain.json"));
	});

	test("reports no marker when the file is absent", async () => {
		assert.equal(await readChainMarker(makeStateDir()), undefined);
	});

	test("ignores a marker with any required field missing or out of range", async () => {
		const stateDir = makeStateDir();
		const valid = chainMarker() as unknown as Record<string, unknown>;
		const variants: Record<string, unknown>[] = [
			{ ...valid, version: 1 },
			{ ...valid, chain: 7 },
			{ ...valid, generation: "3" },
			{ ...valid, generation: 1.5 },
			{ ...valid, generation: -1 },
			{ ...valid, generation: 2 ** 53 },
			{ ...valid, snapshotId: undefined },
			{ ...valid, baseId: null },
			{ ...valid, baseRawSha256: 5 },
			{ ...valid, baseRawSha256: "B".repeat(64) },
			{ ...valid, baseRawSha256: "b".repeat(63) },
			{ ...valid, manifestSha256: "not-a-digest" },
			{ ...valid, manifestSha256: undefined },
			{ ...valid, manifestSha256: 12 },
			{ ...valid, imagePath: false },
		];
		for (const variant of variants) {
			writeRawFile(chainMarkerPath(stateDir), JSON.stringify(variant));
			assert.equal(await readChainMarker(stateDir), undefined, JSON.stringify(variant));
		}

		writeRawFile(
			chainMarkerPath(stateDir),
			JSON.stringify({ ...valid, generation: 0, snapshotId: "", manifestSha256: "" }),
		);
		assert.equal((await readChainMarker(stateDir))?.generation, 0);
	});

	test("reports a marker file that cannot be parsed instead of treating it as missing", async () => {
		const stateDir = makeStateDir();
		writeRawFile(chainMarkerPath(stateDir), '{"version": 2,');
		await assert.rejects(readChainMarker(stateDir), SyntaxError);

		rmSync(chainMarkerPath(stateDir));
		mkdirSync(chainMarkerPath(stateDir));
		await assert.rejects(readChainMarker(stateDir), (error: NodeJS.ErrnoException) => error.code === "EISDIR");
	});
});

describe("the listing a chain marker records", () => {
	const fixedAt = { wallMs: 1_800_000_000_000, monotonicMs: 1000, bootId: "boot-a" };
	const recorded = { digest: "e".repeat(64), fixedAt };

	test("is the digest and moment a save recorded, and unknown when either is missing or not well formed", async () => {
		const stateDir = makeStateDir();
		const marker = chainMarker({ worktreeListingDigest: recorded.digest, worktreeListingFixedAt: fixedAt });
		assert.deepEqual(await recordedListingOf(stateDir, marker), recorded);
		const unknown: Partial<Record<string, unknown>>[] = [
			{ worktreeListingDigest: recorded.digest },
			{ worktreeListingDigest: recorded.digest, worktreeListingFixedAt: null },
			{ worktreeListingDigest: recorded.digest, worktreeListingFixedAt: { ...fixedAt, wallMs: "now" } },
			{ worktreeListingDigest: "E".repeat(64), worktreeListingFixedAt: fixedAt },
			{ worktreeListingDigest: 7, worktreeListingFixedAt: fixedAt },
			{ backgroundListing: null },
			{ backgroundListing: "mount-1" },
			{ backgroundListing: { snapshotId: "snap-1" } },
		];
		for (const fields of unknown) {
			const variant = { ...chainMarker(), ...fields } as unknown as WorktreeChainMarker;
			assert.equal(await recordedListingOf(stateDir, variant), undefined, JSON.stringify(fields));
		}
		assert.equal(await recordedListingOf(stateDir, undefined), undefined);
	});

	test("read in the background after a mount: awaited while it runs, then read back only for that mount and generation", async () => {
		const stateDir = makeStateDir();
		let finishRead: (listing: typeof recorded) => void = () => {};
		const read = new Promise<typeof recorded>((resolveRead) => {
			finishRead = resolveRead;
		});
		const fields = await listingFieldsForMarker(stateDir, "snap-1", read, { inBackground: true });
		const readId = fields.backgroundListing?.readId;
		assert.equal(typeof readId, "string");
		assert.deepEqual(fields, { backgroundListing: { snapshotId: "snap-1", readId } });
		const marker = chainMarker(fields);

		const whileReading = recordedListingOf(stateDir, marker);
		finishRead(recorded);
		assert.deepEqual(await whileReading, recorded);
		assert.deepEqual(await recordedListingOf(stateDir, marker), recorded);

		// Another process sees what the read left in the worktree's state folder.
		const file = JSON.parse(readFileSync(join(stateDir, `background-listing-${readId}.json`), "utf8"));
		assert.deepEqual(file, { version: 1, snapshotId: "snap-1", readId, ...recorded });

		// Only for the generation and the mount the marker names.
		assert.equal(await recordedListingOf(stateDir, chainMarker({ ...fields, snapshotId: "snap-2" })), undefined);
		assert.equal(
			await recordedListingOf(
				stateDir,
				chainMarker({
					backgroundListing: { snapshotId: "snap-1", readId: "00000000-0000-4000-8000-000000000000" },
				}),
			),
			undefined,
		);
		// A listing the marker records itself comes first.
		const saved = { digest: "f".repeat(64), fixedAt };
		assert.deepEqual(
			await recordedListingOf(
				stateDir,
				chainMarker({ ...fields, worktreeListingDigest: saved.digest, worktreeListingFixedAt: fixedAt }),
			),
			saved,
		);
	});

	test("a save stops a background read still running: nothing from that read is recorded, and a wait gets nothing", async () => {
		const stateDir = makeStateDir();
		let finishRead: (listing: typeof recorded) => void = () => {};
		const read = new Promise<typeof recorded>((resolveRead) => {
			finishRead = resolveRead;
		});
		let stopped = 0;
		const fields = await listingFieldsForMarker(stateDir, "snap-1", read, {
			inBackground: true,
			cancel: () => {
				stopped += 1;
			},
		});
		const marker = chainMarker(fields);
		const waiting = recordedListingOf(stateDir, marker);

		assert.equal(await recordedListingOf(stateDir, marker, { whileRead: "stop" }), undefined);
		assert.equal(stopped, 1);
		// The read ends after it was stopped: what it found is not kept.
		finishRead(recorded);
		assert.equal(await waiting, undefined);
		assert.equal(await recordedListingOf(stateDir, marker), undefined);
		assert.deepEqual(readdirSync(stateDir), []);
	});

	test("a read that lands after a newer one never replaces the newer one's listing", async () => {
		const stateDir = makeStateDir();
		let finishOlder: (listing: typeof recorded) => void = () => {};
		const older = new Promise<typeof recorded>((resolveRead) => {
			finishOlder = resolveRead;
		});
		const olderFields = await listingFieldsForMarker(stateDir, "snap-1", older, { inBackground: true });
		const newer = { digest: "f".repeat(64), fixedAt };
		const newerFields = await listingFieldsForMarker(stateDir, "snap-1", Promise.resolve(newer), {
			inBackground: true,
		});
		const marker = chainMarker(newerFields);
		assert.deepEqual(await recordedListingOf(stateDir, marker), newer);
		finishOlder(recorded);
		assert.deepEqual(await recordedListingOf(stateDir, chainMarker(olderFields)), recorded);
		assert.deepEqual(await recordedListingOf(stateDir, marker), newer, "the newer read's listing stays");
		// A newer read that never gets its marker written (a save that failed) leaves the current listing in place.
		await writeChainMarker(stateDir, marker);
		await listingFieldsForMarker(stateDir, "snap-2", new Promise(() => {}), { inBackground: true });
		assert.deepEqual(await recordedListingOf(stateDir, marker), newer);
		// Writing the marker that replaces it retires the replaced marker's listing.
		await writeChainMarker(
			stateDir,
			chainMarker({ snapshotId: "snap-2", worktreeListingDigest: newer.digest, worktreeListingFixedAt: fixedAt }),
		);
		const newerReadId = newerFields.backgroundListing?.readId;
		assert.equal(existsSync(join(stateDir, `background-listing-${newerReadId}.json`)), false);
	});

	test("a read whose marker was replaced before it ended leaves no file behind", async () => {
		const stateDir = makeStateDir();
		let finishRead: (listing: typeof recorded) => void = () => {};
		const read = new Promise<typeof recorded>((resolveRead) => {
			finishRead = resolveRead;
		});
		const fields = await listingFieldsForMarker(stateDir, "snap-1", read, { inBackground: true });
		await writeChainMarker(stateDir, chainMarker(fields));
		await writeChainMarker(
			stateDir,
			chainMarker({ snapshotId: "snap-2", worktreeListingDigest: recorded.digest, worktreeListingFixedAt: fixedAt }),
		);
		finishRead(recorded);
		assert.equal(await recordedListingOf(stateDir, chainMarker(fields)), undefined);
		assert.deepEqual(
			readdirSync(stateDir).filter((name) => name.startsWith("background-listing-")),
			[],
		);
	});

	test("a listing another process's read left long after its marker was replaced goes with a later marker", async () => {
		const stateDir = makeStateDir();
		// What a read in another process wrote after a newer marker had replaced the one that named it.
		const late = join(stateDir, "background-listing-11111111-1111-4111-8111-111111111111.json");
		writeFileSync(late, JSON.stringify({ version: 1 }));
		const fields = await listingFieldsForMarker(stateDir, "snap-3", Promise.resolve(recorded), {
			inBackground: true,
		});
		const marker = chainMarker({ ...fields, snapshotId: "snap-3" });
		await writeChainMarker(stateDir, marker);
		assert.ok(existsSync(late), "a recent file may belong to a marker about to be written");
		const anHourAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
		utimesSync(late, anHourAgo, anHourAgo);
		await writeChainMarker(stateDir, marker);
		assert.equal(existsSync(late), false);
		assert.deepEqual(await recordedListingOf(stateDir, marker), recorded);

		// A save's pending marker, which a restart adopts, keeps the listing it names however old it is.
		const pendingFields = await listingFieldsForMarker(stateDir, "snap-4", Promise.resolve(recorded), {
			inBackground: true,
		});
		const pendingMarker = chainMarker({ ...pendingFields, snapshotId: "snap-4" });
		await recordedListingOf(stateDir, pendingMarker);
		await writePendingSaveMarker(stateDir, pendingMarker);
		const pendingFile = join(stateDir, `background-listing-${pendingFields.backgroundListing?.readId}.json`);
		utimesSync(pendingFile, anHourAgo, anHourAgo);
		await writeChainMarker(stateDir, marker);
		assert.ok(existsSync(pendingFile));
		assert.deepEqual(await recordedListingOf(stateDir, pendingMarker), recorded);
	});

	test("a listing the replaced chain marker and the pending marker both name stays until neither does", async () => {
		const stateDir = makeStateDir();
		// A save that stopped after writing the chain marker and before clearing its pending marker: both name its listing.
		const fields = await listingFieldsForMarker(stateDir, "snap-5", Promise.resolve(recorded), {
			inBackground: true,
		});
		const interrupted = chainMarker({ ...fields, snapshotId: "snap-5" });
		await recordedListingOf(stateDir, interrupted);
		await writePendingSaveMarker(stateDir, interrupted);
		await writeChainMarker(stateDir, interrupted);
		const file = join(stateDir, `background-listing-${fields.backgroundListing?.readId}.json`);
		assert.ok(existsSync(file));

		// A marker for another generation replaces the chain marker while the pending marker still names the listing.
		const replacement = chainMarker({ snapshotId: "" });
		await writeChainMarker(stateDir, replacement);
		assert.ok(existsSync(file), "the pending marker still names it");
		assert.deepEqual(await recordedListingOf(stateDir, interrupted), recorded);

		// Once nothing names it, a later write's sweep removes it.
		await clearPendingSaveMarker(stateDir);
		const anHourAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
		utimesSync(file, anHourAgo, anHourAgo);
		await writeChainMarker(stateDir, replacement);
		assert.equal(existsSync(file), false);
	});

	test("no listing is removed while a marker that may name it can't be read", async () => {
		const stateDir = makeStateDir();
		const fields = await listingFieldsForMarker(stateDir, "snap-6", Promise.resolve(recorded), {
			inBackground: true,
		});
		const named = chainMarker({ ...fields, snapshotId: "snap-6" });
		await recordedListingOf(stateDir, named);
		await writeChainMarker(stateDir, named);
		const file = join(stateDir, `background-listing-${fields.backgroundListing?.readId}.json`);

		// A pending marker that isn't one Atomic would adopt (here an older version) may still name the listing.
		writeFileSync(pendingSaveMarkerPath(stateDir), JSON.stringify({ ...named, version: 1 }));
		await writeChainMarker(stateDir, chainMarker({ snapshotId: "" }));
		assert.ok(existsSync(file), "the malformed pending marker still names it");

		// One that can't be parsed at all: nothing is removed, not even an old file nothing else names.
		const orphan = join(stateDir, "background-listing-22222222-2222-4222-8222-222222222222.json");
		writeFileSync(orphan, JSON.stringify({ version: 1 }));
		const anHourAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
		utimesSync(orphan, anHourAgo, anHourAgo);
		writeFileSync(pendingSaveMarkerPath(stateDir), "{ half a marker");
		await writeChainMarker(stateDir, chainMarker({ snapshotId: "" }));
		assert.ok(existsSync(file));
		assert.ok(existsSync(orphan));

		await clearPendingSaveMarker(stateDir);
		await writeChainMarker(stateDir, chainMarker({ snapshotId: "" }));
		assert.equal(existsSync(orphan), false);
	});

	test("an old file that only looks like a listing, named with no read ID Atomic writes, is never removed", async () => {
		const stateDir = makeStateDir();
		const lookalike = join(stateDir, "background-listing-not-a-read-id.json");
		writeFileSync(lookalike, JSON.stringify({ version: 1 }));
		const anHourAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
		utimesSync(lookalike, anHourAgo, anHourAgo);
		await writeChainMarker(stateDir, chainMarker());
		await writeChainMarker(stateDir, chainMarker({ snapshotId: "snap-2" }));
		assert.ok(existsSync(lookalike));
	});

	test("a pending marker that names no listing (null) lets old listings go; one whose read ID isn't text keeps them all", async () => {
		const stateDir = makeStateDir();
		const orphan = join(stateDir, "background-listing-33333333-3333-4333-8333-333333333333.json");
		const anHourAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
		const leaveOrphan = () => {
			writeFileSync(orphan, JSON.stringify({ version: 1 }));
			utimesSync(orphan, anHourAgo, anHourAgo);
		};

		// A read ID that isn't text may still be a listing's: nothing is removed.
		leaveOrphan();
		writeFileSync(
			pendingSaveMarkerPath(stateDir),
			JSON.stringify({ ...chainMarker(), backgroundListing: { readId: 42 } }),
		);
		await writeChainMarker(stateDir, chainMarker());
		assert.ok(existsSync(orphan));

		// No listing at all: the old file nothing names goes.
		writeFileSync(pendingSaveMarkerPath(stateDir), JSON.stringify({ ...chainMarker(), backgroundListing: null }));
		await writeChainMarker(stateDir, chainMarker());
		assert.equal(existsSync(orphan), false);
	});

	test("a background read that finds nothing to record leaves the listing unknown", async () => {
		const stateDir = makeStateDir();
		const fields = await listingFieldsForMarker(stateDir, "snap-1", Promise.resolve(undefined), {
			inBackground: true,
		});
		assert.equal(await recordedListingOf(stateDir, chainMarker(fields)), undefined);
		assert.deepEqual(readdirSync(stateDir), []);
		const failed = await listingFieldsForMarker(stateDir, "snap-1", Promise.reject(new Error("read failed")), {
			inBackground: true,
		});
		assert.equal(await recordedListingOf(stateDir, chainMarker(failed)), undefined);
	});

	test("read before the mount finished: the marker records it directly", async () => {
		const stateDir = makeStateDir();
		assert.deepEqual(
			await listingFieldsForMarker(stateDir, "snap-1", Promise.resolve(recorded), { inBackground: false }),
			{
				worktreeListingDigest: recorded.digest,
				worktreeListingFixedAt: fixedAt,
			},
		);
		assert.deepEqual(
			await listingFieldsForMarker(stateDir, "snap-1", Promise.resolve(undefined), { inBackground: false }),
			{},
		);
	});
});

describe("interrupted restore marker", () => {
	const restoreMarker: WorktreeRestoreMarker = {
		version: 2,
		chain: "planner-1",
		snapshotId: "snap-9",
		generation: 4,
		startedAt: "2026-02-02T00:00:00.000Z",
	};
	const unknownRestore: WorktreeRestoreMarker = {
		version: 2,
		chain: "",
		snapshotId: "",
		generation: 0,
		startedAt: new Date(0).toISOString(),
	};

	test("round-trips and clears the marker, and clearing twice is harmless", async () => {
		const stateDir = join(makeTempDir(), "state");
		assert.equal(await readRestoreMarker(stateDir), undefined);

		await writeRestoreMarker(stateDir, restoreMarker);
		assert.deepEqual(await readRestoreMarker(stateDir), restoreMarker);

		await clearRestoreMarker(stateDir);
		assert.equal(await readRestoreMarker(stateDir), undefined);
		await clearRestoreMarker(stateDir);
		assert.equal(await readRestoreMarker(stateDir), undefined);
	});

	test("still reports an unfinished restore when the marker has an unexpected shape", async () => {
		const stateDir = makeStateDir();
		const valid = restoreMarker as unknown as Record<string, unknown>;
		for (const variant of [
			{ ...valid, version: 1 },
			{ ...valid, chain: 1 },
			{ ...valid, snapshotId: null },
			{ ...valid, generation: "4" },
			{},
		]) {
			writeRawFile(restoreMarkerPath(stateDir), JSON.stringify(variant));
			assert.deepEqual(await readRestoreMarker(stateDir), unknownRestore, JSON.stringify(variant));
		}
	});

	test("reports a restore marker that cannot be read instead of treating it as finished", async () => {
		const stateDir = makeStateDir();
		writeRawFile(restoreMarkerPath(stateDir), "{");
		await assert.rejects(readRestoreMarker(stateDir), SyntaxError);
	});

	test("refuses to clear a restore marker path that is not a file", async () => {
		const stateDir = makeStateDir();
		mkdirSync(restoreMarkerPath(stateDir), { recursive: true });
		await assert.rejects(clearRestoreMarker(stateDir), (error: NodeJS.ErrnoException) => error.code !== "ENOENT");
		assert.ok(statSync(restoreMarkerPath(stateDir)).isDirectory());
	});
});

describe("stored image path confinement", () => {
	test("accepts only paths strictly inside the image directory", () => {
		const root = join(tmpdir(), "images-root");
		assert.equal(isPathConfinedUnder(root, join(root, "wt", "worktree.img")), true);
		assert.equal(isPathConfinedUnder(root, join(root, "worktree.img")), true);
		assert.equal(isPathConfinedUnder(root, root), false);
		assert.equal(isPathConfinedUnder(root, join(root, "..", "elsewhere.img")), false);
		assert.equal(isPathConfinedUnder(root, join(root, "..", "images-root-sibling", "x.img")), false);
		assert.equal(isPathConfinedUnder(root, join(tmpdir(), "other", "x.img")), false);
	});

	test("refuses a stored image path outside the image directory", async () => {
		const base = makeTempDir();
		const root = join(base, "images");
		const outside = join(base, "outside");
		mkdirSync(join(root, ID_A), { recursive: true });
		mkdirSync(outside, { recursive: true });

		const inside = join(root, ID_A, "worktree.img");
		assert.equal(await assertConfinedImagePath(root, inside), inside);
		assert.equal(await assertConfinedImagePath(`${root}/`, `${root}/${ID_A}/../${ID_A}/worktree.img`), inside);
		assert.equal(
			await assertConfinedImagePath(root, join(root, "not-yet", "worktree.img")),
			join(root, "not-yet", "worktree.img"),
		);

		const escaping = join(root, "..", "outside", "worktree.img");
		await assert.rejects(
			assertConfinedImagePath(root, escaping),
			isCorrupt(`Stored worktree image path "${escaping}" escapes snapshot image directory "${root}".`),
		);
		await assert.rejects(
			assertConfinedImagePath(root, root),
			isCorrupt(`Stored worktree image path "${root}" escapes snapshot image directory "${root}".`),
		);
	});

	test("accepts a confined path even before the image directory exists", async () => {
		const root = join(makeTempDir(), "not-created-yet");
		const candidate = join(root, ID_A, "worktree.img");
		assert.equal(await assertConfinedImagePath(root, candidate), candidate);
	});

	test.skipIf(process.platform === "win32")(
		"refuses a stored image path reached through a symlink or that is one",
		async () => {
			const base = makeTempDir();
			const root = join(base, "images");
			const outside = join(base, "outside");
			mkdirSync(join(root, ID_A), { recursive: true });
			mkdirSync(outside, { recursive: true });

			symlinkSync(outside, join(root, "linked"));
			const throughLink = join(root, "linked", "worktree.img");
			await assert.rejects(
				assertConfinedImagePath(root, throughLink),
				isCorrupt(`Stored worktree image directory "${join(root, "linked")}" resolves outside "${root}".`),
			);

			writeFileSync(join(outside, "target.img"), "x");
			symlinkSync(join(outside, "target.img"), join(root, ID_A, "link.img"));
			await assert.rejects(
				assertConfinedImagePath(root, join(root, ID_A, "link.img")),
				isCorrupt(`Stored worktree image path "${join(root, ID_A, "link.img")}" must not be a symbolic link.`),
			);

			symlinkSync(join(root, ID_A), join(root, "alias"));
			assert.equal(
				await assertConfinedImagePath(root, join(root, "alias", "worktree.img")),
				join(root, "alias", "worktree.img"),
			);
		},
	);

	test.skipIf(process.platform === "win32")(
		"accepts an image directory that is itself reached through a symlink",
		async () => {
			const base = makeTempDir();
			const real = join(base, "real-images");
			mkdirSync(join(real, ID_A), { recursive: true });
			symlinkSync(real, join(base, "images"));
			const candidate = join(base, "images", ID_A, "worktree.img");
			assert.equal(await assertConfinedImagePath(join(base, "images"), candidate), candidate);
			assert.equal(
				await assertConfinedImagePath(join(base, "images"), join(base, "images", "worktree.img")),
				join(base, "images", "worktree.img"),
			);
		},
	);
});

describe("save in progress marker", () => {
	const pending = (overrides: Partial<WorktreeChainMarker> = {}): WorktreeChainMarker =>
		chainMarker({ generation: 4, snapshotId: "snap-4", ...overrides });

	test("round-trips, clears and tolerates clearing twice", async () => {
		const stateDir = join(makeTempDir(), "state");
		assert.equal(await readPendingSaveMarker(stateDir), undefined);
		await writePendingSaveMarker(stateDir, pending());
		assert.deepEqual(await readPendingSaveMarker(stateDir), pending());
		assert.equal(pendingSaveMarkerPath(stateDir), join(stateDir, "pending-save.json"));
		await clearPendingSaveMarker(stateDir);
		assert.equal(await readPendingSaveMarker(stateDir), undefined);
		await clearPendingSaveMarker(stateDir);
	});

	test("ignores a marker that does not describe a committed generation", async () => {
		const stateDir = makeStateDir();
		const valid = pending() as unknown as Record<string, unknown>;
		for (const variant of [
			{ ...valid, version: 1 },
			{ ...valid, chain: 2 },
			{ ...valid, generation: 0 },
			{ ...valid, generation: 1.5 },
			{ ...valid, generation: "4" },
			{ ...valid, snapshotId: "" },
			{ ...valid, snapshotId: 4 },
			{ ...valid, manifestSha256: "" },
			{ ...valid, manifestSha256: "A".repeat(64) },
			{ ...valid, baseId: null },
			{ ...valid, baseRawSha256: "short" },
			{ ...valid, imagePath: 1 },
		]) {
			writeRawFile(pendingSaveMarkerPath(stateDir), JSON.stringify(variant));
			assert.equal(await readPendingSaveMarker(stateDir), undefined, JSON.stringify(variant));
		}
		writeRawFile(pendingSaveMarkerPath(stateDir), "{ torn");
		assert.equal(await readPendingSaveMarker(stateDir), undefined);
		writeRawFile(pendingSaveMarkerPath(stateDir), JSON.stringify({ ...valid, generation: 1 }));
		assert.equal((await readPendingSaveMarker(stateDir))?.generation, 1);
	});

	test("refuses to clear a marker path that is not a file", async () => {
		const stateDir = makeStateDir();
		mkdirSync(pendingSaveMarkerPath(stateDir), { recursive: true });
		await assert.rejects(clearPendingSaveMarker(stateDir), (error: NodeJS.ErrnoException) => error.code !== "ENOENT");
	});
});

describe("stale temporary entries", () => {
	test("removes entries left by processes that have exited and keeps live and unrelated ones", async () => {
		const dir = makeTempDir();
		const dead = 2 ** 22 + 12345;
		const tag = await tempOwnerTag();
		assert.match(tag, /^[0-9a-f]{8}$/u);
		const names = [
			`save-${dead}-${tag}-abc`,
			`save-${process.pid}-${tag}-def`,
			"save-notapid-ghi",
			"save-123",
			`wake-${dead}-${tag}-xyz`,
			"unrelated",
		];
		for (const name of names) mkdirSync(join(dir, name));
		writeFileSync(join(dir, `save-${dead}-${tag}-abc`, "partial.bdiff"), "x");
		writeFileSync(join(dir, `save-${dead}-${tag}-file.tmp`), "x");

		await sweepStalePidTempEntries(dir, "save-");

		assert.deepEqual(
			readdirSync(dir).sort(),
			[
				`save-${process.pid}-${tag}-def`,
				"save-123",
				"save-notapid-ghi",
				"unrelated",
				`wake-${dead}-${tag}-xyz`,
			].sort(),
		);
		await sweepStalePidTempEntries(join(dir, "missing"), "save-");
	});

	test("removes a listing folder a killed process left only once nothing is attached in it", async () => {
		const dir = makeTempDir();
		const dead = 2 ** 22 + 12345;
		const tag = await tempOwnerTag();
		const detached = join(dir, `.atomic-listing-${dead}-${tag}-aaaaaa`);
		const attached = join(dir, `.atomic-listing-${dead}-${tag}-bbbbbb`);
		const live = join(dir, `.atomic-listing-${process.pid}-${tag}-cccccc`);
		for (const staging of [detached, attached, live]) {
			// Private, as `mkdtemp` makes it.
			mkdirSync(join(staging, "mnt"), { recursive: true, mode: 0o700 });
			writeFileSync(join(staging, "copy.img"), "copy");
		}
		// What a volume still attached at `mnt` shows: a folder that can't be removed.
		writeFileSync(join(attached, "mnt", "README.md"), "attached");
		const reclaimed: string[] = [];

		await sweepStalePidTempEntries(dir, ".atomic-listing-", {
			reclaimStaleAttach: async (staging) => {
				reclaimed.push(staging);
			},
		});

		assert.deepEqual(reclaimed.sort(), [attached, detached].sort());
		assert.equal(existsSync(detached), false);
		assert.deepEqual(readdirSync(attached).sort(), ["copy.img", "mnt"]);
		assert.deepEqual(readdirSync(live).sort(), ["copy.img", "mnt"]);
	});

	test("removes a log-cleaning folder a killed process left once nothing is mounted in it, and keeps the record of one still mounted", async () => {
		const dir = makeTempDir();
		const dead = 2 ** 22 + 12345;
		const tag = await tempOwnerTag();
		const unmounted = join(dir, `.atomic-logclean-${dead}-${tag}-aaaaaa`);
		const noMountFolder = join(dir, `.atomic-logclean-${dead}-${tag}-bbbbbb`);
		const mounted = join(dir, `.atomic-logclean-${dead}-${tag}-cccccc`);
		for (const staging of [unmounted, noMountFolder, mounted]) {
			// Private, as `mkdtemp` makes it, with the record of the copy it mounts.
			mkdirSync(staging, { mode: 0o700 });
			writeFileSync(join(staging, "image"), "/images/.atomic-clone-1.img");
		}
		mkdirSync(join(unmounted, "mnt"), { mode: 0o700 });
		// What a copy still mounted at `mnt` shows: a folder that can't be removed.
		mkdirSync(join(mounted, "mnt"), { mode: 0o700 });
		writeFileSync(join(mounted, "mnt", "README.md"), "mounted");
		const reclaimed: string[] = [];

		await sweepStalePidTempEntries(dir, ".atomic-logclean-", {
			reclaimStaleAttach: async (staging) => {
				reclaimed.push(staging);
			},
		});

		assert.deepEqual(reclaimed.sort(), [mounted, noMountFolder, unmounted].sort());
		assert.deepEqual(readdirSync(dir), [`.atomic-logclean-${dead}-${tag}-cccccc`]);
		assert.deepEqual(readdirSync(mounted).sort(), ["image", "mnt"]);
	});

	test.skipIf(process.platform === "win32")(
		"never enters a listing folder that is a link, a file, or a folder other accounts can change",
		async () => {
			const dir = makeTempDir();
			const elsewhere = makeTempDir();
			const dead = 2 ** 22 + 12345;
			const tag = await tempOwnerTag();
			// A link to another folder that holds what a listing folder would.
			mkdirSync(join(elsewhere, "mnt"), { mode: 0o700 });
			writeFileSync(join(elsewhere, "copy.img"), "not ours to remove");
			const link = join(dir, `.atomic-listing-${dead}-${tag}-link`);
			symlinkSync(elsewhere, link);
			// A folder others can write to: anyone could have put a link in it.
			const open = join(dir, `.atomic-listing-${dead}-${tag}-open`);
			mkdirSync(join(open, "mnt"), { recursive: true });
			chmodSync(open, 0o777);
			writeFileSync(join(open, "copy.img"), "copy");
			const file = join(dir, `.atomic-listing-${dead}-${tag}-file`);
			writeFileSync(file, "a file, not a folder");
			const reclaimed: string[] = [];

			await sweepStalePidTempEntries(dir, ".atomic-listing-", {
				reclaimStaleAttach: async (staging) => {
					reclaimed.push(staging);
				},
			});

			assert.deepEqual(reclaimed, []);
			assert.deepEqual(readdirSync(elsewhere).sort(), ["copy.img", "mnt"]);
			assert.ok(existsSync(link));
			assert.deepEqual(readdirSync(open).sort(), ["copy.img", "mnt"]);
			assert.ok(existsSync(file));
		},
	);

	test("keeps entries another machine or process ID space made, whatever their process ID is here", async () => {
		const dir = makeTempDir();
		const dead = 2 ** 22 + 12345;
		const tag = await tempOwnerTag();
		const foreign = tag === "00000000" ? "11111111" : "00000000";
		const names = [`save-${dead}-${foreign}-abc`, `save-${dead}-abc`, `save-${dead}-${tag}-abc`];
		for (const name of names) mkdirSync(join(dir, name));

		await sweepStalePidTempEntries(dir, "save-");

		assert.deepEqual(readdirSync(dir).sort(), [`save-${dead}-${foreign}-abc`, `save-${dead}-abc`].sort());
	});

	test.skipIf(process.platform === "win32")(
		"keeps entries of a live process that belongs to someone else",
		async () => {
			const dir = makeTempDir();
			const tag = await tempOwnerTag();
			mkdirSync(join(dir, `save-1-${tag}-root`));
			await sweepStalePidTempEntries(dir, "save-");
			assert.deepEqual(readdirSync(dir), [`save-1-${tag}-root`]);
			mkdirSync(join(dir, `save-0-${tag}-zero`));
			await sweepStalePidTempEntries(dir, "save-");
			assert.deepEqual(readdirSync(dir), [`save-1-${tag}-root`]);
		},
	);
});
