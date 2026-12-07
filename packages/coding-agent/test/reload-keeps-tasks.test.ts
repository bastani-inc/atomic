/** `/reload` reloads settings and extensions, not the processes a session started. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.js";
import type { ExtensionFactory } from "../src/core/extensions/index.js";
import { createExtensionRuntime } from "../src/core/extensions/loader.js";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.js";
import type { AgentTaskHost } from "../src/core/tasks/agent-adapter.js";
import { ChildTaskWaits, createChildCommandTaskOwner } from "../src/core/tasks/child-command-owner.js";
import {
	formatTaskCompletion,
	TASK_COMPLETION_MESSAGE_TYPE,
	waitingReleasedTools,
} from "../src/core/tasks/completion.js";
import type { OperationId, TaskId, TaskResult } from "../src/core/tasks/contracts.js";
import { OwnerTaskStore } from "../src/core/tasks/owner-store.js";
import {
	bindTaskResumer,
	TASK_RESUMER_ACCESS,
	type TaskResumer,
	type TaskResumerAccess,
	taskResumer,
} from "../src/core/tasks/task-resumer.js";
import { ownerTaskViewSource } from "../src/core/tasks/task-view-source.js";
import type { BashToolDetails } from "../src/core/tools/bash.js";
import { createHarness, type Harness } from "./suite/harness.js";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.js";

const harnesses: Harness[] = [];
afterEach(async () => {
	while (harnesses.length > 0) {
		const harness = harnesses.pop()!;
		await harness.session.dispose().catch(() => {});
		await harness.cleanup();
	}
});

const shellName = process.platform === "win32" ? "powershell" : "bash";
const waitingCommand =
	process.platform === "win32"
		? "$value = [Console]::ReadLine(); Write-Output 'shell done'"
		: "read value; printf 'shell done'";

async function chat(): Promise<Harness> {
	const harness = await createHarness({ initialActiveToolNames: ["bash", "powershell", "kill"] });
	harnesses.push(harness);
	harness.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Noted.")));
	return harness;
}

function tool(session: AgentSession, name: string) {
	const registered = session.agent.state.tools.find((item) => item.name === name);
	assert.ok(registered, `${name} is registered`);
	return registered;
}

async function startBackground(session: AgentSession, command = waitingCommand): Promise<TaskId> {
	const result = await tool(session, shellName).execute("launch", {
		command,
		wait: { kind: "background" },
		timeout: 30,
	});
	const observation = (result.details as BashToolDetails).observation;
	assert.equal(observation?.kind, "yielded");
	return observation.taskId;
}

async function finish(session: AgentSession, id: TaskId): Promise<void> {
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

function lease(session: AgentSession, id: TaskId) {
	const task = session.getAgentTaskHost().resolveTask(id);
	assert.ok(task.ok);
	return task.value;
}

async function settled(session: AgentSession, id: TaskId): Promise<TaskResult> {
	for (;;) {
		const observed = await session.getAgentTaskHost().waitForTask(id);
		assert.ok(observed.ok);
		if (observed.value.kind === "settled") return observed.value.result;
	}
}

function notices(harness: Harness): string[] {
	return harness.sessionManager
		.getEntries()
		.flatMap((entry) =>
			entry.type === "custom_message" && entry.customType === TASK_COMPLETION_MESSAGE_TYPE
				? [typeof entry.content === "string" ? entry.content : JSON.stringify(entry.content)]
				: [],
		);
}

/** A subagent task that runs until it is stopped, as the subagent tool's are. */
async function startAgent(session: AgentSession): Promise<TaskId> {
	const host = session.getAgentTaskHost();
	const dispatched = Promise.withResolvers<void>();
	const started = await host.startAgentTask(
		{ kind: "agent", agent: "worker", task: "keep working" },
		crypto.randomUUID() as OperationId,
		({ signal }) => {
			dispatched.resolve();
			return {
				result: new Promise<TaskResult>((resolve) => {
					signal.addEventListener("abort", () => resolve({ kind: "cancelled", cause: signal.reason }), {
						once: true,
					});
				}),
				cleanup: Promise.resolve({ kind: "reaped" as const }),
			};
		},
	);
	assert.ok(started.ok);
	await dispatched.promise;
	assert.ok((await host.observeAgentLaunch(started.value.taskId, { kind: "background" })).ok);
	return started.value.taskId;
}

/** What every object inherits that reads it, such as `valueOf`. */
const INHERITED_READS = [
	"valueOf",
	"toString",
	"toLocaleString",
	"hasOwnProperty",
	"isPrototypeOf",
	"propertyIsEnumerable",
];

/**
 * Nothing reachable from `roots` is the session's task host, its supervisor or its owner capability: not through
 * prototypes or properties, nor through what each object answers to the read methods every object inherits.
 */
function assertLeadsNowhere(session: AgentSession, roots: unknown[]): void {
	const reached = new Set<unknown>();
	const pending = [...roots];
	while (pending.length > 0) {
		const value = pending.pop();
		if ((typeof value !== "object" && typeof value !== "function") || value === null || reached.has(value)) continue;
		reached.add(value);
		pending.push(Object.getPrototypeOf(value));
		for (const key of Reflect.ownKeys(value)) {
			const property = Reflect.getOwnPropertyDescriptor(value, key);
			pending.push(property?.value, property?.get, property?.set);
		}
		if (typeof value !== "object") continue;
		for (const name of INHERITED_READS) {
			const read = Reflect.get(value, name);
			if (typeof read !== "function") continue;
			try {
				pending.push(read.call(value));
			} catch {
				// It refused: it handed out nothing.
			}
		}
	}
	const host = session.getAgentTaskHost();
	for (const [name, authority] of [
		["host", host],
		["supervisor", host.ownerBinding.supervisor],
		["owner", host.ownerBinding.owner],
	] as const)
		assert.equal(reached.has(authority), false, `the task owner's ${name} is reachable`);
}

/** A subagent task released while it waits on a tool, as a subagent that outlives its turn is. */
async function startReleased(session: AgentSession): Promise<TaskId> {
	const started = await session
		.getAgentTaskHost()
		.startAgentTask({ kind: "agent", agent: "worker", task: "wait" }, crypto.randomUUID() as OperationId, () => ({
			result: Promise.resolve<TaskResult>({
				kind: "cancelled",
				cause: "pause",
				released: { waitingOn: [{ toolCallId: "bash-1", toolName: "bash" }] },
			}),
			cleanup: Promise.resolve({ kind: "reaped" as const }),
		}));
	assert.ok(started.ok);
	await settled(session, started.value.taskId);
	return started.value.taskId;
}

/** A subagent task that hands its directory off to its owner as it finishes, as a batch's subagents do. */
async function startHandingOff(session: AgentSession): Promise<void> {
	const host = session.getAgentTaskHost();
	const released = Promise.withResolvers<void>();
	const answer: TaskResult = { kind: "failed", code: "fixture", message: "handed off" };
	const started = await host.startAgentTask(
		{ kind: "agent", agent: "worker", task: "hand off" },
		crypto.randomUUID() as OperationId,
		(context) => ({
			result: (async () => {
				await context.markFinishing?.(answer, released.promise);
				context.handoffDirectory?.();
				released.resolve();
				return answer;
			})(),
			cleanup: released.promise.then(() => ({ kind: "reaped" as const })),
		}),
	);
	assert.ok(started.ok);
	await settled(session, started.value.taskId);
}

test("kill stops a shell by the id it had before /reload", async () => {
	const { session } = await chat();
	session.pauseQueuedMessages();
	const id = await startBackground(session);
	await session.reload();
	const killed = await tool(session, "kill").execute("kill", { id });
	assert.notEqual(killed.isError, true);
	const result = await settled(session, id);
	assert.equal(result.kind, "cancelled");
	assert.equal(result.kind === "cancelled" ? result.cause : undefined, "user");
});

test("a shell that ends while the session reloads delivers one notice, once the reload is done", async () => {
	const harness = await chat();
	const { session } = harness;
	const id = await startBackground(session);
	let duringReload: string[] | undefined;
	await session.reload({
		async beforeSessionStart() {
			await finish(session, id);
			assert.equal((await settled(session, id)).kind, "completed");
			await session._taskCompletionOutbox?.flush();
			duringReload = notices(harness);
		},
	});
	assert.deepEqual(duringReload, [], "no notice reaches the session while it reloads");
	await vi.waitFor(() => assert.equal(notices(harness).length, 1), { timeout: 10_000 });
	assert.match(notices(harness)[0]!, new RegExp(`Task: ${id}`));
	await session._taskCompletionOutbox?.flush();
	assert.equal(notices(harness).length, 1, "the notice is delivered once");
});

test("nothing launches in the owner while the session reloads, not even a subagent's shell; launches work again after", async () => {
	const { session } = await chat();
	session.pauseQueuedMessages();
	// A subagent holds its parent's owner and launches its shells there directly, as an SDK host can.
	const { supervisor, owner } = session.getAgentTaskHost().ownerBinding;
	let refused: unknown;
	await session.reload({
		async beforeSessionStart() {
			refused = await supervisor
				.startCommandTask(
					owner,
					{ kind: "command", command: waitingCommand, terminal: { kind: "pipe" }, launchedBy: "child-session" },
					crypto.randomUUID() as OperationId,
					undefined,
					"subagent-child",
				)
				.then(
					() => undefined,
					(error: unknown) => error,
				);
		},
	});
	assert.match(
		String(refused),
		/SessionReloading: the session is reloading; launch this again once the reload is done/,
	);
	assert.equal((refused as { code?: string }).code, "SessionReloading");
	assert.equal(session.getAgentTaskHost().taskRecords().length, 0, "the refused launch left no task");
	const id = await startBackground(session);
	await finish(session, id);
	assert.equal((await settled(session, id)).kind, "completed");
});

test("a /reload that raises tasks.maxShellCommands starts another session's queued shell at once", async () => {
	const settings = new InMemorySettingsStorage();
	settings.withLock("global", () => JSON.stringify({ tasks: { maxShellCommands: 1 } }));
	const strict = await createHarness({
		initialActiveToolNames: ["bash", "powershell", "kill"],
		settingsManager: SettingsManager.fromStorage(settings),
	});
	harnesses.push(strict);
	strict.session.pauseQueuedMessages();
	// Its task owner is open, so its limit of one shell command holds every session's.
	strict.session.getAgentTaskHost();
	const { session } = await chat();
	session.pauseQueuedMessages();
	await startBackground(session);
	const started = join(strict.tempDir, "queued-shell-started");
	const queued = await startBackground(
		session,
		process.platform === "win32"
			? `New-Item -ItemType File -Path '${started}' | Out-Null; ${waitingCommand}`
			: `touch '${started}'; ${waitingCommand}`,
	);
	assert.ok(session.getAgentTaskHost().ownerBinding.supervisor.commandSlotPlace(lease(session, queued)));
	settings.withLock("global", () => JSON.stringify({ tasks: { maxShellCommands: 4 } }));
	await strict.session.reload();
	// Nothing else launches or ends, and nothing reads the queue: the reload itself hands out the new slots.
	await vi.waitFor(() => assert.ok(existsSync(started), "the queued shell started"), { timeout: 10_000 });
});

test("a shell still waiting for a slot when /reload runs never starts, and the next launch takes its place", async () => {
	const harness = await createHarness({
		initialActiveToolNames: ["bash", "powershell", "kill"],
		settings: { tasks: { maxShellCommands: 1 } },
	});
	harnesses.push(harness);
	harness.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Noted.")));
	const { session } = harness;
	session.pauseQueuedMessages();
	const running = await startBackground(session);
	const queued = await startBackground(session);
	assert.ok(session.getAgentTaskHost().ownerBinding.supervisor.commandSlotPlace(lease(session, queued)));
	await session.reload();
	assert.deepEqual(await settled(session, queued), { kind: "cancelled", cause: "owner-close", reload: true });
	const next = await startBackground(session);
	await finish(session, running);
	assert.equal((await settled(session, running)).kind, "completed", "the running shell went on");
	await finish(session, next);
	assert.equal((await settled(session, next)).kind, "completed", "the next launch got the freed slot");
});

test("a subagent's shell that ends while its parent reloads reaches the subagent once, after the reload", async () => {
	const { session } = await chat();
	session.pauseQueuedMessages();
	const delivered: string[] = [];
	const owner = createChildCommandTaskOwner(() => session.getAgentTaskHost()).bind(
		"child-session",
		{
			isOpen: () => true,
			deliver: async (message) => {
				delivered.push(message.details.completionId);
			},
		},
		new ChildTaskWaits(),
	);
	const started = await owner.supervisor.startCommandTask(
		owner.owner,
		{ kind: "command", command: waitingCommand, terminal: { kind: "pipe" }, launchedBy: "child-session" },
		crypto.randomUUID() as OperationId,
		undefined,
		"subagent-child",
	);
	assert.ok(started.ok);
	const id = owner.supervisor.taskReference(started.value).taskId;
	owner.onCommandStarted?.(id);
	assert.ok((await owner.supervisor.initialObservation(started.value, { kind: "background" })).ok);
	let duringReload: string[] | undefined;
	await session.reload({
		async beforeSessionStart() {
			await finish(session, id);
			assert.equal((await settled(session, id)).kind, "completed");
			// Its notice is recorded, or already went.
			await vi.waitFor(
				() =>
					assert.ok(
						delivered.length > 0 ||
							session._taskCompletionOutbox?.pending.some((envelope) => envelope.taskId === id),
					),
				{ timeout: 10_000 },
			);
			await session._taskCompletionOutbox?.flush();
			duringReload = [...delivered];
		},
	});
	assert.deepEqual(duringReload, [], "nothing reaches the subagent while its parent reloads");
	await vi.waitFor(() => assert.equal(delivered.length, 1), { timeout: 10_000 });
	await session._taskCompletionOutbox?.flush();
	assert.equal(delivered.length, 1, "it reaches the subagent once");
});

test("/reload quits a running subagent through its extension, with one notice that names its resume call", async () => {
	const stops: TaskId[] = [];
	// Binds a resumer as the subagent extension does: at session start, reaching the task owner through its context, and
	// it lets go at shutdown.
	const resumingExtension: ExtensionFactory = (atomic) => {
		let unbind: (() => void) | undefined;
		atomic.on("session_start", (_event, ctx) => {
			unbind = bindTaskResumer(ctx.getAgentTaskHost!().ownerBinding.supervisor, {
				readOnlyReason: () => undefined,
				resume: async () => ({ ok: true }),
				async stop(taskId) {
					stops.push(taskId);
					const stopped = await ctx.getAgentTaskHost!().cancelTask(taskId, "quit");
					return stopped.ok ? { ok: true } : { ok: false, reason: stopped.error.message };
				},
			});
		});
		atomic.on("session_shutdown", () => {
			unbind?.();
			unbind = undefined;
		});
	};
	const harness = await createHarness({ extensionFactories: [resumingExtension] });
	harnesses.push(harness);
	harness.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Noted.")));
	const { session } = harness;
	await session.bindExtensions({});
	const id = await startAgent(session);
	await session.reload();
	assert.deepEqual(stops, [id]);
	const result = await settled(session, id);
	assert.deepEqual(result, { kind: "cancelled", cause: "quit", reload: true });
	await vi.waitFor(() => assert.equal(notices(harness).length, 1), { timeout: 10_000 });
	const [notice] = notices(harness);
	assert.match(notice!, /quit by \/reload · paused, awaiting resume/);
	assert.match(notice!, /Resume it with subagent\(\{ action: "resume", id: "/);
});

test("/reload cancels a subagent no extension can quit, and its notice says the reload stopped it", async () => {
	const harness = await chat();
	const { session } = harness;
	const id = await startAgent(session);
	await session.reload();
	const result = await settled(session, id);
	assert.deepEqual(result, { kind: "cancelled", cause: "owner-close", reload: true });
	await vi.waitFor(() => assert.equal(notices(harness).length, 1), { timeout: 10_000 });
	assert.match(notices(harness)[0]!, /stopped \(session reloaded\)/);
});

/**
 * A session whose extension keeps the task owner its context hands it at each session start, and a reload that loads
 * the extension again, in a new generation, as the interactive app's does.
 */
async function generations(setup?: ExtensionFactory) {
	const held: AgentTaskHost[] = [];
	const capturing: ExtensionFactory = (atomic) => {
		atomic.on("session_start", (_event, ctx) => {
			held.push(ctx.getAgentTaskHost!());
		});
	};
	let loaded = await createTestExtensionsResult([capturing, ...(setup ? [setup] : [])]);
	const resourceLoader = {
		...createTestResourceLoader(),
		getExtensions: () => loaded,
		prepareReload: async () => {
			const candidate = { ...loaded, runtime: createExtensionRuntime() };
			return {
				loader: createTestResourceLoader({ extensionsResult: candidate }),
				activate: () => {},
				commit: () => {
					loaded = candidate;
				},
			};
		},
	};
	const harness = await createHarness({ resourceLoader, initialActiveToolNames: ["bash", "powershell"] });
	harnesses.push(harness);
	harness.session.pauseQueuedMessages();
	await harness.session.bindExtensions({});
	return { session: harness.session, held, harness };
}

const stale = /stale/;

test("an extension's task owner from before /reload refuses every use after it, its owner capability included", async () => {
	const { session, held } = await generations();
	const id = await startBackground(session);
	const [retired] = held;
	assert.ok(retired);
	const { supervisor, owner } = retired.ownerBinding;
	const resolved = retired.resolveTask(id);
	assert.ok(resolved.ok);
	const kept = resolved.value;
	const lookupTask = () =>
		session
			.getAgentTaskHost()
			.taskRecords()
			.find((task) => task.ref.taskId === id)!;
	await session.reload();
	await assert.rejects(
		retired.startAgentTask({ kind: "agent", agent: "worker", task: "must not run" }, "retired" as OperationId, () => {
			throw new Error("a retired generation launched a subagent");
		}),
		stale,
	);
	await assert.rejects(
		async () =>
			supervisor.startCommandTask(
				owner,
				{ kind: "command", command: "true", terminal: { kind: "pipe" } },
				"retired-shell" as OperationId,
			),
		stale,
	);
	assert.throws(() => retired.resolveTask(id), stale);
	await assert.rejects(retired.pauseTasks(), stale);
	// A task capability the generation got before the reload is no use after it either.
	await assert.rejects(async () => supervisor.cancelTask(kept, "user"), stale);
	assert.throws(() => supervisor.taskStdin(kept), stale);
	assert.equal(lookupTask().execution.kind, "running", "the shell runs on");
	const current = held[1];
	assert.ok(current, "the reloaded generation reached the owner");
	assert.ok(current.resolveTask(id).ok, "the reloaded generation reaches the shell from before the reload");
	await finish(session, id);
	assert.equal((await settled(session, id)).kind, "completed");
});

test("nothing an extension kept from before /reload leads to the task owner itself, and a resumer it bound stops serving", async () => {
	const resumer = (): TaskResumer => ({ readOnlyReason: () => undefined, resume: async () => ({ ok: true }) });
	const bound = resumer();
	const { session, held } = await generations();
	const [retired] = held;
	assert.ok(retired);
	const binding = retired.ownerBinding;
	bindTaskResumer(binding.supervisor, bound);
	const real = session.getAgentTaskHost().ownerBinding;
	assert.equal(taskResumer(real.supervisor), bound, "the resumer serves while its generation is current");
	// What the generation's own view resolves, as a task list built on its binding does.
	const kept = taskResumer(binding.supervisor);
	assert.ok(kept, "the generation's view resolves the resumer");
	assert.equal(kept.readOnlyReason("task" as TaskId), undefined);
	// What the generation kept, and what the supervisor view offers the resumer registry under its global key.
	assertLeadsNowhere(session, [
		retired,
		binding,
		...Object.values(binding),
		Reflect.get(binding.supervisor, TASK_RESUMER_ACCESS),
	]);
	await session.reload();
	assert.equal(taskResumer(real.supervisor), undefined, "a resumer the retired generation bound serves no more");
	assert.equal(taskResumer(binding.supervisor), undefined, "the retired view resolves no resumer");
	assert.throws(() => kept.readOnlyReason("task" as TaskId), stale);
	await assert.rejects(kept.resume("task" as TaskId, "go on"), stale);
	assert.throws(() => bindTaskResumer(binding.supervisor, resumer()), stale);
	assert.equal(taskResumer(real.supervisor), undefined, "the retired generation binds no resumer after the reload");
	const current = resumer();
	bindTaskResumer(held[1]!.ownerBinding.supervisor, current);
	assert.equal(taskResumer(real.supervisor), current, "the reloaded generation binds its own");
});

test("a task watch an extension kept from before /reload sees nothing the reloaded session starts", async () => {
	const { session, held } = await generations();
	const [retired] = held;
	assert.ok(retired);
	const kept = retired.watchOwnerTasks();
	const { supervisor, owner } = retired.ownerBinding;
	const keptRaw = supervisor.watchOwnerTasks(owner);
	assert.ok(kept.ok && keptRaw.ok);
	// A capability derived from the generation's, and what it opens.
	const descendant = supervisor.deriveOwnerLease(owner, () => {});
	const keptDescendant = supervisor.watchOwnerTasks(descendant);
	assert.ok(keptDescendant.ok);
	let handoffsHeard = 0;
	supervisor.onDirectoryHandoff(descendant, () => handoffsHeard++);
	// A task list built on it, as the Herdr extension builds one, and never disposed.
	const store = new OwnerTaskStore(supervisor, owner);
	assert.ok(store.connect().ok);
	await session.reload();
	const id = await startBackground(session);
	const real = session.getAgentTaskHost().ownerBinding;
	let handoffsSeen = 0;
	const off = real.supervisor.onDirectoryHandoff(real.owner, () => handoffsSeen++);
	await startHandingOff(session);
	off();
	assert.equal(handoffsSeen, 1, "the owner's own listener hears the handoff");
	assert.equal(handoffsHeard, 0, "a listener the retired generation opened hears nothing after the reload");
	const turns = vi.spyOn(globalThis, "setImmediate");
	await new Promise((resolve) => setTimeout(resolve, 100));
	const spins = turns.mock.calls.length;
	turns.mockRestore();
	assert.ok(spins < 20, `the task list stops when its watch ends; it went round ${spins} times in 100 ms`);
	assert.equal(
		store.snapshot?.tasks.some((task) => task.ref.taskId === id),
		false,
	);
	for (const watch of [kept.value, keptRaw.value, keptDescendant.value]) {
		watch.drain();
		assert.equal(
			watch.snapshot.tasks.some((task) => task.ref.taskId === id),
			false,
			"a watch from before the reload sees the shell started after it",
		);
		assert.deepEqual(await watch.events[Symbol.asyncIterator]().next(), { done: true, value: undefined });
	}
	const current = held[1]!.watchOwnerTasks();
	assert.ok(current.ok);
	assert.ok(
		current.value.snapshot.tasks.some((task) => task.ref.taskId === id),
		"the reloaded generation watches the owner",
	);
	current.value.dispose();
	await finish(session, id);
	assert.equal((await settled(session, id)).kind, "completed");
});

test("a directory handoff after /reload reaches no listener the retired generation opened", async () => {
	const { session, held } = await generations();
	const [retired] = held;
	assert.ok(retired);
	const { supervisor, owner } = retired.ownerBinding;
	// One listener on the generation's own owner capability, and one on a capability derived from it.
	const heard: string[] = [];
	supervisor.onDirectoryHandoff(owner, () => heard.push("generation"));
	supervisor.onDirectoryHandoff(
		supervisor.deriveOwnerLease(owner, () => {}),
		() => heard.push("derived"),
	);
	await startHandingOff(session);
	assert.deepEqual(heard.sort(), ["derived", "generation"], "both listeners hear a handoff before the reload");
	await session.reload();
	heard.length = 0;
	const real = session.getAgentTaskHost().ownerBinding;
	let owned = 0;
	const off = real.supervisor.onDirectoryHandoff(real.owner, () => owned++);
	await startHandingOff(session);
	off();
	assert.equal(owned, 1, "the owner's own listener hears the handoff after the reload");
	assert.deepEqual(heard, [], "no listener the retired generation opened hears it");
});

test("a subagent stops resumably and resumes through a task view built on the extension's owner binding, as on the owner's own", async () => {
	const stops: TaskId[] = [];
	const resumes: string[] = [];
	const { session, held } = await generations();
	const [generation] = held;
	assert.ok(generation);
	const binding = generation.ownerBinding;
	bindTaskResumer(binding.supervisor, {
		readOnlyReason: () => undefined,
		resume: async (_taskId, message) => {
			resumes.push(message);
			return { ok: true };
		},
		async stop(taskId) {
			stops.push(taskId);
			const stopped = await generation.cancelTask(taskId, "quit");
			return stopped.ok ? { ok: true } : { ok: false, reason: stopped.error.message };
		},
		isStopped: (taskId) => stops.includes(taskId),
	});
	const real = session.getAgentTaskHost().ownerBinding;
	for (const [name, supervisor, owner] of [
		["the extension's binding", binding.supervisor, binding.owner],
		["the owner's own binding", real.supervisor, real.owner],
	] as const) {
		const store = new OwnerTaskStore(supervisor, owner);
		assert.ok(store.connect().ok);
		const view = ownerTaskViewSource(store);
		const id = await startAgent(session);
		store.drain();
		assert.ok((await view.cancelTask(id)).ok);
		assert.equal(stops.at(-1), id, `a stop through ${name} quits the subagent resumably`);
		assert.deepEqual(await settled(session, id), { kind: "cancelled", cause: "quit" });
		store.drain();
		assert.equal(view.taskStopped(id), true, `${name} shows the subagent stopped`);
		assert.equal(view.taskReadOnlyReason(id), undefined, `${name} keeps its chat open`);
		await view.sendTaskMessage(id, `go on (${name})`);
		assert.equal(resumes.at(-1), `go on (${name})`, `a message through ${name} resumes it`);
		// A subagent released while it waited, then stopped: its row waits for a resume instead of naming its tools.
		const released = await startReleased(session);
		store.drain();
		const row = store.getTask(released);
		assert.ok(row);
		assert.match(waitingReleasedTools(row) ?? "", /bash/, `${name} names what a released subagent waits on`);
		stops.push(released);
		assert.equal(waitingReleasedTools(row), undefined, `${name} shows the released subagent awaiting a resume`);
		store.dispose();
	}
});

test("a released row an extension's task list bound before /reload answers nothing after it, and a stale bind changes no row", async () => {
	const { session, held } = await generations();
	const [retired] = held;
	assert.ok(retired);
	const binding = retired.ownerBinding;
	const access = Reflect.get(binding.supervisor, TASK_RESUMER_ACCESS) as TaskResumerAccess;
	const kept = new OwnerTaskStore(binding.supervisor, binding.owner);
	assert.ok(kept.connect().ok);
	const released = await startReleased(session);
	kept.drain();
	const keptRow = kept.getTask(released);
	assert.ok(keptRow);
	await session.reload();
	// The reloaded generation's resumer says every subagent awaits a resume.
	bindTaskResumer(held[1]!.ownerBinding.supervisor, {
		readOnlyReason: () => undefined,
		resume: async () => ({ ok: true }),
		isStopped: () => true,
	});
	const real = session.getAgentTaskHost().ownerBinding;
	const trusted = new OwnerTaskStore(real.supervisor, real.owner);
	assert.ok(trusted.connect().ok);
	const trustedRow = trusted.getTask(released);
	assert.ok(trustedRow);
	assert.equal(waitingReleasedTools(trustedRow), undefined, "the owner's own row reaches the current resumer");
	assert.match(waitingReleasedTools(keptRow) ?? "", /bash/, "a row the retired generation bound reaches no resumer");
	// The resumer registry is shared by every copy of the SDK under a global key: its entries for both rows lead nowhere.
	const registry = (globalThis as Record<symbol, { releasedOwners: WeakMap<object, { reader: WeakRef<object> }> }>)[
		Symbol.for("atomic-coding-agent/task-resumers@3")
	]!;
	const entries = [registry.releasedOwners.get(trustedRow.ref), registry.releasedOwners.get(keptRow.ref)];
	assertLeadsNowhere(session, [...entries, ...entries.map((entry) => entry?.reader.deref())]);
	assert.throws(() => access.bindReleased(trustedRow.ref), stale);
	assert.throws(() => access.bindReleased(keptRow.ref), stale);
	assert.equal(waitingReleasedTools(trustedRow), undefined, "a stale bind left the owner's row as it was");
	// Nor does a live generation's bind take the owner's row over: it still answers once that generation retires.
	(Reflect.get(held[1]!.ownerBinding.supervisor, TASK_RESUMER_ACCESS) as TaskResumerAccess).bindReleased(
		trustedRow.ref,
	);
	await session.reload();
	bindTaskResumer(held[2]!.ownerBinding.supervisor, {
		readOnlyReason: () => undefined,
		resume: async () => ({ ok: true }),
		isStopped: () => true,
	});
	assert.equal(waitingReleasedTools(trustedRow), undefined, "the owner's row still reaches the current resumer");
	trusted.dispose();
});

test("what an extension set in its task owner's binding lasts until /reload retires the extension", async () => {
	type Binding = Parameters<AgentTaskHost["updateBinding"]>[0];
	const settledSeen: TaskId[] = [];
	const onTaskSettled: Binding["onTaskSettled"] = (ref) => settledSeen.push(ref.taskId);
	for (const [kind, binding] of [
		["a plain object", () => ({ authorizeLaunch: () => {}, onTaskSettled }) satisfies Binding],
		// A getter hands out a new callback on every read: the one installed must be the one put back.
		[
			"getters",
			() => ({
				authorizeLaunch: () => {},
				get onTaskSettled(): Binding["onTaskSettled"] {
					return (ref, receipt) => onTaskSettled(ref, receipt);
				},
			}),
		],
	] as const) {
		settledSeen.length = 0;
		let installed = false;
		const rebinding: ExtensionFactory = (atomic) => {
			atomic.on("session_start", (_event, ctx) => {
				if (installed) return;
				installed = true;
				ctx.getAgentTaskHost!().updateBinding(binding());
			});
		};
		const { session, harness } = await generations(rebinding);
		const before = await startBackground(session);
		await finish(session, before);
		await settled(session, before);
		await vi.waitFor(() => assert.deepEqual(settledSeen, [before]), { timeout: 10_000 });
		await session.reload();
		const after = await startBackground(session);
		await finish(session, after);
		await settled(session, after);
		// The session's own callback is back: the shell's notice arrives.
		await vi.waitFor(
			() =>
				assert.ok(
					notices(harness).some((notice) => notice.includes(`Task: ${after}`)),
					kind,
				),
			{
				timeout: 10_000,
			},
		);
		assert.deepEqual(settledSeen, [before], `a callback set with ${kind} sees nothing after the reload`);
	}
});

test("an owner capability derived from a derived one is no stronger than it", async () => {
	const { session } = await chat();
	const { supervisor, owner } = session.getAgentTaskHost().ownerBinding;
	let current = true;
	const parent = supervisor.deriveOwnerLease(owner, () => {
		if (!current) throw new Error("the parent's holder retired");
	});
	const child = supervisor.deriveOwnerLease(parent, () => {});
	assert.deepEqual(supervisor.taskRecords(child), []);
	current = false;
	assert.throws(() => supervisor.taskRecords(child), /the parent's holder retired/);
	assert.deepEqual(supervisor.taskRecords(owner), [], "the owner itself goes on");
});

test("the notice of a command /reload stopped before it started says it never ran", () => {
	const text = formatTaskCompletion(
		{
			ownerId: "owner-1",
			taskId: "task-1",
			completionId: "completion-1",
			terminalSequence: "1",
			result: { kind: "cancelled", cause: "owner-close", reload: true },
		} as never,
		{ kind: "command", title: "npm test" },
	);
	assert.match(text, /^Background shell stopped \(session reloaded\): npm test/);
	assert.match(text, /^Stop reason: session reloaded$/m);
	assert.match(text, /\/reload stopped this command while it waited for a shell-command slot, so it never ran\./);
});
