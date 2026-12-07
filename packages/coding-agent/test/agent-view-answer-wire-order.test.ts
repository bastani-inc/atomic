/**
 * A message typed to a subagent the isolated engine shows on the host's screen, read by the host's real RPC client:
 * the engine's answer and the view status it sends next can reach the host in one read. The host takes them in the order
 * the engine wrote them, so the status that accounts for the message retires the host's copy of it.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import {
	type AgentViewRuntime,
	createRemoteAgentSteering,
} from "../src/modes/interactive/agent-view/agent-steering.ts";
import type { AgentViewStatus } from "../src/modes/interactive/agent-view/contracts.ts";
import { SteeringQueueController } from "../src/modes/interactive/steering-queue-controller.ts";
import { IsolatedInteractiveRuntime } from "../src/modes/interactive-engine/isolated-runtime.ts";
import type { InteractiveEngineMessage } from "../src/modes/interactive-engine/protocol.ts";
import { RpcClient } from "../src/modes/rpc/rpc-client.js";
import { waitFor } from "./helpers/busy-submission-rig.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function viewStatus(queued: readonly string[]): AgentViewStatus {
	return {
		taskId: "task-1",
		agentKey: "task-1",
		name: "worker",
		ruleLabel: "worker",
		placeholder: "",
		state: "running",
		busy: true,
		paused: false,
		retrying: false,
		queued: { steering: [...queued], followUp: [] },
		heldPrompt: false,
		gone: false,
	} as AgentViewStatus;
}

/**
 * An engine that answers each message typed to its subagent and, in the same write, sends the view status that
 * accounts for it: here the subagent already took and saved it, so the status lists nothing.
 */
function engineScript(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-agent-view-answer-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "engine.mjs");
	writeFileSync(
		path,
		`import { createInterface } from "node:readline";
const status = ${JSON.stringify(viewStatus([]))};
process.stdout.write(JSON.stringify({ type: "engine_ready", protocolVersion: 4, pid: process.pid }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
	const command = JSON.parse(line);
	if (command.type !== "agent_view_prompt") return;
	const answer = { type: "response", id: command.id, command: command.type, success: true, data: {} };
	const listed = { type: "engine_agent_view_status", viewId: command.viewId, status };
	process.stdout.write(JSON.stringify(answer) + "\\n" + JSON.stringify(listed) + "\\n");
});
`,
	);
	return path;
}

test("an answer and the status after it, read together, leave no copy of a message the subagent already saved", async () => {
	const client = new RpcClient({ cliPath: engineScript(), interactiveEngine: { onDiagnostic: () => {} } });
	cleanups.push(() => client.stop());
	await client.start();

	let status = viewStatus([]);
	const statusListeners = new Set<() => void>();
	const steps: string[] = [];
	client.onInteractiveEngineMessage((message: InteractiveEngineMessage) => {
		if (message.type !== "engine_agent_view_status") return;
		steps.push("status");
		status = message.status;
		for (const listener of statusListeners) listener();
	});
	// The host's runtime asks its client as `IsolatedInteractiveRuntime` does.
	const requestAgentView = IsolatedInteractiveRuntime.prototype.requestAgentView;
	const runtime = {
		requestAgentView: (command, options) => requestAgentView.call({ client } as never, command, options),
		onEngineMessage: () => () => {},
		onGenerationEnded: () => () => {},
		getGeneration: () => 1,
	} as AgentViewRuntime;
	const { steering } = createRemoteAgentSteering({
		runtime,
		viewId: "view-1",
		status: () => status,
		onStatus: (listener) => {
			statusListeners.add(listener);
			return () => statusListeners.delete(listener);
		},
	});
	const controller = new SteeringQueueController(steering, {
		held: () => [],
		takeHeld: () => ({ messages: [], putBack: () => {} }),
		changed: () => {},
		requestRender: () => {},
	});
	cleanups.push(() => controller.dispose());

	assert.deepEqual(await controller.submit("already saved", "auto"), { kind: "queued" });
	await waitFor("the status after the answer", () => steps.includes("status"));

	// The engine is lost now: the status after the answer accounts for the message, so nothing comes back.
	controller.loseTarget();
	assert.equal(controller.recoverTarget(), undefined);
});
