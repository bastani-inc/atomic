import { type BigIntStats, constants as fsConstants } from "node:fs";
import { type FileHandle, lstat, open, readFile, stat } from "node:fs/promises";
import { nativeProcessCreationTime, readProcessStartToken, wroteFileAt } from "./broker-process.js";
import { isProcessAlive } from "./broker-stop.js";
import { getBrokerPidPath, getBrokerRetiringPath, getBrokerSpawnLockPath } from "./paths.js";
import { isValidPositivePid } from "./process-group-signal.js";
import { isSocketAnswering } from "./socket-liveness.js";
import { completeLines, processStartAsync, writerStateAsync } from "./stale-lock-file.js";
import { processCreationTimeOf, recognisedProcessStart } from "./start-announcement.js";

/** Matches `BROKER_SPAWN_LOCK_MAX_AGE_MS` in `spawn.ts` without pulling the spawner into routing/client checks. */
const SPAWN_LOCK_MAX_AGE_MS = 60_000;
/** Covers the broker's 2 s drain + 2 s exit lock bound with margin before an orphaned marker ages out. */
export const BROKER_RETIRING_MARKER_MAX_AGE_MS = 10_000;
/** Bounded future skew tolerated for minor backward wall-clock steps while rejecting far-future timestamps. */
export const BROKER_RETIRING_MARKER_MAX_FUTURE_SKEW_MS = 5_000;
/** Upper bound on a valid two-line `broker.retiring` file (`<pid>[ <start>]\n<ms>\n`). */
const MAX_RETIRING_MARKER_BYTES = 512;

/** Windows file times count 100 ns intervals from 1601-01-01 UTC; Node stat times count from 1970-01-01 UTC. */
const WINDOWS_EPOCH_OFFSET_TICKS = 116_444_736_000_000_000n;

export type BrokerPidStat =
	| { readonly kind: "missing" }
	| { readonly kind: "present"; readonly ino: bigint; readonly mtimeNs: bigint; readonly size: bigint }
	| { readonly kind: "unreadable"; readonly code: string };

function parsePositivePid(value: string): number | undefined {
	const trimmed = value.trim();
	if (!/^[1-9]\d*$/u.test(trimmed)) return undefined;
	const pid = Number(trimmed);
	return isValidPositivePid(pid) ? pid : undefined;
}

function parseLeadingPositivePid(line: string): number | undefined {
	const space = line.indexOf(" ");
	return parsePositivePid(space === -1 ? line : line.slice(0, space));
}

function parseStrictPositivePid(value: string): number | undefined {
	if (!/^[1-9]\d*$/u.test(value)) return undefined;
	const pid = Number(value);
	return isValidPositivePid(pid) ? pid : undefined;
}

function parseStrictPositiveTimestampMs(value: string): number | undefined {
	if (!/^[1-9]\d*$/u.test(value)) return undefined;
	const ms = Number(value);
	return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

function needsPostOpenSymlinkCheck(): boolean {
	return process.platform === "win32" || typeof fsConstants.O_NOFOLLOW !== "number" || fsConstants.O_NOFOLLOW === 0;
}

function openNoFollowNonBlockFlags(): number {
	const noFollow =
		process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
	const nonBlock =
		process.platform !== "win32" && typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
	return fsConstants.O_RDONLY | noFollow | nonBlock;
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

/**
 * Read a small regular file on one descriptor without following symlinks or blocking on FIFOs (`O_NOFOLLOW | O_NONBLOCK`
 * on POSIX, post-open `lstat` `(dev, ino)` identity check on Windows). Unreadable, empty, non-regular, or oversized
 * files return `undefined` rather than stalling or becoming positive evidence.
 */
async function readSmallRegularFileUtf8(path: string, maxBytes: number): Promise<string | undefined> {
	let handle: FileHandle | undefined;
	try {
		handle = await open(path, openNoFollowNonBlockFlags());
		const info = await handle.stat({ bigint: true });
		if (!info.isFile() || info.size <= 0n || info.size > BigInt(maxBytes)) return undefined;
		if (needsPostOpenSymlinkCheck() && !(await isSameRegularFileEntry(path, info))) return undefined;
		const buffer = Buffer.alloc(maxBytes + 1);
		let offset = 0;
		while (offset < buffer.length) {
			const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		if (offset === 0 || offset > maxBytes) return undefined;
		return buffer.subarray(0, offset).toString("utf8");
	} catch {
		return undefined;
	} finally {
		await handle?.close().catch(() => {});
	}
}

function windowsCreationNs(created: string): bigint {
	return (BigInt(created) - WINDOWS_EPOCH_OFFSET_TICKS) * 100n;
}

/**
 * Lightweight single-`stat` snapshot of `broker.pid` taken before a broker request (`broker_status` or
 * `register_verified`), so the happy path pays at most one async `stat` and `readFile` runs only if the
 * connection closes unanswered. Returns `undefined` when `agentDir` is `undefined` (for an explicit socket
 * path unrelated to the ambient agent directory).
 */
export async function snapshotBrokerPidBeforeRequest(
	agentDir: string | undefined,
): Promise<BrokerPidStat | undefined> {
	if (agentDir === undefined) return undefined;
	return statBrokerPidAsync(getBrokerPidPath(agentDir));
}

async function statBrokerPidAsync(pidPath: string): Promise<BrokerPidStat> {
	try {
		const info = await stat(pidPath, { bigint: true });
		return { kind: "present", ino: info.ino, mtimeNs: info.mtimeNs, size: info.size };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
		if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
		return { kind: "unreadable", code };
	}
}

function sameBrokerPidStat(before: BrokerPidStat, after: BrokerPidStat): boolean {
	if (before.kind === "missing" && after.kind === "missing") return true;
	if (before.kind === "unreadable" && after.kind === "unreadable") return before.code === after.code;
	if (before.kind === "present" && after.kind === "present") {
		return before.ino === after.ino && before.mtimeNs === after.mtimeNs && before.size === after.size;
	}
	return false;
}

type BrokerPidCheck =
	| { readonly status: "dead" }
	| { readonly status: "alive"; readonly pid: number }
	| { readonly status: "unknown" };

/**
 * Read `broker.pid` after an unanswered close to see whether it names a process known to be gone (dead PID,
 * unlinked mid-read, or on Windows a PID recycled to a later process after `broker.pid` was written).
 * Permanently missing, empty, non-positive, corrupt, or unreadable pid files yield `"unknown"` rather than
 * `"dead"` so they never trigger a retiring retry loop against a live broker.
 */
async function inspectBrokerPidAsync(agentDir: string, statAfter: BrokerPidStat): Promise<BrokerPidCheck> {
	if (statAfter.kind !== "present") return { status: "unknown" };
	let raw: string;
	try {
		raw = await readFile(getBrokerPidPath(agentDir), "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ENOENT" || code === "ENOTDIR" ? { status: "dead" } : { status: "unknown" };
	}
	const pid = parsePositivePid(raw);
	if (pid === undefined) return { status: "unknown" };
	if (!isProcessAlive(pid)) return { status: "dead" };
	if (process.platform === "win32") {
		const created = recognisedProcessStart(nativeProcessCreationTime(pid));
		if (created !== undefined && wroteFileAt(windowsCreationNs(created), statAfter.mtimeNs) === "no") {
			return { status: "dead" };
		}
	}
	return { status: "alive", pid };
}

/** Matches `spawn.ts:lockProcessStartAsync` across Linux, Windows, and macOS without starting a subprocess. */
async function lockProcessStartAsync(pid: number): Promise<string | undefined> {
	if (process.platform === "linux") return readProcessStartToken(pid);
	if (process.platform === "win32") return nativeProcessCreationTime(pid);
	if (process.platform === "darwin") return processCreationTimeOf(pid);
	return undefined;
}

async function isSpawnLockLiveAsync(
	agentDir: string,
	runningBrokerPid: number | undefined,
	nowMs: number = Date.now(),
): Promise<boolean> {
	const lockPath = getBrokerSpawnLockPath(agentDir);
	let written: string;
	try {
		written = await readFile(lockPath, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// Transient Windows sharing violation while a spawner is writing or renaming the lock.
		// Permanent errors (ENOENT, EACCES, EPERM, EISDIR) are not live locks.
		return code === "EBUSY";
	}
	const content = completeLines(written) ?? "";
	const [spawnerLine = "", createdAtLine = "", brokerLine = ""] = content.split("\n");
	const spawnerPid = parseLeadingPositivePid(spawnerLine);
	const createdAt = Number.parseInt(createdAtLine, 10);
	if (spawnerPid === undefined || !Number.isFinite(createdAt)) {
		return (await writerStateAsync(lockPath, written)) === "held";
	}
	if (nowMs - createdAt > SPAWN_LOCK_MAX_AGE_MS) return false;
	const brokerPid = parseLeadingPositivePid(brokerLine);
	// A 3-line lock handed off after a slow start to the same live broker that is already answering
	// does not indicate a replacement in progress.
	if (brokerPid !== undefined && runningBrokerPid !== undefined && brokerPid === runningBrokerPid) {
		return false;
	}
	const line = brokerPid !== undefined ? brokerLine : spawnerLine;
	const pid = brokerPid ?? spawnerPid;
	if (!isProcessAlive(pid)) return false;
	const space = line.indexOf(" ");
	if (space === -1) return true;
	const recorded = recognisedProcessStart(line.slice(space + 1));
	if (recorded === undefined || recorded === "") return true;
	const current = await lockProcessStartAsync(pid);
	return current === undefined || current === recorded;
}

/**
 * True when `broker.retiring` is a small regular file with the exact two-line shape (`<pid>[ <start>]\n<ms>\n`)
 * naming the currently live `runningBrokerPid`, with any supplied process start token recognized and verified against
 * the live process, and with timestamp within `[now - MAX_AGE, now + MAX_FUTURE_SKEW]`. Any unreadable, malformed,
 * extra-line, stale, far-future, or mismatched marker returns `false` so an answering unsupported broker is never
 * livelocked.
 */
async function isRetiringMarkerLiveAsync(
	agentDir: string,
	runningBrokerPid: number | undefined,
	nowMs: number = Date.now(),
): Promise<boolean> {
	if (runningBrokerPid === undefined) return false;
	const written = await readSmallRegularFileUtf8(getBrokerRetiringPath(agentDir), MAX_RETIRING_MARKER_BYTES);
	if (written === undefined || !written.endsWith("\n") || written.includes("\r")) return false;
	const lines = written.slice(0, -1).split("\n");
	if (lines.length !== 2) return false;
	const [pidLine = "", markedAtLine = ""] = lines;
	const parts = pidLine.split(" ");
	if (parts.length !== 1 && parts.length !== 2) return false;
	const pid = parseStrictPositivePid(parts[0] ?? "");
	if (pid === undefined || pid !== runningBrokerPid) return false;
	const markedAt = parseStrictPositiveTimestampMs(markedAtLine);
	if (markedAt === undefined) return false;
	if (nowMs - markedAt > BROKER_RETIRING_MARKER_MAX_AGE_MS) return false;
	if (markedAt - nowMs > BROKER_RETIRING_MARKER_MAX_FUTURE_SKEW_MS) return false;
	if (parts.length === 1) return true;
	const token = parts[1] ?? "";
	if (token === "" || /\s/u.test(token)) return false;
	const recorded = recognisedProcessStart(token);
	if (recorded === undefined || recorded === "") return false;
	const current = await processStartAsync(pid);
	return current !== undefined && current === recorded;
}

/**
 * Shared retiring-broker classifier for connections that closed unanswered (`broker_status` in
 * `broker-routing.ts` / `control.ts` and `register` / `register_verified` in `client.ts`).
 *
 * Returns `true` when the broker retired, crashed, or was replaced while the request was in flight:
 * - nothing answers on `socketPath` anymore, or (when tied to an agent directory):
 * - `broker.pid` changed, was unlinked, or was created across the request,
 * - `broker.pid` names a process known to be gone (exited, or recycled on Windows),
 * - `broker.retiring` names the live broker process while it drains shutdown, or
 * - a live (non-stale) `broker.spawn.lock` is held for a transition in progress.
 *
 * Returns `false` for an answering, unchanged live broker (including explicit custom sockets with
 * `agentDir === undefined` that still answer), so genuinely unsupported or refusing brokers are never
 * mistaken for retiring ones.
 */
export async function isUnansweredCloseFromRetiringBroker(
	socketPath: string,
	agentDir: string | undefined,
	statBefore: BrokerPidStat | undefined,
): Promise<boolean> {
	if (agentDir === undefined || statBefore === undefined) {
		return !(await isSocketAnswering(socketPath));
	}
	const [answering, statAfter] = await Promise.all([
		isSocketAnswering(socketPath),
		statBrokerPidAsync(getBrokerPidPath(agentDir)),
	]);
	if (!answering || !sameBrokerPidStat(statBefore, statAfter)) return true;
	const pidCheck = await inspectBrokerPidAsync(agentDir, statAfter);
	if (pidCheck.status === "dead") return true;
	const runningPid = pidCheck.status === "alive" ? pidCheck.pid : undefined;
	const [retiringMarker, spawnLock] = await Promise.all([
		isRetiringMarkerLiveAsync(agentDir, runningPid),
		isSpawnLockLiveAsync(agentDir, runningPid),
	]);
	return retiringMarker || spawnLock;
}

/**
 * True when a Windows named-pipe `ENOENT` before `register` may come from a live broker still finishing
 * `listen()` (libuv closes its first pipe instance on `ERROR_NO_DATA` before creating the remaining instances),
 * rather than a dead, absent, or retiring broker.
 *
 * When `agentDir` is known, returns `true` only if `broker.pid` names a live, non-retiring process.
 * When `agentDir` is `undefined` (explicit socket path), returns `true` so callers still get a short bounded retry.
 */
export async function mayBrokerBeStartingNamedPipe(agentDir: string | undefined): Promise<boolean> {
	if (agentDir === undefined) return true;
	const statAfter = await statBrokerPidAsync(getBrokerPidPath(agentDir));
	if (statAfter.kind !== "present") return false;
	const pidCheck = await inspectBrokerPidAsync(agentDir, statAfter);
	if (pidCheck.status !== "alive") return false;
	return !(await isRetiringMarkerLiveAsync(agentDir, pidCheck.pid));
}
