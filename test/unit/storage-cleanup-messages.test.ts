import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
	describePostgresCleanup,
	describeSqliteCleanup,
	type describeUnsafeFolder,
	durationRange,
	onlineProgressMessage,
	rewriteProgressMessage,
	rewriteStartMessage,
} from "../../packages/coding-agent/src/cli/storage-command.js";
import type {
	PostgresCleanup,
	SqliteCleanup,
	SqliteCleanupOutcome,
} from "../../packages/coding-agent/src/core/storage/storage-cleanup.js";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const path = "/home/you/.atomic/workflows/journal.sqlite";
const storage = `SQLite ${path}`;

/** What `atomic storage cleanup` prints for `outcome`, with no removal steps. */
function described(outcome: SqliteCleanupOutcome, dryRun = false) {
	const { report, diagnostics, exitCode } = describeSqliteCleanup(
		{ steps: [], ...outcome } as SqliteCleanup,
		path,
		storage,
		dryRun,
	);
	return { report, diagnostics, exitCode };
}

const cleaned = {
	kind: "cleaned",
	method: "rewrite",
	beforeBytes: 45 * GIB,
	afterBytes: 30 * GIB,
	pendingBytes: 0,
	remainingBytes: 0,
	rowOrderReset: false,
} as const;

describe("how long a one-time rewrite may take", () => {
	test("reads as one figure, a range of minutes, or a range of hours", () => {
		assert.deepEqual(
			[
				{ fastestSeconds: 30, slowestSeconds: 59 },
				{ fastestSeconds: 60, slowestSeconds: 60 },
				{ fastestSeconds: 61, slowestSeconds: 119 },
				{ fastestSeconds: 600, slowestSeconds: 1200 },
				{ fastestSeconds: 5, slowestSeconds: 90 * 60 - 1 },
				{ fastestSeconds: 5, slowestSeconds: 90 * 60 },
				{ fastestSeconds: 2700, slowestSeconds: 5400 },
				{ fastestSeconds: 4000, slowestSeconds: 5400 },
			].map(durationRange),
			[
				"under a minute",
				"about 1 minute",
				"about 2 minutes",
				"10 to 20 minutes, depending on the disk",
				"1 to 90 minutes, depending on the disk",
				"1 to 2 hours, depending on the disk",
				"1 to 2 hours, depending on the disk",
				"about 2 hours",
			],
		);
	});

	test("is said before the rewrite starts and in each progress line", () => {
		const duration = { fastestSeconds: 709, slowestSeconds: 1418 };
		assert.equal(
			rewriteStartMessage(path, { liveBytes: 27.7 * GIB, freeBytes: 15.1 * GIB, duration }),
			"This is a one-time step: atomic rewrites /home/you/.atomic/workflows/journal.sqlite (27.7 GB of data) without its 15.1 GB of free space, and sets it up so that later cleanups run while sessions keep it open. It may take 12 to 24 minutes, depending on the disk; atomic can't open the store until it finishes. Stopped early, the store stays as it was.",
		);
		assert.equal(
			rewriteProgressMessage(path, 1, duration),
			"Still rewriting /home/you/.atomic/workflows/journal.sqlite: 1 minute so far (estimated: 12 to 24 minutes, depending on the disk).",
		);
		assert.equal(
			rewriteProgressMessage(path, 3, duration),
			"Still rewriting /home/you/.atomic/workflows/journal.sqlite: 3 minutes so far (estimated: 12 to 24 minutes, depending on the disk).",
		);
	});

	test("online steps say how much of the free space they returned", () => {
		assert.deepEqual(
			[onlineProgressMessage(250, 1000), onlineProgressMessage(999, 1000), onlineProgressMessage(0, 0)],
			[
				"Returned 25% of the free space so far.",
				"Returned 99% of the free space so far.",
				"Returned 0% of the free space so far.",
			],
		);
	});
});

describe("what a dry run of a SQLite store says", () => {
	test("for a store with nothing to free, a store in incremental mode, and a store that needs the rewrite", () => {
		assert.deepEqual(
			described(
				{ kind: "planned", method: "none", freeBytes: 0, liveBytes: GIB, processes: [], shortfall: [] },
				true,
			),
			{
				report: [
					"/home/you/.atomic/workflows/journal.sqlite has no free space to return to the disk.",
					"This operation would free approximately 0 B of disk space.",
				],
				diagnostics: [],
				exitCode: 0,
			},
		);
		assert.deepEqual(
			described(
				{ kind: "planned", method: "online", freeBytes: 1.5 * GIB, liveBytes: GIB, processes: [], shortfall: [] },
				true,
			).report,
			[
				"Would return the 1.5 GB of free space inside /home/you/.atomic/workflows/journal.sqlite to the disk, in small steps while sessions keep it open.",
				"This operation would free approximately 1.5 GB of disk space.",
			],
		);
		assert.deepEqual(
			described(
				{
					kind: "planned",
					method: "rewrite",
					freeBytes: 15.1 * GIB,
					liveBytes: 27.7 * GIB,
					duration: { fastestSeconds: 709, slowestSeconds: 1418 },
					processes: [],
					shortfall: [],
				},
				true,
			).report,
			[
				"Would rewrite /home/you/.atomic/workflows/journal.sqlite once (SQLite VACUUM): it keeps 27.7 GB of data and 15.1 GB of free space. This one-time step also sets it up so that later cleanups run while sessions keep it open. It may take 12 to 24 minutes, depending on the disk, and atomic can't open the store until it finishes.",
				"This operation would free approximately 15.1 GB of disk space.",
			],
		);
	});

	test("names the processes and the disks that would refuse the rewrite now", () => {
		const { report } = described(
			{
				kind: "planned",
				method: "rewrite",
				freeBytes: 2 * GIB,
				liveBytes: 10 * GIB,
				duration: { fastestSeconds: 256, slowestSeconds: 512 },
				processes: [4242, 4343],
				shortfall: [
					{ role: "store", directory: "/home/you/.atomic/workflows", needBytes: 11 * GIB, freeBytes: 3 * GIB },
					{ role: "temporary", directory: "/var/tmp", needBytes: 11 * GIB, freeBytes: 512 * MIB },
				],
			},
			true,
		);
		assert.equal(report[1], "Once it can run, this operation would free approximately 2 GB of disk space.");
		assert.deepEqual(report.slice(2), [
			"It would be refused now: 2 other atomic processes have it open (pids 4242, 4343); one session can run as more than one process. Quit those sessions and stop other atomic commands that use the store first.",
			"It would be refused now: it needs 11 GB free in /home/you/.atomic/workflows, which has 3 GB.",
			"It would be refused now: it needs 11 GB free in /var/tmp, the temporary directory SQLite builds the new file in, which has 512 MB.",
		]);
	});

	test("lists what the removal steps would remove, and what they removed", () => {
		const steps = [{ label: "tool outputs older than 90 days", count: 1234, bytes: 1536 }];
		const planned = describeSqliteCleanup(
			{ steps, kind: "planned", method: "none", freeBytes: 0, liveBytes: 0, processes: [], shortfall: [] },
			path,
			storage,
			true,
		);
		assert.equal(planned.report[0], "Would remove 1,234 tool outputs older than 90 days (about 1.5 KB).");
		const done = describeSqliteCleanup(
			{ steps: [{ label: "tool outputs", count: 1 }], ...cleaned },
			path,
			storage,
			false,
		);
		assert.equal(done.report[0], "Removed 1 tool outputs.");
	});
});

describe("what a refused cleanup of a SQLite store says, exiting 3", () => {
	const refusal = (outcome: SqliteCleanupOutcome) => {
		const result = described(outcome);
		assert.equal(result.exitCode, 3);
		assert.deepEqual(result.report, []);
		return result.diagnostics;
	};

	test("names the other processes that have the store open", () => {
		assert.deepEqual(
			[[], [4242], [4242, 4343]].map((processes) => refusal({ kind: "in-use", processes })[0]),
			[
				"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: another atomic process has it open. Its first cleanup rewrites the store once and needs it to itself: quit those atomic sessions and stop other atomic commands that use the store, then run the same command again.",
				"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: another atomic process has it open (pid 4242). Its first cleanup rewrites the store once and needs it to itself: quit those atomic sessions and stop other atomic commands that use the store, then run the same command again.",
				"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: 2 other atomic processes have it open (pids 4242, 4343); one session can run as more than one process. Its first cleanup rewrites the store once and needs it to itself: quit those atomic sessions and stop other atomic commands that use the store, then run the same command again.",
			],
		);
	});

	test("says why the disk can't take the rewrite, and where to make room", () => {
		const need = (role: "store" | "temporary" | "both", directory: string) => ({
			role,
			directory,
			needBytes: 2 * GIB,
			freeBytes: GIB,
		});
		assert.deepEqual(
			[
				refusal({ kind: "disk-short", shortfall: [need("store", "/data")] }),
				refusal({ kind: "disk-short", shortfall: [need("temporary", "/var/tmp")] }),
				refusal({ kind: "disk-short", shortfall: [need("both", "/home/you/.atomic/workflows")] }),
			],
			[
				[
					"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: it needs 2 GB free in /data, which has 1 GB. Free some space there, then run the same command again.",
				],
				[
					"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: it needs 2 GB free in /var/tmp, the temporary directory SQLite builds the new file in, which has 1 GB. Free some space there, or set SQLITE_TMPDIR to a directory on a disk with more room, then run the same command again.",
				],
				[
					"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: it needs 2 GB free in /home/you/.atomic/workflows, which holds both the store and SQLite's temporary directory, which has 1 GB. Free some space there, or set SQLITE_TMPDIR to a directory on a disk with more room, then run the same command again.",
				],
			],
		);
	});

	test("for a system without file locks, a link that changed, and another writer", () => {
		assert.deepEqual(
			[refusal({ kind: "unknown-use" }), refusal({ kind: "changed" }), refusal({ kind: "busy" })],
			[
				[
					"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: atomic cannot tell on this system whether another process has it open. Its first cleanup rewrites the store once and needs the file locks atomic uses to keep other processes out meanwhile, and this system does not provide them.",
				],
				[
					"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: /home/you/.atomic/workflows/journal.sqlite led to a different file once atomic had locked the store. Run the same command again.",
				],
				[
					"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: another process is writing to it. Run the same command again when no other process uses it.",
				],
			],
		);
	});
});

describe("the advice for a disk too small for the rewrite", () => {
	test("names SQLITE_TMPDIR when any short directory is SQLite's temporary one, even beside the store's", () => {
		const { diagnostics } = described({
			kind: "disk-short",
			shortfall: [
				{ role: "store", directory: "/data", needBytes: 2 * GIB, freeBytes: GIB },
				{ role: "temporary", directory: "/var/tmp", needBytes: 2 * GIB, freeBytes: GIB },
			],
		});
		assert.match(
			diagnostics[0] ?? "",
			/Free some space there, or set SQLITE_TMPDIR to a directory on a disk with more room, then run the same command again\.$/,
		);
	});
});

describe("what a cleanup refused for a folder another account could change says", () => {
	test("for each way the folder fails, with its fix", () => {
		const refusal = (refused: Parameters<typeof describeUnsafeFolder>[0]) => {
			const result = described({ kind: "unsafe-folder", refusal: refused });
			assert.equal(result.exitCode, 3);
			return result.diagnostics[0];
		};
		assert.deepEqual(
			[
				refusal({ folder: "/srv/shared", problem: "owned-by-another", mode: 0o755, owner: 1001 }),
				refusal({ folder: "/srv/it's", problem: "others-can-write", mode: 0o777, owner: 1000 }),
				refusal({ folder: "/home/you/.atomic", problem: "group-can-write", mode: 0o775, owner: 1000 }),
				refusal({ folder: "/home/you/store", problem: "link-owned-by-another", owner: 1001 }),
				refusal({ folder: "/mnt/locked", problem: "cannot-check", reason: "EACCES" }),
				refusal({
					folder: "/Users/you/.atomic",
					problem: "acl-grant",
					reason: "gives group:everyone add_file (entry 0)",
				}),
				refusal({ folder: "/tmp/journal.sqlite", problem: "file-owned-by-another", owner: 1001 }),
				refusal({
					folder: "/tmp/journal.sqlite",
					kind: "file",
					problem: "acl-grant",
					reason: "gives group:everyone delete (entry 0)",
				}),
				refusal({
					folder: "/home/you/store",
					kind: "link",
					problem: "acl-grant",
					reason: "gives user:guest delete (entry 1)",
				}),
				refusal({ folder: "/tmp/journal.sqlite", kind: "file", problem: "cannot-check", reason: "EPERM" }),
			],
			[
				"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: the folder /srv/shared on the way to it belongs to another account (uid 1001), which could replace the store while it is cleaned up. Keep the store in a folder of your own, such as one under your home folder, or have that folder's owner hand it to you or to root.",
				"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: other accounts can write the folder /srv/it's on the way to it (mode 0777), so they could replace the store while it is cleaned up. Fix it with: chmod go-w '/srv/it'\\''s', or keep the store in a folder of your own, such as one under your home folder.",
				"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: the folder /home/you/.atomic on the way to it is group-writable (mode 0775; a shell with umask 002, the Ubuntu default, creates folders like this), so the other members of its group could replace the store while it is cleaned up. Fix it with: chmod g-w '/home/you/.atomic', or keep the store in a folder of your own, such as one under your home folder.",
				"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: the link /home/you/store on the way to it belongs to another account (uid 1001), which could point it elsewhere. Name the store by its own path, or by a link of your own.",
				"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: the folder /mnt/locked on the way to it can't be checked (EACCES), so another account might be able to replace the store. Make sure you can read that folder, or keep the store in a folder of your own, such as one under your home folder.",
				"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: the access control list of the folder /Users/you/.atomic on the way to it gives group:everyone add_file (entry 0), so another account could replace the store while it is cleaned up. Fix it with: chmod -N '/Users/you/.atomic', or keep the store in a folder of your own, such as one under your home folder.",
				"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: the store file /tmp/journal.sqlite belongs to another account (uid 1001), which could replace it while it is cleaned up. Have its owner hand it to you or to root, or keep the store in a folder of your own, such as one under your home folder.",
				"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: the access control list of the store file /tmp/journal.sqlite gives group:everyone delete (entry 0), so another account could remove or replace it while it is cleaned up. Fix it with: chmod -N '/tmp/journal.sqlite', or keep the store in a folder of your own, such as one under your home folder.",
				"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: the access control list of the link /home/you/store on the way to it gives user:guest delete (entry 1), so another account could replace the store while it is cleaned up. Fix it with: chmod -h -N '/home/you/store', or keep the store in a folder of your own, such as one under your home folder.",
				"/home/you/.atomic/workflows/journal.sqlite was not cleaned up, and nothing changed: the store file /tmp/journal.sqlite can't be checked (EPERM), so another account might be able to replace the store. Make sure you can read it, or keep the store in a folder of your own, such as one under your home folder.",
			],
		);
	});

	test("a dry run says the cleanup would be refused now", () => {
		const { report } = described(
			{
				kind: "planned",
				method: "online",
				freeBytes: MIB,
				liveBytes: GIB,
				processes: [],
				shortfall: [],
				unsafeFolder: { folder: "/home/you/.atomic", problem: "group-can-write", mode: 0o775, owner: 1000 },
			},
			true,
		);
		assert.deepEqual(report, [
			"Would return the 1 MB of free space inside /home/you/.atomic/workflows/journal.sqlite to the disk, in small steps while sessions keep it open.",
			"Once it can run, this operation would free approximately 1 MB of disk space.",
			"It would be refused now: the folder /home/you/.atomic on the way to it is group-writable (mode 0775; a shell with umask 002, the Ubuntu default, creates folders like this), so the other members of its group could replace the store while it is cleaned up. Fix it with: chmod g-w '/home/you/.atomic', or keep the store in a folder of your own, such as one under your home folder.",
		]);
	});

	test("a dry run that would be refused says so in its JSON, with each reason as a real run would give it", () => {
		const unsafeFolder = {
			folder: "/home/you/.atomic",
			problem: "group-can-write",
			mode: 0o775,
			owner: 1000,
		} as const;
		const shortfall = [{ role: "store", directory: "/data", needBytes: 2 * GIB, freeBytes: GIB }] as const;
		const { json, exitCode } = describeSqliteCleanup(
			{
				steps: [],
				kind: "planned",
				method: "rewrite",
				freeBytes: MIB,
				liveBytes: GIB,
				processes: [4242],
				shortfall: [...shortfall],
				unsafeFolder,
			},
			path,
			storage,
			true,
		);
		assert.equal(exitCode, 0);
		assert.equal(json.kind, "would-refuse");
		assert.deepEqual(json.refusals, [
			{ kind: "in-use", processes: [4242] },
			{ kind: "disk-short", shortfall: [...shortfall] },
			{ kind: "unsafe-folder", refusal: unsafeFolder },
		]);
		const runs = describeSqliteCleanup(
			{ steps: [], kind: "planned", method: "online", freeBytes: MIB, liveBytes: GIB, processes: [], shortfall: [] },
			path,
			storage,
			true,
		);
		assert.equal(runs.json.kind, "planned");
		assert.deepEqual(runs.json.refusals, []);
	});
});

describe("what a finished or unfinished cleanup of a SQLite store says", () => {
	test("a store that doesn't exist yet", () => {
		assert.deepEqual(described({ kind: "missing" }), {
			report: [
				"There is no session store at /home/you/.atomic/workflows/journal.sqlite yet; there is nothing to clean up.",
			],
			diagnostics: [],
			exitCode: 0,
		});
	});

	test("a rewrite, an online cleanup, and a store with nothing to free, each with the space freed", () => {
		assert.deepEqual(described(cleaned), {
			report: [
				"Rewrote /home/you/.atomic/workflows/journal.sqlite without its free space; later cleanups of this store run while sessions keep it open.",
				"This operation has freed approximately 15 GB of disk space.",
			],
			diagnostics: [],
			exitCode: 0,
		});
		assert.deepEqual(
			described({ ...cleaned, method: "online", beforeBytes: 2 * GIB, afterBytes: 1.25 * GIB }).report,
			[
				"Returned the free space inside /home/you/.atomic/workflows/journal.sqlite to the disk.",
				"This operation has freed approximately 768 MB of disk space.",
			],
		);
		assert.deepEqual(described({ ...cleaned, method: "none", beforeBytes: GIB, afterBytes: GIB }).report, [
			"/home/you/.atomic/workflows/journal.sqlite had no free space to return to the disk.",
			"This operation has freed approximately 0 B of disk space.",
		]);
		assert.deepEqual(
			described({ ...cleaned, method: "online", beforeBytes: GIB, afterBytes: 2 * GIB }).report[1],
			"This operation has freed approximately 0 B of disk space.",
		);
	});

	test("rows SQLite renumbered", () => {
		assert.equal(
			described({ ...cleaned, rowOrderReset: true }).report[1],
			"SQLite renumbered rows while rewriting the store, so the cleanup of snapshot data from older versions and the session entry-links index start their progress over; they do so in the background.",
		);
	});

	test("online steps that stopped early say how much is left and exit 1", () => {
		const busy = described({ ...cleaned, method: "online", remainingBytes: 4 * MIB, stopped: "busy" });
		assert.equal(busy.exitCode, 1);
		assert.equal(
			busy.report[0],
			"Returned part of the free space inside /home/you/.atomic/workflows/journal.sqlite to the disk.",
		);
		assert.deepEqual(busy.diagnostics, [
			"Other sessions kept /home/you/.atomic/workflows/journal.sqlite busy, so the cleanup stopped after waiting 10 seconds for a turn, and 4 MB of free space is still inside it. Run the same command again when the store is less busy.",
		]);
		const aborted = described({ ...cleaned, method: "online", remainingBytes: 4 * MIB, stopped: "aborted" });
		assert.equal(aborted.exitCode, 1);
		assert.deepEqual(aborted.diagnostics, [
			"The cleanup stopped early, so 4 MB of free space is still inside /home/you/.atomic/workflows/journal.sqlite. Run the same command again to return it.",
		]);
	});

	test("old pages a reader still holds: after a rewrite exit 1, after online steps a note and exit 0", () => {
		const rewrite = described({ ...cleaned, pendingBytes: 3 * GIB });
		assert.equal(rewrite.exitCode, 1);
		assert.deepEqual(rewrite.diagnostics, [
			"Another process is still reading /home/you/.atomic/workflows/journal.sqlite, so its write-ahead log /home/you/.atomic/workflows/journal.sqlite-wal keeps 3 GB of old pages. They return to the disk when that reader has finished and the last connection to the store closes, or when you run the same command again after the reader has finished.",
		]);
		const online = described({ ...cleaned, method: "online", pendingBytes: 8 * MIB });
		assert.equal(online.exitCode, 0);
		assert.deepEqual(online.diagnostics, []);
		assert.equal(
			online.report.at(-1),
			"Another 8 MB returns to the disk at the store's next checkpoint, once no session still reads the old pages.",
		);
	});

	test("a rewrite the disk filled up exits 1 and says how to see the space it needs", () => {
		assert.deepEqual(described({ kind: "disk-full" }), {
			report: [],
			diagnostics: [
				"The disk filled up while /home/you/.atomic/workflows/journal.sqlite was rewritten, so SQLite undid the rewrite and nothing changed. Run `atomic storage cleanup --dry-run` to see the space it needs, free some, then run the same command again.",
			],
			exitCode: 1,
		});
	});

	test("the JSON report adds the space freed or the space a dry run would free", () => {
		assert.deepEqual(
			(({ storage: named, location, kind, freedBytes }) => ({ named, location, kind, freedBytes }))(
				describeSqliteCleanup({ steps: [], ...cleaned }, path, storage, false).json as Record<string, unknown>,
			),
			{ named: storage, location: path, kind: "cleaned", freedBytes: 15 * GIB },
		);
		const planned = describeSqliteCleanup(
			{ steps: [], kind: "planned", method: "online", freeBytes: MIB, liveBytes: GIB, processes: [], shortfall: [] },
			path,
			storage,
			true,
		).json as Record<string, unknown>;
		assert.equal(planned.wouldFreeBytes, MIB);
		assert.equal(planned.freedBytes, undefined);
	});
});

describe("what a cleanup of a PostgreSQL store says", () => {
	const database = "PostgreSQL postgres://db.example.com:5432/atomic via @bastani/atomic-storage-postgres";
	const result: PostgresCleanup = {
		steps: [],
		tables: [
			{ name: "session_entries", bytes: 3 * GIB, deadRows: 1, liveRows: 3, mayVacuum: true },
			{ name: "session_sessions", bytes: GIB, deadRows: 0, liveRows: 10, mayVacuum: true },
			{ name: "intercom_leases", bytes: MIB, deadRows: 5, liveRows: 5, mayVacuum: false },
		],
		beforeBytes: 4 * GIB + MIB,
		afterBytes: 3.5 * GIB + MIB,
	};

	test("a store with no Atomic tables yet", () => {
		assert.deepEqual(describePostgresCleanup({ ...result, tables: [] }, database, false), {
			report: [
				"PostgreSQL postgres://db.example.com:5432/atomic via @bastani/atomic-storage-postgres holds no atomic tables yet; there is nothing to clean up.",
			],
			diagnostics: [],
			exitCode: 0,
			json: { storage: database, kind: "nothing" },
		});
	});

	test("a dry run and a VACUUM, with the tables this role may not vacuum and the space freed", () => {
		const vacuum =
			"VACUUM (ANALYZE) on 2 atomic tables in PostgreSQL postgres://db.example.com:5432/atomic via @bastani/atomic-storage-postgres: 4 GB in all, with about 768 MB in deleted rows. Plain VACUUM makes that space reusable while other sessions keep reading and writing; it returns to the disk only the empty pages at the end of a table. atomic never runs VACUUM FULL, which locks each table while it rewrites it: that is the database operator's call.";
		const skipped =
			"Skipped 1 table this role may not VACUUM (its owner, the database's owner and a superuser may, and from PostgreSQL 17 a role with MAINTAIN): intercom_leases.";
		const planned = describePostgresCleanup(result, database, true);
		assert.deepEqual(planned.report, [`Would run ${vacuum}`, skipped]);
		assert.deepEqual(
			(({ kind, method, deadBytes, freedBytes }) => ({ kind, method, deadBytes, freedBytes }))(planned.json),
			{ kind: "planned", method: "vacuum", deadBytes: 768 * MIB, freedBytes: undefined },
		);
		const done = describePostgresCleanup(result, database, false);
		assert.deepEqual(done.report, [
			`Ran ${vacuum}`,
			skipped,
			"This operation has freed approximately 512 MB of disk space.",
		]);
		assert.deepEqual((({ kind, freedBytes }) => ({ kind, freedBytes }))(done.json), {
			kind: "cleaned",
			freedBytes: 512 * MIB,
		});
	});
});
