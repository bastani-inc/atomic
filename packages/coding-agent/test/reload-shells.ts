/** Sessions with background shells that wait for input, for the `/reload` tests. */
import assert from "node:assert/strict";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import type { AgentSession } from "../src/core/agent-session.js";
import { TASK_COMPLETION_MESSAGE_TYPE } from "../src/core/tasks/completion.js";
import type { OperationId, TaskId, TaskResult } from "../src/core/tasks/contracts.js";
import type { BashToolDetails } from "../src/core/tools/bash.js";
import { createHarness, type Harness } from "./suite/harness.js";

export const harnesses: Harness[] = [];

/** Ends every harness a test made: each file that uses these helpers runs it after each test. */
export async function disposeHarnesses(): Promise<void> {
	while (harnesses.length > 0) {
		const harness = harnesses.pop()!;
		await harness.session.dispose().catch(() => {});
		await harness.cleanup();
	}
}

const shellName = process.platform === "win32" ? "powershell" : "bash";
export const waitingCommand =
	process.platform === "win32"
		? "$value = [Console]::ReadLine(); Write-Output 'shell done'"
		: "read value; printf 'shell done'";

export async function chat(): Promise<Harness> {
	const harness = await createHarness({ initialActiveToolNames: ["bash", "powershell", "kill"] });
	harnesses.push(harness);
	harness.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Noted.")));
	return harness;
}

export function tool(session: AgentSession, name: string) {
	const registered = session.agent.state.tools.find((item) => item.name === name);
	assert.ok(registered, `${name} is registered`);
	return registered;
}

export async function startBackground(session: AgentSession, command = waitingCommand): Promise<TaskId> {
	const result = await tool(session, shellName).execute("launch", {
		command,
		wait: { kind: "background" },
		timeout: 30,
	});
	const observation = (result.details as BashToolDetails).observation;
	assert.equal(observation?.kind, "yielded");
	return observation.taskId;
}

export async function finish(session: AgentSession, id: TaskId): Promise<void> {
	const host = session.getAgentTaskHost();
	const task = host.resolveTask(id);
	assert.ok(task.ok);
	const { supervisor } = host.ownerBinding;
	const input = supervisor.taskStdin(task.value);
	assert.ok(input.ok);
	const written = await supervisor.writeTaskInput(input.value, crypto.randomUUID() as OperationId, {
		kind: "bytes",
		bytes: Buffer.from("go\n"),
	});
	assert.ok(written.ok);
}

export function lease(session: AgentSession, id: TaskId) {
	const task = session.getAgentTaskHost().resolveTask(id);
	assert.ok(task.ok);
	return task.value;
}

export async function settled(session: AgentSession, id: TaskId): Promise<TaskResult> {
	for (;;) {
		const observed = await session.getAgentTaskHost().waitForTask(id);
		assert.ok(observed.ok);
		if (observed.value.kind === "settled") return observed.value.result;
	}
}

export function notices(harness: Harness): string[] {
	return harness.sessionManager
		.getEntries()
		.flatMap((entry) =>
			entry.type === "custom_message" && entry.customType === TASK_COMPLETION_MESSAGE_TYPE
				? [typeof entry.content === "string" ? entry.content : JSON.stringify(entry.content)]
				: [],
		);
}
