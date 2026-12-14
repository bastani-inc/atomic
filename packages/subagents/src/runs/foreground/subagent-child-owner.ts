import { type ExtensionAPI, type ExtensionContext, registerExtensionContextRetirementEffect } from "@bastani/atomic";

/** The generation-dependent operations a wake or run-control request can still need after an await. */
export type ChildOwnerAPI = Pick<
	ExtensionAPI,
	"appendEntry" | "events" | "getSessionName" | "getResourceLoaderInheritanceSnapshot"
> &
	Partial<Pick<ExtensionAPI, "getSettings" | "appendEntries">>;

type Manager = ExtensionContext["sessionManager"];
const ownerSealed = Symbol.for("@bastani/subagents/child-record-owner-sealed@1");
type Writer = Pick<ExtensionAPI, "appendEntry"> &
	Partial<Pick<ExtensionAPI, "appendEntries">> & { readonly [ownerSealed]?: () => boolean };
interface HostWriter {
	readonly scope: object;
	writable(): boolean;
	sealed?(): boolean;
	save(record: object): Promise<void>;
}
const acquireWriter = Symbol.for("atomic.subagents/acquire-child-record-writer@1");
type BuiltinOwnerAPI = ChildOwnerAPI & { [acquireWriter]?: (ownerId: string) => HostWriter };
interface OwnerBinding {
	readonly sessionId: string;
	current?: { readonly pi: ChildOwnerAPI; readonly ctx: ExtensionContext; readonly hostWriter?: HostWriter };
	fallback?: HostWriter["save"];
	sealed?: HostWriter["sealed"];
	readonly writer: Writer;
}

// Reload keeps the session manager even when it reevaluates every module in the extension.
const KEY = Symbol.for("@bastani/subagents/child-owner-bindings@1");
const processState = globalThis as {
	[KEY]?: { owners: WeakMap<object, OwnerBinding>; apis: WeakMap<Writer, OwnerBinding> };
};
processState[KEY] ??= { owners: new WeakMap(), apis: new WeakMap() };
const bindings = processState[KEY];

const TRANSFERS = Symbol.for("@bastani/subagents/child-transfers@1");
type Generation = NonNullable<OwnerBinding["current"]>;
interface ChildTransfers {
	readonly sessions: Map<string, Set<WeakRef<Generation>>>;
	readonly pending: Set<string>;
}
const transferState = globalThis as { [TRANSFERS]?: ChildTransfers };
transferState[TRANSFERS] ??= { sessions: new Map(), pending: new Set<string>() };
const transfers = transferState[TRANSFERS];

export function liveChildOwner(id: string): Generation | undefined {
	const owners = transfers.sessions.get(id);
	if (owners?.size !== 1) return undefined;
	const owner = owners.values().next().value?.deref();
	return owner?.hostWriter?.writable() === false ? undefined : owner;
}

export const pendingChildTransfers = transfers.pending;

function createOwnerBinding(sessionId: string): OwnerBinding {
	const append = async (type: string, record: unknown): Promise<void> => {
		const active = binding.current;
		if (active && active.hostWriter?.writable() !== false) return active.pi.appendEntry(type, record);
		const refusal = `No writable owner for subagent-child record in session ${sessionId}.`;
		if (type !== "subagent-child" || !record || typeof record !== "object") throw new Error(refusal);
		// No generation and no host writer: the owner gave its session up, refused as its closed API refuses it.
		if (!binding.fallback) throw Object.assign(new Error(refusal), { code: "SessionClosed" });
		// When the extension API is sealed, use the same manager and mutation queue, never a second writer.
		await binding.fallback(record);
	};
	const binding: OwnerBinding = {
		sessionId,
		writer: {
			appendEntry: append,
			/**
			 * Several entries in one write of the session's, while the owner's live API can write them so: read when a write
			 * starts, and absent otherwise, as on the sealed fallback, where a caller writes each with `appendEntry` and keeps
			 * each one's outcome.
			 */
			get appendEntries() {
				const active = binding.current;
				const appendEntries = active?.pi.appendEntries;
				if (active === undefined || active.hostWriter?.writable() === false || appendEntries === undefined)
					return undefined;
				return (entries: ReadonlyArray<{ readonly customType: string; readonly data?: unknown }>) =>
					appendEntries.call(active.pi, entries);
			},
			[ownerSealed]: () => binding.sealed?.() === true,
		},
	};
	return binding;
}

/** Publish at commit: neither an uncommitted candidate nor cleanup of its predecessor owns pending work. */
export function bindSubagentChildOwner(atomic: ChildOwnerAPI, ctx: ExtensionContext): () => void {
	const manager = ctx.sessionManager;
	const sessionId = manager.getSessionId();
	const hostWriter = (atomic as BuiltinOwnerAPI)[acquireWriter]?.(sessionId);
	const scope = hostWriter?.scope ?? manager;
	let binding = bindings.owners.get(scope);
	if (binding?.sessionId !== sessionId) {
		binding = createOwnerBinding(sessionId);
		bindings.owners.set(scope, binding);
	}
	bindings.apis.set(atomic, binding);
	const generation = { pi: atomic, ctx, hostWriter };
	binding.current = generation;
	binding.fallback = hostWriter?.save;
	binding.sealed = hostWriter?.sealed;
	const owners = transfers.sessions.get(sessionId) ?? new Set<WeakRef<Generation>>();
	const reference = new WeakRef(generation);
	owners.add(reference);
	transfers.sessions.set(sessionId, owners);
	const retire = () => {
		if (binding.current === generation) binding.current = undefined;
		owners.delete(reference);
		if (!owners.size && transfers.sessions.get(sessionId) === owners) transfers.sessions.delete(sessionId);
	};
	const unregister = registerExtensionContextRetirementEffect(ctx, retire);
	return () => {
		unregister();
		retire();
	};
}

/** Long-lived sinks choose the writer when their turn in the owner's append queue actually arrives. */
export function subagentChildOwnerWriter(atomic: Writer, manager: Manager): Writer {
	const binding = bindings.apis.get(atomic);
	return binding?.sessionId === manager.getSessionId() ? binding.writer : atomic;
}

export function subagentChildOwnerWriterSealed(writer: Writer): boolean {
	return writer[ownerSealed]?.() === true;
}

const currentEvents = Symbol.for("@bastani/subagents/current-owner-events@1");
type Events = ChildOwnerAPI["events"];
type OwnerEvents = Events & { [currentEvents]?: () => Events | undefined };

/** A broker request and its eventual reply belong to the generation that sends it. */
export function subagentChildRequestEvents(events: OwnerEvents): Events | undefined {
	return events[currentEvents] ? events[currentEvents]() : events;
}

/** Keep the same owner across a reload, without retaining its old API or context in a suspended restoration. */
export function subagentChildOwnerOperations(
	atomic: ChildOwnerAPI,
	ctx: ExtensionContext,
): { pi: ChildOwnerAPI; ctx: ExtensionContext } {
	const binding = bindings.apis.get(atomic);
	if (!binding || binding.sessionId !== ctx.sessionManager.getSessionId()) return { pi: atomic, ctx };
	const live = () => {
		if (!binding.current) throw new Error("The subagent's owning session is closed.");
		return binding.current;
	};
	const events: OwnerEvents = {
		[currentEvents]: () => binding.current?.pi.events,
		emit: (channel, data) => binding.current?.pi.events.emit(channel, data),
		on: (channel, handler) => binding.current?.pi.events.on(channel, handler) ?? (() => {}),
	};
	return {
		ctx: new Proxy({} as ExtensionContext, { get: (_, key) => Reflect.get(live().ctx, key) }),
		pi: {
			...binding.writer,
			// Read when a write starts, from the owner's live generation, never kept from when these operations were made.
			get appendEntries() {
				return binding.writer.appendEntries;
			},
			events,
			getSessionName: () => live().pi.getSessionName(),
			get getSettings() {
				return live().pi.getSettings;
			},
			get getResourceLoaderInheritanceSnapshot() {
				return live().pi.getResourceLoaderInheritanceSnapshot;
			},
		},
	};
}
