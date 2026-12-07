import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@bastani/atomic";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { afterEach, test, vi } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { createCodemodeExtension } from "../../packages/coding-agent/src/extensions/codemode/index.js";
import { createHarness, getMessageText, type Harness } from "../../packages/coding-agent/test/suite/harness.js";
import registerSubagentExtension from "../../packages/subagents/src/extension/index.js";
import {
	isLiveOwnerlessChild,
	runOwnerlessChild,
	stopOwnerlessChild,
	takeStoppedQueuedOwnerlessChild,
} from "../../packages/subagents/src/runs/foreground/ownerless-children.js";
import { createSubagentChildRecordSink } from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import { subagentScriptChildren } from "../../packages/subagents/src/runs/foreground/subagent-run-control.js";

// The child's start is held at "opening its session" until `opened` resolves, and its model turn until `finish`
// resolves. Admission, owner records, status and session storage run normally.
let opened = Promise.withResolvers<void>();
let finish = Promise.withResolvers<void>();
vi.mock("../../packages/subagents/src/runs/foreground/execution.js", async (original) => {
	const api = await original<typeof import("../../packages/subagents/src/runs/foreground/execution.js")>();
	const runSync: typeof api.runSync = async (cwd, agents, agent, task, options) => {
		await opened.promise;
		return api.runSync(cwd, agents, agent, task, {
			...options,
			testSession: { promptGate: finish.promise, output: `completed: ${task}` },
		});
	};
	return { ...api, runSync };
});

const roots: string[] = [];
const harnesses: Harness[] = [];
afterEach(async () => {
	opened.resolve();
	finish.resolve();
	await Promise.all(harnesses.splice(0).map((h) => h.cleanup()));
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function open(sessionManager: SessionManager, root: string) {
	const h = await createHarness({
		cwd: root,
		sessionManager,
		extensionFactories: [createCodemodeExtension(), registerSubagentExtension],
		initialActiveToolNames: ["codemode", "subagent"],
		provider: "child-status-provider",
	});
	harnesses.push(h);
	return h;
}

async function call(h: Harness, name: "codemode" | "subagent", args: Parameters<typeof fauxToolCall>[1]) {
	h.setResponses([
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" }),
		fauxAssistantMessage("Done"),
	]);
	await h.session.prompt(`Call ${name}`);
	const message = h.session.messages.findLast((m) => m.role === "toolResult" && m.toolName === name);
	assert(message?.role === "toolResult");
	return { text: getMessageText(message), isError: message.isError === true };
}

/** Launch one worker in the named group from a script, whose receipt has carried childId and taskId all along. */
async function launch(h: Harness) {
	const { text } = await call(h, "codemode", {
		code: `return (await tools.subagent({agent:'worker',task:'stand',group:'stand-team',context:'fresh',progress:false})).tasks[0]`,
	});
	const child = JSON.parse(text.split("\n").at(-1)!);
	assert.ok(child.childId && child.taskId && child.intercomTarget, text);
	return child as { childId: string; taskId: string; intercomTarget: string };
}

/** Both status surfaces for one child id: the direct tool's text and a script's `children[0]`. */
async function statusOf(h: Harness, childId: string) {
	const direct = await call(h, "subagent", { action: "status", id: childId });
	assert.equal(direct.isError, false, direct.text);
	const script = await call(h, "codemode", {
		code: `return await tools.subagent({action:'status',id:${JSON.stringify(childId)}})`,
	});
	assert.equal(script.isError, false, script.text);
	const [child] = JSON.parse(script.text.split("\n").at(-1)!).children;
	return { direct: direct.text, script: child };
}

async function session() {
	const root = await mkdtemp(join(tmpdir(), "child-status-"));
	roots.push(root);
	const manager = await SessionManager.create(root, join(root, "parent"));
	return { root, manager };
}

test("status by child id says a child that has not run its first turn is starting, with its task and group", async () => {
	opened = Promise.withResolvers<void>();
	finish = Promise.withResolvers<void>();
	const { root, manager } = await session();
	const h = await open(manager, root);
	const child = await launch(h);

	const { direct, script } = await statusOf(h, child.childId);
	assert.ok(
		direct.includes(
			`- childId ${child.childId} (worker, starting) · taskId ${child.taskId} · intercomTarget ${child.intercomTarget} · intercomGroup stand-team`,
		),
		direct,
	);
	assert.deepEqual([script.state, script.taskId, script.intercomGroup], ["starting", child.taskId, "stand-team"]);
});

test("status by child id names the task a running child runs as, with its group", async () => {
	opened = Promise.withResolvers<void>();
	finish = Promise.withResolvers<void>();
	const { root, manager } = await session();
	const h = await open(manager, root);
	const child = await launch(h);
	opened.resolve();
	await vi.waitFor(async () => assert.equal((await statusOf(h, child.childId)).script.state, "running"), {
		timeout: 10000,
	});

	const { direct, script } = await statusOf(h, child.childId);
	assert.ok(
		direct.includes(
			`- childId ${child.childId} (worker, running) · taskId ${child.taskId} · intercomTarget ${child.intercomTarget} · intercomGroup stand-team`,
		),
		direct,
	);
	assert.deepEqual([script.state, script.taskId, script.intercomGroup], ["running", child.taskId, "stand-team"]);
});

test("status by child id after the session reopens says a finished child completed and how to resume it", async () => {
	opened = Promise.withResolvers<void>();
	finish = Promise.withResolvers<void>();
	const { root, manager } = await session();
	const first = await open(manager, root);
	const child = await launch(first);
	opened.resolve();
	finish.resolve();
	await vi.waitFor(
		() =>
			assert.ok(
				manager
					.getEntries()
					.some(
						(entry) =>
							entry.type === "custom_message" &&
							entry.customType === "task-completion" &&
							getMessageText(entry).includes("completed: stand"),
					),
			),
		{ timeout: 10000 },
	);
	const file = manager.getSessionFile();
	assert.ok(file);
	await harnesses.splice(harnesses.indexOf(first), 1)[0]!.cleanup();

	const reopened = await open(await SessionManager.open(file), root);
	const { direct, script } = await statusOf(reopened, child.childId);
	assert.ok(
		direct.includes(
			`- childId ${child.childId} (worker, completed) · taskId ${child.taskId} · intercomTarget ${child.intercomTarget} · intercomGroup stand-team · resume it with { action: "resume", id: "${child.childId}", message? }`,
		),
		direct,
	);
	assert.deepEqual(
		[script.state, script.taskId, script.intercomGroup, script.resumeCall],
		["completed", child.taskId, "stand-team", { action: "resume", id: child.childId }],
	);
});

test("a subagent run without a task host is starting while it waits for its run's slot", async () => {
	const dir = await mkdtemp(join(tmpdir(), "ownerless-status-"));
	roots.push(dir);
	const owner = SessionManager.inMemory(dir);
	const runId = "0a0a0a0a";
	// Its run's only slot is taken: nothing it launches is dispatched here.
	const waiting: Array<() => Promise<void>> = [];
	const schedule = Object.assign((dispatch: () => Promise<void>) => void waiting.push(dispatch), { limit: 1 });
	const atomic = {
		events: { on: () => () => {}, emit() {} },
		appendEntry: async (customType: string, data: unknown) => void (await owner.appendCustomEntry(customType, data)),
		getSessionName: () => "owner",
	} as unknown as ExtensionAPI;
	const ctx = {
		sessionManager: owner,
		cwd: dir,
		hasUI: false,
		ui: {},
		modelRegistry: { getAll: () => [], getAvailable: () => [], find: () => undefined },
	} as unknown as ExtensionContext;
	const recordChild = createSubagentChildRecordSink(atomic, ctx);
	const launched = runOwnerlessChild({
		agent: "worker",
		agentSource: "project",
		task: "the task",
		cwd: dir,
		options: { runId, index: 0, cwd: dir, sessionDir: dir },
		recordChild,
		schedule,
		runSync: async () => {
			throw new Error("no child runs here");
		},
	});
	try {
		await recordChild.flushed?.();
		const [child] = await subagentScriptChildren(ctx, `${runId}:0`);
		assert.equal(child?.state, "starting", JSON.stringify(child));
	} finally {
		if (isLiveOwnerlessChild(launched.launchId)) await stopOwnerlessChild(launched.launchId, "paused");
		for (const dispatch of waiting) await dispatch().catch(() => undefined);
		takeStoppedQueuedOwnerlessChild(launched.launchId);
		await recordChild.flushed?.();
	}
});
