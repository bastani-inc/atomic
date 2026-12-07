import { spawnSync } from "node:child_process";
import { mkdirSync, utimesSync } from "node:fs";

export const STALE_MS = 10_000;

/** A lock directory whose holder stopped refreshing it `ageMs` ago. */
export function staleLock(path: string, ageMs = STALE_MS + 5_000): void {
	mkdirSync(path);
	const old = new Date(Date.now() - ageMs);
	utimesSync(path, old, old);
}

/** A pid that named a process which has exited. */
export function exitedPid(): number {
	return Number(
		spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout,
	);
}
