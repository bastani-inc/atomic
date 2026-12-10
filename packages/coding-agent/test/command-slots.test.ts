import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, test } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.js";
import {
	type CommandSlotLimits,
	CommandSlotQueue,
	MAX_QUEUED_COMMANDS_PER_SESSION,
	machineCommandLimit,
	parseProcessLimits,
	resolveCommandSlotLimits,
} from "../src/core/tasks/command-slots.js";
import {
	type CommandQueuedPlace,
	queuedReason,
	waitResultTail,
	waitStatus,
} from "../src/core/tools/shell-task-status.js";
import { TASK_MARKS } from "../src/modes/interactive/components/task-marks.js";

const commandSlotsModule = fileURLToPath(new URL("../src/core/tasks/command-slots.ts", import.meta.url));

const limits = (total: number, perSession = total): (() => CommandSlotLimits) => {
	return () => ({ total, perSession, totalSource: "setting", perSessionSource: "setting" });
};

interface Launch {
	readonly id: number;
	readonly session: string;
}

describe("command slot limits", () => {
	test("this machine's limit is four commands per CPU, at least 32, within the open file and process limits", () => {
		assert.equal(machineCommandLimit({ cpus: 2 }), 32);
		assert.equal(machineCommandLimit({ cpus: 80 }), 320);
		assert.equal(machineCommandLimit({ cpus: 80, openFiles: 1024 }), 128);
		assert.equal(machineCommandLimit({ cpus: 80, openFiles: 1_048_576, processes: 400 }), 100);
		assert.equal(machineCommandLimit({ cpus: 1, openFiles: 4 }), 1);
	});

	test("the soft open-file and process limits are read from /proc/self/limits", () => {
		const text = [
			"Limit                     Soft Limit           Hard Limit           Units     ",
			"Max processes             2063497              2063497              processes ",
			"Max open files            1048576              1048576              files     ",
			"Max locked memory         8388608              8388608              bytes     ",
		].join("\n");
		assert.deepEqual(parseProcessLimits(text), { openFiles: 1_048_576, processes: 2_063_497 });
		assert.deepEqual(
			parseProcessLimits("Max processes             unlimited            unlimited            processes"),
			{},
		);
		// A limit that is not a positive whole number limits nothing.
		assert.deepEqual(
			parseProcessLimits(
				[
					"Max processes             0                    0                    processes ",
					"Max open files            1.5                  4096                 files     ",
				].join("\n"),
			),
			{},
		);
	});

	test.runIf(process.platform === "linux")(
		"on Linux, the machine's limit stays within this process's own open-file limit",
		() => {
			// A process whose soft open-file limit is 160 runs at most 160 / 8 = 20 commands, however many CPUs it has.
			const script = `
				const { resolveCommandSlotLimits } = await import(${JSON.stringify(pathToFileURL(commandSlotsModule).href)});
				for (let tries = 0; tries < 200 && resolveCommandSlotLimits([]).total !== 20; tries++)
					await new Promise((resolve) => setTimeout(resolve, 10));
				console.log(resolveCommandSlotLimits([]).total);`;
			const printed = execFileSync(
				"bash",
				["-c", 'ulimit -n 160 && exec "$0" --input-type=module -e "$1"', process.execPath, script],
				{ encoding: "utf8" },
			);
			assert.equal(printed.trim(), "20");
		},
	);

	test("with no setting, the machine's limit applies and a session gets half of it", () => {
		assert.deepEqual(
			resolveCommandSlotLimits([{}], () => 320),
			{ total: 320, perSession: 160, totalSource: "machine", perSessionSource: "default" },
		);
		assert.deepEqual(
			resolveCommandSlotLimits([], () => 1),
			{ total: 1, perSession: 1, totalSource: "machine", perSessionSource: "default" },
		);
	});

	test("when sessions set different limits the smallest applies, and a session's share never exceeds the total", () => {
		assert.deepEqual(
			resolveCommandSlotLimits(
				[{ maxShellCommands: 100 }, { maxShellCommands: 40, maxShellCommandsPerSession: 60 }, {}],
				() => 320,
			),
			{ total: 40, perSession: 40, totalSource: "setting", perSessionSource: "setting" },
		);
		assert.deepEqual(
			resolveCommandSlotLimits([{ maxShellCommandsPerSession: 5 }], () => 320),
			{ total: 320, perSession: 5, totalSource: "machine", perSessionSource: "setting" },
		);
		assert.deepEqual(
			resolveCommandSlotLimits([{ maxShellCommandsPerSession: 5 }, { maxShellCommandsPerSession: 3 }], () => 320),
			{ total: 320, perSession: 3, totalSource: "machine", perSessionSource: "setting" },
		);
	});

	test("a value that is not a positive whole number is ignored", () => {
		assert.deepEqual(
			resolveCommandSlotLimits([{ maxShellCommands: 0, maxShellCommandsPerSession: 2.5 }], () => 64),
			{ total: 64, perSession: 32, totalSource: "machine", perSessionSource: "default" },
		);
	});
});

describe("command slot queue", () => {
	test("a launch already waiting can't be queued again, and a session that holds no slot can't release one", () => {
		const slots = new CommandSlotQueue<string>(limits(1));
		slots.enqueue("a", "a1");
		slots.enqueue("a", "a2");
		assert.throws(() => slots.enqueue("a", "a2"), /^Error: A launch is queued once$/);
		assert.equal(slots.waiting, 1, "the queue is as it was");
		assert.throws(() => slots.release("b"), /^Error: No command slot is held by session b$/);
		assert.equal(slots.running, 1, "the slots are as they were");
	});

	test("a launch starts at once while slots are free, and waits in line once they are taken", () => {
		const slots = new CommandSlotQueue<string>(limits(2));
		assert.deepEqual(slots.enqueue("a", "a1"), ["a1"]);
		assert.deepEqual(slots.enqueue("a", "a2"), ["a2"]);
		assert.deepEqual(slots.enqueue("a", "a3"), []);
		assert.deepEqual(slots.place("a3"), {
			ahead: 0,
			running: 2,
			limits: limits(2)(),
		});
		assert.deepEqual(slots.release("a"), ["a3"]);
		assert.equal(slots.place("a3"), undefined);
	});

	test("freed slots alternate between the sessions that wait", () => {
		const slots = new CommandSlotQueue<string>(limits(1));
		assert.deepEqual(slots.enqueue("a", "a0"), ["a0"]);
		for (const item of ["a1", "a2", "a3"]) slots.enqueue("a", item);
		for (const item of ["b1", "b2"]) slots.enqueue("b", item);
		const order: string[] = [];
		let session = "a";
		for (let step = 0; step < 5; step++) {
			const [next] = slots.release(session);
			order.push(next);
			session = next[0];
		}
		assert.deepEqual(order, ["a1", "b1", "a2", "b2", "a3"]);
	});

	test("a session that starts waiting is served after every session already waiting", () => {
		const slots = new CommandSlotQueue<string>(limits(1));
		slots.enqueue("a", "a0");
		slots.enqueue("a", "a1");
		slots.enqueue("b", "b1");
		assert.deepEqual(slots.release("a"), ["a1"]);
		slots.enqueue("c", "c1");
		slots.enqueue("a", "a2");
		assert.deepEqual(slots.release("a"), ["b1"]);
		assert.deepEqual(slots.release("b"), ["c1"]);
		assert.deepEqual(slots.release("c"), ["a2"]);
	});

	test("a session never holds more than its share, so commands that never end cannot starve the others", () => {
		const slots = new CommandSlotQueue<string>(limits(4, 2));
		assert.deepEqual(slots.enqueue("hog", "h1"), ["h1"]);
		assert.deepEqual(slots.enqueue("hog", "h2"), ["h2"]);
		assert.deepEqual(slots.enqueue("hog", "h3"), []);
		assert.deepEqual(slots.enqueue("b", "b1"), ["b1"]);
		assert.deepEqual(slots.enqueue("b", "b2"), ["b2"]);
		assert.deepEqual(slots.enqueue("b", "b3"), []);
		assert.deepEqual(slots.release("b"), ["b3"]);
	});

	test("a cancelled launch leaves its queue and never gets a slot", () => {
		const slots = new CommandSlotQueue<string>(limits(1));
		slots.enqueue("a", "a0");
		slots.enqueue("a", "a1");
		slots.enqueue("a", "a2");
		assert.equal(slots.cancel("a1"), true);
		assert.equal(slots.cancel("a1"), false);
		assert.equal(slots.cancel("a0"), false, "a launch holding a slot is not waiting");
		assert.deepEqual(slots.release("a"), ["a2"]);
		assert.deepEqual(slots.release("a"), []);
		assert.equal(slots.waiting, 0);
		assert.equal(slots.running, 0);
	});

	test(`a session queues at most ${MAX_QUEUED_COMMANDS_PER_SESSION} launches`, () => {
		const slots = new CommandSlotQueue<number>(limits(1));
		slots.enqueue("a", -1);
		for (let id = 0; id < MAX_QUEUED_COMMANDS_PER_SESSION; id++) assert.deepEqual(slots.enqueue("a", id), []);
		assert.equal(slots.enqueue("a", MAX_QUEUED_COMMANDS_PER_SESSION), undefined);
		assert.deepEqual(slots.enqueue("b", -2), [], "another session still queues");
	});

	test("raising the limit hands the new slots out at once", () => {
		let total = 1;
		const slots = new CommandSlotQueue<string>(() => limits(total)());
		slots.enqueue("a", "a0");
		slots.enqueue("a", "a1");
		slots.enqueue("b", "b1");
		total = 3;
		assert.deepEqual(slots.dispatch(), ["a1", "b1"]);
	});

	// Random schedules over three sessions, one of which may run commands that never end, checked step by step:
	// within the limits, one place per launch, first come first served within a session, a session that can take a
	// slot gets one before any other session gets a third since it started waiting, cancelled launches never run, and
	// nothing is left waiting that could run.
	test("random schedules keep every scheduling guarantee", () => {
		let seed = 0x7111;
		const random = (n: number) => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed % n;
		};
		const sessions = ["hog", "b", "c"];
		for (let walk = 0; walk < 4000; walk++) {
			const total = 1 + random(3);
			const perSession = 1 + random(total);
			const slots = new CommandSlotQueue<Launch>(limits(total, perSession));
			const waiting = new Map<string, Launch[]>(sessions.map((s) => [s, []]));
			const running: Launch[] = [];
			const forever = new Set<number>();
			const served = new Map<string, number[]>(sessions.map((s) => [s, []]));
			const cancelled = new Set<number>();
			const skips = new Map<string, number>(sessions.map((s) => [s, 0]));
			let next = 0;
			const eligible = (session: string) =>
				(waiting.get(session)?.length ?? 0) > 0 && running.filter((l) => l.session === session).length < perSession;
			const take = (granted: Launch[] | undefined) => {
				assert.ok(granted);
				for (const launch of granted) {
					const queue = waiting.get(launch.session) ?? [];
					assert.equal(queue[0], launch, "first come first served within a session");
					queue.shift();
					assert.ok(!cancelled.has(launch.id), "a cancelled launch never runs");
					running.push(launch);
					served.get(launch.session)?.push(launch.id);
					for (const session of sessions) {
						if (session === launch.session || !eligible(session)) skips.set(session, 0);
						else skips.set(session, (skips.get(session) ?? 0) + 1);
						assert.ok(
							(skips.get(session) ?? 0) <= sessions.length - 1,
							"a waiting session waits one turn of each",
						);
					}
				}
				assert.ok(running.length <= total, "within the limit");
				for (const session of sessions)
					assert.ok(running.filter((l) => l.session === session).length <= perSession, "within the share");
				assert.ok(
					running.length === total || sessions.every((session) => !eligible(session)),
					"no launch waits while it could run",
				);
				assert.equal(slots.running, running.length);
				assert.equal(
					slots.waiting,
					[...waiting.values()].reduce((n, q) => n + q.length, 0),
				);
			};
			for (let step = 0; step < 40; step++) {
				const action = random(3);
				const session = sessions[random(sessions.length)];
				if (action === 0) {
					const launch = { id: next++, session };
					if (session === "hog" && random(3) === 0) forever.add(launch.id);
					waiting.get(session)?.push(launch);
					take(slots.enqueue(session, launch));
				} else if (action === 1) {
					const ends = running.filter((l) => !forever.has(l.id));
					if (ends.length === 0) continue;
					const launch = ends[random(ends.length)];
					running.splice(running.indexOf(launch), 1);
					take(slots.release(launch.session));
				} else {
					const queue = waiting.get(session) ?? [];
					if (queue.length === 0) continue;
					const launch = queue[random(queue.length)];
					assert.equal(slots.cancel(launch), true);
					queue.splice(queue.indexOf(launch), 1);
					cancelled.add(launch.id);
					// A session that no longer waits starts a new wait, at the back, when it launches again.
					if (queue.length === 0) skips.set(session, 0);
					take([]);
				}
			}
			for (const [session, ids] of served)
				assert.deepEqual(
					ids,
					[...ids].sort((x, y) => x - y),
					`${session} was served in launch order`,
				);
			// Once every command that can end has ended, every waiting launch of a session that never runs forever got a slot.
			for (
				let drained = running.find((l) => !forever.has(l.id));
				drained;
				drained = running.find((l) => !forever.has(l.id))
			) {
				running.splice(running.indexOf(drained), 1);
				take(slots.release(drained.session));
			}
			if (perSession < total)
				for (const session of ["b", "c"]) assert.deepEqual(waiting.get(session), [], `${session} is never starved`);
		}
	});
});

describe("command slot settings", () => {
	test("only whole numbers of at least 1 are read from tasks.maxShellCommands and tasks.maxShellCommandsPerSession", () => {
		const read = (tasks: Record<string, unknown>) =>
			SettingsManager.inMemory({ tasks } as never).getTaskCommandSlotSettings();
		assert.deepEqual(read({ maxShellCommands: 8, maxShellCommandsPerSession: 1 }), {
			maxShellCommands: 8,
			maxShellCommandsPerSession: 1,
		});
		for (const value of [0, -4, 2.5, "8", Number.NaN, Number.POSITIVE_INFINITY, null])
			assert.deepEqual(
				read({ maxShellCommands: value, maxShellCommandsPerSession: value }),
				{},
				`${String(value)} is ignored`,
			);
		assert.deepEqual(read({}), {});
	});
});

describe("queued command reasons", () => {
	const place = (
		running: number,
		sessionRunning: number,
		ahead: number,
		limits: CommandSlotLimits,
	): CommandQueuedPlace => ({ running, sessionRunning, ahead, limits });
	const machine: CommandSlotLimits = {
		total: 320,
		perSession: 160,
		totalSource: "machine",
		perSessionSource: "default",
	};
	const set: CommandSlotLimits = { total: 4, perSession: 2, totalSource: "setting", perSessionSource: "setting" };

	test("a command waiting for the total limit names how many run and the setting that changes it", () => {
		assert.equal(
			queuedReason(place(320, 3, 0, machine)),
			"320 shell commands are starting, the most Atomic starts at once (sized for this machine; tasks.maxShellCommands changes it). It starts by itself as soon as one of them has started; kill stops it before it starts.",
		);
		assert.equal(
			queuedReason(place(1, 1, 2, { ...set, total: 1, perSession: 1 })),
			"1 shell command is starting, the most Atomic starts at once (set by tasks.maxShellCommands). It starts by itself as soon as one of them has started, after 2 earlier commands of this session; kill stops it before it starts.",
		);
	});

	test("a wait on a queued command reads as queued for a command slot, not as still running", () => {
		const yielded = { kind: "yielded", taskId: "task-1", waitId: "wait-1", reason: "elapsed" } as never;
		assert.deepEqual(waitStatus(yielded, false, place(4, 2, 0, set)), {
			mark: TASK_MARKS.shell,
			tone: "warning",
			label: "queued for a command slot",
		});
		assert.equal(waitStatus(yielded, false).label, "still running");
	});

	test("what the model reads after a wait's output: truncation, the task's state, and where the full output is", () => {
		const settled = {
			kind: "settled",
			taskId: "task-1",
			result: { kind: "completed", exitCode: 0 },
		} as never;
		assert.equal(
			waitResultTail({ observation: settled, truncated: true, fullOutputPath: "/tmp/task-1.log" }),
			"\n[Output truncated.]\n\nTask task-1 completed with exit code 0.\nFull output: /tmp/task-1.log",
		);
		assert.equal(
			waitResultTail({ observation: settled, truncated: false }),
			"\n\nTask task-1 completed with exit code 0.",
		);
		// A command that settled reads as settled, even when a place in the queue was read before it ended.
		assert.equal(
			waitResultTail({ observation: settled, truncated: false, queued: place(4, 2, 0, set) }),
			"\n\nTask task-1 completed with exit code 0.",
		);
	});

	test("a command waiting for its session's share names how many the session runs and the setting that changes it", () => {
		assert.equal(
			queuedReason(place(2, 2, 1, set)),
			"this session is already starting 2 shell commands, the most one session starts at once (set by tasks.maxShellCommandsPerSession). It starts by itself as soon as one of them has started, after 1 earlier command of this session; kill stops it before it starts.",
		);
		assert.equal(
			queuedReason(place(1, 1, 0, { ...machine, total: 2, perSession: 1 })),
			"this session is already starting 1 shell command, the most one session starts at once (half of the 2 Atomic starts; tasks.maxShellCommandsPerSession changes it). It starts by itself as soon as one of them has started; kill stops it before it starts.",
		);
	});
});
