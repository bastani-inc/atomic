import { COMMAND_DETAIL_TAIL_BYTES } from "./command-output.js";
import type { AdmittedTaskCompletion } from "./completion.js";
import type { CommandOutputExcerpt } from "./completion-message.js";

/** A background shell's command and the end of its output, as its notice shows them. */
export type SettledShell = { readonly title: string; readonly output: CommandOutputExcerpt };

/**
 * How much shell output, in characters, the waiting notices of one task owner keep in memory: as many full output
 * tails as the owner holds finished tasks for waiting notices. The in-process subagents of a session run their shells
 * in its owner, so they share it.
 */
export const SETTLED_SHELL_OUTPUT_BUDGET = 1024 * COMMAND_DETAIL_TAIL_BYTES;

/**
 * How much shell output, in characters, the waiting notices of every task owner in the process keep in memory: full
 * tails for 4,096 waiting notices, four times the notices a session with 500 subagents keeps waiting at once.
 */
export const SETTLED_SHELL_PROCESS_BUDGET = 4096 * COMMAND_DETAIL_TAIL_BYTES;

/** The text a shell's notice shows when its output was dropped past a memory budget and its task is gone. */
export const SHELL_OUTPUT_NOT_KEPT =
	"Output not kept: many tasks finished at once, so Atomic dropped this command's output before its notice was built. Run the command again if you need its output.";

/** The stores of one process that share its budget; a store that is no longer used stops counting once collected. */
export class SettledShellPool {
	readonly limit: number;
	readonly #stores = new Set<WeakRef<SettledShells>>();

	constructor(limit = SETTLED_SHELL_PROCESS_BUDGET) {
		this.limit = limit;
	}

	join(store: SettledShells): void {
		this.#stores.add(new WeakRef(store));
	}

	/** How much output every store of the pool keeps, in characters. */
	get used(): number {
		let used = 0;
		for (const reference of this.#stores) {
			const store = reference.deref();
			if (store === undefined) this.#stores.delete(reference);
			else used += store.kept;
		}
		return used;
	}
}

const processPool = new SettledShellPool();

/**
 * What each shell's completion notice needs, read when the shell settles, for the notices still waiting. Under load a
 * notice can be built after the owner has removed the finished task, so it reads these instead. They stay in memory
 * only, within a budget for the owner and one for the whole process. Past either, the shells that settled last are
 * dropped first: the owner removes its oldest finished tasks first and keeps the newest, so those notices can still
 * read the task. A notice whose output was dropped and whose task is gone says so. A shell that ran in the foreground
 * is remembered as such: its tool call returned its result, so it has no notice.
 */
export class SettledShells {
	readonly #budget: number;
	readonly #pool: SettledShellPool;
	/** In the order the shells settled. */
	readonly #reads = new Map<string, Promise<SettledShell | undefined>>();
	/** The size and command of each read that finished, in the order they finished. */
	readonly #sizes = new Map<string, { size: number; title: string }>();
	readonly #foreground = new Set<string>();
	/** The command of each shell whose output was dropped past a budget. */
	readonly #dropped = new Map<string, string>();
	#size = 0;

	constructor(budget = SETTLED_SHELL_OUTPUT_BUDGET, pool = processPool) {
		this.#budget = budget;
		this.#pool = pool;
		pool.join(this);
	}

	/** How much output this keeps, in characters. */
	get kept(): number {
		return this.#size;
	}

	/** Keep what the notice of `completionId` shows once `read` resolves. */
	keep(completionId: string, read: Promise<SettledShell | undefined>): void {
		const kept = read.catch(() => undefined);
		this.#reads.set(completionId, kept);
		void kept.then((shell) => {
			if (this.#reads.get(completionId) !== kept) return;
			if (shell === undefined) {
				this.#reads.delete(completionId);
				return;
			}
			const size = shell.title.length + shell.output.text.length;
			this.#sizes.set(completionId, { size, title: shell.title });
			this.#size += size;
			this.#trim();
		});
	}

	keepForeground(completionId: string): void {
		this.#foreground.add(completionId);
	}

	/** What was kept for the notice of `completionId`, once its read finished; undefined when nothing was. */
	read(completionId: string): Promise<SettledShell | undefined> | undefined {
		return this.#reads.get(completionId);
	}

	/** How many waiting notices this keeps anything for. */
	get size(): number {
		return this.#reads.size + this.#foreground.size + this.#dropped.size;
	}

	ranInForeground(completionId: string): boolean {
		return this.#foreground.has(completionId);
	}

	/** The command of `completionId` when its output was read, then dropped past a budget. */
	droppedCommand(completionId: string): string | undefined {
		return this.#dropped.get(completionId);
	}

	/**
	 * The notice of `completionId` was built and handed over as `admitted` describes: let go of its output once nothing
	 * can build the notice again. A notice for a subagent's session is held, built, until that session takes it, and a
	 * retry hands over the same notice, so its output goes at once, even while it waits for a subagent that ended. This
	 * session's own notice goes once it is saved: a save that fails is retried and the notice built again from what was
	 * kept. One whose admission failed is built again too, so it keeps its output.
	 */
	handedOver(completionId: string, admitted: AdmittedTaskCompletion, toSubagent: boolean): void {
		if (admitted !== undefined && "failed" in admitted) return;
		if (admitted === undefined || toSubagent) {
			this.#release(completionId);
			return;
		}
		admitted.saved.then(
			() => this.#release(completionId),
			() => {},
		);
	}

	/** The notice of `completionId` was delivered: nothing more is needed for it. */
	forget(completionId: string): void {
		this.#foreground.delete(completionId);
		this.#dropped.delete(completionId);
		this.#drop(completionId);
	}

	/** Let go of the output kept for `completionId`; whether its shell ran in the foreground stays known. */
	#release(completionId: string): void {
		this.#dropped.delete(completionId);
		this.#drop(completionId);
	}

	#drop(completionId: string): void {
		this.#reads.delete(completionId);
		this.#size -= this.#sizes.get(completionId)?.size ?? 0;
		this.#sizes.delete(completionId);
	}

	#overBudget(): boolean {
		return this.#size > this.#budget || this.#pool.used > this.#pool.limit;
	}

	#trim(): void {
		if (!this.#overBudget()) return;
		for (const completionId of [...this.#reads.keys()].reverse()) {
			const kept = this.#sizes.get(completionId);
			if (kept === undefined) continue;
			this.#drop(completionId);
			this.#dropped.set(completionId, kept.title);
			if (!this.#overBudget()) return;
		}
	}
}
