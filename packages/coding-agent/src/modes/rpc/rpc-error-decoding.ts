import { parseSerializedCompactionError, rehydrateCompactionError } from "../../core/compaction/errors.js";
import { rehydrateDebugError } from "../../core/debug-errors.ts";
import { parseSerializedDecisionError, rehydrateDecisionError } from "../../core/decision/errors.js";
import { CredentialSynchronizationError } from "../../core/model-runtime.js";
import { isSerializedMissingSessionCwdError, rehydrateMissingSessionCwdError } from "../../core/session-cwd.ts";
import { SessionAlreadyOpenError } from "../../core/session-manager-errors.js";
import { SnapshotError } from "../../core/snapshots/types.js";
import { SessionDuplicateEntryError, SessionInvalidParentError } from "../../core/storage/session/parent-links.js";
import type { RpcResponse } from "./rpc-types.ts";

/**
 * Returns when `response` succeeded. Otherwise throws the typed error its `errorCode` names, rebuilt in this process,
 * or a plain `Error` with the response's message when the code is absent or its details are malformed.
 */
export function assertRpcSuccess(response: RpcResponse): void {
	if (response.success) return;
	if (response.errorCode === "compaction_error") {
		const parsed = parseSerializedCompactionError(response.errorDetails);
		if (parsed) throw rehydrateCompactionError(parsed);
	}
	if (response.errorCode === "decision_error") {
		const parsed = parseSerializedDecisionError(response.errorDetails);
		if (parsed) throw rehydrateDecisionError(parsed);
	}
	if (response.errorCode === "debug_error") throw rehydrateDebugError(response.errorDetails);
	if (response.errorCode === "credential_synchronization" && response.errorDetails) {
		throw new CredentialSynchronizationError(
			response.errorDetails.providerId,
			response.errorDetails.operation,
			undefined,
			{ cause: new Error(response.error) },
		);
	}
	if (response.errorCode === "damaged_parent_link" && response.errorDetails) {
		const { entryId, parentId, reason } = response.errorDetails;
		if (
			typeof entryId === "string" &&
			typeof parentId === "string" &&
			(reason === "self" || reason === "later" || reason === "absent")
		)
			throw new SessionInvalidParentError(entryId, parentId, reason);
	}
	if (response.errorCode === "duplicate_history_entry" && typeof response.errorDetails?.entryId === "string")
		throw new SessionDuplicateEntryError(response.errorDetails.entryId);
	if (response.errorCode === "session_already_open") {
		const details = response.errorDetails;
		if (
			typeof details?.sessionId === "string" &&
			typeof details.pid === "number" &&
			typeof details.host === "string"
		) {
			throw new SessionAlreadyOpenError(details.sessionId, details);
		}
	}
	if (response.errorCode === "missing_session_cwd" && isSerializedMissingSessionCwdError(response.errorDetails)) {
		throw rehydrateMissingSessionCwdError(response.errorDetails);
	}
	if (response.errorCode === "snapshot_error" && response.errorDetails) {
		throw new SnapshotError({
			code: response.errorDetails.code,
			message: response.error,
			retryable: response.errorDetails.retryable,
			...(response.errorDetails.conflict !== undefined ? { conflict: response.errorDetails.conflict } : {}),
			...(response.errorDetails.headGeneration !== undefined
				? { headGeneration: response.errorDetails.headGeneration }
				: {}),
			...(response.errorDetails.expectedGeneration !== undefined
				? { expectedGeneration: response.errorDetails.expectedGeneration }
				: {}),
			...(response.errorDetails.headUpdatedAt !== undefined
				? { headUpdatedAt: response.errorDetails.headUpdatedAt }
				: {}),
		});
	}
	throw new Error(response.error);
}
