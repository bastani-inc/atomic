import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, test, vi } from "vitest";
import { AgentSession } from "../../packages/coding-agent/src/core/agent-session.js";
import type { ResourceAdmission } from "../../packages/coding-agent/src/core/sdk-types.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import {
	DefaultResourceLoader,
	isSessionStartConfigError,
	isSessionStartTimeoutError,
	rehydrateSessionStartError,
	type SessionStartTimeoutError,
} from "../../packages/coding-agent/src/index.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agent-types.js";
import { type AttemptOutcome, SubagentControlRuntime } from "../../packages/subagents/src/runs/inprocess/runner.js";
import {
	SATURATED_LOOP_TURN_MS,
	SESSION_START_MIN_LOOP_TURNS,
	type SessionStartProgress,
} from "../../packages/subagents/src/runs/inprocess/session-start-budget.js";
import {
	describeSubagentStart,
	type SubagentStartProgress,
} from "../../packages/subagents/src/runs/shared/start-progress.js";
import type { SingleResult, TaskExecutionHooks } from "../../packages/subagents/src/shared/types.js";
import { sleep } from "../helpers/runtime.js";
import {
	cleanups,
	globals,
	REAL_CHILD_SESSION_TIMEOUT_MS,
	STALL_HOOK,
	STALL_START_BUDGET_MS,
	startFixture,
	startTimeoutOf,
} from "./subagent-start-attempts.js";

/** How long an injected stall holds its step: past the start budget, then released so cleanup completes. */
const STALL_MS = 2 * STALL_START_BUDGET_MS;

/**
 * How early a timer may fire as `performance.now()` measures it: libuv schedules timers against a millisecond loop
 * clock it reads once per loop turn.
 */
const TIMER_GRANULARITY_MS = 2;

/** How long a busy permit store keeps a child waiting for its permit before granting it. */
const ADMISSION_DELAY_MS = 300;

/** Grants its holder's own session at once and every later session after `delayMs`, as a busy permit store would. */
class DelayedAdmission implements ResourceAdmission {
	private granted = 0;
	private readonly delayMs: number;
	constructor(delayMs: number) {
		this.delayMs = delayMs;
	}
	async acquire(): Promise<() => Promise<void>> {
		if (this.granted++ > 0) await sleep(this.delayMs);
		return async () => undefined;
	}
}

function assertMeasuredPhase(error: SessionStartTimeoutError, stepPhase: "setup" | "dispatch"): void {
	const { turns, meanTurnMs } = error.eventLoop;
	const loopWasStarved = turns < SESSION_START_MIN_LOOP_TURNS && meanTurnMs >= SATURATED_LOOP_TURN_MS;
	assert.equal(error.phase, loopWasStarved ? "event-loop" : stepPhase, JSON.stringify(error.eventLoop));
}

/** Told of each message sent to a child process over its IPC channel while {@link requestsOf} counts. */
let onChildProcessMessage: (() => void) | undefined;

const nextMacrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

type TestSessionTaskHooks = Parameters<SubagentControlRuntime["runChildAttempt"]>[4];

type TestSessionCleanupCallback = Parameters<SubagentControlRuntime["runChildAttempt"]>[5];

async function testSessionAttempt(
	dispose: () => void | Promise<void>,
	options: {
		readonly taskHooks?: TestSessionTaskHooks;
		readonly onCleanup?: TestSessionCleanupCallback;
		readonly terminalBeforeStart?: boolean;
		readonly failPromptWrite?: boolean;
		readonly failBeforeSession?: boolean;
		readonly onStartProgress?: (progress: SessionStartProgress | undefined) => void;
		readonly promptFailsBeforeTurn?: boolean;
	} = {},
) {
	const root = mkdtempSync(join(tmpdir(), "atomic-subagent-dispose-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const agent: AgentConfig = {
		name: "worker",
		description: "disposal fixture",
		systemPrompt: "",
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritSkills: false,
		source: "user",
		filePath: join(root, "worker.md"),
	};
	const control = new SubagentControlRuntime({ path: "parent", depth: 0 }, root);
	control.registerAgents([agent]);
	const { admitted } = await control.admitChildSession(
		{
			taskName: "worker",
			task: "reply done",
			agent,
			cwd: root,
			parent: options.failBeforeSession
				? {
						path: "parent",
						depth: 0,
						getChildSessionOptions: () => {
							throw new Error("parent context closed");
						},
					}
				: undefined,
			testSession: options.failBeforeSession
				? false
				: {
						output: "done",
						dispose,
						promptLogPath: options.failPromptWrite ? root : undefined,
						...(options.promptFailsBeforeTurn ? { promptFailsBeforeTurn: true } : {}),
					},
			...(options.onStartProgress ? { onStartProgress: options.onStartProgress } : {}),
		},
		{ path: "parent", depth: 0 },
	);
	assert.ok(admitted);
	if (options.terminalBeforeStart) {
		const previous = control.native.beginChildAttempt(admitted.identity.path);
		assert.ok(previous.token);
		control.native.finishChildAttempt(previous.token, "ok");
	}
	return control.runChildAttempt(
		admitted,
		{},
		{ abort: new AbortController().signal, interrupt: new AbortController().signal },
		undefined,
		options.taskHooks,
		options.onCleanup,
	);
}

function taskBackedAttempt(dispose: () => void | Promise<void>) {
	const bound: Parameters<NonNullable<NonNullable<TestSessionTaskHooks>["bindTranscript"]>>[0][] = [];
	let statusesCleared = 0;
	let cleanup: Parameters<NonNullable<TestSessionCleanupCallback>>[0] | undefined;
	const attempt = testSessionAttempt(dispose, {
		taskHooks: {
			reportActivity: () => undefined,
			bindTranscript: (source) => bound.push(source),
			clearExtensionStatuses: () => {
				statusesCleared++;
			},
		},
		onCleanup: (settled) => {
			cleanup = settled;
		},
	});
	return {
		attempt,
		cleanup: () => cleanup,
		statusesCleared: () => statusesCleared,
		lastBound: () => bound.at(-1),
	};
}

function sessionStartStepTextOf(step: SessionStartTimeoutError["step"]): string {
	return describeSubagentStart({ step, attempt: 1, launchedAt: 0, startedAt: 0, stepStartedAt: 0 }).stepText;
}

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * Node gives each child process with an IPC channel a `send` of its own as it opens the channel. Defined before any
 * test starts a process, this accessor wraps each of them as Node sets it, so {@link requestsOf} sees the messages sent
 * over a channel opened before the launch it counts as well as during it. This worker's own channel to the test runner,
 * `process.send`, belongs to no child process and is left alone.
 */
beforeAll(() => {
	Object.defineProperty(ChildProcess.prototype, "send", {
		configurable: true,
		get: () => undefined,
		set(this: ChildProcess, send: ChildProcess["send"]) {
			Object.defineProperty(this, "send", {
				configurable: true,
				enumerable: true,
				writable: true,
				value(this: ChildProcess, ...args: Parameters<ChildProcess["send"]>) {
					onChildProcessMessage?.();
					return send.apply(this, args);
				},
			});
		},
	});
});

afterAll(() => {
	Reflect.deleteProperty(ChildProcess.prototype, "send");
});

test(
	"a child whose session setup stalls fails with a typed timeout in the setup phase (#4319)",
	async () => {
		const fixture = await startFixture();
		const stall = fixture.stallChildAt("session_start");
		const result = await fixture.launch("start-setup-stall", STALL_START_BUDGET_MS);
		stall.release();

		assert.ok(stall.reached(), "the child's extension startup was held");
		const error = startTimeoutOf(result);
		assertMeasuredPhase(error, "setup");
		assert.equal(error.step, "creating-session");
		assert.equal(error.timeoutMs, STALL_START_BUDGET_MS);
		assert.ok(error.elapsedMs >= STALL_START_BUDGET_MS - TIMER_GRANULARITY_MS, String(error.elapsedMs));
		assert.deepEqual(
			error.steps.map((timing) => timing.step),
			["opening-session", "loading-resources", "creating-session"],
		);
		assert.equal(error.subject, "subagent start-setup-stall/worker_1");
		assert.deepEqual(fixture.requests, [], "its task never reached the provider");
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a child whose task is never dispatched fails with a typed timeout in the dispatch phase (#4319)",
	async () => {
		const fixture = await startFixture();
		const stall = fixture.stallChildAt("input");
		const result = await fixture.launch("start-dispatch-stall", STALL_START_BUDGET_MS);
		stall.release();

		assert.ok(stall.reached(), "the child's input handling was held");
		const error = startTimeoutOf(result);
		assertMeasuredPhase(error, "dispatch");
		assert.equal(error.step, "dispatching-task");
		assert.equal(error.steps.at(-2)?.step, "creating-session");
		assert.deepEqual(fixture.requests, [], "its task never reached the provider");
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

for (const point of ["input", "before_agent_start"] as const) {
	test(
		`a child whose ${point} handler never settles reports its start timeout without waiting for cleanup (#4319)`,
		async () => {
			const fixture = await startFixture();
			const stall = fixture.stallChildAt(point);
			const launched = fixture.launch(`start-never-settles-${point}`, STALL_START_BUDGET_MS);
			await Promise.race([stall.held, launched]);
			const outcome = await launched;

			assert.ok(stall.reached(), `the child's ${point} handling was held`);
			const error = startTimeoutOf(outcome);
			assertMeasuredPhase(error, "dispatch");
			assert.equal(error.step, "dispatching-task");
			assert.deepEqual(fixture.requests, [], "its task never reached the provider");

			stall.release();
			await stall.shutdown;
			assert.deepEqual(fixture.requests, [], "the timed-out child never dispatches after its handler is released");
		},
		REAL_CHILD_SESSION_TIMEOUT_MS,
	);
}

test(
	"a child's disposal failing after its start timeout leaves the timeout as the error and keeps the failure as its cleanupCause (#4319)",
	async () => {
		const fixture = await startFixture();
		const stall = fixture.stallChildAt("input");
		const attempts: Promise<AttemptOutcome>[] = [];
		const startAttempt = SubagentControlRuntime.prototype.startAttempt;
		SubagentControlRuntime.prototype.startAttempt = function (...args) {
			const running = startAttempt.apply(this, args);
			attempts.push(running.promise);
			return running;
		};
		const disposalError = new Error("child session store closed with a pending write");
		let disposalFailed: () => void = () => undefined;
		const failedDisposal = new Promise<void>((resolve) => {
			disposalFailed = () => resolve();
		});
		const dispose = AgentSession.prototype.dispose;
		let failed = false;
		AgentSession.prototype.dispose = async function (this: AgentSession) {
			if (!stall.reached() || failed) return dispose.call(this);
			failed = true;
			await dispose.call(this);
			disposalFailed();
			throw disposalError;
		};
		cleanups.push(() => {
			SubagentControlRuntime.prototype.startAttempt = startAttempt;
			AgentSession.prototype.dispose = dispose;
		});
		const result = await fixture.launch("start-timeout-disposal-fails", STALL_START_BUDGET_MS);

		startTimeoutOf(result);
		const outcome = await attempts[0]!;
		assert.ok(outcome.status === "error");
		const { startError } = outcome;
		assert.ok(startError && isSessionStartTimeoutError(startError));
		assert.equal((startError as { cleanupCause?: unknown }).cleanupCause, undefined, "disposal is still held");
		stall.release();
		await failedDisposal;
		await nextMacrotask();
		assert.equal((startError as { cleanupCause?: unknown }).cleanupCause, disposalError);
		assert.ok(isSessionStartTimeoutError(startError));
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"an invalid start budget is refused before the child is admitted (#4319)",
	async () => {
		const fixture = await startFixture();
		for (const budget of [0, -1, 1.5, Number.NaN, 2 ** 31]) {
			await assert.rejects(fixture.launch("start-invalid-budget", budget), (error: unknown) => {
				assert.ok(isSessionStartConfigError(error), String(error));
				assert.equal(error.source, "sdk");
				assert.equal(error.field, "sessionStartTimeoutMs");
				return true;
			});
		}
		assert.equal(existsSync(join(fixture.cwd, "children")), false, "no child session directory was created");
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a child reports the session it opened before its task runs (#4319)",
	async () => {
		const fixture = await startFixture();
		const opened: { sessionId: string; sessionFile: string | undefined }[] = [];
		const result = await fixture.launch("start-session-reported", undefined, {
			onChildSession: (child) => opened.push(child),
		});

		assert.equal(result.status, "ok", JSON.stringify(result));
		assert.ok(result.sessionFile);
		assert.deepEqual(
			opened.map((child) => child.sessionFile),
			[result.sessionFile],
		);
		assert.equal(typeof opened[0]?.sessionId, "string");
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a child whose launch options cannot be read fails with that error once its session is open (#4319)",
	async () => {
		const fixture = await startFixture();
		const opened: string[] = [];
		const result = await fixture.launch("start-options-retired", undefined, {
			getChildSessionOptions: () => {
				throw new Error("parent context retired");
			},
			onChildSession: (child) => opened.push(child.sessionId),
		});

		assert.equal(result.status, "error", JSON.stringify(result));
		assert.equal(result.error, "parent context retired");
		assert.equal(result.startError, undefined);
		assert.equal(opened.length, 1, "its session was opened and reported first");
		assert.deepEqual(fixture.requests, []);
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a child whose resources fail to load fails with that error (#4319)",
	async () => {
		const fixture = await startFixture();
		// Only the child's own load fails: a later load, as createAgentSession would make, succeeds.
		const reload = DefaultResourceLoader.prototype.reload;
		DefaultResourceLoader.prototype.reload = async () => {
			DefaultResourceLoader.prototype.reload = reload;
			throw new Error("resources unreadable");
		};
		let result: SingleResult;
		try {
			result = await fixture.launch("start-resources-unreadable");
		} finally {
			DefaultResourceLoader.prototype.reload = reload;
		}

		assert.equal(result.status, "error", JSON.stringify(result));
		assert.equal(result.error, "resources unreadable");
		assert.deepEqual(fixture.requests, []);
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a child that waited for its permit and then stalled setting up names setup, with the wait among its steps (#4319)",
	async () => {
		const fixture = await startFixture({ parentAdmission: new DelayedAdmission(ADMISSION_DELAY_MS) });
		let stall: ReturnType<typeof fixture.stallChildAt>;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			stall = fixture.stallChildAt("session_start");
			vi.advanceTimersByTime(STALL_MS);
		} finally {
			vi.useRealTimers();
		}
		const result = await fixture.launch("start-admitted-then-stalled", STALL_START_BUDGET_MS);
		stall.release();

		const error = startTimeoutOf(result);
		assertMeasuredPhase(error, "setup");
		assert.equal(error.step, "creating-session");
		assert.deepEqual(
			error.steps.map((timing) => timing.step),
			["opening-session", "loading-resources", "creating-session", "awaiting-admission", "creating-session"],
		);
		assert.ok(error.steps[3]!.elapsedMs >= ADMISSION_DELAY_MS - TIMER_GRANULARITY_MS, JSON.stringify(error.steps));
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a resumed child's budget ends once its session is up, so its recovery may outlast it (#4319)",
	async () => {
		const fixture = await startFixture();
		const first = await fixture.launch("start-resumed");
		assert.equal(first.status, "ok", JSON.stringify(first));
		assert.ok(first.sessionFile);
		const stall = fixture.stallChildAt("session_recovery_restore", STALL_MS);
		const result = await fixture.launch("start-resumed", STALL_START_BUDGET_MS, {
			sessionManager: await SessionManager.open(first.sessionFile),
			resumeSession: true,
		});

		assert.ok(stall.reached(), "the child's recovery was held past its start budget");
		assert.equal(result.status, "ok", JSON.stringify(result));
		assert.equal(result.startError, undefined);
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test("a child runs with task hooks that bind neither its transcript nor its session (#4319)", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-subagent-hooks-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const agent: AgentConfig = {
		name: "worker",
		description: "hooks fixture",
		systemPrompt: "",
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritSkills: false,
		source: "user",
		filePath: join(root, "worker.md"),
	};
	const control = new SubagentControlRuntime({ path: "parent", depth: 0 }, root);
	control.registerAgents([agent]);
	const { admitted } = await control.admitChildSession(
		{ taskName: "worker", task: "reply done", agent, cwd: root, testSession: { output: "done" } },
		{ path: "parent", depth: 0 },
	);
	assert.ok(admitted);
	const activity: string[] = [];
	const outcome = await control.runChildAttempt(
		admitted,
		{},
		{ abort: new AbortController().signal, interrupt: new AbortController().signal },
		undefined,
		{ reportActivity: (report) => activity.push(report.change.kind) },
	);

	assert.equal(outcome.status, "ok", JSON.stringify(outcome));
	assert.ok(activity.length > 0, "its activity was still reported");
});

test("a child's result waits for its session's disposal to finish (#4319)", async () => {
	let release: () => void = () => undefined;
	const held = new Promise<void>((resolve) => {
		release = () => resolve();
	});
	let disposing: () => void = () => undefined;
	const disposalStarted = new Promise<void>((resolve) => {
		disposing = () => resolve();
	});
	let settled = false;
	const attempt = testSessionAttempt(async () => {
		disposing();
		await held;
	}).then((outcome) => {
		settled = true;
		return outcome;
	});
	await disposalStarted;
	await nextMacrotask();
	assert.equal(settled, false, "the result waits while disposal is held");
	release();
	const outcome = await attempt;
	assert.equal(outcome.status, "ok", JSON.stringify(outcome));
	assert.equal(outcome.cleanupCause, undefined);
});

test("a child whose session fails to dispose keeps its result and reports the failure as its cleanupCause (#4319)", async () => {
	const disposalError = new Error("session store closed with a pending write");
	const outcome = await testSessionAttempt(() => {
		throw disposalError;
	});

	assert.equal(outcome.status, "ok", JSON.stringify({ ...outcome, cleanupCause: undefined }));
	assert.equal(outcome.cleanupCause, disposalError);
});

test("a task-backed child's result does not wait for its held disposal, which reports reaped once it finishes (#4319)", async () => {
	let release: () => void = () => undefined;
	const held = new Promise<void>((resolve) => {
		release = () => resolve();
	});
	let disposing: () => void = () => undefined;
	const disposalStarted = new Promise<void>((resolve) => {
		disposing = () => resolve();
	});
	const run = taskBackedAttempt(async () => {
		disposing();
		await held;
	});
	await disposalStarted;
	const outcome = await Promise.race([run.attempt, nextMacrotask().then(() => "waiting" as const)]);

	assert.ok(outcome !== "waiting", "the result settled while disposal was held");
	assert.equal(outcome.status, "ok", JSON.stringify(outcome));
	assert.equal(outcome.cleanupCause, undefined);
	assert.ok(run.cleanup(), "the cleanup was handed to the task owner");
	assert.equal(run.statusesCleared(), 0, "extension statuses stay open while disposal is held");
	assert.ok(
		run.lastBound() && "subscribe" in run.lastBound()!,
		"the live transcript stays bound while disposal is held",
	);

	release();
	assert.deepEqual(await run.cleanup(), { kind: "reaped" });
	assert.equal(run.statusesCleared(), 1);
	const settled = run.lastBound();
	assert.ok(settled);
	assert.equal("subscribe" in settled, false, "the settled transcript keeps no reference to the disposed session");
	assert.ok(settled.getSessionId().length > 0);
	assert.ok(
		((await settled.loadHistory?.())?.entries ?? []).length > 0,
		"the settled transcript reads its history back",
	);
});

for (const [kind, thrown, message] of [
	["an Error", new Error("session store closed with a pending write"), "session store closed with a pending write"],
	["a non-Error value", 42, "42"],
] as const) {
	test(`a task-backed child whose disposal throws ${kind} reports it as failed cleanup and still settles its transcript (#4319)`, async () => {
		const run = taskBackedAttempt(() => Promise.reject(thrown));
		const outcome = await run.attempt;

		assert.equal(outcome.status, "ok", JSON.stringify(outcome));
		assert.equal(outcome.cleanupCause, undefined);
		assert.deepEqual(await run.cleanup(), {
			kind: "failed",
			resources: [{ resource: "agent-session", code: "CleanupFailed", message }],
		});
		assert.equal(run.statusesCleared(), 1);
		const settled = run.lastBound();
		assert.ok(settled);
		assert.equal("subscribe" in settled, false, "the settled transcript keeps no reference to the disposed session");
		assert.ok(
			((await settled.loadHistory?.())?.entries ?? []).length > 0,
			"the settled transcript reads its history back",
		);
	});
}

test("a terminal child refused before session construction has no disposal to await (#4319)", async () => {
	let disposals = 0;
	const outcome = await testSessionAttempt(
		() => {
			disposals++;
		},
		{ terminalBeforeStart: true },
	);
	assert.equal(outcome.status, "error");
	assert.equal(disposals, 0);
	assert.equal(outcome.cleanupCause, undefined);
});

test("a non-timeout dispatch failure still waits for session disposal (#4319)", async () => {
	let release: () => void = () => undefined;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let disposing: () => void = () => undefined;
	const disposalStarted = new Promise<void>((resolve) => {
		disposing = resolve;
	});
	let settled = false;
	const attempt = testSessionAttempt(
		async () => {
			disposing();
			await held;
		},
		{ failPromptWrite: true },
	).then((outcome) => {
		settled = true;
		return outcome;
	});
	await disposalStarted;
	await nextMacrotask();
	assert.equal(settled, false);
	release();
	const outcome = await attempt;
	assert.ok(outcome.status === "error");
	assert.equal(outcome.startError, undefined);
	assert.equal(outcome.cleanupCause, undefined);
});

test("only a turn that started ends a start as running; a start that ends without one keeps where it was", async () => {
	const started: (SessionStartProgress | undefined)[] = [];
	const ok = await testSessionAttempt(() => undefined, { onStartProgress: (progress) => started.push(progress) });
	assert.equal(ok.status, "ok", JSON.stringify(ok));
	assert.equal(started.at(-1), undefined, "a child whose first turn started reports its start over");

	// A prompt that fails before its turn ends dispatch without a turn; a setup failure ends the start before a session.
	for (const failure of [{ promptFailsBeforeTurn: true }, { failBeforeSession: true }] as const) {
		const reports: (SessionStartProgress | undefined)[] = [];
		const outcome = await testSessionAttempt(() => undefined, {
			...failure,
			onStartProgress: (progress) => reports.push(progress),
		});
		assert.equal(outcome.status, "error", JSON.stringify(outcome));
		assert.ok(reports.length > 0, `${JSON.stringify(failure)}: its start was reported`);
		assert.ok(!reports.includes(undefined), `${JSON.stringify(failure)}: ${JSON.stringify(reports)}`);
	}
});

test("a setup failure before session construction has no agent session to dispose (#4319)", async () => {
	let cleanup: Parameters<NonNullable<TestSessionCleanupCallback>>[0] | undefined;
	const outcome = await testSessionAttempt(() => assert.fail("no session was constructed"), {
		failBeforeSession: true,
		onCleanup: (result) => {
			cleanup = result;
		},
	});
	assert.ok(outcome.status === "error");
	assert.equal(outcome.startError, undefined);
	assert.equal(outcome.cleanupCause, undefined);
	assert.ok(cleanup);
	assert.deepEqual(await cleanup, { kind: "reaped" });
});

test(
	"a child whose start stalls renews its hold once before retrying and names both stalls (#5341)",
	async () => {
		const fixture = await startFixture();
		// Each start is held past its budget, then lets go of its session, so its retry may open it again.
		const stall = fixture.stallEveryStartUntilAbort();
		const reports: Array<SubagentStartProgress | undefined> = [];
		const taskExecution: TaskExecutionHooks = {
			signal: new AbortController().signal,
			reportActivity() {},
			reportStart: (progress) => reports.push(progress),
			onExecution() {},
		};
		const reload = DefaultResourceLoader.prototype.reload;
		DefaultResourceLoader.prototype.reload = async function (this: DefaultResourceLoader) {
			DefaultResourceLoader.prototype.reload = reload;
			await sleep(STALL_START_BUDGET_MS);
			return reload.call(this);
		};
		const retries: number[] = [];
		let result: SingleResult;
		try {
			result = await fixture.launch("start-stalls-twice", STALL_START_BUDGET_MS, {
				taskExecution,
				onStartRetry: async () => {
					retries.push(stall.starts());
				},
			});
		} finally {
			DefaultResourceLoader.prototype.reload = reload;
		}

		assert.deepEqual(retries, [1], "the hold is renewed once, after the first start releases and before the retry");
		assert.equal(stall.starts(), 2, "the stalled start was retried once, and only once");
		const shown = reports.flatMap((report) => (report === undefined ? [] : [describeSubagentStart(report)]));
		assert.ok(shown.length > 0, "its start was reported");
		for (const status of shown) assert.doesNotMatch(status.summary, /^running/, "never shown as merely running");
		const first = shown.filter((status) => status.attempt === 1);
		const retried = shown.filter((status) => status.attempt === 2);
		assert.ok(first.length > 0 && first.every((status) => status.state === "starting"));
		assert.ok(
			retried.length > 0 && retried.every((status) => status.state === "stalled"),
			"the retry shows the stall",
		);
		const stalledStep = retried[0]?.stalled?.step;
		assert.ok(stalledStep, "the stall names its step");
		assert.match(retried[0]!.summary, /^stalled/);

		assert.equal(result.status, "error", JSON.stringify(result));
		const error = rehydrateSessionStartError(result.startError!);
		assert.ok(isSessionStartTimeoutError(error));
		assert.match(
			result.error ?? "",
			/^Subagent did not start: its start stalled .+ and was retried once; the retry stalled /,
		);
		assert.ok(result.error?.includes(`retry stalled ${sessionStartStepTextOf(error.step)}`), result.error);
		assert.deepEqual(fixture.requests, [], "neither attempt ran a turn");
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a child's extensions start inside its start: their messages are context for its first turn until its task is dispatched",
	async () => {
		const fixture = await startFixture();
		const seen = fixture.recordStartupHooks();
		const result = await fixture.launch("start-hooks");

		assert.equal(result.status, "ok", JSON.stringify(result));
		assert.deepEqual(seen, [
			{ at: "session_start", startup: true, pending: true },
			{ at: "before_agent_start", startup: true, pending: false },
		]);
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a late session's disposal must finish before its stalled start can be retried (#5341)",
	async () => {
		const fixture = await startFixture();
		const firstStart = fixture.stallChildAt("session_start");
		const originalHook = globals[STALL_HOOK]!;
		const releaseDisposal = Promise.withResolvers<void>();
		const disposals: Promise<void>[] = [];
		const dispose = AgentSession.prototype.dispose;
		const disposeSpy = vi.spyOn(AgentSession.prototype, "dispose").mockImplementation(function (this: AgentSession) {
			const pending = dispose.call(this);
			disposals.push(pending);
			return pending;
		});
		let disposing = false;
		let starts = 0;
		const reports: (SubagentStartProgress | undefined)[] = [];
		globals[STALL_HOOK] = (point) => {
			if (point === "session_start") starts += 1;
			if (point !== "session_shutdown") return originalHook(point);
			disposing = true;
			return releaseDisposal.promise;
		};
		try {
			const result = await fixture.launch("late-session-disposal", STALL_START_BUDGET_MS, {
				taskExecution: {
					signal: new AbortController().signal,
					reportActivity() {},
					reportStart(progress) {
						reports.push(progress);
						if (progress?.awaitingRelease) firstStart.release();
					},
					onExecution() {},
				},
			});
			assert.equal(disposing, true, "the abandoned session reached its held shutdown");
			assert.equal(starts, 1, "no second session starts while the abandoned session still owns resources");
			assert.match(
				result.error ?? "",
				/It was not retried: the stalled start did not let go of its session in time/,
			);
			// Until its task settles, a start that was not retried reads as stalled, never as a start that is over.
			const last = reports.at(-1);
			assert.equal(last?.notRetried, true, JSON.stringify(reports));
			assert.match(
				describeSubagentStart(last).summary,
				/^stalled: .+ and was not retried; it ends without running a turn/,
			);
			assert.deepEqual(fixture.requests, []);
		} finally {
			firstStart.release();
			releaseDisposal.resolve();
			try {
				await Promise.all(disposals);
			} finally {
				disposeSpy.mockRestore();
			}
		}
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);
