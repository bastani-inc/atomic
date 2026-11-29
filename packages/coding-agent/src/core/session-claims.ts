/**
 * Which process owns a live session (#5135): startup and replacement paths claim it before they write to it or restore
 * its checkouts, so that two processes sharing the agent directory never open one session for writing at once. A claim is
 * a file `session-claims/<session id>.json` under the agent directory, created atomically: it is written in full under
 * a name of its own, flushed, and then linked into place, which fails when a claim is already there. It names the
 * holder's host, pid and, where that can be read, when the holder started, so a later process given the same pid is
 * never taken for the holder. A claim whose holder on this host is gone, as after SIGKILL, or whose heartbeat stopped,
 * for a holder on another host sharing the agent directory, is taken over. A claim is released when the session it
 * was taken for closes in this process, and at exit.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	linkSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { link, mkdir, open, readFile, rename, rm, stat, utimes } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	prepareTakeoverMutex,
	processMayRunAsync,
	putBack,
	putBackAsync,
	removeAside,
	removeAsideAsync,
	takeTakeoverMutex,
	takeTakeoverMutexAsync,
} from "./lock-takeover.js";
import { processStartToken, processStartTokenAsync } from "./process-start-token.js";
import { SessionAlreadyOpenError } from "./session-manager-errors.js";

/** How often a held claim's heartbeat is refreshed. */
const HEARTBEAT_MS = 15_000;
/** How old the heartbeat of a claim of another host may be before the claim no longer counts. */
const STALE_MS = 4 * HEARTBEAT_MS;
/** Attempts to claim a session whose claims keep changing hands under this process. */
const MAX_ATTEMPTS = 100;
/** How long a claim waits before it looks again while another process takes a dead claim over. */
const TAKEOVER_WAIT_MS = 20;
/** Tells this process's claims from an earlier process given the same pid. */
const PROCESS_TOKEN = `${process.pid}-${randomBytes(8).toString("hex")}`;

interface ClaimRecord {
	readonly token: string;
	readonly pid: number;
	readonly host: string;
	readonly started?: string;
}

interface HeldClaim {
	readonly path: string;
	/** Open markers that took this claim over: closing the last session releases the claim. */
	attachments: number;
	/** Preflight holds, which keep the claim across a same-ID replacement. */
	reservations: number;
	/** An outstanding claimSession() caller that has not handed the claim to a marker. */
	unattached: boolean;
}

/** The claims this process holds, by session id. */
const held = new Map<string, HeldClaim>();
const acquiring = new Map<string, Promise<HeldClaim>>();
let heartbeat: ReturnType<typeof setInterval> | undefined;

function claimPath(agentDir: string, sessionId: string): string {
	// Imported IDs are opaque, including the empty ID. Preserve existing claim names for portable IDs, but
	// never use a path-like, device, or overlong ID directly as a filename (including the takeover suffixes).
	const portable = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,178}[A-Za-z0-9])?$/.test(sessionId);
	const device = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(sessionId);
	const name =
		sessionId === "" || (portable && !device)
			? sessionId
			: `~${createHash("sha256").update(sessionId).digest("hex")}`;
	return join(agentDir, "session-claims", `${name}.json`);
}

interface ReadClaim {
	readonly record: ClaimRecord | undefined;
	readonly ageMs: number;
}

function readClaim(path: string): ReadClaim | undefined {
	let text: string;
	let ageMs: number;
	try {
		ageMs = Date.now() - statSync(path).mtimeMs;
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	return parseClaim(text, ageMs);
}

async function readClaimAsync(path: string): Promise<ReadClaim | undefined> {
	let text: string;
	let ageMs: number;
	try {
		ageMs = Date.now() - (await stat(path)).mtimeMs;
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	return parseClaim(text, ageMs);
}

function parseClaim(text: string, ageMs: number): ReadClaim {
	let parsed: Partial<ClaimRecord> | undefined;
	try {
		parsed = JSON.parse(text) as Partial<ClaimRecord>;
	} catch {
		// Never written by a claim, which is linked into place only once complete.
	}
	const valid = typeof parsed?.token === "string" && typeof parsed.pid === "number" && typeof parsed.host === "string";
	return { record: valid ? (parsed as ClaimRecord) : undefined, ageMs };
}

/** Whether `pid` is a live process on this host; one this process may not signal (EPERM) still exists. */
function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Whether the process that wrote `record` still runs, by its pid and when it started, as worktree leases are judged. */
function holderRuns(record: ClaimRecord, ageMs: number): boolean {
	if (record.host !== hostname()) return ageMs <= STALE_MS;
	// This process's pid: an earlier process given it, or a claim of this process it no longer holds.
	if (record.pid === process.pid) return false;
	const started = record.started === undefined ? undefined : processStartToken(record.pid);
	if (started !== undefined) return started === record.started;
	return processAlive(record.pid);
}

async function holderRunsAsync(record: ClaimRecord, ageMs: number): Promise<boolean> {
	if (record.host !== hostname()) return ageMs <= STALE_MS;
	return record.pid !== process.pid && processMayRunAsync(record);
}

/** Writes `record` in full under a name of its own, flushed, and links it to `path`; false when a claim is there. */
function linkClaim(path: string, record: ClaimRecord): boolean {
	const staging = `${path}.${record.token}.tmp`;
	const fd = openSync(staging, "w");
	try {
		writeSync(fd, JSON.stringify(record));
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	try {
		linkSync(staging, path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	} finally {
		rmSync(staging);
	}
}

async function linkClaimAsync(path: string, record: ClaimRecord): Promise<boolean> {
	const staging = `${path}.${record.token}.tmp`;
	const file = await open(staging, "w");
	try {
		try {
			await file.writeFile(JSON.stringify(record));
			await file.sync();
		} finally {
			await file.close();
		}
		await link(staging, path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	} finally {
		// Do not lose track of a successfully linked claim if staging cleanup fails.
		await rm(staging, { force: true }).catch(() => {});
	}
}

/** Whether the claim read from `path` is still the dead one with `token` that was judged. */
function stillDead(claim: ReturnType<typeof readClaim>, token: string | undefined): boolean {
	if (claim === undefined || claim.record?.token !== token) return false;
	return claim.record === undefined || !holderRuns(claim.record, claim.ageMs);
}

/**
 * Removes the claim at `path` when it is still the one with `token` that was found dead (#5179). Takeovers take turns
 * under the takeover mutex, an advisory lock the kernel releases when its holder dies (#5193), and the whole removal
 * runs while it is held: the claim is judged again inside it and moved aside, and removed only when the moved record is
 * the dead one. A claim moved that is not is linked back only while no claim is in its place, never replacing one. A
 * mutex held elsewhere is contention: the caller looks again.
 */
function removeDeadClaim(path: string, token: string | undefined): void {
	const mutex = takeTakeoverMutex(path, TAKEOVER_WAIT_MS);
	if (mutex === undefined) {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, TAKEOVER_WAIT_MS);
		return;
	}
	try {
		if (!stillDead(readClaim(path), token) || !mutex.owned()) return;
		const aside = `${path}.${randomUUID()}.dead`;
		try {
			renameSync(path, aside);
		} catch {
			// Gone meanwhile: the next attempt links a claim in its place.
			return;
		}
		if (readClaim(aside)?.record?.token === token) removeAside(aside);
		else putBack(aside, path);
	} finally {
		mutex.release();
	}
}

async function removeDeadClaimAsync(path: string, token: string | undefined): Promise<void> {
	const mutex = await takeTakeoverMutexAsync(path, TAKEOVER_WAIT_MS);
	if (mutex === undefined) {
		await delay(TAKEOVER_WAIT_MS);
		return;
	}
	try {
		const claim = await readClaimAsync(path);
		if (claim === undefined || claim.record?.token !== token) return;
		if (claim.record !== undefined && (await holderRunsAsync(claim.record, claim.ageMs))) return;
		if (!(await mutex.owned())) return;
		const aside = `${path}.${randomUUID()}.dead`;
		try {
			await rename(path, aside);
		} catch {
			// Gone meanwhile: the next attempt links a claim in its place.
			return;
		}
		if ((await readClaimAsync(aside))?.record?.token === token) await removeAsideAsync(aside);
		else await putBackAsync(aside, path);
	} finally {
		await mutex.release();
	}
}

function registerClaim(sessionId: string, path: string, unattached: boolean): HeldClaim {
	const claim: HeldClaim = { path, attachments: 0, reservations: 0, unattached };
	held.set(sessionId, claim);
	if (heartbeat === undefined) {
		heartbeat = setInterval(refreshClaims, HEARTBEAT_MS);
		heartbeat.unref();
	}
	return claim;
}

function refreshClaims(): void {
	const now = new Date();
	for (const claim of held.values()) {
		// Best effort: only a holder on another host is judged by its heartbeat.
		utimes(claim.path, now, now).catch(() => {});
	}
}

function ownClaim(path: string): boolean {
	return readClaim(path)?.record?.token === PROCESS_TOKEN;
}

function forgetClaim(sessionId: string, claim: HeldClaim): boolean {
	if (held.get(sessionId) !== claim) return false;
	held.delete(sessionId);
	if (held.size === 0 && heartbeat !== undefined) {
		clearInterval(heartbeat);
		heartbeat = undefined;
	}
	return true;
}

function dropClaim(sessionId: string, claim: HeldClaim): void {
	if (!forgetClaim(sessionId, claim)) return;
	try {
		if (ownClaim(claim.path)) rmSync(claim.path);
	} catch {
		// Gone already; a claim left behind is taken over once this process is gone.
	}
}

const releasing = new Map<string, Promise<void>>();

function dropClaimAsync(sessionId: string, claim: HeldClaim): Promise<void> {
	if (!forgetClaim(sessionId, claim)) return Promise.resolve();
	const removal: Promise<void> = removeOwnClaim(claim.path).finally(() => {
		if (releasing.get(sessionId) === removal) releasing.delete(sessionId);
	});
	releasing.set(sessionId, removal);
	return removal;
}

async function removeOwnClaim(path: string): Promise<void> {
	try {
		if ((await readClaimAsync(path))?.record?.token === PROCESS_TOKEN) await rm(path);
	} catch {}
}

async function releaseFinished(sessionId: string): Promise<void> {
	for (let pending = releasing.get(sessionId); pending !== undefined; pending = releasing.get(sessionId))
		await pending;
}

// A process that exits with claims removes them; one killed leaves them for the next resume to take over.
process.on("exit", () => {
	for (const [sessionId, claim] of held) dropClaim(sessionId, claim);
});

export async function prepareSessionClaim(sessionId: string, options: { readonly agentDir: string }): Promise<void> {
	await releaseFinished(sessionId);
	const path = claimPath(options.agentDir, sessionId);
	const holder = await claimHolderAsync(path);
	await prepareTakeoverMutex(path, holder);
	await releaseFinished(sessionId);
}

async function claimHolderAsync(path: string): Promise<ClaimRecord | undefined> {
	try {
		return (await readClaimAsync(path))?.record;
	} catch {
		return undefined;
	}
}

/**
 * Claims `sessionId` for this process before a resume writes to it or restores its checkouts (#5135). Rejects with a
 * {@link SessionAlreadyOpenError} naming the holder, having changed nothing, when another live process holds it, or
 * while this process still releases it ({@link prepareSessionClaim} waits for that release). A claim this process
 * holds already is kept as it is. Returns a release for a resume that stops before its session
 * opens; once the session's open marker took the claim over (see {@link attachSessionClaim}) the release does
 * nothing, and the claim lasts until the session closes or this process exits.
 */
export function claimSession(sessionId: string, options: { readonly agentDir: string }): () => void {
	// Held by this process already: its holder keeps it.
	if (held.has(sessionId)) return () => {};
	if (releasing.has(sessionId) || acquiring.has(sessionId))
		throw new SessionAlreadyOpenError(sessionId, { pid: process.pid, host: hostname() });
	const path = claimPath(options.agentDir, sessionId);
	mkdirSync(join(options.agentDir, "session-claims"), { recursive: true });
	const started = processStartToken(process.pid);
	const record: ClaimRecord = {
		token: PROCESS_TOKEN,
		pid: process.pid,
		host: hostname(),
		...(started === undefined ? {} : { started }),
	};
	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
		if (linkClaim(path, record)) {
			const claim = registerClaim(sessionId, path, true);
			return () => {
				if (!claim.unattached) return;
				claim.unattached = false;
				if (!claim.reservations) dropClaim(sessionId, claim);
			};
		}
		const current = readClaim(path);
		if (current === undefined) continue;
		if (current.record !== undefined && holderRuns(current.record, current.ageMs)) {
			throw new SessionAlreadyOpenError(sessionId, current.record);
		}
		removeDeadClaim(path, current.record?.token);
	}
	const current = readClaim(path)?.record;
	throw new SessionAlreadyOpenError(sessionId, current ?? { pid: 0, host: "unknown" });
}

async function claimSessionAsync(sessionId: string, path: string): Promise<HeldClaim> {
	await releaseFinished(sessionId);
	await mkdir(dirname(path), { recursive: true });
	const started = await processStartTokenAsync(process.pid);
	const record: ClaimRecord = {
		token: PROCESS_TOKEN,
		pid: process.pid,
		host: hostname(),
		...(started === undefined ? {} : { started }),
	};
	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
		if (await linkClaimAsync(path, record)) return registerClaim(sessionId, path, false);
		const current = await readClaimAsync(path);
		if (current === undefined) continue;
		if (current.record !== undefined && (await holderRunsAsync(current.record, current.ageMs))) {
			throw new SessionAlreadyOpenError(sessionId, current.record);
		}
		await removeDeadClaimAsync(path, current.record?.token);
	}
	const holder = (await readClaimAsync(path))?.record;
	throw new SessionAlreadyOpenError(sessionId, holder ?? { pid: 0, host: "unknown" });
}

export interface LiveSessionClaimOptions {
	readonly agentDir: string;
	/** Read-only interactive mirror: preserve an existing host claim but never contend with our own engine. */
	readonly mirror?: boolean;
	/** The host may already hold the engine startup session or have just forked this target. */
	readonly hostPid?: number;
}

/** Reserve the live writer's claim before it reads and writes the target; its open marker takes over on success. */
export async function acquireLiveSessionClaim(
	sessionId: string,
	options: LiveSessionClaimOptions,
): Promise<() => Promise<void>> {
	const path = claimPath(options.agentDir, sessionId);
	let claim = held.get(sessionId);
	if (claim === undefined && !options.mirror && options.hostPid !== undefined) {
		const current = await readClaimAsync(path);
		if (
			current?.record !== undefined &&
			current.record.pid === options.hostPid &&
			current.record.host === hostname() &&
			(await holderRunsAsync(current.record, current.ageMs))
		)
			return async () => {};
		claim = held.get(sessionId);
	}
	if (claim === undefined) {
		if (options.mirror) return async () => {};
		let pending = acquiring.get(sessionId);
		if (pending === undefined) {
			pending = claimSessionAsync(sessionId, path).finally(() => acquiring.delete(sessionId));
			acquiring.set(sessionId, pending);
		}
		claim = await pending;
	}
	const reserved = claim;
	reserved.reservations++;
	let released = false;
	return async () => {
		if (released) return;
		released = true;
		reserved.reservations--;
		await dropUnusedClaim(sessionId, reserved);
	};
}

function dropUnusedClaim(sessionId: string, claim: HeldClaim): Promise<void> | undefined {
	if (!claim.unattached && !claim.attachments && !claim.reservations) return dropClaimAsync(sessionId, claim);
}

/**
 * Hands the claim this process holds for `sessionId`, if any, to the session's open marker (#5135): the claim then
 * lasts until the returned function is called, when the session closes. That function never rejects.
 */
export function attachSessionClaim(sessionId: string): (() => Promise<void>) | undefined {
	if (held.get(sessionId)?.attachments) return undefined;
	return holdSessionClaim(sessionId);
}

/** Different store handles can hold separate open markers for the same process claim. */
export function holdSessionClaim(sessionId: string): (() => Promise<void>) | undefined {
	const claim = held.get(sessionId);
	if (claim === undefined) return undefined;
	claim.attachments++;
	claim.unattached = false;
	let released = false;
	return async () => {
		if (released) return;
		released = true;
		claim.attachments--;
		await dropUnusedClaim(sessionId, claim);
	};
}
