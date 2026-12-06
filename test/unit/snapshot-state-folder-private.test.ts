import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, chownSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	readChainMarker,
	saveSnapshot,
	type WorktreeChainMarker,
	worktreeStateDir,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

/**
 * Snapshot state folders decide which disk image a save reads and a restore replaces. Atomic creates them private to
 * this account and refuses one another account owns or can write, naming the folder and the fix, without changing it.
 */

const roots: string[] = [];
afterEach(() => {
	for (const dir of roots.splice(0)) {
		try {
			chmodSync(dir, 0o700);
		} catch {}
		rmSync(dir, { recursive: true, force: true });
	}
});

function tempRoot(): string {
	const dir = mkdtempSync(join(tmpdir(), "snap-private-"));
	roots.push(dir);
	return dir;
}

const WORKTREE_ID = "wt-0123456789abcdef01234567";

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
		imageFormat: "xfs-raw",
		imageBytes: 32 * 1024 * 1024,
		updatedAt: "2026-12-05T12:00:00.000Z",
	};
}

function refusalOf(error: unknown, folder: string): SnapshotError {
	assert.ok(error instanceof SnapshotError, String(error));
	assert.equal(error.code, "state-folder-not-private", error.message);
	assert.ok(error.message.includes(`"${folder}"`), error.message);
	return error;
}

const posix = process.platform !== "win32";

/** Account and group entries from the local files, to find a private and a shared group for this user. */
function localGroups(): { readonly privateGid?: number; readonly sharedGid?: number } {
	if (!posix || typeof process.getuid !== "function" || typeof process.getgroups !== "function") return {};
	try {
		const rows = (file: string) =>
			readFileSync(file, "utf8")
				.split("\n")
				.map((line) => line.split(":"))
				.filter((fields) => fields.length >= 4);
		const accounts = rows("/etc/passwd");
		const groups = rows("/etc/group");
		const uid = process.getuid();
		const own = accounts.find((fields) => Number(fields[2]) === uid);
		const name = own?.[0];
		const members = (gid: number) =>
			(groups.find((fields) => Number(fields[2]) === gid)?.[3] ?? "").split(",").filter((m) => m.trim() !== "");
		const primaryOfOthers = (gid: number) =>
			accounts.some((fields) => Number(fields[2]) !== uid && Number(fields[3]) === gid);
		const primary = own ? Number(own[3]) : undefined;
		const privateGid =
			primary !== undefined &&
			groups.some((fields) => Number(fields[2]) === primary) &&
			members(primary).length === 0 &&
			!primaryOfOthers(primary)
				? primary
				: undefined;
		const sharedGid = process
			.getgroups()
			.find((gid) => gid !== primary && (members(gid).some((m) => m !== name) || primaryOfOthers(gid)));
		return { privateGid, sharedGid };
	} catch {
		return {};
	}
}
const groupsHere = localGroups();

describe("snapshot state folders are private to this account", () => {
	test("folders Atomic creates for markers are private, and markers in them are read back", async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		if (posix) {
			for (const folder of [imageDir, stateDir]) assert.equal(lstatSync(folder).mode & 0o077, 0, folder);
		}
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
	});

	test.skipIf(!posix)("a state folder other accounts can write is refused and left as it is", async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		for (const folder of [stateDir, imageDir]) {
			chmodSync(folder, 0o777);
			const error = await readChainMarker(stateDir).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			const refusal = refusalOf(error, folder);
			assert.match(refusal.message, /other accounts can write it \(mode 0777\)/u);
			assert.ok(refusal.message.includes(`chmod go-w '${folder}'`), refusal.message);
			assert.equal(lstatSync(folder).mode & 0o777, 0o777, "the folder's permissions were changed");
			await assert.rejects(writeChainMarker(stateDir, marker(imageDir)), (caught: unknown) => {
				refusalOf(caught, folder);
				return true;
			});
			chmodSync(folder, 0o700);
		}
	});

	test.skipIf(!posix)(
		"a private state folder below a folder other accounts can write is refused, naming that folder",
		async () => {
			const shared = join(tempRoot(), "shared");
			mkdirSync(shared);
			chmodSync(shared, 0o777);
			const imageDir = join(shared, "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			const error = await writeChainMarker(stateDir, marker(imageDir)).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			const refusal = refusalOf(error, shared);
			assert.match(refusal.message, /other accounts can write the folder .* above it \(mode 0777\)/u);
			assert.ok(refusal.message.includes(`chmod go-w '${shared}'`), refusal.message);
			assert.equal(lstatSync(shared).mode & 0o777, 0o777, "the folder's permissions were changed");
		},
	);

	test.skipIf(!posix)(
		"a sticky shared folder, or this account's own link, above the state folder is fine",
		async () => {
			const sticky = join(tempRoot(), "sticky");
			mkdirSync(sticky);
			chmodSync(sticky, 0o1777);
			const imageDir = join(sticky, "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");

			const root = tempRoot();
			mkdirSync(join(root, "real"));
			symlinkSync(join(root, "real"), join(root, "link"));
			const linkedImageDir = join(root, "link", "images");
			const linkedStateDir = worktreeStateDir(linkedImageDir, WORKTREE_ID);
			await writeChainMarker(linkedStateDir, marker(linkedImageDir));
			assert.equal((await readChainMarker(linkedStateDir))?.chain, "c1");
		},
	);

	test.skipIf(!posix)("the suggested command fixes a folder whose name the shell would otherwise expand", async () => {
		const imageDir = join(tempRoot(), 'it\'s $HOME `id` "x"; y');
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		chmodSync(imageDir, 0o777);
		const error = await readChainMarker(stateDir).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		const command = /Fix it with: (.*)$/u.exec(refusalOf(error, imageDir).message)?.[1];
		assert.ok(command, "the refusal names a command");
		execFileSync("/bin/sh", ["-c", command]);
		assert.equal(lstatSync(imageDir).mode & 0o022, 0);
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
	});

	test.skipIf(groupsHere.privateGid === undefined)(
		"a folder only the user's own private group can write is accepted, as Debian and Ubuntu create them",
		async () => {
			const imageDir = join(tempRoot(), "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			for (const folder of [imageDir, stateDir]) {
				chownSync(folder, process.getuid!(), groupsHere.privateGid!);
				chmodSync(folder, 0o775);
			}
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		},
	);

	test.skipIf(groupsHere.sharedGid === undefined)(
		"a folder a group shared with other accounts can write is refused",
		async () => {
			const imageDir = join(tempRoot(), "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			chownSync(stateDir, process.getuid!(), groupsHere.sharedGid!);
			chmodSync(stateDir, 0o775);
			const error = await readChainMarker(stateDir).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			assert.match(refusalOf(error, stateDir).message, /other accounts can write it \(mode 0775\)/u);
		},
	);

	test.skipIf(!posix || process.getuid?.() === 0)(
		"a state folder another account owns is refused with chown",
		async () => {
			const stateDir = worktreeStateDir("/", WORKTREE_ID);
			const error = await readChainMarker(stateDir).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			const refusal = refusalOf(error, "/");
			assert.match(refusal.message, /owned by another account/u);
			assert.match(refusal.message, /sudo chown/u);
		},
	);

	test.skipIf(!posix)("a state folder that is a link is refused", async () => {
		const root = tempRoot();
		const imageDir = join(root, "images");
		const elsewhere = join(root, "elsewhere");
		mkdirSync(imageDir, { mode: 0o700 });
		mkdirSync(elsewhere, { mode: 0o700 });
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		symlinkSync(elsewhere, stateDir);
		const error = await readChainMarker(stateDir).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		assert.match(refusalOf(error, stateDir).message, /it is not a real folder/u);
	});

	test.skipIf(!posix)("a save with an image folder other accounts can write reports the refusal", async () => {
		const root = tempRoot();
		const imageDir = join(root, "images");
		mkdirSync(imageDir, { mode: 0o700 });
		chmodSync(imageDir, 0o777);
		mkdirSync(join(root, "agent"));
		mkdirSync(join(root, "store"));
		const report = await saveSnapshot({
			cwd: join(root, "mnt"),
			chain: "c1",
			agentDir: join(root, "agent"),
			env: {},
			imagePath: join(root, "worktree.img"),
			snapshots: {
				on: true,
				storage: pathToFileURL(join(root, "store")).toString(),
				imageDir,
				baseCacheDir: join(root, "bases"),
			},
		});
		assert.equal(report.saved, false);
		if (report.saved) return;
		refusalOf(report.error, imageDir);
	});

	test.skipIf(posix)("on Windows a state folder that grants another account write access is refused", async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		const loose = join(tempRoot(), "loose");
		mkdirSync(loose);
		execFileSync("icacls", [loose, "/grant", "*S-1-5-32-545:(OI)(CI)M"], { windowsHide: true });
		const looseState = worktreeStateDir(loose, WORKTREE_ID);
		const error = await readChainMarker(looseState).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		const command = /Fix it in PowerShell with: (.*)$/u.exec(refusalOf(error, loose).message)?.[1];
		assert.ok(command, "the refusal names a PowerShell command");
		execFileSync("powershell.exe", ["-NoProfile", "-Command", command], { windowsHide: true });
		assert.equal((await readChainMarker(looseState))?.chain ?? "none", "none");
	});
});
