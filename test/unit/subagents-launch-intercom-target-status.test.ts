/**
 * A background subagent's task id maps to exactly one Intercom target, and the parent is told it at launch and in
 * `status`, so a send never has to guess the child's name. Until the child starts its first turn, `status` says where
 * its start is instead of showing it as merely running.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, test } from "vitest";
import { SessionIntercomPolicy } from "../../packages/coding-agent/src/core/intercom-policy.js";
import { AgentTaskHost } from "../../packages/coding-agent/src/core/tasks/agent-adapter.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agent-types.js";
import { SUBAGENT_SUPERVISOR_AUTHORIZATION_EVENT } from "../../packages/subagents/src/intercom/supervisor-authorization.js";
import {
	SUBAGENT_RELEASE_RESTORING_CHILD_EVENT,
	SUBAGENT_RESERVE_RESTORING_CHILD_EVENT,
	type SubagentReleaseRestoringChildRequest,
	type SubagentReserveRestoringChildRequest,
} from "../../packages/subagents/src/runs/foreground/subagent-child-hold.js";
import { createSubagentExecutor } from "../../packages/subagents/src/runs/foreground/subagent-executor.js";
import { subagentStartHoldMs } from "../../packages/subagents/src/runs/shared/start-progress.js";
import type { RunSyncOptions, SingleResult } from "../../packages/subagents/src/shared/types.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const worker: AgentConfig = {
	name: "worker",
	description: "starts slowly",
	source: "project",
	filePath: "worker.md",
	systemPrompt: "Work",
	systemPromptMode: "replace",
	inheritProjectContext: false,
	inheritSkills: false,
};

function launcher(
	options: {
		readonly ownerless?: boolean;
		readonly authorizeLaunch?: () => void;
		readonly retryStart?: boolean;
		readonly startError?: string;
		readonly intercomPolicy?: SessionIntercomPolicy;
	} = {},
) {
	const cwd = makeTempDirectory("subagent-launch-target-");
	cleanups.push(() => removeTempDirectory(cwd));
	const sessionId = randomUUID();
	const emitter = new EventEmitter();
	// The launching session's Intercom: it issues each child's capability and holds sends for it while it starts.
	const holds: Array<{ readonly capability: string; readonly holdMs?: number; readonly group?: string }> = [];
	const releases: SubagentReleaseRestoringChildRequest[] = [];
	const events = {
		on(channel: string, handler: (payload: unknown) => void) {
			emitter.on(channel, handler);
			return () => emitter.off(channel, handler);
		},
		emit(channel: string, payload: unknown) {
			if (channel === SUBAGENT_SUPERVISOR_AUTHORIZATION_EVENT) {
				const request = payload as { childName: string; completion?: Promise<object> };
				request.completion = Promise.resolve({
					capability: `capability-for-${request.childName}`,
					supervisorSessionId: "parent-intercom-id",
					childName: request.childName,
				});
			}
			if (channel === SUBAGENT_RESERVE_RESTORING_CHILD_EVENT) {
				const request = payload as SubagentReserveRestoringChildRequest;
				holds.push({
					capability: request.capability,
					...(request.holdMs === undefined ? {} : { holdMs: request.holdMs }),
					...(request.group === undefined ? {} : { group: request.group }),
				});
				request.completion = Promise.resolve();
			}
			if (channel === SUBAGENT_RELEASE_RESTORING_CHILD_EVENT) {
				const request = payload as SubagentReleaseRestoringChildRequest;
				releases.push({ ...request });
				request.completion = Promise.resolve();
			}
			emitter.emit(channel, payload);
		},
	};
	const host = new AgentTaskHost({
		scope: { kind: "session", sessionId },
		authorizeLaunch: options.authorizeLaunch ?? (() => {}),
	});
	cleanups.push(async () => {
		await host.close("session-close");
	});
	const entries: Array<{
		readonly id: string;
		readonly type: string;
		readonly customType: string;
		readonly data: object;
		readonly parentId: null;
	}> = [];
	const ctx = {
		cwd,
		hasUI: false,
		mode: "print",
		model: undefined,
		modelRegistry: { getAvailable: () => [] },
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => undefined,
			getLeafId: () => null,
			getBranch: () => [],
			getEntries: () => entries,
			getEntry: (id: string) => entries.find((entry) => entry.id === id),
			getSessionStore: () => undefined,
			getWorktreeRootMappings: () => [],
		},
		...(options.ownerless ? {} : { getAgentTaskHost: () => host }),
		intercomPolicy: options.intercomPolicy,
		isIdle: () => true,
		isProjectTrusted: () => true,
		ui: { notify() {} },
	};
	const pi = {
		events,
		getSessionName: () => undefined,
		on() {},
		registerTool() {},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		async appendEntry(customType: string, data: object) {
			entries.push({ type: "custom", customType, data, id: `entry-${entries.length}`, parentId: null });
		},
		sendMessage() {},
	};
	const firstTurn = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const launched = Promise.withResolvers<RunSyncOptions>();
	let startError = options.startError;
	cleanups.push(() => {
		firstTurn.resolve();
		finish.resolve();
	});
	const executor = createSubagentExecutor({
		pi: pi as never,
		state: {
			baseCwd: cwd,
			currentSessionId: sessionId,
			foregroundControls: new Map(),
			lastForegroundControlId: null,
			pendingForegroundControlNotices: new Map(),
			lastUiContext: null,
		},
		config: {},
		tempArtifactsDir: cwd,
		getSubagentSessionRoot: () => cwd,
		expandTilde: (value) => value,
		discoverAgents: () => ({ agents: [worker] }),
		runtime: {
			async runSync(_cwd, _agents, agent, task, runOptions): Promise<SingleResult> {
				launched.resolve(runOptions);
				if (options.retryStart) await runOptions.onStartRetry?.();
				// Its start is slow: the first turn begins only when the test lets it, or when its task is stopped.
				await Promise.race([
					firstTurn.promise,
					new Promise<void>((resolve) => {
						if (runOptions.signal?.aborted) resolve();
						else runOptions.signal?.addEventListener("abort", () => resolve(), { once: true });
					}),
				]);
				if (runOptions.signal?.aborted) {
					return {
						agent,
						task,
						status: "interrupted",
						interrupted: true,
						pendingMessages: [task],
						pendingTaskExpands: true,
						messages: [],
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
					};
				}
				if (startError !== undefined) {
					return {
						agent,
						task,
						status: "error",
						error: startError,
						messages: [],
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
					};
				}
				runOptions.taskExecution?.reportStart?.(undefined);
				await finish.promise;
				return {
					agent,
					task,
					status: "ok",
					messages: [],
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
					finalOutput: "done",
				};
			},
		},
	});
	const call = (params: object) =>
		executor.execute("call", params as never, new AbortController().signal, undefined, ctx as never);
	return {
		call,
		launched: launched.promise,
		firstTurn,
		finish,
		holds,
		releases,
		host,
		failStart(error: string) {
			startError = error;
		},
	};
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((part) => part.text ?? "").join("\n");
}

function byCapability<T extends { readonly capability: string }>(items: readonly T[]): T[] {
	return [...items].sort((a, b) => a.capability.localeCompare(b.capability));
}

test("the launch result and status name the one Intercom target of a background subagent's task", async () => {
	const parent = launcher();
	const launch = await parent.call({ agent: "worker", task: "work", wait: { kind: "background" }, artifacts: false });
	const options = await parent.launched;
	const target = options.intercomSessionName;
	assert.ok(target, "the child has an Intercom target");
	assert.match(target, /^subagent-worker-[0-9a-f]{8}-1$/);
	const response = JSON.parse(text(launch)) as { observation: { taskId: string }; intercomTarget?: string };
	assert.equal(response.intercomTarget, target, "the launch result names it");

	const status = await parent.call({ action: "status", id: response.observation.taskId });
	const records = JSON.parse(text(status).split("\n").at(-1)!) as Array<{ intercomTarget?: string }>;
	assert.equal(records.length, 1);
	assert.equal(records[0]?.intercomTarget, target, "status names it");
});

test("a child that has not started its first turn is shown starting, with its step, never as merely running", async () => {
	const parent = launcher();
	const launch = await parent.call({ agent: "worker", task: "work", wait: { kind: "background" }, artifacts: false });
	await parent.launched;
	const taskId = (JSON.parse(text(launch)) as { observation: { taskId: string } }).observation.taskId;

	const starting = text(await parent.call({ action: "status", id: taskId }));
	assert.match(starting, new RegExp(`${taskId} \\(subagent-worker-[0-9a-f]{8}-1\\) is starting: opening its session`));
	const [record] = JSON.parse(starting.split("\n").at(-1)!) as Array<{ start?: { state: string; step: string } }>;
	assert.equal(record?.start?.state, "starting");
	assert.equal(record?.start?.step, "opening-session");

	parent.firstTurn.resolve();
	await new Promise((resolve) => setImmediate(resolve));
	const running = text(await parent.call({ action: "status", id: taskId }));
	assert.doesNotMatch(running, /is starting/);
	const [started] = JSON.parse(running.split("\n").at(-1)!) as Array<{ start?: object }>;
	assert.equal(started?.start, undefined, "once its first turn starts it is running");
});

test("a launch refused by its closed task host releases its starting hold (#5341)", async () => {
	const single = launcher();
	await single.host.close("session-close");
	await single.call({ agent: "worker", task: "work", wait: { kind: "background" }, artifacts: false });
	assert.equal(single.holds.length, 1);
	assert.deepEqual(single.releases, [{ capability: single.holds[0]!.capability }]);

	const parallel = launcher();
	await parallel.host.close("session-close");
	await parallel.call({
		tasks: [
			{ agent: "worker", task: "first" },
			{ agent: "worker", task: "second" },
		],
		wait: { kind: "background" },
		artifacts: false,
	});
	assert.equal(parallel.holds.length, 2);
	assert.deepEqual(
		byCapability(parallel.releases),
		byCapability(parallel.holds.map(({ capability }) => ({ capability }))),
	);
});

test("an ownerless launch releases its starting hold when its execution ends (#5341)", async () => {
	const single = launcher({ ownerless: true });
	single.firstTurn.resolve();
	single.finish.resolve();
	await single.call({ agent: "worker", task: "work", artifacts: false });
	assert.equal(single.holds.length, 1);
	assert.deepEqual(single.releases, [{ capability: single.holds[0]!.capability }]);

	const parallel = launcher({ ownerless: true });
	parallel.firstTurn.resolve();
	parallel.finish.resolve();
	await parallel.call({
		tasks: [
			{ agent: "worker", task: "first" },
			{ agent: "worker", task: "second" },
		],
		artifacts: false,
	});
	assert.equal(parallel.holds.length, 2);
	assert.deepEqual(
		byCapability(parallel.releases),
		byCapability(parallel.holds.map(({ capability }) => ({ capability }))),
	);
});

test("a launch that throws before its child starts releases its starting hold (#5341)", async () => {
	const single = launcher({
		authorizeLaunch() {
			throw new Error("launch denied");
		},
	});
	const singleResult = await single.call({
		agent: "worker",
		task: "work",
		wait: { kind: "background" },
		artifacts: false,
	});
	assert.equal(singleResult.isError, true);
	assert.equal(single.holds.length, 1);
	assert.deepEqual(single.releases, [{ capability: single.holds[0]!.capability }]);

	const parallel = launcher({
		authorizeLaunch() {
			throw new Error("launch denied");
		},
	});
	const parallelResult = await parallel.call({
		tasks: [
			{ agent: "worker", task: "first" },
			{ agent: "worker", task: "second" },
		],
		wait: { kind: "background" },
		artifacts: false,
	});
	assert.equal(parallelResult.isError, true);
	assert.equal(parallel.holds.length, 2);
	assert.deepEqual(
		byCapability(parallel.releases),
		byCapability(parallel.holds.map(({ capability }) => ({ capability }))),
	);
});

test("a launch or relaunch whose start fails releases its starting hold with the failure reason (#5341)", async () => {
	const startError = "Session start timed out after 20000ms while opening its session.";
	const single = launcher({ startError });
	const singleLaunch = await single.call({
		agent: "worker",
		task: "work",
		wait: { kind: "background" },
		artifacts: false,
	});
	const singleLaunched = JSON.parse(text(singleLaunch)) as {
		observation: { taskId: string };
		intercomTarget: string;
	};
	single.firstTurn.resolve();
	single.finish.resolve();
	await single.call({ action: "wait", id: singleLaunched.observation.taskId });
	assert.deepEqual(single.releases, [
		{
			capability: `capability-for-${singleLaunched.intercomTarget}`,
			refusal: `Subagent \`${singleLaunched.intercomTarget}\` did not start: ${startError} The message was not sent.`,
		},
	]);

	const parallel = launcher({ startError });
	const parallelLaunch = await parallel.call({
		tasks: [
			{ agent: "worker", task: "first" },
			{ agent: "worker", task: "second" },
		],
		wait: { kind: "background" },
		artifacts: false,
	});
	const parallelLaunched = JSON.parse(text(parallelLaunch)) as {
		slots: Array<{ outcome: { observation: { taskId: string }; intercomTarget: string } }>;
	};
	parallel.firstTurn.resolve();
	parallel.finish.resolve();
	for (const slot of parallelLaunched.slots) {
		await parallel.call({ action: "wait", id: slot.outcome.observation.taskId });
	}
	assert.deepEqual(
		byCapability(parallel.releases),
		byCapability(
			parallelLaunched.slots.map(({ outcome: { intercomTarget } }) => ({
				capability: `capability-for-${intercomTarget}`,
				refusal: `Subagent \`${intercomTarget}\` did not start: ${startError} The message was not sent.`,
			})),
		),
	);

	const relaunched = launcher();
	const firstLaunch = await relaunched.call({
		agent: "worker",
		task: "work",
		wait: { kind: "background" },
		artifacts: false,
	});
	await relaunched.launched;
	const first = JSON.parse(text(firstLaunch)) as { observation: { taskId: string }; intercomTarget: string };
	await relaunched.call({ action: "quit", id: first.observation.taskId });
	assert.deepEqual(relaunched.releases, [{ capability: `capability-for-${first.intercomTarget}` }]);

	relaunched.failStart(startError);
	relaunched.firstTurn.resolve();
	relaunched.finish.resolve();
	const resumed = await relaunched.call({ action: "resume", id: first.observation.taskId });
	assert.notEqual(resumed.isError, true, text(resumed));
	const resumedTaskId = resumed.details?.runControl?.children[0]?.taskId;
	assert.ok(resumedTaskId, "resume admits a new task");
	await relaunched.call({ action: "wait", id: resumedTaskId });
	assert.deepEqual(relaunched.releases.at(-1), {
		capability: `capability-for-${first.intercomTarget}`,
		refusal: `Subagent \`${first.intercomTarget}\` did not start: ${startError} The message was not sent.`,
	});
});

for (const mode of ["single", "parallel"] as const) {
	for (const group of ["team", true] as const) {
		test(`a ${mode} child's startup hold and launch share its confined ${group === true ? "automatic" : "named"} group (#5352)`, async () => {
			const parent = launcher({
				intercomPolicy: SessionIntercomPolicy.fromOptions({ group: "home-5352", reachable: ["peer-5352"] }),
			});
			const task = { agent: "worker", task: "work", group };
			await parent.call({
				...(mode === "single" ? task : { tasks: [task] }),
				wait: { kind: "background" },
				artifacts: false,
			});
			const options = await parent.launched;
			if (group === true) assert.match(options.intercomGroup!, /^home-5352\/[0-9a-f-]{36}$/);
			else assert.equal(options.intercomGroup, "home-5352/team");
			assert.equal(parent.holds.length, 1);
			assert.equal(parent.holds[0]?.group, options.intercomGroup);
		});
	}
}

test("every child of a parallel launch has its sends held while it starts, for the length of its start", async () => {
	const parent = launcher();
	const launch = await parent.call({
		tasks: [
			{ agent: "worker", task: "first" },
			{ agent: "worker", task: "second" },
		],
		wait: { kind: "background" },
		artifacts: false,
	});
	const response = JSON.parse(text(launch)) as {
		slots: Array<{ outcome: { intercomTarget?: string } }>;
	};
	const targets = response.slots.map((slot) => slot.outcome.intercomTarget);
	assert.equal(targets.length, 2);
	assert.deepEqual(
		parent.holds,
		targets.map((target) => ({ capability: `capability-for-${target}`, holdMs: subagentStartHoldMs(undefined) })),
	);
});

test("retrying a single or parallel child start renews its starting hold for the full start budget (#5341)", async () => {
	const holdMs = subagentStartHoldMs(undefined);
	const single = launcher({ retryStart: true });
	single.firstTurn.resolve();
	single.finish.resolve();
	const singleLaunch = await single.call({
		agent: "worker",
		task: "work",
		wait: { kind: "background" },
		artifacts: false,
	});
	const singleLaunched = JSON.parse(text(singleLaunch)) as {
		observation: { taskId: string };
		intercomTarget: string;
	};
	await single.call({ action: "wait", id: singleLaunched.observation.taskId });
	const singleCapability = `capability-for-${singleLaunched.intercomTarget}`;
	assert.deepEqual(single.holds, [
		{ capability: singleCapability, holdMs },
		{ capability: singleCapability, holdMs },
	]);

	const parallel = launcher({ retryStart: true });
	parallel.firstTurn.resolve();
	parallel.finish.resolve();
	const parallelLaunch = await parallel.call({
		tasks: [
			{ agent: "worker", task: "first" },
			{ agent: "worker", task: "second" },
		],
		wait: { kind: "background" },
		artifacts: false,
	});
	const parallelLaunched = JSON.parse(text(parallelLaunch)) as {
		slots: Array<{ outcome: { observation: { taskId: string }; intercomTarget: string } }>;
	};
	for (const slot of parallelLaunched.slots) {
		await parallel.call({ action: "wait", id: slot.outcome.observation.taskId });
	}
	const capabilities = parallelLaunched.slots.map(
		({ outcome: { intercomTarget } }) => `capability-for-${intercomTarget}`,
	);
	assert.equal(parallel.holds.length, 4);
	for (const capability of capabilities) {
		assert.deepEqual(
			parallel.holds.filter((hold) => hold.capability === capability),
			[
				{ capability, holdMs },
				{ capability, holdMs },
			],
		);
	}
});

test("a wait takes the child's Intercom name, as status and resume do, and waits for the task it runs", async () => {
	const parent = launcher();
	const launch = await parent.call({ agent: "worker", task: "work", wait: { kind: "background" }, artifacts: false });
	await parent.launched;
	const { observation, intercomTarget } = JSON.parse(text(launch)) as {
		observation: { taskId: string };
		intercomTarget: string;
	};

	const running = await parent.call({ action: "wait", id: intercomTarget, budgetMs: 0 });
	assert.notEqual(running.isError, true, text(running));
	assert.match(text(running), new RegExp(`"kind":"yielded","taskId":"${observation.taskId}"`));

	parent.firstTurn.resolve();
	parent.finish.resolve();
	const settled = await parent.call({ action: "wait", id: intercomTarget });
	assert.notEqual(settled.isError, true, text(settled));
	assert.match(text(settled), new RegExp(`"kind":"settled","taskId":"${observation.taskId}"`));
});

test("a wait takes the child id too, and an id that names no task or child says which ids a wait takes", async () => {
	const parent = launcher();
	const launch = await parent.call({ agent: "worker", task: "work", wait: { kind: "background" }, artifacts: false });
	await parent.launched;
	const { observation, intercomTarget } = JSON.parse(text(launch)) as {
		observation: { taskId: string };
		intercomTarget: string;
	};
	const childId = `${/-([0-9a-f]{8})-1$/.exec(intercomTarget)?.[1]}:0`;
	const byChildId = await parent.call({ action: "wait", id: childId, budgetMs: 0 });
	assert.notEqual(byChildId.isError, true, text(byChildId));
	assert.match(text(byChildId), new RegExp(`"kind":"yielded","taskId":"${observation.taskId}"`));

	for (const id of ["subagent-reviewer-00000000-1", "task-9-9-9"]) {
		const unknown = await parent.call({ action: "wait", id, budgetMs: 0 });
		assert.equal(unknown.isError, true);
		const expected = `No task or subagent "${id}" in this session. A wait takes the task id a launch or resume returned (it starts with task-), a child id <runId>:<index>, a subagent's Intercom name, or the run id of a run that launched one subagent; subagent({ action: "status" }) lists this session's subagents.`;
		assert.equal(text(unknown), expected);
		assert.equal(unknown.details?.taskError, expected, "the tool block shows the same words");
	}
});

test("a wait by a run that launched several children names their child ids instead of guessing one", async () => {
	const parent = launcher();
	const launch = await parent.call({
		tasks: [
			{ agent: "worker", task: "first" },
			{ agent: "worker", task: "second" },
		],
		wait: { kind: "background" },
		artifacts: false,
	});
	const { slots } = JSON.parse(text(launch)) as { slots: Array<{ outcome: { intercomTarget: string } }> };
	const runId = /-([0-9a-f]{8})-1$/.exec(slots[0]!.outcome.intercomTarget)?.[1];
	const result = await parent.call({ action: "wait", id: runId, budgetMs: 0 });
	assert.equal(result.isError, true);
	assert.equal(text(result), `Run ${runId} launched 2 children; target one by its child id: ${runId}:0, ${runId}:1.`);
});
