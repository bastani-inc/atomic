import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.js";
import { createAgentSession } from "../src/core/sdk.js";
import type { CreateAgentSessionOptions } from "../src/core/sdk-types.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import type { TaskId } from "../src/core/tasks/contracts.js";
import type { BashToolDetails } from "../src/core/tools/bash.js";
import { type ShellGate, shellGate } from "./helpers/shell-gate.js";
import { createHarness } from "./suite/harness.js";
import { createTestResourceLoader } from "./utilities.js";

vi.mock("../src/utils/shell.js", async (importOriginal) => {
	const shell = await importOriginal<typeof import("../src/utils/shell.js")>();
	return {
		...shell,
		// Exercise both registry branches even when PowerShell cannot launch on this host.
		isPowerShellAvailable: () => true,
		isPowerShellAvailableAsync: async () => true,
		// Only replace OS executable discovery for portable PowerShell. The session
		// registry, local operations, encoded transport and native supervisor are real.
		getPowerShellConfig: () =>
			process.platform !== "win32" && process.env.ATOMIC_TEST_PWSH
				? { shell: process.env.ATOMIC_TEST_PWSH, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"] }
				: shell.getPowerShellConfig(),
		getPowerShellConfigAsync: async () =>
			process.platform !== "win32" && process.env.ATOMIC_TEST_PWSH
				? { shell: process.env.ATOMIC_TEST_PWSH, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"] }
				: shell.getPowerShellConfigAsync(),
	};
});

const NO_BUILTINS = { subagents: false, mcp: false, "web-access": false, intercom: false } as const;
const launchShell = process.platform === "win32" ? "powershell" : "bash";
const then = {
	powershell: "Write-Output 'registry completed once'; exit 7",
	bash: "printf 'registry completed once'; exit 7",
};
/** The gates each shell still waits at, in order, by its task ID: `release` opens the next. */
const gates = new Map<TaskId, ShellGate[]>();

function tool(session: AgentSession, name: "bash" | "powershell") {
	const registered = session.agent.state.tools.find((item) => item.name === name);
	assert.ok(registered, `${name} must be registered on the session`);
	return registered;
}

async function start(session: AgentSession, name: "bash" | "powershell" = launchShell) {
	const gate = shellGate(name, then[name]);
	const result = await tool(session, name).execute("launch", {
		command: gate.command,
		wait: { kind: "background" },
		timeout: 20,
	});
	const observation = (result.details as BashToolDetails).observation;
	assert.equal(observation?.kind, "yielded");
	assert.ok(observation);
	gates.set(observation.taskId, [gate]);
	return observation.taskId;
}

function release(id: TaskId) {
	const gate = gates.get(id)?.shift();
	assert.ok(gate, `${id} waits at a gate`);
	gate.open();
}

for (const name of ["bash", "powershell"] as const) {
	// PR #2972: a yielded wait must advance beyond the first retained 8 KiB page.
	test(`registered ${name} progresses retained output across yielded waits`, async () => {
		const harness = await createHarness({
			settings: {},
			initialActiveToolNames: ["bash", "powershell"],
		});
		const { session } = harness;
		session.pauseQueuedMessages();
		try {
			const firstGate = shellGate(launchShell);
			const lastGate = shellGate(launchShell);
			const launched = await tool(session, launchShell).execute("launch", {
				command:
					launchShell === "powershell"
						? `${firstGate.command}; [Console]::Write(('a' * 8192) + 'later-page'); ${lastGate.command}; [Console]::Write('terminal'); exit 7`
						: `${firstGate.command}; printf '%8192s' '' | tr ' ' a; printf 'later-page'; ${lastGate.command}; printf terminal; exit 7`,
				wait: { kind: "background" },
				timeout: 20,
			});
			const id = (launched.details as BashToolDetails).observation!.taskId;
			gates.set(id, [firstGate, lastGate]);
			release(id);
			const host = session.getAgentTaskHost();
			const task = host.resolveTask(id);
			assert.ok(task.ok);
			await vi.waitFor(
				async () => {
					const page = await host.ownerBinding.supervisor.readTaskOutput(task.value, {
						start: "8192",
						maximumBytes: 32,
					});
					assert.ok(page.ok);
					assert.equal(
						Buffer.concat(page.value.chunks.map((chunk) => Buffer.from(chunk.bytes))).toString(),
						"later-page",
					);
				},
				{ timeout: 5000 },
			);
			const first = await tool(session, name).execute("first-page", { action: "wait", id, budgetMs: 0 });
			assert.equal((first.details as BashToolDetails).observation?.kind, "yielded");
			assert.match(first.content[0].type === "text" ? first.content[0].text : "", /^a{8192}\n\[Additional output/);
			const second = await tool(session, name).execute("second-page", { action: "wait", id, budgetMs: 0 });
			assert.equal((second.details as BashToolDetails).observation?.kind, "yielded");
			assert.equal((second.details as BashToolDetails).observation?.taskId, id);
			assert.match(second.content[0].type === "text" ? second.content[0].text : "", /^later-page\n\n/);
			const empty = await tool(session, name).execute("caught-up", { action: "wait", id, budgetMs: 0 });
			assert.match(empty.content[0].type === "text" ? empty.content[0].text : "", /^\(no output\)\n\n/);
			release(id);
			const terminal = await tool(session, name).execute("settle", { action: "wait", id, budgetMs: 10000 });
			assert.equal((terminal.details as BashToolDetails).exitCode, 7);
			assert.match(
				terminal.content[0].type === "text" ? terminal.content[0].text : "",
				/^a{8192}later-pageterminal\n\n/,
			);
		} finally {
			await session.closeSessionTasks();
			harness.cleanup();
		}
	});
	test(`registered ${name} waits on its session's existing command across yields and settlement`, async () => {
		const harness = await createHarness({
			settings: {},
			initialActiveToolNames: ["bash", "powershell"],
		});
		const { session } = harness;
		session.pauseQueuedMessages();
		try {
			const id = await start(session);
			for (const budgetMs of [0, 1]) {
				const result = await tool(session, name).execute("poll", { action: "wait", id, budgetMs });
				const observation = (result.details as BashToolDetails).observation;
				assert.equal(observation?.kind, "yielded");
				assert.equal(observation?.taskId, id);
			}
			release(id);
			const result = await tool(session, name).execute("settle", { action: "wait", id, budgetMs: 10000 });
			const details = result.details as BashToolDetails;
			assert.equal(details.observation?.kind, "settled");
			assert.equal(details.observation?.taskId, id);
			assert.equal(details.exitCode, 7);
			assert.match(
				result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
				/registry completed once/,
			);
			const tasks = session.getAgentTaskHost().watchOwnerTasks();
			assert.ok(tasks.ok);
			assert.equal(tasks.value.snapshot.tasks.length, 1, "wait must not admit another command");
			tasks.value.dispose();
		} finally {
			await session.closeSessionTasks();
			harness.cleanup();
		}
	});
	// A reload reloads settings and extensions, not processes: the shell runs on in the same task owner.
	test(`registered ${name} waits by the same id on a shell started before reload`, async () => {
		const harness = await createHarness({
			settings: {},
			initialActiveToolNames: ["bash", "powershell"],
		});
		const { session } = harness;
		session.pauseQueuedMessages();
		try {
			const id = await start(session);
			const owner = session.getAgentTaskHost();
			await session.reload();
			assert.equal(session.getAgentTaskHost(), owner, "the reload keeps the task owner");
			release(id);
			const result = await tool(session, name).execute("after-reload", { action: "wait", id, budgetMs: 10000 });
			const details = result.details as BashToolDetails;
			assert.equal(details.observation?.kind, "settled");
			assert.equal(details.observation?.taskId, id);
			assert.equal(details.exitCode, 7);
			assert.match(
				result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
				/registry completed once/,
			);
			const newId = await start(session);
			assert.notEqual(newId, id);
			release(newId);
			// The first shell's notice can reach the session during this wait, and a message for the session releases a
			// wait without stopping the command: wait again until it settles.
			let next = await tool(session, name).execute("new", { action: "wait", id: newId, budgetMs: 10000 });
			for (let round = 1; round < 5 && (next.details as BashToolDetails).observation?.kind !== "settled"; round++)
				next = await tool(session, name).execute(`new-${round}`, { action: "wait", id: newId, budgetMs: 10000 });
			assert.equal(
				(next.details as BashToolDetails).exitCode,
				7,
				JSON.stringify((next.details as BashToolDetails).observation),
			);
		} finally {
			await session.dispose();
			harness.cleanup();
		}
	});
	test(`registered ${name} abort and steering release observation without stopping execution`, async () => {
		const harness = await createHarness({
			settings: {},
			initialActiveToolNames: ["bash", "powershell"],
		});
		const { session } = harness;
		session.pauseQueuedMessages();
		try {
			const id = await start(session);
			const controller = new AbortController();
			const waiting = tool(session, name).execute(
				"abort-wait",
				{ action: "wait", id, budgetMs: 60000 },
				controller.signal,
			);
			const aborted = assert.rejects(waiting, /aborted/);
			controller.abort();
			await aborted;
			const messageWait = tool(session, name).execute("message-wait", { action: "wait", id });
			await session.steer("Keep working on the original task");
			const observation = ((await messageWait).details as BashToolDetails).observation;
			assert.equal(observation?.kind, "yielded");
			assert.equal(observation?.taskId, id);
			if (observation?.kind === "yielded") assert.equal(observation.reason, "input-needed");
			release(id);
			const result = await tool(session, name).execute("settle", { action: "wait", id });
			assert.equal((result.details as BashToolDetails).exitCode, 7);
		} finally {
			await session.closeSessionTasks();
			harness.cleanup();
		}
	});
	test(`registered ${name} releases an aborted observation during session disposal`, async () => {
		const harness = await createHarness({
			settings: {},
			initialActiveToolNames: ["bash", "powershell"],
		});
		const { session } = harness;
		session.pauseQueuedMessages();
		try {
			const id = await start(session);
			const controller = new AbortController();
			const waiting = tool(session, name).execute(
				"disposing-wait",
				{ action: "wait", id, budgetMs: 60000 },
				controller.signal,
			);
			const aborted = assert.rejects(waiting, /aborted/);
			const closing = session.dispose();
			controller.abort();
			await aborted;
			await closing;
		} finally {
			await session.closeSessionTasks();
			harness.cleanup();
		}
	});
}

async function sdkSession(root: string, options: Pick<CreateAgentSessionOptions, "subagentPolicy"> = {}) {
	const { session, extensionsResult } = await createAgentSession({
		cwd: root,
		agentDir: root,
		sessionManager: SessionManager.inMemory(root),
		settingsManager: SettingsManager.inMemory(),
		resourceLoader: createTestResourceLoader(),
		tools: ["bash", "powershell"],
		builtins: NO_BUILTINS,
		...options,
	});
	session.pauseQueuedMessages();
	assert.deepEqual(
		extensionsResult.extensions.map((extension) => extension.path),
		[],
	);
	return session;
}

for (const name of ["bash", "powershell"] as const) {
	test(`registered ${name} respects session ownership across session replacement`, async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-shell-wait-"));
		const sessions: AgentSession[] = [];
		try {
			const original = await sdkSession(root);
			sessions.push(original);
			const id = await start(original);
			const oldTool = tool(original, name);
			original.dispose();
			await original.closeSessionTasks();
			const replacement = await sdkSession(root);
			sessions.push(replacement);
			await assert.rejects(oldTool.execute("stale", { action: "wait", id }), /stale|closed/i);
			await assert.rejects(
				tool(replacement, name).execute("foreign", { action: "wait", id }),
				/UnknownTask|ScopeMismatch/,
			);
			const currentId = await start(replacement);
			const result = await tool(replacement, name).execute("poll", {
				action: "wait",
				id: currentId,
				budgetMs: 0,
			});
			assert.equal((result.details as BashToolDetails).observation?.kind, "yielded");
			assert.equal((result.details as BashToolDetails).observation?.taskId, currentId);
			release(currentId);
			const terminal = await tool(replacement, name).execute("settle", {
				action: "wait",
				id: currentId,
				budgetMs: 10000,
			});
			assert.equal((terminal.details as BashToolDetails).exitCode, 7);
			await replacement.closeSessionTasks();
			await assert.rejects(tool(replacement, name).execute("closed", { action: "wait", id: currentId }), /closed/i);
		} finally {
			for (const session of sessions) {
				await session.closeSessionTasks();
				session.dispose();
			}
			rmSync(root, { recursive: true, force: true });
		}
	});
}

test.runIf(process.platform === "win32" || !!process.env.ATOMIC_TEST_PWSH)(
	"registered PowerShell launches and observes a real PowerShell command without restarting",
	async () => {
		const harness = await createHarness({ initialActiveToolNames: ["powershell"] });
		const { session } = harness;
		session.pauseQueuedMessages();
		try {
			const id = await start(session, "powershell");
			const polled = await tool(session, "powershell").execute("poll", { action: "wait", id, budgetMs: 0 });
			assert.equal((polled.details as BashToolDetails).observation?.taskId, id);
			release(id);
			const result = await tool(session, "powershell").execute("settle", { action: "wait", id, budgetMs: 10000 });
			assert.equal((result.details as BashToolDetails).exitCode, 7);
			assert.match(
				result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
				/registry completed once/,
			);
		} finally {
			await session.closeSessionTasks();
			harness.cleanup();
		}
	},
);

test("registered subagent shells retain unbound waits and legacy foreground execution", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-child-shell-wait-"));
	const session = await sdkSession(root, {
		subagentPolicy: {
			depth: 1,
			managementActions: "restricted",
			fanoutAuthorized: false,
			inheritProjectContext: false,
			inheritSkills: false,
		},
	});
	try {
		for (const name of ["bash", "powershell"] as const) {
			await assert.rejects(
				tool(session, name).execute("unbound", { action: "wait", id: "missing" }),
				/supported task owner/,
			);
			await assert.rejects(
				tool(session, name).execute("background", { command: "must not run", wait: { kind: "background" } }),
				/owner/,
			);
		}
		const result = await tool(session, launchShell).execute("foreground", {
			command: launchShell === "powershell" ? "Write-Output 'legacy foreground'" : "printf 'legacy foreground'",
			wait: { kind: "foreground", budgetMs: 0 },
		});
		assert.equal((result.details as BashToolDetails).observation, undefined);
		assert.match(result.content.map((part) => (part.type === "text" ? part.text : "")).join(""), /legacy foreground/);
	} finally {
		await session.closeSessionTasks();
		session.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});
