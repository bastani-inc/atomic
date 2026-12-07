import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * A group this user can give a folder: `privateGid` is the user's own private group (its primary group, with no listed
 * members, that no other account has as its primary group), and `sharedGid` a group the user is in with other accounts.
 * Read from /etc/passwd and /etc/group; either is `undefined` when this system has none, and both are off Windows only.
 */
export function localGroups(): { readonly privateGid?: number; readonly sharedGid?: number } {
	if (
		process.platform === "win32" ||
		typeof process.getuid !== "function" ||
		typeof process.getgroups !== "function"
	) {
		return {};
	}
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

/** Whether `command` is on PATH (POSIX shells only). */
export function hasCommand(command: string): boolean {
	try {
		execFileSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}
