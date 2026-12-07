import { describe, expect, it } from "vitest";
import { SnapshotError } from "../src/core/snapshots/types.ts";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";
import { assertRpcSuccess } from "../src/modes/rpc/rpc-error-decoding.ts";
import { createRpcErrorResponse } from "../src/modes/rpc/rpc-responses.ts";
import type { RpcResponse } from "../src/modes/rpc/rpc-types.ts";

class ProbeRpcClient extends RpcClient {
	decode(response: RpcResponse): void {
		this.data(response);
	}
}

function overTheWire(response: RpcResponse): RpcResponse {
	return JSON.parse(JSON.stringify(response));
}

function caught(run: () => void): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error("expected the response to be rejected");
}

const headAdvanced = new SnapshotError({
	code: "chain-conflict",
	message: 'Chain "doc-1" moved to generation 7 while this save expected generation 5.',
	retryable: true,
	conflict: "head-advanced",
	headGeneration: 7,
	expectedGeneration: 5,
	headUpdatedAt: "2026-12-07T02:00:00.000Z",
});

describe("a snapshot error over RPC", () => {
	it("is a response that keeps the error's code and every conflict detail", () => {
		const response = createRpcErrorResponse("r1", "save_snapshot", headAdvanced.message, headAdvanced);

		expect(response).toStrictEqual({
			id: "r1",
			type: "response",
			command: "save_snapshot",
			success: false,
			error: headAdvanced.message,
			errorCode: "snapshot_error",
			errorDetails: {
				code: "chain-conflict",
				retryable: true,
				conflict: "head-advanced",
				headGeneration: 7,
				expectedGeneration: 5,
				headUpdatedAt: "2026-12-07T02:00:00.000Z",
			},
		});
	});

	it("comes back at the host as the same SnapshotError, details included", () => {
		const response = overTheWire(createRpcErrorResponse("r1", "save_snapshot", headAdvanced.message, headAdvanced));

		const thrown = caught(() => new ProbeRpcClient().decode(response));

		expect(thrown).toBeInstanceOf(SnapshotError);
		expect((thrown as SnapshotError).toJSON()).toStrictEqual(headAdvanced.toJSON());
	});

	it("names no detail the error doesn't have, on the wire or at the host", () => {
		const headMissing = new SnapshotError({
			code: "chain-conflict",
			message: 'Chain "doc-1" has no head in this storage any more.',
			conflict: "head-missing",
		});
		const plain = new SnapshotError({ code: "no-storage", message: "Snapshots are on but no storage is set." });

		for (const error of [headMissing, plain]) {
			const response = overTheWire(createRpcErrorResponse("r1", "set_snapshots", error.message, error));
			expect(response.success === false && response.errorDetails).toStrictEqual(
				error === plain
					? { code: "no-storage", retryable: false }
					: { code: "chain-conflict", retryable: false, conflict: "head-missing" },
			);

			const thrown = caught(() => assertRpcSuccess(response));
			expect(thrown).toBeInstanceOf(SnapshotError);
			expect((thrown as SnapshotError).toJSON()).toStrictEqual(error.toJSON());
		}
	});

	it("without its details is a plain error carrying the message", () => {
		const response: RpcResponse = {
			id: "r1",
			type: "response",
			command: "save_snapshot",
			success: false,
			error: "The save failed.",
			errorCode: "snapshot_error",
		} as RpcResponse;

		const thrown = caught(() => assertRpcSuccess(response));

		expect(thrown).not.toBeInstanceOf(SnapshotError);
		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toBe("The save failed.");
	});
});
