import type { NativeTaskRef, TaskId } from "./contracts.js";

/**
 * How a finished agent task continues when its chat sends it a message: the extension that launched it resumes it in
 * its own session with that message. A task stopped for good, or one the extension no longer knows, is not resumable,
 * and its chat becomes read-only.
 */
export interface TaskResumer {
	/** Why the task cannot take another message, or `undefined` when it can be resumed with one. */
	readOnlyReason(taskId: TaskId): string | undefined;
	/** Resumes the finished task with `message`; a refusal says why. */
	resume(
		taskId: TaskId,
		message: string,
	): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
	/**
	 * Stops a running task so that it stays resumable, as `x x` and Ctrl+X Ctrl+K do. `undefined` when this task is not
	 * one the resumer stops, and its owner cancels it as usual.
	 */
	stop?(taskId: TaskId): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> | undefined;
	/** Whether the task was stopped resumably and waits for a message to resume it. */
	isStopped?(taskId: TaskId): boolean;
}

// An extension and its host can load separate SDK modules. Both must see the same owner binding, or a panel stop
// misses the extension's resumable quit and falls back to permanent cancellation.
type Registration = { count: number; readonly live: () => boolean };
type OwnerResumers = { current?: TaskResumer; readonly handlers: Map<TaskResumer, Registration> };
const TASK_RESUMERS = Symbol.for("atomic-coding-agent/task-resumers@3");
const registry = globalThis as {
	[TASK_RESUMERS]?: {
		owners: WeakMap<object, OwnerResumers>;
		releasedOwners: WeakMap<NativeTaskRef, WeakRef<object>>;
	};
};
registry[TASK_RESUMERS] ??= { owners: new WeakMap(), releasedOwners: new WeakMap() };
const { owners, releasedOwners } = registry[TASK_RESUMERS];

/**
 * The key under which an extension generation's view of a supervisor offers, in place of the supervisor, its access to
 * the supervisor's resumers. Every part of it checks that the generation is current. A global symbol: an extension and
 * its host can load separate copies of this module.
 */
export const TASK_RESUMER_ACCESS = Symbol.for("atomic.task-resumer.access.v2");
export interface TaskResumerAccess {
	/** Registers `resumer`; it serves the supervisor's tasks while the generation is current. */
	register(resumer: TaskResumer): () => void;
	/** The supervisor's resumer, each use of which checks the generation; none once the generation is stale. */
	resumer(): TaskResumer | undefined;
	/** Whether a live resumer of the supervisor stopped `taskId` for a resume; `false` once the generation is stale. */
	stoppedForResume(taskId: TaskId): boolean;
	/** Remembers that the supervisor owns the released row `ref`. */
	bindReleased(ref: NativeTaskRef): void;
}

function accessOf(owner: object): TaskResumerAccess | undefined {
	return (owner as Partial<Record<typeof TASK_RESUMER_ACCESS, TaskResumerAccess>>)[TASK_RESUMER_ACCESS];
}

/** Whether `check` passes now. */
function passes(check: () => void): boolean {
	try {
		check();
		return true;
	} catch {
		return false;
	}
}

/**
 * @internal The access to `supervisor`'s resumers that a view of it offers under {@link TASK_RESUMER_ACCESS}, for a
 * holder whose authority `check` decides. It never hands out the supervisor, nor a resumer that skips the check.
 */
export function checkedTaskResumerAccess(supervisor: object, check: () => void): TaskResumerAccess {
	return {
		register: (resumer) => {
			check();
			return registerTaskResumer(supervisor, resumer, () => passes(check));
		},
		resumer: () => {
			const resumer = passes(check) ? liveResumer(supervisor) : undefined;
			return resumer && checkedResumer(resumer, check);
		},
		stoppedForResume: (taskId) => passes(check) && resumerStopped(supervisor, taskId),
		bindReleased: (ref) => releasedOwners.set(ref, new WeakRef(supervisor)),
	};
}

/** `resumer`, each use of which runs `check` first. */
function checkedResumer(resumer: TaskResumer, check: () => void): TaskResumer {
	const { stop, isStopped } = resumer;
	return {
		readOnlyReason: (taskId) => {
			check();
			return resumer.readOnlyReason(taskId);
		},
		resume: async (taskId, message) => {
			check();
			return resumer.resume(taskId, message);
		},
		...(stop && {
			stop: (taskId: TaskId) => {
				check();
				return stop.call(resumer, taskId);
			},
		}),
		...(isStopped && {
			isStopped: (taskId: TaskId) => {
				check();
				return isStopped.call(resumer, taskId);
			},
		}),
	};
}

/** Registers how the tasks of `owner` (a task supervisor, or a generation's view of one) resume; returns the unregister. */
export function bindTaskResumer(owner: object, resumer: TaskResumer): () => void {
	const access = accessOf(owner);
	return access ? access.register(resumer) : registerTaskResumer(owner, resumer, () => true);
}

function registerTaskResumer(owner: object, resumer: TaskResumer, live: () => boolean): () => void {
	const bindings: OwnerResumers = owners.get(owner) ?? { handlers: new Map() };
	owners.set(owner, bindings);
	bindings.current = resumer;
	bindings.handlers.set(resumer, { count: (bindings.handlers.get(resumer)?.count ?? 0) + 1, live });
	let registration: { owner: object; resumer: TaskResumer } | undefined = { owner, resumer };
	return () => {
		if (!registration) return;
		const { owner, resumer } = registration;
		registration = undefined;
		const bindings = owners.get(owner)!;
		const held = bindings.handlers.get(resumer)!;
		if (held.count > 1) bindings.handlers.set(resumer, { ...held, count: held.count - 1 });
		else {
			bindings.handlers.delete(resumer);
			if (bindings.current === resumer) delete bindings.current;
			if (bindings.handlers.size === 0) owners.delete(owner);
		}
	};
}

/** Remember the supervisor of a released row without making the row keep its owner alive. */
export function bindReleasedTaskOwner(ref: NativeTaskRef, owner: object): void {
	const access = accessOf(owner);
	if (access) access.bindReleased(ref);
	else releasedOwners.set(ref, new WeakRef(owner));
}

/** Only the row's owner can say whether its released child was stopped and awaits a resume. */
export function taskStoppedForResume(ref: NativeTaskRef): boolean {
	const owner = releasedOwners.get(ref)?.deref();
	return owner !== undefined && resumerStopped(owner, ref.taskId);
}

function resumerStopped(supervisor: object, taskId: TaskId): boolean {
	for (const [resumer, held] of owners.get(supervisor)?.handlers ?? [])
		if (held.live() && resumer.isStopped?.(taskId) === true) return true;
	return false;
}

/** The resumer last registered for the supervisor `owner`, while the generation that registered it is current. */
function liveResumer(supervisor: object): TaskResumer | undefined {
	const bindings = owners.get(supervisor);
	const current = bindings?.current;
	return current !== undefined && bindings!.handlers.get(current)!.live() ? current : undefined;
}

/**
 * The resumer of `owner`'s tasks: of a task supervisor, the one last registered while its generation is current; of a
 * generation's view of one, that resumer as the view's holder may use it.
 */
export function taskResumer(owner: object): TaskResumer | undefined {
	const access = accessOf(owner);
	return access ? access.resumer() : liveResumer(owner);
}
