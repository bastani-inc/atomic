import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { test, vi } from "vitest";
import { installBuiltinTaskOwnerIdentity } from "../../packages/coding-agent/src/core/extensions/builtin-subagent-task-owner.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { AgentTaskHost } from "../../packages/coding-agent/src/core/tasks/agent-adapter.js";
import type { TaskId, WaitId } from "../../packages/coding-agent/src/core/tasks/contracts.js";
import { createCodemodeExtension } from "../../packages/coding-agent/src/extensions/codemode/index.js";
import { completionNoticeFromDetails } from "../../packages/coding-agent/src/modes/interactive/components/task-completion-message.js";
import { theme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.js";
import { createRpcCommandHandler } from "../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js";
import { createHarness, getMessageText, type Harness } from "../../packages/coding-agent/test/suite/harness.js";
import type { PeerResumeRequest } from "../../packages/intercom/session-recovery.js";
import registerSubagentExtension, { readSubagentChildRecords } from "../../packages/subagents/src/extension/index.js";
import { renderSubagentToolResult } from "../../packages/subagents/src/extension/tool-rendering.js";
import {
	registerBurstDisplay,
	releaseBurstDisplay,
	updateBurstDisplay,
} from "../../packages/subagents/src/runs/foreground/subagent-executor-burst-display.js";
import type { SubagentToolResult } from "../../packages/subagents/src/shared/types.js";

// Only the child's model turn is held. Admission, owner records, session storage and notice delivery run normally.
let release = Promise.withResolvers<void>();
vi.mock("../../packages/subagents/src/runs/foreground/execution.js", async (original) => {
	const api = await original<typeof import("../../packages/subagents/src/runs/foreground/execution.js")>();
	const runSync: typeof api.runSync = (cwd, agents, agent, task, options) =>
		api.runSync(cwd, agents, agent, task, {
			...options,
			testSession: { promptGate: release.promise, output: `completed: ${task}` },
		});
	return { ...api, runSync };
});

async function run(h: Harness, code: string, fails = false) {
	// A child's completion notice starts a turn of its own once its parent is idle: the script runs after that turn ends.
	await vi.waitFor(
		() => assert.equal(h.session.isStreaming, false, "a turn the session started on its own is running"),
		{
			timeout: 10_000,
		},
	);
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
		...Array.from({ length: 5 }, () => fauxAssistantMessage("Done")),
	]);
	await h.session.prompt("Run the script");
	const message = h.session.messages.findLast((m) => m.role === "toolResult" && m.toolName === "codemode");
	assert(message?.role === "toolResult");
	assert.equal(message.isError, fails, getMessageText(message));
	return getMessageText(message);
}

/**
 * Runs `code`, whose script waits on a child, and lets the children finish only once that wait has begun: the child's
 * completion notice then comes for a task the script awaits, which moves no script to the background.
 */
async function runReleasingOnWait(h: Harness, code: string) {
	const stop = h.session.subscribe((event) => {
		if (
			event.type === "tool_execution_start" &&
			event.toolName === "subagent" &&
			(event.args as { action?: unknown }).action === "wait"
		)
			release.resolve();
	});
	try {
		return await run(h, code);
	} finally {
		stop();
	}
}

test("the SDK rejects invalid controls and respects the session's permission hooks and tool selection", async () => {
	const calls: string[] = [];
	const h = await createHarness({
		extensionFactories: [
			registerSubagentExtension,
			(atomic) => {
				atomic.on("tool_call", (event) => {
					if (event.toolName !== "subagent") return;
					calls.push(event.toolName);
					return { block: true, reason: "host refused delegation" };
				});
			},
		],
		initialActiveToolNames: ["subagent"],
	});
	try {
		const children = h.session.subagents;
		await assert.rejects(children.resume(" "), /Invalid subagent request/);
		await assert.rejects(children.launch({ agent: "worker", context: "fresh" }), /host refused delegation/);
		h.session.setActiveToolsByName([]);
		await assert.rejects(children.list(), /not enabled/);
		assert.deepEqual(calls, ["subagent"]);
	} finally {
		await h.cleanup();
	}
});

test("SDK and raw RPC reject peer resumes before dispatching the subagent tool (#8198)", async () => {
	const calls: string[] = [];
	const h = await createHarness({
		extensionFactories: [
			registerSubagentExtension,
			(atomic) => {
				atomic.on("tool_call", (event) => {
					calls.push(event.toolName);
				});
				atomic.events.on("subagent:peer-resume", (payload) => {
					const request = payload as PeerResumeRequest;
					calls.push(request.to);
					request.completion = Promise.resolve({ kind: "delivered" });
				});
			},
		],
		initialActiveToolNames: ["subagent"],
	});
	try {
		const handle = createRpcCommandHandler({
			runtimeHost: {} as never,
			getSession: () => h.session,
			rebindSession: async () => {},
			output: () => {},
		});
		await assert.rejects(h.session.subagents.resume("peer", "continue"), /Invalid subagent request/);
		await assert.rejects(
			handle({ type: "subagent", request: { action: "resume", id: "peer" } }),
			/Invalid subagent request/,
		);
		assert.deepEqual(calls, []);
		await assert.rejects(h.session.subagents.resume("another-run:2"), /Unknown subagent/);
		assert.deepEqual(calls, ["subagent"]);
	} finally {
		await h.cleanup();
	}
});

test("raw RPC returns a refused launch receipt while the SDK rejects with its reason (#8198)", async () => {
	const h = await createHarness({
		extensionFactories: [registerSubagentExtension],
		initialActiveToolNames: ["subagent"],
	});
	try {
		await h.session.getAgentTaskHost().close("session-close");
		const handle = createRpcCommandHandler({
			runtimeHost: {} as never,
			getSession: () => h.session,
			rebindSession: async () => {},
			output: () => {},
		});
		const options = { agent: "worker", task: "probe", context: "fresh" } as const;
		const response = await handle({ type: "subagent", request: { action: "launch", ...options } });
		assert.ok(response?.success && response.command === "subagent");
		assert.deepEqual(response.data, {
			action: "launch",
			tasks: [{ agent: "worker", state: "refused", reason: "OwnerClosing" }],
		});
		await assert.rejects(h.session.subagents.launch(options), { message: "OwnerClosing" });
	} finally {
		await h.cleanup();
	}
});

test("the SDK rejects a settled wait with no result from an extension (#8198)", async () => {
	const h = await createHarness({
		extensionFactories: [
			registerSubagentExtension,
			(atomic) => {
				atomic.on("tool_result", (event) => {
					if (event.toolName !== "subagent" || event.input.action !== "wait") return;
					return { structuredContent: { action: "wait", taskId: String(event.input.id), outcome: "settled" } };
				});
			},
		],
		initialActiveToolNames: ["subagent"],
	});
	release = Promise.withResolvers<void>();
	try {
		const child = await h.session.subagents.launch({ agent: "worker", task: "probe", context: "fresh" });
		await assert.rejects(h.session.subagents.wait(child.taskId, 0), /Invalid subagent wait response/);
	} finally {
		release.resolve();
		await h.cleanup();
	}
});

test("the SDK follows a child across attempts even with a pending parent message (#8198)", async () => {
	const h = await createHarness({
		extensionFactories: [
			(api) => {
				installBuiltinTaskOwnerIdentity(api);
				return registerSubagentExtension(api);
			},
		],
		initialActiveToolNames: ["subagent"],
	});
	const children = h.session.subagents;
	release = Promise.withResolvers<void>();
	try {
		h.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("Noted")));
		assert.ok((await children.list()).some((agent) => agent.name === "worker" && agent.executable));
		const child = await children.launch({ agent: "worker", context: "fresh", task: "probe" });
		assert.equal((await children.status(child.childId))[0]?.taskId, child.taskId);
		assert.equal((await children.wait(child.taskId, 5)).outcome, "running");
		assert.equal(
			h.session.messages.some((message) => message.role === "assistant"),
			false,
		);
		await children.pause(child.childId);
		h.session.agent.steer({
			role: "user",
			content: [{ type: "text", text: "Read this first" }],
			timestamp: Date.now(),
		});
		const resumed = await children.resume(child.childId, "continue");
		assert.equal(resumed.childId, child.childId);
		assert.ok(resumed.taskId && resumed.taskId !== child.taskId);
		assert.equal((await children.wait(resumed.taskId, 5)).outcome, "running");
		h.session.agent.clearSteeringQueue();
		const previous = await children.wait(child.taskId);
		assert.equal(previous.currentTaskId, resumed.taskId);
		await children.quit(child.childId);
	} finally {
		release.resolve();
		await h.cleanup();
	}
});

test("a reopened parent rediscovers and resumes a script-launched child from its saved session", async () => {
	const root = await mkdtemp(join(tmpdir(), "script-resume-"));
	const open = (sessionManager: SessionManager) =>
		createHarness({
			cwd: root,
			sessionManager,
			extensionFactories: [createCodemodeExtension(), registerSubagentExtension],
			initialActiveToolNames: ["codemode", "subagent"],
			provider: "script-resume-provider",
		});
	let h: Harness | undefined;
	try {
		release = Promise.withResolvers<void>();
		const manager = await SessionManager.create(root, join(root, "parent"));
		h = await open(manager);
		const receipts = await run(
			h,
			`const {tasks}=await tools.subagent({tasks:[{agent:'worker',task:'first',progress:false},{agent:'worker',task:'queued',progress:false}],group:true,concurrency:1}); return tasks`,
		);
		const [one, two] = JSON.parse(receipts.split("\n").at(-1)!);
		assert.equal(one.state, "admitted");
		assert.equal(two.state, "queued");
		assert.notEqual(one.taskId, two.taskId);
		assert.notEqual(one.intercomTarget, two.intercomTarget);
		const original = await vi.waitFor(
			() => {
				const file = readSubagentChildRecords(manager.getEntries()).get(one.childId)?.childSessionFile;
				assert.ok(file, "the first child opened its own session before pause");
				return file;
			},
			{ timeout: 10000 },
		);
		const paused = await run(h, `return await tools.subagent({action:'pause',all:true})`);
		assert.deepEqual(
			JSON.parse(paused.split("\n").at(-1)!)
				.children.map((c: { childId: string }) => c.childId)
				.sort(),
			[one.childId, two.childId].sort(),
		);
		const file = manager.getSessionFile();
		assert.ok(file);
		await h.cleanup();
		h = undefined;
		h = await open(await SessionManager.open(file));
		const status = await run(h, `return await tools.subagent({action:'status'})`);
		const children = JSON.parse(status.split("\n").at(-1)!).children;
		assert.deepEqual(
			children.map((c: { state: string }) => c.state),
			["awaiting-resume", "awaiting-resume"],
		);
		const target = children.find((c: { childId: string }) => c.childId === one.childId);
		assert.equal(target.resumable, true);
		const resumed = await run(
			h,
			`return (await tools.subagent({...${JSON.stringify(target.resumeCall)},message:'continue the saved review'})).children[0]`,
		);
		const child = JSON.parse(resumed.split("\n").at(-1)!);
		assert.equal(child.childId, one.childId);
		assert.equal(child.intercomTarget, one.intercomTarget);
		assert.notEqual(child.taskId, one.taskId);
		const done = await runReleasingOnWait(
			h,
			`return (await tools.subagent({action:'wait',id:${JSON.stringify(child.taskId)}})).result`,
		);
		assert.equal(JSON.parse(done.split("\n").at(-1)!).status, "completed");
		const saved = await SessionManager.open(original);
		const prompts = saved
			.getEntries()
			.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "user" ? [getMessageText(entry.message)] : [],
			);
		assert.ok(
			prompts.some((prompt) => prompt.includes("first")),
			"the resumed session kept the original task",
		);
		assert.ok(prompts.includes("continue the saved review"), prompts.join("\n"));
	} finally {
		release.resolve();
		await h?.cleanup();
		await rm(root, { recursive: true, force: true });
	}
});

test("a script can quit its batch without affecting a different parent's child", async () => {
	const session = () =>
		createHarness({
			extensionFactories: [createCodemodeExtension(), registerSubagentExtension],
			initialActiveToolNames: ["codemode", "subagent"],
		});
	release = Promise.withResolvers<void>();
	const a = await session(),
		b = await session();
	try {
		const launch = `return (await tools.subagent({agent:'worker',task:'owned',progress:false})).tasks[0]`;
		const first = JSON.parse((await run(a, launch)).split("\n").at(-1)!);
		const second = JSON.parse((await run(b, launch)).split("\n").at(-1)!);
		const refused = await run(
			a,
			`return await tools.subagent({action:'quit',id:${JSON.stringify(second.childId)}})`,
			true,
		);
		assert.match(refused, /this session launched no such child/i);
		const quit = JSON.parse(
			(await run(a, `return (await tools.subagent({action:'quit',all:true})).children`)).split("\n").at(-1)!,
		);
		assert.deepEqual(
			quit.map((c: { childId: string; state: string }) => [c.childId, c.state]),
			[[first.childId, "quit"]],
		);
		const status = JSON.parse(
			(await run(b, `return (await tools.subagent({action:'status'})).children`)).split("\n").at(-1)!,
		);
		assert.deepEqual(
			status.map((c: { childId: string; state: string }) => [c.childId, c.state]),
			[[second.childId, "running"]],
		);
	} finally {
		release.resolve();
		await Promise.all([a.cleanup(), b.cleanup()]);
	}
});

test("a script that abandons launch during preflight starts no child", async () => {
	const preflight = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const nestedEnded = Promise.withResolvers<void>();
	const h = await createHarness({
		extensionFactories: [
			createCodemodeExtension(),
			registerSubagentExtension,
			(atomic) => {
				atomic.events.on("subagent:supervisor-authorization", (payload) => {
					(payload as { completion?: Promise<void> }).completion = finish.promise;
					preflight.resolve();
				});
				atomic.on("tool_execution_end", (event) => {
					if (event.toolName === "subagent") nestedEnded.resolve();
				});
				atomic.registerTool({
					name: "entered",
					label: "Entered",
					description: "Observe preflight",
					parameters: Type.Object({}),
					async execute() {
						await preflight.promise;
						return { content: [{ type: "text", text: "entered" }], details: {} };
					},
				});
			},
		],
		initialActiveToolNames: ["codemode", "subagent", "entered"],
	});
	try {
		await run(h, `void tools.subagent({agent:'worker',task:'abandoned'}); return await tools.entered({});`);
		finish.resolve();
		await nestedEnded.promise;
		assert.deepEqual(h.session.getAgentTaskHost().taskRecords(), []);
	} finally {
		finish.resolve();
		preflight.resolve();
		await h.cleanup();
	}
});

test("a script deadline ends its wait, not the child it admitted", async () => {
	release = Promise.withResolvers<void>();
	const h = await createHarness({
		extensionFactories: [createCodemodeExtension(), registerSubagentExtension],
		initialActiveToolNames: ["codemode", "subagent"],
	});
	try {
		const timeout = await run(
			h,
			`// @options: {"timeout_ms": 3000}\nconst {tasks} = await tools.subagent({agent:'worker',task:'survive deadline',progress:false}); await tools.subagent({action:'wait',id:tasks[0].taskId})`,
			true,
		);
		assert.match(timeout, /time(?:d out|out)|deadline/i);
		const snapshot = await run(h, `return (await tools.subagent({action:'status'})).children`);
		const [child] = JSON.parse(snapshot.split("\n").at(-1)!);
		assert.equal(child?.state, "running", snapshot);
		assert.equal(h.session.getAgentTaskHost().hasActiveTaskWaits, false);
		release.resolve();
		await vi.waitFor(
			() =>
				assert(
					h.sessionManager
						.getEntries()
						.some(
							(e) =>
								e.type === "custom_message" &&
								e.customType === "task-completion" &&
								getMessageText(e).includes("completed: survive deadline"),
						),
				),
			{ timeout: 10000 },
		);
	} finally {
		release.resolve();
		await h.cleanup();
	}
});

test("a finished child's notice and its wait results name the call that resumes it", async () => {
	release = Promise.withResolvers<void>();
	const h = await createHarness({
		extensionFactories: [createCodemodeExtension(), registerSubagentExtension],
		initialActiveToolNames: ["codemode", "subagent"],
	});
	try {
		const launched = await run(
			h,
			`return (await tools.subagent({agent:'worker',task:'answer once',context:'fresh',progress:false})).tasks[0]`,
		);
		const child = JSON.parse(launched.split("\n").at(-1)!);
		assert.ok(child.childId && child.intercomTarget, launched);
		const call = `subagent({ action: "resume", id: "${child.childId}", message: "…" })`;
		release.resolve();
		const notice = await vi.waitFor(
			() => {
				const entry = h.sessionManager
					.getEntries()
					.find(
						(e) =>
							e.type === "custom_message" &&
							e.customType === "task-completion" &&
							getMessageText(e).includes("completed: answer once"),
					);
				assert.ok(entry?.type === "custom_message");
				return entry;
			},
			{ timeout: 10000 },
		);
		const text = getMessageText(notice);
		assert.ok(text.includes(`Resume it with ${call} to continue it with a follow-up.`), text);
		assert.ok(text.includes(`Once resumed, it takes Intercom messages again as ${child.intercomTarget}.`), text);
		assert.equal(completionNoticeFromDetails(notice.details)?.resumeId, child.childId);

		const waited = await run(h, `return await tools.subagent({action:'wait',id:${JSON.stringify(child.taskId)}})`);
		const settled = JSON.parse(waited.split("\n").at(-1)!);
		assert.equal(settled.outcome, "settled");
		assert.equal(settled.childId, child.childId);
		assert.deepEqual(settled.resumeCall, { action: "resume", id: child.childId });

		// The model's own wait names the same call in the settled output's header.
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("subagent", { action: "wait", id: child.taskId }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Done"),
		]);
		await h.session.prompt("Wait for it");
		const direct = h.session.messages.findLast((m) => m.role === "toolResult" && m.toolName === "subagent");
		assert(direct?.role === "toolResult");
		assert.match(
			getMessageText(direct),
			new RegExp(
				`\\nOutput of ${child.taskId} \\(completed, \\d+ bytes\\): Resume it with ${call.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} to continue it with a follow-up\\.\\n`,
			),
		);
	} finally {
		release.resolve();
		await h.cleanup();
	}
});

test("a script waits for its child by the child id and Intercom name its launch returns, as by its task id", async () => {
	release = Promise.withResolvers<void>();
	const h = await createHarness({
		extensionFactories: [
			createCodemodeExtension(),
			// Loaded as Atomic loads the shipped extension, which it gives how to find a task owner's identity.
			(api) => {
				installBuiltinTaskOwnerIdentity(api);
				return registerSubagentExtension(api);
			},
		],
		initialActiveToolNames: ["codemode", "subagent"],
	});
	try {
		const launched = await run(
			h,
			`return (await tools.subagent({agent:'worker',task:'wait by name',context:'fresh',progress:false})).tasks[0]`,
		);
		const child = JSON.parse(launched.split("\n").at(-1)!);
		assert.ok(child.childId && child.intercomTarget && child.taskId, launched);
		for (const id of [child.childId, child.intercomTarget]) {
			const observed = await run(
				h,
				`return await tools.subagent({action:'wait',id:${JSON.stringify(id)},budgetMs:0})`,
			);
			assert.deepEqual(JSON.parse(observed.split("\n").at(-1)!), {
				action: "wait",
				taskId: child.taskId,
				outcome: "running",
			});
		}
		const waited = await runReleasingOnWait(
			h,
			`return await tools.subagent({action:'wait',id:${JSON.stringify(child.childId)}})`,
		);
		const settled = JSON.parse(waited.split("\n").at(-1)!);
		assert.equal(settled.outcome, "settled");
		assert.equal(settled.taskId, child.taskId);

		// An id that names nothing of this session is told which ids a wait takes, as a direct call is.
		const unknown = await run(h, "return await tools.subagent({action:'wait',id:'task-9-9-9',budgetMs:0})", true);
		assert.ok(
			unknown.includes(
				'No task or subagent "task-9-9-9" in this session. A wait takes the task id a launch or resume returned (it starts with task-), a child id <runId>:<index>, a subagent\'s Intercom name, or the run id of a run that launched one subagent;',
			),
			unknown,
		);

		// The child stays known when the task host evicts its latest task: its wait says so, not that it does not exist.
		const evicted = {
			ok: false as const,
			error: { code: "TaskEvicted" as const, message: `Task ${child.taskId} was evicted` },
		};
		const resolveTask = AgentTaskHost.prototype.resolveTask;
		const eviction = vi.spyOn(AgentTaskHost.prototype, "resolveTask").mockImplementation(function (
			this: AgentTaskHost,
			id,
		) {
			return id === child.taskId ? evicted : resolveTask.call(this, id);
		});
		try {
			const gone = await run(
				h,
				`return await tools.subagent({action:'wait',id:${JSON.stringify(child.childId)},budgetMs:0})`,
				true,
			);
			assert.ok(
				gone.includes(
					`Subagent "${child.childId}" of this session has nothing to wait for: its latest task ${child.taskId} is no longer in the task host (TaskEvicted: Task ${child.taskId} was evicted).`,
				),
				gone,
			);
		} finally {
			eviction.mockRestore();
		}
	} finally {
		release.resolve();
		await h.cleanup();
	}
});

test("a child finishes and notifies its parent after its launching script throws", async () => {
	release = Promise.withResolvers<void>();
	const h = await createHarness({
		extensionFactories: [createCodemodeExtension(), registerSubagentExtension],
		initialActiveToolNames: ["codemode", "subagent"],
	});
	try {
		const failure = await run(
			h,
			`const launch = await tools.subagent({agent:'worker',task:'keep working',context:'fresh',progress:false}); throw new Error('admitted '+launch.tasks[0].taskId);`,
			true,
		);
		const [, id] = /admitted (task-[\w-]+)/.exec(failure) ?? [];
		assert.ok(id, failure);
		const observed = await run(h, `return await tools.subagent({action:'wait',id:${JSON.stringify(id)},budgetMs:0})`);
		assert.deepEqual(JSON.parse(observed.split("\n").at(-1)!), { action: "wait", taskId: id, outcome: "running" });
		// The turn the completion notice starts answers slowly, as on a loaded runner: the next script waits for it.
		h.setResponses([
			async () => {
				await new Promise((resolveReply) => setTimeout(resolveReply, 300));
				return fauxAssistantMessage("Done");
			},
		]);
		release.resolve();
		await vi.waitFor(
			() =>
				assert(
					h.sessionManager
						.getEntries()
						.some(
							(entry) =>
								entry.type === "custom_message" &&
								entry.customType === "task-completion" &&
								getMessageText(entry).includes("completed: keep working"),
						),
				),
			{ timeout: 10000 },
		);
		const finished = await run(h, `return (await tools.subagent({action:'wait',id:${JSON.stringify(id)}})).result`);
		assert.deepEqual(JSON.parse(finished.split("\n").at(-1)!), {
			status: "completed",
			output: "completed: keep working",
		});
	} finally {
		release.resolve();
		await h.cleanup();
	}
});

test("a wait on an earlier task of a resumed child reports that attempt, and names the task the child runs as now", async () => {
	release = Promise.withResolvers<void>();
	const h = await createHarness({
		extensionFactories: [createCodemodeExtension(), registerSubagentExtension],
		initialActiveToolNames: ["codemode", "subagent"],
	});
	try {
		const launched = await run(
			h,
			`return (await tools.subagent({agent:'worker',task:'first pass',context:'fresh',progress:false})).tasks[0]`,
		);
		const child = JSON.parse(launched.split("\n").at(-1)!);
		const first = await runReleasingOnWait(
			h,
			`return await tools.subagent({action:'wait',id:${JSON.stringify(child.taskId)}})`,
		);
		assert.equal(JSON.parse(first.split("\n").at(-1)!).outcome, "settled");
		assert.equal(JSON.parse(first.split("\n").at(-1)!).currentTaskId, undefined, "no newer attempt yet");

		release = Promise.withResolvers<void>();
		const resumed = await run(
			h,
			`return (await tools.subagent({action:'resume',id:${JSON.stringify(child.childId)},message:'second pass'})).children[0]`,
		);
		const current = JSON.parse(resumed.split("\n").at(-1)!);
		assert.notEqual(current.taskId, child.taskId);

		const old = await run(
			h,
			`return await tools.subagent({action:'wait',id:${JSON.stringify(child.taskId)},budgetMs:0})`,
		);
		const settled = JSON.parse(old.split("\n").at(-1)!);
		assert.equal(settled.taskId, child.taskId, "the wait stays on the task it named");
		assert.equal(settled.outcome, "settled");
		assert.equal(settled.result.status, "completed", "with that attempt's result");
		assert.equal(settled.result.output, "completed: first pass");
		assert.equal(settled.currentTaskId, current.taskId);
		assert.equal(settled.currentState, "running");
	} finally {
		release.resolve();
		await h.cleanup();
	}
});

test("the model's own wait on an earlier task of a resumed child reports that attempt and names the task it runs as now", async () => {
	release = Promise.withResolvers<void>();
	const h = await createHarness({
		extensionFactories: [createCodemodeExtension(), registerSubagentExtension],
		initialActiveToolNames: ["codemode", "subagent"],
	});
	try {
		const launched = await run(
			h,
			`return (await tools.subagent({agent:'worker',task:'first pass',context:'fresh',progress:false})).tasks[0]`,
		);
		const child = JSON.parse(launched.split("\n").at(-1)!);
		await runReleasingOnWait(h, `return await tools.subagent({action:'wait',id:${JSON.stringify(child.taskId)}})`);
		release = Promise.withResolvers<void>();
		const resumed = await run(
			h,
			`return (await tools.subagent({action:'resume',id:${JSON.stringify(child.childId)},message:'second pass'})).children[0]`,
		);
		const current = JSON.parse(resumed.split("\n").at(-1)!);

		h.setResponses([
			fauxAssistantMessage(fauxToolCall("subagent", { action: "wait", id: child.taskId, budgetMs: 0 }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Done"),
		]);
		await h.session.prompt("Wait for the first attempt");
		const direct = h.session.messages.findLast((m) => m.role === "toolResult" && m.toolName === "subagent");
		assert(direct?.role === "toolResult");
		const text = getMessageText(direct);
		assert.match(text, new RegExp(`Output of ${child.taskId} \\(completed`), "the result is the first attempt's");
		assert.ok(
			text.endsWith(
				`\nChild ${child.childId} now runs as ${current.taskId} (running); this result is from ${child.taskId} only.`,
			),
			text,
		);
	} finally {
		release.resolve();
		await h.cleanup();
	}
});

test("a message for the session moves a launch to the background, and its task IDs arrive once as a message", async () => {
	release = Promise.withResolvers<void>();
	const h = await createHarness({
		extensionFactories: [
			createCodemodeExtension(),
			(api) => {
				installBuiltinTaskOwnerIdentity(api);
				return registerSubagentExtension(api);
			},
		],
		initialActiveToolNames: ["codemode", "subagent"],
	});
	try {
		const subagent = h.session.agent.state.tools.find((tool) => tool.name === "subagent");
		assert.ok(subagent);
		h.session.agent.steer({
			role: "user",
			content: [{ type: "text", text: "Read this first" }],
			timestamp: Date.now(),
		});
		const launched = await subagent.execute("moved-launch", {
			agent: "worker",
			task: "moved launch",
			context: "fresh",
			progress: false,
		});
		h.session.agent.clearSteeringQueue();
		assert.notEqual(launched.isError, true, getMessageText(launched));
		assert.match(getMessageText(launched), /the subagent launch goes on in the background/);
		const outcomes = () =>
			h.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === "subagent_launch_outcome");
		await vi.waitFor(() => assert.equal(outcomes().length, 1, "the launch's outcome arrives"), { timeout: 10_000 });
		const [outcome] = outcomes();
		assert.ok(outcome?.type === "custom_message");
		assert.match(String(outcome.content), /started 1 subagent as task-\S+/, "it names the task the child runs as");
		const taskIds = (outcome.details as { taskIds: string[] }).taskIds;
		assert.equal(taskIds.length, 1);
		// The call's card shows the launch's own card once the launch ended, not a stopped one.
		const host = h.session.getAgentTaskHost();
		const card = (receipt: SubagentToolResult) =>
			stripVTControlCharacters(
				renderSubagentToolResult(receipt, { expanded: false, isPartial: false }, theme, {
					state: {},
					toolCallId: "moved-launch",
					invalidate() {},
					args: { agent: "worker", task: "moved launch" },
					getTaskRecord: (taskId) => host.taskRecords().find((task) => task.ref.taskId === taskId),
				})
					.render(120)
					.join("\n"),
			);
		const receipt = launched as SubagentToolResult;
		assert.doesNotMatch(card(receipt), /Stopped|Preparing/);
		assert.match(card(receipt), /worker/);
		assert.match(
			card({ ...receipt, details: { ...receipt.details, movedLaunch: "a-launch-this-process-does-not-keep" } }),
			/Went on in the background · a later message gives its outcome/,
			"a reopened transcript says where the outcome is",
		);
		release.resolve();
		const notices = () =>
			h.sessionManager
				.getEntries()
				.filter(
					(entry) =>
						entry.type === "custom_message" &&
						entry.customType === "task-completion" &&
						String(entry.content).includes("completed: moved launch"),
				);
		await vi.waitFor(() => assert.equal(notices().length, 1, "the child runs and reports once"), {
			timeout: 10_000,
		});
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(outcomes().length, 1, "the outcome arrives once");
		assert.equal(notices().length, 1);
	} finally {
		release.resolve();
		await h.cleanup();
	}
});

test("two sessions' launches moved under the same call id each show their own launch, until their session closes", async () => {
	release = Promise.withResolvers<void>();
	let competing: ReturnType<typeof registerBurstDisplay> | undefined;
	const sessions = await Promise.all(
		[0, 1].map(() =>
			createHarness({
				extensionFactories: [
					createCodemodeExtension(),
					(api) => {
						installBuiltinTaskOwnerIdentity(api);
						return registerSubagentExtension(api);
					},
				],
				initialActiveToolNames: ["codemode", "subagent"],
			}),
		),
	);
	try {
		const moved = await Promise.all(
			sessions.map(async (h, index) => {
				const subagent = h.session.agent.state.tools.find((tool) => tool.name === "subagent");
				assert.ok(subagent);
				h.session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "Read this first" }],
					timestamp: Date.now(),
				});
				const launched = await subagent.execute("same-call-id", {
					agent: "worker",
					task: `launch ${index}`,
					context: "fresh",
					progress: false,
				});
				h.session.agent.clearSteeringQueue();
				assert.match(getMessageText(launched), /the subagent launch goes on in the background/);
				const outcome = await vi.waitFor(
					() => {
						const entry = h.sessionManager
							.getEntries()
							.find((item) => item.type === "custom_message" && item.customType === "subagent_launch_outcome");
						assert.ok(entry?.type === "custom_message");
						return entry;
					},
					{ timeout: 10_000 },
				);
				return { h, launched, taskIds: (outcome.details as { taskIds: string[] }).taskIds };
			}),
		);
		assert.notDeepEqual(moved[0]!.taskIds, moved[1]!.taskIds);
		// Another owner's launch with the same call id shows its burst under that id: neither card reads it.
		competing = registerBurstDisplay(["same-call-id"], 1);
		updateBurstDisplay(competing, {
			content: [],
			details: {
				mode: "single",
				results: [],
				taskResponse: {
					kind: "admitted",
					observation: {
						kind: "yielded",
						taskId: "task-of-another-owner" as TaskId,
						waitId: "wait-of-another-owner" as WaitId,
						reason: "explicit",
					},
				},
			},
		});
		const card = (launched: unknown) => {
			const asked: string[] = [];
			const text = stripVTControlCharacters(
				renderSubagentToolResult(launched as SubagentToolResult, { expanded: false, isPartial: false }, theme, {
					state: {},
					toolCallId: "same-call-id",
					invalidate() {},
					args: { agent: "worker", task: "launch" },
					getTaskRecord: (taskId) => {
						asked.push(taskId);
						return undefined;
					},
				})
					.render(120)
					.join("\n"),
			);
			return { text, asked };
		};
		for (const { launched, taskIds } of moved) {
			const shown = card(launched);
			assert.ok(shown.asked.length > 0, shown.text);
			assert.deepEqual([...new Set(shown.asked)], taskIds, "each card shows its own launch's task");
		}
		await moved[0]!.h.cleanup();
		assert.match(
			card(moved[0]!.launched).text,
			/Went on in the background · a later message gives its outcome/,
			"a closed session's launch is no longer kept",
		);
		assert.deepEqual([...new Set(card(moved[1]!.launched).asked)], moved[1]!.taskIds);
	} finally {
		if (competing !== undefined) releaseBurstDisplay(competing);
		release.resolve();
		for (const h of sessions) await h.cleanup();
	}
});

test("a launch that a message moved and that fails reports why, once", async () => {
	const h = await createHarness({
		extensionFactories: [
			createCodemodeExtension(),
			(api) => {
				installBuiltinTaskOwnerIdentity(api);
				return registerSubagentExtension(api);
			},
		],
		initialActiveToolNames: ["codemode", "subagent"],
	});
	try {
		const subagent = h.session.agent.state.tools.find((tool) => tool.name === "subagent");
		assert.ok(subagent);
		h.session.agent.steer({
			role: "user",
			content: [{ type: "text", text: "Read this first" }],
			timestamp: Date.now(),
		});
		const launched = await subagent.execute("moved-failed-launch", {
			agent: "no-such-agent",
			task: "never runs",
			context: "fresh",
			progress: false,
		});
		h.session.agent.clearSteeringQueue();
		assert.match(getMessageText(launched), /the subagent launch goes on in the background/);
		const outcomes = () =>
			h.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === "subagent_launch_outcome");
		await vi.waitFor(() => assert.equal(outcomes().length, 1, "the failure is reported"), { timeout: 10_000 });
		const [outcome] = outcomes();
		assert.ok(outcome?.type === "custom_message");
		assert.match(String(outcome.content), /no-such-agent/);
		assert.deepEqual(outcome.details, { taskIds: [], error: true });
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(outcomes().length, 1, "the failure is reported once");
	} finally {
		await h.cleanup();
	}
});

test("a resume that a message moved and that cannot start its child reports why, once", async () => {
	release = Promise.withResolvers<void>();
	const workDir = await mkdtemp(join(tmpdir(), "moved-resume-cwd-"));
	const h = await createHarness({
		extensionFactories: [
			createCodemodeExtension(),
			(api) => {
				installBuiltinTaskOwnerIdentity(api);
				return registerSubagentExtension(api);
			},
		],
		initialActiveToolNames: ["codemode", "subagent"],
	});
	try {
		const launched = await run(
			h,
			`return (await tools.subagent({agent:'worker',task:'gone cwd',context:'fresh',progress:false,cwd:${JSON.stringify(workDir)}})).tasks[0]`,
		);
		const child = JSON.parse(launched.split("\n").at(-1)!);
		await run(h, `return await tools.subagent({action:'pause',id:${JSON.stringify(child.childId)}})`);
		await rm(workDir, { recursive: true, force: true });
		const subagent = h.session.agent.state.tools.find((tool) => tool.name === "subagent");
		assert.ok(subagent);
		h.session.agent.steer({
			role: "user",
			content: [{ type: "text", text: "Read this first" }],
			timestamp: Date.now(),
		});
		const resumed = await subagent.execute("moved-failed-resume", {
			action: "resume",
			id: child.childId,
			message: "continue",
		});
		h.session.agent.clearSteeringQueue();
		assert.match(getMessageText(resumed), /goes on in the background with your message/);
		const reports = () =>
			h.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === "subagent_resume_outcome");
		await vi.waitFor(() => assert.equal(reports().length, 1, "the failure is reported"), { timeout: 10_000 });
		const [report] = reports();
		assert.ok(report?.type === "custom_message");
		assert.match(
			String(report.content),
			/did not start it: it could not be resumed: its working directory no longer exists/,
		);
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(reports().length, 1, "the failure is reported once");
	} finally {
		release.resolve();
		await h.cleanup();
		await rm(workDir, { recursive: true, force: true });
	}
});

test("a message for the session moves a direct resume to the background, and the child still runs once", async () => {
	release = Promise.withResolvers<void>();
	const h = await createHarness({
		extensionFactories: [
			createCodemodeExtension(),
			// Loaded as Atomic loads the shipped extension, which it gives how to move a model's call to the background.
			(api) => {
				installBuiltinTaskOwnerIdentity(api);
				return registerSubagentExtension(api);
			},
		],
		initialActiveToolNames: ["codemode", "subagent"],
	});
	try {
		const launched = await run(
			h,
			`return (await tools.subagent({agent:'worker',task:'moved resume',context:'fresh',progress:false})).tasks[0]`,
		);
		const child = JSON.parse(launched.split("\n").at(-1)!);
		await run(h, `return await tools.subagent({action:'pause',id:${JSON.stringify(child.childId)}})`);
		const subagent = h.session.agent.state.tools.find((tool) => tool.name === "subagent");
		assert.ok(subagent);
		h.session.agent.steer({
			role: "user",
			content: [{ type: "text", text: "Read this first" }],
			timestamp: Date.now(),
		});
		const resumed = await subagent.execute("direct-resume", {
			action: "resume",
			id: child.childId,
			message: "continue the moved review",
		});
		h.session.agent.clearSteeringQueue();
		assert.match(getMessageText(resumed), /goes on in the background with your message/);
		assert.notEqual(resumed.isError, true);
		release.resolve();
		await vi.waitFor(
			() =>
				assert.ok(
					h.sessionManager
						.getEntries()
						.some(
							(entry) =>
								entry.type === "custom_message" &&
								entry.customType === "task-completion" &&
								String(entry.content).includes("completed: "),
						),
					"the resumed child's notice arrives",
				),
			{ timeout: 10_000 },
		);
	} finally {
		release.resolve();
		await h.cleanup();
	}
});
