/**
 * Snapshot state folders (the snapshot image folder and each worktree's folder inside it) hold the markers that
 * decide which disk image a save reads and a restore replaces, so another account able to write them could point
 * Atomic at any file this user can reach. Like OpenSSH with `~/.ssh`, Atomic creates these folders private to this
 * account and refuses to trust one that another account owns or can write. It never changes the permissions of a
 * folder it did not create; the error names the folder and the command that fixes it.
 */

import { execFile } from "node:child_process";
import { lstat, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
	readWindowsDirectorySecurityAsync,
	verifyWindowsDirectorySecurityAsync,
} from "../tools/windows-directory-security.ts";
import { SnapshotError } from "./types.js";

const PRIVATE_FOLDER_MODE = 0o700;

function quoted(path: string): string {
	return `"${path.replace(/"/gu, '\\"')}"`;
}

function notPrivate(folder: string, problem: string, fix: string): SnapshotError {
	return new SnapshotError({
		code: "state-folder-not-private",
		message:
			`Atomic won't use the snapshot state folder ${quoted(folder)} because ${problem}, so another account could ` +
			`change which disk image a save reads or a restore replaces. Fix it with: ${fix}`,
		retryable: false,
	});
}

function windowsFix(folder: string): string {
	return `icacls ${quoted(folder)} /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F" "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F"`;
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
		throw notPrivate(path, "it is not a real folder", `move it aside and let Atomic create the folder again`);
	}
	if (process.platform === "win32") {
		const refusal = await verifyWindowsDirectorySecurityAsync(path);
		if (refusal !== undefined) throw notPrivate(path, refusal, windowsFix(path));
		return true;
	}
	const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
	if (uid !== undefined && st.uid !== uid) {
		throw notPrivate(
			path,
			`it is owned by another account (uid ${st.uid}, not ${uid})`,
			`sudo chown "$(id -u)" ${quoted(path)} && chmod go-w ${quoted(path)}`,
		);
	}
	if ((st.mode & 0o022) !== 0) {
		throw notPrivate(
			path,
			`other accounts can write it (mode ${(st.mode & 0o777).toString(8).padStart(4, "0")})`,
			`chmod go-w ${quoted(path)}`,
		);
	}
	return true;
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
