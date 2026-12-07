import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	readChainMarker,
	type WorktreeChainMarker,
	worktreeStateDir,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { assertPrivateStateFolder } from "../../packages/coding-agent/src/core/snapshots/private-state.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";
import type { WindowsDirectorySecurity } from "../../packages/coding-agent/src/core/tools/windows-directory-security.ts";

/**
 * Windows reads a folder's security descriptor once for every check that asks while that read is in flight, unless a
 * caller asks for a fresh read. A check that starts after someone changed the folder's permissions must not take the
 * answer of a read that started before the change. Here the descriptor reader does the same (it shares an in-flight
 * read between callers that give the same identity, unless one asks for a fresh read) and holds each read until the
 * test lets it finish, so the two checks overlap the change for certain.
 */

const reads = vi.hoisted(() => ({
	hold: undefined as Promise<void> | undefined,
	inFlight: new Map<string, Promise<unknown>>(),
	fresh: new Set<Promise<unknown>>(),
	/** Reads that have their answer and are being held. */
	answered: 0,
	/** Paths whose security descriptor was read, in order. */
	paths: [] as string[],
	/** Optional descriptor overrides keyed by exact folder path. */
	overrideFor: new Map<string, WindowsDirectorySecurity>(),
}));

vi.mock("../../packages/coding-agent/src/core/tools/windows-directory-security.ts", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/tools/windows-directory-security.ts")>();
	return {
		...actual,
		readWindowsDirectorySecurityAsync: (
			path: string,
			options: Parameters<typeof actual.readWindowsDirectorySecurityAsync>[1] = {},
		) => {
			reads.paths.push(path);
			const overridden = reads.overrideFor.get(path);
			if (overridden !== undefined) return Promise.resolve(overridden);
			// Without an identity the real reader keys a read by the folder's file ID and creation time, which a
			// permission change leaves alone; a fresh read shares with nothing.
			const key = `${options.identity ?? "file-id"}\0${path}`;
			const shared = options.fresh ? undefined : reads.inFlight.get(key);
			if (shared !== undefined) return shared;
			const read = (async () => {
				const security = await actual.readWindowsDirectorySecurityAsync(path, options);
				if (reads.hold !== undefined) reads.answered += 1;
				await reads.hold;
				return security;
			})();
			if (!options.fresh) {
				reads.inFlight.set(key, read);
				void read.finally(() => reads.inFlight.delete(key));
			} else {
				reads.fresh.add(read);
				void read.finally(() => reads.fresh.delete(read));
			}
			return read;
		},
	};
});

const WORKTREE_ID = "wt-0123456789abcdef01234567";
const roots: string[] = [];
afterEach(() => {
	reads.hold = undefined;
	reads.answered = 0;
	reads.paths.length = 0;
	reads.overrideFor.clear();
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function marker(imageDir: string): WorktreeChainMarker {
	return {
		version: 2,
		worktreeId: WORKTREE_ID,
		chain: "c1",
		generation: 0,
		snapshotId: "",
		manifestSha256: "",
		baseId: "base-0123456789abcdef0123456789abcdef",
		baseRawSha256: "a".repeat(64),
		imagePath: join(imageDir, WORKTREE_ID, "worktree.img"),
		mountPoint: join(imageDir, "mnt"),
		imageFormat: "vhdx-ntfs",
		imageBytes: 32 * 1024 * 1024,
		updatedAt: "2026-12-05T12:00:00.000Z",
	};
}

async function until(condition: () => boolean): Promise<void> {
	for (let waited = 0; !condition(); waited += 10) {
		assert.ok(waited < 10_000, "timed out waiting for the read to start");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function outcome(work: Promise<unknown>): Promise<unknown> {
	return work.then(
		(value) => value,
		(caught: unknown) => caught,
	);
}

describe.skipIf(process.platform !== "win32")("Windows state folder reads that overlap a permission change", () => {
	test("a check that starts after a grant doesn't take the answer of a read that started before it", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-win-reads-"));
		roots.push(root);
		const imageDir = join(root, "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		// A grant to SYSTEM keeps the folder private but moves its change time, so the next check reads it again.
		execFileSync("icacls", [stateDir, "/grant", "*S-1-5-18:(OI)(CI)F"], { windowsHide: true });
		let release!: () => void;
		reads.hold = new Promise((resolve) => {
			release = resolve;
		});
		// The state folder is checked before the folders above it, so its own read is the first one each check makes.
		const first = outcome(assertPrivateStateFolder(stateDir));
		// The first check's read has its answer, from before the grant, and is held.
		await until(() => reads.answered > 0);
		execFileSync("icacls", [stateDir, "/grant", "*S-1-5-32-545:(OI)(CI)M"], { windowsHide: true });
		const second = outcome(assertPrivateStateFolder(stateDir));
		await new Promise((resolve) => setTimeout(resolve, 200));
		release();
		reads.hold = undefined;
		const late = await second;
		assert.ok(late instanceof SnapshotError && late.code === "state-folder-not-private", String(late));
		await first;
		// Nothing that was read before the grant is kept as a pass for the folder as it is now.
		const after = await outcome(readChainMarker(stateDir));
		assert.ok(after instanceof SnapshotError && after.code === "state-folder-not-private", String(after));
	});

	test("an extended-length local path still checks the volume root as X:\\ and refuses when that root is untrusted", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "snap-win-ext-root-")));
		roots.push(root);
		const imageDir = join(root, "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		const extendedImageDir = `\\\\?\\${imageDir}`;
		const driveRoot = `${root.slice(0, 2)}\\`;

		reads.paths.length = 0;
		assert.equal(await assertPrivateStateFolder(extendedImageDir), true);
		assert.ok(reads.paths.includes(extendedImageDir), `kept prefix on target: ${reads.paths.join(", ")}`);
		assert.ok(reads.paths.includes(dirname(extendedImageDir)), `kept prefix on parent: ${reads.paths.join(", ")}`);
		assert.ok(reads.paths.includes(driveRoot), `checked plain volume root ${driveRoot}: ${reads.paths.join(", ")}`);
		assert.ok(!reads.paths.includes(`\\\\?\\${driveRoot}`), `never passed \\\\?\\${driveRoot} to security read`);

		reads.overrideFor.set(driveRoot, {
			currentSid: "S-1-5-21-1-2-3-500",
			ownerSid: "S-1-5-20",
			dacl: "D:(A;OICI;FA;;;SY)",
			accessRules: [{ allow: true, sid: "S-1-5-18" }],
		});
		const refused = await outcome(assertPrivateStateFolder(extendedImageDir));
		assert.ok(refused instanceof SnapshotError && refused.code === "state-folder-not-private", String(refused));
		assert.ok(
			refused.message.includes(`the folder "${driveRoot}" above it belongs to another account or group`),
			refused.message,
		);
	});
});
