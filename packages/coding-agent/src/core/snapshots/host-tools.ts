import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { type OsRelease, readOsReleaseAsync } from "../../utils/git-install-command.ts";
import { SnapshotError } from "./types.js";

/** The package each Linux program Atomic runs for snapshots comes in, and what Atomic runs it for. */
const LINUX_TOOL_PACKAGES: Readonly<Record<string, { readonly pkg: string; readonly use: string }>> = {
	"mkfs.xfs": { pkg: "xfsprogs", use: "to make worktree disk images" },
	git: { pkg: "git", use: "to check out the repository into a base image" },
	mount: { pkg: "util-linux", use: "to mount worktree images" },
	umount: { pkg: "util-linux", use: "to detach worktree images" },
	fsfreeze: { pkg: "util-linux", use: "to pause a worktree while it is saved" },
};

/** The programs a Linux machine needs to make worktree images. */
export const LINUX_IMAGE_TOOLS: readonly string[] = ["mkfs.xfs"];

/**
 * The one-line command that installs `packages` on the Linux distribution `osRelease` describes, with `sudo` unless
 * it runs as root, or `undefined` for a distribution Atomic doesn't know.
 */
export function linuxInstallCommand(
	packages: readonly string[],
	osRelease: OsRelease | undefined,
	asRoot: boolean,
): string | undefined {
	const names = packages.join(" ");
	const sudo = asRoot ? "" : "sudo ";
	for (const id of osRelease === undefined ? [] : [osRelease.id, ...osRelease.idLike]) {
		if (id === "debian" || id === "ubuntu") return `${sudo}apt-get update && ${sudo}apt-get install -y ${names}`;
		if (id === "amzn" && osRelease?.id === "amzn" && osRelease.versionId === "2")
			return `${sudo}yum install -y ${names}`;
		if (["fedora", "rhel", "centos", "rocky", "almalinux", "ol", "amzn"].includes(id)) {
			return `${sudo}dnf install -y ${names}`;
		}
		if (id === "alpine") return `${sudo}apk add ${names}`;
		if (id === "arch") return `${sudo}pacman -S --needed --noconfirm ${names}`;
		if (["opensuse", "opensuse-leap", "opensuse-tumbleweed", "sles", "suse"].includes(id)) {
			return `${sudo}zypper install -y ${names}`;
		}
	}
	return undefined;
}

/** `items` joined as "a", "a and b", or "a, b, and c". */
function listInWords(items: readonly string[]): string {
	if (items.length <= 2) return items.join(" and ");
	return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

/**
 * The refusal for programs Atomic runs for snapshots that aren't installed (or aren't on PATH): it names each one,
 * its package and what Atomic runs it for, and on Linux gives the command that installs them on this distribution.
 */
export async function missingToolsError(commands: readonly string[], cause?: unknown): Promise<SnapshotError> {
	const tools = [...new Set(commands.map((command) => command.split(/[\\/]/u).at(-1) ?? command))];
	const known = tools.map((tool) => LINUX_TOOL_PACKAGES[tool]);
	const what = listInWords(
		tools.map((tool, i) => {
			const entry = known[i];
			return entry ? `\`${tool}\` (from the ${entry.pkg} package) ${entry.use}` : `\`${tool}\``;
		}),
	);
	const one = tools.length === 1;
	const packages = [...new Set(known.flatMap((entry) => (entry ? [entry.pkg] : [])))];
	const allKnown = packages.length > 0 && known.every((entry) => entry !== undefined);
	const command =
		allKnown && process.platform === "linux"
			? linuxInstallCommand(packages, await readOsReleaseAsync(), process.getuid?.() === 0)
			: undefined;
	const install =
		command !== undefined
			? `Install ${one ? "it" : "them"} with \`${command}\`, then run the command again.`
			: allKnown && process.platform === "linux"
				? `Install the ${listInWords(packages)} ${packages.length === 1 ? "package" : "packages"} with your distribution's package manager, then run the command again.`
				: `Install ${one ? "it" : "them"}, or add the folder that holds ${one ? "it" : "them"} to PATH, then run the command again.`;
	return new SnapshotError({
		code: "missing-tool",
		message: `Atomic needs ${what}${allKnown ? "" : " for worktree snapshots"}, and ${one ? "it isn't" : "they aren't"} installed or on PATH. ${install}`,
		retryable: false,
		...(cause !== undefined ? { cause } : {}),
	});
}

/**
 * Whether `folder` names one folder wherever a program starts: on Windows a full path on a drive (`C:\bin`) or a
 * server share (`\\server\share`), never one relative to the current drive (`\bin`) or to a drive's current folder
 * (`C:bin`); elsewhere a path from `/`.
 */
function fullyQualified(folder: string, windows: boolean): boolean {
	return windows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)/u.test(folder) : posix.isAbsolute(folder);
}

/**
 * The folders a program named without a folder is looked for in: the fully qualified folders on PATH, in order, or
 * /usr/bin and /bin when PATH isn't set (off Windows). An empty or relative entry (`.`, `bin`, and on Windows `\bin`
 * or `C:bin`) names a folder relative to wherever the program is started, such as a cloned repository, so it is left
 * out.
 */
export function programFolders(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string[] {
	const windows = platform === "win32";
	// Windows spells the variable Path as often as PATH.
	const key = windows ? Object.keys(env).find((name) => name.toUpperCase() === "PATH") : "PATH";
	const value = key === undefined ? undefined : env[key];
	if (value === undefined) return windows ? [] : ["/usr/bin", "/bin"];
	const path = windows ? win32 : posix;
	// Windows lets a PATH entry be quoted ("C:\Program Files\Git\cmd"), as Windows itself and Node's own lookup read it.
	const folders = value.split(path.delimiter).map((folder) => (windows ? folder.replace(/^"(.*)"$/u, "$1") : folder));
	return folders.filter((folder) => fullyQualified(folder, windows));
}

/**
 * Windows' System32 folder, from SystemRoot in Atomic's own environment when that is a full path on a drive;
 * `undefined` otherwise, so that no program is started from a folder relative to the current drive or folder, or from
 * a guessed one.
 */
export function windowsSystem32(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const root = Object.entries(env).find(([name]) => name.toUpperCase() === "SYSTEMROOT")?.[1];
	return root !== undefined && /^[A-Za-z]:[\\/]/u.test(root) ? win32.join(root, "System32") : undefined;
}

/**
 * Windows PowerShell, by its place in Windows' own folder, as icacls is run: never a `powershell.exe` in the folder a
 * program is started in, which Windows looks in before PATH, or in a folder on PATH. `undefined` when Windows' folder
 * isn't known ({@link windowsSystem32}).
 */
export function windowsPowerShell(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const system32 = windowsSystem32(env);
	return system32 === undefined ? undefined : win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
}

/**
 * The folders where the administrator keeps the programs root runs: sudo's usual `secure_path`, and the ones NixOS
 * keeps its system programs and its sudo in. Only root can change them.
 */
export const LINUX_SYSTEM_FOLDERS: readonly string[] = [
	"/usr/local/sbin",
	"/usr/local/bin",
	"/usr/sbin",
	"/usr/bin",
	"/sbin",
	"/bin",
	"/run/wrappers/bin",
	"/run/current-system/sw/bin",
];

async function findInFolders(
	command: string,
	folders: readonly string[],
	platform: NodeJS.Platform,
): Promise<string | undefined> {
	const windows = platform === "win32";
	const path = windows ? win32 : posix;
	if (/[\\/]/u.test(command) || (windows && /^[A-Za-z]:/u.test(command))) return command;
	const names = windows && path.extname(command) === "" ? [`${command}.exe`, `${command}.com`] : [command];
	for (const folder of folders) {
		for (const name of names) {
			const candidate = path.join(folder, name);
			try {
				if (!(await stat(candidate)).isFile()) continue;
				if (!windows) await access(candidate, constants.X_OK);
				return candidate;
			} catch {
				// Not here, or not a program this account can run.
			}
		}
	}
	return undefined;
}

/**
 * The program `command` names, for Atomic to run as root on Linux (`sudo` itself, what it runs, or what runs as root):
 * only from the system's own folders, never from PATH, whose folders another account (or this one) may be able to
 * change. `sudo` is given that path and never looks a name up itself. `undefined` when there is none.
 */
export function findPrivilegedProgram(command: string): Promise<string | undefined> {
	return findInFolders(command, LINUX_SYSTEM_FOLDERS, "linux");
}

/**
 * The program `command` names, as an absolute path to run: `command` itself when it names a folder (`/bin/sh`), Windows
 * PowerShell's own place for `powershell.exe`, else the first program file of that name in {@link programFolders}
 * (on Windows `NAME.exe` or `NAME.com` for a name without an extension). `undefined` when there is none: the program
 * is missing, even when the current folder has one.
 */
export async function findProgram(
	command: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
	const windows = platform === "win32";
	if (/[\\/]/u.test(command) || (windows && /^[A-Za-z]:/u.test(command))) return command;
	if (windows && command.toLowerCase() === "powershell.exe") return windowsPowerShell();
	return findInFolders(command, programFolders(env, platform), platform);
}

/** The programs of `tools` that {@link findProgram} can't find: not installed, or not in an absolute folder on PATH. */
export async function missingTools(tools: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
	const missing: string[] = [];
	for (const tool of tools) if ((await findProgram(tool, env)) === undefined) missing.push(tool);
	return missing;
}
