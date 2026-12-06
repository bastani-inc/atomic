import { COMMAND_DETAIL_TAIL_BYTES } from "./command-output.js";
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
 * What each shell's completion notice needs, read when the shell settles, for the notices still waiting. Under load a
 * notice can be built after the owner has removed the finished task, so it reads these instead. They stay in memory
 * only. Past the budget the shells that settled last are dropped first: the owner removes its oldest finished tasks
 * first and keeps the newest, so those notices can still read the task as before. A shell that ran in the foreground
 * is remembered as such: its tool call returned its result, so it has no notice.
 */
export class SettledShells {
	readonly #budget: number;
	/** In the order the shells settled. */
	readonly #reads = new Map<string, Promise<SettledShell | undefined>>();
	readonly #sizes = new Map<string, number>();
	readonly #foreground = new Set<string>();
	#size = 0;

	constructor(budget = SETTLED_SHELL_OUTPUT_BUDGET) {
		this.#budget = budget;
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
			this.#sizes.set(completionId, size);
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
		return this.#reads.size + this.#foreground.size;
	}

	ranInForeground(completionId: string): boolean {
		return this.#foreground.has(completionId);
	}

	/** The notice of `completionId` was delivered: nothing more is needed for it. */
	forget(completionId: string): void {
		this.#foreground.delete(completionId);
		this.#drop(completionId);
	}

	#drop(completionId: string): void {
		this.#reads.delete(completionId);
		this.#size -= this.#sizes.get(completionId) ?? 0;
		this.#sizes.delete(completionId);
	}

	#trim(): void {
		if (this.#size <= this.#budget) return;
		for (const completionId of [...this.#reads.keys()].reverse()) {
			if (this.#sizes.has(completionId)) this.#drop(completionId);
			if (this.#size <= this.#budget) return;
		}
	}
}
