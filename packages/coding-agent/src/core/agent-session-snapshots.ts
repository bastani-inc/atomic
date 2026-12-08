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

import { dirname, resolve } from "node:path";
import type { AssistantMessage } from "@bastani/atomic-ai/compat";
import { getAgentDir } from "../config.js";
import type { AgentSession } from "./agent-session.js";
import type { AgentSessionInternalSurface } from "./agent-session-methods.ts";
import type { AgentSessionEvent } from "./agent-session-types.js";
import { trackChatRecordSave } from "./chat-record-saves.ts";
import { releaseQuitShutdownHooks, withholdQuitShutdownHooks } from "./extensions/runner.ts";
import { hostNoticeForEvent, showNoticeWithoutStoring } from "./host-notices.js";
import type { SessionEntry, SessionManager } from "./session-manager.ts";
import type { SnapshotCallerSurface } from "./snapshot-storage/errors.js";
import { manifestObjectKey } from "./snapshot-storage/index.js";
import { trustSnapshotWorktreeForGit } from "./snapshots/git-trust.js";
import { isUnidentifiableLinuxMountSentinel } from "./snapshots/image-platform.js";
import {
	type AgentSessionCloseOptions,
	type AgentSessionSnapshotsHandle,
	beginRestoreFiles,
	changeFolderCommand,
	commandInFolder,
	detachLeftoverRestoreCopies,
	forgetInterruptedRestoreFiles,
	interruptedRestoreFiles,
	isLegacySnapshotEntry,
	isUnnamedHolderRefusal,
	LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
	lowDiskSpaceNotice,
	mountedAgainText,
	type PendingRestoreFiles,
	quoteShellWord,
	type RestoreFilesProgress,
	type RestoreFilesReport,
	readChainMarker,
	readRestoreFilesMarker,
	resolveEffectiveSnapshotConfig,
	resolveMountController,
	resolveWorktreeStateDir,
	restoreSnapshotInternal,
	type SavedFilesAtEntry,
	type SessionSnapshotPointer,
	SNAPSHOT_POINTER_CUSTOM_TYPE,
	SnapshotError,
	type SnapshotErrorCode,
	type SnapshotMountController,
	type SnapshotRestoreReport,
	type SnapshotSaveReason,
	type SnapshotSaveReport,
	type SnapshotSdkOptions,
	saveSnapshotInternal,
	saveSnapshotOrDetachToSave,
	sessionProcessIds,
	snapshotHeadInternal,
	snapshotStatusInternal,
	toSnapshotError,
	turnEndSnapshotSupport,
	unprotectedFolderNotice,
	type WorktreeIdentitySettings,
	worktreeIdForMountPoint,
	worktreeImageInOtherFolder,
	worktreeInOtherImageFolderMessage,
	writtenWhileDetachedNotice,
} from "./snapshots/index.js";
import { assertConfinedImagePath, canonicalWorktreePath } from "./snapshots/markers.js";
import { boundedChatRecord, saveChatRecord } from "./storage/session/chat-records.js";
import { stopAllBackgroundWork } from "./tasks/stop-all.ts";

/** The outcome of the automatic restore that ran while a session opened, and the line to show about it. */
export interface SessionSnapshotsOpening {
	readonly report: SnapshotRestoreReport;
	readonly notice?: string;
	/**
	 * True when the transcript's last line where the conversation is already holds this notice (the session was
	 * opened before, with the same outcome, and nothing happened since): it's shown again but not stored again.
	 */
	readonly noticeStored?: boolean;
}

/**
 * The last thing a session learned about whether it can save: a storage check (`set_snapshots`) or a save. It never
 * changes whether snapshots are active.
 */
export interface SessionSnapshotLastCheck {
	readonly ok: boolean;
	/** Why it failed, such as `access-denied`, `credentials-missing` or `unreachable`. */
	readonly code?: string;
	readonly message: string;
	/** When it happened, as an ISO 8601 time. */
	readonly at: string;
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
	/** The outcome of the session's last storage check or save. */
	lastCheck?: SessionSnapshotLastCheck;
}

/** Records the outcome of a storage check or a save as the session's last check. */
export function recordSessionSnapshotCheck(
	session: Pick<AgentSessionInternalSurface, "_snapshotNotices">,
	check: Omit<SessionSnapshotLastCheck, "at">,
): void {
	if (session._snapshotNotices === undefined) return;
	session._snapshotNotices.lastCheck = { ...check, at: new Date().toISOString() };
}

/**
 * Whether snapshots may be on in a session that opened with `open`. The open resolved the snapshot settings once: they
 * were off, or on without storage, only when it came back conversation-only for that reason. A session that opened no
 * snapshots (a host whose engine child opens them) saves none either.
 */
export function snapshotsMayBeOnAfterOpen(open: SessionSnapshotsOpening | undefined): boolean {
	const report = open?.report;
	if (report === undefined) return false;
	return !(report.status === "conversation-only" && (report.why === "snapshots-off" || report.why === "no-storage"));
}

/**
 * Whether opening this session brought back files it saved earlier: its worktree was restored from a snapshot, or
 * was already holding them. Running programs never survive that, so `session_start` reports it as a resume.
 */
export function reopenedFromSnapshot(
	open: SessionSnapshotsOpening | undefined,
	sessionManager: Pick<SessionManager, "getEntries">,
): boolean {
	const status = open?.report.status;
	return (
		(status === "restored" || status === "current") &&
		sessionManager
			.getEntries()
			.some(
				(entry) =>
					entry.type === "message" ||
					(entry.type === "custom" && entry.customType === SNAPSHOT_POINTER_CUSTOM_TYPE),
			)
	);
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
	const interrupted = await interruptedRestoreNotice(report, options);
	const leftovers =
		report.status === "restored" || report.status === "current" ? await leftoverCopiesNotice(options) : undefined;
	const olderFormat =
		(hasUnsweptLegacySnapshots || hasRemovedLegacyTombstones) &&
		!(report.status === "conversation-only" && report.why === "older-format")
			? OLDER_FORMAT_NOTICE
			: undefined;
	const notice = [opened, interrupted, leftovers, olderFormat].filter((line) => line !== undefined).join(" ");
	if (notice === "") return { report };
	return (await openNoticeStored(options.sessionManager, report, notice))
		? { report, notice, noticeStored: true }
		: { report, notice };
}

/**
 * Whether the last line the transcript stores where the conversation is now is the line `notice` makes: then an open
 * with the same outcome shows it without storing a copy. A turn since moves where the conversation is, and a
 * different notice is a different line, so either is stored. `false` when the transcript can't be read.
 */
async function openNoticeStored(
	sessionManager: SessionManager,
	report: SnapshotRestoreReport,
	notice: string,
): Promise<boolean> {
	const line = hostNoticeForEvent({ type: "snapshot_restored", report, notice }, undefined);
	const scope = sessionManager.chatRecordScope();
	if (line === undefined || scope === undefined) return false;
	const anchor = sessionManager.getLeafId() ?? "";
	try {
		const records = await scope.store.read(scope.owner, [anchor]);
		const last = records.filter((stored) => stored.anchor === anchor && stored.record.kind === "line").at(-1)?.record;
		const expected = boundedChatRecord({ kind: "line", ...line });
		return (
			last?.kind === "line" &&
			expected.kind === "line" &&
			last.level === expected.level &&
			last.text === expected.text
		);
	} catch {
		return false;
	}
}

/**
 * What brought the files back: a move to another point (`move`), a fork (`fork`), or restoring at the point the
 * conversation is at (`here`, with the worktree's folder).
 */
export type RestoreFilesAfter = "move" | "fork" | { readonly here: string };

/**
 * How a person goes back to the files a restore replaced. After a `/fork`, those files were saved in the session it
 * forked from, so the way back starts there. After a restore at the point the conversation is at, no other point holds
 * them, so the way back is a rollback from outside the worktree.
 */
export function restoreFilesUndoText(previousGeneration: number, after: RestoreFilesAfter = "move"): string {
	if (after === "fork") {
		return `Your files from before are saved as version ${previousGeneration} in the session you forked from; to go back to them, switch to it with /resume, open /tree, select where you were, and choose Restore files.`;
	}
	if (after === "move") {
		return `Your files from before are saved as version ${previousGeneration}; to go back to them, open /tree, select where you were, and choose Restore files.`;
	}
	const rollback = commandInFolder(
		dirname(after.here),
		`atomic snapshots rollback --generation ${previousGeneration} --worktree ${quoteShellWord(after.here)}`,
	);
	return `Your files from before are saved as version ${previousGeneration}; to go back to them, quit Atomic, then run \`${rollback}\`.`;
}

/** The paths a restore left different from the restored version, for a notice. */
function differencesText(differences: readonly string[]): string {
	const shown = differences.slice(0, 5).map((path) => `\`${path}\``);
	const more = differences.length > shown.length ? `, and ${differences.length - shown.length} more` : "";
	return `${shown.join(", ")}${more}`;
}

/** The line a session shows after restoring an earlier version's files. */
export function restoreFilesResultText(report: RestoreFilesReport, after: RestoreFilesAfter = "move"): string {
	if (report.status === "already-current") {
		return `The files already match version ${report.generation}, so nothing changed.`;
	}
	const undo = restoreFilesUndoText(report.previousGeneration, after);
	if (report.status === "restored-with-differences") {
		const why = [
			...(report.differences.length > 0
				? [
						`another program changed some of them while or after they were restored: ${differencesText(report.differences)}`,
					]
				: []),
			...(report.programs.length > 0
				? [
						`these programs started using the worktree meanwhile, so what they write may not match it: ${report.programs.join(", ")}`,
					]
				: []),
		].join("; and ");
		const keptIn =
			report.keptIn === undefined
				? ""
				: ` Atomic kept files it replaced in \`${report.keptIn}\` at the top of the worktree instead of deleting them; delete that folder once nothing needs them.`;
		return `Restored the files saved as version ${report.generation}, but ${why || "a program may have written files while they were restored"}. Stop those programs, then restore again.${keptIn} ${undo}`;
	}
	return `Restored the files saved as version ${report.generation}. ${undo}`;
}

/**
 * The line to show when a restore of files stopped part way (a crash, a killed process) in the worktree a session opens
 * in; `undefined` when there was none. The files stay as they are: another program may have written them since, so
 * only the person decides to finish the restore or go back. A worktree that came back from a saved version holds that
 * version's files whole, so the stopped restore is forgotten.
 */
async function interruptedRestoreNotice(
	report: SnapshotRestoreReport,
	options: { readonly cwd: string; readonly agentDir: string; readonly snapshots: SnapshotSdkOptions | undefined },
): Promise<string | undefined> {
	if (report.status === "restored") {
		await forgetInterruptedRestoreFiles(options).catch(() => {});
		return undefined;
	}
	if (report.status !== "current") return undefined;
	const marker = await interruptedRestoreFiles(options).catch(() => undefined);
	if (marker === undefined) return undefined;
	return `Restoring this worktree's files to version ${marker.targetGeneration} stopped part way, so some files are from it and some from before; Atomic left them as they are. ${interruptedRestoreChoicesText(marker.previousGeneration)}`;
}

/**
 * Detaches the read-only copies of saved versions that restores of files left attached when their process ended, and
 * returns the line to show about it; `undefined` when there were none.
 */
async function leftoverCopiesNotice(options: {
	readonly cwd: string;
	readonly agentDir: string;
	readonly snapshots: SnapshotSdkOptions | undefined;
}): Promise<string | undefined> {
	const copies = await detachLeftoverRestoreCopies(options).catch(() => []);
	const detached = copies.filter((copy) => copy.detached).length;
	const lines = [
		...(detached > 0
			? [
					`A restore of files that stopped part way had left ${detached === 1 ? "a read-only copy of a saved version" : `${detached} read-only copies of saved versions`} attached; Atomic detached ${detached === 1 ? "it" : "them"}.`,
				]
			: []),
		...copies
			.filter((copy) => !copy.detached)
			.map(
				(copy) =>
					`A restore of files that stopped part way left a read-only copy attached at "${copy.folder}" that Atomic couldn't detach: ${copy.problem}`,
			),
	];
	return lines.length === 0 ? undefined : lines.join(" ");
}

/** How a person finishes a restore of files that stopped part way, or goes back to the files from before it. */
export function interruptedRestoreChoicesText(previousGeneration: number, after: RestoreFilesAfter = "move"): string {
	return `To finish it, open /tree, select the point you went to, and choose Restore files. ${restoreFilesUndoText(previousGeneration, after)}`;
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
	if (report.status === "none") {
		if (await isSnapshotWorktree(options)) return undefined;
		return (await otherImageFolderNotice(options)) ?? NOT_A_WORKTREE_NOTICE;
	}
	// A session reopened after its worktree's image was left detached (a save stopped while it had it detached): the
	// open mounted the worktree again, and says so as the restore does.
	if (report.status === "current" && report.mountedAgain !== undefined) {
		return mountedAgainText(resolve(options.cwd), { ...report, mountedAgain: report.mountedAgain });
	}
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
			// A folder that was never a snapshot worktree had nothing to restore: say what the problem stops instead.
			return (await isSnapshotWorktree(options))
				? `The worktree snapshot was not restored, and the conversation continues with the files as they are: ${report.message}`
				: `Atomic couldn't open this session's snapshots, and this folder isn't a snapshot worktree, so there was nothing to restore and nothing here is saved; the conversation continues with the files as they are. ${report.message}`;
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
		return await hasWorktreeMarker(config.imageDir, options.cwd, config);
	} catch {
		return true;
	}
}

/** For a folder holding a worktree image from another image folder than `snapshots.imageDir`: what to do. */
async function otherImageFolderNotice(options: {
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
		const elsewhere = await worktreeImageInOtherFolder(
			options.cwd,
			config.imageDir,
			resolveMountController({
				...(options.snapshots?.mountController ? { mountController: options.snapshots.mountController } : {}),
				...(config.mountHelper ? { mountHelper: config.mountHelper } : {}),
			}),
		);
		return elsewhere === undefined
			? undefined
			: `Snapshots are on, but nothing here is saved: ${worktreeInOtherImageFolderMessage(options.cwd, config.imageDir, elsewhere)}`;
	} catch {
		return undefined;
	}
}

/** Whether the session's folder holds a worktree image set up by `init` or a restore, by the session's own settings. */
async function sessionCwdIsSnapshotWorktree(session: AgentSessionInternalSurface): Promise<boolean> {
	try {
		const config = await resolveEffectiveSnapshotConfig({
			cwd: session._cwd,
			agentDir: session._storageAgentDir,
			sdk: session._snapshotsOptions,
			rpc: session._rpcSnapshotsOverride,
			requireStorageWhenEnabled: false,
		});
		return await hasWorktreeMarker(config.imageDir, session._cwd, config);
	} catch {
		return true;
	}
}

/** Whether `imageDir` holds the marker of a worktree mounted at `cwd`; `true` when that can't be read, so a save reports why. */
async function hasWorktreeMarker(
	imageDir: string,
	cwd: string,
	settings: WorktreeIdentitySettings | undefined,
): Promise<boolean> {
	try {
		const { stateDir } = await resolveWorktreeStateDir(imageDir, cwd, settings);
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
	const event: AgentSessionEvent = {
		type: "snapshot_restored",
		report: notices.open.report,
		...(notices.open.notice !== undefined ? { notice: notices.open.notice } : {}),
	};
	if (notices.open.noticeStored === true) showNoticeWithoutStoring(event);
	internal._emit(event);
}

function saveFailedNotice(error: SnapshotError): string {
	return `The worktree snapshot was not saved; Atomic tries again after the next turn that changes files: ${error.message}`;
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
	const { stateDir } = await resolveWorktreeStateDir(config.imageDir, session._cwd, config);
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
		readonly full?: boolean;
		readonly signal?: AbortSignal;
		readonly allowWhileTurnFinishing?: boolean;
		readonly keepMounted?: boolean;
		/** Processes that may keep the worktree busy without stopping its detach (see `SnapshotMountContext`). */
		readonly forceWhenOnlyHeldBy?: readonly number[];
		/** Called as soon as the save has detached the worktree (before it mounts it again, or fails to). */
		readonly onDetached?: () => void;
		/**
		 * The notice a failure of this save carries, for a save the person did not ask for by name; `undefined` for a
		 * failure the session already reported.
		 */
		readonly failureNotice?: (error: SnapshotError) => string | undefined;
		/** The surface that asked, when it isn't the SDK: the RPC host's save_snapshot passes "rpc". */
		readonly surface?: SnapshotCallerSurface;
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
		// A manual save where the worktree can't make a quick copy detaches it to save, as Atomic's CLI does.
		const attempt = await saveSnapshotOrDetachToSave(saveSnapshotInternal, {
			cwd: session._cwd,
			defaultChain: sessionDefaultChain(session),
			newChain: options.newChain,
			...(options.full === true ? { full: true } : {}),
			reason,
			...(options.surface !== undefined ? { surface: options.surface } : {}),
			...(options.keepMounted !== undefined ? { keepMounted: options.keepMounted } : {}),
			...(options.forceWhenOnlyHeldBy ? { forceWhenOnlyHeldBy: options.forceWhenOnlyHeldBy } : {}),
			...(options.onDetached ? { onDetached: options.onDetached } : {}),
			snapshots: session._snapshotsOptions,
			rpc: session._rpcSnapshotsOverride,
			agentDir: session._storageAgentDir,
			signal: options.signal,
		});
		report = attempt.report;
	} catch (error) {
		report = { saved: false, omitted: [], error: toSnapshotError(error), ms: 0 };
	}

	const notices = session._snapshotNotices;
	recordSessionSnapshotCheck(
		session,
		report.saved
			? {
					ok: true,
					message: report.unchanged
						? `Nothing changed since generation ${report.generation} on chain ${report.chain}.`
						: `Saved generation ${report.generation} on chain ${report.chain}.`,
				}
			: { ok: false, code: report.error.code, message: report.error.message },
	);
	if (report.saved) {
		notices.reportedCodes.clear();
		// The chain head in snapshot storage is the authority; the session pointer is a convenience for history.
		await recordSessionSnapshotPointer(session, report).catch(() => {});
		const warnLowDiskSpace = report.lowDiskSpace !== undefined && notices.lowDiskSpaceAnnounced !== true;
		if (warnLowDiskSpace) notices.lowDiskSpaceAnnounced = true;
		const notice = [
			...(warnLowDiskSpace && report.lowDiskSpace ? [lowDiskSpaceNotice(report.lowDiskSpace)] : []),
			// The save that ends a session says this itself, once the screen has stopped.
			...(reason !== "release" && report.forcedWhileInUse?.length
				? [shellLeftBehindNotice(session._cwd, "after quitting")]
				: []),
		].join(" ");
		session._emit({ type: "snapshot_saved", reason, report, ...(notice ? { notice } : {}) });
		return report;
	}
	if (reason !== "turn-end") {
		const failureNotice = options.failureNotice?.(report.error);
		if (failureNotice !== undefined) notices.reportedCodes.add(report.error.code);
		session._emit({
			type: "snapshot_save_failed",
			reason,
			report,
			...(failureNotice !== undefined ? { notice: failureNotice } : {}),
		});
		return report;
	}
	const code = report.error.code;
	// A folder that isn't a snapshot worktree has nothing to save, and the open notice already said how to make one.
	if (code === "not-mounted" && !(await sessionCwdIsSnapshotWorktree(session))) return report;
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
		restoreFiles: async (options) => await (await beginSessionRestoreFiles(session, options)).finish(),
		savedFilesAt: (entryId) => savedFilesAtEntry(session, entryId),
	};
}

/**
 * Starts restoring `generation`'s files into the session's worktree: saves the current files first (refusing with
 * that save's error when it fails) and records them where the conversation is now. `finish` changes the files.
 */
export async function beginSessionRestoreFiles(
	session: AgentSessionInternalSurface,
	options: {
		readonly generation: number;
		readonly signal?: AbortSignal;
		readonly onProgress?: (progress: RestoreFilesProgress) => void;
		/** The surface that asked, when it isn't the SDK: the RPC host passes "rpc", so a refused save names its options. */
		readonly surface?: SnapshotCallerSurface;
	},
): Promise<PendingRestoreFiles> {
	if (session.isStreaming) {
		throw new SnapshotError({
			code: "busy",
			message: "Wait for the current turn to finish before restoring files.",
			retryable: true,
		});
	}
	return await beginRestoreFiles({
		cwd: session._cwd,
		generation: options.generation,
		snapshots: session._snapshotsOptions,
		rpc: session._rpcSnapshotsOverride,
		agentDir: session._storageAgentDir,
		signal: options.signal,
		onProgress: options.onProgress,
		saveCurrent: async () => {
			const forceWhenOnlyHeldBy = await sessionHoldersWhereSavesDetach();
			const saved = await runSessionSnapshotSave(session, {
				reason: "manual",
				stopBackgroundWork: true,
				keepMounted: true,
				...(forceWhenOnlyHeldBy ? { forceWhenOnlyHeldBy } : {}),
				signal: options.signal,
				...(options.surface !== undefined ? { surface: options.surface } : {}),
			});
			if (!saved.saved) throw saved.error;
			return saved.generation;
		},
		saveResult: () => saveRestoredFiles(session, options.signal),
	});
}

/** Saves the files a restore just put in the session's worktree, returning their version, or `undefined` if it couldn't. */
export async function saveRestoredFiles(
	session: AgentSessionInternalSurface,
	signal?: AbortSignal,
): Promise<number | undefined> {
	const forceWhenOnlyHeldBy = await sessionHoldersWhereSavesDetach();
	const saved = await runSessionSnapshotSave(session, {
		reason: "manual",
		keepMounted: true,
		...(forceWhenOnlyHeldBy ? { forceWhenOnlyHeldBy } : {}),
		signal,
	});
	return saved.saved ? saved.generation : undefined;
}

/**
 * On macOS and Windows a save detaches the worktree, and the processes that run the session may sit in it holding only
 * their current folder: this process and the ones that started it (the terminal UI, the shell). They don't stop such a
 * save; any other program using the worktree, a command Atomic started included, does. `undefined` on Linux, where a
 * save doesn't detach the worktree.
 */
async function sessionHoldersWhereSavesDetach(): Promise<readonly number[] | undefined> {
	// Where those processes can't be listed, Windows lets only this process go: the parent ID it was given may name a
	// later process once that parent exits.
	return process.platform === "darwin" || process.platform === "win32"
		? await sessionProcessIds().catch(() =>
				process.platform === "win32" ? [process.pid] : [process.pid, process.ppid],
			)
		: undefined;
}

/** The entry a move to `entryId` lands on: the point before a message the person sent, otherwise the entry itself. */
async function landingEntryId(session: AgentSessionInternalSurface, entryId: string): Promise<string | null> {
	const entry = session.sessionManager.getEntry(entryId) ?? (await session.sessionManager.readEntry(entryId));
	if (entry === undefined) return null;
	const sentByPerson = (entry.type === "message" && entry.message.role === "user") || entry.type === "custom_message";
	return sentByPerson ? entry.parentId : entry.id;
}

function pointerIn(entry: { readonly type: string; readonly customType?: string; readonly data?: unknown }) {
	if (entry.type !== "custom" || entry.customType !== SNAPSHOT_POINTER_CUSTOM_TYPE) return undefined;
	const pointer = entry.data as Partial<SessionSnapshotPointer> | undefined;
	return pointer?.version === 3 &&
		typeof pointer.chain === "string" &&
		Number.isSafeInteger(pointer.generation) &&
		typeof pointer.snapshotId === "string"
		? (pointer as SessionSnapshotPointer)
		: undefined;
}

/** Entries that move the conversation on, rather than recording something at the point it is at. */
const CONVERSATION_ENTRY_TYPES: ReadonlySet<string> = new Set([
	"message",
	"custom_message",
	"branch_summary",
	"compaction",
	"context_compaction",
	"context_edit",
]);

/**
 * The last version of `chain` saved while the conversation was at `entryId`: the saves recorded after it before the
 * conversation went on (a save records its pointer below the point the conversation is at, possibly after other
 * records such as a session summary), else the last one recorded above it.
 */
async function filesPointerAt(
	session: AgentSessionInternalSurface,
	entryId: string | null,
	chain: string,
): Promise<SessionSnapshotPointer | undefined> {
	if (entryId === null) return undefined;
	let latest: SessionSnapshotPointer | undefined;
	const below = [entryId];
	while (below.length > 0) {
		for (const child of session.sessionManager.getChildren(below.pop()!)) {
			// The point lasts until the conversation goes on; saves, summaries and other records stay at it.
			if (CONVERSATION_ENTRY_TYPES.has(child.type)) continue;
			const pointer = pointerIn(child);
			if (pointer?.chain === chain && (latest === undefined || pointer.generation > latest.generation)) {
				latest = pointer;
			}
			below.push(child.id);
		}
	}
	if (latest !== undefined) return latest;
	for (let id: string | null = entryId; id !== null; ) {
		const entry: SessionEntry | undefined =
			session.sessionManager.getEntry(id) ?? (await session.sessionManager.readEntry(id));
		if (entry === undefined) return undefined;
		const pointer = pointerIn(entry);
		if (pointer?.chain === chain) return pointer;
		id = entry.parentId;
	}
	return undefined;
}

async function savedFilesAtEntry(
	session: AgentSessionInternalSurface,
	entryId: string,
): Promise<SavedFilesAtEntry | undefined> {
	const entry = session.sessionManager.getEntry(entryId) ?? (await session.sessionManager.readEntry(entryId));
	if (entry === undefined) throw new Error(`This session has no entry "${entryId}".`);
	const config = await resolveEffectiveSnapshotConfig({
		cwd: session._cwd,
		agentDir: session._storageAgentDir,
		sdk: session._snapshotsOptions,
		rpc: session._rpcSnapshotsOverride,
		requireStorageWhenEnabled: false,
	});
	if (!config.active) return undefined;
	const { stateDir } = await resolveWorktreeStateDir(config.imageDir, session._cwd, config);
	const [marker, stopped] = await Promise.all([readChainMarker(stateDir), readRestoreFilesMarker(stateDir)]);
	if (marker === undefined) return undefined;
	const pointer = await filesPointerAt(session, await landingEntryId(session, entryId), marker.chain);
	if (pointer === undefined) return undefined;
	return {
		generation: pointer.generation,
		snapshotId: pointer.snapshotId,
		savedAt: pointer.savedAt,
		// The worktree's files were last saved as this version. After a restore stopped part way, no saved version is
		// known to hold them.
		isCurrent: stopped?.chain !== marker.chain && marker.generation === pointer.generation,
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

/**
 * What a person reads after a save detached the worktree while the shell that started Atomic had its current folder in
 * it (macOS and Windows): the shell stays in the folder underneath until it changes into the worktree again, which it
 * can do once Atomic has quit (`after quitting`) or right away, Atomic having ended (`now`).
 */
function shellLeftBehindNotice(cwd: string, when: "now" | "after quitting"): string {
	return `Your shell is still in the folder the worktree was detached from to save it; ${when === "now" ? "" : "after you quit Atomic, "}run \`${changeFolderCommand(cwd)}\` to see the worktree again.`;
}

/** The notice for a save at the end of a session that did not happen, with how to save by hand when the worktree was busy. */
function sessionEndSaveFailedNotice(cwd: string, error: SnapshotError, extensionsPid: number): string {
	const notice = `The worktree snapshot was not saved when the session ended: ${error.message}`;
	if (error.code !== "busy") return notice;
	const saveFromOutside = commandInFolder(dirname(cwd), `atomic snapshots save --worktree ${quoteShellWord(cwd)}`);
	// Windows names no program that only has a folder in the worktree open; Atomic runs extensions that might.
	if (isUnnamedHolderRefusal(error)) {
		return `${notice} No program is named as using the folder. If no shell or editor has it open, an extension running in Atomic (pid ${extensionsPid}) may be watching a folder in it: stop that extension, or quit Atomic and run \`${saveFromOutside}\`.`;
	}
	return `${notice} To save it, leave the worktree in your shell, then run \`${saveFromOutside}\`.`;
}

/**
 * What the person sees when the worktree isn't mounted after the save at the end of the session: that the shutdown
 * hooks of the extensions they added were skipped, and the command that mounts the worktree again.
 */
function hooksSkippedNotice(folder: string, chain: string | undefined): string {
	const mountAgain =
		chain === undefined
			? ""
			: ` To mount the worktree again, run \`${commandInFolder(dirname(folder), `atomic snapshots restore --chain ${quoteShellWord(chain)} --into ${quoteShellWord(folder)}`)}\`.`;
	return `Atomic can't confirm that the worktree at "${folder}" is mounted after the save, so it skipped the shutdown hooks of extensions you added. Files those hooks write would land in the folder under the worktree, or next to it.${mountAgain}`;
}

/**
 * Holds back the quit shutdown hooks of the extensions the person added to `session` while its worktree isn't seen
 * mounted. Right before they would run, the worktree is checked again: seen mounted, they all run; otherwise they
 * don't, and one line in the session (on the screen too when one is attached) says which and why.
 */
export function withholdAddedQuitHooks(
	session: AgentSession,
	worktree: SessionWorktreeFolder,
	/** Gets this process back into the worktree it sees mounted, and says whether it is: then every hook runs. */
	backInMountedWorktree: () => Promise<boolean>,
): void {
	withholdQuitShutdownHooks(session.extensionRunner, {
		worktreeSeenMounted: backInMountedWorktree,
		reportSkipped: (extensionPaths) => reportSkippedQuitHooks(session, worktree.folder, extensionPaths),
	});
}

/**
 * Moves this process back into the folder it had before the save, a fresh one (a remount makes a new mount, and a
 * folder kept from before it is the old one), and, with `checkMount`, checks that the worktree is mounted there.
 */
async function returnIntoWorktree(
	worktree: SessionWorktreeFolder,
	folderBefore: string,
	options: { readonly checkMount: boolean },
): Promise<boolean> {
	try {
		process.chdir(folderBefore);
	} catch {
		return false;
	}
	return !options.checkMount || (await worktree.showsWorktreeImage().catch(() => false));
}

/** The line that says which extensions' shutdown hooks a quit skipped, and why: in the session, and on the screen. */
function reportSkippedQuitHooks(session: AgentSession, folder: string, extensionPaths: readonly string[]): void {
	const text = `Skipped the shutdown hooks of extensions you added (${extensionPaths.join(", ")}): Atomic can't confirm that the worktree at "${folder}" is mounted.`;
	const runner = session.extensionRunner;
	if (runner.hasUI()) {
		try {
			runner.getUIContext().notify(text, "warning");
		} catch {
			// The screen may be gone; the session keeps the line.
		}
	}
	const manager = session.sessionManager;
	const scope = manager.chatRecordScope();
	if (scope === undefined) return;
	const anchor = manager.getLeafId() ?? "";
	trackChatRecordSave(
		session,
		saveChatRecord(scope, anchor, {
			kind: "line",
			id: crypto.randomUUID(),
			level: "warning",
			text: `Warning: ${text}`,
		}),
	);
}

/**
 * The terminal UI's engine, as the save at the end of its session asks it to step out of its session's worktree and
 * back. Each says whether the engine moved.
 */
export interface SessionEngineFolder {
	/** The engine's process ID, once it runs. */
	getReadyEngineChildPid?(): number | undefined;
	leaveWorktreeFolder(): Promise<boolean>;
	/** `detached`: whether the save detached the worktree, so the engine checks it is mounted again before going back. */
	returnToWorktreeFolder(detached: boolean): Promise<boolean>;
}

/** A session's snapshot worktree: its folder, its chain, and whether that folder shows the worktree's own image. */
export interface SessionWorktreeFolder {
	readonly folder: string;
	readonly chain: string;
	/**
	 * Whether a save may detach the worktree: Atomic's own controller on macOS and Windows, or an SDK controller without
	 * a host checkpoint. On Linux the processes that run the session keep it in use, so the save copies it while paused
	 * instead; a mount helper or a host checkpoint copies it without detaching it. On macOS the save clones the image
	 * and detaches it only when that fails.
	 */
	readonly saveMayDetach: boolean;
	/**
	 * Which snapshot commands may detach the worktree. A save may with Atomic's own controller on every platform (a
	 * manual save where the image folder can't make a quick copy detaches it) and with an SDK controller without a
	 * checkpoint; a restore or rollback may with Atomic's own controller or any SDK controller. A mount helper's saves
	 * never detach the worktree, and a restore into its slot refuses before asking it for anything.
	 */
	readonly mayDetach: { readonly save: boolean; readonly restore: boolean };
	/**
	 * Whether the controller can say what is mounted at the folder: Atomic's own can, an SDK controller can when it has
	 * `mountedImagePath` or `isMounted`, and a mount helper can't.
	 */
	readonly tellsMount: boolean;
	/**
	 * Whether the worktree's own image, the one its record names when asked, is seen mounted at its folder: `false` too
	 * when that can't be told.
	 */
	showsWorktreeImage(): Promise<boolean>;
}

/**
 * The snapshot worktree this session saves: the session's folder while snapshots are active and the folder is a snapshot
 * worktree, `undefined` otherwise. With `whenOff`, also while automatic snapshots are off, as for an explicit fork,
 * which runs with them on.
 */
export async function sessionSnapshotWorktree(
	session: AgentSession,
	options: { readonly whenOff?: boolean } = {},
): Promise<SessionWorktreeFolder | undefined> {
	const internal = session as unknown as AgentSessionInternalSurface;
	const folder = resolve(internal._cwd);
	try {
		const config = await resolveEffectiveSnapshotConfig({
			cwd: folder,
			agentDir: internal._storageAgentDir,
			sdk: internal._snapshotsOptions,
			rpc: options.whenOff ? { ...internal._rpcSnapshotsOverride, on: true } : internal._rpcSnapshotsOverride,
			requireStorageWhenEnabled: false,
		});
		if (!config.active) return undefined;
		// With a mount helper the worktree's state is kept under its slot's name, and the slot's folder is never resolved.
		const { stateDir } = await resolveWorktreeStateDir(config.imageDir, folder, config);
		const marker = await readChainMarker(stateDir);
		if (marker === undefined) return undefined;
		const sdkController = internal._snapshotsOptions?.mountController;
		const mountHelper = config.mountHelper;
		const controller = resolveMountController({ mountController: sdkController, mountHelper });
		return {
			folder,
			chain: marker.chain,
			saveMayDetach:
				sdkController !== undefined
					? typeof sdkController.checkpoint !== "function"
					: !mountHelper && (process.platform === "darwin" || process.platform === "win32"),
			mayDetach: {
				save: sdkController !== undefined ? typeof sdkController.checkpoint !== "function" : !mountHelper,
				restore: sdkController !== undefined || !mountHelper,
			},
			tellsMount:
				sdkController !== undefined
					? typeof sdkController.mountedImagePath === "function" || typeof sdkController.isMounted === "function"
					: !mountHelper,
			showsWorktreeImage: async () => {
				// The image the worktree's record names when asked: a restore into the folder from a shell may have put it on
				// another image since. An image path outside the image folder is no image of this worktree. A mount helper
				// can't say whether it is mounted; its saves never detach the worktree, so nothing asks.
				const current = await readChainMarker(stateDir);
				if (current === undefined) return false;
				const imagePath = await assertConfinedImagePath(config.imageDir, current.imagePath);
				return await isImageMountedAt(controller, folder, imagePath);
			},
		};
	} catch {
		return undefined;
	}
}

/** Whether `controller` reports `imagePath` mounted at `folder`; a controller that can't tell doesn't. */
async function isImageMountedAt(
	controller: SnapshotMountController,
	folder: string,
	imagePath: string,
): Promise<boolean> {
	if (typeof controller.mountedImagePath === "function") {
		const mounted = await controller.mountedImagePath(folder);
		if (mounted === undefined || isUnidentifiableLinuxMountSentinel(mounted)) return false;
		const [actual, expected] = await Promise.all([canonicalWorktreePath(mounted), canonicalWorktreePath(imagePath)]);
		return worktreeIdForMountPoint(actual) === worktreeIdForMountPoint(expected);
	}
	return typeof controller.isMounted === "function" ? await controller.isMounted(folder, imagePath) : false;
}

/**
 * The save a session makes when its person ends it: `/quit` in the terminal UI, or the end of `atomic -p`. It runs
 * only while snapshots are active in a snapshot worktree, and it keeps the worktree mounted: where the worktree's image
 * folder can't make a quick copy, it detaches the worktree, saves it and mounts it again, as a CLI save run from
 * outside the worktree does. A turn still running stops first, so the save never captures it halfway. The
 * outcome is emitted once, as `snapshot_saved` or as `snapshot_save_failed` with a notice, and returned with that
 * notice; a failure whose cause the session already reported (when it opened, or at a turn end) carries no notice.
 * `undefined` when there was nothing to save.
 */
export async function saveSnapshotAtSessionEnd(
	session: AgentSession,
	options: {
		readonly onSaving?: () => void;
		/**
		 * The process that runs this session for the terminal UI. Its current folder is the worktree, so it steps out of
		 * it for the save and back after, whether the save worked or not. An engine that can't step out keeps using the
		 * worktree, like any other program.
		 */
		readonly engine?: SessionEngineFolder;
	} = {},
): Promise<
	| {
			readonly report: SnapshotSaveReport;
			readonly notice?: string;
			/**
			 * The worktree isn't mounted after the save, so the session (and the engine, outside it) runs only Atomic's own
			 * extensions' shutdown hooks when it quits: the line that says so, with the command that mounts the worktree
			 * again. `notice` then is the one message for the person, with what failed.
			 */
			readonly shutdownHooksSkipped?: string;
	  }
	| undefined
> {
	const internal = session as unknown as AgentSessionInternalSurface;
	// Sessions that did not open through createAgentSession (stand-ins for a remote engine) save nothing here.
	if (internal._snapshotNotices === undefined) return undefined;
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
		// Settings that do not resolve were reported when the session opened.
	}
	if (!active) return undefined;
	const worktree = {
		cwd: internal._cwd,
		agentDir: internal._storageAgentDir ?? getAgentDir(),
		snapshots: internal._snapshotsOptions,
	};
	if (!(await isSnapshotWorktree(worktree))) return undefined;
	if (session.isStreaming) await session.abort();
	options.onSaving?.();
	// One message per cause: a failure the session already reported, when it opened or at a turn end, stays silent.
	const reported = new Set(internal._snapshotNotices.reportedCodes);
	// The process that runs the session's extensions: the terminal UI's engine, or this one.
	const extensionsPid = options.engine?.getReadyEngineChildPid?.() ?? process.pid;
	const failureNotice = (error: SnapshotError) =>
		reported.has(error.code) ? undefined : sessionEndSaveFailedNotice(internal._cwd, error, extensionsPid);
	// The shell that started Atomic is usually inside the worktree, holding only its current folder there: it doesn't
	// stop this save (see sessionHoldersWhereSavesDetach). The session's background work stops first
	// (stopBackgroundWork), and any program still using the worktree, a command Atomic started and an engine that
	// couldn't step out included, does.
	const forceWhenOnlyHeldBy = await sessionHoldersWhereSavesDetach();
	// Where the save may detach the worktree, the processes that run the session leave it for the save (the engine is
	// asked to; the controller moves this process out). From before the save starts until each of them is back in the
	// worktree it sees mounted, the shutdown hooks of extensions the person added don't run there. Where the save can't
	// detach it, nothing leaves, nothing is held back, and nothing is checked.
	const endWorktree = await sessionSnapshotWorktree(session);
	const saveMayDetach = endWorktree?.saveMayDetach === true;
	const folderBefore = process.cwd();
	if (endWorktree !== undefined && saveMayDetach) {
		withholdAddedQuitHooks(session, endWorktree, () =>
			returnIntoWorktree(endWorktree, folderBefore, { checkMount: true }),
		);
	}
	const engineLeft =
		options.engine && saveMayDetach ? await options.engine.leaveWorktreeFolder().catch(() => false) : false;
	let detached = false;
	let report: SnapshotSaveReport;
	let engineBack: boolean | undefined;
	try {
		report = await runSessionSnapshotSave(internal, {
			reason: "release",
			keepMounted: true,
			stopBackgroundWork: true,
			...(forceWhenOnlyHeldBy ? { forceWhenOnlyHeldBy } : {}),
			onDetached: () => {
				detached = true;
			},
			failureNotice,
		});
	} finally {
		// The engine moves back into the worktree; when the save detached it, only once it sees it mounted again. Until
		// then only Atomic's own extensions' shutdown hooks run in it.
		if (engineLeft) engineBack = await options.engine?.returnToWorktreeFolder(detached).catch(() => undefined);
	}
	// This process gets back into its folder (a fresh one: a remount is a new mount) and, after a save that detached the
	// worktree, checks that it is mounted again; only then do all its shutdown hooks run again. The engine says whether
	// it got back in the same way.
	const back =
		endWorktree === undefined ||
		!saveMayDetach ||
		(await returnIntoWorktree(endWorktree, folderBefore, { checkMount: detached }));
	if (back) releaseQuitShutdownHooks(session.extensionRunner);
	const notMounted = detached && (engineBack === false || !back);
	if (notMounted) {
		const skipped = hooksSkippedNotice(
			resolve(internal._cwd),
			endWorktree?.chain ?? (report.saved ? report.chain : undefined),
		);
		return {
			report,
			notice: report.saved
				? skipped
				: `The worktree snapshot was not saved when the session ended: ${report.error.message} ${skipped}`,
			shutdownHooksSkipped: skipped,
		};
	}
	if (report.saved) {
		const notices = [
			// The shell that started Atomic still has the folder underneath the worktree as its current folder.
			...(report.forcedWhileInUse?.length ? [shellLeftBehindNotice(internal._cwd, "now")] : []),
			...(report.writtenWhileDetached ? [writtenWhileDetachedNotice(report.writtenWhileDetached)] : []),
			...(report.unprotectedFolder
				? [unprotectedFolderNotice(report.unprotectedFolder.folder, report.unprotectedFolder.reason)]
				: []),
		];
		return notices.length > 0 ? { report, notice: notices.join(" ") } : { report };
	}
	const notice = failureNotice(report.error);
	return notice !== undefined ? { report, notice } : { report };
}

export async function saveTurnEndSnapshotIfEnabled(this: AgentSession, _message: AssistantMessage): Promise<void> {
	const internal = this as unknown as AgentSessionInternalSurface;
	// Snapshots were off (or on without storage) when the session opened, or when a turn end last looked: like every
	// other setting, turning them on applies after `/reload`, `set_snapshots` or in a new session. A turn end reads no
	// settings file meanwhile, so it costs nothing and the run goes on at once.
	if (!internal._snapshotsMayBeOn) return;
	// They may be on: read the settings again before saving, so snapshots turned off from another shell (`atomic
	// snapshots off`) save nothing from the next turn on.
	let active: boolean;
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
		// Settings that do not resolve were reported when the session opened; nothing is saved this time.
		return;
	}
	// Off, or on without valid storage: nothing is written and nothing is repeated; the open notice said why.
	if (!active) {
		internal._snapshotsMayBeOn = false;
		return;
	}
	// Where a save would detach the worktree, or its image folder can't make a quick copy, the session saves when it
	// sleeps or closes instead; status says so.
	const turnEnd = await turnEndSnapshotSupport({
		cwd: internal._cwd,
		agentDir: internal._storageAgentDir,
		snapshots: internal._snapshotsOptions,
		rpc: internal._rpcSnapshotsOverride,
	});
	if (!turnEnd.supported) return;
	// The save records its pointer after this turn's own entries, so it waits until they are written; a turn whose
	// entries could not be saved saves no snapshot. Only a save waits: with snapshots off, a turn ends at once.
	await internal._agentEventQueue.catch(() => {});
	if (internal._persistenceFailure !== undefined) return;
	await runSessionSnapshotSave(internal, {
		reason: "turn-end",
		allowWhileTurnFinishing: true,
	});
}

export function setRuntimeSnapshotsOverride(this: AgentSession, override: SnapshotSdkOptions | undefined): void {
	const internal = this as unknown as AgentSessionInternalSurface;
	internal._rpcSnapshotsOverride = override;
	// New settings from the host get a fresh start: a failure reported before may no longer apply, and the next turn end
	// reads the settings again.
	internal._snapshotNotices.reportedCodes.clear();
	internal._snapshotsMayBeOn = true;
}
