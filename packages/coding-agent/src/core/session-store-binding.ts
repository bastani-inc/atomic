import { redactUrlCredentials } from "./error-contract.js";
import { describeStorageFailure, StorageConfigError } from "./storage/errors.js";
import type { SessionStore } from "./storage/session/types.js";

/**
 * Where a session that started on a provisional in-memory store stands in moving to the store its settings select:
 * `opening` while an open is in flight, `open` once the session lives in that store, `failed` when the last open or
 * move failed, and `retired` once another move (a project's own storage setting) took the session elsewhere. A failed
 * binding opens again only when something that needs the store asks for it.
 */
export type SessionStoreBindingState =
	| { readonly status: "opening" }
	| { readonly status: "open" }
	| { readonly status: "failed"; readonly error: unknown }
	| { readonly status: "retired" };

/** The part of a session manager a binding moves: the session's entries, in order, into another store. */
export interface BindableSessionManager {
	rebindStore(store: SessionStore, removeProvisionalRecord: boolean): Promise<void>;
	getEntries(): readonly unknown[];
}

export interface SessionStoreBindingOptions {
	/** Opens the selected store: one call per attempt. */
	readonly open: () => Promise<SessionStore>;
	/** Told once when the binding closes with entries the selected store never received. */
	readonly onUnsaved?: (error: unknown) => void;
}

class BindingClosedError extends Error {
	constructor() {
		super("The session closed before its store opened");
		this.name = "BindingClosedError";
	}
}

/**
 * Opens a session's selected store in the background and moves the session there, while the session runs on a
 * provisional in-memory store. Every caller that needs the selected store waits on the same open; only one open is in
 * flight at a time; a failed open is tried again only by the next caller that needs the store.
 */
export class SessionStoreBinding {
	private current: SessionStoreBindingState = { status: "opening" };
	private attempt: Promise<void> | undefined;
	private bound: SessionStore | undefined;
	/** A move into an opened store is in progress: a close waits for it instead of leaving that store open. */
	private moving = false;
	private closing: Promise<void> | undefined;
	/** The binding no longer moves the session: it closed, or another move took the session. */
	private ended = false;
	private readonly moveAllowed: Promise<void>;
	private allow!: () => void;
	private readonly listeners = new Set<(state: SessionStoreBindingState) => void>();
	private readonly manager: BindableSessionManager;
	private readonly options: SessionStoreBindingOptions;

	constructor(manager: BindableSessionManager, options: SessionStoreBindingOptions) {
		this.manager = manager;
		this.options = options;
		this.moveAllowed = new Promise<void>((resolve) => {
			this.allow = resolve;
		});
		this.start();
	}

	get state(): SessionStoreBindingState {
		return this.current;
	}

	/**
	 * Lets an opened store take the session. Until then the store opens but the session stays where it is, so the
	 * startup that is still writing the session's first entries never waits behind the move.
	 */
	allowMove(): void {
		this.allow();
	}

	/**
	 * Resolves once the session lives in its selected store. While an open is in flight it waits for that open; after
	 * a failed one it opens once more. Rejects with the open's own error, and once the binding closes or retires.
	 */
	ready(): Promise<void> {
		if (this.current.status === "open" || this.current.status === "retired") return Promise.resolve();
		if (this.closing !== undefined || this.ended) return Promise.reject(new BindingClosedError());
		this.allowMove();
		if (this.attempt !== undefined) return this.attempt;
		return this.start();
	}

	/** Resolves once no open is in flight, whatever its outcome. Never opens again and never rejects. */
	settled(): Promise<void> {
		this.allowMove();
		return (this.attempt ?? Promise.resolve()).then(
			() => undefined,
			() => undefined,
		);
	}

	/** Calls `listener` with every later state; the returned function stops it. */
	watch(listener: (state: SessionStoreBindingState) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/**
	 * Hands the session over to another move, which took it to the store a project's own settings select: this binding
	 * moves nothing more, reports nothing at close, and an open still in flight closes the store it opens.
	 */
	retire(): void {
		if (this.ended) return;
		this.ended = true;
		bindings.delete(this.manager);
		this.transition({ status: "retired" });
	}

	/**
	 * Ends the binding. A session with entries the selected store has not received waits for an open in flight, and a
	 * move in progress always finishes, so a quick exit still saves the session and no opened store is left open. A
	 * session the store never received is reported through `onUnsaved`. Closes the selected store once the session
	 * moved there.
	 */
	close(): Promise<void> {
		this.closing ??= (async () => {
			this.allowMove();
			if (this.attempt !== undefined && (this.moving || this.unsaved())) await this.settled();
			const retired = this.ended;
			this.ended = true;
			if (!retired && this.current.status === "failed" && this.unsaved())
				this.options.onUnsaved?.(this.current.error);
			if (this.bound !== undefined) await this.bound.close();
		})();
		return this.closing;
	}

	private unsaved(): boolean {
		return this.current.status !== "open" && this.manager.getEntries().length > 0;
	}

	private start(): Promise<void> {
		this.transition({ status: "opening" });
		const attempt = this.bind().then(
			() => {
				this.attempt = undefined;
				this.transition({ status: "open" });
			},
			(error: unknown) => {
				this.attempt = undefined;
				this.transition({ status: "failed", error });
				throw error;
			},
		);
		this.attempt = attempt;
		attempt.catch(() => undefined);
		return attempt;
	}

	private async bind(): Promise<void> {
		const store = await this.options.open();
		await this.moveAllowed;
		if (this.ended) {
			await store.close().catch(() => undefined);
			throw new BindingClosedError();
		}
		this.moving = true;
		try {
			await this.manager.rebindStore(store, true);
		} catch (error) {
			await store.close().catch(() => undefined);
			throw error;
		} finally {
			this.moving = false;
		}
		this.bound = store;
	}

	private transition(state: SessionStoreBindingState): void {
		if (this.current.status === "retired") return;
		if (this.current.status === state.status && state.status !== "failed") return;
		this.current = state;
		if (this.closing !== undefined) return;
		for (const listener of [...this.listeners]) {
			// A listener that fails changes nothing about the binding or the other listeners.
			try {
				listener(state);
			} catch {}
		}
	}
}

const bindings = new WeakMap<object, SessionStoreBinding>();

/** Starts moving `manager`'s session to the store `options.open` opens, and keeps the binding for the helpers below. */
export function bindSessionStoreLater(
	manager: BindableSessionManager,
	options: SessionStoreBindingOptions,
): SessionStoreBinding {
	const binding = new SessionStoreBinding(manager, options);
	bindings.set(manager, binding);
	return binding;
}

/** The binding of a session that started on a provisional store, if it has one. */
export function sessionStoreBinding(manager: object): SessionStoreBinding | undefined {
	return bindings.get(manager);
}

/**
 * Resolves once `manager`'s session lives in its selected store, opening it again after a failed open. Resolves at
 * once for a session that never had a provisional store. Rejects with the open's own error.
 */
export function sessionStoreReady(manager: object): Promise<void> {
	return bindings.get(manager)?.ready() ?? Promise.resolve();
}

/** Resolves once no open of `manager`'s selected store is in flight. Never rejects. */
export function sessionStoreSettled(manager: object): Promise<void> {
	return bindings.get(manager)?.settled() ?? Promise.resolve();
}

/**
 * What a turn waits for before its provider request: the open in flight of `manager`'s selected store, so the turn's
 * tools see that store. Undefined, so the request takes no extra step, when no open is in flight.
 */
export function sessionStoreMove(manager: object): Promise<void> | undefined {
	const binding = bindings.get(manager);
	return binding?.state.status === "opening" ? binding.settled() : undefined;
}

/**
 * The store's failure as people read it: a configuration error whole, with the fix it names, and any other failure on
 * one line with its cause, such as the connection error a database gave. The user info of any URL in it is removed.
 */
export function sessionStoreFailureText(error: unknown): string {
	if (error instanceof StorageConfigError) return redactUrlCredentials(error.message);
	return redactUrlCredentials(error instanceof Error ? describeStorageFailure(error) : String(error));
}
