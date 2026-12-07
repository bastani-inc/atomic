import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { RpcClientApi, type RpcCommandBody } from "../../packages/coding-agent/src/modes/rpc/rpc-client-api.js";
import type { RpcResponse } from "../../packages/coding-agent/src/modes/rpc/rpc-types.js";

/** An RPC client whose transport records each command it sends and answers it with success. */
class RecordingRpcClient extends RpcClientApi {
	readonly sent: RpcCommandBody[] = [];
	protected async request(command: RpcCommandBody): Promise<RpcResponse> {
		this.sent.push(command);
		return { type: "response", command: command.type, success: true, data: { sent: command } } as RpcResponse;
	}
	protected data<T>(response: RpcResponse): T {
		return (response as { data?: T }).data as T;
	}
}

describe("the RPC client's snapshot methods send each option the caller gave, and only those", () => {
	test("setSnapshots sends on, storage, chain, credential, scope and persist, including null to clear", async () => {
		const client = new RecordingRpcClient();
		const credential = { type: "azure-sas" as const, sas: "sv=1&sig=x", expiresAt: "2099-01-01T00:00:00Z" };
		await client.setSnapshots({});
		await client.setSnapshots({
			on: false,
			storage: "s3://bucket/prefix",
			chain: "c1",
			credential,
			scope: "project",
			persist: true,
		});
		await client.setSnapshots({ storage: null, chain: null });
		assert.deepEqual(client.sent, [
			{ type: "set_snapshots" },
			{
				type: "set_snapshots",
				on: false,
				storage: "s3://bucket/prefix",
				chain: "c1",
				credential,
				scope: "project",
				persist: true,
			},
			{ type: "set_snapshots", storage: null, chain: null },
		]);
	});

	test("saveSnapshot sends the reason, stopBackgroundWork and newChain it was given", async () => {
		const client = new RecordingRpcClient();
		await client.saveSnapshot();
		await client.saveSnapshot({ reason: "release", stopBackgroundWork: false, newChain: true });
		assert.deepEqual(client.sent, [
			{ type: "save_snapshot" },
			{ type: "save_snapshot", reason: "release", stopBackgroundWork: false, newChain: true },
		]);
	});

	test("listSnapshots and rollbackSnapshot send the chain only when one is given", async () => {
		const client = new RecordingRpcClient();
		await client.listSnapshots();
		await client.listSnapshots({ chain: "c2" });
		await client.rollbackSnapshot({ generation: 3 });
		await client.rollbackSnapshot({ snapshotId: "snap-1", chain: "c2" });
		assert.deepEqual(client.sent, [
			{ type: "list_snapshots" },
			{ type: "list_snapshots", chain: "c2" },
			{ type: "rollback_snapshot", generation: 3 },
			{ type: "rollback_snapshot", snapshotId: "snap-1", chain: "c2" },
		]);
	});

	test("the deprecated listSnapshotGenerations sends the same request as listSnapshots", async () => {
		const client = new RecordingRpcClient();
		await client.listSnapshotGenerations();
		await client.listSnapshotGenerations({ chain: "c2" });
		assert.deepEqual(client.sent, [{ type: "list_snapshots" }, { type: "list_snapshots", chain: "c2" }]);
	});

	test("forkSnapshot sends fromChain, newChain, generation, snapshotId and chain as given", async () => {
		const client = new RecordingRpcClient();
		await client.forkSnapshot({});
		await client.forkSnapshot({
			fromChain: "src",
			newChain: false,
			generation: 0,
			snapshotId: "snap-2",
			chain: "dst",
		});
		assert.deepEqual(client.sent, [
			{ type: "fork_snapshot" },
			{
				type: "fork_snapshot",
				fromChain: "src",
				newChain: false,
				generation: 0,
				snapshotId: "snap-2",
				chain: "dst",
			},
		]);
	});

	test("each method returns what the RPC response carries", async () => {
		const client = new RecordingRpcClient();
		assert.deepEqual(await client.listSnapshots({ chain: "c3" }), {
			sent: { type: "list_snapshots", chain: "c3" },
		});
		assert.deepEqual(await client.forkSnapshot({ newChain: true }), {
			sent: { type: "fork_snapshot", newChain: true },
		});
	});
});
