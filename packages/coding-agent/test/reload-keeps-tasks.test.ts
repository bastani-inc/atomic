/** `/reload` reloads settings and extensions, not the processes a session started. */
import assert from "node:assert/strict";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.js";
import type { ExtensionFactory } from "../src/core/extensions/index.js";
import { createExtensionRuntime } from "../src/core/extensions/loader.js";
import type { AgentTaskHost } from "../src/core/tasks/agent-adapter.js";
import { ChildTaskWaits, createChildCommandTaskOwner } from "../src/core/tasks/child-command-owner.js";
import { formatTaskCompletion, TASK_COMPLETION_MESSAGE_TYPE } from "../src/core/tasks/completion.js";
import type { OperationId, TaskId, TaskResult } from "../src/core/tasks/contracts.js";
import { OwnerTaskStore } from "../src/core/tasks/owner-store.js";
import { bindTaskResumer, TASK_RESUMER_ACCESS, type TaskResumer, taskResumer } from "../src/core/tasks/task-resumer.js";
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

async function startBackground(session: AgentSession): Promise<TaskId> {
	const result = await tool(session, shellName).execute("launch", {
		command: waitingCommand,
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
	return { session: harness.session, held };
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
	// Everything reachable from what the generation kept, without calling it: prototypes, properties, and what the
	// supervisor offers the resumer registry under its global key.
	const reached = new Set<unknown>();
	const pending: unknown[] = [
		retired,
		binding,
		...Object.values(binding),
		Reflect.get(binding.supervisor, TASK_RESUMER_ACCESS),
	];
	while (pending.length > 0) {
		const value = pending.pop();
		if ((typeof value !== "object" && typeof value !== "function") || value === null || reached.has(value)) continue;
		reached.add(value);
		pending.push(Object.getPrototypeOf(value));
		for (const key of Reflect.ownKeys(value)) {
			const property = Reflect.getOwnPropertyDescriptor(value, key);
			pending.push(property?.value, property?.get, property?.set);
		}
	}
	for (const [name, authority] of [
		["host", session.getAgentTaskHost()],
		["supervisor", real.supervisor],
		["owner", real.owner],
	] as const)
		assert.equal(
			reached.has(authority),
			false,
			`the task owner's ${name} is reachable from what the generation kept`,
		);
	await session.reload();
	assert.equal(taskResumer(real.supervisor), undefined, "a resumer the retired generation bound serves no more");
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
	// A task list built on it, as the Herdr extension builds one, and never disposed.
	const store = new OwnerTaskStore(supervisor, owner);
	assert.ok(store.connect().ok);
	await session.reload();
	const id = await startBackground(session);
	const turns = vi.spyOn(globalThis, "setImmediate");
	await new Promise((resolve) => setTimeout(resolve, 100));
	const spins = turns.mock.calls.length;
	turns.mockRestore();
	assert.ok(spins < 20, `the task list stops when its watch ends; it went round ${spins} times in 100 ms`);
	assert.equal(
		store.snapshot?.tasks.some((task) => task.ref.taskId === id),
		false,
	);
	for (const watch of [kept.value, keptRaw.value]) {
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
