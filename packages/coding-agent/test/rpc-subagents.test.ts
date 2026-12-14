import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { removeTempRootReleasingBroker } from "../../../test/helpers/detached-broker.js";
import type { SubagentResponse } from "../src/core/subagent-client.js";
import { RpcClient } from "../src/modes/rpc/rpc-client.js";
import { createRpcInputScheduler } from "../src/modes/rpc/rpc-input-scheduler.js";
import type { RpcCommand } from "../src/modes/rpc/rpc-types.js";
import { bunExecutable, cliPath } from "./cli-test-helpers.js";

const RPC_PROCESS_TIMEOUT_MS = 120_000;

test(
	"the RPC client controls a real subagent through the CLI without prompting the parent",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-rpc-subagents-"));
		const provider = fileURLToPath(
			new URL("../../../test/integration/fixtures/subagent-kill-provider.ts", import.meta.url),
		);
		const client = new RpcClient({
			cliPath,
			cwd: root,
			runtimeExecutable: bunExecutable(),
			provider: "openai",
			model: "kill-fixture",
			env: { ATOMIC_CODING_AGENT_DIR: join(root, "agent"), NODE_ENV: "production" },
			args: ["--no-session", "--no-extensions", "--extension", provider],
			requestTimeoutMs: RPC_PROCESS_TIMEOUT_MS,
		});
		try {
			await client.start();
			await assert.rejects(client.subagents.wait("", 0), /Invalid subagent request/);
			assert.ok((await client.subagents.list()).some((agent) => agent.name === "worker"));
			const child = await client.subagents.launch({
				agent: "worker",
				task: "HOLD_KILL_FIXTURE_CHILD",
				context: "fresh",
				model: "openai/kill-fixture",
			});
			const status = await client.requestInternal<SubagentResponse>({
				type: "subagent",
				request: { action: "status", id: child.childId },
			});
			assert.equal(status.action, "status");
			assert.equal(status.children[0]?.taskId, child.taskId);
			assert.equal((await client.subagents.wait(child.taskId, 0)).outcome, "running");
			const [stopped, paused] = await Promise.all([
				client.subagents.wait(child.taskId),
				client.subagents.pause(child.childId),
			]);
			assert.equal(paused.childId, child.childId);
			assert.equal(stopped.outcome, "settled");
			assert.equal(stopped.result?.reason, "pause");
			assert.equal((await client.subagents.status(child.childId))[0]?.resumable, true);
			const resumed = await client.subagents.resume(child.childId, "HOLD_KILL_FIXTURE_CHILD");
			assert.ok(resumed.taskId);
			assert.notEqual(resumed.taskId, child.taskId);
			assert.equal((await client.subagents.quit(child.childId)).childId, child.childId);
		} finally {
			await client.stop();
			await removeTempRootReleasingBroker(root);
		}
	},
	RPC_PROCESS_TIMEOUT_MS,
);

test("a pending subagent wait does not block pause or ordinary session requests", async () => {
	const started: string[] = [];
	const wait = Promise.withResolvers<void>();
	const idle = Promise.withResolvers<void>();
	const dispatch = createRpcInputScheduler(
		async (line) => {
			const { id } = JSON.parse(line) as RpcCommand;
			assert.ok(id);
			started.push(id);
			if (id === "pending") await wait.promise;
		},
		{ onIdle: idle.resolve },
	);
	const send = (command: RpcCommand) => dispatch(JSON.stringify(command));
	send({ type: "subagent", id: "pending", request: { action: "wait", id: "task-1" } });
	send({ type: "get_state", id: "state" });
	send({ type: "subagent", id: "pause", request: { action: "pause", id: "child-1" } });
	assert.deepEqual(started, ["pending", "state", "pause"]);
	wait.resolve();
	await idle.promise;
});
