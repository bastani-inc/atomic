/** Sessions with background shells that run until their test lets them end, for the `/reload` tests. */
import assert from "node:assert/strict";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import type { AgentSession } from "../src/core/agent-session.js";
import { TASK_COMPLETION_MESSAGE_TYPE } from "../src/core/tasks/completion.js";
import type { TaskId, TaskResult } from "../src/core/tasks/contracts.js";
import type { BashToolDetails } from "../src/core/tools/bash.js";
import { type ShellGate, shellGate } from "./helpers/shell-gate.js";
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
/** Each shell's gate, by its task ID: `finish` opens it. */
const gates = new Map<TaskId, ShellGate>();

/** A command that runs until `finish` lets it end, for a shell started another way: `track` names its task. */
export function gatedShell(): { readonly command: string; track(id: TaskId): void } {
	const gate = shellGate(
		shellName,
		process.platform === "win32" ? "Write-Output 'shell done'" : "printf 'shell done'",
	);
	return { command: gate.command, track: (id) => gates.set(id, gate) };
}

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

/** Starts a shell that runs until `finish` lets it end; `before` runs first. */
export async function startBackground(session: AgentSession, before = ""): Promise<TaskId> {
	const shell = gatedShell();
	const result = await tool(session, shellName).execute("launch", {
		command: `${before}${shell.command}`,
		wait: { kind: "background" },
		timeout: 30,
	});
	const observation = (result.details as BashToolDetails).observation;
	assert.equal(observation?.kind, "yielded");
	shell.track(observation.taskId);
	return observation.taskId;
}

/** Lets a shell end. */
export function finish(id: TaskId): void {
	const gate = gates.get(id);
	assert.ok(gate, `${id} was started with a gate`);
	gate.open();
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
