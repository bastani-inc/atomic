import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	chownSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import { windowsPowerShell, windowsSystem32 } from "../../packages/coding-agent/src/core/snapshots/host-tools.js";
import {
	readChainMarker,
	saveSnapshot,
	type WorktreeChainMarker,
	worktreeStateDir,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	assertPrivateStateFolder,
	windowsAccountLabel,
} from "../../packages/coding-agent/src/core/snapshots/private-state.ts";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";
import {
	evaluateWindowsDirectoryAbove,
	type WindowsDirectorySecurity,
} from "../../packages/coding-agent/src/core/tools/windows-directory-security.ts";
import { hasCommand, localGroups } from "../helpers/local-groups.js";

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
		if (process.platform === "darwin") {
			try {
				execFileSync("/bin/chmod", ["-R", "-N", dir]);
			} catch {}
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

function tempRoot(base = tmpdir()): string {
	const dir = mkdtempSync(join(base, "snap-private-"));
	roots.push(dir);
	return dir;
}

async function refusalFrom(work: Promise<unknown>): Promise<unknown> {
	return work.then(
		() => undefined,
		(caught: unknown) => caught,
	);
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
const darwin = process.platform === "darwin";

const groupsHere = localGroups();

/** A folder another account owns that this one can pass through, from the usual system folders, if there is one. */
function othersFolder(): { readonly path: string; readonly uid: number } | undefined {
	if (!posix || process.getuid?.() === 0) return undefined;
	for (const parent of ["/var/cache", "/var/lib", "/var/spool", "/var/log", "/home", "/opt"]) {
		let names: string[];
		try {
			names = readdirSync(parent).sort();
		} catch {
			continue;
		}
		for (const name of names) {
			const path = join(parent, name);
			try {
				const st = lstatSync(path);
				if (st.isDirectory() && st.uid !== 0 && st.uid !== process.getuid!() && (st.mode & 0o001) !== 0) {
					return { path, uid: st.uid };
				}
			} catch {}
		}
	}
	return undefined;
}
const others = othersFolder();
const linuxAcls = process.platform === "linux" && hasCommand("setfacl");

/** A Windows security descriptor as the reader returns it: SDDL entries paired with their resolved SIDs, in order. */
function windowsSecurity(ownerSid: string, dacl: string, sids: readonly string[]): WindowsDirectorySecurity {
	const types = [...dacl.matchAll(/\(([AD]);/gu)].map((match) => match[1]);
	return {
		currentSid: ME,
		ownerSid,
		dacl,
		accessRules: sids.map((sid, index) => ({ allow: types[index] === "A", sid })),
	};
}
const ME = "S-1-5-21-1111111111-2222222222-3333333333-500";
const TRUSTED_INSTALLER = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const CAPABILITY =
	"S-1-15-3-65536-1888954469-739942743-1668119174-2468466756-4239452838-1296943325-355587736-700089176";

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
		"a private state folder below a folder other accounts can write is refused before anything is created in it",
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
			assert.deepEqual(readdirSync(shared), [], "a folder was created inside the refused folder");
		},
	);

	test.skipIf(!posix || process.getuid?.() === 0)(
		"a state folder Atomic can't check is refused with the reason",
		async () => {
			const root = tempRoot();
			const locked = join(root, "locked");
			mkdirSync(join(locked, "inner"), { recursive: true, mode: 0o700 });
			chmodSync(locked, 0o000);
			const imageDir = join(locked, "inner", "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			const error = await writeChainMarker(stateDir, marker(imageDir)).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			chmodSync(locked, 0o700);
			assert.match(refusalOf(error, stateDir).message, /couldn't check who can change it \(EACCES\)/u);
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

	test.skipIf(!posix)("a folder reached only through a link's target is checked too", async () => {
		const base = tempRoot();
		mkdirSync(join(base, "x"));
		chmodSync(join(base, "x"), 0o777);
		mkdirSync(join(base, "y"), { mode: 0o700 });
		symlinkSync("../y", join(base, "x", "b"));
		symlinkSync("x/b", join(base, "a"));
		const imageDir = join(base, "a", "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		// The folder is named as the link's target reaches it, through the real path of the folder holding the link.
		const refusal = refusalOf(
			await refusalFrom(writeChainMarker(stateDir, marker(imageDir))),
			join(realpathSync(base), "x"),
		);
		assert.match(refusal.message, /other accounts can write the folder .* above it \(mode 0777\)/u);
		assert.deepEqual(readdirSync(join(base, "y")), []);
	});

	/** base/a -> p/q, base/p/q/b -> ../y, base/p/y -> ../w/v, base/w/v -> ../z: base/a/b/images is really base/z/images. */
	function linkChain(base: string, wMode: number): string {
		mkdirSync(join(base, "p", "q"), { recursive: true, mode: 0o700 });
		mkdirSync(join(base, "w"), { mode: 0o700 });
		chmodSync(join(base, "w"), wMode);
		mkdirSync(join(base, "z", "images"), { recursive: true, mode: 0o700 });
		symlinkSync("p/q", join(base, "a"));
		symlinkSync("../y", join(base, "p", "q", "b"));
		symlinkSync("../w/v", join(base, "p", "y"));
		symlinkSync("../z", join(base, "w", "v"));
		return join(base, "a", "b", "images");
	}

	test.skipIf(!posix)("a link's relative target is read from the folder the link is really in", async () => {
		const imageDir = linkChain(tempRoot(), 0o700);
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
	});

	test.skipIf(!posix)(
		"a folder other accounts can write on the way to a link's real target is refused, even when the link's spelled folder has a same-named folder",
		async () => {
			const base = tempRoot();
			const imageDir = linkChain(base, 0o777);
			mkdirSync(join(base, "y"), { mode: 0o700 });
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			const refusal = refusalOf(
				await refusalFrom(writeChainMarker(stateDir, marker(imageDir))),
				join(realpathSync(base), "w"),
			);
			assert.match(refusal.message, /other accounts can write the folder .* above it \(mode 0777\)/u);
		},
	);

	test.skipIf(!posix)(
		'a link whose target goes back up with ".." after passing through a folder is refused, since that folder could be a link',
		async () => {
			// base/a -> s/../t, where s is a link to s-target (one level down). Today s/.. and base agree, but whoever owns s can
			// point it elsewhere and move the path, and s never shows up as a folder on the way.
			const base = tempRoot();
			mkdirSync(join(base, "s-target"), { mode: 0o700 });
			mkdirSync(join(base, "t", "images"), { recursive: true, mode: 0o700 });
			symlinkSync("s-target", join(base, "s"));
			symlinkSync("s/../t", join(base, "a"));
			const imageDir = join(base, "a", "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			const refusal = refusalOf(await refusalFrom(writeChainMarker(stateDir, marker(imageDir))), join(base, "a"));
			assert.match(
				refusal.message,
				/couldn't check who can change the folder .* above it \(a link whose target goes back up/u,
			);
		},
	);

	test.skipIf(!posix)(
		'a link whose absolute target goes back up with ".." after a folder is refused too',
		async () => {
			const base = realpathSync(tempRoot());
			mkdirSync(join(base, "s"), { mode: 0o700 });
			mkdirSync(join(base, "t", "images"), { recursive: true, mode: 0o700 });
			const written = `${join(base, "s")}/../t`;
			symlinkSync(written, join(base, "a"));
			const imageDir = join(base, "a", "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			const refusal = refusalOf(await refusalFrom(writeChainMarker(stateDir, marker(imageDir))), join(base, "a"));
			assert.ok(
				refusal.message.includes(
					`because Atomic couldn't check who can change the folder "${join(base, "a")}" above it (a link whose target goes back up with ".." after a folder: ${written})`,
				),
				refusal.message,
			);
		},
	);

	test.skipIf(!posix)(
		'a link whose target only climbs with "..", or starts with "./" (even with a doubled slash) before climbing, is followed as the system does',
		async () => {
			const base = realpathSync(tempRoot());
			mkdirSync(join(base, "sub", "deep"), { recursive: true, mode: 0o700 });
			mkdirSync(join(base, "t"), { mode: 0o700 });
			symlinkSync("../..", join(base, "sub", "deep", "up"));
			symlinkSync(".//../t", join(base, "sub", "dot"));
			for (const imageDir of [join(base, "sub", "deep", "up", "images"), join(base, "sub", "dot", "images")]) {
				const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
				await writeChainMarker(stateDir, marker(imageDir));
				assert.equal((await readChainMarker(stateDir))?.chain, "c1", imageDir);
			}
		},
	);

	test.skipIf(process.platform !== "linux")(
		"a path through 40 links, as many as Linux follows in one path, is accepted",
		async () => {
			const base = realpathSync(tempRoot());
			let folder = base;
			for (let index = 1; index <= 40; index += 1) {
				symlinkSync(".", join(base, `l${index}`));
				folder = join(folder, `l${index}`);
			}
			const imageDir = join(folder, "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");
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

	test.skipIf(!posix)(
		"a group-writable state folder is refused even for the user's own group, and the suggested chmod g-w fixes it",
		async () => {
			const imageDir = join(tempRoot(), "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			// What a shell with umask 002 (the Ubuntu default) makes, in the user's own primary group.
			chmodSync(stateDir, 0o775);
			const refusal = refusalOf(await refusalFrom(readChainMarker(stateDir)), stateDir);
			assert.match(
				refusal.message,
				/because it is group-writable \(mode 0775; a shell with umask 002, the Ubuntu default, creates folders like this\)/u,
			);
			const command = /Fix it with: (.*)$/u.exec(refusal.message)?.[1];
			assert.equal(command, `chmod g-w '${stateDir}'`);
			execFileSync("/bin/sh", ["-c", command!]);
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		},
	);

	test.skipIf(!posix)(
		"a group-writable folder above the state folder is refused unless it is sticky, before anything is created",
		async () => {
			const shared = join(tempRoot(), "shared");
			mkdirSync(shared);
			chmodSync(shared, 0o775);
			const imageDir = join(shared, "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			const refusal = refusalOf(await refusalFrom(writeChainMarker(stateDir, marker(imageDir))), shared);
			assert.match(
				refusal.message,
				/above it is group-writable and not sticky \(mode 0775; a shell with umask 002/u,
			);
			assert.match(refusal.message, /Fix it with: chmod g-w /u);
			assert.deepEqual(readdirSync(shared), []);
			chmodSync(shared, 0o1775);
			await writeChainMarker(stateDir, marker(imageDir));
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");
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

	test.skipIf(others === undefined)(
		"a state folder below a folder another account owns is refused before anything is created, saying who can fix it",
		async () => {
			const { path, uid } = others!;
			const imageDir = join(path, "atomic-test-never-created", "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			const refusal = refusalOf(await refusalFrom(writeChainMarker(stateDir, marker(imageDir))), path);
			assert.ok(
				refusal.message.endsWith(
					`because the folder "${path}" above it belongs to another account (uid ${uid}), which could replace it, so another account could change which disk image a save reads or a restore replaces. Choose a snapshot folder under your home folder (set snapshots.imageDir), or have that folder's owner hand it to you or to root.`,
				),
				refusal.message,
			);
		},
	);

	test.skipIf(!posix)("a state folder that is a link is refused, with how to get a real one", async () => {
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
		assert.equal(
			refusalOf(error, stateDir).message,
			`Atomic won't use the snapshot state folder "${stateDir}" because it is not a real folder, so another account could change which disk image a save reads or a restore replaces. Move it aside and let Atomic create the folder again.`,
		);
		assert.equal(refusalOf(error, stateDir).retryable, false);
	});

	test.skipIf(process.platform === "win32")(
		"off Windows, an account Atomic has no English name for is shown by its SID alone, without asking a PowerShell found on PATH",
		async () => {
			const bin = tempRoot();
			writeFileSync(join(bin, "powershell.exe"), "#!/bin/sh\necho 'CONTOSO\\someone'\n", { mode: 0o755 });
			const path = process.env.PATH;
			process.env.PATH = `${bin}${delimiter}${path ?? ""}`;
			try {
				assert.equal(await windowsAccountLabel("S-1-5-21-1-2-3-1001"), "S-1-5-21-1-2-3-1001");
			} finally {
				process.env.PATH = path;
			}
		},
	);

	test.skipIf(process.platform !== "win32")(
		"on Windows, an account Atomic has no English name for is named as Windows names it, with its SID",
		async () => {
			assert.equal(await windowsAccountLabel("S-1-5-32-544"), "BUILTIN\\Administrators, S-1-5-32-544");
		},
	);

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

	// Namespace's Windows runner runs the tests as SYSTEM with another account's profile in its environment, and that
	// account can change the profile, so it isn't this account's own folder there.
	test.skipIf(!posix && userInfo().username.toUpperCase() === "SYSTEM")(
		"a state folder in the user's own folders is accepted, as Atomic's default folder is",
		async () => {
			const base = darwin
				? join(homedir(), "Library", "Caches")
				: posix
					? homedir()
					: (process.env.LOCALAPPDATA ?? homedir());
			const imageDir = join(tempRoot(base), "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		},
	);

	test.skipIf(!linuxAcls)(
		"on Linux, an access control entry that lets another account write refuses the state folder, and chmod g-w fixes it",
		async () => {
			const imageDir = join(tempRoot(), "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			// A named entry shows as group write: the folder's group bits are the ACL's mask.
			execFileSync("setfacl", ["-m", "u:65534:rwx", stateDir]);
			const refusal = refusalOf(await refusalFrom(readChainMarker(stateDir)), stateDir);
			assert.match(refusal.message, /because it is group-writable \(mode 0770;/u);
			const command = /Fix it with: (.*)$/u.exec(refusal.message)?.[1];
			assert.ok(command, refusal.message);
			execFileSync("/bin/sh", ["-c", command]);
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		},
	);

	test.skipIf(!linuxAcls || groupsHere.privateGid === undefined)(
		"on Linux, a folder above that the user's private group can write is refused, before anything is created, when its access control list names other groups",
		async () => {
			const shared = join(tempRoot(), "shared");
			mkdirSync(shared);
			chownSync(shared, process.getuid!(), groupsHere.privateGid!);
			chmodSync(shared, 0o775);
			execFileSync("setfacl", ["-m", "g:65534:rwx", shared]);
			const imageDir = join(shared, "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			const refusal = refusalOf(await refusalFrom(writeChainMarker(stateDir, marker(imageDir))), shared);
			// A folder its group can write is refused whatever its access control list says.
			assert.ok(
				refusal.message.includes(
					`because the folder "${shared}" above it is group-writable and not sticky (mode 0775;`,
				),
				refusal.message,
			);
			assert.ok(
				refusal.message.endsWith(
					`Fix it with: chmod g-w '${shared}', or choose a snapshot folder under your home folder (set snapshots.imageDir).`,
				),
				refusal.message,
			);
			assert.deepEqual(readdirSync(shared), []);
		},
	);

	test.skipIf(!darwin)(
		"on macOS, an access control entry that lets another account add files refuses the state folder, and the suggested command fixes it",
		async () => {
			const imageDir = join(tempRoot(), "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			execFileSync("/bin/chmod", ["+a", "group:everyone allow add_file", stateDir]);
			const refusal = refusalOf(await refusalFrom(readChainMarker(stateDir)), stateDir);
			assert.match(refusal.message, /its access control list gives group:everyone add_file \(entry 0\)/u);
			const command = /Fix it with: (.*)$/u.exec(refusal.message)?.[1];
			assert.ok(command, refusal.message);
			execFileSync("/bin/sh", ["-c", command]);
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		},
	);

	test.skipIf(!darwin)(
		"on macOS, a folder above whose access control list lets another account delete what it holds is refused before anything is created",
		async () => {
			const shared = join(tempRoot(), "shared");
			mkdirSync(shared, { mode: 0o700 });
			execFileSync("/bin/chmod", ["+a", "group:staff allow delete_child", shared]);
			const imageDir = join(shared, "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			const refusal = refusalOf(await refusalFrom(writeChainMarker(stateDir, marker(imageDir))), shared);
			assert.match(refusal.message, /above it gives group:staff delete_child \(entry 0\)/u);
			assert.deepEqual(readdirSync(shared), []);
		},
	);

	test.skipIf(!darwin)(
		'on macOS, deny entries such as the home folder\'s "everyone deny delete" are fine',
		async () => {
			const root = tempRoot();
			execFileSync("/bin/chmod", ["+a", "group:everyone deny delete", root]);
			const imageDir = join(root, "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			execFileSync("/bin/chmod", ["+a", "group:everyone deny delete", stateDir]);
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		},
	);

	test("on Windows, the stock folders above a profile and a Dev Drive are accepted, and a folder others can rename is not", () => {
		// C:\ as Windows ships it: TrustedInstaller owns it, Authenticated Users may create folders in it, and their
		// Modify entry is inherit-only, so it applies to what is created inside, not to C:\ itself.
		const systemDrive = windowsSecurity(
			TRUSTED_INSTALLER,
			`D:(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)(A;;0x1000a1;;;${CAPABILITY})`,
			["S-1-5-11", "S-1-5-11", "S-1-5-18", "S-1-5-32-544", "S-1-5-32-545", CAPABILITY],
		);
		assert.equal(evaluateWindowsDirectoryAbove(systemDrive, true), undefined);
		const users = windowsSecurity(
			"S-1-5-18",
			"D:PAI(A;OICIIO;GXGR;;;WD)(A;;0x1200a9;;;WD)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200a9;;;BU)(A;OICIIO;GXGR;;;BU)",
			["S-1-1-0", "S-1-1-0", "S-1-5-18", "S-1-5-32-544", "S-1-5-32-545", "S-1-5-32-545"],
		);
		assert.equal(evaluateWindowsDirectoryAbove(users, false), undefined);
		// The profile names an Azure VM's user with the built-in administrator's alias LA; the resolved rules spell it out.
		const profile = windowsSecurity("S-1-5-32-544", "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)", [
			"S-1-5-18",
			"S-1-5-32-544",
			ME,
		]);
		assert.equal(evaluateWindowsDirectoryAbove(profile, false), undefined);
		const devDrive = windowsSecurity(
			"S-1-5-32-544",
			"D:(A;OICI;0x1200a9;;;WD)(A;OICIIO;GA;;;CO)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;CI;LC;;;BU)(A;OICI;0x1200ab;;;BU)",
			["S-1-1-0", "S-1-3-0", "S-1-5-18", "S-1-5-32-544", "S-1-5-32-545", "S-1-5-32-545"],
		);
		assert.equal(evaluateWindowsDirectoryAbove(devDrive, true), undefined);
		// A folder made at the top of C:\ inherits Modify for Authenticated Users, and Modify includes DELETE.
		const madeAtTop = windowsSecurity(ME, "D:(A;ID;0x1301bf;;;AU)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)", [
			"S-1-5-11",
			"S-1-5-18",
			"S-1-5-32-544",
		]);
		assert.deepEqual(evaluateWindowsDirectoryAbove(madeAtTop, false), { kind: "delete", sid: "S-1-5-11" });
		// DELETE on a drive's root folder renames nothing.
		assert.equal(evaluateWindowsDirectoryAbove(madeAtTop, true), undefined);
	});

	test("a Windows refusal names a group the way icacls lists it, with its SID", async () => {
		assert.equal(await windowsAccountLabel("S-1-5-11"), "NT AUTHORITY\\Authenticated Users, S-1-5-11");
		assert.equal(await windowsAccountLabel("S-1-1-0"), "Everyone, S-1-1-0");
		assert.equal(await windowsAccountLabel("S-1-5-32-545"), "BUILTIN\\Users, S-1-5-32-545");
		assert.equal(await windowsAccountLabel("S-1-5-4"), "NT AUTHORITY\\INTERACTIVE, S-1-5-4");
		// An account that no longer exists has no name: the SID alone.
		assert.equal(await windowsAccountLabel("S-1-5-21-1-2-3-1001"), "S-1-5-21-1-2-3-1001");
	});

	test("on Windows, a right that lets another account remove what a folder above holds, or grant itself that, is refused", () => {
		const users = "S-1-5-32-545";
		const authenticated = "S-1-5-11";
		const cases: [string, string, ReturnType<typeof evaluateWindowsDirectoryAbove>][] = [
			["(A;;DT;;;BU)", users, { kind: "delete-child", sid: users }],
			["(A;;0x1200e9;;;BU)", users, { kind: "delete-child", sid: users }],
			["(A;;WD;;;WD)", "S-1-1-0", { kind: "permissions", sid: "S-1-1-0" }],
			["(A;;WO;;;AU)", authenticated, { kind: "permissions", sid: authenticated }],
			["(A;;GA;;;AU)", authenticated, { kind: "permissions", sid: authenticated }],
			["(A;;FA;;;S-1-5-21-9-9-9-1001)", "S-1-5-21-9-9-9-1001", { kind: "permissions", sid: "S-1-5-21-9-9-9-1001" }],
			// Creating files and folders removes nothing that is already there.
			["(A;;0x1200ab;;;BU)", users, undefined],
			["(A;;GW;;;BU)", users, undefined],
			// A deny entry only takes access away; an inherit-only entry applies to new entries only.
			["(D;;FA;;;WD)", "S-1-1-0", undefined],
			["(A;OICIIO;FA;;;AU)", authenticated, undefined],
			// Anything Atomic can't read is refused: an unknown right, an object entry, or an entry and its resolved rule
			// that name different accounts.
			["(A;;ZZ;;;BU)", users, { kind: "unverified" }],
			["(OA;;FA;;;BU)", users, { kind: "unverified" }],
			["(A;;FA;;;S-1-5-11)", users, { kind: "unverified" }],
		];
		for (const [entry, sid, expected] of cases) {
			const security = windowsSecurity("S-1-5-18", `D:(A;OICI;FA;;;SY)${entry}`, ["S-1-5-18", sid]);
			assert.deepEqual(evaluateWindowsDirectoryAbove(security, false), expected, entry);
		}
		assert.deepEqual(
			evaluateWindowsDirectoryAbove(windowsSecurity("S-1-5-20", "D:(A;OICI;FA;;;SY)", ["S-1-5-18"]), true),
			{
				kind: "owner",
				sid: "S-1-5-20",
			},
		);
		assert.deepEqual(evaluateWindowsDirectoryAbove(windowsSecurity("S-1-5-18", "", []), true), {
			kind: "unverified",
		});
	});

	test.skipIf(posix)("on Windows a worktree state folder later granted to another account is refused", async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		execFileSync("icacls", [stateDir, "/grant", "*S-1-5-32-545:(OI)(CI)M"], { windowsHide: true });
		refusalOf(await refusalFrom(readChainMarker(stateDir)), stateDir);
	});

	test.skipIf(posix)(
		"on Windows an image folder granted to another account after it was checked is refused",
		async () => {
			const imageDir = join(tempRoot(), "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");
			execFileSync("icacls", [imageDir, "/grant", "*S-1-5-32-545:(OI)(CI)M"], { windowsHide: true });
			refusalOf(await refusalFrom(readChainMarker(stateDir)), imageDir);
		},
	);

	test.skipIf(posix)(
		"on Windows, a state folder below a folder other accounts can rename is refused before anything is created, and the suggested command fixes it",
		async () => {
			const shared = join(tempRoot(), "shared");
			mkdirSync(shared);
			execFileSync("icacls", [shared, "/grant", "*S-1-5-32-545:(OI)(CI)M"], { windowsHide: true });
			const imageDir = join(shared, "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			const refusal = refusalOf(await refusalFrom(writeChainMarker(stateDir, marker(imageDir))), shared);
			assert.match(
				refusal.message,
				/another account or group \(BUILTIN\\Users, S-1-5-32-545\) can rename or delete the folder/u,
			);
			assert.match(refusal.message, /\/remove:g '\*S-1-5-32-545'/u, "the icacls command names it by SID");
			assert.deepEqual(readdirSync(shared), []);
			const command = /with: (icacls .*)$/u.exec(refusal.message)?.[1];
			assert.ok(command, refusal.message);
			execFileSync("powershell.exe", ["-NoProfile", "-Command", command], { windowsHide: true });
			await writeChainMarker(stateDir, marker(imageDir));
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		},
	);

	test.skipIf(posix)(
		"on Windows, a folder Atomic creates at the top of the system drive is private, though the drive lets every account modify new folders",
		async () => {
			const imageDir = join(`${process.env.SystemDrive ?? "C:"}\\`, `snap-private-${process.pid}-${Date.now()}`);
			roots.push(imageDir);
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		},
	);

	test.skipIf(posix)("on Windows, a link on the way to a state folder is refused", async () => {
		const root = tempRoot();
		mkdirSync(join(root, "real"));
		symlinkSync(join(root, "real"), join(root, "link"), "junction");
		const imageDir = join(root, "link", "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		const refusal = refusalOf(await refusalFrom(writeChainMarker(stateDir, marker(imageDir))), join(root, "link"));
		assert.match(refusal.message, /is a link/u);
		assert.deepEqual(readdirSync(join(root, "real")), []);
	});

	test.skipIf(!darwin)(
		"on macOS, a state folder granted to another account after it was checked is refused",
		async () => {
			const imageDir = join(tempRoot(), "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");
			execFileSync("/bin/chmod", ["+a", "group:everyone allow add_file", stateDir]);
			const refusal = refusalOf(await refusalFrom(readChainMarker(stateDir)), stateDir);
			assert.match(refusal.message, /its access control list gives group:everyone add_file \(entry 0\)/u);
		},
	);

	test.skipIf(!darwin)(
		"on macOS, an only_inherit entry is accepted on a folder above, refused on the state folder itself, and read-only or own-user entries are accepted",
		async () => {
			const parent = tempRoot();
			execFileSync("/bin/chmod", ["+a", "group:everyone allow add_file,only_inherit", parent]);
			const imageDir = join(parent, "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			execFileSync("/bin/chmod", ["-N", stateDir]);
			execFileSync("/bin/chmod", ["+a", "group:everyone allow read", stateDir]);
			execFileSync("/bin/chmod", ["+a", `user:${userInfo().username} allow add_file`, stateDir]);
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");
			execFileSync("/bin/chmod", ["+a", "group:everyone allow add_file,only_inherit", stateDir]);
			const refusal = refusalOf(await refusalFrom(readChainMarker(stateDir)), stateDir);
			assert.match(refusal.message, /its access control list gives group:everyone add_file/u);
		},
	);

	function windowsSystemTools(): {
		readonly icacls: string;
		readonly powershell: string;
		readonly env: NodeJS.ProcessEnv;
	} {
		const system32 = windowsSystem32();
		const powershell = windowsPowerShell();
		assert.ok(system32, "Windows System32 folder is available");
		assert.ok(powershell, "Windows PowerShell is available");
		const env: NodeJS.ProcessEnv = {
			...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH")),
			PATH: system32,
		};
		return { icacls: join(system32, "icacls.exe"), powershell, env };
	}

	test.skipIf(posix)(
		"on Windows, a state folder with a single quote in its name produces a PowerShell fix command that repairs it",
		async () => {
			const { icacls, powershell, env } = windowsSystemTools();
			const loose = join(tempRoot(), "bob's-loose");
			mkdirSync(loose);
			execFileSync(icacls, [loose, "/grant", "*S-1-5-32-545:(OI)(CI)M"], { windowsHide: true });
			const looseState = worktreeStateDir(loose, WORKTREE_ID);
			const refusal = refusalOf(await refusalFrom(readChainMarker(looseState)), loose);
			const command = /Fix it in PowerShell with: (.*)$/u.exec(refusal.message)?.[1];
			assert.ok(command, refusal.message);
			assert.ok(command.includes("bob''s-loose"), command);
			execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", command], {
				cwd: tempRoot(),
				env,
				windowsHide: true,
			});
			assert.equal((await readChainMarker(looseState))?.chain ?? "none", "none");
		},
	);

	test.skipIf(posix)(
		"on Windows, a nonexistent local device path is not refused as a network share while malformed UNC paths are",
		async () => {
			const missing = join(tempRoot(), "never-created");
			assert.equal(await assertPrivateStateFolder(`\\\\?\\${missing}`), false);
			for (const bad of ["\\\\a\\c:\\images", "\\\\?\\1:\\images", "\\\\?\\UNC\\server\\share\\images"]) {
				const refusal = refusalOf(await refusalFrom(assertPrivateStateFolder(bad)), bad);
				assert.match(refusal.message, /because it is on a network share/u);
			}
		},
	);

	test.skipIf(posix)(
		"on Windows, a malformed SID is never translated through PowerShell and is returned as written",
		async () => {
			for (const bad of ["';echo PWNED;'S-1-5-32-544", "S-1-5-32-544';echo PWNED;'"]) {
				assert.equal(await windowsAccountLabel(bad), bad);
			}
		},
	);

	test.skipIf(posix)(
		"on Windows, a folder above that grants another account delete-child or change-permissions is refused with that reason",
		async () => {
			const { icacls } = windowsSystemTools();
			const dcShared = join(tempRoot(), "dc-shared");
			mkdirSync(dcShared);
			execFileSync(icacls, [dcShared, "/grant", "*S-1-5-32-545:(DC)"], { windowsHide: true });
			const dcState = worktreeStateDir(join(dcShared, "images"), WORKTREE_ID);
			const dcRefusal = refusalOf(
				await refusalFrom(writeChainMarker(dcState, marker(join(dcShared, "images")))),
				dcShared,
			);
			assert.match(dcRefusal.message, /can rename or delete the folders in the folder/u);

			const wdacShared = join(tempRoot(), "wdac-shared");
			mkdirSync(wdacShared);
			execFileSync(icacls, [wdacShared, "/grant", "*S-1-5-32-545:(WDAC)"], { windowsHide: true });
			const wdacState = worktreeStateDir(join(wdacShared, "images"), WORKTREE_ID);
			const wdacRefusal = refusalOf(
				await refusalFrom(writeChainMarker(wdacState, marker(join(wdacShared, "images")))),
				wdacShared,
			);
			assert.match(wdacRefusal.message, /can change the permissions of the folder/u);
		},
	);

	test.skipIf(posix)(
		"on Windows, an existing extended-length local imageDir is accepted while a writable ancestor or extended UNC share is refused",
		async () => {
			const base = realpathSync(tempRoot());
			const imageDir = join(base, "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			const extendedImageDir = `\\\\?\\${imageDir}`;
			const extendedStateDir = `\\\\?\\${stateDir}`;
			const lowercaseDriveImageDir = `\\\\?\\${imageDir[0]!.toLowerCase()}${imageDir.slice(1)}`;
			assert.equal(await assertPrivateStateFolder(extendedImageDir), true);
			assert.equal(await assertPrivateStateFolder(lowercaseDriveImageDir), true);
			assert.equal((await readChainMarker(extendedStateDir))?.chain, "c1");

			// A writable-by-others ancestor under \\?\ is still refused, keeping the \\?\ prefix on that ancestor.
			const shared = join(base, "shared");
			mkdirSync(shared);
			const sharedImageDir = join(shared, "images");
			const sharedStateDir = worktreeStateDir(sharedImageDir, WORKTREE_ID);
			await writeChainMarker(sharedStateDir, marker(sharedImageDir));
			const system32 = windowsSystem32();
			assert.ok(system32 !== undefined, "Windows System32 folder was not found");
			execFileSync(join(system32, "icacls.exe"), [shared, "/grant", "*S-1-5-32-545:(OI)(CI)M"], {
				windowsHide: true,
			});
			const extendedShared = `\\\\?\\${shared}`;
			const refusal = refusalOf(
				await refusalFrom(assertPrivateStateFolder(`\\\\?\\${sharedImageDir}`)),
				extendedShared,
			);
			assert.match(
				refusal.message,
				/another account or group \(BUILTIN\\Users, S-1-5-32-545\) can rename or delete the folder/u,
			);

			// Extended-length UNC paths are still refused as network shares before touching the network.
			const uncImageDir = "\\\\?\\UNC\\atomic-test.invalid\\share\\images";
			const uncRefusal = refusalOf(await refusalFrom(assertPrivateStateFolder(uncImageDir)), uncImageDir);
			assert.match(uncRefusal.message, /because it is on a network share/u);
		},
	);
});
