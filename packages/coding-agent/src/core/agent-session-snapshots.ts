/**
 * `AgentSession` blockdiff snapshot integration:
 * - `session.snapshots.save({ reason, stopBackgroundWork, signal })`
 * - `session.snapshots.status()`
 * - `session.snapshots.state({ signal })`
 * - `session.close({ snapshots: "save" | "skip", signal })`
 * - Automatic turn-end capture (never mid-turn; `busy` refusal if called while streaming).
 */

import type { AssistantMessage } from "@bastani/atomic-ai/compat";
import type { AgentSession } from "./agent-session.js";
import type { AgentSessionInternalSurface } from "./agent-session-methods.ts";
import { manifestObjectKey } from "./snapshot-storage/index.js";
import {
	type AgentSessionCloseOptions,
	type AgentSessionSnapshotsHandle,
	buildSessionSnapshotPointer,
	inspectRepository,
	readChainMarker,
	resolveEffectiveSnapshotConfig,
	SNAPSHOT_POINTER_CUSTOM_TYPE,
	SnapshotError,
	type SnapshotSaveReason,
	type SnapshotSaveReport,
	type SnapshotSdkOptions,
	saveSnapshotInternal,
	snapshotStateInternal,
	snapshotStatusInternal,
} from "./snapshots/index.js";
import { stopAllBackgroundWork } from "./tasks/stop-all.ts";

function sessionDefaultChain(session: AgentSessionInternalSurface): string | undefined {
	const id = session.sessionManager.getSessionId();
	return id || undefined;
}

/** Saves a blockdiff snapshot for `session`, enforcing quiescent capture and recording only a v2 pointer. */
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

	const report = await saveSnapshotInternal({
		cwd: session._cwd,
		defaultChain: sessionDefaultChain(session),
		newChain: options.newChain,
		reason,
		snapshots: session._snapshotsOptions,
		rpc: session._rpcSnapshotsOverride,
		agentDir: session._storageAgentDir,
		signal: options.signal,
	});

	if (report.saved) {
		// Record ONLY the tiny v2 pointer in the session database (`NoSnapshotDataInSessionDB`).
		try {
			if (session.sessionManager.isPersisted()) {
				const config = await resolveEffectiveSnapshotConfig({
					cwd: session._cwd,
					agentDir: session._storageAgentDir,
					sdk: session._snapshotsOptions,
					rpc: session._rpcSnapshotsOverride,
					requireStorageWhenEnabled: false,
				});
				const repo = await inspectRepository(session._cwd, { signal: options.signal });
				const marker = await readChainMarker(repo.gitDir);
				if (config.storage && marker) {
					const pointer = buildSessionSnapshotPointer(
						{
							version: 2,
							snapshotId: report.snapshotId,
							createdAt: marker.updatedAt,
							os: process.platform,
							head: repo.head,
							tree: repo.tree,
							branch: repo.branch,
							remotes: repo.remotes,
							baseFingerprint: repo.baseFingerprint,
							engine: report.engine,
							envHash: "",
							treeDigest: marker.treeDigest,
							files: [],
							deleted: [],
							symlinks: [],
							notPreserved: report.notPreserved,
							blobs: [],
						},
						repo.repoRoot,
						config.storage,
						manifestObjectKey(report.snapshotId),
						marker.manifestSha256,
					);
					await session.sessionManager.appendCustomEntry(SNAPSHOT_POINTER_CUSTOM_TYPE, pointer);
				}
			}
		} catch {
			// Pointer append is advisory for session history; the chain head in snapshot storage is the authority.
		}
		session._emit({ type: "snapshot_saved", reason, report });
	} else {
		session._emit({ type: "snapshot_save_failed", reason, report });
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
		state: (options) =>
			snapshotStateInternal({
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
	let enabled = false;
	try {
		const config = await resolveEffectiveSnapshotConfig({
			cwd: internal._cwd,
			agentDir: internal._storageAgentDir,
			sdk: internal._snapshotsOptions,
			rpc: internal._rpcSnapshotsOverride,
			requireStorageWhenEnabled: false,
		});
		enabled = config.enabled;
	} catch {
		enabled = false;
	}
	if (!enabled) return;
	await runSessionSnapshotSave(internal, {
		reason: "turn-end",
		allowWhileTurnFinishing: true,
	});
}

export function setRuntimeSnapshotsOverride(this: AgentSession, override: SnapshotSdkOptions | undefined): void {
	(this as unknown as AgentSessionInternalSurface)._rpcSnapshotsOverride = override;
}
