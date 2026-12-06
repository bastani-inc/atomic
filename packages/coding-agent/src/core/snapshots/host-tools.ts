import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { type OsRelease, readOsReleaseAsync } from "../../utils/git-install-command.js";
import { SnapshotError } from "./types.js";

/** The package each Linux program Atomic runs for snapshots comes in, and what Atomic runs it for. */
const LINUX_TOOL_PACKAGES: Readonly<Record<string, { readonly pkg: string; readonly use: string }>> = {
	"mkfs.xfs": { pkg: "xfsprogs", use: "to make worktree disk images" },
	xfs_repair: { pkg: "xfsprogs", use: "to check a worktree image before it is saved" },
	git: { pkg: "git", use: "to check out the repository into a base image" },
	mount: { pkg: "util-linux", use: "to mount worktree images" },
	umount: { pkg: "util-linux", use: "to detach worktree images" },
	fsfreeze: { pkg: "util-linux", use: "to pause a worktree while it is saved" },
};

/** The programs a Linux machine needs to make worktree images and check them before each save. */
export const LINUX_IMAGE_TOOLS: readonly string[] = ["mkfs.xfs", "xfs_repair"];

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
 * The programs in `tools` that aren't an executable file in a folder of the search path in `env`. Without `PATH`,
 * a started program is looked for in `/usr/bin` and `/bin`, so these are searched.
 */
export async function missingTools(tools: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
	const folders = (env.PATH ?? "/usr/bin:/bin").split(delimiter).filter((folder) => folder !== "");
	const missing: string[] = [];
	for (const tool of tools) {
		let found = false;
		for (const folder of folders) {
			const candidate = join(folder, tool);
			try {
				if (!(await stat(candidate)).isFile()) continue;
				await access(candidate, constants.X_OK);
				found = true;
				break;
			} catch {
				// Not here, or not a program this account can run.
			}
		}
		if (!found) missing.push(tool);
	}
	return missing;
}
