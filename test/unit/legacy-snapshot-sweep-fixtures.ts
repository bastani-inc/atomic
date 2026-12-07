import { join } from "node:path";
import { SessionManager, SqlSessionStore } from "@bastani/atomic";
import type { AgentSessionInternalSurface } from "../../packages/coding-agent/src/core/agent-session-methods.js";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import type { LegacySqlSweepResult } from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { makeTempDirectory, removeTempDirectory, sleep } from "../helpers/runtime.js";

export const DELAY_MS = 20;

export const cleanups: (() => Promise<void>)[] = [];

export interface Gate {
	readonly opened: Promise<void>;
	open(): void;
}

export function gate(): Gate {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}

export interface ObservedStore {
	readonly db: SqliteDatabase;
	readonly store: SqlSessionStore;
	readonly sessionSweeps: string[];
	readonly sessionSweepsFinished: string[];
	/** `startedAt` is when each pass started, by `Date.now()`, as the scheduler times them. */
	readonly backgroundPasses: { started: number; finished: number; readonly startedAt: number[] };
	storeClosed: boolean;
	holdSessionSweeps?: Gate;
	holdBackgroundPasses?: Gate;
	skipBackgroundSql?: boolean;
	sessionSweepFailure?: Error;
	backgroundFailure?: Error;
	backgroundResults: LegacySqlSweepResult[];
}

export async function observedStore(): Promise<ObservedStore> {
	const directory = makeTempDirectory("atomic-legacy-schedule-");
	const db = await openNodeSqliteDatabase(join(directory, "sessions.sqlite"));
	const store = await SqlSessionStore.open(db);
	const sweepSession = store.sweepLegacySession.bind(store);
	const sweepBackground = store.sweepLegacyBackground.bind(store);
	const observed: ObservedStore = {
		db,
		store,
		sessionSweeps: [],
		sessionSweepsFinished: [],
		backgroundPasses: { started: 0, finished: 0, startedAt: [] },
		storeClosed: false,
		backgroundResults: [],
	};
	cleanups.push(async () => {
		observed.holdSessionSweeps?.open();
		observed.holdBackgroundPasses?.open();
		if (!observed.storeClosed) await store.close();
		await db.close();
		removeTempDirectory(directory);
	});
	store.sweepLegacySession = async (sessionId) => {
		observed.sessionSweeps.push(sessionId);
		try {
			await observed.holdSessionSweeps?.opened;
			if (observed.sessionSweepFailure) throw observed.sessionSweepFailure;
			return await sweepSession(sessionId);
		} finally {
			observed.sessionSweepsFinished.push(sessionId);
		}
	};
	store.sweepLegacyBackground = async (options) => {
		observed.backgroundPasses.started += 1;
		observed.backgroundPasses.startedAt.push(Date.now());
		try {
			await observed.holdBackgroundPasses?.opened;
			if (observed.backgroundFailure) throw observed.backgroundFailure;
			if (observed.skipBackgroundSql) {
				return (
					observed.backgroundResults.shift() ?? {
						tombstonedEntries: 0,
						sessionsTouched: 0,
						deletedBlobs: 0,
						done: true,
					}
				);
			}
			const result = await sweepBackground(options);
			return observed.backgroundResults.shift() ?? result;
		} finally {
			observed.backgroundPasses.finished += 1;
		}
	};
	return observed;
}

export async function seedSession(
	observed: ObservedStore,
	id: string,
	modifiedAt: string,
	options: { readonly legacy?: boolean } = {},
): Promise<void> {
	const entries = [
		{
			type: "message",
			id: `${id}-m1`,
			parentId: null,
			timestamp: modifiedAt,
			message: { role: "user", content: "written by 0.10.31", timestamp: Date.parse(modifiedAt) },
		},
		...(options.legacy === false
			? []
			: [
					{
						type: "worktree_snapshot",
						id: `${id}-w1`,
						parentId: `${id}-m1`,
						timestamp: modifiedAt,
						root: "/repo",
						snapshotId: `snap-${id}`,
					},
				]),
	] as unknown as SessionEntry[];
	await observed.store.create({ id, version: 4, createdAt: modifiedAt, cwd: "/repo" }, entries);
	await observed.db.run("UPDATE session_sessions SET modified_at = ? WHERE id = ?", modifiedAt, id);
}

export interface SessionShell {
	_disposed: boolean;
	readonly sessionManager: SessionManager;
}

export async function openSession(observed: ObservedStore, id: string): Promise<SessionShell> {
	return { _disposed: false, sessionManager: await SessionManager.open(observed.store, id) };
}

export const surface = (session: SessionShell | object) => session as unknown as AgentSessionInternalSurface;

export async function waitFor(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 15_000;
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(10);
	}
}

export function sweptOnce(observed: ObservedStore, id: string): Promise<void> {
	return waitFor(() => observed.sessionSweepsFinished.includes(id), `the sweep of ${id}`);
}
