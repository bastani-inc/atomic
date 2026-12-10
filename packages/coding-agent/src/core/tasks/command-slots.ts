import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";

/**
 * The shell commands one Atomic process starts at once, its sessions' and subagents' shells together. A command holds a
 * slot only while it starts, so commands that never end (dev servers, watchers) hold none while they run. A launch over
 * the limit is not refused: it waits in its session's queue and starts by itself when a slot frees. Slots go
 * round-robin across the sessions that wait (a subagent is its own session), first come first served within a session,
 * and no session holds more than its share at once.
 */
export interface CommandSlotLimits {
	/** Shell commands the process starts at once. */
	readonly total: number;
	/** Shell commands one session starts at once; never more than {@link total}. */
	readonly perSession: number;
	/** Where {@link total} came from: a session's `tasks.maxShellCommands` setting, or this machine's size. */
	readonly totalSource: "setting" | "machine";
	/** Where {@link perSession} came from: the `tasks.maxShellCommandsPerSession` setting, or half of {@link total}. */
	readonly perSessionSource: "setting" | "default";
}

/** A session's `tasks.maxShellCommands` and `tasks.maxShellCommandsPerSession` settings, when it sets them. */
export interface CommandSlotSettings {
	readonly maxShellCommands?: number;
	readonly maxShellCommandsPerSession?: number;
}

/** A session queues at most this many launches; one more is refused. It bounds what a runaway launch loop holds. */
export const MAX_QUEUED_COMMANDS_PER_SESSION = 1024;

/** Why a launch past {@link MAX_QUEUED_COMMANDS_PER_SESSION} was refused, in the words the model and the user read. */
export const COMMAND_QUEUE_FULL_MESSAGE = `${MAX_QUEUED_COMMANDS_PER_SESSION} commands from this session are already waiting for a free command slot, the most one session queues. Stop commands you no longer need with kill or /tasks, then run this command again.`;

const MIN_MACHINE_LIMIT = 32;
const COMMANDS_PER_CPU = 4;
const OPEN_FILES_PER_COMMAND = 8;
const PROCESSES_PER_COMMAND = 4;

interface MachineFacts {
	readonly cpus: number;
	/** Soft `RLIMIT_NOFILE`, when the platform reports it. */
	readonly openFiles?: number;
	/** Soft `RLIMIT_NPROC`, when the platform reports it. */
	readonly processes?: number;
}

/** Parses the soft open-file and process limits out of the text of `/proc/self/limits`. */
export function parseProcessLimits(text: string): Pick<MachineFacts, "openFiles" | "processes"> {
	const soft = (name: string): number | undefined => {
		const line = text.split("\n").find((row) => row.startsWith(name));
		const value = line?.slice(name.length).trim().split(/\s+/)[0];
		if (value === undefined || value === "unlimited") return undefined;
		const parsed = Number(value);
		return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
	};
	const openFiles = soft("Max open files");
	const processes = soft("Max processes");
	return {
		...(openFiles === undefined ? {} : { openFiles }),
		...(processes === undefined ? {} : { processes }),
	};
}

let thisMachine: number | undefined;
/** This process's soft limits on Linux, read once in the background when this module loads; empty elsewhere. */
let processLimits: Pick<MachineFacts, "openFiles" | "processes"> = {};
if (process.platform === "linux")
	readFile("/proc/self/limits", "utf8").then(
		(text) => {
			processLimits = parseProcessLimits(text);
			thisMachine = undefined;
		},
		() => {},
	);

/**
 * The limit this machine supports: four commands per CPU, at least 32, and on Linux no more than an eighth of the open
 * file limit and a quarter of the process limit, since each command holds a few descriptors and processes.
 */
export function machineCommandLimit(facts: MachineFacts = { cpus: availableParallelism(), ...processLimits }): number {
	let limit = Math.max(MIN_MACHINE_LIMIT, COMMANDS_PER_CPU * facts.cpus);
	if (facts.openFiles !== undefined) limit = Math.min(limit, Math.floor(facts.openFiles / OPEN_FILES_PER_COMMAND));
	if (facts.processes !== undefined) limit = Math.min(limit, Math.floor(facts.processes / PROCESSES_PER_COMMAND));
	return Math.max(1, limit);
}

/** {@link machineCommandLimit} for this machine, kept: its CPUs and limits don't change while Atomic runs. */
function thisMachineCommandLimit(): number {
	thisMachine ??= machineCommandLimit();
	return thisMachine;
}

function positiveInteger(value: number | undefined): number | undefined {
	return value !== undefined && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

/**
 * The limits in force. Every open session's settings count: when sessions sharing one process set different values,
 * the smallest applies, so no session runs more at once than any of them allows.
 */
export function resolveCommandSlotLimits(
	settings: Iterable<CommandSlotSettings>,
	machine: () => number = thisMachineCommandLimit,
): CommandSlotLimits {
	let total: number | undefined;
	let perSession: number | undefined;
	for (const entry of settings) {
		const max = positiveInteger(entry.maxShellCommands);
		if (max !== undefined) total = Math.min(total ?? max, max);
		const each = positiveInteger(entry.maxShellCommandsPerSession);
		if (each !== undefined) perSession = Math.min(perSession ?? each, each);
	}
	const resolvedTotal = total ?? machine();
	return {
		total: resolvedTotal,
		perSession: Math.min(resolvedTotal, perSession ?? Math.max(1, Math.floor(resolvedTotal / 2))),
		totalSource: total === undefined ? "machine" : "setting",
		perSessionSource: perSession === undefined ? "default" : "setting",
	};
}

/** Where a launch stands in its session's queue, for the text the model and the user read. */
export interface QueuedPlace {
	/** Launches of the same session ahead of it. */
	readonly ahead: number;
	/** Slots held now, by every session: commands starting. */
	readonly running: number;
	readonly limits: CommandSlotLimits;
}

/**
 * Slots for shell commands: a pure scheduler with no clock and no I/O. Each item is one launch. {@link enqueue}
 * returns the items that got a slot, in the order they got it; the caller starts them. A slot is held until the caller
 * {@link release}s it: once its command has started, or ended without starting.
 */
export class CommandSlotQueue<T> {
	readonly #limits: () => CommandSlotLimits;
	readonly #queues = new Map<string, T[]>();
	/** Sessions with a waiting launch, in serving order starting at {@link #cursor}. */
	#ring: string[] = [];
	#cursor = 0;
	readonly #held = new Map<string, number>();
	#running = 0;
	readonly #sessionOf = new Map<T, string>();

	constructor(limits: () => CommandSlotLimits) {
		this.#limits = limits;
	}

	get running(): number {
		return this.#running;
	}

	get waiting(): number {
		return this.#sessionOf.size;
	}

	heldBy(session: string): number {
		return this.#held.get(session) ?? 0;
	}

	/**
	 * Adds a launch to the back of its session's queue, then hands out free slots. The launch gets one at once only when
	 * no other launch that could take it waits. Returns `undefined`, queuing nothing, when the session already has
	 * {@link MAX_QUEUED_COMMANDS_PER_SESSION} launches waiting.
	 */
	enqueue(session: string, item: T): T[] | undefined {
		if (this.#sessionOf.has(item)) throw new Error("A launch is queued once");
		const queue = this.#queues.get(session);
		if (queue && queue.length >= MAX_QUEUED_COMMANDS_PER_SESSION) return undefined;
		if (queue) queue.push(item);
		else {
			this.#queues.set(session, [item]);
			this.#join(session);
		}
		this.#sessionOf.set(item, session);
		return this.dispatch();
	}

	/** Removes a waiting launch; false when it is not waiting (it holds a slot, or is gone). */
	cancel(item: T): boolean {
		const session = this.#sessionOf.get(item);
		if (session === undefined) return false;
		this.#sessionOf.delete(item);
		const queue = this.#queues.get(session) ?? [];
		queue.splice(queue.indexOf(item), 1);
		if (queue.length === 0) this.#leave(session);
		return true;
	}

	/** One of the session's slots is free again: the launch holding it started, ended or failed. Hands out free slots. */
	release(session: string): T[] {
		const held = this.#held.get(session) ?? 0;
		if (held <= 0) throw new Error(`No command slot is held by session ${session}`);
		if (held === 1) this.#held.delete(session);
		else this.#held.set(session, held - 1);
		this.#running--;
		return this.dispatch();
	}

	/** Hands out every free slot to waiting launches: round-robin over sessions, oldest first within one. */
	dispatch(): T[] {
		const granted: T[] = [];
		const limits = this.#limits();
		while (this.#running < limits.total && this.#ring.length > 0) {
			const index = this.#nextEligible(limits.perSession);
			if (index === undefined) break;
			const session = this.#ring[index];
			const queue = this.#queues.get(session) ?? [];
			const item = queue.shift() as T;
			this.#sessionOf.delete(item);
			this.#held.set(session, (this.#held.get(session) ?? 0) + 1);
			this.#running++;
			granted.push(item);
			if (queue.length === 0) {
				this.#queues.delete(session);
				this.#ring.splice(index, 1);
				this.#cursor = this.#ring.length === 0 ? 0 : index % this.#ring.length;
			} else this.#cursor = (index + 1) % this.#ring.length;
		}
		return granted;
	}

	/** Where a waiting launch stands; `undefined` once it holds a slot or is gone. */
	place(item: T): QueuedPlace | undefined {
		const session = this.#sessionOf.get(item);
		if (session === undefined) return undefined;
		return {
			ahead: (this.#queues.get(session) ?? []).indexOf(item),
			running: this.#running,
			limits: this.#limits(),
		};
	}

	/** The first session from the cursor, in ring order, with a waiting launch and room under its share. */
	#nextEligible(perSession: number): number | undefined {
		for (let step = 0; step < this.#ring.length; step++) {
			const index = (this.#cursor + step) % this.#ring.length;
			if ((this.#held.get(this.#ring[index]) ?? 0) < perSession) return index;
		}
		return undefined;
	}

	/** A session that starts waiting goes to the back of the line: every session already waiting is served first. */
	#join(session: string): void {
		if (this.#ring.length === 0) {
			this.#ring = [session];
			this.#cursor = 0;
			return;
		}
		this.#ring.splice(this.#cursor, 0, session);
		this.#cursor = (this.#cursor + 1) % this.#ring.length;
	}

	#leave(session: string): void {
		this.#queues.delete(session);
		const index = this.#ring.indexOf(session);
		if (index < 0) return;
		this.#ring.splice(index, 1);
		if (this.#ring.length === 0) this.#cursor = 0;
		else if (index < this.#cursor) this.#cursor--;
		else this.#cursor %= this.#ring.length;
	}
}
