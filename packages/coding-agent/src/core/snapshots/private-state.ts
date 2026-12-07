/**
 * Snapshot state folders (the snapshot image folder and each worktree's folder inside it) hold the markers that
 * decide which disk image a save reads and a restore replaces, so another account able to write them could point
 * Atomic at any file this user can reach. Like OpenSSH with `~/.ssh`, Atomic creates these folders private to this
 * account and refuses to trust one that another account owns or can write, or could rename or replace through a
 * folder above it. It never changes the permissions of a folder it did not create; the error names the folder and the
 * command that fixes it. Anything it cannot check, it refuses.
 */

import { execFile } from "node:child_process";
import type { BigIntStats, Stats } from "node:fs";
import { chmod, lstat, mkdir, readFile, readlink, realpath, rmdir, statfs } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createModuleRequire } from "../../utils/module-require.js";
import { removeAtomicCredentials } from "../atomic-credential-variables.ts";
import {
	evaluateWindowsDirectoryAbove,
	evaluateWindowsDirectorySecurity,
	readWindowsDirectorySecurityAsync,
	type WindowsDirectorySecurity,
	windowsAccessEntries,
} from "../tools/windows-directory-security.ts";
import { windowsPowerShell, windowsSystem32 } from "./host-tools.js";
import { SnapshotError } from "./types.js";

const PRIVATE_FOLDER_MODE = 0o700;

/** Principals a private folder may grant access to besides the user: SYSTEM, Administrators, CREATOR OWNER, OWNER RIGHTS. */
const TRUSTED_WINDOWS_SIDS = new Set(["S-1-5-18", "S-1-5-32-544", "S-1-3-0", "S-1-3-4"]);

const ABOVE_FIX = "Choose a snapshot folder under your home folder (set snapshots.imageDir).";

/**
 * macOS folders whose access control lists were read and found safe, mapped to their identity then, down to the change
 * time, which only the kernel sets there; a change to the list moves it. Windows keeps no such memo: anyone who can
 * write a folder's attributes can set its change time.
 */
const foundSafe = new Map<string, string>();

/** `folder`'s identity down to its change time in nanoseconds: a change to its owner, mode or permissions moves that. */
async function changeIdentity(folder: string): Promise<string> {
	const st = await lstat(folder, { bigint: true });
	return `${st.dev}:${st.ino}:${st.birthtimeNs}:${st.ctimeNs}`;
}

/** `value` as one POSIX shell word: single-quoted, each single quote written as '\''. */
export function shellWord(value: string): string {
	return `'${value.replace(/'/gu, "'\\''")}'`;
}

/**
 * The names Windows gives, in English, the accounts and groups a folder's permissions most often grant to others. A
 * message gives the name with the SID, which is what `icacls` takes on a Windows in any display language.
 */
const WELL_KNOWN_WINDOWS_ACCOUNTS: Readonly<Record<string, string>> = {
	"S-1-1-0": "Everyone",
	"S-1-5-2": "NT AUTHORITY\\NETWORK",
	"S-1-5-4": "NT AUTHORITY\\INTERACTIVE",
	"S-1-5-6": "NT AUTHORITY\\SERVICE",
	"S-1-5-7": "NT AUTHORITY\\ANONYMOUS LOGON",
	"S-1-5-11": "NT AUTHORITY\\Authenticated Users",
	"S-1-5-19": "NT AUTHORITY\\LOCAL SERVICE",
	"S-1-5-20": "NT AUTHORITY\\NETWORK SERVICE",
	"S-1-5-32-545": "BUILTIN\\Users",
	"S-1-5-32-546": "BUILTIN\\Guests",
	"S-1-5-32-547": "BUILTIN\\Power Users",
	"S-1-5-32-555": "BUILTIN\\Remote Desktop Users",
	"S-1-15-2-1": "APPLICATION PACKAGE AUTHORITY\\ALL APPLICATION PACKAGES",
};

/** The account or group name Windows gives `sid` (LookupAccountSid, through PowerShell), or `undefined`. */
function lookupWindowsAccountName(sid: string): Promise<string | undefined> {
	const powershell = windowsPowerShell();
	if (process.platform !== "win32" || powershell === undefined || !/^S-1(-\d+)+$/u.test(sid)) {
		return Promise.resolve(undefined);
	}
	return new Promise((done) =>
		execFile(
			powershell,
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`(New-Object System.Security.Principal.SecurityIdentifier('${sid}')).Translate([System.Security.Principal.NTAccount]).Value`,
			],
			{ windowsHide: true, timeout: 15_000, encoding: "utf8", env: removeAtomicCredentials(process.env) },
			(error, stdout) => done(error ? undefined : stdout.trim() || undefined),
		),
	);
}

/**
 * `sid` as a message names it: with its name, as in `NT AUTHORITY\Authenticated Users, S-1-5-11`, or alone when
 * Windows has no name for it.
 */
export async function windowsAccountLabel(sid: string): Promise<string> {
	const name = WELL_KNOWN_WINDOWS_ACCOUNTS[sid] ?? (await lookupWindowsAccountName(sid));
	return name === undefined ? sid : `${name}, ${sid}`;
}

/** `value` as one PowerShell argument: single-quoted, each single quote doubled. */
function powershellWord(value: string): string {
	return `'${value.replace(/'/gu, "''")}'`;
}

function errorCode(error: unknown): string {
	return (error as NodeJS.ErrnoException)?.code ?? String(error);
}

function notPrivate(folder: string, problem: string, fix: string): SnapshotError {
	return new SnapshotError({
		code: "state-folder-not-private",
		message:
			`Atomic won't use the snapshot state folder "${folder}" because ${problem}, so another account could ` +
			`change which disk image a save reads or a restore replaces. ${fix}`,
		retryable: false,
	});
}

/** The refusal for a folder on the way to `path` (or `path` itself) that Atomic could not look at. */
function cannotCheck(path: string, folder: string, error: unknown): SnapshotError {
	const which = folder === path ? "it" : `the folder "${folder}" above it`;
	return notPrivate(
		path,
		`Atomic couldn't check who can change ${which} (${errorCode(error)})`,
		`Check that you can open "${folder}", or choose a snapshot folder under your home folder (set snapshots.imageDir).`,
	);
}

/** Access for this user, SYSTEM and Administrators, as icacls takes it, inherited by everything inside. */
function privateGrants(currentSid: string): string[] {
	return [currentSid, "S-1-5-18", "S-1-5-32-544"].map((sid) => `*${sid}:(OI)(CI)F`);
}

/**
 * PowerShell commands that make `folder` private: take ownership when another account owns it, grant this user,
 * SYSTEM and Administrators, stop inheriting, then remove every other account's entries. Each step is its own icacls
 * run: one run that stops inheriting and grants leaves inherited entries in place, as explicit copies, on a folder
 * made at the top of C:\, whose entries are not marked as passed down automatically.
 */
async function windowsFix(folder: string): Promise<string> {
	const security = await readWindowsDirectorySecurityAsync(folder).catch(() => undefined);
	if (security === undefined) {
		return `Make it private to you, SYSTEM and Administrators (for example with icacls ${powershellWord(folder)} /inheritance:r).`;
	}
	const trusted = (sid: string): boolean => sid === security.currentSid || TRUSTED_WINDOWS_SIDS.has(sid);
	const others = [
		...new Set(security.accessRules.filter((rule) => rule.allow && !trusted(rule.sid)).map((r) => r.sid)),
	];
	const icacls = `icacls ${powershellWord(folder)}`;
	const commands: string[] = [];
	if (!trusted(security.ownerSid)) {
		commands.push(`${icacls} /setowner ${powershellWord(`*${security.currentSid}`)}`);
	}
	commands.push(`${icacls} /grant:r ${privateGrants(security.currentSid).map(powershellWord).join(" ")}`);
	commands.push(`${icacls} /inheritance:r`);
	if (others.length > 0)
		commands.push(`${icacls} /remove:g ${others.map((sid) => powershellWord(`*${sid}`)).join(" ")}`);
	return `Fix it in PowerShell with: ${commands.join("; ")}`;
}

/**
 * Throws `state-folder-not-private` unless `folder` is a real folder (not a link) that this account owns, that no
 * other account can write, and that no other account could rename or replace through a folder above it. Returns false
 * when the folder does not exist. Nothing is created or changed.
 */
export async function assertPrivateStateFolder(folder: string): Promise<boolean> {
	const path = resolve(folder);
	if (isNetworkSharePath(path)) throw notPrivate(path, "it is on a network share", LOCAL_DISK_FIX);
	let st: Stats;
	try {
		st = await lstat(path);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return false;
		throw cannotCheck(path, path, error);
	}
	if (st.isSymbolicLink() || !st.isDirectory()) {
		throw notPrivate(path, "it is not a real folder", "Move it aside and let Atomic create the folder again.");
	}
	if (process.platform === "win32") {
		const foreign = await foreignFileSystem(path).catch((error: unknown) => `can't be checked (${errorCode(error)})`);
		if (foreign !== undefined) throw notPrivate(path, `it ${foreign}`, LOCAL_DISK_FIX);
		const refusal = await windowsStateFolderRefusal(path);
		if (refusal !== undefined) throw notPrivate(path, refusal, await windowsFix(path));
	} else {
		const refusal = await posixFolderRefusal(path, st);
		if (refusal !== undefined) throw refusal;
	}
	await assertFoldersAboveKeepPath(path, false);
	return true;
}

/** Why the POSIX folder `path` (with `st` its lstat) is not private to this account, or `undefined` when it is. */
async function posixFolderRefusal(path: string, st: Stats): Promise<SnapshotError | undefined> {
	const foreign = await foreignFileSystem(path).catch((error: unknown) => `can't be checked (${errorCode(error)})`);
	if (foreign !== undefined) return notPrivate(path, `it ${foreign}`, LOCAL_DISK_FIX);
	const layer = await overlayLayerRefusal(path, path, new Set()).catch((error: unknown) =>
		cannotCheck(path, path, error),
	);
	if (layer !== undefined) return layer;
	const uid = process.getuid?.();
	if (uid !== undefined && st.uid !== uid) {
		return notPrivate(
			path,
			`it is owned by another account (uid ${st.uid}, not ${uid})`,
			`Fix it with: sudo chown "$(id -u)" ${shellWord(path)} && chmod go-w ${shellWord(path)}`,
		);
	}
	const mode = (st.mode & 0o777).toString(8).padStart(4, "0");
	if ((st.mode & 0o002) !== 0) {
		return notPrivate(
			path,
			`other accounts can write it (mode ${mode})`,
			`Fix it with: chmod go-w ${shellWord(path)}`,
		);
	}
	if ((st.mode & 0o020) !== 0) {
		return notPrivate(
			path,
			`it is group-writable (mode ${mode}; ${UMASK_002_NOTE})`,
			`Fix it with: chmod g-w ${shellWord(path)}`,
		);
	}
	if (process.platform === "darwin") {
		const grant = await macosAclGrant(path, true);
		if (grant !== undefined) {
			return notPrivate(
				path,
				`its access control list ${grant.text}`,
				grant.index === undefined
					? `Fix it with: chmod -N ${shellWord(path)}`
					: `Fix it with: chmod -a# ${grant.index} ${shellWord(path)}`,
			);
		}
	}
	return undefined;
}

/** Adds `start` and every folder above it to `folders` (folder -> lstat); one that can't be looked at refuses `path`. */
async function addFolderAndAbove(path: string, folders: Map<string, Stats>, start: string): Promise<void> {
	for (let folder = start; ; folder = dirname(folder)) {
		const check = extendedVolumeRoot(folder);
		if (!folders.has(check)) {
			try {
				folders.set(check, await lstat(check));
			} catch (error) {
				throw cannotCheck(path, check, error);
			}
		}
		if (dirname(folder) === folder) break;
	}
}

/**
 * A link's target, as written, can pass through other folders and links that are on neither the path nor its real
 * path (a -> x/b, x/b -> ../y puts x on the way): whoever can write one of them can send the path elsewhere. Adds
 * those to `folders` too, following each link among them as the kernel does, at most 40 of them. A link whose target
 * can't be followed safely refuses `path`. blockdiff's output-folder check walks the same way (`folders_on_the_way`).
 */
async function addFoldersBehindLinks(path: string, folders: Map<string, Stats>): Promise<void> {
	const followed = new Set<string>();
	for (let pending = [...folders.keys()]; pending.length > 0; ) {
		const link = pending.pop()!;
		if (!folders.get(link)!.isSymbolicLink() || followed.has(link)) continue;
		followed.add(link);
		if (followed.size > 40) throw cannotCheck(path, link, "ELOOP");
		let target: string;
		try {
			const written = await readlink(link);
			// The kernel takes ".." after a folder from wherever that folder leads now, so a folder that is (or becomes) a
			// link changes where the target goes without being a folder on the way; resolving the spelling would skip it.
			// Only ".." at the start of a relative target is taken as written: it climbs from the folder the link is
			// really in, which holds no links.
			const parts = written.split("/").filter((part) => part !== "" && part !== ".");
			const firstName = parts.findIndex((part) => part !== "..");
			if (firstName !== -1 && (isAbsolute(written) ? parts.includes("..") : parts.slice(firstName).includes(".."))) {
				throw new Error(`a link whose target goes back up with ".." after a folder: ${written}`);
			}
			// The kernel reads a relative target from the folder the link is really in, not the one it was named through.
			target = resolve(await realpath(dirname(link)), written);
			if ((await realpath(target)) !== (await realpath(link))) {
				throw new Error("a link whose target resolves differently from how it is written");
			}
		} catch (error) {
			throw cannotCheck(path, link, error instanceof Error && !("code" in error) ? error.message : error);
		}
		const before = new Set(folders.keys());
		await addFolderAndAbove(path, folders, target);
		for (const folder of folders.keys()) if (!before.has(folder)) pending.push(folder);
	}
}

/**
 * On Windows, libuv's `lstat` fails with `EISDIR` on an extended-length volume root (`\\?\X:\`), whereas `X:\` names
 * the same root directory and works for `lstat`, `realpath`, file-system checks, and ACL reads. Only an extended-length
 * volume root is mapped; every path below it keeps its prefix unchanged.
 */
function extendedVolumeRoot(folder: string): string {
	if (process.platform !== "win32") return folder;
	const root = /^\\\\\?\\([A-Za-z]:\\)$/u.exec(folder);
	return root === null ? folder : root[1]!;
}

/**
 * Refuses a state folder that another account could swap out by renaming or replacing a folder above it, as OpenSSH
 * checks the folders above a key file: every folder on the way to it, as written and as resolved. With `creating`,
 * the folders nearest `path` may not exist yet (they are the ones about to be created); any other folder that can't
 * be looked at is refused.
 *
 * - POSIX: each folder must belong to this account or root and be writable by no other account, unless it is a sticky
 *   folder such as /tmp, where nobody else can rename or remove what this account made. A link on the way must belong
 *   to this account or root. On macOS, no access control entry may give another account a right to change it.
 * - Windows: no other account may own a folder on the way, rename or delete it, rename or delete what it holds, or
 *   change its permissions. A link on the way is refused: Windows reads the permissions of where it points, not its own.
 */
async function assertFoldersAboveKeepPath(path: string, creating: boolean): Promise<void> {
	const folders = new Map<string, Stats>();
	let nearest: string | undefined;
	for (let folder = dirname(path); ; folder = dirname(folder)) {
		const check = extendedVolumeRoot(folder);
		try {
			folders.set(check, await lstat(check));
			nearest ??= check;
		} catch (error) {
			if (!(creating && nearest === undefined && errorCode(error) === "ENOENT"))
				throw cannotCheck(path, check, error);
		}
		if (dirname(folder) === folder) break;
	}
	let resolved: string;
	try {
		resolved = await realpath(nearest!);
	} catch (error) {
		throw cannotCheck(path, nearest!, error);
	}
	await addFolderAndAbove(path, folders, resolved);
	if (process.platform !== "win32") await addFoldersBehindLinks(path, folders);
	const refusals = await Promise.all(
		[...folders].map(([folder, st]) =>
			(process.platform === "win32" ? windowsFolderAboveRefusal : posixFolderAboveRefusal)(path, folder, st).catch(
				(error: unknown) => cannotCheck(path, folder, error),
			),
		),
	);
	const refusal = refusals.find((found) => found !== undefined);
	if (refusal !== undefined) throw refusal;
}

async function posixFolderAboveRefusal(
	path: string,
	folder: string,
	st: Stats,
	which = `the folder "${folder}" above it`,
	overlays: ReadonlySet<string> = new Set(),
	strict = false,
): Promise<SnapshotError | undefined> {
	const uid = process.getuid?.();
	if (uid === undefined) return undefined;
	if (!st.isSymbolicLink()) {
		const foreign = await foreignFileSystem(folder);
		if (foreign !== undefined) return notPrivate(path, `${which} ${foreign}`, LOCAL_DISK_FIX);
	}
	if (st.uid !== 0 && st.uid !== uid) {
		return notPrivate(
			path,
			`${which} belongs to another account (uid ${st.uid}), which could replace it`,
			"Choose a snapshot folder under your home folder (set snapshots.imageDir), or have that folder's owner hand it to you or to root.",
		);
	}
	if (st.isSymbolicLink()) return undefined;
	const mode = (st.mode & 0o777).toString(8).padStart(4, "0");
	switch (folderAboveProblem(st.mode, st.uid, uid)) {
		case "others-can-write":
			return notPrivate(
				path,
				`other accounts can write ${which} (mode ${mode}), so they could rename or replace it`,
				`Fix it with: chmod go-w ${shellWord(folder)}, or choose a snapshot folder under your home folder (set snapshots.imageDir).`,
			);
		case "group-can-write":
			return notPrivate(
				path,
				`${which} is group-writable and not sticky (mode ${mode}; ${UMASK_002_NOTE}), so the other members of its group could rename or replace it`,
				`Fix it with: chmod g-w ${shellWord(folder)}, or choose a snapshot folder under your home folder (set snapshots.imageDir).`,
			);
	}
	if (process.platform === "darwin") {
		const grant = await macosAclGrant(folder, false);
		if (grant !== undefined) {
			const sudo = st.uid === 0 && uid !== 0 ? "sudo " : "";
			return notPrivate(
				path,
				`the access control list of ${which} ${grant.text}`,
				`Fix it with: ${sudo}${grant.index === undefined ? "chmod -N" : `chmod -a# ${grant.index}`} ${shellWord(folder)}, or choose a snapshot folder under your home folder (set snapshots.imageDir).`,
			);
		}
	}
	return overlayLayerRefusal(path, folder, overlays, strict);
}

/**
 * Why the Windows state folder `path` isn't private, read again on every check, as on Linux and macOS: a grant added
 * later counts, and so does one on a folder inside a folder already checked. The resolved access rules must match the
 * SDDL entry by entry, as for the folders above.
 */
async function windowsStateFolderRefusal(path: string): Promise<string | undefined> {
	const security = await readWindowsSecurityNow(path);
	if (security === undefined) return "its ownership could not be verified";
	return windowsAccessEntries(security) === undefined
		? "its access control list could not be verified"
		: evaluateWindowsDirectorySecurity(security);
}

/**
 * `folder`'s security descriptor as it is now: a read of its own, shared with no other check and kept for none. A
 * folder's change time can't key a cache of its permissions on Windows, where anyone who can write its attributes
 * can set it.
 */
function readWindowsSecurityNow(folder: string): Promise<WindowsDirectorySecurity | undefined> {
	return readWindowsDirectorySecurityAsync(folder, { fresh: true });
}

async function windowsFolderAboveRefusal(path: string, folder: string, st: Stats): Promise<SnapshotError | undefined> {
	if (st.isSymbolicLink()) {
		const target = await realpath(folder).catch(() => undefined);
		return notPrivate(
			path,
			`the folder "${folder}" above it is a link, and Windows can't tell Atomic who may replace a link`,
			target === undefined
				? "Set snapshots.imageDir to a path without links."
				: `Set snapshots.imageDir to a path without links, such as one under "${target}".`,
		);
	}
	const foreign = await foreignFileSystem(folder);
	if (foreign !== undefined) return notPrivate(path, `the folder "${folder}" above it ${foreign}`, LOCAL_DISK_FIX);
	const security = await readWindowsSecurityNow(folder);
	if (security === undefined) {
		return notPrivate(path, `Atomic couldn't read who can change the folder "${folder}" above it`, ABOVE_FIX);
	}
	const right = evaluateWindowsDirectoryAbove(security, dirname(folder) === folder);
	if (right === undefined) return undefined;
	const at = `the folder "${folder}" above it`;
	switch (right.kind) {
		case "unverified":
			return notPrivate(path, `Atomic couldn't verify who can change ${at}`, ABOVE_FIX);
		case "owner":
			return notPrivate(
				path,
				`${at} belongs to another account or group (${await windowsAccountLabel(right.sid)}), which could rename or replace what it holds`,
				`${ABOVE_FIX} Or, as an administrator, make Administrators its owner in PowerShell with: icacls ${powershellWord(folder)} /setowner ${powershellWord("*S-1-5-32-544")}`,
			);
		default: {
			const action =
				right.kind === "delete"
					? `rename or delete ${at}`
					: right.kind === "delete-child"
						? `rename or delete the folders in ${at}`
						: `change the permissions of ${at}`;
			return notPrivate(
				path,
				`another account or group (${await windowsAccountLabel(right.sid)}) can ${action}`,
				`${ABOVE_FIX} Or remove its access in PowerShell (as an administrator if the folder isn't yours) with: icacls ${powershellWord(folder)} /inheritance:d; icacls ${powershellWord(folder)} /remove:g ${powershellWord(`*${right.sid}`)}`,
			);
		}
	}
}

interface NativeAttributeBinding {
	hasExtendedAttribute?: (path: string, name: string) => Promise<boolean>;
}

/** Whether `folder` itself has the extended attribute `name` (Linux only), through Atomic's native module. */
async function hasExtendedAttribute(folder: string, name: string): Promise<boolean> {
	const binding = createModuleRequire(import.meta.url)("@bastani/atomic-natives") as NativeAttributeBinding;
	if (typeof binding.hasExtendedAttribute !== "function") {
		throw new Error("this build of Atomic can't read extended attributes; reinstall Atomic");
	}
	return binding.hasExtendedAttribute(folder, name);
}

const ZFS = 0x2fc12fc1;
const OVERLAYFS = 0x794c7630;
/**
 * SquashFS, EROFS and ISO 9660: read-only, so nobody can change them through the mount. The mount doesn't vouch for
 * what it reads, though: whoever can write the image file or device behind it can change what it shows.
 */
const READ_ONLY_LINUX_FILE_SYSTEMS = new Set([0x73717368, 0xe0f5e1e2, 0x9660]);

/**
 * Linux file systems (statfs `f_type`) whose access rules the permission bits and POSIX access control lists describe
 * in full, checked by this machine's kernel: ext2/3/4, XFS, btrfs, tmpfs, ramfs, F2FS, bcachefs, overlayfs and ZFS, and
 * the read-only SquashFS, EROFS and ISO 9660, which nobody can change through the mount (they are the lower layers of
 * live systems)
 * (which on Linux keeps no NFSv4 access control lists of its own; a build that does is refused below). Overlayfs, a
 * container's root file system, is judged by owner and mode like the rest, as OpenSSH, PostgreSQL and GnuPG judge their
 * private folders. Those are the merged view's permissions: whoever can write the overlay's layer folders (the
 * container engine's owner, or anyone who can write a share a layer is on) can still change a folder, and the kernel
 * doesn't stop changes to the layers of a mounted overlay. The guide names who that is.
 */
const LOCAL_LINUX_FILE_SYSTEMS = new Set([
	...READ_ONLY_LINUX_FILE_SYSTEMS,
	0xef53,
	0x58465342,
	0x9123683e,
	0x01021994,
	0x858458f6,
	0xf2f52010,
	0xca451a4e,
	OVERLAYFS,
	ZFS,
]);

/** File systems a snapshot folder may be refused for, named as `mount` shows them, with their article. */
const LINUX_FILE_SYSTEM_NAMES: ReadonlyMap<number, string> = new Map([
	[0x6969, "an NFS"],
	[0xff534d42, "a CIFS"],
	[0xfe534d42, "an SMB"],
	[0x517b, "an SMB"],
	[0x65735546, "a FUSE"],
	[0x01021997, "a 9p"],
	[0x00c36400, "a Ceph"],
	[0x5346414f, "an AFS"],
	[0x6b414653, "an AFS"],
	[0xf15f, "an eCryptfs"],
	[0x4d44, "a FAT"],
	[0x2011bab0, "an exFAT"],
	[0x7366746e, "an NTFS"],
	[0x0187, "an autofs"],
]);

const LOCAL_DISK_FIX =
	"Set snapshots.imageDir to a folder on a local disk; snapshot storage (file://, s3://, …) can still live on a network share.";

/** File systems with the permissions Atomic checks: on macOS, besides being local (`MNT_LOCAL`); on Windows, on a local drive. */
const MACOS_FILE_SYSTEMS = new Set(["apfs", "hfs"]);
const WINDOWS_FILE_SYSTEMS = new Set(["NTFS", "ReFS"]);

/**
 * Makes the folder this process just made, `dev` and `ino` as it was made, private through one descriptor of it: no
 * access control entry, then mode 0700, checked. Atomic's native module refuses another folder at the name.
 */
async function makeFolderPrivate(folder: string, dev: bigint, ino: bigint): Promise<void> {
	const binding = createModuleRequire(import.meta.url)("@bastani/atomic-natives") as {
		makeFolderPrivate?: (path: string, expectedDevice?: string, expectedInode?: string) => Promise<void>;
	};
	if (typeof binding.makeFolderPrivate !== "function") {
		throw new Error("this build of Atomic can't make a folder private; reinstall Atomic");
	}
	await binding.makeFolderPrivate(folder, dev.toString(), ino.toString());
}

interface NativeFileSystemBinding {
	fileSystemOf?: (path: string) => Promise<{ name: string; local: boolean; ignoresOwnership?: boolean }>;
}

/** The file system holding `folder` on macOS or Windows, through Atomic's native module. */
async function nativeFileSystemOf(
	folder: string,
): Promise<{ name: string; local: boolean; ignoresOwnership?: boolean }> {
	const binding = createModuleRequire(import.meta.url)("@bastani/atomic-natives") as NativeFileSystemBinding;
	if (typeof binding.fileSystemOf !== "function") {
		throw new Error("this build of Atomic can't read file systems; reinstall Atomic");
	}
	return binding.fileSystemOf(folder);
}

/** True for a Windows path on a network share (`\\server\share\...` or `\\?\UNC\...`), not a local device path. */
function isNetworkSharePath(path: string): boolean {
	return process.platform === "win32" && path.startsWith("\\\\") && !/^\\\\[?.]\\[a-z]:/iu.test(path);
}

/**
 * Why the permissions Atomic checks can't tell who may change `folder`, or `undefined` when they
 * can: it must be on a local disk whose file system keeps them. On a network share (NFS, SMB, AFP, WebDAV) or a
 * userspace file system (FUSE), the server or daemon decides, whatever this machine shows. Says what it is, such as
 * "is on an NFS file system".
 *
 * - Linux: the statfs type must be a local file system Atomic knows (and ZFS must carry no NFSv4 access control list).
 * - macOS: the file system must be marked local, be APFS or HFS+, and not be mounted to ignore ownership.
 * - Windows: the folder's volume must be a local drive (not a network drive or share) formatted NTFS or ReFS.
 */
async function foreignFileSystem(folder: string): Promise<string | undefined> {
	if (process.platform === "linux") {
		const { type } = await statfs(folder);
		if (!LOCAL_LINUX_FILE_SYSTEMS.has(type)) {
			const name = LINUX_FILE_SYSTEM_NAMES.get(type);
			return name === undefined
				? `is on a file system Atomic doesn't know to be a local disk (type 0x${type.toString(16)})`
				: `is on ${name} file system, where the permissions Atomic can see don't decide who can change it`;
		}
		if (type === ZFS) {
			for (const name of ["system.nfs4_acl", "system.nfs4_acl_xdr"]) {
				if (await hasExtendedAttribute(folder, name)) {
					return "has an NFSv4 access control list, which its permissions don't describe";
				}
			}
		}
		return undefined;
	}
	if (process.platform !== "darwin" && process.platform !== "win32") return undefined;
	if (isNetworkSharePath(folder)) return "is on a network share";
	const { name, local, ignoresOwnership } = await nativeFileSystemOf(folder);
	if (!local) {
		return process.platform === "win32"
			? `is on a network drive${name === "" ? "" : ` (${name})`}`
			: `is on a file system that isn't a local disk (${name})`;
	}
	if (!(process.platform === "win32" ? WINDOWS_FILE_SYSTEMS : MACOS_FILE_SYSTEMS).has(name)) {
		return `is on a file system that doesn't keep the permissions Atomic checks (${name})`;
	}
	if (ignoresOwnership === true) {
		return 'is on a volume that ignores ownership ("Ignore ownership on this volume" in Finder\'s Get Info), so who owns it means nothing';
	}
	return undefined;
}

/** An overlay mount as /proc/self/mountinfo lists it: where it is mounted, the folder of it mounted there, its layers. */
export interface OverlayMount {
	mountPoint: string;
	root: string;
	layers: string[];
}

/** `text` with mountinfo's octal escapes (`\040` for a space) turned back into characters. */
function unescapeMountInfo(text: string): string {
	return text.replace(/\\([0-7]{3})/gu, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

/**
 * The overlay mounts in mountinfo `text`, with their lower, data-only and upper layer folders. blockdiff's output-folder
 * check (`overlay::mounts` in crates/blockdiff/src/output_folder.rs) reads them the same way;
 * test/fixtures/overlay-mountinfo-vectors.txt holds the cases both are tested on.
 */
export function overlayMounts(text: string): OverlayMount[] {
	const mounts: OverlayMount[] = [];
	for (const line of text.split("\n")) {
		const separator = line.indexOf(" - ");
		if (separator === -1) continue;
		const fields = line.slice(0, separator).split(" ");
		const [type, , superOptions = ""] = line.slice(separator + 3).split(" ");
		if (type !== "overlay" || fields.length < 5) continue;
		const layers: string[] = [];
		for (const option of superOptions.split(",")) {
			const equals = option.indexOf("=");
			const key = option.slice(0, equals);
			const value = option.slice(equals + 1);
			if (key === "lowerdir") {
				// Colons separate layers ("::" before data-only ones). A colon inside a folder's name shows as "\134:" (an
				// escaped "\:") or "\072", so split before unescaping, then turn "\:" back into ":".
				for (const layer of value.split(/(?<!\\134):/u)) {
					if (layer !== "") layers.push(unescapeMountInfo(layer).replace(/\\:/gu, ":"));
				}
			} else if (key === "lowerdir+" || key === "datadir+" || key === "upperdir") {
				layers.push(unescapeMountInfo(value));
			}
		}
		mounts.push({ mountPoint: unescapeMountInfo(fields[4]!), root: unescapeMountInfo(fields[3]!), layers });
	}
	return mounts;
}

/**
 * On a host, the owner and mode of a folder on overlayfs are only the merged view's: whoever can write one of the
 * overlay's layer folders can change it all the same. When /proc/self/mountinfo names the overlay's layers by absolute
 * paths that are visible here, the checks for a folder above the state folder apply to the folder's counterpart in
 * each layer and to every folder above that. In each layer, the first counterpart that exists must also let no other
 * account add a name (not even in a sticky folder) when it is the state folder's own or stands above a missing one:
 * a name added there shows in the state folder, or creates the missing folder. Layers that aren't visible, as inside
 * a container, whose layers are paths in the host's namespace, are skipped, so this only ever adds refusals. `overlays`
 * holds the mount points of the overlays whose layers are being checked further up, so an overlay whose layers sit
 * inside it (a live system's "/") is checked once.
 */
async function overlayLayerRefusal(
	path: string,
	folder: string,
	overlays: ReadonlySet<string>,
	strict = false,
): Promise<SnapshotError | undefined> {
	if (process.platform !== "linux" || (await statfs(folder)).type !== OVERLAYFS) return undefined;
	const real = await realpath(folder);
	let mount: OverlayMount | undefined;
	for (const candidate of overlayMounts(await readFile("/proc/self/mountinfo", "utf8"))) {
		const under =
			real === candidate.mountPoint ||
			real.startsWith(candidate.mountPoint === "/" ? "/" : `${candidate.mountPoint}/`);
		if (under && (mount === undefined || candidate.mountPoint.length >= mount.mountPoint.length)) mount = candidate;
	}
	if (mount === undefined || overlays.has(mount.mountPoint)) return undefined;
	if (overlays.size >= 8) return cannotCheck(path, folder, "ELOOP");
	const checking = new Set([...overlays, mount.mountPoint]);
	const inside = join(mount.root, relative(mount.mountPoint, real));
	for (const layer of mount.layers) {
		if (!isAbsolute(layer)) continue;
		// The layer as its path leads here now, links followed. A path that leads nowhere here (a container's, or a link
		// to nothing) is not visible: the merged folder's own permissions are what can be checked.
		let resolvedLayer: string;
		try {
			resolvedLayer = await realpath(layer);
			if (!(await lstat(resolvedLayer)).isDirectory()) continue;
		} catch (error) {
			if (errorCode(error) === "ENOENT") continue;
			return cannotCheck(path, layer, error);
		}
		// Named through links: every folder and link the path passes on the way to the layer, as written, as resolved,
		// and through each link's target as the kernel follows it, must be stable too, so nobody else can point the
		// path elsewhere.
		if (resolvedLayer !== layer) {
			const onTheWay = new Map<string, Stats>();
			try {
				await addFolderAndAbove(path, onTheWay, layer);
				await addFolderAndAbove(path, onTheWay, resolvedLayer);
				await addFoldersBehindLinks(path, onTheWay);
			} catch (error) {
				if (error instanceof SnapshotError) return error;
				throw error;
			}
			for (const [above, st] of onTheWay) {
				const which = `the folder "${above}" on the way to an overlay layer behind it`;
				const refusal = await posixFolderAboveRefusal(path, above, st, which, checking);
				if (refusal !== undefined) return refusal;
			}
		}
		let missing = false;
		let first = true;
		for (let counterpart = resolve(join(resolvedLayer, inside)); ; counterpart = dirname(counterpart)) {
			let st: Stats | undefined;
			try {
				st = await lstat(counterpart);
			} catch (error) {
				if (!(first && errorCode(error) === "ENOENT")) return cannotCheck(path, counterpart, error);
				missing = true;
			}
			if (st !== undefined) {
				const which = `the overlay layer folder "${counterpart}" behind it`;
				// The first counterpart that exists: the state folder's own, or the nearest folder above one missing from
				// this layer. No other account may add entries to it, sticky or not, and the same holds behind it when it is
				// itself on an overlay.
				const strictHere = first && (missing || strict || folder === path);
				if (strictHere) {
					const refusal = await addsNamesRefusal(path, counterpart, st, which);
					if (refusal !== undefined) return refusal;
				}
				first = false;
				const refusal = await posixFolderAboveRefusal(path, counterpart, st, which, checking, strictHere);
				if (refusal !== undefined) return refusal;
			}
			if (dirname(counterpart) === counterpart) break;
		}
	}
	return undefined;
}

/**
 * Why another account could add a name to `folder` (its lstat `st`), even where the sticky bit stops it renaming
 * others' names, or `undefined` when none can: it is writable by other accounts or by its group (also the user's own
 * private group; see {@link folderAboveProblem}). A read-only file system lets nobody add names through the mount.
 */
async function addsNamesRefusal(
	path: string,
	folder: string,
	st: Stats,
	which: string,
): Promise<SnapshotError | undefined> {
	if (READ_ONLY_LINUX_FILE_SYSTEMS.has((await statfs(folder)).type)) return undefined;
	const mode = (st.mode & 0o7777).toString(8).padStart(4, "0");
	if ((st.mode & 0o002) !== 0) {
		return notPrivate(
			path,
			`other accounts can add entries to ${which} (mode ${mode})`,
			`Fix it with: chmod go-w ${shellWord(folder)}, or choose a snapshot folder under your home folder (set snapshots.imageDir).`,
		);
	}
	if ((st.mode & 0o020) !== 0) {
		return notPrivate(
			path,
			`the other members of its group can add entries to ${which}, which is group-writable (mode ${mode}; ${UMASK_002_NOTE})`,
			`Fix it with: chmod g-w ${shellWord(folder)}, or choose a snapshot folder under your home folder (set snapshots.imageDir).`,
		);
	}
	return undefined;
}

/** A macOS access control entry granting another account a right to change a folder, as `ls -le` prints it. */
export interface MacosAclGrant {
	/** For example "gives group:staff add_file,delete (entry 2)". */
	text: string;
	/** The entry's position for `chmod -a#`, or undefined when the list couldn't be read (fixed by `chmod -N`). */
	index: number | undefined;
}

/** One entry line of macOS `ls -le`: index, account (`user:NAME`, `group:NAME` or a UUID), kind, rights and flags. */
const MACOS_ACL_ENTRY = /^ (\d+): (.+?)(?: inherited)? (allow|deny|unknown) ([a-z_,]*)$/u;

/** Rights that let an account add, remove or rename entries in a folder, rename the folder, or take it over. */
const MACOS_CHANGE_RIGHTS = new Set([
	"add_file",
	"add_subdirectory",
	"delete",
	"delete_child",
	"writesecurity",
	"chown",
]);

/** Rights that let an account modify a regular file in place or take over its permissions. */
const MACOS_FILE_WRITE_RIGHTS = new Set([
	"write",
	"append",
	"writeattr",
	"writeextattr",
	"writesecurity",
	"chown",
	"delete",
]);

/**
 * The first access control entry on `folder` that gives an account other than this user or root a right to change
 * it, read with `/bin/ls -led` (mode bits alone don't show these grants). For a folder above the state folder
 * (`itself` false), entries that only pass to new folders inside it are skipped. `folder` may also be a file or a
 * link: `ls` names a right to remove it `delete` there too, and calls the rights to its contents `write` and `append`.
 */
export async function macosAclGrant(
	folder: string,
	itself: boolean,
	changeRights: ReadonlySet<string> = MACOS_CHANGE_RIGHTS,
): Promise<MacosAclGrant | undefined> {
	const kindKey = changeRights === MACOS_FILE_WRITE_RIGHTS ? "file" : itself ? "itself" : "above";
	const key = `${kindKey}:${folder}`;
	const unreadable = { text: "could not be read", index: undefined };
	const before = await changeIdentity(folder);
	if (foundSafe.get(key) === before) return undefined;
	const output = await new Promise<string>((done, fail) => {
		execFile(
			"/bin/ls",
			["-led", "--", folder],
			{ env: { LC_ALL: "C" }, encoding: "utf8", maxBuffer: 1024 * 1024 },
			(error, stdout) => (error ? fail(error) : done(stdout)),
		);
	});
	// Keep a pass only for an identity the folder had both before and after the read: a list that changed meanwhile
	// was read for this check, but isn't the one kept.
	const keep = (await changeIdentity(folder)) === before;
	const lines = output.split("\n");
	if (lines.at(-1) === "") lines.pop();
	if (!/^[-dl]/u.test(lines[0] ?? "")) return unreadable;
	let me: string | undefined;
	try {
		me = userInfo().username;
	} catch {
		me = undefined;
	}
	for (const [index, line] of lines.slice(1).entries()) {
		const entry = MACOS_ACL_ENTRY.exec(line);
		if (entry === null || Number(entry[1]) !== index || entry[3] === "unknown") return unreadable;
		const [, , account, kind, words] = entry;
		const rights = words!.split(",");
		if (kind === "deny" || (!itself && rights.includes("only_inherit"))) continue;
		if (account === "user:root" || (me !== undefined && account === `user:${me}`)) continue;
		const granted = rights.filter((right) => changeRights.has(right));
		if (granted.length > 0) return { text: `gives ${account} ${granted.join(",")} (entry ${index})`, index };
	}
	if (keep) foundSafe.set(key, before);
	return undefined;
}

/** Why a group-writable folder exists at all, for the refusal that names it. */
const UMASK_002_NOTE = "a shell with umask 002, the Ubuntu default, creates folders like this";

/** Why a folder fails {@link folderAboveProblem}'s rule. */
export type FolderPermissionProblem = "owned-by-another" | "others-can-write" | "group-can-write";

/**
 * True when the regular file at `filePath` (with `stat` from its open descriptor) is owned by trusted principals and
 * cannot be written in place by another account on the current platform.
 */
export async function isPrivateRegularFile(filePath: string, stat: BigIntStats): Promise<boolean> {
	if (!stat.isFile()) return false;
	if (process.platform === "win32") {
		const security = await readWindowsSecurityNow(filePath);
		if (security === undefined) return false;
		if (windowsAccessEntries(security) === undefined) return false;
		return evaluateWindowsDirectorySecurity(security) === undefined;
	}
	const uid = process.getuid?.();
	if (uid !== undefined && stat.uid !== BigInt(uid)) return false;
	// Writable by other accounts or by the other members of its group, the account's own private group included, as
	// folderAboveProblem rules for folders. On Linux the group bits show an access control list's mask, so a file they
	// leave unwritable is unwritable by every named user and group too.
	if ((stat.mode & 0o022n) !== 0n) return false;
	if (process.platform === "darwin") {
		if ((await macosAclGrant(filePath, true, MACOS_FILE_WRITE_RIGHTS)) !== undefined) return false;
	}
	return true;
}

/**
 * The permission rule every folder above a state folder must meet, and every folder on the way to a blockdiff output
 * (`folder_problem` in crates/blockdiff/src/output_folder.rs; test/fixtures/folder-permission-vectors.txt holds the
 * cases both are tested on): owned by this account (`me`) or root, and writable by other accounts or by the other
 * members of its group only when it is sticky. A group-writable folder is refused even when the group is the account's
 * own private group: telling that nobody else is in a group would mean trusting every source of group membership the
 * system has, and `chmod g-w` fixes such a folder.
 */
export function folderAboveProblem(mode: number, owner: number, me: number): FolderPermissionProblem | undefined {
	if (owner !== 0 && owner !== me) return "owned-by-another";
	if ((mode & 0o1000) !== 0) return undefined;
	if ((mode & 0o002) !== 0) return "others-can-write";
	if ((mode & 0o020) !== 0) return "group-can-write";
	return undefined;
}

/** Makes a folder this call created private, in the steps `windowsFix` gives (see there why they are separate runs). */
async function restrictWindowsFolder(path: string): Promise<void> {
	const system32 = windowsSystem32();
	// Without Windows' own folder, nothing is run: the check that follows refuses a folder that isn't private.
	if (system32 === undefined) return;
	const icacls = join(system32, "icacls.exe");
	const run = (args: readonly string[]) =>
		new Promise<void>((done) =>
			execFile(icacls, [path, ...args], { windowsHide: true, env: removeAtomicCredentials(process.env) }, () =>
				done(),
			),
		);
	const security = await readWindowsDirectorySecurityAsync(path);
	if (security === undefined) return;
	await run(["/grant:r", ...privateGrants(security.currentSid)]);
	await run(["/inheritance:r"]);
	const after = await readWindowsDirectorySecurityAsync(path);
	if (after === undefined) return;
	const others = after.accessRules.filter(
		(rule) => rule.allow && rule.sid !== after.currentSid && !TRUSTED_WINDOWS_SIDS.has(rule.sid),
	);
	if (others.length > 0) await run(["/remove:g", ...new Set(others.map((rule) => `*${rule.sid}`))]);
}

/**
 * Creates `folder`, which must not exist yet, private to this account inside an existing folder, with no access
 * control entry of its own (none taken from the folder it is in), and checks it as a state folder is checked
 * (`assertPrivateStateFolder`: owner, ACL entries, and every folder above it). Fails with the
 * `mkdir` error, `EEXIST` included, when it can't create the folder itself, and then changes nothing. When the folder
 * it created fails the check, it is removed only while it is still empty, and nothing inside it is ever removed.
 */
export async function createPrivateFolder(folder: string): Promise<void> {
	const path = resolve(folder);
	// The folders it goes in are checked before anything is made: in them, no other account can rename or replace the
	// new folder, so every later step reaches the folder this call made.
	await assertFoldersAboveKeepPath(path, false);
	if (process.platform === "darwin") {
		// An entry of the folder it is made in that only passes to new folders becomes the new folder's own: one giving
		// another account a right to change it is refused before anything is made. The folder's real path is read, not a
		// link on the way to it: a link's own list isn't what the new folder takes.
		const parent = await realpath(dirname(path)).catch((error: unknown) => {
			throw cannotCheck(path, dirname(path), error);
		});
		const grant = await macosAclGrant(parent, true);
		if (grant !== undefined) {
			throw notPrivate(
				path,
				`the access control list of the folder "${parent}" it is made in ${grant.text}, which passes to new folders`,
				grant.index === undefined
					? `Fix it with: chmod -N ${shellWord(parent)}`
					: `Fix it with: chmod -a# ${grant.index} ${shellWord(parent)}`,
			);
		}
	}
	await mkdir(path, { mode: PRIVATE_FOLDER_MODE });
	try {
		if (process.platform === "win32") await restrictWindowsFolder(path);
		else if (process.platform === "linux" || process.platform === "darwin") {
			// A new folder takes access control entries from the folder it is made in (a Linux default ACL, macOS
			// inheritable entries), and one that only lets another account search it is enough to open a file inside, or
			// (macOS writesecurity) to change its mode: through one descriptor of the folder this call made, drop them all,
			// then set its mode, so only that mode decides. It is set to 0700 by name first: the umask can only take bits
			// away, and a folder this account can't read can't be opened.
			await chmod(path, PRIVATE_FOLDER_MODE);
			const made = await lstat(path, { bigint: true });
			await makeFolderPrivate(path, made.dev, made.ino).catch((error: unknown) => {
				throw cannotCheck(path, path, error instanceof Error ? error.message : error);
			});
		}
		if (!(await assertPrivateStateFolder(path))) throw cannotCheck(path, path, "ENOENT");
	} catch (error) {
		await rmdir(path).catch(() => {});
		throw error;
	}
}

/**
 * Creates `folder` (and any missing parent up to an existing one) private to this account, or checks an existing one
 * with `assertPrivateStateFolder`. The folders above it are checked before anything is created, and each folder it
 * creates is checked before anything is created inside it. Only folders this call creates get their permissions set.
 */
export async function ensurePrivateStateFolder(folder: string): Promise<void> {
	const path = resolve(folder);
	if (await assertPrivateStateFolder(path)) return;
	await assertFoldersAboveKeepPath(path, true);
	const missing: string[] = [];
	for (let next = path; dirname(next) !== next; next = dirname(next)) {
		try {
			await lstat(next);
			break;
		} catch (error) {
			if (errorCode(error) !== "ENOENT") throw cannotCheck(path, next, error);
			missing.unshift(next);
		}
	}
	for (const created of missing) {
		try {
			await mkdir(created, { mode: PRIVATE_FOLDER_MODE });
			if (process.platform === "win32") await restrictWindowsFolder(created);
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
		}
		if (!(await assertPrivateStateFolder(created))) throw cannotCheck(path, created, "ENOENT");
	}
}
