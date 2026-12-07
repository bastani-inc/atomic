/**
 * Maximum positive signed 32-bit `pid_t`. Values above this wrap under Node's
 * 32-bit `ToInt32` conversion in `process.kill` (for example `-(2**32 + 1)`
 * becomes `-1`, signalling every process owned by the current user, and
 * `-(2**32)` becomes `0`, signalling the caller's own process group).
 */
export const MAX_POSIX_PID = 0x7fff_ffff;

/** Outcome of attempting to signal a POSIX process group. */
export type ProcessGroupSignalOutcome = "signalled" | "not-found" | "refused";

function errnoCode(error: unknown): string | undefined {
	return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

/**
 * Whether `pid` is a valid positive signed 32-bit POSIX PID (`[1, 0x7fffffff]`)
 * suitable for read-only liveness probes (`process.kill(pid, 0)`) and PID
 * admission checks.
 */
export function isValidPositivePid(pid: unknown): pid is number {
	return typeof pid === "number" && Number.isInteger(pid) && pid >= 1 && pid <= MAX_POSIX_PID;
}

/**
 * Whether `pid` is a valid positive signed 32-bit POSIX process-group leader ID
 * (`>= 2`) that negates cleanly to `[-0x7fffffff, -2]` without wrapping or
 * targeting `0` or `-1`.
 */
export function isValidProcessGroupId(pid: unknown): pid is number {
	return typeof pid === "number" && Number.isInteger(pid) && pid >= 2 && pid <= MAX_POSIX_PID;
}

/**
 * Whether `pid` is safe to target as an external process group: a valid
 * positive 32-bit integer `>= 2` and distinct from this process's own PID.
 */
export function isSafeExternalProcessGroupId(pid: unknown): pid is number {
	return isValidProcessGroupId(pid) && pid !== process.pid;
}

/**
 * Signal an external POSIX process group (`-pid`).
 *
 * Refuses any `pid` that is not a positive 32-bit integer `>= 2` or that equals
 * `process.pid` without invoking `process.kill`. Returns `"signalled"` on
 * success, `"not-found"` on `ESRCH`, `"refused"` on an invalid or self PID, and
 * rethrows any other error (such as `EPERM`).
 */
export function signalProcessGroup(
	pid: number | undefined,
	signal: NodeJS.Signals | number,
): ProcessGroupSignalOutcome {
	if (!isSafeExternalProcessGroupId(pid)) return "refused";
	try {
		process.kill(-pid, signal);
		return "signalled";
	} catch (error) {
		if (errnoCode(error) === "ESRCH") return "not-found";
		throw error;
	}
}

/** Whether any process in the external POSIX process group `pid` still exists. */
export function isProcessGroupAlive(pid: number | undefined): boolean {
	try {
		return signalProcessGroup(pid, 0) === "signalled";
	} catch (error) {
		return errnoCode(error) === "EPERM";
	}
}

/**
 * Explicitly signal this process's own led process group (`-process.pid`).
 *
 * Reserved for intentional own-group shutdown paths (such as engine exit).
 * Refuses when `process.pid` is not a valid 32-bit integer `>= 2` so a process
 * running as PID 1 in a container never calls `process.kill(-1, ...)`.
 */
export function signalOwnLedProcessGroup(signal: NodeJS.Signals | number): ProcessGroupSignalOutcome {
	const pid = process.pid;
	if (!isValidProcessGroupId(pid)) return "refused";
	try {
		process.kill(-pid, signal);
		return "signalled";
	} catch (error) {
		if (errnoCode(error) === "ESRCH") return "not-found";
		throw error;
	}
}

/**
 * Explicitly suspend the caller's foreground job-control process group
 * (`process.kill(0, "SIGTSTP")`, Ctrl+Z). Hardcodes `SIGTSTP` so `pid = 0` can
 * never be reused for termination signals.
 */
export function suspendCurrentProcessGroup(): void {
	process.kill(0, "SIGTSTP");
}
