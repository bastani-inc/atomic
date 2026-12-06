/**
 * A finished run of a subagent that ran again later shows its own history in `/tasks`: its expanded completion card and
 * its detail stop at the last entry that run wrote, as its notice does, whether its session is a file or in a store,
 * and whether that entry is small or larger than a history page. The later run's calls and answer are not its own.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@bastani/atomic-ai/compat";
import { afterEach, test, vi } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { MemorySessionStore } from "../../packages/coding-agent/src/core/storage/session/memory-session-store.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { AgentTaskHost } from "../../packages/coding-agent/src/core/tasks/agent-adapter.js";
import type { OperationId, TaskId } from "../../packages/coding-agent/src/core/tasks/contracts.js";
import { OwnerTaskStore } from "../../packages/coding-agent/src/core/tasks/owner-store.js";
import {
	loadTaskOwnTranscriptHistory,
	type TaskLease,
	type TaskTranscriptSource,
	taskTranscriptSource,
} from "../../packages/coding-agent/src/core/tasks/supervisor.js";
import {
	projectTaskCompletionEntries,
	readTaskCompletionHistory,
} from "../../packages/coding-agent/src/core/tasks/task-completion-history.js";
import { ownerTaskViewSource } from "../../packages/coding-agent/src/core/tasks/task-view-source.js";
import { runSync } from "../../packages/subagents/src/runs/foreground/execution.js";
import { runSingleInProcess } from "../../packages/subagents/src/runs/foreground/inprocess-run-sync.ts";
import { createSubagentChildRecordSink } from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import { runAgentTask } from "../../packages/subagents/src/runs/foreground/task-execution.js";
import { clearSubagentControls } from "../../packages/subagents/src/runs/inprocess/control-registry.ts";
import { liveChildEnvironment } from "../helpers/live-child-environment.js";
import { agent } from "../helpers/released-task-launch.js";

/** A live child loads its real resources; that load is the structural cost of these tests. */
const LIVE_CHILD_TIMEOUT_MS = 120_000;
const FIRST_ANSWER = "FIRST-RUN-ANSWER";
const LATER_ANSWER = "LATER-RUN-ANSWER";
// Larger than a history page: read from the store or file a chunk at a time.
const OVERSIZED_FIRST_ANSWER = `${FIRST_ANSWER} ${"x".repeat(1_100_000)}`;

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
	clearSubagentControls();
});

type Env = Awaited<ReturnType<typeof liveChildEnvironment>>;
type Backend = "file" | "memory" | "sqlite";

/** A child session on `backend` and a way to open it again for the child's next run. */
async function childSession(env: Env, backend: Backend) {
	if (backend === "file") {
		const manager = await SessionManager.create(mkdtempSync(join(env.root, "child-session-")), env.root);
		const file = manager.getSessionFile();
		assert.ok(file);
		return { manager, reopen: () => SessionManager.open(file) };
	}
	const database = backend === "sqlite" ? await openNodeSqliteDatabase(":memory:") : undefined;
	const store = database ? await SqlSessionStore.open(database) : new MemorySessionStore();
	cleanups.push(() => {
		void store.close().then(() => database?.close());
	});
	const manager = await SessionManager.create(store, env.root);
	return { manager, reopen: () => SessionManager.open(store, manager.getSessionId()) };
}

/** The child's next run on the same session: it reads another file and answers again. */
async function laterRun(env: Env, reopen: () => Promise<SessionManager>, extra: object = {}) {
	env.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("read", { path: "later.txt" }, { id: "later-read" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage(LATER_ANSWER),
	]);
	const next = await runSingleInProcess(env.root, agent, "Resume: check the later file.", {
		...env.options("own-history-later", { sessionManager: await reopen(), resumeSession: true, ...extra }),
		resumeTaskLiteral: true,
	});
	assert.equal(next.finalOutput, LATER_ANSWER, next.error);
}

/** What the run's expanded completion card and `/tasks` detail show, read as they read it, and as a whole read reads it. */
async function ownViews(host: AgentTaskHost, taskId: TaskId, lease: TaskLease) {
	const card = await readTaskCompletionHistory(lease);
	assert.ok(card);
	const whole = await loadTaskOwnTranscriptHistory(lease);
	assert.ok(whole);
	const view = ownerTaskViewSource(new OwnerTaskStore(host.ownerBinding.supervisor, host.ownerBinding.owner));
	const detail = await view.taskDetailText(taskId);
	return { card, wholeCard: projectTaskCompletionEntries(whole.entries, whole.unavailable), detail };
}

const cases = [
	...(["file", "memory", "sqlite"] as const).map((backend) => ({ backend, answer: FIRST_ANSWER })),
	...(["file", "memory"] as const).map((backend) => ({ backend, answer: OVERSIZED_FIRST_ANSWER })),
];

test.each(cases)(
	"a finished run's card and detail show only that run after the child ran again ($backend session, $answer.length-char answer) (#7431)",
	async ({ backend, answer }) => {
		const env = await liveChildEnvironment(cleanups);
		writeFileSync(join(env.root, "first.txt"), "first file");
		writeFileSync(join(env.root, "later.txt"), "later file");
		const { manager, reopen } = await childSession(env, backend);
		const owner = SessionManager.inMemory(env.root);
		const host = new AgentTaskHost({
			scope: { kind: "session", sessionId: owner.getSessionId() },
			authorizeLaunch() {},
		});
		cleanups.push(() => void host.close("session-close"));
		env.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "first.txt" }, { id: "first-read" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(answer),
		]);
		const baseOptions = env.options(`own-history-${backend}`, { sessionManager: manager, resumeSession: true });
		const response = await runAgentTask({
			host,
			cwd: env.root,
			agents: [agent],
			agent: agent.name,
			task: "check the first file",
			options: { ...baseOptions, index: 0 },
			recordChild: createSubagentChildRecordSink(
				{ appendEntry: async (type, data) => void (await owner.appendCustomEntry(type, data)) },
				{ sessionManager: owner },
			),
			runtime: { runSync },
		});
		assert.ok(response.kind === "admitted");
		const taskId = response.observation.taskId as TaskId;
		const settled = await host.waitForTask(taskId);
		assert.ok(settled.ok && settled.value.kind === "settled", JSON.stringify(settled));
		const lease = host.resolveTask(taskId);
		assert.ok(lease.ok);
		// The runner binds what it keeps of the run once the child's session is disposed, which can follow the result.
		await vi.waitFor(() => {
			const bound = taskTranscriptSource(lease.value);
			assert.ok(bound.ok && bound.value.session.getFallbackEntries !== undefined);
		});
		const before = await ownViews(host, taskId, lease.value);

		await laterRun(env, reopen);

		const after = await ownViews(host, taskId, lease.value);
		assert.doesNotMatch(after.detail.output ?? "", new RegExp(LATER_ANSWER), "the detail shows its own run's answer");
		assert.deepEqual(
			after.card.toolCalls.map((call) => call.args),
			[{ path: "first.txt" }],
			"the card shows only the calls of its own run",
		);
		assert.deepEqual(after.card, before.card, "the card is what it was before the child ran again");
		assert.deepEqual(after.card, after.wholeCard, "a paged read shows what a whole read shows");
		assert.deepEqual(after.detail, before.detail, "the detail is what it was before the child ran again");
		if (answer === FIRST_ANSWER) assert.equal(after.detail.output, FIRST_ANSWER);
		else assert.match(after.detail.output ?? "", /^Saved (file )?entry .* is \d+ bytes\./);
		assert.match(after.detail.prompt ?? "", /check the first file/);
	},
	LIVE_CHILD_TIMEOUT_MS,
);

test(
	"a run released while waiting shows only its own call in its card after the child woke and answered (#7431)",
	async () => {
		const env = await liveChildEnvironment(cleanups);
		writeFileSync(join(env.root, "later.txt"), "later file");
		const { manager, reopen } = await childSession(env, "memory");
		let released: TaskTranscriptSource | undefined;
		let cleanup: Promise<unknown> | undefined;
		env.faux.setResponses([
			fauxAssistantMessage([fauxText("waiting on CI"), fauxToolCall("wait_for_ci", { run: "7" }, { id: "ci-1" })], {
				stopReason: "toolUse",
			}),
		]);
		const first = await runSingleInProcess(env.root, agent, "watch CI", {
			...env.options("own-history-released", {
				sessionManager: manager,
				resumeSession: true,
				releaseWhenWaiting: { afterMs: 0 },
			}),
			taskExecution: {
				signal: new AbortController().signal,
				reportActivity() {},
				bindTranscript(source) {
					released = source;
				},
				onExecution(run) {
					cleanup = run.cleanup;
				},
			},
		});
		assert.equal(first.status, "interrupted", first.error);
		await cleanup;
		const firstRun = released;
		assert.ok(firstRun, "the released run left its transcript");

		await laterRun(env, reopen, {
			resumeToolResults: [
				{
					toolCallId: "ci-1",
					toolName: "wait_for_ci",
					result: { content: [{ type: "text", text: "green" }], details: undefined },
					isError: false,
				},
			],
		});

		const owner = SessionManager.inMemory(env.root);
		const host = new AgentTaskHost({
			scope: { kind: "session", sessionId: owner.getSessionId() },
			authorizeLaunch() {},
		});
		cleanups.push(() => void host.close("session-close"));
		const started = await host.startAgentTask(
			{ kind: "agent", agent: agent.name, task: "watch CI", cwd: env.root },
			"own-history-released" as OperationId,
			(context) => {
				context.bindTranscript({ getSessionId: () => firstRun.getSessionId(), getEntries: () => [] });
				context.bindTranscript(firstRun);
				return {
					result: Promise.resolve({
						kind: "completed" as const,
						output: {
							ownerId: context.ref.ownerId,
							taskId: context.ref.taskId,
							artifactId: `output:${context.ref.taskId}`,
							byteCount: "0",
							omittedRanges: [],
						},
					}),
					cleanup: Promise.resolve({ kind: "reaped" as const }),
				};
			},
		);
		assert.ok(started.ok);
		await host.waitForTask(started.value.taskId);
		const lease = host.resolveTask(started.value.taskId);
		assert.ok(lease.ok);
		const { card, wholeCard, detail } = await ownViews(host, started.value.taskId, lease.value);
		assert.deepEqual(
			card.toolCalls.map((call) => [call.name, call.result?.text]),
			[["wait_for_ci", undefined]],
			"the card shows the run's own call, and the result its next run received is not its own",
		);
		assert.deepEqual(card, wholeCard, "a paged read shows what a whole read shows");
		assert.equal(detail.output, "waiting on CI");
	},
	LIVE_CHILD_TIMEOUT_MS,
);
