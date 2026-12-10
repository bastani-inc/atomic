import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import type { ResourceAdmission, ResourcePermit, ResourceProcessIdentity } from "../src/core/sdk-types.js";
import { AgentTaskHost } from "../src/core/tasks/agent-adapter.js";
import { type CommandSlotSettings, MAX_QUEUED_COMMANDS_PER_SESSION } from "../src/core/tasks/command-slots.js";
import type { CommandIntent, OperationId, TaskId } from "../src/core/tasks/contracts.js";
import {
	COMMAND_START_HOLD_MS,
	dispatchCommandSlots,
	type TaskLease,
	taskHostStateSizesForTesting,
} from "../src/core/tasks/supervisor.js";
import { type BashToolDetails, createBashToolDefinition, queuedReceipt } from "../src/core/tools/bash.js";
import { createHarness } from "./suite/harness.js";

const posix = process.platform !== "win32";

async function until(check: () => boolean, ms = 15_000): Promise<boolean> {
	const end = Date.now() + ms;
	while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
	return check();
}

/**
 * A host with these slot limits. Its commands' foreground waits yield after `holdMs` (by default as by Atomic's), which
 * is also how long a starting command holds its slot when it prints nothing.
 */
function harness(slots: CommandSlotSettings, resourceAdmission?: ResourceAdmission, holdMs = COMMAND_START_HOLD_MS) {
	const dir = mkdtempSync(join(tmpdir(), "atomic-command-slots-"));
	const settledAfterMs = new Map<string, number>();
	const notified = new Set<string>();
	const host = new AgentTaskHost({
		scope: { kind: "session", sessionId: crypto.randomUUID() },
		tasks: { wait: { kind: "automatic", commandBudgetMs: holdMs } },
		authorizeLaunch() {},
		commandSlots: () => slots,
		onTaskSettled(ref, _receipt, timing) {
			notified.add(ref.taskId);
			if (timing) settledAfterMs.set(ref.taskId, timing.elapsedMs);
		},
		...(resourceAdmission ? { resourceAdmission } : {}),
	});
	const { supervisor, owner } = host.ownerBinding;
	/**
	 * Starts a command that marks `name` when it runs, then runs on, as a dev server would; with `output`, it prints a
	 * line first, as a server does when it is up.
	 */
	const launch = async (name: string, launchedBy?: string, output = false): Promise<TaskLease> => {
		const started = await supervisor.startCommandTask(
			owner,
			{
				kind: "command",
				command: `touch '${join(dir, name)}';${output ? " echo up;" : ""} sleep 600`,
				terminal: { kind: "pipe" },
				...(launchedBy ? { launchedBy } : {}),
			},
			crypto.randomUUID() as OperationId,
		);
		assert.ok(started.ok, JSON.stringify(!started.ok && started.error));
		return started.value;
	};
	const ran = (name: string) => existsSync(join(dir, name));
	const stop = async (task: TaskLease) => assert.ok((await supervisor.cancelTask(task, "user")).ok);
	return {
		host,
		supervisor,
		dir,
		settledAfterMs,
		notified,
		launch,
		ran,
		stop,
		async close() {
			await host.close("session-close");
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

test.runIf(posix)(
	"a command launched while every slot is taken waits for one and starts by itself when one ends (#7111)",
	async () => {
		const run = harness({ maxShellCommands: 2, maxShellCommandsPerSession: 2 });
		try {
			const first = await run.launch("first");
			const second = await run.launch("second");
			const third = await run.launch("third");
			assert.ok(await until(() => run.ran("first") && run.ran("second")));
			assert.deepEqual(run.supervisor.commandSlotPlace(third), {
				ahead: 0,
				running: 2,
				sessionRunning: 2,
				limits: { total: 2, perSession: 2, totalSource: "setting", perSessionSource: "setting" },
			});
			await new Promise((resolve) => setTimeout(resolve, 300));
			assert.equal(run.ran("third"), false, "a queued command runs nothing");

			await run.stop(first);
			assert.ok(await until(() => run.ran("third")), "the queued command starts once a slot frees");
			assert.equal(run.supervisor.commandSlotPlace(third), undefined);
			await run.stop(second);
			await run.stop(third);
		} finally {
			await run.close();
		}
	},
);

test.runIf(posix)(
	"commands that never end hold their slots only while they start: a command queued behind them starts without any of them ending",
	async () => {
		const run = harness({ maxShellCommands: 2, maxShellCommandsPerSession: 2 });
		try {
			const servers = [await run.launch("server-1", undefined, true), await run.launch("server-2", undefined, true)];
			const queued = await run.launch("queued", undefined, true);
			assert.ok(
				await until(() => run.ran("queued"), 5_000),
				"the queued command starts once the two before it have started, though they run on",
			);
			assert.ok(run.ran("server-1") && run.ran("server-2"));
			assert.equal(run.supervisor.commandSlotPlace(queued), undefined);
			for (const task of [...servers, queued]) await run.stop(task);
		} finally {
			await run.close();
		}
	},
);

test.runIf(posix)(
	"silent commands that never end give their slots back once their start hold runs out, and a queued command starts",
	async () => {
		const run = harness({ maxShellCommands: 1 });
		try {
			const silent = await run.launch("silent");
			const queued = await run.launch("queued");
			assert.ok(await until(() => run.ran("silent")));
			await new Promise((resolve) => setTimeout(resolve, 300));
			assert.equal(run.ran("queued"), false, "while the silent command starts, the queued one waits");
			assert.ok(
				await until(() => run.ran("queued"), COMMAND_START_HOLD_MS + 5_000),
				"the queued command starts once the silent one's start hold ran out, though it runs on",
			);
			await run.stop(silent);
			await run.stop(queued);
		} finally {
			await run.close();
		}
	},
	COMMAND_START_HOLD_MS + 20_000,
);

test.runIf(posix)(
	"a host whose command waits yield sooner has its silent starting commands hold their slots that much shorter",
	async () => {
		const run = harness({ maxShellCommands: 1 }, undefined, 1_000);
		try {
			const silent = await run.launch("silent");
			const queued = await run.launch("queued");
			assert.ok(await until(() => run.ran("silent")));
			assert.ok(
				await until(() => run.ran("queued"), 5_000),
				"the queued command starts once the silent one held its slot for the host's wait",
			);
			await run.stop(silent);
			await run.stop(queued);
		} finally {
			await run.close();
		}
	},
);

test.runIf(posix).each([Number.NaN, Number.POSITIVE_INFINITY, -1])(
	"a host whose command wait is %s holds a silent starting command's slot for the default hold, and a queued command starts",
	async (waitMs) => {
		const run = harness({ maxShellCommands: 1 }, undefined, waitMs);
		try {
			const silent = await run.launch("silent");
			const queued = await run.launch("queued");
			assert.ok(await until(() => run.ran("silent")));
			assert.ok(
				await until(() => run.ran("queued"), COMMAND_START_HOLD_MS + 5_000),
				"the queued command starts once the default start hold ran out",
			);
			await run.stop(silent);
			await run.stop(queued);
		} finally {
			await run.close();
		}
	},
	COMMAND_START_HOLD_MS + 20_000,
);

test.runIf(posix)(
	"a command whose output cannot be read gives its slot back once its start hold runs out, and a queued command starts",
	async () => {
		const natives = createRequire(import.meta.url)("@bastani/atomic-natives") as {
			TaskSupervisor: { prototype: { readTaskOutput: (...args: unknown[]) => unknown } };
		};
		const read = natives.TaskSupervisor.prototype.readTaskOutput;
		const run = harness({ maxShellCommands: 1 });
		// Every native read of a command's output stalls, as when the reads' workers or the spool are stuck.
		natives.TaskSupervisor.prototype.readTaskOutput = () => new Promise(() => {});
		try {
			const stalled = await run.launch("stalled", undefined, true);
			const queued = await run.launch("queued", undefined, true);
			assert.ok(await until(() => run.ran("stalled")));
			assert.ok(
				await until(() => run.ran("queued"), COMMAND_START_HOLD_MS + 5_000),
				"the queued command starts once the start hold ran out, though no read of the first command's output returned",
			);
			await run.stop(stalled);
			await run.stop(queued);
		} finally {
			natives.TaskSupervisor.prototype.readTaskOutput = read;
			await run.close();
		}
	},
	COMMAND_START_HOLD_MS + 20_000,
);

test.runIf(posix)("a queued command that is cancelled never runs and leaves the queue (#7111)", async () => {
	const run = harness({ maxShellCommands: 1 });
	try {
		const first = await run.launch("first");
		const cancelled = await run.launch("cancelled");
		const after = await run.launch("after");
		assert.equal(run.supervisor.commandSlotPlace(after)?.ahead, 1);
		await run.stop(cancelled);
		assert.ok(await until(() => run.supervisor.commandSlotPlace(after)?.ahead === 0));
		await run.stop(first);
		assert.ok(await until(() => run.ran("after")));
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(run.ran("cancelled"), false, "a cancelled queued command never runs");
		await run.stop(after);
	} finally {
		await run.close();
	}
});

test.runIf(posix)(
	"slots alternate between sessions, and one session's commands that never end cannot hold them all (#7111)",
	async () => {
		const run = harness({ maxShellCommands: 2, maxShellCommandsPerSession: 1 });
		try {
			const hog = await run.launch("hog-1", "subagent-hog");
			await run.launch("hog-2", "subagent-hog");
			const other = await run.launch("other-1", "subagent-other");
			assert.ok(await until(() => run.ran("hog-1") && run.ran("other-1")), "each session gets its share");
			await run.launch("other-2", "subagent-other");
			await run.stop(other);
			assert.ok(await until(() => run.ran("other-2")), "a session's freed slot goes to its next command");
			assert.equal(run.ran("hog-2"), false, "the hog never holds more than its share");
			await run.stop(hog);
			assert.ok(await until(() => run.ran("hog-2")));
		} finally {
			await run.close();
		}
	},
);

test.runIf(posix)("closing the owner ends its queued commands without running them (#7111)", async () => {
	const run = harness({ maxShellCommands: 1 });
	let closed = false;
	try {
		await run.launch("first");
		const queued = await run.launch("queued");
		assert.ok(run.supervisor.commandSlotPlace(queued));
		await run.host.close("session-close");
		closed = true;
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(run.ran("queued"), false);
		assert.equal(run.supervisor.commandSlotUsage().waiting, 0);
		assert.equal(run.supervisor.commandSlotUsage().running, 0);
	} finally {
		if (!closed) await run.close();
	}
});

test.runIf(posix)(
	"a reload stops the commands still waiting for a slot before they start; running ones go on and the queue moves",
	async () => {
		const run = harness({ maxShellCommands: 1 });
		try {
			const first = await run.launch("first");
			const queued = await run.launch("queued");
			assert.ok(await until(() => run.ran("first")));
			await run.host.retireUnstartedCommands();
			const stopped = await run.supervisor.waitForTask(queued, 0);
			assert.ok(stopped.ok);
			assert.deepEqual(stopped.value.kind === "settled" && stopped.value.result, {
				kind: "cancelled",
				cause: "owner-close",
				reload: true,
			});
			assert.ok(await until(() => run.supervisor.commandSlotUsage().waiting === 0), "it left the queue");
			const after = await run.launch("after");
			assert.equal(run.supervisor.commandSlotPlace(after)?.ahead, 0);
			await run.stop(first);
			assert.ok(await until(() => run.ran("after")), "the next launch gets the slot");
			await new Promise((resolve) => setTimeout(resolve, 300));
			assert.equal(run.ran("queued"), false, "the stopped command never ran");
			await run.stop(after);
		} finally {
			await run.close();
		}
	},
);

test.runIf(posix)(
	"a command whose launch is still being admitted when the session reloads never starts and holds no slot",
	async () => {
		const run = harness({ maxShellCommands: 1 });
		try {
			const first = await run.launch("first");
			const launching = run.supervisor.startCommandTask(
				run.host.ownerBinding.owner,
				{ kind: "command", command: `touch '${run.dir}/late'; sleep 600`, terminal: { kind: "pipe" } },
				crypto.randomUUID() as OperationId,
			);
			// The claim is made at once; its task is admitted later.
			await run.host.retireUnstartedCommands();
			const started = await launching;
			assert.ok(started.ok);
			const stopped = await run.supervisor.waitForTask(started.value, 15_000);
			assert.ok(stopped.ok && stopped.value.kind === "settled");
			assert.deepEqual(stopped.value.result, { kind: "cancelled", cause: "owner-close", reload: true });
			assert.ok(await until(() => run.supervisor.commandSlotUsage().waiting === 0));
			await run.stop(first);
			const after = await run.launch("after");
			assert.ok(await until(() => run.ran("after")), "no slot was kept for the stopped command");
			assert.equal(run.ran("late"), false);
			await run.stop(after);
		} finally {
			await run.close();
		}
	},
);

test.runIf(posix)(
	"a launch that got a slot but still waits for its process permit when the session reloads never starts and frees its slot",
	async () => {
		const permit = Promise.withResolvers<void>();
		let asked = 0;
		const admission: ResourceAdmission = {
			async acquire() {
				asked++;
				if (asked === 1) await permit.promise;
				return async () => {};
			},
		};
		const run = harness({ maxShellCommands: 1 }, admission);
		try {
			const launching = run.supervisor.startCommandTask(
				run.host.ownerBinding.owner,
				{ kind: "command", command: `touch '${join(run.dir, "late")}'`, terminal: { kind: "pipe" } },
				crypto.randomUUID() as OperationId,
			);
			assert.ok(await until(() => asked === 1), "it waits for its permit");
			await run.host.retireUnstartedCommands();
			permit.resolve();
			const refused = await launching;
			assert.equal(refused.ok, false);
			assert.equal(!refused.ok && refused.error.code, "SessionReloading");
			const next = await run.launch("next");
			assert.ok(await until(() => run.ran("next")), "its slot went to the next launch");
			assert.equal(run.ran("late"), false);
			await run.stop(next);
		} finally {
			await run.close();
		}
	},
);

test.runIf(posix)("a queued command that started holds its slot until it ends (#7111)", async () => {
	const run = harness({ maxShellCommands: 1 });
	try {
		const first = await run.launch("first");
		const queued = await run.launch("queued");
		await run.stop(first);
		assert.ok(await until(() => run.ran("queued")));
		const third = await run.launch("third");
		assert.equal(run.supervisor.commandSlotPlace(third)?.ahead, 0, "the started command keeps the only slot");
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(run.ran("third"), false);
		await run.stop(queued);
		assert.ok(await until(() => run.ran("third")), "its slot frees when it ends");
		await run.stop(third);
	} finally {
		await run.close();
	}
});

test.runIf(posix)("a raised limit starts queued commands when a wait or /tasks reads the queue (#7111)", async () => {
	const slots = { maxShellCommands: 1, maxShellCommandsPerSession: 5 };
	const run = harness(slots);
	try {
		await run.launch("server");
		const queued = await run.launch("queued");
		slots.maxShellCommands = 2;
		assert.equal(run.supervisor.commandSlotPlace(queued), undefined, "reading its place starts it");
		assert.ok(await until(() => run.ran("queued")));
		await run.launch("after");
		slots.maxShellCommands = 3;
		assert.equal(run.supervisor.commandSlotUsage().waiting, 0, "reading the usage starts it");
		assert.ok(await until(() => run.ran("after")));
	} finally {
		await run.close();
	}
});

test.runIf(posix)(
	"a launch past a session's full queue is refused and never runs (#7111)",
	async () => {
		const run = harness({ maxShellCommands: 1 });
		try {
			const first = await run.launch("first");
			const owner = run.host.ownerBinding.owner;
			const queued = [];
			for (let index = 0; index < MAX_QUEUED_COMMANDS_PER_SESSION; index++)
				queued.push(
					run.supervisor.startCommandTask(
						owner,
						{ kind: "command", command: "true", terminal: { kind: "pipe" } },
						crypto.randomUUID() as OperationId,
					),
				);
			for (const started of await Promise.all(queued)) assert.ok(started.ok);
			const refused = await run.supervisor.startCommandTask(
				owner,
				{ kind: "command", command: `touch '${join(run.dir, "refused")}'`, terminal: { kind: "pipe" } },
				crypto.randomUUID() as OperationId,
			);
			assert.deepEqual(refused, {
				ok: false,
				error: {
					code: "CapacityExhausted",
					// The words the model and the user read, as the troubleshooting table in background-tasks.md quotes them.
					message:
						"1024 commands from this session are already waiting for a free command slot, the most one session queues. Stop commands you no longer need with kill or /tasks, then run this command again.",
				},
			});
			assert.equal(run.supervisor.commandSlotUsage().waiting, MAX_QUEUED_COMMANDS_PER_SESSION);
			await run.stop(first);
			await new Promise((resolve) => setTimeout(resolve, 300));
			assert.equal(run.ran("refused"), false);
		} finally {
			await run.close();
		}
	},
	120_000,
);

test("a queued launch with a timeout says the timeout counts from its start (#7111)", () => {
	const place = {
		ahead: 0,
		running: 1,
		sessionRunning: 1,
		limits: { total: 1, perSession: 1, totalSource: "setting", perSessionSource: "default" },
	} as const;
	assert.match(queuedReceipt("task-1", place, 30), / Its timeout counts from its start\.$/);
	assert.doesNotMatch(queuedReceipt("task-1", place, undefined), /timeout/);
});

test.runIf(posix)("the bash tool says a launch is queued, and wait and kill work on its task id (#7111)", async () => {
	const run = harness({ maxShellCommands: 1 });
	const tool = createBashToolDefinition(process.cwd(), { taskOwner: run.host.ownerBinding });
	try {
		const first = await run.launch("first");
		const launched = await tool.execute("queued", { command: "echo started", wait: { kind: "background" } });
		const taskId = launched.details?.observation?.taskId as TaskId;
		const text = launched.content.map((part) => ("text" in part ? part.text : "")).join("");
		assert.match(
			text,
			new RegExp(
				`Command is queued \\(task ${taskId}\\): 1 shell command is starting, the most Atomic starts at once \\(set by tasks\\.maxShellCommands\\)\\. It starts by itself as soon as one of them has started; kill stops it before it starts\\.$`,
			),
		);
		assert.ok(launched.details?.queued);

		const waited = await tool.execute("wait", { action: "wait", id: taskId, budgetMs: 0 });
		const waitText = waited.content.map((part) => ("text" in part ? part.text : "")).join("");
		assert.match(waitText, new RegExp(`Task ${taskId} is queued: `));
		// Where it stands, for the row that shows the wait.
		assert.deepEqual(waited.details?.queued, {
			ahead: 0,
			running: 1,
			sessionRunning: 1,
			limits: { total: 1, perSession: 1, totalSource: "setting", perSessionSource: "default" },
		});

		await run.stop(first);
		const done = await tool.execute("wait-done", { action: "wait", id: taskId, budgetMs: 15_000 });
		const doneText = done.content.map((part) => ("text" in part ? part.text : "")).join("");
		assert.match(doneText, /started/);
		assert.match(doneText, new RegExp(`Task ${taskId} completed`));
	} finally {
		await run.close();
	}
});

test.runIf(posix)("a session's tasks.maxShellCommands setting queues its shells past the limit (#7111)", async () => {
	const harness = await createHarness({
		initialActiveToolNames: ["bash"],
		settings: { tasks: { maxShellCommands: 1 } },
	});
	try {
		const bash = harness.session.agent.state.tools.find((tool) => tool.name === "bash");
		assert.ok(bash);
		const launch = (id: string) =>
			bash.execute(id, { command: "sleep 600", wait: { kind: "background" }, timeout: 30 }) as Promise<{
				details?: BashToolDetails;
			}>;
		const first = await launch("first");
		assert.equal(first.details?.queued, undefined, "the first shell runs");
		const second = await launch("second");
		assert.equal(second.details?.queued?.limits.total, 1, "the second waits: the session's setting is the limit");
		assert.equal(second.details?.queued?.limits.totalSource, "setting");
	} finally {
		await harness.session.dispose().catch(() => {});
		await harness.cleanup();
	}
});

test.runIf(posix)(
	"a queued command takes its process permit only when its slot frees, and binds its process group to it (#7111)",
	async () => {
		const permits: { held: number; bound: ResourceProcessIdentity[]; released: number } = {
			held: 0,
			bound: [],
			released: 0,
		};
		const admission: ResourceAdmission = {
			async acquire(kind) {
				assert.equal(kind, "process");
				permits.held++;
				const release: ResourcePermit = Object.assign(
					async () => {
						permits.held--;
						permits.released++;
					},
					{
						bindProcess: async (identity: ResourceProcessIdentity) => {
							permits.bound.push(identity);
						},
					},
				);
				return release;
			},
		};
		const run = harness({ maxShellCommands: 1 }, admission);
		try {
			const first = await run.launch("first");
			const queued = await run.launch("queued");
			assert.equal(permits.held, 1, "a queued command holds no permit");
			assert.equal(permits.bound.length, 1);
			await run.stop(first);
			assert.ok(await until(() => run.ran("queued") && permits.bound.length === 2));
			assert.ok(await until(() => permits.held === 1), "the first command's permit is released at its cleanup");
			const [own, queuedGroup] = permits.bound;
			assert.equal(queuedGroup?.kind, "unix-process-group");
			assert.ok(Number.isSafeInteger(queuedGroup.id) && queuedGroup.id > 0, `a process group id: ${queuedGroup.id}`);
			assert.notEqual(queuedGroup.id, own?.id, "the queued command binds its own process group");
			await run.stop(queued);
			assert.ok(await until(() => permits.held === 0));
		} finally {
			await run.close();
		}
	},
);

test.runIf(posix)(
	"raising the limit starts queued commands without waiting for another launch or end (#7111)",
	async () => {
		const slots: { maxShellCommands: number; maxShellCommandsPerSession: number } = {
			maxShellCommands: 1,
			maxShellCommandsPerSession: 5,
		};
		const run = harness(slots);
		try {
			await run.launch("server");
			const queued = await run.launch("queued");
			assert.ok(run.supervisor.commandSlotPlace(queued));
			slots.maxShellCommands = 2;
			dispatchCommandSlots();
			assert.ok(await until(() => run.ran("queued")), "a raised limit starts what waits");
		} finally {
			await run.close();
		}
	},
);

test.runIf(posix)(
	"when the owner whose settings set the smallest limit closes, the larger limit applies at once (#7111)",
	async () => {
		const strict = harness({ maxShellCommands: 1 });
		const roomy = harness({ maxShellCommands: 3, maxShellCommandsPerSession: 3 });
		try {
			await roomy.launch("server");
			const queued = await roomy.launch("queued");
			assert.equal(roomy.supervisor.commandSlotPlace(queued)?.limits.total, 1);
			await strict.close();
			assert.ok(await until(() => roomy.ran("queued")), "the closed owner's smaller limit no longer applies");
		} finally {
			await roomy.close();
		}
	},
);

test.runIf(posix).each([
	[
		"throws",
		() => {
			throw new Error("native release failed");
		},
		true,
	],
	["refuses", () => ({ ok: false, error: { code: "UnknownTask", message: "native release refused" } }), true],
	[
		"refuses, and it holds no permit",
		() => ({ ok: false, error: { code: "UnknownTask", message: "native release refused" } }),
		false,
	],
] as const)(
	"a queued command whose native release %s never runs: it settles cancelled, and its slot and any permit go back (#7111)",
	async (_how, refusal, withPermits) => {
		const natives = createRequire(import.meta.url)("@bastani/atomic-natives") as {
			TaskSupervisor: { prototype: { releaseCommandTask: (...args: unknown[]) => unknown } };
		};
		const release = natives.TaskSupervisor.prototype.releaseCommandTask;
		let held = 0;
		const admission: ResourceAdmission = {
			async acquire() {
				held++;
				return async () => {
					held--;
				};
			},
		};
		const run = harness({ maxShellCommands: 1 }, withPermits ? admission : undefined);
		try {
			const first = await run.launch("first");
			const queued = await run.launch("queued");
			natives.TaskSupervisor.prototype.releaseCommandTask = refusal;
			await run.stop(first);
			assert.ok(
				await until(() => run.supervisor.commandSlotPlace(queued) === undefined && held === 0),
				"both permits are back",
			);
			natives.TaskSupervisor.prototype.releaseCommandTask = release;
			const outcome = await run.supervisor.initialObservation(queued, { kind: "foreground", budgetMs: 5_000 });
			assert.ok(outcome.ok && outcome.value.kind === "settled" && outcome.value.result.kind === "cancelled");
			assert.equal(run.ran("queued"), false);
			const next = await run.launch("next");
			assert.ok(await until(() => run.ran("next")), "the slot came back");
			await run.stop(next);
		} finally {
			natives.TaskSupervisor.prototype.releaseCommandTask = release;
			await run.close();
		}
	},
);

test.runIf(posix)(
	"a queued command whose process can't be bound to its permit is stopped, and its slot goes to the next launch (#7111)",
	async () => {
		let binds = 0;
		const admission: ResourceAdmission = {
			async acquire() {
				return Object.assign(async () => {}, {
					bindProcess: async () => {
						// The first launch binds at its start; the second is the queued one.
						if (++binds === 2) throw new Error("no process group for it");
					},
				});
			},
		};
		const run = harness({ maxShellCommands: 1 }, admission);
		try {
			const first = await run.launch("first");
			const unbound = await run.launch("unbound");
			const next = await run.launch("next");
			await run.stop(first);
			const outcome = await run.supervisor.initialObservation(unbound, { kind: "foreground", budgetMs: 15_000 });
			assert.ok(outcome.ok && outcome.value.kind === "settled", "the unbound command was stopped");
			assert.equal(outcome.value.result.kind, "cancelled");
			assert.ok(await until(() => run.ran("next")), "its slot went to the next launch");
			await run.stop(next);
		} finally {
			await run.close();
		}
	},
);

test.runIf(posix)("a queued command whose permit binds no process runs on like any other (#7111)", async () => {
	const admission: ResourceAdmission = {
		async acquire() {
			return async () => {};
		},
	};
	const run = harness({ maxShellCommands: 1 }, admission);
	try {
		const first = await run.launch("first");
		const queued = await run.launch("queued");
		await run.stop(first);
		assert.ok(await until(() => run.ran("queued")));
		const outcome = await run.supervisor.initialObservation(queued, { kind: "foreground", budgetMs: 300 });
		assert.ok(outcome.ok && outcome.value.kind === "yielded", "it is still running: nothing stopped it");
		await run.stop(queued);
	} finally {
		await run.close();
	}
});

test.runIf(posix)("a launch that fails to start holds no slot afterwards (#7111)", async () => {
	let refuse = true;
	const admission: ResourceAdmission = {
		async acquire() {
			if (refuse) {
				refuse = false;
				throw new Error("no process permits left");
			}
			return async () => {};
		},
	};
	const run = harness({ maxShellCommands: 1 }, admission);
	const { owner } = run.host.ownerBinding;
	const command = (cwd?: string): CommandIntent => ({
		kind: "command",
		command: "true",
		terminal: { kind: "pipe" },
		...(cwd ? { cwd } : {}),
	});
	try {
		await assert.rejects(
			run.supervisor.startCommandTask(owner, command(), crypto.randomUUID() as OperationId),
			/no process permits left/,
		);
		const badCwd = await run.supervisor.startCommandTask(
			owner,
			command(join(run.dir, "missing")),
			crypto.randomUUID() as OperationId,
		);
		assert.equal(badCwd.ok, false, "a launch in a directory that does not exist fails");
		const next = await run.launch("next");
		assert.equal(run.supervisor.commandSlotPlace(next), undefined, "the next launch got the slot at once");
		assert.ok(await until(() => run.ran("next")));
		await run.stop(next);
	} finally {
		await run.close();
	}
});

test.runIf(posix)("a queued launch given its slot before its task is admitted starts once it is (#7111)", async () => {
	const slots = { maxShellCommands: 1, maxShellCommandsPerSession: 5 };
	const run = harness(slots);
	try {
		await run.launch("first");
		// The claim is made before the native admission is awaited, so this launch waits in the queue meanwhile.
		const pending = run.supervisor.startCommandTask(
			run.host.ownerBinding.owner,
			{ kind: "command", command: `touch '${join(run.dir, "early")}'; sleep 600`, terminal: { kind: "pipe" } },
			crypto.randomUUID() as OperationId,
		);
		slots.maxShellCommands = 2;
		dispatchCommandSlots();
		const started = await pending;
		assert.ok(started.ok);
		assert.ok(await until(() => run.ran("early")), "it starts once its task is admitted");
		await run.stop(started.value);
	} finally {
		await run.close();
	}
});

test.runIf(posix)("an owner keeps no slot claim for a command that ended (#7111)", async () => {
	const run = harness({ maxShellCommands: 1 });
	const { owner } = run.host.ownerBinding;
	try {
		const first = await run.launch("first");
		const queued = await run.launch("queued");
		assert.equal(taskHostStateSizesForTesting(owner).slotClaims, 2);
		await run.stop(first);
		assert.ok(await until(() => run.ran("queued")));
		await run.stop(queued);
		assert.ok(
			await until(() => {
				run.host.taskRecords();
				return taskHostStateSizesForTesting(owner).slotClaims === 0;
			}),
			JSON.stringify(taskHostStateSizesForTesting(owner)),
		);
	} finally {
		await run.close();
	}
});

test.runIf(posix)("a queued command stopped before it starts has no run time in its notice (#7111)", async () => {
	const run = harness({ maxShellCommands: 1 });
	try {
		await run.launch("first");
		const queued = await run.launch("never");
		const queuedId = run.supervisor.taskReference(queued).taskId;
		await new Promise((resolve) => setTimeout(resolve, 300));
		await run.stop(queued);
		const outcome = await run.supervisor.initialObservation(queued, { kind: "foreground", budgetMs: 5_000 });
		assert.ok(outcome.ok && outcome.value.kind === "settled");
		assert.equal(run.ran("never"), false);
		assert.ok(await until(() => run.notified.has(queuedId)), "its notice was given");
		assert.equal(run.settledAfterMs.get(queuedId), undefined, "it never ran, so it has no run time");
	} finally {
		await run.close();
	}
});

test.runIf(posix)("a queued command's notice times its run, not its wait in the queue (#7111)", async () => {
	const run = harness({ maxShellCommands: 1 });
	try {
		const first = await run.launch("first");
		const started = await run.supervisor.startCommandTask(
			run.host.ownerBinding.owner,
			{ kind: "command", command: "true", terminal: { kind: "pipe" } },
			crypto.randomUUID() as OperationId,
		);
		assert.ok(started.ok);
		const queuedId = run.supervisor.taskReference(started.value).taskId;
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		await run.stop(first);
		assert.ok(await until(() => run.settledAfterMs.has(queuedId)));
		assert.ok(
			(run.settledAfterMs.get(queuedId) ?? Number.POSITIVE_INFINITY) < 1_000,
			`timed from its start: ${run.settledAfterMs.get(queuedId)} ms`,
		);
	} finally {
		await run.close();
	}
});

test.runIf(posix)(
	"a queued command without a terminal reads the end of its input when it starts, and takes no input",
	async () => {
		const run = harness({ maxShellCommands: 1 });
		try {
			const first = await run.launch("first");
			const started = await run.supervisor.startCommandTask(
				run.host.ownerBinding.owner,
				{ kind: "command", command: `cat; touch '${join(run.dir, "read")}'`, terminal: { kind: "pipe" } },
				crypto.randomUUID() as OperationId,
			);
			assert.ok(started.ok);
			assert.ok(run.supervisor.commandSlotPlace(started.value), "it waits for a slot");
			const input = run.supervisor.taskStdin(started.value);
			assert.equal(input.ok ? "open" : input.error.code, "StdinClosed", "nothing can type into it");
			await run.stop(first);
			assert.ok(await until(() => run.ran("read")), "cat got the end of its input once the command started");
		} finally {
			await run.close();
		}
	},
);
