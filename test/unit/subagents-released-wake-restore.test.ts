import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { agentWakeDispatcher, type DetachedToolResult, type ExtensionContext } from "@bastani/atomic";
import { afterEach, test, vi } from "vitest";
import {
	currentWorktreeRootMappings,
	type WorktreeRootMapping,
	withWorktreeRootMappings,
} from "../../packages/coding-agent/src/core/resume/path-mapping.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { SessionSpillError } from "../../packages/coding-agent/src/core/storage/errors.js";
import { AgentTaskHost } from "../../packages/coding-agent/src/core/tasks/agent-adapter.js";
import type { TaskId } from "../../packages/coding-agent/src/core/tasks/contracts.js";
import { createWriteToolDefinition } from "../../packages/coding-agent/src/core/tools/write.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agents.js";
import { SUBAGENT_SUPERVISOR_AUTHORIZATION_EVENT } from "../../packages/subagents/src/intercom/supervisor-authorization.js";
import {
	SUBAGENT_ATTEMPT_EVENT,
	SUBAGENT_ATTEMPT_NOTICE_WINDOW_MS,
	type SubagentAttemptEvent,
} from "../../packages/subagents/src/runs/foreground/attempt-notice.js";
import { runSync } from "../../packages/subagents/src/runs/foreground/execution.js";
import {
	lateToolResultNotice,
	lateToolResultNoticeKey,
	legacyLateToolResultMessage,
	SUBAGENT_LATE_TOOL_RESULT_TYPE,
} from "../../packages/subagents/src/runs/foreground/late-tool-result-notice.js";
import { bindReleasedChildWakes } from "../../packages/subagents/src/runs/foreground/released-child-wakes.js";
import {
	interruptedStillRunningResult,
	SUBAGENT_INTERRUPTED_BY_RESTART_RESULT,
	SUBAGENT_OWNER_GENERATION,
	SUBAGENT_RELEASE_AFTER_MS,
	SUBAGENT_RELEASED_WAKE_PROMPT,
	SUBAGENT_STILL_RUNNING_RESULT,
} from "../../packages/subagents/src/runs/foreground/released-children.js";
import { registerRunWorktrees, runWorktreeRecord } from "../../packages/subagents/src/runs/foreground/run-worktrees.js";
import {
	indexSubagentChildOwner,
	observeSubagentChildRecord,
} from "../../packages/subagents/src/runs/foreground/subagent-child-card-state.js";
import {
	bindSubagentChildHeldToolResults,
	createSubagentChildRecordSink,
	holdInterruptedStillRunningCalls,
	holdSubagentChildMessages,
	holdSubagentChildNotices,
	readSubagentChildRecords,
	recordSubagentChildHeldToolResults,
	recordSubagentChildStatus,
	SUBAGENT_CHILD_RECORD_TYPE,
	SUBAGENT_CHILD_RELEASED_STATUS,
	type SubagentChildRecord,
	type SubagentChildWaitingCall,
} from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import {
	awaitSubagentChildRestoration,
	restoreSubagentChild,
	restoreSubagentChildren,
	SUBAGENT_AWAIT_INTERCOM_PEER_EVENT,
	SUBAGENT_RELEASE_RESTORING_CHILD_EVENT,
	SUBAGENT_RESERVE_RESTORING_CHILD_EVENT,
	SUBAGENT_RESUME_CONTINUATION_PROMPT,
	type SubagentChildRestoreOutcome,
	type SubagentReleaseRestoringChildRequest,
	type SubagentReserveRestoringChildRequest,
} from "../../packages/subagents/src/runs/foreground/subagent-child-restore.js";
import { createSubagentExecutor } from "../../packages/subagents/src/runs/foreground/subagent-executor.js";
import type { ExecutorDeps } from "../../packages/subagents/src/runs/foreground/subagent-executor-types.js";
import {
	controlSubagentChildren,
	wakeSubagentChildForMessage,
} from "../../packages/subagents/src/runs/foreground/subagent-run-control.js";
import { runAgentTask, taskToolResult } from "../../packages/subagents/src/runs/foreground/task-execution.js";
import { cleanupWorktrees, createWorktrees, runGitChecked } from "../../packages/subagents/src/runs/shared/worktree.js";
import type { RunSyncOptions, SingleResult, SubagentToolResult } from "../../packages/subagents/src/shared/types.js";
import { heldAsArrived } from "../helpers/held-tool-results.js";
import { makeTempDirectory, removeTempDirectory, sleep } from "../helpers/runtime.js";
import { subagentLaunchCard } from "../helpers/subagent-launch-card.js";
import { useTemporaryAgentDir } from "../helpers/temporary-agent-dir.js";

useTemporaryAgentDir();

const ORIGINAL_TASK = "original task";
const WAIT_CALL = { toolCallId: "ci-1", toolName: "wait_for_ci" } as const;
const RECORD_WAIT_MS = 5_000;
/** What the owner's wake handler restores a released child with when a message, a task or a timer wakes it. */
const MESSAGE_WAKE = { prompt: SUBAGENT_RELEASED_WAKE_PROMPT, wakeFallback: true } as const;
const KEPT_SETTLE_MS = 150;

const agent: AgentConfig = {
	name: "worker",
	description: "worker",
	source: "project",
	filePath: "worker.md",
	systemPrompt: "Work",
	systemPromptMode: "replace",
	inheritProjectContext: false,
	inheritSkills: false,
};

type OriginalLaunch = "waits" | "completes" | "released" | "released-on-stop";

interface Harness {
	readonly cwd: string;
	readonly sessionManager: SessionManager;
	readonly ctx: ExtensionContext;
	readonly deps: ExecutorDeps;
	readonly runs: Array<{ task: string; options: RunSyncOptions; scope: readonly WorktreeRootMapping[] }>;
	host: AgentTaskHost;
	original: OriginalLaunch;
	originalGate?: PromiseWithResolvers<void>;
	/** Holds a woken run open, before ("before-save") or after ("after-save") its results are saved, until resolved. */
	wokenGate?: {
		gate: PromiseWithResolvers<void>;
		at: "before-start" | "before-save" | "after-save";
		/** Resolved once a woken run held before its session starts waits on `gate`. */
		held?: PromiseWithResolvers<void>;
	};
	/** The calls the original launch is released waiting on. */
	releasedWaits: readonly SubagentChildWaitingCall[];
	/** When set, a woken run that is not stopped ends in an error, before it reports the results it saved. */
	wokenFails?: true;
	/** Work a woken run does in its own context before it ends, as its tools would. */
	wokenWork?: (options: RunSyncOptions) => Promise<void>;
	/** When set, a woken run that is not stopped is released again, waiting on these calls. */
	wokenReleasedOn?: readonly SubagentChildWaitingCall[];
	/** Every tool result a woken run saved into the child's transcript, in order. */
	readonly saved: DetachedToolResult[];
	/** Every event the owner's bus carried, in order. */
	readonly emitted: Array<{ readonly channel: string; readonly data: unknown }>;
	closeOwnerAndReopen(cause: "session-close"): Promise<void>;
	call(params: Parameters<ReturnType<typeof createSubagentExecutor>["execute"]>[1]): Promise<SubagentToolResult>;
	admit(runId: string, options?: Partial<RunSyncOptions>): Promise<TaskId>;
	latest(childId: string): SubagentChildRecord | undefined;
	waitForLatest(childId: string, accept: (record: SubagentChildRecord) => boolean): Promise<SubagentChildRecord>;
}

const fsHooks = vi.hoisted(() => ({
	lstat: undefined as
		| ((
				target: Parameters<typeof FsPromises.lstat>[0],
				options: Parameters<typeof FsPromises.lstat>[1],
				actual: typeof FsPromises.lstat,
		  ) => ReturnType<typeof FsPromises.lstat>)
		| undefined,
	realpath: undefined as
		| ((
				target: Parameters<typeof FsPromises.realpath>[0],
				options: Parameters<typeof FsPromises.realpath>[1],
				actual: typeof FsPromises.realpath,
		  ) => ReturnType<typeof FsPromises.realpath>)
		| undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof FsPromises>();
	return {
		...actual,
		lstat: ((target: Parameters<typeof FsPromises.lstat>[0], options?: Parameters<typeof FsPromises.lstat>[1]) =>
			fsHooks.lstat
				? fsHooks.lstat(target, options, actual.lstat)
				: actual.lstat(target, options)) as typeof FsPromises.lstat,
		realpath: ((
			target: Parameters<typeof FsPromises.realpath>[0],
			options?: Parameters<typeof FsPromises.realpath>[1],
		) =>
			fsHooks.realpath
				? fsHooks.realpath(target, options, actual.realpath)
				: actual.realpath(target, options)) as typeof FsPromises.realpath,
	};
});

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	fsHooks.lstat = undefined;
	fsHooks.realpath = undefined;
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

function newHost(): AgentTaskHost {
	return new AgentTaskHost({
		scope: { kind: "session", sessionId: `wake-restore-${randomUUID()}` },
		authorizeLaunch() {},
	});
}

function harness(options: { sessionManager?: SessionManager } = {}): Harness {
	const cwd = makeTempDirectory("subagent-wake-restore-");
	let host = newHost();
	const sessionManager = options.sessionManager ?? SessionManager.inMemory(cwd);
	const runs: Harness["runs"] = [];
	let authorizations = 0;
	const emitted: Harness["emitted"] = [];
	const events = {
		on: () => () => {},
		emit(channel: string, data: object) {
			emitted.push({ channel, data });
			if (channel === SUBAGENT_SUPERVISOR_AUTHORIZATION_EVENT) {
				const request = data as { childName: string; completion?: Promise<object> };
				authorizations += 1;
				request.completion = Promise.resolve({
					capability: `fresh-capability-${authorizations}`,
					supervisorSessionId: "parent",
					childName: request.childName,
				});
			}
			if (channel === SUBAGENT_AWAIT_INTERCOM_PEER_EVENT)
				(data as { completion?: Promise<boolean> }).completion = Promise.resolve(true);
			if (channel === SUBAGENT_RESERVE_RESTORING_CHILD_EVENT) {
				const request = data as SubagentReserveRestoringChildRequest;
				request.completion = Promise.resolve();
			}
			if (channel === SUBAGENT_RELEASE_RESTORING_CHILD_EVENT) {
				const request = data as SubagentReleaseRestoringChildRequest;
				request.completion = Promise.resolve();
			}
		},
	};
	const atomic = {
		events,
		appendEntry: async (customType: string, data?: SubagentChildRecord) => {
			await sessionManager.appendCustomEntry(customType, data);
		},
		getSessionName: () => "parent",
	} as unknown as ExecutorDeps["pi"];
	const neverReleased = Promise.withResolvers<void>();
	const state: Harness = {
		cwd,
		get host() {
			return host;
		},
		set host(next: AgentTaskHost) {
			host = next;
		},
		get deps() {
			return deps;
		},
		original: "waits",
		async closeOwnerAndReopen(cause) {
			await host.close(cause);
			host = newHost();
		},
		sessionManager,
		ctx: {
			cwd,
			sessionSignal: new AbortController().signal,
			mode: "tui",
			hasUI: false,
			ui: {},
			sessionManager,
			getAgentTaskHost: () => host,
			modelRegistry: { getAvailable: () => [], getAll: () => [], find: () => undefined },
			model: undefined,
			thinkingLevel: undefined,
		} as unknown as ExtensionContext,
		runs,
		saved: [],
		emitted,
		releasedWaits: [WAIT_CALL],
		call: (params) => executor.execute("run-control", params, new AbortController().signal, undefined, state.ctx),
		async admit(runId, extra) {
			const response = await runAgentTask({
				host,
				cwd,
				agents: [agent],
				agent: "worker",
				task: ORIGINAL_TASK,
				options: {
					cwd,
					runId,
					index: 0,
					sessionDir: join(cwd, "children", runId),
					intercomSessionName: `subagent-worker-${runId}`,
					intercomGroup: "lane-group",
					orchestratorIntercomTarget: "parent",
					...extra,
				},
				recordChild: createSubagentChildRecordSink(atomic, state.ctx),
				runtime: { runSync: runtime },
			});
			assert.equal(response.kind, "admitted");
			assert.ok(response.kind === "admitted");
			return response.observation.taskId as TaskId;
		},
		latest: (childId) => readSubagentChildRecords(sessionManager.getEntries()).get(childId),
		async waitForLatest(childId, accept) {
			const deadline = Date.now() + RECORD_WAIT_MS;
			while (Date.now() < deadline) {
				const record = state.latest(childId);
				if (record && accept(record)) return record;
				await sleep(10);
			}
			throw new Error(
				`child ${childId} never reached the expected record: ${JSON.stringify(state.latest(childId))}`,
			);
		},
	};
	const runtime = async (...args: Parameters<typeof runSync>): Promise<SingleResult> => {
		const [parentCwd, agents, agentName, task, options] = args;
		runs.push({ task, options, scope: currentWorktreeRootMappings() });
		if (task !== ORIGINAL_TASK) await state.wokenWork?.(options);
		if (task !== ORIGINAL_TASK) {
			const { resumeToolResults: results, skipTaskPrompt, ...rest } = options;
			// As the real runner: a woken run's results are saved into its transcript only once nothing stopped it first, and
			// then toolResultsSaved reports them, as the results its pending calls are answered with.
			const saveResults = () => {
				if (!results?.length) return;
				state.saved.push(...results);
				options.taskExecution?.toolResultsSaved?.(
					results.map((result) => result.toolCallId),
					false,
				);
			};
			const woken = state.wokenGate;
			// A promptless wake's run writes nothing into the child's transcript before the results it continues its turn
			// with, but this stand-in's session prompts its task as a user turn before its gate. Held before its session
			// starts, a stop leaves the transcript as the real run leaves it, whenever the stop comes.
			const holdsBeforeSession =
				woken?.at === "before-start" || (woken?.at === "before-save" && options.skipTaskPrompt === true);
			if (woken && holdsBeforeSession) {
				woken.held?.resolve();
				await new Promise<void>((resolve) => {
					void woken.gate.promise.then(resolve);
					options.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
			}
			if (woken?.at === "before-start" || (holdsBeforeSession && options.signal?.aborted)) {
				// Stopped before its session sent anything: what it was given stays unread, as the runner reports it.
				return {
					agent: agentName,
					task,
					exitCode: 1,
					status: "interrupted",
					interrupted: true,
					messages: [],
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
					// As the runner: a task that only starts a turn is not handed back.
					pendingMessages: [
						...(skipTaskPrompt || rest.resumeTaskFallback ? [] : [task]),
						...(rest.resumeFollowUps ?? []),
					],
				} as SingleResult;
			}
			if (woken) {
				if (woken.at === "after-save") saveResults();
				const out = await runSync(parentCwd, agents, agentName, task, {
					...rest,
					testSession: { output: "resumed", promptGate: woken.gate.promise, abortResolvesPrompt: true },
				});
				// A run that fails as it continues its turn never gets to report what it saved.
				if (woken.at === "before-save" && out.status !== "interrupted" && !state.wokenFails) saveResults();
				if (out.status === "interrupted") return out;
				if (state.wokenFails) return { ...out, status: "error", error: "boom" };
				if (state.wokenReleasedOn === undefined) return out;
				return {
					...out,
					status: "interrupted",
					interrupted: true,
					released: { waitingOn: [...state.wokenReleasedOn], calls: [] },
				};
			}
			saveResults();
			return runSync(parentCwd, agents, agentName, task, { ...rest, testSession: { output: "resumed" } });
		}
		if (state.original === "completes")
			return runSync(parentCwd, agents, agentName, task, {
				...options,
				testSession: { output: "done", ...(state.originalGate ? { promptGate: state.originalGate.promise } : {}) },
			});
		if (state.original === "waits")
			return runSync(parentCwd, agents, agentName, task, {
				...options,
				testSession: { output: "partial", promptGate: neverReleased.promise, abortResolvesPrompt: true },
			});
		const waiting = await runSync(parentCwd, agents, agentName, task, {
			...options,
			testSession:
				state.original === "released-on-stop"
					? { output: "waiting", promptGate: neverReleased.promise, abortResolvesPrompt: true }
					: { output: "waiting", ...(state.originalGate ? { promptGate: state.originalGate.promise } : {}) },
		});
		return {
			...waiting,
			status: "interrupted",
			interrupted: true,
			released: { waitingOn: [...state.releasedWaits], calls: [] },
		};
	};
	const deps: ExecutorDeps = {
		pi: atomic,
		state: {
			baseCwd: cwd,
			currentSessionId: "parent",
			subagentInProgress: false,
			foregroundControls: new Map(),
			lastForegroundControlId: null,
			pendingForegroundControlNotices: new Map(),
			lastUiContext: null,
		},
		config: {},
		tempArtifactsDir: join(cwd, "artifacts"),
		getSubagentSessionRoot: () => join(cwd, "sessions"),
		discoverAgents: () => ({ agents: [agent] }),
		runtime: { runSync: runtime },
	};
	const executor = createSubagentExecutor(deps);
	cleanups.push(async () => {
		neverReleased.resolve();
		await host.close("session-close");
		removeTempDirectory(cwd);
	});
	return state;
}

function text(result: SubagentToolResult): string {
	return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

async function settled(h: Harness, taskId: string): Promise<void> {
	const observed = await h.host.waitForTask(taskId as TaskId);
	assert.ok(observed.ok && observed.value.kind === "settled", JSON.stringify(observed));
}

async function restored(
	h: Harness,
	childId: string,
	resume: Parameters<typeof restoreSubagentChild>[3],
): Promise<RunSyncOptions & { task: string }> {
	const outcome = await restoreSubagentChild(h.deps, h.ctx, childId, resume);
	assert.equal(outcome.kind, "restored", JSON.stringify(outcome));
	assert.ok(outcome.kind === "restored");
	await settled(h, outcome.taskId);
	const run = h.runs.at(-1);
	assert.ok(run);
	return { ...run.options, task: run.task };
}

function waitResult(output: string): DetachedToolResult {
	return {
		toolCallId: WAIT_CALL.toolCallId,
		toolName: WAIT_CALL.toolName,
		result: { content: [{ type: "text", text: output }], details: undefined },
		isError: false,
	};
}

const stillRunning: DetachedToolResult = {
	toolCallId: WAIT_CALL.toolCallId,
	toolName: WAIT_CALL.toolName,
	result: { content: [{ type: "text", text: SUBAGENT_STILL_RUNNING_RESULT }], details: undefined },
	isError: false,
};

async function releasedChild(h: Harness, runId: string): Promise<SubagentChildRecord> {
	h.original = "released";
	await settled(h, await h.admit(runId));
	return h.waitForLatest(`${runId}:0`, (record) => record.terminalStatus === SUBAGENT_CHILD_RELEASED_STATUS);
}

test("an original launch card opened during a wake counts from the new dispatch (#5570)", async () => {
	const h = harness();
	h.original = "released";
	h.originalGate = Promise.withResolvers<void>();
	const first = await h.admit("elapsed-wake");
	const launch = await h.host.observeAgentLaunch(first, { kind: "background" });
	assert.ok(launch.ok);
	const receipt = taskToolResult({ kind: "admitted", observation: launch.value }, h.host);
	h.originalGate.resolve();
	await settled(h, first);
	const old = await h.waitForLatest("elapsed-wake:0", (r) => r.terminalStatus === SUBAGENT_CHILD_RELEASED_STATUS);
	h.wokenGate = { at: "before-start", gate: Promise.withResolvers<void>(), held: Promise.withResolvers<void>() };
	const woken = await restoreSubagentChild(h.deps, h.ctx, old.childId, { prompt: "continue" });
	assert.ok(woken.kind === "restored");
	await h.wokenGate.held!.promise;
	const row = () => h.host.taskRecords().find((task) => task.ref.taskId === woken.taskId);
	const origin = row()?.elapsedSpan?.dispatchedAt;
	assert.ok(origin !== undefined);
	const clock = vi.spyOn(Date, "now").mockReturnValue(origin + 7400);
	const card = subagentLaunchCard(h.cwd, { agent: agent.name, task: ORIGINAL_TASK });
	try {
		card.updateResult({ ...receipt, isError: false });
		assert.equal(row()?.metrics?.elapsedMs, 7400);
		assert.match(stripVTControlCharacters(card.render(120).join("\n")), /Running[^\n]*7s/);
	} finally {
		card.dispose();
		clock.mockRestore();
		h.wokenGate.gate.resolve();
		await settled(h, woken.taskId);
	}
});

async function endSessionOnPendingCall(
	record: SubagentChildRecord,
	calls: readonly SubagentChildWaitingCall[] = [WAIT_CALL],
): Promise<void> {
	assert.ok(record.childSessionFile);
	const session = await SessionManager.open(record.childSessionFile, undefined, record.cwd);
	await session.appendMessage({
		role: "assistant",
		content: calls.map((call) => ({
			type: "toolCall" as const,
			id: call.toolCallId,
			name: call.toolName,
			arguments: { run: "7" },
		})),
		api: "faux",
		provider: "faux",
		model: "faux",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	});
}

async function appendRecord(h: Harness, record: SubagentChildRecord): Promise<void> {
	await h.sessionManager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record);
}

test("a released child whose session ends on its pending call is woken by that call's result alone: its turn continues and nothing is prompted (#4326)", async () => {
	const h = harness();
	const record = await endedOnPendingCall(h, "wake-alone");
	const result = waitResult("CI is green");

	const run = await restored(h, record.childId, {
		...MESSAGE_WAKE,
		toolResults: [result],
		promptless: true,
	});

	assert.deepEqual(run.resumeToolResults, [result], "the result is recorded as the call's result");
	assert.equal(run.skipTaskPrompt, true, "the continued turn is the whole run");
	assert.equal(run.resumeFollowUps, undefined);
	assert.notEqual(run.task, SUBAGENT_RELEASED_WAKE_PROMPT, "it is not given the wake prompt to read");
	assert.equal(run.resumeTaskFallback, undefined);
	assert.equal(run.resumeSession, true);
	assert.equal(h.latest(record.childId)?.terminalStatus, "ok");
	assert.deepEqual(h.latest(record.childId)?.heldToolResults ?? [], [], "nothing is left held after the wake took it");
});

/** Wake a released child through its owner's wake handler, as the broker's notice of a message for it does. */
async function wokenBy(
	h: Harness,
	record: SubagentChildRecord,
	wake: {
		readonly id: string;
		readonly kind: "intercom" | "task-completion" | "tool-result";
		toolResult?: DetachedToolResult;
	},
): Promise<RunSyncOptions & { task: string }> {
	const dispatcher = agentWakeDispatcher();
	const stop = bindReleasedChildWakes(h.deps, h.ctx, h.deps.pi.events, dispatcher);
	cleanups.push(async () => stop());
	const runs = h.runs.length;
	await dispatcher.deliver(`subagents/${h.sessionManager.getSessionId()}:${record.childId}`, wake);
	await h.waitForLatest(record.childId, (latest) => latest.state === "terminal" && latest.taskId !== record.taskId);
	await dispatcher.whenIdle();
	assert.equal(h.runs.length, runs + 1, "the wake relaunched the child once");
	const run = h.runs.at(-1);
	assert.ok(run);
	return { ...run.options, task: run.task };
}

test("a message that wakes a released child waiting on a call continues that turn and queues no wake prompt behind it", async () => {
	const h = harness();
	const record = await endedOnPendingCall(h, "wake-message-continues");

	const run = await wokenBy(h, record, { id: "intercom:1", kind: "intercom" });

	assert.deepEqual(run.resumeToolResults, [stillRunning], "the pending call is answered and its turn continues");
	assert.equal(run.skipTaskPrompt, true, "the continued turn starts the child; the message arrives as its own");
	assert.equal(run.resumeFollowUps, undefined, "nothing is queued behind the continued turn");
	assert.notEqual(run.task, SUBAGENT_RELEASED_WAKE_PROMPT);
});

test("a message that wakes a released child with nothing to continue starts its turn with its wake note, never a message or a queued one", async () => {
	const h = harness();
	const record = await releasedChild(h, "wake-message-alone");

	const run = await wokenBy(h, record, { id: "intercom:1", kind: "intercom" });

	assert.deepEqual(run.resumeToolResults, [], "nothing to continue");
	assert.deepEqual(run.resumeNote, { kind: "wake", text: SUBAGENT_RELEASED_WAKE_PROMPT }, "its note starts the turn");
	assert.equal(run.task, "", "not a message from the user");
	assert.equal(run.skipTaskPrompt, true);
	assert.equal(run.resumeFollowUps, undefined);
	assert.equal(run.resumeTaskFallback, undefined);
});

/** The notices of new attempts the owner's bus carried, once the window that gathers them has passed. */
async function attemptNotices(h: Harness): Promise<SubagentAttemptEvent[]> {
	await sleep(SUBAGENT_ATTEMPT_NOTICE_WINDOW_MS + 100);
	return h.emitted
		.filter((entry) => entry.channel === SUBAGENT_ATTEMPT_EVENT)
		.map((entry) => entry.data as SubagentAttemptEvent);
}

for (const [how, wake, reason] of [
	[
		"its call's result",
		{ id: "tool-result:ci-1", kind: "tool-result", toolResult: waitResult("CI is green") },
		"tool-result",
	],
	["a message", { id: "intercom:1", kind: "intercom" }, "intercom-message"],
] as const)
	test(`a released child woken by ${how} is reported to its owner once, naming its new task and the one it replaces`, async () => {
		const h = harness();
		const record = await endedOnPendingCall(h, `attempt-${reason}`);

		await wokenBy(h, record, wake);

		const latest = h.latest(record.childId);
		assert.ok(latest?.taskId !== undefined && record.taskId !== undefined && latest.taskId !== record.taskId);
		assert.ok(record.intercomTarget, "the child was launched with an Intercom name");
		assert.deepEqual(await attemptNotices(h), [
			{
				ownerSessionId: h.sessionManager.getSessionId(),
				attempts: [
					{
						childId: `attempt-${reason}:0`,
						agent: "worker",
						taskId: latest.taskId,
						previousTaskId: record.taskId,
						previousTaskWaitable: true,
						intercomTarget: record.intercomTarget,
						reason,
					},
				],
			},
		]);
	});

test("a child woken after its owner's task host was replaced names the task it ran as there, without saying a wait on it reports that attempt", async () => {
	const h = harness();
	const record = await endedOnPendingCall(h, "attempt-after-restart");
	await h.closeOwnerAndReopen("session-close");

	await wokenBy(h, record, { id: "intercom:1", kind: "intercom" });

	assert.deepEqual(
		(await attemptNotices(h)).flatMap((notice) =>
			notice.attempts.map((attempt) => [attempt.previousTaskId, attempt.previousTaskWaitable]),
		),
		[[record.taskId, undefined]],
		"a task number of an earlier process can name an unrelated task of this one",
	);
});

test("a child woken by a message while its question waits for an answer is told the ask is still pending and not to ask again", async () => {
	const h = harness();
	const question: SubagentChildWaitingCall = {
		toolCallId: "ask-1",
		toolName: "contact_supervisor",
		replyWait: { questionId: "fee944ae-f94c-42a8-bcb3-39d5675b6f88", deadline: Date.now() + 600_000, from: "parent" },
	};
	h.releasedWaits = [question];
	const record = await releasedChild(h, "question-pending");
	await endSessionOnPendingCall(record, [question]);
	const released = await h.host.waitForTask(record.taskId as TaskId);
	assert.ok(released.ok && released.value.kind === "settled" && released.value.result.kind === "cancelled");
	assert.deepEqual(
		released.value.result.released?.waitingOn,
		[{ toolCallId: "ask-1", toolName: "contact_supervisor", askId: "fee944ae-f94c-42a8-bcb3-39d5675b6f88" }],
		"its release names the pending ask, for its notice",
	);

	const run = await wokenBy(h, record, { id: "intercom:1", kind: "intercom" });

	assert.deepEqual(
		run.resumeToolResults?.map((result) => [
			result.toolCallId,
			text({ content: result.result.content } as SubagentToolResult),
		]),
		[
			[
				"ask-1",
				"This question is still waiting for its answer (pending ask ID fee944ae-f94c-42a8-bcb3-39d5675b6f88). Do not ask it again: the answer arrives later as a message.",
			],
		],
	);
});

test("a resume the model asks for is reported by its own result, which names the task it replaces, and is not reported again", async () => {
	const h = harness();
	const record = await releasedChild(h, "attempt-model-resume");

	const result = await h.call({ action: "resume", id: record.childId });

	const latest = await h.waitForLatest(record.childId, (next) => next.taskId !== record.taskId);
	assert.ok(latest.taskId !== undefined && record.taskId !== undefined);
	assert.ok(
		text(result).includes(`as task ${latest.taskId}, replacing task ${record.taskId}`),
		`the result names both tasks: ${text(result)}`,
	);
	assert.deepEqual(await attemptNotices(h), []);
});

test("a resume nobody who reads its result asked for is reported to the owner with its reason", async () => {
	const h = harness();
	const record = await releasedChild(h, "attempt-chat-resume");

	const result = await controlSubagentChildren(h.deps, h.ctx, {
		action: "resume",
		id: record.childId,
		message: "go on",
		reason: "resume",
	});

	assert.equal(result.isError, undefined, text(result));
	const latest = await h.waitForLatest(record.childId, (next) => next.taskId !== record.taskId);
	const notices = await attemptNotices(h);
	assert.deepEqual(
		notices.flatMap((notice) =>
			notice.attempts.map((attempt) => [attempt.taskId, attempt.previousTaskId, attempt.reason]),
		),
		[[latest.taskId, record.taskId, "resume"]],
	);
});

test("a woken child keeps its original task as its task's label, whatever it is woken with", async () => {
	const h = harness();
	const record = await endedOnPendingCall(h, "wake-label");

	await wokenBy(h, record, { id: "intercom:1", kind: "intercom" });

	const latest = h.latest(record.childId);
	assert.ok(latest?.taskId);
	assert.notEqual(latest.taskId, record.taskId, "each wake runs as a new task");
	const title = (taskId: string | undefined) =>
		h.host.taskRecords().find((candidate) => candidate.ref.taskId === taskId)?.title;
	assert.ok(title(record.taskId)?.includes(ORIGINAL_TASK), title(record.taskId));
	assert.equal(title(latest.taskId), title(record.taskId));
});

for (const [kind, withoutWakePrompt, delivered] of [
	["written by an earlier version", undefined, false],
	["written now", true as const, true],
] as const) {
	test(`a message with the wake prompt's text held in a record ${kind} is ${delivered ? "delivered" : "not read again"} when a message wakes the child`, async () => {
		const h = harness();
		const record = await endedOnPendingCall(h, `wake-held-literal-${delivered}`);
		assert.ok(record.taskId);
		await appendRecord(h, {
			...record,
			heldMessages: {
				taskId: record.taskId,
				messages: [SUBAGENT_RELEASED_WAKE_PROMPT],
				taskExpands: false,
				...(withoutWakePrompt ? { withoutWakePrompt } : {}),
			},
		});

		const run = await wokenBy(h, record, { id: "intercom:1", kind: "intercom" });

		assert.deepEqual(run.resumeToolResults, [stillRunning]);
		if (delivered) {
			// It was sent to the child: read once, after the turn it continues.
			assert.equal(run.task, SUBAGENT_RELEASED_WAKE_PROMPT);
			assert.equal(run.skipTaskPrompt, undefined);
			assert.equal(run.resumeTaskFallback, undefined, "a message it was sent, not the wake's own prompt");
		} else {
			// That version's own wake prompt, held for its next wake: the continued turn is the whole wake.
			assert.equal(run.skipTaskPrompt, true);
			assert.notEqual(run.task, SUBAGENT_RELEASED_WAKE_PROMPT);
		}
		assert.equal(run.resumeFollowUps, undefined);
	});
}

test("messages held after an earlier version's held wake prompt are all read, and that prompt is not", async () => {
	const h = harness();
	const record = await endedOnPendingCall(h, "wake-held-mixed");
	assert.ok(record.taskId);
	const legacy: SubagentChildRecord = {
		...record,
		heldMessages: {
			taskId: record.taskId,
			messages: [SUBAGENT_RELEASED_WAKE_PROMPT, "held before"],
			taskExpands: false,
		},
	};
	await appendRecord(h, legacy);
	observeSubagentChildRecord(legacy);
	assert.equal(
		await holdSubagentChildMessages(h.deps.pi, record.owner.sessionId, record.childId, [
			SUBAGENT_RELEASED_WAKE_PROMPT,
			"held after",
		]),
		"released",
	);

	const run = await wokenBy(h, record, { id: "intercom:1", kind: "intercom" });

	assert.deepEqual(
		[run.task, ...(run.resumeFollowUps ?? [])],
		["held before", SUBAGENT_RELEASED_WAKE_PROMPT, "held after"],
		"each message it was sent, once, in order",
	);
});

test("a child resumed with a message is labelled with that message, as a woken one is not", async () => {
	const h = harness();
	const record = await releasedChild(h, "resume-label");

	const outcome = await restoreSubagentChild(h.deps, h.ctx, record.childId, {
		prompt: "Carry on with the template",
		message: "Carry on with the template",
	});

	assert.ok(outcome.kind === "restored");
	await settled(h, outcome.taskId);
	const title = h.host.taskRecords().find((candidate) => candidate.ref.taskId === outcome.taskId)?.title;
	assert.equal(title, "Carry on with the template");
});

test("a finished child a message wakes keeps its launch card and task label on its original task, not the wake prompt", async () => {
	const h = harness();
	h.original = "completes";
	const first = await h.admit("message-label");
	const launch = await h.host.observeAgentLaunch(first, { kind: "background" });
	assert.ok(launch.ok);
	const receipt = taskToolResult({ kind: "admitted", observation: launch.value }, h.host);
	await settled(h, first);
	const record = await h.waitForLatest("message-label:0", (latest) => latest.terminalStatus === "ok");

	const answers: boolean[] = [];
	const woken = await wakeSubagentChildForMessage(h.deps, h.ctx, record.childId, "build-bot", (accepted) => {
		answers.push(accepted);
	});
	assert.deepEqual(answers, [true]);
	assert.ok(woken !== undefined && woken.isError !== true, woken && text(woken));
	const latest = await h.waitForLatest(record.childId, (next) => next.taskId !== record.taskId);
	assert.ok(latest.taskId !== undefined);
	await settled(h, latest.taskId);

	const card = subagentLaunchCard(h.cwd, { agent: agent.name, task: ORIGINAL_TASK }, h.host);
	try {
		card.updateResult({ ...receipt, isError: false });
		const rendered = stripVTControlCharacters(card.render(120).join("\n"));
		assert.doesNotMatch(rendered, /You were resumed because/, rendered);
		assert.match(rendered, new RegExp(`${agent.name} · ${ORIGINAL_TASK}`), rendered);
	} finally {
		card.dispose();
	}
	const title = (taskId: string | undefined) =>
		h.host.taskRecords().find((candidate) => candidate.ref.taskId === taskId)?.title;
	assert.equal(title(latest.taskId), title(record.taskId), "/tasks and the agent panel keep its label too");
});

async function endedOnPendingCall(h: Harness, runId: string): Promise<SubagentChildRecord> {
	const record = await releasedChild(h, runId);
	await endSessionOnPendingCall(record);
	return record;
}

test("a result that comes after its call was answered reaches a woken child in its notice, never as a prompt or a queued message, and starts the turn itself", async () => {
	const h = harness();
	const record = await releasedChild(h, "wake-late");
	const late = waitResult("/deploy now");

	const run = await restored(h, record.childId, {
		...MESSAGE_WAKE,
		toolResults: [late],
		promptless: true,
	});

	assert.deepEqual(run.resumeLateToolResults, [late]);
	assert.equal(run.task, "", "the result is not its prompt");
	assert.equal(run.resumeFollowUps, undefined, "nothing is queued for it to read");
	assert.deepEqual(run.resumeToolResults, []);
	assert.equal(run.skipTaskPrompt, true, "the notice starts its turn");
	assert.equal(run.resumeTaskFallback, undefined, "no wake prompt");
});

test("a late result and a message wake the child together: the result is read in its notice, with no wake prompt after it", async () => {
	const h = harness();
	const record = await releasedChild(h, "wake-both");
	const late = waitResult("deployed");

	const run = await restored(h, record.childId, { ...MESSAGE_WAKE, toolResults: [late] });

	assert.deepEqual(run.resumeLateToolResults, [late]);
	assert.equal(run.resumeFollowUps, undefined, "the message arrives as its own; nothing generic follows the result");
	assert.equal(run.resumeTaskFallback, undefined);
	assert.equal(run.skipTaskPrompt, true);
	assert.notEqual(run.task, SUBAGENT_RELEASED_WAKE_PROMPT);
});

test("a late result and a message held for the child reach it together: the message as written, the result in its notice", async () => {
	const h = harness();
	const record = await releasedChild(h, "wake-held");
	assert.equal(
		await holdSubagentChildMessages(h.deps.pi, record.owner.sessionId, record.childId, ["Also rerun lint."]),
		"released",
	);
	const late = waitResult("deployed");

	const run = await restored(h, record.childId, { ...MESSAGE_WAKE, toolResults: [late] });

	assert.equal(run.task, "Also rerun lint.");
	assert.equal(run.resumeTaskLiteral, true);
	assert.deepEqual(run.resumeLateToolResults, [late]);
	assert.equal(run.resumeFollowUps, undefined);
	assert.equal(lateTimes(run, late), 1);
});

for (const [kind, marked] of [
	["an earlier build's record", false],
	["a record written since", true],
] as const)
	test(`a late result's copy held as a message in ${kind} is ${marked ? "a message the child was sent" : "left out once, its result read in the notice"}`, async () => {
		const h = harness();
		const record = await releasedChild(h, `legacy-held-${marked}`);
		const late = waitResult("deployed");
		const copy = legacyLateToolResultMessage(late);
		// The copy twice: an earlier build held at most one per result; the other is a message the child was sent.
		const legacy = {
			...record,
			heldToolResults: [late],
			heldMessages: {
				taskId: record.taskId ?? "",
				messages: [copy, copy, "Ship it."],
				taskExpands: false,
				withoutWakePrompt: true,
				...(marked ? { withoutLateResults: true } : {}),
			},
		} as SubagentChildRecord;
		await appendRecord(h, legacy);
		observeSubagentChildRecord(legacy);

		const run = await restored(h, record.childId, { ...MESSAGE_WAKE, toolResults: [late] });

		assert.deepEqual(run.resumeLateToolResults, [late]);
		const read = [run.task, ...(run.resumeFollowUps ?? [])];
		assert.deepEqual(
			read,
			marked ? [copy, copy, "Ship it."] : [copy, "Ship it."],
			"only the earlier build's own copy is left out",
		);
	});

function shellNotice(completionId: string) {
	return {
		customType: "task-completion",
		content: `Background shell completed: npm test\nTask: task-${completionId}`,
		details: { completionId },
	};
}

test("a finished background task's notice held for a released child reaches it as that notice, starting its turn, never as a message or the wake prompt", async () => {
	const h = harness();
	const record = await releasedChild(h, "wake-notice");
	const notice = shellNotice("c-1");
	assert.equal(
		await holdSubagentChildNotices(h.deps.pi, record.owner.sessionId, record.childId, [notice]),
		"released",
	);

	const run = await restored(h, record.childId, MESSAGE_WAKE);

	assert.deepEqual(run.resumeNotices, [notice]);
	assert.equal(run.task, "", "the notice is not its prompt");
	assert.equal(run.resumeFollowUps, undefined, "nothing is queued for it to read");
	assert.equal(run.skipTaskPrompt, true, "the notice starts its turn");
	assert.equal(run.resumeTaskFallback, undefined, "no wake prompt");
	const done = await h.waitForLatest(record.childId, (latest) => latest.terminalStatus === "ok");
	assert.deepEqual(done.heldNotices ?? [], [], "the owner lets it go once the child saved it");
});

test("a held notice the child's transcript already holds is not given to it again (#5012)", async () => {
	const h = harness();
	const record = await releasedChild(h, "notice-saved");
	const notice = shellNotice("c-2");
	assert.ok(record.childSessionFile);
	const session = await SessionManager.open(record.childSessionFile, undefined, record.cwd);
	await session.appendCustomMessageEntry(notice.customType, notice.content, true, notice.details);
	assert.equal(
		await holdSubagentChildNotices(h.deps.pi, record.owner.sessionId, record.childId, [notice]),
		"released",
	);

	const run = await restored(h, record.childId, { prompt: "a new message", message: "a new message" });

	assert.equal(run.resumeNotices, undefined);
	assert.equal(run.task, "a new message");
	assert.deepEqual(h.latest(record.childId)?.heldNotices ?? [], []);
});

/** A child that finished on its own, its transcript holding `late` in `form`, with `late` still held for it. */
async function finishedHolding(
	h: Harness,
	runId: string,
	late: DetachedToolResult,
	form: "message" | "read notice" | "unread notice",
): Promise<SubagentChildRecord> {
	h.original = "completes";
	await settled(h, await h.admit(runId));
	const record = await h.waitForLatest(`${runId}:0`, (latest) => latest.terminalStatus === "ok");
	assert.ok(record.childSessionFile);
	const session = await SessionManager.open(record.childSessionFile, undefined, record.cwd);
	if (form === "message")
		await session.appendMessage({ role: "user", content: legacyLateToolResultMessage(late), timestamp: Date.now() });
	else {
		const notice = lateToolResultNotice([late]);
		const card = await session.appendCustomMessageEntry(
			notice.customType,
			notice.content,
			true,
			notice.details,
			true,
			{ delivery: "steer" },
			lateToolResultNoticeKey([late]),
		);
		if (form === "read notice")
			await session.appendCustomMessageEntry(
				"atomic:protected-streaming-reconciliation",
				notice.content,
				false,
				{ protectedReconciliationOf: card },
				true,
			);
	}
	if (form !== "unread notice")
		await session.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Deployed; done." }],
			api: "faux",
			provider: "faux",
			model: "faux",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
	await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [late]);
	return record;
}

for (const form of ["message", "read notice"] as const)
	test(`a wake of a finished child by a result it already read as a ${form} does not run it again`, async () => {
		const h = harness();
		const late = waitResult("deployed");
		const record = await finishedHolding(h, `settled-noop-${form.replace(" ", "-")}`, late, form);
		const runsBefore = h.runs.length;

		const outcome = await restoreSubagentChild(h.deps, h.ctx, record.childId, {
			...MESSAGE_WAKE,
			toolResults: [late],
			promptless: true,
		});

		assert.equal(outcome.kind, "terminal", JSON.stringify(outcome));
		assert.equal(h.runs.length, runsBefore, "nothing is left for it to read: no run and no request");
		assert.deepEqual(h.latest(record.childId)?.heldToolResults ?? [], [], "the duplicate is let go");
	});

test("a wake of a finished child whose transcript holds a notice it has not read yet runs it to read the notice", async () => {
	const h = harness();
	const late = waitResult("deployed");
	const record = await finishedHolding(h, "settled-unread", late, "unread notice");

	const run = await restored(h, record.childId, { ...MESSAGE_WAKE, toolResults: [late], promptless: true });

	assert.equal(run.resumeLateToolResults, undefined, "the notice is not delivered twice");
	assert.equal(run.resumeSession, true, "its reopened session reads the notice");
	assert.equal(run.skipTaskPrompt, true, "and nothing else: no empty prompt after it");
});

const stoppedAfterRelease = [
	{
		name: "released, with no call recorded",
		expected: [stillRunning],
		prepare: async (h: Harness, record: SubagentChildRecord) => {
			await appendRecord(h, { ...record, waitingOn: [] });
		},
	},
	{
		name: "paused while waiting on a call",
		expected: [stillRunning],
		prepare: async (h: Harness, record: SubagentChildRecord) => {
			await recordSubagentChildStatus(h.deps.pi, record, "paused");
		},
	},
	{
		name: "paused holding the result of its call",
		expected: [waitResult("held green")],
		prepare: async (h: Harness, record: SubagentChildRecord) => {
			await recordSubagentChildStatus(h.deps.pi, record, "paused");
			await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [
				waitResult("held green"),
			]);
		},
	},
] as const;

for (const stopped of stoppedAfterRelease) {
	test(`a child ${stopped.name} is woken by a message with its pending call answered first (#4326)`, async () => {
		const h = harness();
		const record = await endedOnPendingCall(h, "wake-plan");
		await stopped.prepare(h, record);

		const run = await restored(h, record.childId, MESSAGE_WAKE);

		assert.deepEqual(run.resumeToolResults, stopped.expected);
		assert.notEqual(run.task, SUBAGENT_RELEASED_WAKE_PROMPT);
		assert.equal(run.skipTaskPrompt, true, "the continued turn starts it; the message arrives as its own");
		assert.equal(run.resumeFollowUps, undefined, "nothing is queued behind the continued turn");
	});
}

test("a child paused while running, with no release behind it, is resumed by its own recovery and not given tool results (#4326)", async () => {
	const h = harness();
	h.original = "waits";
	await h.admit("plain-pause");
	await h.waitForLatest("plain-pause:0", (candidate) => candidate.launchLeafId !== undefined);
	await h.call({ action: "pause", id: "plain-pause:0" });
	const record = await h.waitForLatest("plain-pause:0", (candidate) => candidate.terminalStatus === "paused");
	await endSessionOnPendingCall(record);

	const run = await restored(h, record.childId, { prompt: "carry on" });

	assert.equal(run.resumeToolResults, undefined);
	assert.equal(run.skipTaskPrompt, undefined);
	assert.equal(run.task, "carry on");
});

test("a paused child whose latest record is in a copy of its owner's session no longer open is resumed from the owner's own session", async () => {
	const h = harness();
	h.original = "waits";
	await h.admit("lost-copy-pause");
	await h.waitForLatest("lost-copy-pause:0", (candidate) => candidate.launchLeafId !== undefined);
	await h.call({ action: "pause", id: "lost-copy-pause:0" });
	const record = await h.waitForLatest("lost-copy-pause:0", (candidate) => candidate.terminalStatus === "paused");
	await endSessionOnPendingCall(record);
	indexSubagentChildOwner(h.ctx);
	// Since, its latest record was saved by a copy of the owner's session that is not open in this process any more.
	observeSubagentChildRecord(record, false, { entryId: "entry-of-a-closed-copy", sessionId: record.owner.sessionId });

	const run = await restored(h, record.childId, { prompt: "carry on" });

	assert.equal(run.task, "carry on");
});

test("a child restored after a restart reads the results held for it in a notice with its restart note (#4326)", async () => {
	const h = harness();
	h.original = "waits";
	await h.admit("restart-held");
	const running = await h.waitForLatest("restart-held:0", (candidate) => candidate.launchLeafId !== undefined);
	await h.closeOwnerAndReopen("session-close");
	await h.waitForLatest(
		"restart-held:0",
		(candidate) => candidate.state === "running" && candidate.childSessionFile !== undefined,
	);
	const held = waitResult("finished while Atomic was closed");
	await recordSubagentChildHeldToolResults(h.deps.pi, running.owner.sessionId, running.childId, [held]);

	const outcomes: SubagentChildRestoreOutcome[] = await restoreSubagentChildren(h.deps, h.ctx);

	const [outcome] = outcomes;
	assert.equal(outcome?.kind, "restored", JSON.stringify(outcomes));
	assert.ok(outcome?.kind === "restored");
	await settled(h, outcome.taskId);
	const run = h.runs.at(-1);
	assert.deepEqual(run?.options.resumeLateToolResults, [held]);
	assert.deepEqual(run?.options.resumeNote, { kind: "restart", text: SUBAGENT_RESUME_CONTINUATION_PROMPT });
	assert.equal(run?.task, "", "no message from the user continues it");
	assert.equal(run?.options.resumeFollowUps, undefined);
	assert.deepEqual(run?.options.resumeToolResults, []);
	assert.equal(run?.options.skipTaskPrompt, true);
});

test("a restart's restore whose read of a child's history fails in a way that passes leaves the child as it was, for the next restore (#4502)", async () => {
	const h = harness();
	h.original = "waits";
	await h.admit("restart-transient");
	await h.waitForLatest("restart-transient:0", (candidate) => candidate.launchLeafId !== undefined);
	await h.closeOwnerAndReopen("session-close");
	await h.waitForLatest(
		"restart-transient:0",
		(candidate) => candidate.state === "running" && candidate.childSessionFile !== undefined,
	);
	const record = h.latest("restart-transient:0") as SubagentChildRecord;
	let fail!: (error: Error) => void;
	const open = vi.spyOn(SessionManager, "open").mockImplementationOnce(
		() =>
			new Promise((_resolve, reject) => {
				fail = reject;
			}),
	);

	const restoring = restoreSubagentChildren(h.deps, h.ctx);
	await vi.waitFor(() => assert.equal(open.mock.calls.length, 1));
	const send = awaitSubagentChildRestoration(
		record.owner.sessionId,
		h.sessionManager.getEntries(),
		record.childSessionId ?? record.intercomTarget ?? "",
		10_000,
	);
	fail(new SessionSpillError("spill-read-failed", { directory: "d", sessionId: "s", bytes: 1, errno: "EMFILE" }));
	assert.deepEqual(await restoring, [], "left out, not reported gone");
	assert.match((await send) ?? "", /could not be restored just now: .*spill-read-failed.*try again shortly/);
	open.mockRestore();
	assert.equal(h.latest("restart-transient:0")?.state, "running");

	const [outcome] = await restoreSubagentChildren(h.deps, h.ctx);
	assert.equal(outcome?.kind, "restored");
	assert.ok(outcome?.kind === "restored");
	await settled(h, outcome.taskId);
});

test("a restart's restore whose read of a child's history fails for good reports the child gone (#4502)", async () => {
	const h = harness();
	h.original = "waits";
	await h.admit("restart-lost");
	await h.waitForLatest("restart-lost:0", (candidate) => candidate.launchLeafId !== undefined);
	await h.closeOwnerAndReopen("session-close");
	await h.waitForLatest(
		"restart-lost:0",
		(candidate) => candidate.state === "running" && candidate.childSessionFile !== undefined,
	);
	vi.spyOn(SessionManager, "open").mockRejectedValueOnce(
		new SessionSpillError("spill-missing", { directory: "d", sessionId: "s", bytes: 1, errno: "ENOENT" }),
	);

	const [outcome, ...others] = await restoreSubagentChildren(h.deps, h.ctx);
	vi.restoreAllMocks();
	assert.deepEqual(others, []);
	assert.equal(outcome?.kind, "unrestorable");
	assert.match(outcome?.kind === "unrestorable" ? outcome.reason : "", /spill-missing/);
});

test("a background child with an owner is released while it waits, after the default delay (#4326)", async () => {
	const h = harness();
	await h.admit("policy-default");
	await h.waitForLatest("policy-default:0", (record) => record.launchLeafId !== undefined);

	const policy = h.runs[0]?.options.releaseWhenWaiting;
	assert.deepEqual(policy, { afterMs: SUBAGENT_RELEASE_AFTER_MS });
});

test("a release policy its launch gave is kept (#4326)", async () => {
	const h = harness();
	const own = { afterMs: 5 };

	await h.admit("policy-own", { releaseWhenWaiting: own });
	await h.waitForLatest("policy-own:0", (record) => record.launchLeafId !== undefined);

	assert.equal(h.runs[0]?.options.releaseWhenWaiting, own);
});

test("a child launched with no owner record, or one with no owning session, is never released and still runs (#4326)", async () => {
	const h = harness();
	const policies: Array<RunSyncOptions["releaseWhenWaiting"]> = [];
	const runtime = async (...args: Parameters<typeof runSync>): Promise<SingleResult> => {
		const [parentCwd, agents, agentName, task, options] = args;
		policies.push(options.releaseWhenWaiting);
		return runSync(parentCwd, agents, agentName, task, { ...options, testSession: { output: "done" } });
	};
	for (const [label, recordChild] of [
		["without a record", undefined],
		["without an owner", { record() {} }],
	] as const) {
		const response = await runAgentTask({
			host: h.host,
			cwd: h.cwd,
			agents: [agent],
			agent: "worker",
			task: ORIGINAL_TASK,
			options: { cwd: h.cwd, runId: `policy-${label}`, index: 0, sessionDir: join(h.cwd, "children", label) },
			...(recordChild ? { recordChild } : {}),
			runtime: { runSync: runtime },
		});
		assert.ok(response.kind === "admitted");
		const observed = await h.host.waitForTask(response.observation.taskId as TaskId);
		assert.ok(observed.ok && observed.value.kind === "settled");
		assert.equal(observed.value.result.kind, "completed", `${label}: the child ran to completion`);
	}

	assert.deepEqual(policies, [undefined, undefined]);
});

test("a child that completes normally under a release policy completes and is recorded as finished, not released (#4326)", async () => {
	const h = harness();
	h.original = "completes";

	const taskId = await h.admit("completes");
	const observed = await h.host.waitForTask(taskId);

	assert.ok(observed.ok && observed.value.kind === "settled");
	assert.equal(observed.value.result.kind, "completed");
	const record = await h.waitForLatest("completes:0", (candidate) => candidate.state === "terminal");
	assert.equal(record.terminalStatus, "ok");
	assert.deepEqual(record.waitingOn ?? [], [], "it waits on nothing");
});

test("a child released just as pause stops it is paused, not released (#4326)", async () => {
	const h = harness();
	h.original = "released-on-stop";
	await h.admit("stop-race");
	await h.waitForLatest("stop-race:0", (record) => record.launchLeafId !== undefined);

	const paused = await h.call({ action: "pause", id: "stop-race:0" });

	assert.notEqual(paused.isError, true, text(paused));
	assert.match(text(paused), /Paused worker/);
	const record = await h.waitForLatest("stop-race:0", (candidate) => candidate.state === "terminal");
	assert.equal(record.terminalStatus, "paused");
	assert.deepEqual(record.waitingOn ?? [], [], "it waits on nothing");
});

async function repositoryWithSeed(): Promise<string> {
	const root = makeTempDirectory("subagent-wake-worktree-");
	cleanups.push(() => removeTempDirectory(root));
	await runGitChecked(root, ["init", "-b", "main"]);
	await runGitChecked(root, ["config", "user.name", "Atomic Test"]);
	await runGitChecked(root, ["config", "user.email", "atomic@example.com"]);
	await runGitChecked(root, ["config", "core.autocrlf", "false"]);
	writeFileSync(join(root, "seed.txt"), "seed\n");
	await runGitChecked(root, ["add", "seed.txt"]);
	await runGitChecked(root, ["commit", "--no-gpg-sign", "-m", "initial"]);
	return root;
}

async function childWithDirtyWorktree(h: Harness, runId: string) {
	const repo = await repositoryWithSeed();
	const setup = await createWorktrees(repo, runId, 1);
	const worktree = setup.worktrees[0];
	assert.ok(worktree);
	const run = registerRunWorktrees(runId, setup);
	cleanups.push(() => cleanupWorktrees(setup));
	h.originalGate = Promise.withResolvers<void>();
	const taskId = await h.admit(runId, { cwd: worktree.agentCwd });
	run.release();
	await h.waitForLatest(`${runId}:0`, (record) => record.launchLeafId !== undefined);
	assert.equal(runWorktreeRecord(runId, 0)?.path, worktree.path);
	const draft = join(worktree.agentCwd, "draft.md");
	writeFileSync(draft, "unsaved work\n");
	return { taskId, worktree, draft, repo };
}

test("a released child's worktree with unsaved work is kept for its wake (#4326)", async () => {
	const h = harness();
	h.original = "released";
	const { taskId, draft } = await childWithDirtyWorktree(h, "wt-released");

	h.originalGate?.resolve();
	await settled(h, taskId);
	await h.waitForLatest("wt-released:0", (record) => record.terminalStatus === SUBAGENT_CHILD_RELEASED_STATUS);
	await sleep(KEPT_SETTLE_MS);

	assert.equal(existsSync(draft), true, "the draft is still there for the woken child");
});

test("a child that finishes normally does not keep its worktree (#4326)", async () => {
	const h = harness();
	h.original = "completes";
	const { taskId, worktree, draft, repo } = await childWithDirtyWorktree(h, "wt-finished");
	h.originalGate?.resolve();
	await settled(h, taskId);
	await h.waitForLatest("wt-finished:0", (record) => record.terminalStatus === "ok");
	// The run forgets its worktrees only once its sweep removed every one of them, branch included. Git is not run here
	// before then: on Windows a read of the repository's config while the sweep deletes the branch fails.
	const deadline = Date.now() + RECORD_WAIT_MS;
	while (runWorktreeRecord("wt-finished", 0) !== undefined && Date.now() < deadline) await sleep(10);

	assert.equal(runWorktreeRecord("wt-finished", 0), undefined, "the run's sweep finished");
	assert.equal(existsSync(draft), false, "a finished child's worktree goes with its run");
	assert.equal(existsSync(worktree.path), false);
	assert.equal(
		execFileSync("git", ["branch", "--list", worktree.branch], { cwd: repo, encoding: "utf8" }).trim(),
		"",
		"its branch goes with it",
	);
});

test("the worktree of a child its owner's session closed on keeps its unsaved work for its restoration (#4326)", async () => {
	const h = harness();
	h.original = "waits";
	const { draft } = await childWithDirtyWorktree(h, "wt-owner-closed");

	await h.closeOwnerAndReopen("session-close");
	await sleep(KEPT_SETTLE_MS);

	assert.equal(existsSync(draft), true);
});

const restoreOf = (from: string, to: string): WorktreeRootMapping => ({
	from,
	to,
	snapshotId: "s".repeat(64),
	tree: "t".repeat(40),
	restoredAt: "2026-11-07T00:00:00.000Z",
});

/** What `work` tells the user through the host's warnings, in order. */
async function userNotices(work: () => Promise<void>): Promise<string[]> {
	const notices: string[] = [];
	const registry = globalThis as { __atomicWarnDeprecation?: (message: string) => void };
	const previous = registry.__atomicWarnDeprecation;
	registry.__atomicWarnDeprecation = (message) => notices.push(message);
	try {
		await work();
	} finally {
		registry.__atomicWarnDeprecation = previous;
	}
	return notices;
}

const READ_FILE = "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))";

/** A worktree in the pool an earlier Atomic version restored checkouts into, under a fresh agent folder. */
function earlierPoolWorktree(name = "0e2b9e19de72d07752cd4968-28", agentSubdir = "agent"): string {
	const root = makeTempDirectory("subagent-wake-agent-");
	cleanups.push(() => removeTempDirectory(root));
	const agentDir = join(root, agentSubdir);
	vi.stubEnv("ATOMIC_CODING_AGENT_DIR", agentDir);
	const folder = join(agentDir, "worktree-snapshots", "worktrees", name);
	mkdirSync(folder, { recursive: true });
	return folder;
}

test("an edit a woken child makes after an earlier version restored its checkout elsewhere is what its shell reads, byte for byte", async () => {
	const h = harness();
	const record = await releasedChild(h, "wake-earlier-restore");
	// Atomic before 0.11.0 recorded, with a child launched in a session it had restored elsewhere, a restore of the
	// child's checkout into a worktree of its pool. That worktree is still on disk.
	const restoredInto = earlierPoolWorktree();
	await appendRecord(h, { ...record, worktreeRootMappings: [restoreOf(h.cwd, restoredInto)] });
	const edited = join(h.cwd, "edit-after-resume.txt");
	const bytes = "line one\nline two: ' \" é\n";
	let read: string | undefined;
	h.wokenWork = async (options) => {
		// As the woken child's tools, in its run: its write tool, then its shell reading the same path.
		const cwd = options.cwd ?? h.cwd;
		const write = createWriteToolDefinition(cwd);
		const toolContext = { cwd } as unknown as Parameters<typeof write.execute>[4];
		await write.execute("w", { path: edited, content: bytes }, undefined, undefined, toolContext);
		// Another process reads it at the path the model named, as the shell does: bash, or a plain process on Windows.
		read =
			process.platform === "win32"
				? execFileSync(process.execPath, ["-e", READ_FILE, edited], { encoding: "utf8" })
				: execFileSync("bash", ["-c", 'cat -- "$0"', edited], { encoding: "utf8" });
	};

	const notices = await userNotices(async () => {
		await restored(h, record.childId, MESSAGE_WAKE);
	});

	const canonicalRestoredInto = realpathSync(restoredInto);
	assert.equal(read, bytes);
	assert.equal(existsSync(join(restoredInto, "edit-after-resume.txt")), false, "nothing went to the earlier restore");
	assert.equal(h.runs.at(-1)?.options.cwd, record.cwd, "the child continues where its record says it worked");
	assert.deepEqual(h.runs.at(-1)?.scope, []);
	assert.deepEqual(notices, [
		`atomic-subagents: an earlier Atomic version restored the checkout ${JSON.stringify(h.cwd)} of Background subagent \`${record.intercomTarget}\` (worker) into ${JSON.stringify(canonicalRestoredInto)}, and sent the subagent's file edits under that checkout there. It now edits the checkout itself; inspect anything it wrote before in ${JSON.stringify(canonicalRestoredInto)}.`,
	]);
});

test("a woken child whose record holds no restores is woken as before, with no notice", async () => {
	const h = harness();
	const record = await releasedChild(h, "wake-no-restore");
	assert.equal("worktreeRootMappings" in record, false);

	const notices = await userNotices(async () => {
		await restored(h, record.childId, MESSAGE_WAKE);
	});

	assert.equal(h.runs.at(-1)?.options.cwd, record.cwd);
	assert.deepEqual(h.runs.at(-1)?.scope, []);
	assert.deepEqual(notices, []);
});

test("a woken child names only well-formed earlier restores into its machine's pool that are still there, once each and never through a link", async () => {
	const h = harness();
	const record = await releasedChild(h, "wake-damaged");
	const kept = earlierPoolWorktree("d07f8c3f0a49dbc7a0e72d62-5");
	const pool = dirname(kept);
	const gone = join(pool, "d07f8c3f0a49dbc7a0e72d62-6");
	const outsideRoot = makeTempDirectory("subagent-wake-outside-");
	cleanups.push(() => removeTempDirectory(outsideRoot));
	// A folder that exists but is not in the pool, and a link in the pool, are never looked at as earlier restores.
	const outside = join(outsideRoot, "d07f8c3f0a49dbc7a0e72d62-8");
	mkdirSync(outside, { recursive: true });
	const linked = join(pool, "d07f8c3f0a49dbc7a0e72d62-7");
	symlinkSync(outside, linked, "junction");
	const unnamed = join(pool, "not-a-pool-name");
	mkdirSync(unnamed);
	const { restoredAt: _a, ...withoutRestoredAt } = restoreOf("/a", kept);
	const { tree: _b, ...withoutTree } = restoreOf("/c", kept);
	const { snapshotId: _c, ...withoutSnapshot } = restoreOf("/e", kept);
	const { to: _d, ...withoutTo } = restoreOf("/g", "/h");
	const damaged = [
		restoreOf("/node-a/repo", kept),
		restoreOf("/node-a/repo-duplicate", kept),
		restoreOf("/node-a/repo-real-duplicate", realpathSync(kept)),
		restoreOf("/node-a/relative", "d07f8c3f0a49dbc7a0e72d62-5"),
		restoreOf("/node-a/unc", "\\\\example\\share\\d07f8c3f0a49dbc7a0e72d62-5"),
		restoreOf("/node-a/gone", gone),
		restoreOf("/node-a/outside", outside),
		restoreOf("/node-a/linked", linked),
		restoreOf("/node-a/unnamed", unnamed),
		null,
		{ ...restoreOf("/i", kept), from: 42 },
		withoutTo,
		withoutSnapshot,
		withoutTree,
		withoutRestoredAt,
	] as unknown as SubagentChildRecord["worktreeRootMappings"];
	await appendRecord(h, { ...record, worktreeRootMappings: damaged });

	const notices = await userNotices(async () => {
		await restored(h, record.childId, MESSAGE_WAKE);
	});

	const canonicalKept = realpathSync(kept);
	assert.deepEqual(h.runs.at(-1)?.scope, []);
	assert.equal(notices.length, 1, notices.join("\n"));
	assert.ok(notices[0]?.includes(`restored the checkout "/node-a/repo" of`), notices[0]);
	assert.ok(notices[0]?.includes(`into ${JSON.stringify(canonicalKept)},`), notices[0]);
	assert.equal(notices[0]?.includes("git -C"), false, notices[0]);
});

test("a woken child skips earlier-restore notices when the worktree pool itself is a link", async () => {
	const h = harness();
	const record = await releasedChild(h, "wake-linked-pool");
	const root = makeTempDirectory("subagent-wake-linked-pool-");
	cleanups.push(() => removeTempDirectory(root));
	const realTarget = join(root, "real-pool");
	const entry = join(realTarget, "0e2b9e19de72d07752cd4968-28");
	mkdirSync(entry, { recursive: true });
	const agentDir = join(root, "agent");
	const snapshotsDir = join(agentDir, "worktree-snapshots");
	mkdirSync(snapshotsDir, { recursive: true });
	const linkedPool = join(snapshotsDir, "worktrees");
	symlinkSync(realTarget, linkedPool, "junction");
	vi.stubEnv("ATOMIC_CODING_AGENT_DIR", agentDir);
	await appendRecord(h, {
		...record,
		worktreeRootMappings: [restoreOf(h.cwd, join(linkedPool, "0e2b9e19de72d07752cd4968-28"))],
	});

	const notices = await userNotices(async () => {
		await restored(h, record.childId, MESSAGE_WAKE);
	});

	assert.deepEqual(h.runs.at(-1)?.scope, []);
	assert.deepEqual(notices, []);
});

test("an earlier-restore warning is purely informational and escapes control, line-separator, and bidi characters", async () => {
	const unsafePattern = /[\p{Cc}\u061c\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
	const h = harness();
	const record = await releasedChild(h, "wake-escaped");
	const folder = earlierPoolWorktree("0e2b9e19de72d07752cd4968-29", "agent\u202e it's \u2019dir");
	await appendRecord(h, {
		...record,
		intercomTarget: `${record.intercomTarget}\u009b31m\n\u202e`,
		worktreeRootMappings: [restoreOf("/repo\u001b[31m\u009b32m\u007f\u061c\u2028\u2029\u202e", folder)],
	});

	const notices = await userNotices(async () => {
		await restored(h, record.childId, MESSAGE_WAKE);
	});

	assert.equal(notices.length, 1, notices.join("\n"));
	const line = notices[0]!;
	assert.equal(unsafePattern.test(line), false, line);
	assert.ok(line.includes('"/repo\\u001b[31m\\u009b32m\\u007f\\u061c\\u2028\\u2029\\u202e"'), line);
	assert.ok(line.includes("\\u009b31m\\u000a\\u202e"), line);
	assert.ok(line.includes("agent\\u202e it's \u2019dir"), line);
	assert.equal(line.includes("git -C"), false, line);
	assert.equal(line.includes("git status"), false, line);
});

test("an earlier-restore check refuses an unresolved or swapped pool and probes only beneath the verified canonical parent", async () => {
	const idA = 175_000_000_000_000_001n;
	const idB = 175_000_000_000_000_002n;

	// 1. Unresolved realpath(pool): must refuse without falling back to the unverified spelling or probing children.
	{
		const h = harness();
		const record = await releasedChild(h, "wake-realpath-fails");
		const kept = earlierPoolWorktree("0e2b9e19de72d07752cd4968-31");
		const pool = dirname(kept);
		const probed: string[] = [];
		fsHooks.lstat = (target, options, actual) => {
			probed.push(String(target));
			return actual(target, options);
		};
		fsHooks.realpath = async (target, options, actual) => {
			if (String(target) === pool) throw new Error("EIO");
			return actual(target, options);
		};
		await appendRecord(h, { ...record, worktreeRootMappings: [restoreOf(h.cwd, kept)] });

		const notices = await userNotices(async () => {
			await restored(h, record.childId, MESSAGE_WAKE);
		});

		assert.deepEqual(notices, []);
		assert.equal(
			probed.some((path) => path.endsWith("0e2b9e19de72d07752cd4968-31")),
			false,
			probed.join("\n"),
		);
		fsHooks.lstat = undefined;
		fsHooks.realpath = undefined;
	}

	// 2. Pool directory swapped across realpath with a 64-bit inode colliding as Number: must refuse and never probe children.
	{
		const h = harness();
		const record = await releasedChild(h, "wake-pool-swapped");
		const kept = earlierPoolWorktree("0e2b9e19de72d07752cd4968-32");
		const pool = dirname(kept);
		const realPool = realpathSync(pool);
		const probed: string[] = [];
		let poolCalls = 0;
		fsHooks.lstat = async (target, options, actual) => {
			const text = String(target);
			probed.push(text);
			const result = await actual(target, options);
			if ((text === pool || text === realPool) && (options as { bigint?: boolean } | undefined)?.bigint === true) {
				poolCalls += 1;
				const ino = poolCalls === 1 ? idA : idB;
				return new Proxy(result, {
					get(obj, prop, receiver) {
						if (prop === "ino") return ino;
						const value = Reflect.get(obj, prop, receiver);
						return typeof value === "function" ? value.bind(obj) : value;
					},
				});
			}
			return result;
		};
		await appendRecord(h, { ...record, worktreeRootMappings: [restoreOf(h.cwd, kept)] });

		const notices = await userNotices(async () => {
			await restored(h, record.childId, MESSAGE_WAKE);
		});

		assert.deepEqual(notices, []);
		assert.equal(
			probed.some((path) => path.endsWith("0e2b9e19de72d07752cd4968-32")),
			false,
			probed.join("\n"),
		);
		fsHooks.lstat = undefined;
	}

	// 3. When agentDir sits under a symlinked ancestor, matching a lexical record probes only beneath the verified canonical parent.
	{
		const h = harness();
		const record = await releasedChild(h, "wake-canonical-parent");
		const root = makeTempDirectory("subagent-wake-canonical-");
		cleanups.push(() => removeTempDirectory(root));
		const realAgent = join(root, "real-agent");
		const name = "0e2b9e19de72d07752cd4968-33";
		const realFolder = join(realAgent, "worktree-snapshots", "worktrees", name);
		mkdirSync(realFolder, { recursive: true });
		const aliasAgent = join(root, "alias-agent");
		symlinkSync(realAgent, aliasAgent, "junction");
		vi.stubEnv("ATOMIC_CODING_AGENT_DIR", aliasAgent);
		const lexicalFolder = join(aliasAgent, "worktree-snapshots", "worktrees", name);
		const canonicalFolder = realpathSync(realFolder);
		const probed: string[] = [];
		fsHooks.lstat = (target, options, actual) => {
			probed.push(String(target));
			return actual(target, options);
		};
		await appendRecord(h, { ...record, worktreeRootMappings: [restoreOf(h.cwd, lexicalFolder)] });

		const notices = await userNotices(async () => {
			await restored(h, record.childId, MESSAGE_WAKE);
		});

		assert.equal(notices.length, 1, notices.join("\n"));
		assert.ok(notices[0]?.includes(`into ${JSON.stringify(canonicalFolder)},`), notices[0]);
		assert.equal(probed.includes(lexicalFolder), false, probed.join("\n"));
		assert.equal(probed.includes(canonicalFolder), true, probed.join("\n"));
		fsHooks.lstat = undefined;
	}

	// 4. Pool replaced after initial verification and before probing the first child: child must never be probed.
	{
		const h = harness();
		const record = await releasedChild(h, "wake-pre-probe-swap");
		const kept = earlierPoolWorktree("0e2b9e19de72d07752cd4968-34");
		const pool = dirname(kept);
		const realPool = realpathSync(pool);
		const initPoolLstats = process.platform === "win32" ? 2 : 3;
		const probed: string[] = [];
		let poolCalls = 0;
		fsHooks.lstat = async (target, options, actual) => {
			const text = String(target);
			probed.push(text);
			const result = await actual(target, options);
			if ((text === pool || text === realPool) && (options as { bigint?: boolean } | undefined)?.bigint === true) {
				poolCalls += 1;
				if (poolCalls > initPoolLstats) {
					return new Proxy(result, {
						get(obj, prop, receiver) {
							if (prop === "ino") return idB;
							const value = Reflect.get(obj, prop, receiver);
							return typeof value === "function" ? value.bind(obj) : value;
						},
					});
				}
			}
			return result;
		};
		await appendRecord(h, { ...record, worktreeRootMappings: [restoreOf(h.cwd, kept)] });

		const notices = await userNotices(async () => {
			await restored(h, record.childId, MESSAGE_WAKE);
		});

		assert.deepEqual(notices, []);
		assert.equal(
			probed.some((path) => path.endsWith("0e2b9e19de72d07752cd4968-34")),
			false,
			probed.join("\n"),
		);
		fsHooks.lstat = undefined;
	}

	// 5. Pool replaced during a missing child's lstat: post-probe recheck must stop even on a miss and never probe later children.
	{
		const h = harness();
		const record = await releasedChild(h, "wake-miss-swap");
		const kept = earlierPoolWorktree("0e2b9e19de72d07752cd4968-36");
		const pool = dirname(kept);
		const realPool = realpathSync(pool);
		const missing = join(pool, "0e2b9e19de72d07752cd4968-35");
		const probed: string[] = [];
		let sawMissingProbe = false;
		fsHooks.lstat = async (target, options, actual) => {
			const text = String(target);
			probed.push(text);
			if (text.endsWith("0e2b9e19de72d07752cd4968-35")) sawMissingProbe = true;
			const result = await actual(target, options);
			if (
				sawMissingProbe &&
				(text === pool || text === realPool) &&
				(options as { bigint?: boolean } | undefined)?.bigint === true
			) {
				return new Proxy(result, {
					get(obj, prop, receiver) {
						if (prop === "ino") return idB;
						const value = Reflect.get(obj, prop, receiver);
						return typeof value === "function" ? value.bind(obj) : value;
					},
				});
			}
			return result;
		};
		await appendRecord(h, {
			...record,
			worktreeRootMappings: [restoreOf(h.cwd, missing), restoreOf(h.cwd, kept)],
		});

		const notices = await userNotices(async () => {
			await restored(h, record.childId, MESSAGE_WAKE);
		});

		assert.deepEqual(notices, []);
		assert.equal(
			probed.some((path) => path.endsWith("0e2b9e19de72d07752cd4968-35")),
			true,
			probed.join("\n"),
		);
		assert.equal(
			probed.some((path) => path.endsWith("0e2b9e19de72d07752cd4968-36")),
			false,
			probed.join("\n"),
		);
		fsHooks.lstat = undefined;
	}
});

test("a woken child whose record holds something other than a list of restores is woken in place, with no notice", async () => {
	const h = harness();
	const record = await releasedChild(h, "wake-not-a-list");
	await appendRecord(h, {
		...record,
		worktreeRootMappings: "oops" as unknown as SubagentChildRecord["worktreeRootMappings"],
	});

	const notices = await userNotices(async () => {
		await restored(h, record.childId, MESSAGE_WAKE);
	});

	assert.deepEqual(h.runs.at(-1)?.scope, []);
	assert.deepEqual(notices, []);
});

test("a child launched inside restores runs inside them and records none of them", async () => {
	const h = harness();
	const restore = restoreOf("/node-a/repo", "/node-b/repo");

	const scoped = await withWorktreeRootMappings([restore], () => releasedChild(h, "launch-scoped"));

	assert.deepEqual(h.runs[0]?.scope, [restore], "the launch itself ran inside the restores it was launched in");
	assert.equal("worktreeRootMappings" in scoped, false);
});

test("a woken child whose agent is no longer defined is reported unrestorable, naming the agent (#4329)", async () => {
	const h = harness();
	const record = await releasedChild(h, "wake-agent-gone");
	await appendRecord(h, { ...record, agent: "ghost" });

	const outcome = await restoreSubagentChild(h.deps, h.ctx, record.childId, { prompt: "carry on" });

	assert.equal(outcome.kind, "unrestorable");
	assert.equal(outcome.kind === "unrestorable" ? outcome.reason : "", 'agent "ghost" (project) is no longer defined');
});

test("a woken child launched from a package agent restores it while a user agent of the same full name overrides it (#5991)", async () => {
	const h = harness();
	const record = await releasedChild(h, "wake-package-agent");
	const packageRoot = join(h.cwd, "review-kit");
	const definition = join(packageRoot, "agents", "reviewer.md");
	mkdirSync(dirname(definition), { recursive: true });
	writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "@acme/review-kit" }));
	writeFileSync(definition, "---\nname: reviewer\ndescription: Reviews diffs\n---\nReview.");
	const packageFile = {
		path: definition,
		source: packageRoot,
		scope: "user" as const,
		packageRoot,
		packageName: "@acme/review-kit",
	};
	const override: AgentConfig = {
		...agent,
		name: "acme.review-kit.reviewer",
		source: "user",
		filePath: "override.md",
	};
	Object.assign(h.ctx, { getPackageAgents: () => [packageFile] });
	Object.assign(h.deps, { discoverAgents: () => ({ agents: [agent, override] }) });
	await appendRecord(h, { ...record, agent: "acme.review-kit.reviewer", agentSource: "package" });

	const outcome = await restoreSubagentChild(h.deps, h.ctx, record.childId, { prompt: "carry on" });
	assert.equal(outcome.kind, "restored", JSON.stringify(outcome));

	// Once the package is removed, its agent is gone even though the override still uses the name.
	Object.assign(h.ctx, { getPackageAgents: () => [] });
	const latest = await h.waitForLatest(record.childId, (entry) => entry.terminalStatus !== undefined);
	await appendRecord(h, { ...latest, agent: "acme.review-kit.reviewer", agentSource: "package" });
	const gone = await restoreSubagentChild(h.deps, h.ctx, record.childId, { prompt: "carry on" });
	assert.equal(
		gone.kind === "unrestorable" ? gone.reason : gone.kind,
		'agent "acme.review-kit.reviewer" (package) is no longer defined',
	);
});

test("a woken child recorded without its agent's source names only the agent when it is no longer defined (#4329)", async () => {
	const h = harness();
	const record = await releasedChild(h, "wake-agent-gone-no-source");
	await appendRecord(h, { ...record, agent: "ghost", agentSource: undefined });

	const outcome = await restoreSubagentChild(h.deps, h.ctx, record.childId, { prompt: "carry on" });

	assert.equal(outcome.kind === "unrestorable" ? outcome.reason : "", 'agent "ghost" is no longer defined');
});

test("a child that never started and whose directory is gone here is reported unrestorable, naming the directory (#4329)", async () => {
	const h = harness();
	const record = await releasedChild(h, "wake-never-started");
	const gone = join(h.cwd, "no-such-directory");
	await appendRecord(h, {
		...record,
		cwd: gone,
		childSessionId: undefined,
		childSessionFile: undefined,
		launch: { task: ORIGINAL_TASK },
	});

	const outcome = await restoreSubagentChild(h.deps, h.ctx, record.childId, {
		prompt: "carry on",
		explicitUserResume: true,
	});

	assert.equal(outcome.kind, "unrestorable");
	assert.equal(
		outcome.kind === "unrestorable" ? outcome.reason : "",
		`its working directory no longer exists: ${gone}`,
	);
});

/**
 * Wake a released child waiting on ci-1 with ci-1's result, as the wake handler does: the result is held in its record
 * first, then the child is relaunched. Its woken run stays open at `at` until the returned gate is resolved.
 */
async function wokenByResult(
	h: Harness,
	runId: string,
	result: DetachedToolResult,
	at: "before-start" | "before-save" | "after-save",
): Promise<{ record: SubagentChildRecord; gate: PromiseWithResolvers<void>; held: Promise<void> }> {
	const record = await releasedChild(h, runId);
	await endSessionOnPendingCall(record, h.releasedWaits);
	await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [result]);
	const gate = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	h.wokenGate = { gate, at, held };
	const outcome = await restoreSubagentChild(h.deps, h.ctx, record.childId, {
		...MESSAGE_WAKE,
		toolResults: [result],
		promptless: true,
	});
	assert.equal(outcome.kind, "restored", JSON.stringify(outcome));
	assert.ok(outcome.kind === "restored");
	await h.waitForLatest(record.childId, (latest) => latest.state === "running" && latest.taskId === outcome.taskId);
	return { record, gate, held: held.promise };
}

/** Stop the child with `action`, then resume it and let the resumed run finish. */
async function stopThenResume(h: Harness, childId: string, action: "pause" | "quit"): Promise<void> {
	await h.call({ action, id: childId });
	await h.waitForLatest(childId, (latest) => latest.terminalStatus === (action === "pause" ? "paused" : "quit"));
	h.wokenGate = undefined;
	const runsBefore = h.runs.length;
	await h.call({ action: "resume", id: childId });
	await h.waitForLatest(childId, (latest) => h.runs.length > runsBefore && latest.terminalStatus === "ok");
}

function savedCopies(h: Harness, output: string): number {
	return h.saved.filter((saved) => text({ content: saved.result.content } as SubagentToolResult) === output).length;
}

for (const action of ["pause", "quit"] as const)
	test(`a woken child ${action === "pause" ? "paused" : "quit"} before it saved its wake's result receives that result exactly once when resumed (#5012)`, async () => {
		const h = harness();
		const output = `CI is green (${action})`;
		const { record } = await wokenByResult(h, `wake-${action}-unsaved`, waitResult(output), "before-save");

		await stopThenResume(h, record.childId, action);

		assert.equal(savedCopies(h, output), 1, "the result reaches the child's transcript once, through its resume");
		assert.deepEqual(
			h.latest(record.childId)?.heldToolResults ?? [],
			[],
			"nothing is left held once it was delivered",
		);
	});

test("a woken child paused after it saved its wake's result is not given that result again when resumed (#5012)", async () => {
	const h = harness();
	const output = "CI is green (saved)";
	const { record } = await wokenByResult(h, "wake-pause-saved", waitResult(output), "after-save");

	await stopThenResume(h, record.childId, "pause");

	assert.equal(savedCopies(h, output), 1, "the result saved before the pause is not delivered again");
	const resumed = h.runs.at(-1);
	assert.ok(resumed);
	assert.doesNotMatch(
		JSON.stringify([resumed.task, resumed.options.resumeFollowUps, resumed.options.resumeToolResults]),
		/CI is green \(saved\)/,
	);
});

const DEPLOY_CALL = { toolCallId: "deploy-2", toolName: "wait_for_deploy" } as const;
const LINT_CALL = { toolCallId: "lint-3", toolName: "wait_for_lint" } as const;

function interruptedDeploy(): DetachedToolResult {
	return {
		...DEPLOY_CALL,
		result: { content: [{ type: "text", text: SUBAGENT_INTERRUPTED_BY_RESTART_RESULT }], details: undefined },
		isError: true,
	};
}

/** A released child waiting on ci-1 and deploy-2 is woken by ci-1's result alone: deploy-2 is told "still running". */
async function wokenWhileDeployRuns(
	h: Harness,
	runId: string,
	at: "before-save" | "after-save",
	running: { readonly toolCallId: string; readonly toolName: string } = DEPLOY_CALL,
): Promise<{
	record: SubagentChildRecord;
	gate: PromiseWithResolvers<void>;
	held: Promise<void>;
	woken: RunSyncOptions;
}> {
	h.releasedWaits = [WAIT_CALL, running];
	const woke = await wokenByResult(h, runId, waitResult("ci-1 green"), at);
	const woken = h.runs.at(-1)?.options;
	assert.ok(woken);
	assert.deepEqual(
		woken.resumeToolResults?.map((result) => [
			result.toolCallId,
			text({ content: result.result.content } as SubagentToolResult),
		]),
		[
			["ci-1", "ci-1 green"],
			[running.toolCallId, SUBAGENT_STILL_RUNNING_RESULT],
		],
	);
	return { ...woke, woken };
}

/** Write what a woken run saves: its results, as its session's resumeDetachedTurn does. */
async function saveIntoTranscript(record: SubagentChildRecord, results: readonly DetachedToolResult[]): Promise<void> {
	assert.ok(record.childSessionFile);
	const session = await SessionManager.open(record.childSessionFile, undefined, record.cwd);
	for (const result of results)
		await session.appendMessage({
			role: "toolResult",
			toolCallId: result.toolCallId,
			toolName: result.toolName,
			content: result.result.content,
			isError: result.isError,
			timestamp: Date.now(),
		} as Parameters<SessionManager["appendMessage"]>[0]);
}

/** Atomic restarts: the child's records were written by an earlier owner process, whose detached calls died with it. */
async function restartOwner(h: Harness, childId: string, whileClosed?: () => Promise<void>): Promise<void> {
	await h.closeOwnerAndReopen("session-close");
	// What its sessions wrote before the restart, written once nothing of the earlier process has them open.
	await whileClosed?.();
	const latest = await h.waitForLatest(childId, (record) => record.childSessionFile !== undefined);
	const earlier: SubagentChildRecord = {
		...latest,
		ownerGeneration: "earlier-process",
		...(latest.stillRunning
			? { stillRunning: latest.stillRunning.map((call) => ({ ...call, ownerGeneration: "earlier-process" })) }
			: {}),
	};
	await appendRecord(h, earlier);
	observeSubagentChildRecord(earlier);
}

/** How many times the child's runs were given `message`, as their task or a follow-up. */
/** How often a run gives the child `result` as a late result: in its notice, or as an earlier build's message. */
function lateTimes(run: RunSyncOptions & { task: string }, result: DetachedToolResult): number {
	const legacy = legacyLateToolResultMessage(result);
	return (
		(run.resumeLateToolResults ?? []).filter((late) => isDeepStrictEqual(late, result)).length +
		[run.task, ...(run.resumeFollowUps ?? [])].filter((text) => text === legacy).length
	);
}

function toldTimes(h: Harness, result: DetachedToolResult): number {
	return h.runs.filter((run) => lateTimes({ ...run.options, task: run.task }, result) > 0).length;
}

function told(run: RunSyncOptions & { task: string }): string {
	return JSON.stringify([run.task, run.resumeFollowUps, run.resumeToolResults, run.resumeLateToolResults]);
}

test("a call a wake answered still running is reported interrupted when Atomic restarts before the woken child saved its results (#5014)", async () => {
	const h = harness();
	const { record } = await wokenWhileDeployRuns(h, "still-running-unsaved", "before-save");

	await restartOwner(h, record.childId);
	h.wokenGate = undefined;
	const [outcome] = await restoreSubagentChildren(h.deps, h.ctx);
	assert.equal(outcome?.kind, "restored", JSON.stringify(outcome));
	const run = h.runs.at(-1);
	assert.ok(run);

	assert.deepEqual(run.options.resumeToolResults, [waitResult("ci-1 green"), interruptedDeploy()]);
	assert.deepEqual(run.options.stillRunning, [], "deploy-2 is no longer tracked once it is reported interrupted");
});

test("a woken run that waits as long as it likes before saving its results has written nothing the restore reads as an answer (#5014)", async () => {
	const h = harness();
	const { record, held } = await wokenWhileDeployRuns(h, "still-running-waits", "before-save");
	// Under load the restart came after the woken run's session had started: wait for the run to wait, then restart.
	await held;
	assert.ok(record.childSessionFile);
	const transcript = (
		await SessionManager.open(record.childSessionFile, undefined, record.cwd)
	).buildSessionProjection().messages;
	assert.equal(transcript.at(-1)?.role, "assistant", "a promptless wake writes nothing before the results it saves");

	await restartOwner(h, record.childId);
	h.wokenGate = undefined;
	const [outcome] = await restoreSubagentChildren(h.deps, h.ctx);
	assert.equal(outcome?.kind, "restored", JSON.stringify(outcome));
	const run = h.runs.at(-1);
	assert.ok(run);

	assert.deepEqual(run.options.resumeToolResults, [waitResult("ci-1 green"), interruptedDeploy()]);
	assert.deepEqual(run.options.stillRunning, [], "deploy-2 is no longer tracked once it is reported interrupted");
});

test("a call a wake answered still running is reported interrupted when Atomic restarts after the woken child saved its results (#5014)", async () => {
	const h = harness();
	const { record, woken } = await wokenWhileDeployRuns(h, "still-running-saved", "after-save");

	await restartOwner(h, record.childId, () => saveIntoTranscript(record, woken.resumeToolResults ?? []));
	h.wokenGate = undefined;
	const [outcome] = await restoreSubagentChildren(h.deps, h.ctx);
	assert.equal(outcome?.kind, "restored", JSON.stringify(outcome));
	const run = h.runs.at(-1);
	assert.ok(run);

	assert.deepEqual(
		run.options.resumeLateToolResults,
		[interruptedDeploy()],
		"the restored child reads in a notice that deploy-2 died with the restart",
	);
	assert.equal(toldTimes(h, interruptedDeploy()), 1);
	assert.doesNotMatch(
		told({ ...run.options, task: run.task }),
		/ci-1 green/,
		"ci-1's saved result is not given again",
	);
});

test("a call a wake answered still running is reported interrupted after a restart even when the child was released again for another call (#5014)", async () => {
	const h = harness();
	h.wokenReleasedOn = [LINT_CALL];
	const { record, gate, woken } = await wokenWhileDeployRuns(h, "still-running-rereleased", "after-save");
	gate.resolve();
	const released = await h.waitForLatest(
		record.childId,
		(latest) =>
			latest.terminalStatus === SUBAGENT_CHILD_RELEASED_STATUS && latest.waitingOn?.[0]?.toolCallId === "lint-3",
	);
	h.wokenReleasedOn = undefined;
	h.wokenGate = undefined;

	await restartOwner(h, record.childId, async () => {
		await saveIntoTranscript(record, woken.resumeToolResults ?? []);
		await endSessionOnPendingCall(released, [LINT_CALL]);
	});
	const lint: DetachedToolResult = { ...waitResult("lint clean"), ...LINT_CALL };
	const run = await restored(h, record.childId, {
		...MESSAGE_WAKE,
		toolResults: [lint],
		promptless: true,
	});

	assert.deepEqual(run.resumeToolResults, [lint]);
	assert.deepEqual(run.resumeLateToolResults, [interruptedDeploy()]);
	assert.equal(toldTimes(h, interruptedDeploy()), 1);
});

test("a child that finished after a wake told it a call is still running is woken after a restart to learn the call was interrupted (#5014)", async () => {
	const h = harness();
	const { record, gate, woken } = await wokenWhileDeployRuns(h, "still-running-finished", "after-save");
	gate.resolve();
	await h.waitForLatest(record.childId, (latest) => latest.state === "terminal" && latest.terminalStatus === "ok");
	h.wokenGate = undefined;
	await restartOwner(h, record.childId, () => saveIntoTranscript(record, woken.resumeToolResults ?? []));

	const dispatcher = agentWakeDispatcher();
	const stop = bindReleasedChildWakes(h.deps, h.ctx, h.deps.pi.events, dispatcher);
	cleanups.push(async () => stop());
	const interrupted = interruptedDeploy();
	const done = await h.waitForLatest(
		record.childId,
		(latest) => toldTimes(h, interrupted) > 0 && latest.state === "terminal" && latest.terminalStatus === "ok",
	);
	await dispatcher.whenIdle();

	assert.equal(toldTimes(h, interrupted), 1);
	assert.deepEqual(done.heldToolResults ?? [], [], "nothing is left held once the child was told");
	assert.deepEqual(done.stillRunning ?? [], [], "the interrupted call is no longer tracked as running");
});

for (const question of [
	{ toolCallId: "ask-2", toolName: "contact_supervisor" },
	{ toolCallId: "ask-2", toolName: "intercom" },
] as const) {
	test(`a child that finished after a wake told it its ${question.toolName} question is still running is not relaunched after a restart for it (#6168)`, async () => {
		const h = harness();
		const { record, gate, woken } = await wokenWhileDeployRuns(
			h,
			`question-${question.toolName}`,
			"after-save",
			question,
		);
		gate.resolve();
		await h.waitForLatest(record.childId, (latest) => latest.state === "terminal" && latest.terminalStatus === "ok");
		h.wokenGate = undefined;
		await restartOwner(h, record.childId, () => saveIntoTranscript(record, woken.resumeToolResults ?? []));
		const runs = h.runs.length;

		const dispatcher = agentWakeDispatcher();
		const stop = bindReleasedChildWakes(h.deps, h.ctx, h.deps.pi.events, dispatcher);
		cleanups.push(async () => stop());
		const held = await h.waitForLatest(record.childId, (latest) => (latest.heldToolResults ?? []).length > 0);
		await dispatcher.whenIdle();
		await sleep(KEPT_SETTLE_MS);

		assert.equal(h.runs.length, runs, "the finished child is not relaunched for its question");
		const latest = h.latest(record.childId);
		assert.equal(latest?.state, "terminal");
		assert.equal(latest?.terminalStatus, "ok");
		// Its next wake or resume still tells it, once, that the question was interrupted.
		assert.deepEqual(heldAsArrived(held.heldToolResults), [
			{
				...question,
				result: { content: [{ type: "text", text: SUBAGENT_INTERRUPTED_BY_RESTART_RESULT }], details: undefined },
				isError: true,
			},
		]);
		assert.deepEqual(held.stillRunning ?? [], [], "the interrupted question is no longer tracked as running");
	});
}

test("a woken child whose run saved its results and then lost its owner is not given them again when restored (#5012)", async () => {
	const h = harness();
	const result = waitResult("ci-1 green: run /deploy now");
	const { record } = await wokenByResult(h, "saved-then-closed", result, "before-save");
	// Its session saved the result, and Atomic closed while the turn it continued still ran.
	await h.closeOwnerAndReopen("session-close");
	await saveIntoTranscript(record, [result]);
	await h.waitForLatest(record.childId, (latest) => latest.state === "running");
	h.wokenGate = undefined;

	const [outcome] = await restoreSubagentChildren(h.deps, h.ctx);
	assert.equal(outcome?.kind, "restored", JSON.stringify(outcome));
	const run = h.runs.at(-1);
	assert.ok(run);

	assert.doesNotMatch(told({ ...run.options, task: run.task }), /run \/deploy now/);
	assert.deepEqual(h.latest(record.childId)?.heldToolResults ?? [], [], "nothing already delivered stays held");
});

test("a woken child whose run saved its results and then failed is not given them again by its next wake (#5012)", async () => {
	const h = harness();
	h.wokenFails = true;
	const result = waitResult("ci-1 green: run /deploy now");
	const { record, gate } = await wokenByResult(h, "saved-then-failed", result, "before-save");
	gate.resolve();
	const failed = await h.waitForLatest(record.childId, (latest) => latest.terminalStatus === "error");
	assert.ok(failed.taskId);
	await settled(h, failed.taskId);
	// It had saved the result before it failed.
	await saveIntoTranscript(record, [result]);
	h.wokenFails = undefined;
	h.wokenGate = undefined;

	const run = await restored(h, record.childId, { prompt: "a new message", message: "a new message" });

	assert.doesNotMatch(told(run), /run \/deploy now/);
	assert.deepEqual(h.latest(record.childId)?.heldToolResults ?? [], []);
});

test("a result for a call the child was told is still running still reaches it, in its late-result notice (#5012)", async () => {
	const h = harness();
	const record = await endedOnPendingCall(h, "late-after-still-running");
	await saveIntoTranscript(record, [stillRunning]);
	const late = waitResult("/deploy now");

	const run = await restored(h, record.childId, {
		...MESSAGE_WAKE,
		toolResults: [late],
		promptless: true,
	});

	assert.deepEqual(run.resumeLateToolResults, [late]);
	assert.equal(lateTimes(run, late), 1);
});

test("a late result the child read before a compaction took it out of its context is not given to it again (#5012)", async () => {
	const h = harness();
	const record = await endedOnPendingCall(h, "late-read-compacted");
	await saveIntoTranscript(record, [stillRunning]);
	const late = waitResult("/deploy now");
	assert.ok(record.childSessionFile);
	const session = await SessionManager.open(record.childSessionFile, undefined, record.cwd);
	await session.appendMessage({ role: "user", content: legacyLateToolResultMessage(late), timestamp: Date.now() });
	await session.appendCompaction("summary", null, 100, {
		strategy: "verbatim-lines",
		promptVersion: 7,
		parameters: { query: "" },
		stats: {
			linesBefore: 1,
			linesDeleted: 1,
			linesKept: 0,
			rangeCount: 1,
			tokensBefore: 100,
			tokensAfter: 10,
			percentReduction: 90,
		},
		form: "cleared",
	});
	await session.appendMessage({ role: "user", content: "after compaction", timestamp: Date.now() });
	// A later run of the child launched after it read the result.
	const leaf = session.getLeafId();
	assert.ok(leaf);
	const relaunched = { ...record, launchLeafId: leaf, launchLeafSeq: session.getEntrySeq(leaf) };
	await appendRecord(h, relaunched);
	observeSubagentChildRecord(relaunched);
	await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [late]);

	const run = await restored(h, record.childId, { prompt: "a new message", message: "a new message" });

	assert.doesNotMatch(told(run), /deploy now/);
	assert.deepEqual(h.latest(record.childId)?.heldToolResults ?? [], []);
});

for (const compacted of [false, true])
	test(`a late result for a call that reused an earlier call's id reaches the child once${compacted ? ", after a compaction" : ""} (#3274)`, async () => {
		const h = harness();
		const record = await releasedChild(h, `reused-call-id-${compacted}`);
		assert.ok(record.childSessionFile);
		// An earlier call under the same id (a provider numbering each response's calls from 0), answered with its own
		// result.
		await endSessionOnPendingCall(record);
		const session = await SessionManager.open(record.childSessionFile, undefined, record.cwd);
		await session.appendMessage({
			role: "toolResult",
			toolCallId: WAIT_CALL.toolCallId,
			toolName: WAIT_CALL.toolName,
			content: [{ type: "text", text: "run 6 passed" }],
			isError: false,
			timestamp: Date.now(),
		});
		await session.appendMessage({ role: "user", content: "now watch run 7", timestamp: Date.now() });
		if (compacted)
			await session.appendCompaction("summary", null, 100, {
				strategy: "verbatim-lines",
				promptVersion: 7,
				parameters: { query: "" },
				stats: {
					linesBefore: 1,
					linesDeleted: 1,
					linesKept: 0,
					rangeCount: 1,
					tokensBefore: 100,
					tokensAfter: 10,
					percentReduction: 90,
				},
				form: "cleared",
			});
		await endSessionOnPendingCall(record);
		await saveIntoTranscript(record, [stillRunning]);
		const late = waitResult("run 7 deployed");
		await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [late]);

		const run = await restored(h, record.childId, { prompt: "a new message", message: "a new message" });

		assert.equal(lateTimes(run, late), 1, "the result it never read reaches it once");
	});

/**
 * A released child whose wake gave its run the late result `late`, which the run read in its notice, while the owner's
 * record that lets the result go was lost (Atomic stopped, or the write failed): the record holds what it held as the
 * run started. Then the child made another call a provider gave the same id, and waits on it.
 */
async function readButNotReleased(h: Harness, runId: string) {
	const record = await endedOnPendingCall(h, runId);
	await saveIntoTranscript(record, [stillRunning]);
	const late = waitResult("run 7 deployed");
	await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [late]);

	const first = await restored(h, record.childId, { prompt: "a new message", message: "a new message" });
	assert.equal(lateTimes(first, late), 1);
	assert.ok(record.childSessionFile);
	const transcript = await SessionManager.open(record.childSessionFile, undefined, record.cwd);
	assert.ok(
		transcript
			.getBranch()
			.some((entry) => entry.type === "custom_message" && entry.customType === SUBAGENT_LATE_TOOL_RESULT_TYPE),
		"its run saved the notice",
	);
	const records = h.sessionManager
		.getEntries()
		.flatMap((entry) =>
			entry.type === "custom" && entry.customType === SUBAGENT_CHILD_RECORD_TYPE
				? [entry.data as SubagentChildRecord]
				: [],
		)
		.filter((written) => written.childId === record.childId);
	const holding = records.findLast((written) => (written.heldToolResults?.length ?? 0) > 0);
	assert.ok(holding?.heldToolResults);
	const heldAsTheRunStarted = Object.fromEntries(
		Object.entries(holding).filter(([field]) => field.startsWith("heldToolResult")),
	);
	const lost = { ...h.latest(record.childId), ...heldAsTheRunStarted } as SubagentChildRecord;
	await appendRecord(h, lost);
	observeSubagentChildRecord(lost);
	await endSessionOnPendingCall(record);
	return { record, late };
}

for (const newer of ["told it is still running", "waiting on it"] as const)
	test(`a late result a run read whose release its owner did not record is not given again after a newer call with its id, ${newer} (#3274)`, async () => {
		const h = harness();
		const { record } = await readButNotReleased(h, `unrecorded-release-${newer.split(" ")[0]}`);
		if (newer === "told it is still running") await saveIntoTranscript(record, [stillRunning]);

		const second = await restored(h, record.childId, { prompt: "another message", message: "another message" });

		assert.doesNotMatch(told(second), /run 7 deployed/, "neither again nor as the newer call's result");
		assert.deepEqual(h.latest(record.childId)?.heldToolResults ?? [], [], "it is let go");
	});

test("the result of a newer call a provider gave the id of one whose result a run read but whose release was not recorded reaches that call (#3274)", async () => {
	const h = harness();
	const { record, late } = await readButNotReleased(h, "newer-call-result");
	// The newer call's own result arrives while the earlier one is still held.
	const newer = waitResult("run 8 passed");
	await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [newer]);

	const second = await restored(h, record.childId, { ...MESSAGE_WAKE, toolResults: [newer], promptless: true });

	assert.deepEqual(second.resumeToolResults, [newer], "the newer call's own result answers it");
	assert.equal(lateTimes(second, late), 0);
	assert.doesNotMatch(told(second), /run 7 deployed/);
	assert.deepEqual(h.latest(record.childId)?.heldToolResults ?? [], [], "both are let go once read");
});

test("a held result for an older call than the one its child waits on with that id is read late, and that call is tracked as still running (#3274)", async () => {
	const h = harness();
	const record = await endedOnPendingCall(h, "older-call-result");
	assert.ok(record.childSessionFile);
	const callEntries = async () =>
		(await SessionManager.open(record.childSessionFile!, undefined, record.cwd))
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.content.some((part) => part.type === "toolCall" && part.id === WAIT_CALL.toolCallId),
			)
			.map((entry) => entry.id);
	const [olderCall] = await callEntries();
	assert.ok(olderCall);
	const older = waitResult("run 7 deployed");
	await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [older]);
	// A wake bound it to its call and gave it to a run that read nothing (as a child restored paused), and the child then
	// made another call a provider gave the same id.
	const heldSeq = h.latest(record.childId)?.heldToolResults?.[0]?.heldSeq;
	assert.ok(heldSeq !== undefined);
	await bindSubagentChildHeldToolResults(
		h.deps.pi,
		record.owner.sessionId,
		record.childId,
		new Map([[heldSeq, olderCall]]),
	);
	await saveIntoTranscript(record, [stillRunning]);
	await endSessionOnPendingCall(record);

	const run = await restored(h, record.childId, { prompt: "a new message", message: "a new message" });

	assert.equal(lateTimes(run, older), 1, "read late");
	assert.deepEqual(run.resumeToolResults, [stillRunning], "never the newer call's result");
	const [, newerCall] = await callEntries();
	assert.deepEqual(run.stillRunning, [
		{ ...WAIT_CALL, ownerGeneration: SUBAGENT_OWNER_GENERATION, callEntryId: newerCall },
	]);
});

test("the result of the newer call that arrives while a run reads an older call's result with its id is kept, and wakes the child once that run ends (#3274)", async () => {
	const h = harness();
	const record = await endedOnPendingCall(h, "newer-arrives-during-run");
	assert.ok(record.childSessionFile);
	const [olderCall] = (await SessionManager.open(record.childSessionFile, undefined, record.cwd))
		.getBranch()
		.filter(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				entry.message.content.some((part) => part.type === "toolCall" && part.id === WAIT_CALL.toolCallId),
		)
		.map((entry) => entry.id);
	assert.ok(olderCall);
	const older = waitResult("run 7 deployed");
	await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [older]);
	const heldSeq = h.latest(record.childId)?.heldToolResults?.[0]?.heldSeq;
	assert.ok(heldSeq !== undefined);
	await bindSubagentChildHeldToolResults(
		h.deps.pi,
		record.owner.sessionId,
		record.childId,
		new Map([[heldSeq, olderCall]]),
	);
	await saveIntoTranscript(record, [stillRunning]);
	await endSessionOnPendingCall(record);
	const dispatcher = agentWakeDispatcher();
	const stop = bindReleasedChildWakes(h.deps, h.ctx, h.deps.pi.events, dispatcher);
	cleanups.push(async () => stop());
	const gate = Promise.withResolvers<void>();
	h.wokenGate = { gate, at: "before-save" };
	const outcome = await restoreSubagentChild(h.deps, h.ctx, record.childId, {
		prompt: "a new message",
		message: "a new message",
	});
	assert.ok(outcome.kind === "restored", JSON.stringify(outcome));
	await h.waitForLatest(record.childId, (latest) => latest.state === "running" && latest.taskId === outcome.taskId);
	const runs = h.runs.length;

	// The newer call's own result arrives while that run still runs: it is held for the child.
	const newer = waitResult("run 8 passed");
	await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [newer]);
	h.wokenGate = undefined;
	gate.resolve();
	await settled(h, outcome.taskId);

	const woken = await h.waitForLatest(
		record.childId,
		(latest) => latest.taskId !== outcome.taskId && latest.state === "terminal",
	);
	await dispatcher.whenIdle();
	assert.ok(woken.taskId);
	assert.equal(h.runs.length, runs + 1, "woken once more, for the newer call's result");
	const run = h.runs.at(-1);
	assert.ok(run);
	assert.equal(lateTimes({ ...run.options, task: run.task }, newer), 1, "given to the child");
	assert.equal(lateTimes({ ...run.options, task: run.task }, older), 0);
});

function ownerRecordsOf(h: Harness, childId: string): SubagentChildRecord[] {
	return h.sessionManager
		.getEntries()
		.flatMap((entry) =>
			entry.type === "custom" && entry.customType === SUBAGENT_CHILD_RECORD_TYPE
				? [entry.data as SubagentChildRecord]
				: [],
		)
		.filter((written) => written.childId === childId);
}

async function callEntriesOf(record: SubagentChildRecord): Promise<string[]> {
	assert.ok(record.childSessionFile);
	return (await SessionManager.open(record.childSessionFile, undefined, record.cwd))
		.getBranch()
		.filter(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				entry.message.content.some((part) => part.type === "toolCall" && part.id === WAIT_CALL.toolCallId),
		)
		.map((entry) => entry.id);
}

test("a wake whose child was paused before it ran writes nothing for the results it read back (#3274)", async () => {
	const h = harness();
	const record = await endedOnPendingCall(h, "paused-before-run");
	await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [waitResult("built")]);
	const written = ownerRecordsOf(h, record.childId).length;

	const outcome = await restoreSubagentChild(h.deps, h.ctx, record.childId, { prompt: "continue" }, () =>
		h.latest(record.childId),
	);

	assert.equal(outcome.kind, "terminal", JSON.stringify(outcome));
	assert.equal(ownerRecordsOf(h, record.childId).length, written, "no record written");
	assert.equal(h.latest(record.childId)?.heldToolResultCalls, undefined);
});

test("a wake that gives an earlier call's result late keeps tracking a later call with its id that is still running (#3274)", async () => {
	const h = harness();
	const record = await endedOnPendingCall(h, "later-still-running");
	await saveIntoTranscript(record, [stillRunning]);
	await endSessionOnPendingCall(record);
	await saveIntoTranscript(record, [stillRunning]);
	const [earlierCall, laterCall] = await callEntriesOf(record);
	assert.ok(earlierCall && laterCall);
	const earlier = waitResult("run 7 deployed");
	await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [earlier]);
	const seq = h.latest(record.childId)?.heldToolResults?.[0]?.heldSeq;
	assert.ok(seq !== undefined);
	await bindSubagentChildHeldToolResults(
		h.deps.pi,
		record.owner.sessionId,
		record.childId,
		new Map([[seq, earlierCall]]),
	);
	const latest = h.latest(record.childId);
	assert.ok(latest);
	const later = { ...WAIT_CALL, ownerGeneration: SUBAGENT_OWNER_GENERATION, callEntryId: laterCall };
	const tracked: SubagentChildRecord = { ...latest, stillRunning: [later] };
	await appendRecord(h, tracked);
	observeSubagentChildRecord(tracked);

	const run = await restored(h, record.childId, { prompt: "a new message", message: "a new message" });

	assert.equal(lateTimes(run, earlier), 1);
	assert.deepEqual(run.stillRunning, [later], "the later call is still running");
});

test("a call a wake answers still running is tracked by the entry that issued it, read from the transcript (#3274)", async () => {
	const h = harness();
	const record = await endedOnPendingCall(h, "tracked-by-entry");
	await saveIntoTranscript(record, [waitResult("run 6 passed")]);
	await endSessionOnPendingCall(record);
	const [, laterCall] = await callEntriesOf(record);
	assert.ok(laterCall);

	const run = await restored(h, record.childId, { prompt: "a new message", message: "a new message" });

	assert.deepEqual(run.stillRunning, [
		{ ...WAIT_CALL, ownerGeneration: SUBAGENT_OWNER_GENERATION, callEntryId: laterCall },
	]);
});

test("a woken child's run is told which entry issued its late result's call, as the restore read it back (#3274)", async () => {
	const h = harness();
	const record = await releasedChild(h, "late-call-entry");
	assert.ok(record.childSessionFile);
	// An earlier call under the same id, answered with its own result, then the call the late result is for.
	await endSessionOnPendingCall(record);
	await saveIntoTranscript(record, [waitResult("run 6 passed")]);
	await endSessionOnPendingCall(record);
	await saveIntoTranscript(record, [stillRunning]);
	const session = await SessionManager.open(record.childSessionFile, undefined, record.cwd);
	const calls = session
		.getBranch()
		.filter(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				entry.message.content.some((part) => part.type === "toolCall" && part.id === WAIT_CALL.toolCallId),
		)
		.map((entry) => entry.id);
	assert.equal(calls.length, 2);
	const late = waitResult("run 7 deployed");
	await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [late]);

	const run = await restored(h, record.childId, { prompt: "a new message", message: "a new message" });

	assert.equal(lateTimes(run, late), 1);
	assert.deepEqual(run.resumeLateToolResultCalls, [calls[1]], "the newer call's entry");
});

test("a late result the child already read as a message is not given to it again (#5012)", async () => {
	const h = harness();
	const record = await endedOnPendingCall(h, "late-already-read");
	await saveIntoTranscript(record, [stillRunning]);
	const late = waitResult("/deploy now");
	assert.ok(record.childSessionFile);
	const session = await SessionManager.open(record.childSessionFile, undefined, record.cwd);
	await session.appendMessage({ role: "user", content: legacyLateToolResultMessage(late), timestamp: Date.now() });
	await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [late]);

	const run = await restored(h, record.childId, { prompt: "a new message", message: "a new message" });

	assert.doesNotMatch(told(run), /deploy now/);
	assert.deepEqual(h.latest(record.childId)?.heldToolResults ?? [], []);
});

test("a restart turns only the calls an earlier owner process told still running into held interrupted results, keeping any real result (#5014)", async () => {
	const h = harness();
	const record = await releasedChild(h, "convert-still-running");
	const current = { toolCallId: "build-4", toolName: "wait_for_build", ownerGeneration: "this-process" };
	const lint: DetachedToolResult = { ...waitResult("lint clean"), ...LINT_CALL };
	const marked: SubagentChildRecord = {
		...record,
		heldToolResults: [lint],
		stillRunning: [
			{ ...DEPLOY_CALL, ownerGeneration: "earlier-process" },
			{ ...LINT_CALL, ownerGeneration: "earlier-process" },
			current,
		],
	};
	await appendRecord(h, marked);
	observeSubagentChildRecord(marked);

	const held = await holdInterruptedStillRunningCalls(
		h.deps.pi,
		record.owner.sessionId,
		record.childId,
		"this-process",
		interruptedStillRunningResult,
	);

	assert.deepEqual(heldAsArrived(held?.heldToolResults), [lint, interruptedDeploy()]);
	assert.deepEqual(held?.stillRunning, [current]);
	assert.equal(
		await holdInterruptedStillRunningCalls(
			h.deps.pi,
			record.owner.sessionId,
			record.childId,
			"this-process",
			interruptedStillRunningResult,
		),
		undefined,
		"nothing is written once nothing is left to report",
	);
});

test("a restart tells a call it was still running nothing more while its result, bound to it by a wake, is held (#3274)", async () => {
	const h = harness();
	const record = await releasedChild(h, "bound-still-running");
	const deploy: DetachedToolResult = { ...waitResult("deployed"), ...DEPLOY_CALL };
	await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [deploy]);
	const seq = h.latest(record.childId)?.heldToolResults?.[0]?.heldSeq;
	assert.ok(seq !== undefined);
	// A wake bound it to the call told it was still running, then lost its process before a run took it.
	await bindSubagentChildHeldToolResults(
		h.deps.pi,
		record.owner.sessionId,
		record.childId,
		new Map([[seq, "deploy-entry"]]),
	);
	const latest = h.latest(record.childId);
	assert.ok(latest);
	const marked: SubagentChildRecord = {
		...latest,
		stillRunning: [{ ...DEPLOY_CALL, ownerGeneration: "earlier-process" }],
	};
	await appendRecord(h, marked);
	observeSubagentChildRecord(marked);

	const held = await holdInterruptedStillRunningCalls(
		h.deps.pi,
		record.owner.sessionId,
		record.childId,
		"this-process",
		interruptedStillRunningResult,
	);

	assert.deepEqual(heldAsArrived(held?.heldToolResults), [deploy]);
	assert.deepEqual(held?.stillRunning, []);
});

test("a wake keeps tracking the calls the child was told are still running until their results reach it (#5014)", async () => {
	const h = harness();
	const record = await releasedChild(h, "track-still-running");
	await endSessionOnPendingCall(record, [WAIT_CALL, LINT_CALL]);
	const build = { toolCallId: "build-4", toolName: "wait_for_build" } as const;
	const tracked: SubagentChildRecord = {
		...record,
		// lint-3 was told so before too: its call is still pending, so this wake tells it again.
		stillRunning: [
			{ ...DEPLOY_CALL, ownerGeneration: SUBAGENT_OWNER_GENERATION },
			{ ...LINT_CALL, ownerGeneration: SUBAGENT_OWNER_GENERATION },
			{ ...build, ownerGeneration: SUBAGENT_OWNER_GENERATION },
		],
	};
	await appendRecord(h, tracked);
	observeSubagentChildRecord(tracked);
	const deployed: DetachedToolResult = { ...waitResult("deployed"), ...DEPLOY_CALL };

	const run = await restored(h, record.childId, {
		...MESSAGE_WAKE,
		toolResults: [waitResult("ci-1 green"), deployed],
		promptless: true,
	});

	// Told again, it is tracked by the entry that issued it (#3274).
	const lintCall = (await callEntriesOf(record)).at(-1);
	assert.deepEqual(run.stillRunning, [
		{ ...build, ownerGeneration: SUBAGENT_OWNER_GENERATION },
		{ ...LINT_CALL, ownerGeneration: SUBAGENT_OWNER_GENERATION, callEntryId: lintCall },
	]);
	assert.deepEqual(h.latest(record.childId)?.stillRunning, run.stillRunning);
});

test("a late result a woken child was stopped before reading reaches it once when resumed (#5012)", async () => {
	const h = harness();
	const record = await releasedChild(h, "late-unread");
	await endSessionOnPendingCall(record);
	await saveIntoTranscript(record, [stillRunning]);
	const late = waitResult("/deploy now");
	await recordSubagentChildHeldToolResults(h.deps.pi, record.owner.sessionId, record.childId, [late]);
	h.wokenGate = { gate: Promise.withResolvers<void>(), at: "before-start" };
	const outcome = await restoreSubagentChild(h.deps, h.ctx, record.childId, {
		...MESSAGE_WAKE,
		toolResults: [late],
		promptless: true,
	});
	assert.equal(outcome.kind, "restored", JSON.stringify(outcome));
	assert.ok(outcome.kind === "restored");
	await h.waitForLatest(record.childId, (latest) => latest.state === "running" && latest.taskId === outcome.taskId);

	await stopThenResume(h, record.childId, "pause");

	const run = h.runs.at(-1);
	assert.ok(run);
	assert.equal(lateTimes({ ...run.options, task: run.task }, late), 1);
});

for (const saved of [false, true])
	test(`a still-running call is reported interrupted once when the owner's wakes are bound as its child is restored, ${saved ? "after" : "before"} the woken child saved its results (#5014)`, async () => {
		const h = harness();
		const { record, woken } = await wokenWhileDeployRuns(
			h,
			`still-running-bound-${saved}`,
			saved ? "after-save" : "before-save",
		);
		await restartOwner(h, record.childId, async () => {
			if (saved) await saveIntoTranscript(record, woken.resumeToolResults ?? []);
		});
		h.wokenGate = undefined;

		// Starting up binds the owner's wakes, which report the call, while its restore reads the child's record.
		const dispatcher = agentWakeDispatcher();
		const stop = bindReleasedChildWakes(h.deps, h.ctx, h.deps.pi.events, dispatcher);
		cleanups.push(async () => stop());
		const [outcome] = await restoreSubagentChildren(h.deps, h.ctx);
		assert.equal(outcome?.kind, "restored", JSON.stringify(outcome));
		assert.ok(outcome?.kind === "restored");
		await settled(h, outcome.taskId);
		await dispatcher.whenIdle();
		const run = h.runs.at(-1);
		assert.ok(run);

		if (saved) assert.deepEqual(run.options.resumeLateToolResults, [interruptedDeploy()]);
		else assert.deepEqual(run.options.resumeToolResults, [waitResult("ci-1 green"), interruptedDeploy()]);
		assert.equal(
			h.runs.filter((item) =>
				told({ ...item.options, task: item.task }).includes("interrupted when Atomic restarted"),
			).length,
			1,
			"told once",
		);
	});

test("a wake by a result its child's transcript already holds prompts nothing, not even the wake prompt (#5012)", async () => {
	const h = harness();
	const record = await releasedChild(h, "wake-saved-result");

	const run = await restored(h, record.childId, { ...MESSAGE_WAKE, toolResults: [], promptless: true });

	assert.deepEqual(run.resumeToolResults, []);
	assert.equal(run.skipTaskPrompt, true, "nothing to continue and nothing to read: no request");
	assert.equal(run.resumeTaskFallback, undefined);
	assert.notEqual(run.task, SUBAGENT_RELEASED_WAKE_PROMPT);
});
