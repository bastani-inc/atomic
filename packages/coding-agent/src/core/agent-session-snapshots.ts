/**
 * `AgentSession` blockdiff snapshot integration:
 * - `session.snapshots.save({ reason, stopBackgroundWork, signal })`
 * - `session.snapshots.status()`
 * - `session.snapshots.head({ signal })`
 * - `session.close({ snapshots: "save" | "skip", signal })`
 * - Automatic turn-end capture (never mid-turn; `busy` refusal if called while streaming).
 *
 * A session always opens, whatever the state of snapshot storage, and tells its user each snapshot problem once:
 * the open outcome as one `snapshot_restored` event, and each distinct turn-end failure as one `snapshot_save_failed`
 * event. Turn-end saves run only while snapshots are active (enabled and with valid storage); a failing save is tried
 * again at the next turn end, so rotated credentials or a store that comes back are picked up.
 */

import type { AssistantMessage } from "@bastani/atomic-ai/compat";
import type { AgentSession } from "./agent-session.js";
import type { AgentSessionInternalSurface } from "./agent-session-methods.ts";
import type { SessionManager } from "./session-manager.js";
import { manifestObjectKey } from "./snapshot-storage/index.js";
import { trustSnapshotWorktreeForGit } from "./snapshots/git-trust.js";
import {
	type AgentSessionCloseOptions,
	type AgentSessionSnapshotsHandle,
	isLegacySnapshotEntry,
	LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
	lowDiskSpaceNotice,
	readChainMarker,
	resolveEffectiveSnapshotConfig,
	resolveWorktreeStateDir,
	restoreSnapshotInternal,
	type SessionSnapshotPointer,
	SNAPSHOT_POINTER_CUSTOM_TYPE,
	SnapshotError,
	type SnapshotErrorCode,
	type SnapshotRestoreReport,
	type SnapshotSaveReason,
	type SnapshotSaveReport,
	type SnapshotSdkOptions,
	saveSnapshotInternal,
	snapshotHeadInternal,
	snapshotStatusInternal,
	toSnapshotError,
	turnEndSnapshotSupport,
} from "./snapshots/index.js";
import { stopAllBackgroundWork } from "./tasks/stop-all.ts";

/** The outcome of the automatic restore that ran while a session opened, and the line to show about it. */
export interface SessionSnapshotsOpening {
	readonly report: SnapshotRestoreReport;
	readonly notice?: string;
}

/** What a session remembers so that each snapshot problem reaches its user once. */
export interface SessionSnapshotNotices {
	/** The outcome of the automatic restore that ran while the session opened. */
	readonly open: SessionSnapshotsOpening | undefined;
	/** Whether the open outcome was already announced as a `snapshot_restored` event. */
	openAnnounced: boolean;
	/** Failure codes of turn-end saves already reported since the last successful save or settings change. */
	readonly reportedCodes: Set<SnapshotErrorCode>;
	/** Whether this session already warned that the disk holding its worktree image is running out of room. */
	lowDiskSpaceAnnounced?: boolean;
}

export function createSessionSnapshotNotices(open: SessionSnapshotsOpening | undefined): SessionSnapshotNotices {
	const report = open?.report;
	return {
		open,
		openAnnounced: false,
		reportedCodes:
			report?.status === "conversation-only" && report.error !== undefined
				? new Set([report.error.code])
				: new Set<SnapshotErrorCode>(),
	};
}

/**
 * Runs the automatic restore of a session being opened. It never throws for snapshot reasons: storage that is missing,
 * invalid, unreachable or refused becomes a conversation-only outcome, so the session opens and works without it.
 * Only the caller's own abort propagates.
 */
export async function openSessionSnapshots(options: {
	readonly cwd: string;
	readonly agentDir: string;
	readonly sessionManager: SessionManager;
	readonly snapshots: SnapshotSdkOptions | undefined;
	readonly signal: AbortSignal | undefined;
}): Promise<SessionSnapshotsOpening> {
	const entries = options.sessionManager.getEntries();
	const hasUnsweptLegacySnapshots = entries.some((entry) => isLegacySnapshotEntry(entry));
	const hasRemovedLegacyTombstones = entries.some(
		(entry) => entry.type === "custom" && entry.customType === LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
	);
	let report: SnapshotRestoreReport;
	try {
		report = await restoreSnapshotInternal({
			cwd: options.cwd,
			defaultChain: options.sessionManager.getSessionId() || undefined,
			snapshots: options.snapshots,
			agentDir: options.agentDir,
			hadLegacySnapshots: hasUnsweptLegacySnapshots || hasRemovedLegacyTombstones,
			legacySnapshotsAlreadyRemoved: !hasUnsweptLegacySnapshots && hasRemovedLegacyTombstones,
			degradeOnError: true,
			allowOverwrite: false,
			signal: options.signal,
		});
	} catch (error) {
		if (options.signal?.aborted) throw error;
		const err = toSnapshotError(error);
		report = { status: "conversation-only", why: "error", message: err.message, error: err };
	}
	// Git refuses a folder another account owns; trust exactly the worktree Atomic just restored or verified.
	if (report.status === "restored" || report.status === "current") {
		await trustSnapshotWorktreeForGit(options.cwd).catch(() => {});
	}
	const opened = await openNoticeText(report, options);
	const olderFormat =
		(hasUnsweptLegacySnapshots || hasRemovedLegacyTombstones) &&
		!(report.status === "conversation-only" && report.why === "older-format")
			? OLDER_FORMAT_NOTICE
			: undefined;
	const notice = [opened, olderFormat].filter((line) => line !== undefined).join(" ");
	return notice === "" ? { report } : { report, notice };
}

const OLDER_FORMAT_NOTICE =
	"This session's files were saved by an older Atomic (0.10) and can't be restored; the conversation is intact.";

function sessionDefaultChain(session: AgentSessionInternalSurface): string | undefined {
	const id = session.sessionManager.getSessionId();
	return id || undefined;
}

/** The line a session shows for its open outcome, or `undefined` when there is nothing to tell. */
async function openNoticeText(
	report: SnapshotRestoreReport,
	options: {
		readonly cwd: string;
		readonly agentDir: string;
		readonly sessionManager: SessionManager;
		readonly snapshots: SnapshotSdkOptions | undefined;
	},
): Promise<string | undefined> {
	if (report.status === "none") return (await isSnapshotWorktree(options)) ? undefined : NOT_A_WORKTREE_NOTICE;
	if (report.status !== "conversation-only") return undefined;
	switch (report.why) {
		case "snapshots-off": {
			const legacy = await legacyEnabledNotice(options);
			if (legacy !== undefined) return legacy;
			// Off is the default: say so only when this session saved worktree snapshots before.
			return options.sessionManager
				.getEntries()
				.some((entry) => entry.type === "custom" && entry.customType === SNAPSHOT_POINTER_CUSTOM_TYPE)
				? report.message
				: undefined;
		}
		case "no-storage":
			return report.error?.message ?? report.message;
		case "error":
			return `The worktree snapshot was not restored: ${report.message} The conversation continues with the files as they are.`;
		default:
			return report.message;
	}
}

const NOT_A_WORKTREE_NOTICE =
	"Snapshots are on, but this folder is not a snapshot worktree, so nothing here is saved. To make one, prepare a base with `atomic snapshots base create --repo <url>`, then run `atomic snapshots init --base <baseId> --worktree <empty-folder>` and open Atomic in that folder.";

/** The notice for a 0.10 `snapshots.enabled` still in a settings file, which no longer turns snapshots on. */
async function legacyEnabledNotice(options: {
	readonly cwd: string;
	readonly agentDir: string;
	readonly snapshots: SnapshotSdkOptions | undefined;
}): Promise<string | undefined> {
	try {
		const config = await resolveEffectiveSnapshotConfig({
			cwd: options.cwd,
			agentDir: options.agentDir,
			sdk: options.snapshots,
			requireStorageWhenEnabled: false,
		});
		return config.removedSettings.find((removed) => removed.key === "snapshots.enabled")?.message;
	} catch {
		return undefined;
	}
}

/** Whether `cwd` holds a worktree image that `atomic snapshots init` (or a restore) set up. */
async function isSnapshotWorktree(options: {
	readonly cwd: string;
	readonly agentDir: string;
	readonly snapshots: SnapshotSdkOptions | undefined;
}): Promise<boolean> {
	try {
		const config = await resolveEffectiveSnapshotConfig({
			cwd: options.cwd,
			agentDir: options.agentDir,
			sdk: options.snapshots,
			requireStorageWhenEnabled: false,
		});
		const { stateDir } = await resolveWorktreeStateDir(config.imageDir, options.cwd);
		return (await readChainMarker(stateDir)) !== undefined;
	} catch {
		return true;
	}
}

/**
 * Announces the outcome of the session's automatic restore once, as a `snapshot_restored` event, to the listeners a
 * mode has just subscribed. Later calls do nothing.
 */
export function announceSessionSnapshots(
	session: AgentSession,
	options: {
		/** Announce only an opening that carries a line to show (the interactive screen shows nothing else). */
		readonly onlyWithNotice?: boolean;
	} = {},
): void {
	const internal = session as unknown as AgentSessionInternalSurface;
	const notices: SessionSnapshotNotices | undefined = internal._snapshotNotices;
	// Sessions that did not open through createAgentSession (stand-ins for a remote engine) have nothing to announce.
	if (notices === undefined || notices.openAnnounced || notices.open === undefined) return;
	if (options.onlyWithNotice && notices.open.notice === undefined) return;
	notices.openAnnounced = true;
	internal._emit({
		type: "snapshot_restored",
		report: notices.open.report,
		...(notices.open.notice !== undefined ? { notice: notices.open.notice } : {}),
	});
}

function saveFailedNotice(error: SnapshotError): string {
	return `The worktree snapshot was not saved: ${error.message} Atomic tries again after the next turn that changes files.`;
}

async function recordSessionSnapshotPointer(
	session: AgentSessionInternalSurface,
	report: Extract<SnapshotSaveReport, { saved: true }>,
): Promise<void> {
	if (report.unchanged || !session.sessionManager.isPersisted()) return;
	const config = await resolveEffectiveSnapshotConfig({
		cwd: session._cwd,
		agentDir: session._storageAgentDir,
		sdk: session._snapshotsOptions,
		rpc: session._rpcSnapshotsOverride,
		requireStorageWhenEnabled: false,
	});
	const { stateDir } = await resolveWorktreeStateDir(config.imageDir, session._cwd);
	const marker = await readChainMarker(stateDir);
	if (!config.storage || !marker || marker.snapshotId !== report.snapshotId) return;
	const pointer: SessionSnapshotPointer = {
		version: 3,
		snapshotId: report.snapshotId,
		chain: report.chain,
		generation: report.generation,
		storageUrl: config.storage,
		manifestKey: manifestObjectKey(report.snapshotId),
		manifestSha256: marker.manifestSha256,
		baseId: marker.baseId,
		baseRawSha256: marker.baseRawSha256,
		savedAt: marker.updatedAt,
	};
	await session.sessionManager.appendCustomEntry(SNAPSHOT_POINTER_CUSTOM_TYPE, pointer);
}

/** Saves a blockdiff snapshot for `session`, enforcing quiescent capture and recording only a small pointer. */
export async function runSessionSnapshotSave(
	session: AgentSessionInternalSurface,
	options: {
		readonly reason?: SnapshotSaveReason;
		readonly stopBackgroundWork?: boolean;
		readonly newChain?: boolean;
		readonly signal?: AbortSignal;
		readonly allowWhileTurnFinishing?: boolean;
	} = {},
): Promise<SnapshotSaveReport> {
	const reason: SnapshotSaveReason = options.reason ?? "manual";
	if (!options.allowWhileTurnFinishing && session.isStreaming) {
		const error = new SnapshotError({
			code: "busy",
			message: "Cannot save a snapshot while a turn is running; wait for the turn to end.",
			retryable: true,
		});
		const report: Extract<SnapshotSaveReport, { saved: false }> = {
			saved: false,
			omitted: [],
			error,
			ms: 0,
		};
		session._emit({ type: "snapshot_save_failed", reason, report });
		return report;
	}

	if (options.stopBackgroundWork === true) {
		await stopAllBackgroundWork(session).catch(() => {});
	}

	let report: SnapshotSaveReport;
	try {
		report = await saveSnapshotInternal({
			cwd: session._cwd,
			defaultChain: sessionDefaultChain(session),
			newChain: options.newChain,
			reason,
			snapshots: session._snapshotsOptions,
			rpc: session._rpcSnapshotsOverride,
			agentDir: session._storageAgentDir,
			signal: options.signal,
		});
	} catch (error) {
		report = { saved: false, omitted: [], error: toSnapshotError(error), ms: 0 };
	}

	const notices = session._snapshotNotices;
	if (report.saved) {
		notices.reportedCodes.clear();
		// The chain head in snapshot storage is the authority; the session pointer is a convenience for history.
		await recordSessionSnapshotPointer(session, report).catch(() => {});
		const warnLowDiskSpace = report.lowDiskSpace !== undefined && notices.lowDiskSpaceAnnounced !== true;
		if (warnLowDiskSpace) notices.lowDiskSpaceAnnounced = true;
		session._emit({
			type: "snapshot_saved",
			reason,
			report,
			...(warnLowDiskSpace && report.lowDiskSpace ? { notice: lowDiskSpaceNotice(report.lowDiskSpace) } : {}),
		});
		return report;
	}
	if (reason !== "turn-end") {
		session._emit({ type: "snapshot_save_failed", reason, report });
		return report;
	}
	const code = report.error.code;
	if (!notices.reportedCodes.has(code)) {
		notices.reportedCodes.add(code);
		session._emit({ type: "snapshot_save_failed", reason, report, notice: saveFailedNotice(report.error) });
	}
	return report;
}

export function createSessionSnapshotsHandle(session: AgentSessionInternalSurface): AgentSessionSnapshotsHandle {
	return {
		save: (options) => runSessionSnapshotSave(session, options),
		status: () =>
			snapshotStatusInternal({
				cwd: session._cwd,
				agentDir: session._storageAgentDir,
				snapshots: session._snapshotsOptions,
				rpc: session._rpcSnapshotsOverride,
				defaultChain: sessionDefaultChain(session),
			}),
		head: (options) =>
			snapshotHeadInternal({
				cwd: session._cwd,
				defaultChain: sessionDefaultChain(session),
				snapshots: session._snapshotsOptions,
				rpc: session._rpcSnapshotsOverride,
				agentDir: session._storageAgentDir,
				signal: options?.signal,
			}),
	};
}

export async function closeSessionWithSnapshots(
	this: AgentSession,
	options?: AgentSessionCloseOptions,
): Promise<SnapshotSaveReport | undefined> {
	const internal = this as unknown as AgentSessionInternalSurface;
	let report: SnapshotSaveReport | undefined;
	if (options?.snapshots === "save") {
		report = await runSessionSnapshotSave(internal, {
			reason: "release",
			stopBackgroundWork: true,
			signal: options.signal,
		});
	}
	await this.dispose();
	return report;
}

export async function saveTurnEndSnapshotIfEnabled(this: AgentSession, _message: AssistantMessage): Promise<void> {
	const internal = this as unknown as AgentSessionInternalSurface;
	let active = false;
	try {
		const config = await resolveEffectiveSnapshotConfig({
			cwd: internal._cwd,
			agentDir: internal._storageAgentDir,
			sdk: internal._snapshotsOptions,
			rpc: internal._rpcSnapshotsOverride,
			requireStorageWhenEnabled: false,
		});
		active = config.active;
	} catch {
		// Settings that do not resolve were reported when the session opened; nothing is saved.
	}
	// Off, or on without valid storage: nothing is written and nothing is repeated; the open notice said why.
	if (!active) return;
	// Where a save would detach the worktree, or its image folder can't make a quick copy, the session saves when it
	// sleeps or closes instead; status says so.
	const turnEnd = await turnEndSnapshotSupport({
		cwd: internal._cwd,
		agentDir: internal._storageAgentDir,
		snapshots: internal._snapshotsOptions,
		rpc: internal._rpcSnapshotsOverride,
	});
	if (!turnEnd.supported) return;
	await runSessionSnapshotSave(internal, {
		reason: "turn-end",
		allowWhileTurnFinishing: true,
	});
}

export function setRuntimeSnapshotsOverride(this: AgentSession, override: SnapshotSdkOptions | undefined): void {
	const internal = this as unknown as AgentSessionInternalSurface;
	internal._rpcSnapshotsOverride = override;
	// New settings from the host get a fresh start: a failure reported before may no longer apply.
	internal._snapshotNotices.reportedCodes.clear();
}
