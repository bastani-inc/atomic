import assert from "node:assert/strict";
import type { BigIntStats, PathLike, Stats } from "node:fs";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test, vi } from "vitest";
import {
	type ComparisonCount,
	RECORD_FILE,
	RECORD_INDEX_FILE,
	RECORDS_COMPARISONS,
	useVerifiedCheckoutFixture,
} from "./resume-verified-checkouts-helpers.js";

const comparisons = vi.hoisted((): ComparisonCount => ({ full: 0 }));

/** Failures and pauses put into the filesystem calls of the code under test, by the path each call is given. */
const faults = vi.hoisted(() => ({
	writeFile: undefined as ((path: string, write: () => Promise<void>) => Promise<void>) | undefined,
	utimes: undefined as ((path: string) => void) | undefined,
	rename: undefined as ((from: string) => void) | undefined,
	lstat: undefined as ((path: string, stats: Stats | BigIntStats) => Stats | BigIntStats) | undefined,
}));

vi.mock("../src/core/worktree-snapshot/restore.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/core/worktree-snapshot/restore.ts")>();
	return {
		...original,
		verifyWorktreeKeeping: (...args: Parameters<typeof original.verifyWorktreeKeeping>) => {
			comparisons.full++;
			return original.verifyWorktreeKeeping(...args);
		},
	};
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:fs/promises")>();
	const pathOf = (path: PathLike | import("node:fs/promises").FileHandle) => String(path);
	return {
		...original,
		writeFile: (...args: Parameters<typeof original.writeFile>) => {
			const write = () => original.writeFile(...args);
			return faults.writeFile === undefined ? write() : faults.writeFile(pathOf(args[0]), write);
		},
		utimes: (...args: Parameters<typeof original.utimes>) => {
			faults.utimes?.(pathOf(args[0]));
			return original.utimes(...args);
		},
		rename: (...args: Parameters<typeof original.rename>) => {
			faults.rename?.(pathOf(args[0]));
			return original.rename(...args);
		},
		lstat: async (...args: Parameters<typeof original.lstat>) => {
			const stats = await original.lstat(...args);
			return faults.lstat === undefined ? stats : faults.lstat(pathOf(args[0]), stats);
		},
	};
});

const { sessionWithProject } = useVerifiedCheckoutFixture(comparisons);

/** The files in the checkout's Git directory that a resume writes, kept or left behind. */
function resumeFilesIn(project: string): string[] {
	return readdirSync(join(project, ".git"))
		.filter((name) => name.startsWith("atomic-verif"))
		.sort();
}

test.runIf(RECORDS_COMPARISONS)(
	"a resume leaves no file in the checkout's Git directory when it cannot write the file that reads the clock there (#4660)",
	async () => {
		const fixture = await sessionWithProject();
		faults.writeFile = async (path, write) => {
			await write();
			if (path.includes("atomic-verify-")) throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
		};
		try {
			assert.equal(await fixture.resume(), false);
		} finally {
			faults.writeFile = undefined;
		}

		assert.deepEqual(resumeFilesIn(fixture.project), []);
	},
);

test.runIf(RECORDS_COMPARISONS)(
	"a resume leaves no copy of a kept index behind when it cannot set the copy's time (#4660)",
	async () => {
		const fixture = await sessionWithProject();
		faults.utimes = (path) => {
			if (path.endsWith(".read")) throw Object.assign(new Error("not permitted"), { code: "EPERM" });
		};
		try {
			assert.equal(await fixture.resume(), false);
		} finally {
			faults.utimes = undefined;
		}

		assert.deepEqual(resumeFilesIn(fixture.project), []);
	},
);

test.runIf(RECORDS_COMPARISONS)(
	"a resume leaves no unfinished record behind when it cannot put the record in place (#4660)",
	async () => {
		const fixture = await sessionWithProject();
		faults.rename = (from) => {
			if (from.endsWith(".tmp")) throw Object.assign(new Error("in use"), { code: "EBUSY" });
		};
		try {
			assert.equal(await fixture.resume(), false);
		} finally {
			faults.rename = undefined;
		}

		assert.equal(
			resumeFilesIn(fixture.project).some((name) => name.endsWith(".tmp")),
			false,
		);
		assert.equal(existsSync(join(fixture.project, ".git", RECORD_FILE)), false);
	},
);

test.runIf(RECORDS_COMPARISONS)(
	"a resume aborted while it writes the record of its comparison leaves no record (#4660)",
	async () => {
		const fixture = await sessionWithProject();
		const controller = new AbortController();
		faults.writeFile = async (path, write) => {
			await write();
			if (path.includes(RECORD_FILE)) controller.abort(new Error("cancelled"));
		};
		try {
			await assert.rejects(fixture.resume(controller.signal));
		} finally {
			faults.writeFile = undefined;
		}

		assert.equal(controller.signal.aborted, true);
		assert.deepEqual(resumeFilesIn(fixture.project), []);
	},
);

test.runIf(RECORDS_COMPARISONS)(
	"a resume does not record a checkout on a filesystem that numbers no inodes (#4660)",
	async () => {
		const fixture = await sessionWithProject();
		faults.lstat = (path, stats) =>
			path === fixture.project && typeof stats.ino === "bigint" ? { ...stats, ino: 0n } : stats;
		try {
			assert.equal(await fixture.resume(), false);
			assert.equal(await fixture.resume(), false);
		} finally {
			faults.lstat = undefined;
		}

		assert.equal(comparisons.full, 2);
		assert.equal(existsSync(join(fixture.project, ".git", RECORD_INDEX_FILE)), false);
	},
);
