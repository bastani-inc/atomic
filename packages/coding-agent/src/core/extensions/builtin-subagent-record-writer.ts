import { appendOwnedSubagentChildRecord, type SessionManager } from "../session-manager-core.ts";
import { extensionWorkOpen } from "./extension-work.ts";
import type { ExtensionAPI, ExtensionRuntime } from "./types.ts";

type Session = { readonly sessionManager: SessionManager; readonly _disposed: boolean };
const sessions = new WeakMap<ExtensionRuntime, WeakRef<Session>>();
const ownerScopes = new WeakMap<SessionManager, object>();
type WriterLifetime = { sealed: boolean; readonly pending: Set<Promise<void>> };
const writerLifetimes = new WeakMap<Session, WriterLifetime>();
const acquireWriter = Symbol.for("atomic.subagents/acquire-child-record-writer@1");

export function bindBuiltinChildRecordSession(runtime: ExtensionRuntime, session: Session): void {
	sessions.set(runtime, new WeakRef(session));
}

/** Seal the writer before giving up the session store, and join writes already using it. */
export async function sealBuiltinChildRecordWriter(session: Session): Promise<void> {
	const lifetime = writerLifetimes.get(session);
	if (!lifetime) return;
	lifetime.sealed = true;
	await Promise.allSettled(lifetime.pending);
}

function ownerWriter(session: Session, ownerId: string) {
	const owner = new WeakRef(session);
	const manager = session.sessionManager;
	let lifetime = writerLifetimes.get(session);
	if (!lifetime) {
		lifetime = { sealed: false, pending: new Set() };
		writerLifetimes.set(session, lifetime);
	}
	const writer = lifetime;
	const save = (data: { readonly childId?: string; readonly owner?: { readonly sessionId?: string } }) => {
		if (writer.sealed)
			return Promise.reject(
				Object.assign(new Error("The subagent's owning session is closed."), { code: "SessionClosed" }),
			);
		const saving = appendOwnedSubagentChildRecord(manager, ownerId, data, () => {
			// _disposed stops new session work at the start of close. Its children still save while settling.
			return !writer.sealed && owner.deref()?.sessionManager === manager;
		});
		writer.pending.add(saving);
		const remove = () => {
			writer.pending.delete(saving);
		};
		void saving.then(remove, remove);
		return saving;
	};
	return { save, sealed: () => writer.sealed };
}

/** Only the verified shipped extension receives this symbol. A reload can seal its ordinary API after admission. */
export function installBuiltinChildRecordWriter(api: ExtensionAPI, resolve: () => ExtensionRuntime): void {
	Object.defineProperty(api, acquireWriter, {
		value: (ownerId: string) => {
			const runtime = resolve();
			const session = sessions.get(runtime)?.deref();
			if (!session || session._disposed || session.sessionManager.getSessionId() !== ownerId)
				throw new Error("No live session owns this subagent-child record writer.");
			const scope = ownerScopes.get(session.sessionManager) ?? {};
			ownerScopes.set(session.sessionManager, scope);
			return { scope, writable: () => extensionWorkOpen(runtime), ...ownerWriter(session, ownerId) };
		},
	});
}
