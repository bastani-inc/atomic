import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, test, vi } from "vitest";
import { inheritChildSessionOptionsWithDefaults } from "../../packages/coding-agent/src/core/child-session-options.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { executeSupervisedCommand } from "../../packages/coding-agent/src/core/tools/bash-pty-native.js";
import { shellGate } from "../../packages/coding-agent/test/helpers/shell-gate.js";
import { bindSubagentChildOwner } from "../../packages/subagents/src/runs/foreground/subagent-child-owner.js";
import {
	createSubagentChildRecordSink,
	readSubagentChildRecords,
} from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import { controlSubagentChildren } from "../../packages/subagents/src/runs/foreground/subagent-run-control.js";
import { createExecutionScheduler } from "../../packages/subagents/src/runs/shared/parallel-utils.js";
import { harness, ORIGINAL_TASK, runCleanups, settled } from "./subagents-run-control-helpers.js";

afterEach(runCleanups);

test("a sibling holding the only batch slot can resume a completed child by exact ID (#8196)", async () => {
	const owner = harness();
	const caller = harness();
	const sessionManager = await SessionManager.create(owner.sessionManager.getSessionStore(), owner.cwd);
	const ctx = { ...caller.ctx, cwd: owner.cwd, sessionManager };
	const pi = {
		...caller.deps.pi,
		appendEntry: async <T>(type: string, data?: T) => {
			await sessionManager.appendCustomEntry(type, data);
		},
	};
	const runId = randomUUID();
	const id = `${runId}:0`;
	const schedule = createExecutionScheduler(1);
	const finish = Promise.withResolvers<void>();
	owner.finishOn.set(ORIGINAL_TASK, finish);
	const first = await owner.admit(runId, schedule);
	finish.resolve();
	await settled(owner, first);
	await owner.waitForLatest(id, (child) => child.terminalStatus === "ok");
	owner.finishOn.clear();
	await owner.admit(runId, schedule, { index: 1, sessionManager, intercomSessionName: "sibling" });
	const sibling = await owner.waitForLatest(`${runId}:1`, (child) => child.launchLeafId !== undefined);
	assert.equal(sibling.childSessionId, sessionManager.getSessionId());
	const unbindOwner = bindSubagentChildOwner(owner.deps.pi, owner.ctx);
	const unbindCaller = bindSubagentChildOwner(pi, ctx);
	try {
		const result = await controlSubagentChildren({ ...caller.deps, pi }, ctx, {
			action: "resume",
			id,
			message: "Continue",
		});
		assert.ok(!result.isError, JSON.stringify(result.content));
		await vi.waitFor(() => {
			assert.equal(caller.runs[0]?.task, "Continue");
			assert.equal(readSubagentChildRecords(sessionManager.getEntries()).get(id)?.terminalStatus, "ok");
		});
		assert.equal(owner.latest(sibling.childId)?.state, "running");
	} finally {
		unbindCaller();
		unbindOwner();
	}
});

const roles = [{ tools: ["read", "bash"] }, { tools: ["re*"] }, { tools: ["-write", "+bash"] }];

test.each(roles)("transfer and resume cap $tools and MCP selectors at launch tools (#8196)", async ({ tools }) => {
	const owner = harness();
	const caller = harness();
	const sessionManager = await SessionManager.create(owner.sessionManager.getSessionStore(), owner.cwd);
	const mcpTools = [
		{ server: "docs", tool: "read", name: "mcp__docs__read", deferred: false },
		{ server: "docs", tool: "write", name: "mcp__docs__write", deferred: false },
	];
	const enabled = ["read", "rename", "write", "bash"];
	const parent = { cwd: owner.cwd, tools: enabled };
	const ctx: typeof caller.ctx = {
		...caller.ctx,
		cwd: owner.cwd,
		sessionManager,
		getChildSessionOptions: (options) => ({
			...inheritChildSessionOptionsWithDefaults(parent, options, enabled, ["read", "write"]),
			parentToolPolicy: { inherit: false, mcpTools },
		}),
	};
	const pi = {
		...caller.deps.pi,
		appendEntry: async <T>(type: string, data?: T) => {
			await sessionManager.appendCustomEntry(type, data);
		},
	};
	const unbindOwner = bindSubagentChildOwner(owner.deps.pi, owner.ctx);
	const unbindCaller = bindSubagentChildOwner(pi, ctx);
	try {
		const { record } = await owner.launch(randomUUID());
		const id = record.childId;
		await owner.call({ action: "quit", id });
		const stopped = await owner.waitForLatest(id, (child) => child.terminalStatus === "quit");
		const sink = createSubagentChildRecordSink(owner.deps.pi, owner.ctx);
		sink.record({ ...stopped, launchTools: ["read", "review", "write", "mcp__docs__read"] });
		assert.ok(sink.flushed);
		await sink.flushed();
		for (const [selector, expected] of [
			["docs", ["read", "mcp__docs__read"]],
			["docs/write", []],
		] as const) {
			caller.agents = caller.agents.map((agent) => ({
				...agent,
				tools,
				mcpDirectTools: [selector],
			}));
			const result = await controlSubagentChildren({ ...caller.deps, pi }, ctx, {
				action: "resume",
				id,
				message: selector,
			});
			assert.ok(!result.isError, JSON.stringify(result.content));
			await vi.waitFor(() => {
				assert.equal(caller.runs.at(-1)?.task, selector);
				assert.equal(readSubagentChildRecords(sessionManager.getEntries()).get(id)?.terminalStatus, "ok");
			});
			const agent = caller.runs.at(-1)?.agent;
			assert.deepEqual(agent?.mcpDirectTools, []);
			assert.deepEqual(agent?.tools, expected);
		}
	} finally {
		unbindCaller();
		unbindOwner();
	}
});

test("a child's outstanding shell blocks its transfer but a sibling's does not (#8196)", async () => {
	const owner = harness();
	const caller = harness();
	const sessionManager = await SessionManager.create(owner.sessionManager.getSessionStore(), owner.cwd);
	const ctx = { ...caller.ctx, cwd: owner.cwd, sessionManager };
	const pi = {
		...caller.deps.pi,
		appendEntry: async <T>(type: string, data?: T) => {
			await sessionManager.appendCustomEntry(type, data);
		},
	};
	const unbindOwner = bindSubagentChildOwner(owner.deps.pi, owner.ctx);
	const unbindCaller = bindSubagentChildOwner(pi, ctx);
	const startShell = async (launchedBy: string) => {
		const gate = shellGate("bash");
		const result = await executeSupervisedCommand(
			gate.command,
			owner.cwd,
			{
				taskOwner: { ...owner.host.ownerBinding, launchedBy },
				onData() {},
				wait: { kind: "background" },
			},
			false,
		);
		assert.equal(result.observation?.kind, "yielded");
		return { gate, taskId: result.observation.taskId };
	};
	try {
		const { record } = await owner.launch(randomUUID());
		const id = record.childId;
		assert.ok(record.childSessionId);
		const shell = await startShell(record.childSessionId);
		await owner.call({ action: "quit", id });
		await owner.waitForLatest(id, (child) => child.terminalStatus === "quit");
		const resume = () =>
			controlSubagentChildren({ ...caller.deps, pi }, ctx, { action: "resume", id, message: "Continue" });
		assert.equal((await resume()).isError, true);
		assert.equal(owner.latest(id)?.terminalStatus, "quit");
		assert.equal(readSubagentChildRecords(sessionManager.getEntries()).size, 0);

		shell.gate.open();
		await settled(owner, shell.taskId);
		const sibling = await startShell(randomUUID());
		const accepted = await resume();
		assert.ok(!accepted.isError, JSON.stringify(accepted.content));
		await vi.waitFor(() =>
			assert.equal(readSubagentChildRecords(sessionManager.getEntries()).get(id)?.terminalStatus, "ok"),
		);
		sibling.gate.open();
		await settled(owner, sibling.taskId);
	} finally {
		unbindCaller();
		unbindOwner();
	}
});

test("a failed handoff fences the previous owner and only the designated caller can retry", async () => {
	const owner = harness();
	const unbind = bindSubagentChildOwner(owner.deps.pi, owner.ctx);
	const claimant = async () => {
		const sessionManager = await SessionManager.create(owner.sessionManager.getSessionStore(), owner.cwd);
		const caller = harness();
		caller.agents = caller.agents.map((agent) => ({ ...agent, tools: ["subagent"] }));
		const ctx = { ...caller.ctx, cwd: owner.cwd, sessionManager };
		let reject = true;
		const pi = {
			...caller.deps.pi,
			appendEntry: async <T>(type: string, data?: T) => {
				if (reject) throw new Error("write unavailable");
				await sessionManager.appendCustomEntry(type, data);
			},
		};
		return {
			unbind: bindSubagentChildOwner(pi, ctx),
			allowWrite: () => {
				reject = false;
			},
			resume: (id: string) =>
				controlSubagentChildren({ ...caller.deps, pi }, ctx, { action: "resume", id, message: "Continue" }),
			children: () => readSubagentChildRecords(sessionManager.getEntries()),
			runs: caller.runs,
		};
	};
	const first = await claimant();
	const second = await claimant();
	second.allowWrite();
	try {
		const { record } = await owner.launch(randomUUID());
		const id = record.childId;
		assert.equal((await first.resume(id)).isError, true);
		await owner.call({ action: "quit", id });
		await owner.waitForLatest(id, (child) => child.terminalStatus === "quit");
		const [failed, racing] = await Promise.all([first.resume(id), second.resume(id)]);
		assert.equal(failed.isError, true);
		assert.equal(racing.isError, true);
		assert.equal(first.children().size, 0);
		assert.equal((await owner.call({ action: "resume", id })).isError, true);
		assert.equal((await second.resume(id)).isError, true);
		assert.equal(second.children().size, 0);
		first.allowWrite();
		const accepted = await first.resume(id);
		assert.ok(!accepted.isError, JSON.stringify(accepted.content));
		assert.equal(first.children().get(id)?.childSessionId, record.childSessionId);
		await vi.waitFor(() => assert.equal(first.children().get(id)?.terminalStatus, "ok"));
		assert.equal(first.children().get(id)?.transferGeneration, 1);
		assert.deepEqual(first.runs[0]?.agent?.tools, []);
	} finally {
		first.unbind();
		second.unbind();
		unbind();
	}
});
