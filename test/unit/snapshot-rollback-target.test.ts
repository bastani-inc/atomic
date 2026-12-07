import assert from "node:assert/strict";
import { isSnapshotError, rollbackSnapshot } from "@bastani/atomic";
import { test } from "vitest";
import { RpcClientApi, type RpcCommandBody } from "../../packages/coding-agent/src/modes/rpc/rpc-client-api.ts";
import type { RpcResponse } from "../../packages/coding-agent/src/modes/rpc/rpc-types.ts";

/** An RPC client that records the commands it would send, so a test sees exactly what goes on the wire. */
class RecordingClient extends RpcClientApi {
	readonly sent: RpcCommandBody[] = [];
	protected async request(command: RpcCommandBody): Promise<RpcResponse> {
		this.sent.push(JSON.parse(JSON.stringify(command)));
		return { type: "response", command: "rollback_snapshot", success: false, error: "recorded" };
	}
	protected data<T>(response: RpcResponse): T {
		return response as T;
	}
}

test("the RPC client sends a rollback's target as given, so the RPC process refuses an ambiguous one", async () => {
	const client = new RecordingClient();
	await client.rollbackSnapshot({ generation: 1, snapshotId: "snap-1" } as never);
	await client.rollbackSnapshot({ snapshotId: "snap-2", chain: "c" });
	assert.deepEqual(client.sent, [
		{ type: "rollback_snapshot", generation: 1, snapshotId: "snap-1" },
		{ type: "rollback_snapshot", snapshotId: "snap-2", chain: "c" },
	]);
});

/** Targets an untyped caller (RPC, JavaScript) can send: none names exactly one well-typed generation. */
const MALFORMED_TARGETS: readonly Record<string, unknown>[] = [
	{},
	{ generation: 1, snapshotId: "snap-1" },
	{ generation: null },
	{ generation: 0 },
	{ generation: -1 },
	{ generation: 1.5 },
	{ generation: "1" },
	{ snapshotId: "" },
	{ snapshotId: 7 },
	{ snapshotId: null },
];

test("a rollback names exactly one well-typed generation or snapshotId, and refuses anything else before it runs", async () => {
	for (const target of MALFORMED_TARGETS) {
		await assert.rejects(
			rollbackSnapshot({ cwd: "/nonexistent/atomic-rollback-target", ...target } as never),
			(error: unknown) =>
				isSnapshotError(error) &&
				error.code === "invalid-setting" &&
				/exactly one of `generation` \(a whole number of 1 or more\) or `snapshotId` \(a non-empty string\)/.test(
					error.message,
				),
			JSON.stringify(target),
		);
	}
});
