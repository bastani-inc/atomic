import { spawnSync } from "node:child_process";

/** A pid that named a process which has exited. */
export function exitedPid(): number {
	const result = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
		encoding: "utf8",
	});
	return Number(result.stdout);
}
