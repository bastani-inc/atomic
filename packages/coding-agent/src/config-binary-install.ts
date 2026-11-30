import { type BigIntStats, constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { getInvokedSplitLauncherPath } from "./utils/invoked-split-launcher.js";

const VERSION_DIRECTORY = /^(.*?)(?:\.atomic-update-[\da-f.]+)?$/;
const WINDOWS_SHIM =
	/^@echo off\r?\n"%~dp0(atomic-current|\.atomic-[\da-f]{6})\\atomic\.exe" %\*\r?\nexit \/b %ERRORLEVEL%\r?\n$/;

export interface BinaryInstall {
	root: string;
	executable: string;
	version: string;
	activeExecutable: string;
	activeVersion: string;
	binDir?: string;
}

async function physicalPath(path: string): Promise<string | undefined> {
	try {
		return await realpath(path);
	} catch {
		return undefined;
	}
}

function needsPostOpenSymlinkCheck(): boolean {
	return process.platform === "win32" || !constants.O_NOFOLLOW;
}

function openNoFollowFlags(): number {
	const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
	return constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0);
}

async function isSameRegularFileEntry(path: string, fdStat: BigIntStats): Promise<boolean> {
	try {
		const linkStat = await lstat(path, { bigint: true });
		return (
			!linkStat.isSymbolicLink() && linkStat.isFile() && linkStat.dev === fdStat.dev && linkStat.ino === fdStat.ino
		);
	} catch {
		return false;
	}
}

async function findWindowsLauncher(executable: string, versionsDir: string): Promise<string | undefined> {
	const root = dirname(versionsDir);
	const dirs = [
		dirname(dirname(executable)),
		process.env.ATOMIC_BIN_DIR,
		join(root, "bin"),
		...(process.env.PATH ?? "").split(delimiter),
	];
	for (const candidate of new Set(dirs)) {
		if (!candidate || !isAbsolute(candidate)) continue;
		const path = join(candidate, "atomic.cmd");
		try {
			const handle = await open(path, openNoFollowFlags());
			let shimContent: string;
			try {
				const fdStat = await handle.stat({ bigint: true });
				if (!fdStat.isFile()) continue;
				if (needsPostOpenSymlinkCheck() && !(await isSameRegularFileEntry(path, fdStat))) continue;
				shimContent = await handle.readFile("utf8");
			} finally {
				await handle.close();
			}
			const target = WINDOWS_SHIM.exec(shimContent)?.[1];
			if (!target) continue;
			const launcher = join(candidate, target, "atomic.exe");
			const physical = await physicalPath(launcher);
			if (physical && dirname(dirname(physical)).toLowerCase() === versionsDir.toLowerCase()) return launcher;
		} catch {
			// PATH can contain directories that aren't accessible to this process.
		}
	}
	return undefined;
}

/** Find the active launcher and the versioned payload, which can differ after another process updates. */
export async function findBinaryInstall(executable?: string): Promise<BinaryInstall | undefined> {
	const physical = await physicalPath(executable ?? process.execPath);
	if (!physical) return undefined;
	const versionDir = dirname(physical);
	const versionsDir = dirname(versionDir);
	const root = dirname(versionsDir);
	const version = VERSION_DIRECTORY.exec(basename(versionDir))?.[1];
	if (basename(versionsDir) !== "versions" || !version) return undefined;
	const windowsLauncher =
		process.platform === "win32"
			? await findWindowsLauncher(executable ?? getInvokedSplitLauncherPath(), versionsDir)
			: undefined;
	if (process.platform === "win32" && !windowsLauncher) return undefined;
	const active = await physicalPath(windowsLauncher ?? join(root, "current", "atomic"));
	if (!active) return undefined;
	const activeVersionDir = dirname(active);
	const activeVersion = VERSION_DIRECTORY.exec(basename(activeVersionDir))?.[1];
	if (!activeVersion) return undefined;
	const activeVersionsDir = dirname(activeVersionDir);
	if (
		process.platform === "win32"
			? activeVersionsDir.toLowerCase() !== versionsDir.toLowerCase()
			: activeVersionsDir !== versionsDir
	)
		return undefined;
	return {
		root,
		executable: physical,
		version,
		activeExecutable: active,
		activeVersion,
		...(windowsLauncher ? { binDir: dirname(dirname(windowsLauncher)) } : {}),
	};
}
