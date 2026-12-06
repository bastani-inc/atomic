/**
 * Snapshot state folders (the snapshot image folder and each worktree's folder inside it) hold the markers that
 * decide which disk image a save reads and a restore replaces, so another account able to write them could point
 * Atomic at any file this user can reach. Like OpenSSH with `~/.ssh`, Atomic creates these folders private to this
 * account and refuses to trust one that another account owns or can write. It never changes the permissions of a
 * folder it did not create; the error names the folder and the command that fixes it.
 */

import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
	readWindowsDirectorySecurityAsync,
	verifyWindowsDirectorySecurityAsync,
} from "../tools/windows-directory-security.ts";
import { SnapshotError } from "./types.js";

const PRIVATE_FOLDER_MODE = 0o700;

/** Principals a private folder may grant access to besides the user: SYSTEM, Administrators, CREATOR OWNER, OWNER RIGHTS. */
const TRUSTED_WINDOWS_SIDS = new Set(["S-1-5-18", "S-1-5-32-544", "S-1-3-0", "S-1-3-4"]);

/** `value` as one POSIX shell word: single-quoted, each single quote written as '\''. */
function shellWord(value: string): string {
	return `'${value.replace(/'/gu, "'\\''")}'`;
}

/** `value` as one PowerShell argument: single-quoted, each single quote doubled. */
function powershellWord(value: string): string {
	return `'${value.replace(/'/gu, "''")}'`;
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

/**
 * A PowerShell command that makes `folder` private: it takes ownership when another account owns it, drops inherited
 * entries and every entry that grants another account access, then grants only this user, SYSTEM and Administrators.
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
	const commands: string[] = [];
	if (!trusted(security.ownerSid)) {
		commands.push(`icacls ${powershellWord(folder)} /setowner ${powershellWord(`*${security.currentSid}`)}`);
	}
	commands.push(
		[
			`icacls ${powershellWord(folder)} /inheritance:r`,
			...(others.length > 0 ? [`/remove:g ${others.map((sid) => powershellWord(`*${sid}`)).join(" ")}`] : []),
			`/grant:r ${[security.currentSid, "S-1-5-18", "S-1-5-32-544"].map((sid) => powershellWord(`*${sid}:(OI)(CI)F`)).join(" ")}`,
		].join(" "),
	);
	return `Fix it in PowerShell with: ${commands.join("; ")}`;
}

/**
 * Throws `state-folder-not-private` unless `folder` is a real folder (not a link) that this account owns and no other
 * account can write. Returns false when the folder does not exist. Nothing is created or changed.
 */
export async function assertPrivateStateFolder(folder: string): Promise<boolean> {
	const path = resolve(folder);
	let st: Awaited<ReturnType<typeof lstat>>;
	try {
		st = await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
		throw error;
	}
	if (st.isSymbolicLink() || !st.isDirectory()) {
		throw notPrivate(path, "it is not a real folder", "Move it aside and let Atomic create the folder again.");
	}
	if (process.platform === "win32") {
		const refusal = await verifyWindowsDirectorySecurityAsync(path);
		if (refusal !== undefined) throw notPrivate(path, refusal, await windowsFix(path));
		return true;
	}
	const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
	if (uid !== undefined && st.uid !== uid) {
		throw notPrivate(
			path,
			`it is owned by another account (uid ${st.uid}, not ${uid})`,
			`Fix it with: sudo chown "$(id -u)" ${shellWord(path)} && chmod go-w ${shellWord(path)}`,
		);
	}
	const groupWriteIsPrivate = (st.mode & 0o020) !== 0 && uid !== undefined && (await isUserPrivateGroup(st.gid, uid));
	if ((st.mode & 0o002) !== 0 || ((st.mode & 0o020) !== 0 && !groupWriteIsPrivate)) {
		throw notPrivate(
			path,
			`other accounts can write it (mode ${(st.mode & 0o777).toString(8).padStart(4, "0")})`,
			`Fix it with: chmod go-w ${shellWord(path)}`,
		);
	}
	if (uid !== undefined) await assertAncestorsKeepPath(path, uid);
	return true;
}

/**
 * Refuses a state folder that another account could swap out by renaming or replacing a folder above it, as OpenSSH
 * checks the folders above a key file: every folder on the way to it, as written and as resolved, must belong to this
 * account or root and be writable by no other account, unless it is a sticky folder such as /tmp, where nobody else
 * can rename or remove what this account made. A link on the way must belong to this account or root.
 */
async function assertAncestorsKeepPath(path: string, uid: number): Promise<void> {
	const resolvedParent = await realpath(dirname(path)).catch(() => dirname(path));
	for (const start of new Set([dirname(path), resolvedParent])) {
		for (let folder = start; ; folder = dirname(folder)) {
			const st = await lstat(folder).catch(() => undefined);
			if (st !== undefined) {
				if (st.uid !== 0 && st.uid !== uid) {
					throw notPrivate(
						path,
						`the folder "${folder}" above it belongs to another account (uid ${st.uid}), which could replace it`,
						"Choose a snapshot folder under your home folder (set snapshots.imageDir), or have that folder's owner hand it to you or to root.",
					);
				}
				const sticky = (st.mode & 0o1000) !== 0;
				const groupWriteIsPrivate =
					(st.mode & 0o020) !== 0 && st.uid === uid && (await isUserPrivateGroup(st.gid, uid));
				const othersCanWrite = (st.mode & 0o002) !== 0 || ((st.mode & 0o020) !== 0 && !groupWriteIsPrivate);
				if (!st.isSymbolicLink() && othersCanWrite && !sticky) {
					throw notPrivate(
						path,
						`other accounts can write the folder "${folder}" above it (mode ${(st.mode & 0o777).toString(8).padStart(4, "0")}), so they could rename or replace it`,
						`Fix it with: chmod go-w ${shellWord(folder)}, or choose a snapshot folder under your home folder (set snapshots.imageDir).`,
					);
				}
			}
			const parent = dirname(folder);
			if (parent === folder) break;
		}
	}
}

const privateGroupAnswers = new Map<string, boolean>();

/**
 * True when `gid` is `uid`'s own private group, as on Debian and Ubuntu where each user gets a group of the same name
 * and the default umask leaves new folders group-writable: it is `uid`'s primary group, it lists no members, and no
 * other account has it as its primary group. Judged from /etc/passwd and /etc/group (the rule Debian's OpenSSH applies
 * to StrictModes); a group known only to a directory service is not treated as private.
 */
async function isUserPrivateGroup(gid: number, uid: number): Promise<boolean> {
	const key = `${uid}:${gid}`;
	const known = privateGroupAnswers.get(key);
	if (known !== undefined) return known;
	let answer = false;
	try {
		const [passwd, group] = await Promise.all([readFile("/etc/passwd", "utf8"), readFile("/etc/group", "utf8")]);
		const accounts = passwd
			.split("\n")
			.map((line) => line.split(":"))
			.filter((fields) => fields.length >= 4);
		const own = accounts.find((fields) => Number(fields[2]) === uid);
		const groupFields = group
			.split("\n")
			.map((line) => line.split(":"))
			.find((fields) => fields.length >= 4 && Number(fields[2]) === gid);
		answer =
			own !== undefined &&
			Number(own[3]) === gid &&
			groupFields !== undefined &&
			groupFields[3]!.trim() === "" &&
			!accounts.some((fields) => Number(fields[2]) !== uid && Number(fields[3]) === gid);
	} catch {
		answer = false;
	}
	privateGroupAnswers.set(key, answer);
	return answer;
}

async function restrictWindowsFolder(path: string): Promise<void> {
	const security = await readWindowsDirectorySecurityAsync(path);
	if (security === undefined) return;
	const icacls = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
	await new Promise<void>((done) => {
		execFile(
			icacls,
			[
				path,
				"/inheritance:r",
				"/grant:r",
				`*${security.currentSid}:(OI)(CI)F`,
				"*S-1-5-18:(OI)(CI)F",
				"*S-1-5-32-544:(OI)(CI)F",
			],
			{ windowsHide: true },
			() => done(),
		);
	});
}

/**
 * Creates `folder` (and any missing parent up to an existing one) private to this account, or checks an existing one
 * with `assertPrivateStateFolder`. Only folders this call creates get their permissions set.
 */
export async function ensurePrivateStateFolder(folder: string): Promise<void> {
	const path = resolve(folder);
	if (await assertPrivateStateFolder(path)) return;
	const parent = dirname(path);
	if (parent !== path) {
		try {
			await lstat(parent);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
			await ensurePrivateStateFolder(parent);
		}
	}
	try {
		await mkdir(path, { mode: PRIVATE_FOLDER_MODE });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
		await assertPrivateStateFolder(path);
		return;
	}
	if (process.platform === "win32") await restrictWindowsFolder(path);
	await assertPrivateStateFolder(path);
}
