import { terminalDisplayText } from "../utils/terminal-text.ts";
import { redactUrlCredentials } from "./error-contract.ts";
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
	rebindStore(
		store: SessionStore,
		removeProvisionalRecord: boolean,
		hooks?: { readonly beforeWrite?: () => void },
	): Promise<unknown>;
	getEntries(): readonly unknown[];
	getSessionId(): string;
}

export interface SessionStoreBindingOptions {
	/** Opens the selected store: one call per attempt. */
	readonly open: () => Promise<SessionStore>;
	/**
	 * Marks the session open in the selected store before its record appears there, so other hosts never delete or
	 * trim it, and resolves with what removes the mark. Rejects when the mark cannot be made; the move then fails.
	 */
	readonly holdOpen?: (store: SessionStore, sessionId: string) => Promise<() => Promise<void>>;
	/** Told once when the binding closes with entries the selected store never received. */
	readonly onUnsaved?: (error: unknown) => void;
}

class BindingClosedError extends Error {
	constructor() {
		super("The session closed before its store opened");
		this.name = "BindingClosedError";
	}
}

/** Thrown inside the session's mutation queue when another move holds or ended this binding: nothing was written. */
class MoveYielded extends Error {
	constructor() {
		super("Another move of the session goes first");
		this.name = "MoveYielded";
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
	/** Another move of the session holds this binding's moves until it ends: see {@link holdMoves}. */
	private held: Promise<void> | undefined;
	/** Removes the open mark this binding holds in the store the session moved to. */
	private releaseOpenMark: (() => Promise<void>) | undefined;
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
	 * a failed one it opens once more. Rejects with the open's own error as the session shows it, and once the
	 * binding closes.
	 */
	ready(): Promise<void> {
		if (this.current.status === "open" || this.current.status === "retired") return Promise.resolve();
		if (this.closing !== undefined || this.ended) return Promise.reject(new BindingClosedError());
		if (this.held !== undefined) return this.held.then(() => this.ready());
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
	 * Holds this binding's moves while another move (a project's own storage setting) takes the session: an open that
	 * resolves meanwhile waits, a move that reaches the session's mutation queue meanwhile writes nothing and waits, and
	 * a caller that needs the store waits too. The returned function ends the hold; call {@link retire} first when the
	 * other move succeeded.
	 */
	holdMoves(): () => void {
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.held = held;
		return () => {
			if (this.held === held) this.held = undefined;
			release();
		};
	}

	/**
	 * Hands the session over to another move, which took it to the store a project's own settings select: this binding
	 * moves nothing more, reports nothing at close, and an open still in flight closes the store it opens.
	 */
	async retire(): Promise<void> {
		if (this.ended) return;
		this.ended = true;
		bindings.delete(this.manager);
		this.transition({ status: "retired" });
		await this.dropOpenMark();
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
			// A retired binding waits for nothing: its open in flight closes its own store when it sees the end.
			if (!this.ended && this.attempt !== undefined && (this.moving || this.unsaved())) await this.settled();
			const retired = this.ended;
			this.ended = true;
			if (!retired && this.current.status === "failed" && this.unsaved())
				this.options.onUnsaved?.(this.current.error);
			await this.dropOpenMark();
			if (this.bound !== undefined) await this.bound.close();
		})();
		return this.closing;
	}

	private async dropOpenMark(): Promise<void> {
		const release = this.releaseOpenMark;
		this.releaseOpenMark = undefined;
		await release?.().catch(() => undefined);
	}

	private unsaved(): boolean {
		return (
			this.current.status !== "open" && this.current.status !== "retired" && this.manager.getEntries().length > 0
		);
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
				const shown = presentableFailure(error);
				this.transition({ status: "failed", error: shown });
				throw shown;
			},
		);
		this.attempt = attempt;
		attempt.catch(() => undefined);
		return attempt;
	}

	private async bind(): Promise<void> {
		const store = await this.options.open();
		await this.moveAllowed;
		let releaseOpenMark: (() => Promise<void>) | undefined;
		try {
			for (;;) {
				while (this.held !== undefined) await this.held;
				if (this.ended) throw new BindingClosedError();
				this.moving = true;
				releaseOpenMark ??= await this.options.holdOpen?.(store, this.manager.getSessionId());
				try {
					await this.manager.rebindStore(store, true, {
						// The last check of the hold and the end runs in the session's mutation queue, the one a project move's
						// own move also runs in, so of the two moves only the first writes the session where it goes.
						beforeWrite: () => {
							if (this.held !== undefined || this.ended) throw new MoveYielded();
						},
					});
					break;
				} catch (error) {
					if (!(error instanceof MoveYielded)) throw error;
				} finally {
					this.moving = false;
				}
			}
		} catch (error) {
			// A record a failed move wrote stays: no store can remove it only if it is still unchanged, so a later move
			// fails on it, and the session stays unsaved and says so.
			await releaseOpenMark?.().catch(() => undefined);
			await store.close().catch(() => undefined);
			throw error;
		}
		this.bound = store;
		this.releaseOpenMark = releaseOpenMark;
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
 * once for a session that never had a provisional store. Rejects with the open's own error, with any URL's user info
 * and any terminal control sequence removed.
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

/** What the session shows for a failure whose error cannot be read or turned into text. */
const UNREADABLE_FAILURE_TEXT = "The store failed with an error that Atomic cannot show";

/**
 * What the binding reports and rejects with for a failure: an error that holds only the failure's text, as
 * {@link sessionStoreFailureText} gives it, and its class name, both as the session shows them, so no URL's user info,
 * control sequence, getter or original cause of an error an adapter made reaches anything that shows it. A failure
 * whose error cannot be read is reported with fixed text. The failure itself is never changed.
 */
function presentableFailure(error: unknown): Error {
	const shown = new Error(readOrUndefined(() => sessionStoreFailureText(error)) ?? UNREADABLE_FAILURE_TEXT);
	const name = readOrUndefined(() => {
		const value =
			error instanceof Error
				? (Object.getOwnPropertyDescriptor(error, "name")?.value ?? error.constructor?.name)
				: undefined;
		return typeof value === "string" && value !== "" ? shownText(value) : undefined;
	});
	if (name !== undefined) shown.name = name;
	return shown;
}

function readOrUndefined<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch {
		return undefined;
	}
}

/**
 * `text` as the session shows it: inert for a terminal, and then with the user info of every URL removed, so the
 * removal runs on the exact text shown, a control character that hid user info included.
 */
function shownText(text: string): string {
	return redactUrlCredentials(terminalDisplayText(redactUrlCredentials(text)));
}

/**
 * The store's failure as people read it: a configuration error whole, with the fix it names, and any other failure on
 * one line with its cause, such as the connection error a database gave. It holds no terminal control sequence and no
 * URL's user info.
 */
export function sessionStoreFailureText(error: unknown): string {
	if (error instanceof StorageConfigError) return shownText(error.message);
	return shownText(error instanceof Error ? describeStorageFailure(error) : String(error));
}
