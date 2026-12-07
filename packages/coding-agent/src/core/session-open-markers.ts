/**
 * Which sessions are running (#4971): a process that runs a session keeps a marker for it, refreshed on a heartbeat and
 * removed when the session closes or the process exits. A store that keeps markers (`SessionStore.openMarkers`, a table
 * in a SQL store) holds them, so every host and agent directory sharing the store sees them; for any other store they
 * are files under the agent directory, `open-sessions/<session id>/<token>.json`. Deleting a session that has a fresh
 * marker, from another process or from another session of the same process, is refused. A marker of a process on
 * this host counts while that process runs, however long it was suspended; one of another host counts while its
 * heartbeat is fresh, judged on the clock that stamps the marker (#5058): the store's, or the shared file system's.
 */

import { randomBytes } from "node:crypto";
import { readdirSync, rmdirSync, rmSync } from "node:fs";
import { mkdir, readdir, readFile, rm, rmdir, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { getAgentDir, VERSION } from "../config.js";
import { reportDebugAsync } from "./debug.ts";
import { ownProcessStartToken, readProcessStartToken } from "./process-start-token.js";
import { holdSessionClaim } from "./session-claims.js";
import { SessionOpenElsewhereError } from "./session-manager-errors.js";
import { setForkCopyRefusalNote } from "./storage/session/fork-detach.js";
import { setSharedHistorySwitchHost } from "./storage/session/shared-history-switch.js";
import type {
	SessionOpenMarker,
	SessionOpenMarkerAge,
	SessionOpenMarkerStore,
	SessionStore,
} from "./storage/session/types.js";
import { sharedClockNow } from "./storage/shared-clock.ts";
import { removeStagedWritesSync, writeFileWhole } from "./write-file-whole.ts";

/** How often a held marker's heartbeat is refreshed. */
const HEARTBEAT_MS = 15_000;
/** How old the heartbeat of another host's marker may be before the marker no longer counts. */
const STALE_MS = 4 * HEARTBEAT_MS;
/**
 * How long a marker of this host that does not say when its holder started counts while a process with its pid runs: a
 * later process may have been given the pid (#5058).
 */
const UNSTARTED_MARKER_LIMIT_MS = 24 * 60 * 60_000;
const PROCESS_NONCE = randomBytes(8).toString("hex");
let processToken: string | undefined;

/**
 * This process's markers: its pid, a nonce that tells it from an earlier process given the same pid, and when it
 * started, where that can be read, which tells it from a later one (#5058). Fixed once first used.
 */
function ownToken(): string {
	if (processToken === undefined) {
		const started = ownProcessStartToken();
		processToken = `${process.pid}-${PROCESS_NONCE}${started === undefined ? "" : `-${started}`}`;
	}
	return processToken;
}

export async function prepareSessionOpenMarkers(): Promise<void> {
	await readProcessStartToken(process.pid);
}

/** A marker token that names when its holder started. */
const STARTED_TOKEN = /^\d+-[0-9a-f]{16}-([0-9a-f]{12})$/;
/** The session ids a marker directory can be named after, as `assertValidSessionId` accepts them. */
const VALID_SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

/** A process that holds a marker for a session. */
export interface SessionOpenHolder {
	readonly pid: number;
	readonly host: string;
}

/** Marker files under an agent directory, for stores that keep no markers. */
class FileOpenMarkers implements SessionOpenMarkerStore {
	private readonly agentDir: string;
	private readonly pending = new Map<string, Promise<void>>();

	constructor(agentDir: string) {
		this.agentDir = agentDir;
	}

	private directory(sessionId: string): string {
		return join(this.agentDir, "open-sessions", sessionId);
	}

	private inOrder(path: string, operation: () => Promise<void>): Promise<void> {
		const result = (this.pending.get(path) ?? Promise.resolve()).then(operation);
		const settled = result.catch(() => {});
		this.pending.set(path, settled);
		void settled.then(() => {
			if (this.pending.get(path) === settled) this.pending.delete(path);
		});
		return result;
	}

	put(sessionId: string, marker: SessionOpenMarker): Promise<void> {
		const path = join(this.directory(sessionId), `${marker.token}.json`);
		return this.inOrder(path, async () => {
			await mkdir(dirname(path), { recursive: true });
			await writeFileWhole(path, JSON.stringify({ pid: marker.pid, host: marker.host }));
		});
	}

	remove(sessionId: string, token: string): Promise<void> {
		const directory = this.directory(sessionId);
		const path = join(directory, `${token}.json`);
		return this.inOrder(path, async () => {
			try {
				await rm(path, { force: true });
			} catch {}
			try {
				await rmdir(directory);
			} catch {}
		});
	}

	removeSync(sessionId: string, token: string): void {
		const directory = this.directory(sessionId);
		const markerName = `${token}.json`;
		const path = join(directory, markerName);
		// Remove staged files before the marker path so a racing rename cannot leave the marker behind.
		removeStagedWritesSync(path);
		try {
			rmSync(path, { force: true });
		} catch {}
		try {
			rmdirSync(directory);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			// A staged write of this process may have created its file just before rmdirSync; remove only ours and retry.
			const stagedPrefix = `${markerName}.${process.pid}.`;
			let removedAny = false;
			try {
				for (const name of readdirSync(directory)) {
					if (name === markerName || (name.startsWith(stagedPrefix) && name.endsWith(".tmp"))) {
						try {
							rmSync(join(directory, name), { force: true });
							removedAny = true;
						} catch {}
					}
				}
			} catch {
				return;
			}
			if (removedAny) {
				try {
					rmdirSync(directory);
				} catch {}
			}
		}
	}

	async list(sessionId: string): Promise<readonly SessionOpenMarkerAge[]> {
		const directory = this.directory(sessionId);
		await Promise.all([...this.pending].flatMap(([path, settled]) => (dirname(path) === directory ? [settled] : [])));
		let names: string[];
		try {
			names = await readdir(directory);
		} catch {
			return [];
		}
		if (names.length === 0) return [];
		// Ages on the clock that stamps the files, which hosts sharing the agent directory share (#5058).
		const now = await sharedClockNow(dirname(directory));
		const markers: SessionOpenMarkerAge[] = [];
		for (const name of names) {
			// A marker being written under a name of its own is not one yet.
			if (!name.endsWith(".json")) continue;
			const path = join(directory, name);
			try {
				const parsed = JSON.parse(await readFile(path, "utf8")) as { pid?: unknown; host?: unknown };
				if (typeof parsed.pid !== "number" || typeof parsed.host !== "string") continue;
				const token = name.replace(/\.json$/, "");
				const ageMs = Math.max(0, now - (await stat(path)).mtimeMs);
				markers.push({ token, pid: parsed.pid, host: parsed.host, ageMs });
			} catch {
				// Being written or removed right now, or not a marker.
			}
		}
		return markers;
	}
}

const fileMarkers = new Map<string, FileOpenMarkers>();

function fileMarkersIn(agentDir: string): FileOpenMarkers {
	let markers = fileMarkers.get(agentDir);
	if (markers === undefined) {
		markers = new FileOpenMarkers(agentDir);
		fileMarkers.set(agentDir, markers);
	}
	return markers;
}

/** Where `store`'s sessions are marked open: in the store when it keeps markers, else under `agentDir`. */
function markersFor(store: SessionStore | undefined, agentDir: string): SessionOpenMarkerStore {
	return store?.openMarkers ?? fileMarkersIn(agentDir);
}

interface HeldMarker {
	readonly markers: SessionOpenMarkerStore;
	readonly sessionId: string;
	holds: number;
	/** Initial marker publication promise; settled once the marker is committed or rejected. */
	ready: Promise<void>;
	/** Whether the latest `ready` promise rejected so an awaiting caller retries once instead of trusting a failed put. */
	failed: boolean;
}

/** Markers this process holds, by store and then session id. */
const held = new Map<SessionOpenMarkerStore, Map<string, HeldMarker>>();
/** File-backed markers whose `release()` left `held` and whose async removal has not yet settled. */
const releasing = new Map<FileOpenMarkers, Map<string, number>>();
let heldCount = 0;
let heartbeat: ReturnType<typeof setInterval> | undefined;

function trackReleasing(markers: FileOpenMarkers, sessionId: string): void {
	let sessions = releasing.get(markers);
	if (sessions === undefined) {
		sessions = new Map();
		releasing.set(markers, sessions);
	}
	sessions.set(sessionId, (sessions.get(sessionId) ?? 0) + 1);
}

function untrackReleasing(markers: FileOpenMarkers, sessionId: string): void {
	const sessions = releasing.get(markers);
	if (sessions === undefined) return;
	const next = (sessions.get(sessionId) ?? 1) - 1;
	if (next > 0) sessions.set(sessionId, next);
	else {
		sessions.delete(sessionId);
		if (sessions.size === 0) releasing.delete(markers);
	}
}

function ownMarker(): SessionOpenMarker {
	// Published releases >= 0.11.0 carry reader fencing by version; source-checkout dev builds (0.0.0) stamp explicit
	// build metadata so PostgreSQL trim distinguishes fenced dev builds from pre-change 0.0.0 builds.
	return {
		token: ownToken(),
		pid: process.pid,
		host: hostname(),
		build: VERSION === "0.0.0" ? "0.0.0+trim-fence" : VERSION,
	};
}

function startMarkerPut(marker: HeldMarker): Promise<void> {
	marker.failed = false;
	const put = marker.markers.put(marker.sessionId, ownMarker());
	marker.ready = put;
	// Suppress unhandled rejection for fire-and-forget callers; awaiting callers still observe `put`.
	put.catch(() => {
		if (marker.ready === put) marker.failed = true;
	});
	return put;
}

function registerHeldMarker(
	markers: SessionOpenMarkerStore,
	sessionId: string,
	releaseClaim: (() => Promise<void>) | undefined,
): { readonly marker: HeldMarker; readonly release: () => Promise<void>; readonly reused: boolean } {
	let sessions = held.get(markers);
	if (sessions === undefined) {
		sessions = new Map();
		held.set(markers, sessions);
	}
	let marker = sessions.get(sessionId);
	const reused = marker !== undefined;
	if (marker === undefined) {
		marker = { markers, sessionId, holds: 0, ready: Promise.resolve(), failed: false };
		sessions.set(sessionId, marker);
		heldCount++;
		startMarkerPut(marker);
		if (heartbeat === undefined) {
			heartbeat = setInterval(refreshMarkers, HEARTBEAT_MS);
			heartbeat.unref();
		}
	}
	const holding = marker;
	const owner = sessions;
	holding.holds++;
	let released = false;
	const release = async () => {
		if (released) return;
		released = true;
		const releasingClaim = releaseClaim?.();
		if (--holding.holds > 0) {
			await releasingClaim;
			return;
		}
		owner.delete(sessionId);
		if (owner.size === 0) held.delete(markers);
		if (--heldCount === 0 && heartbeat !== undefined) {
			clearInterval(heartbeat);
			heartbeat = undefined;
		}
		if (markers instanceof FileOpenMarkers) trackReleasing(markers, sessionId);
		try {
			await releasingClaim;
			if (held.get(markers)?.has(sessionId)) return;
			await markers.remove(sessionId, ownToken()).catch(() => {});
		} finally {
			if (markers instanceof FileOpenMarkers) untrackReleasing(markers, sessionId);
		}
	};
	return { marker: holding, release, reused };
}

function refreshMarkers(): void {
	for (const sessions of held.values()) {
		for (const marker of sessions.values()) {
			// Best effort for background heartbeats, while recording failure so a later awaited admission renews it.
			startMarkerPut(marker);
		}
	}
}

// A process that exits with sessions still open removes their marker files; one killed leaves them stale. Markers in a
// store cannot be removed at exit; they go stale the same way.
process.on("exit", () => {
	for (const sessions of held.values()) {
		for (const marker of sessions.values()) {
			if (marker.markers instanceof FileOpenMarkers) marker.markers.removeSync(marker.sessionId, ownToken());
		}
	}
	for (const [markers, sessions] of releasing) {
		for (const sessionId of sessions.keys()) {
			if (!held.get(markers)?.has(sessionId)) markers.removeSync(sessionId, ownToken());
		}
	}
});

/**
 * Records that this process has `sessionId` of `store` open, until the returned function is called, once; holds by
 * one process for one session share a marker. Never throws, and neither does the release: a marker that cannot be
 * written leaves the session unprotected.
 */
export function holdSessionOpenMarker(
	sessionId: string,
	options: { readonly store?: SessionStore; readonly agentDir?: string } = {},
): () => Promise<void> {
	const agentDir = options.agentDir ?? getAgentDir();
	// Claims belong to each hold's agent directory, even when the open marker is shared through a store.
	const releaseClaim = holdSessionClaim(sessionId, agentDir);
	// Opaque imported IDs may not have a file marker, but store-backed markers use bound parameters and stay safe.
	if (options.store?.openMarkers === undefined && !VALID_SESSION_ID.test(sessionId))
		return releaseClaim ?? (async () => {});
	const markers = markersFor(options.store, agentDir);
	return registerHeldMarker(markers, sessionId, releaseClaim).release;
}

/**
 * Marks `sessionId` of `store` open and awaits initial marker publication so callers can fence reads and live session
 * startup against concurrent deletions and tool-output trims. Fails closed by releasing its hold and rejecting if
 * marker publication fails.
 */
export async function acquireSessionOpenMarker(
	sessionId: string,
	options: { readonly store?: SessionStore; readonly agentDir?: string } = {},
): Promise<() => Promise<void>> {
	const agentDir = options.agentDir ?? getAgentDir();
	const releaseClaim = holdSessionClaim(sessionId, agentDir);
	if (options.store?.openMarkers === undefined && !VALID_SESSION_ID.test(sessionId))
		return releaseClaim ?? (async () => {});
	const markers = markersFor(options.store, agentDir);
	const { marker, release, reused } = registerHeldMarker(markers, sessionId, releaseClaim);
	try {
		// Re-establish a reused process-local hold under the current fence so a new reader never relies on an old
		// publication whose background heartbeat renewals may have failed or expired remotely.
		const pending = reused || marker.failed ? startMarkerPut(marker) : marker.ready;
		await pending;
		return release;
	} catch (error) {
		await release();
		throw error;
	}
}

/** Whether `pid` is a live process on this host; one this process may not signal (EPERM) still exists. */
function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as { readonly code?: unknown }).code === "EPERM";
	}
}

/**
 * Whether the holder of `marker`, a marker of this host, still runs (#5058): a process with its pid that started when
 * the marker says, or, for a marker that does not say, any process with its pid for a day after its last heartbeat. A
 * marker whose start cannot be read right now is its holder's while a process with its pid runs (#5141).
 */
async function holderRuns(marker: SessionOpenMarkerAge): Promise<boolean> {
	if (marker.pid === process.pid) {
		await prepareSessionOpenMarkers();
		return marker.token === ownToken();
	}
	const started = STARTED_TOKEN.exec(marker.token)?.[1];
	const current = started === undefined ? undefined : await readProcessStartToken(marker.pid);
	if (current !== undefined) return current === started;
	// A start recorded yet unreadable right now, as when a read timed out, never makes a running process another one
	// (#5141); only a marker naming no start is judged by its age.
	return (started !== undefined || marker.ageMs <= UNSTARTED_MARKER_LIMIT_MS) && processAlive(marker.pid);
}

/**
 * Whether the process that keeps `marker` still runs, as {@link findSessionOpenHolder} judges it: one of this host while
 * it runs, however long it was suspended; one of another host while its heartbeat is fresh.
 */
export async function sessionOpenMarkerRuns(marker: SessionOpenMarkerAge): Promise<boolean> {
	return marker.host === hostname() ? await holderRuns(marker) : marker.ageMs <= STALE_MS;
}

// A session store's open switches it to shared-history forks only once no older Atomic runs a session there (#6560): it
// judges their markers as this module does, and notes a switch it leaves for later in the debug log.
setSharedHistorySwitchHost({
	live: sessionOpenMarkerRuns,
	skipped: (fields) => {
		reportDebugAsync("storage", "shared-history-forks-deferred", fields).catch(() => {});
	},
});
// A fork's copy of the rows it shares that a missing source chunk refused, with the write that needed it, is noted there too.
setForkCopyRefusalNote((fields) => {
	reportDebugAsync("storage", "fork-copy-refused", fields).catch(() => {});
});

/** This process as its session markers name it, for records that must later tell whether it still runs. */
export function sessionOpenProcessMarker(): SessionOpenMarker {
	return ownMarker();
}

/**
 * Whether the process `marker` names still runs, judged as a holder of `sessionId` is judged: one of this host while a
 * process with its pid and start runs, one of another host while a fresh marker of `sessionId` carries its token.
 */
export async function sessionProcessRuns(
	marker: SessionOpenMarker,
	sessionId: string,
	options: { readonly store?: SessionStore; readonly agentDir?: string } = {},
): Promise<boolean> {
	if (marker.host === hostname()) return holderRuns({ ...marker, ageMs: 0 });
	if (!VALID_SESSION_ID.test(sessionId)) return false;
	const markers = markersFor(options.store, options.agentDir ?? getAgentDir());
	return (await markers.list(sessionId)).some((listed) => listed.token === marker.token && listed.ageMs <= STALE_MS);
}

/**
 * A running session, in another process or in this one, that has `sessionId` of `store` open, or undefined when none
 * does. Stale markers are removed.
 */
export async function findSessionOpenHolder(
	sessionId: string,
	options: { readonly store?: SessionStore; readonly agentDir?: string } = {},
): Promise<SessionOpenHolder | undefined> {
	if (!VALID_SESSION_ID.test(sessionId)) return undefined;
	const markers = markersFor(options.store, options.agentDir ?? getAgentDir());
	const host = hostname();
	for (const marker of await markers.list(sessionId)) {
		// A process of this host is judged by whether it runs, never by its heartbeat, which a suspended one misses.
		if (marker.host === host ? !(await holderRuns(marker)) : marker.ageMs > STALE_MS) {
			await markers.remove(sessionId, marker.token).catch(() => {});
			continue;
		}
		return { pid: marker.pid, host: marker.host };
	}
	return undefined;
}

/** Rejects with a {@link SessionOpenElsewhereError} when a running session has `sessionId` of `store` open (#4971). */
export async function assertSessionNotOpenElsewhere(
	sessionId: string,
	options: { readonly store?: SessionStore; readonly agentDir?: string } = {},
): Promise<void> {
	const holder = await findSessionOpenHolder(sessionId, options);
	if (holder !== undefined) throw new SessionOpenElsewhereError(sessionId, holder);
}
