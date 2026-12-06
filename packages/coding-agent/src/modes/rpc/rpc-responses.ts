import { CompactionError, serializeCompactionError } from "../../core/compaction/errors.js";
import { DebugError, serializeDebugError } from "../../core/debug-errors.ts";
import { DecisionError, serializeDecisionError } from "../../core/decision/errors.js";
import { CredentialSynchronizationError } from "../../core/model-runtime.js";
import { isMissingSessionCwdError, serializeMissingSessionCwdError } from "../../core/session-cwd.ts";
import { SessionAlreadyOpenError } from "../../core/session-manager-errors.js";
import { isSnapshotConfigError, isSnapshotStoreError } from "../../core/snapshot-storage/errors.js";
import { isSnapshotError, toSnapshotError } from "../../core/snapshots/types.js";
import { SessionDuplicateEntryError, SessionInvalidParentError } from "../../core/storage/session/parent-links.js";
import type { EngineRpcCommand, RpcExtensionUIRequest, RpcResponse, RpcShutdownErrorEvent } from "./rpc-types.ts";

export type RpcOutputRecord = RpcResponse | RpcExtensionUIRequest | object;
export type RpcOutput = (obj: RpcOutputRecord) => void;

export function createRpcSuccessResponse<T extends EngineRpcCommand["type"]>(
	id: string | undefined,
	command: T,
	data?: object | null,
): RpcResponse {
	if (data === undefined) {
		return { id, type: "response", command, success: true } as RpcResponse;
	}
	return { id, type: "response", command, success: true, data } as RpcResponse;
}

export function createRpcErrorResponse(
	id: string | undefined,
	command: string,
	message: string,
	cause?: unknown,
): RpcResponse {
	if (cause instanceof CredentialSynchronizationError) {
		return {
			id,
			type: "response",
			command,
			success: false,
			error: message,
			errorCode: "credential_synchronization",
			errorDetails: { providerId: cause.providerId, operation: cause.operation },
		};
	}
	if (cause instanceof CompactionError) {
		return {
			id,
			type: "response",
			command,
			success: false,
			error: message,
			errorCode: "compaction_error",
			errorDetails: serializeCompactionError(cause),
		};
	}
	if (cause instanceof DecisionError) {
		return {
			id,
			type: "response",
			command,
			success: false,
			error: message,
			errorCode: "decision_error",
			errorDetails: serializeDecisionError(cause),
		};
	}
	if (cause instanceof DebugError) {
		return {
			id,
			type: "response",
			command,
			success: false,
			error: message,
			errorCode: "debug_error",
			errorDetails: serializeDebugError(cause),
		};
	}
	if (cause instanceof SessionInvalidParentError) {
		const { entryId, parentId, reason } = cause;
		return {
			id,
			type: "response",
			command,
			success: false,
			error: message,
			errorCode: "damaged_parent_link",
			errorDetails: { entryId, parentId, reason },
		};
	}
	if (cause instanceof SessionDuplicateEntryError) {
		return {
			id,
			type: "response",
			command,
			success: false,
			error: message,
			errorCode: "duplicate_history_entry",
			errorDetails: { entryId: cause.entryId },
		};
	}
	if (cause instanceof SessionAlreadyOpenError) {
		const { sessionId, pid, host, exitCode } = cause;
		return {
			id,
			type: "response",
			command,
			success: false,
			error: message,
			errorCode: "session_already_open",
			errorDetails: { sessionId, pid, host, exitCode },
		};
	}
	if (isMissingSessionCwdError(cause)) {
		return {
			id,
			type: "response",
			command,
			success: false,
			error: message,
			errorCode: "missing_session_cwd",
			errorDetails: serializeMissingSessionCwdError(cause),
		};
	}
	if (isSnapshotError(cause) || isSnapshotConfigError(cause) || isSnapshotStoreError(cause)) {
		const snapErr = toSnapshotError(cause);
		return {
			id,
			type: "response",
			command,
			success: false,
			error: message,
			errorCode: "snapshot_error",
			errorDetails: {
				code: snapErr.code,
				retryable: snapErr.retryable,
				...(snapErr.conflict !== undefined ? { conflict: snapErr.conflict } : {}),
				...(snapErr.headGeneration !== undefined ? { headGeneration: snapErr.headGeneration } : {}),
				...(snapErr.expectedGeneration !== undefined ? { expectedGeneration: snapErr.expectedGeneration } : {}),
				...(snapErr.headUpdatedAt !== undefined ? { headUpdatedAt: snapErr.headUpdatedAt } : {}),
			},
		};
	}
	return { id, type: "response", command, success: false, error: message };
}

export function formatRpcErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Describe a failed shutdown as a structured event. */
export function rpcShutdownErrorEvent(error: unknown, exitCode: number): RpcShutdownErrorEvent {
	const code = (error as { code?: unknown } | null)?.code;
	return {
		type: "shutdown_error",
		error: formatRpcErrorMessage(error),
		...(typeof code === "string" ? { code } : {}),
		...(error instanceof AggregateError ? { errors: error.errors.map(formatRpcErrorMessage) } : {}),
		exitCode,
	};
}
