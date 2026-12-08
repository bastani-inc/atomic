/**
 * Pipelined per-(sender, target) send-order gate for multi-node routing.
 *
 * Read-only shared-store lookups and local lookup timers start immediately in parallel when sends arrive,
 * while observable commits (local socket handoff, shared outbox enqueue, or remote-reservation hold) wait
 * for strictly earlier in-flight sends from the same canonical sender to the same canonical target.
 *
 * State machine per ticket:
 *   - `resolving`: remote send whose canonical target identity is not yet resolved.
 *   - `resolved`: canonical target identity is known (immediate for local sends, after resolution for remote sends).
 *   - `done`: observable commit or failure completed; removed immediately so idle senders retain no memory.
 *
 * Every wait edge points strictly backward in arrival sequence number (`earlier.seq < current.seq`), so the
 * wait-for graph is acyclic and deadlock-free even when local sends fall back re-entrantly to remote routing.
 */

interface DeferredWait {
	readonly promise: Promise<void>;
	readonly resolve: () => void;
}

function createDeferredWait(): DeferredWait {
	let resolve: () => void = () => {};
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

export type SendOrderPhase = "resolving" | "resolved" | "committing" | "done";

export interface SendOrderTicket {
	readonly senderKey: string;
	readonly seq: number;
	readonly rawTarget: string;
	readonly arrivedRegSeq: number;
	isLocal: boolean;
	/** True when this ticket may exceed `LOCAL_RETRY_LOOKUP_BOUND_MS` (remote send, reply serial lane, or shared-DB wait). */
	unbounded: boolean;
	phase: SendOrderPhase;
	targetIdentity: string | undefined;
}

interface InternalTicket extends SendOrderTicket {
	previousTargetIdentity?: string;
	readonly pendingLocalTargetIdentities?: ReadonlySet<string>;
	waitingOn?: InternalTicket;
	lastBlocker?: InternalTicket;
	targetKnownWait?: DeferredWait;
	unboundedWait?: DeferredWait;
	committingWait?: DeferredWait;
	finishedWait?: DeferredWait;
}

export type BeginSendTicketOptions =
	| {
			readonly senderKey: string;
			readonly rawTarget: string;
			readonly arrivedRegSeq: number;
			readonly isLocal: true;
			readonly targetIdentity: string;
	  }
	| {
			readonly senderKey: string;
			readonly rawTarget: string;
			readonly arrivedRegSeq: number;
			readonly isLocal: false;
			/** Local target identities whose return path to this sender is pending and matches `rawTarget`. */
			readonly pendingLocalTargetIdentities?: ReadonlySet<string>;
	  };

/** Known identifiers of a resolved target, used to skip unrelated still-resolving remote sends. */
export interface TargetMatchInfo {
	readonly sessionId?: string;
	readonly names?: readonly string[];
	readonly atomicSessionId?: string;
	readonly aliases?: readonly string[];
}

export interface WaitForEarlierOptions {
	readonly targetIdentity: string;
	/** Local target's registration epoch on this broker (enables O(1) skip of earlier remote sends). */
	readonly targetRegSeq?: number;
	/** Local target's awaited session ID, if any (checked when skipping earlier remote sends). */
	readonly awaitedId?: string;
	/** Local target's held alias session ID, if any (checked when skipping earlier remote sends). */
	readonly aliasId?: string;
	/** Known identifiers for this target; earlier still-resolving sends that cannot match are skipped. */
	readonly targetMatch?: TargetMatchInfo;
	/** Other identities an earlier send may have resolved to that lead to this target: it is waited for as well. */
	readonly sameTargetAs?: readonly string[];
	/** Local lookup deadline promise: bounds a local send's wait behind earlier remote or unbounded tickets. */
	readonly localBound?: Promise<"expired">;
	/** True when `localBound` has already expired synchronously before entering `waitForEarlier`. */
	readonly localBoundExpired?: boolean;
	/**
	 * Monotonic timestamp (`performance.now()`) of the latest shared-store progress made by `earlier` or its
	 * upstream blocker chain, or `undefined` when no store progress has occurred. When `localBound` expires while
	 * the blocker is actively progressing, the wait extends by `progressSilenceMs` from that progress (up to
	 * `maxLocalWaitUntil`) so healthy multi-step DB work never breaks FIFO, while a hung DB still releases at
	 * `localBound`.
	 */
	readonly blockerProgressAt?: (earlier: SendOrderTicket) => number | undefined;
	/** Silence window (ms) to wait past a progressing blocker's latest store answer; 0 disables extension. */
	readonly progressSilenceMs?: number | ((earlier: SendOrderTicket) => number);
	/** Hard monotonic deadline (`performance.now()`) past which progress extensions stop. */
	readonly maxLocalWaitUntil?: number;
}

function rawTargetCouldMatch(rawTarget: string, target: TargetMatchInfo): boolean {
	if (target.sessionId !== undefined) {
		if (rawTarget === target.sessionId) return true;
		if (rawTarget.length === 8 && target.sessionId.toLowerCase().startsWith(rawTarget.toLowerCase())) return true;
	}
	if (target.atomicSessionId !== undefined && rawTarget === target.atomicSessionId) return true;
	if (target.names !== undefined) {
		const lower = rawTarget.toLowerCase();
		for (const name of target.names) {
			if (lower === name.toLowerCase()) return true;
		}
	}
	if (target.aliases !== undefined && target.aliases.includes(rawTarget)) return true;
	return false;
}

/**
 * Coordinates commit order per canonical `(senderKey, targetIdentity)` without serializing independent
 * read-only store lookups or introducing cross-target or cross-sender head-of-line blocking.
 */
export class SendOrderGate {
	private nextSeq = 0;
	private closed = false;
	private readonly bySender = new Map<string, InternalTicket[]>();

	/** Number of senders with at least one in-flight send ticket (0 when idle). */
	get activeSenders(): number {
		return this.bySender.size;
	}

	/** Reserve a FIFO arrival ticket synchronously when a send enters multi-node routing. */
	begin(options: BeginSendTicketOptions): SendOrderTicket {
		const ticket: InternalTicket = {
			senderKey: options.senderKey,
			seq: ++this.nextSeq,
			rawTarget: options.rawTarget,
			arrivedRegSeq: options.arrivedRegSeq,
			isLocal: options.isLocal,
			unbounded: !options.isLocal,
			phase: options.isLocal ? "resolved" : "resolving",
			targetIdentity: options.isLocal ? options.targetIdentity : undefined,
			...(!options.isLocal && options.pendingLocalTargetIdentities !== undefined
				? { pendingLocalTargetIdentities: options.pendingLocalTargetIdentities }
				: {}),
		};
		if (this.closed) {
			ticket.phase = "done";
			return ticket;
		}
		let list = this.bySender.get(options.senderKey);
		if (list === undefined) {
			list = [];
			this.bySender.set(options.senderKey, list);
		}
		list.push(ticket);
		return ticket;
	}

	/** Record the resolved canonical target identity for a send, unblocking unrelated targets immediately. */
	resolveTarget(ticket: SendOrderTicket, targetIdentity: string): void {
		const internal = ticket as InternalTicket;
		if (internal.phase === "done") return;
		internal.targetIdentity = targetIdentity;
		if (internal.phase === "resolving") {
			internal.phase = "resolved";
			const wait = internal.targetKnownWait;
			internal.targetKnownWait = undefined;
			wait?.resolve();
		}
	}

	/**
	 * Mark an in-flight ticket as able to exceed `LOCAL_RETRY_LOOKUP_BOUND_MS` (for example because it is queued in
	 * a reply lane behind remote replies, adopting a shared route, or writing to the shared store). Wakes any local
	 * send already waiting on it so it enforces its own local deadline.
	 */
	markUnbounded(ticket: SendOrderTicket): void {
		const internal = ticket as InternalTicket;
		if (internal.phase === "done" || internal.unbounded) return;
		internal.unbounded = true;
		const wait = internal.unboundedWait;
		internal.unboundedWait = undefined;
		wait?.resolve();
	}

	/**
	 * Transition a local send ticket to `"committing"` once `handleBrokerSend` has reserved in `deliveredMessages` and
	 * scheduled its async `afterDurable(forward)` write. Wakes plain-local follow-on sends immediately so consecutive
	 * local sends still coalesce into the same fsync batch, while keeping outbox/unbounded/remote sends parked until
	 * {@link finish} runs after `forward()` writes to `target.socket`.
	 */
	markCommitting(ticket: SendOrderTicket): void {
		const internal = ticket as InternalTicket;
		if (internal.phase === "done" || internal.phase === "committing") return;
		internal.phase = "committing";
		const targetWait = internal.targetKnownWait;
		internal.targetKnownWait = undefined;
		targetWait?.resolve();
		const committingWait = internal.committingWait;
		internal.committingWait = undefined;
		committingWait?.resolve();
	}

	/**
	 * Transition a local send ticket in place to remote resolution when local handoff falls back re-entrantly
	 * because the local target disconnected, was fenced, or lost an alias. Keeps the original arrival `seq`.
	 */
	reenterRemote(ticket: SendOrderTicket): void {
		const internal = ticket as InternalTicket;
		if (internal.phase === "done") return;
		if (internal.targetIdentity !== undefined) internal.previousTargetIdentity = internal.targetIdentity;
		internal.isLocal = false;
		internal.unbounded = true;
		internal.targetIdentity = undefined;
		internal.phase = "resolving";
		internal.targetKnownWait = undefined;
		const unbounded = internal.unboundedWait;
		internal.unboundedWait = undefined;
		unbounded?.resolve();
	}

	/**
	 * Wait for all strictly earlier in-flight sends from the same sender that target (or may target)
	 * `options.targetIdentity`. Returns `undefined` synchronously on the uncontended fast path so callers
	 * incur zero extra Promise allocations or microtasks.
	 */
	waitForEarlier(ticket: SendOrderTicket, options: WaitForEarlierOptions): Promise<void> | undefined {
		const internal = ticket as InternalTicket;
		if (this.closed || internal.phase === "done") return undefined;
		this.resolveTarget(internal, options.targetIdentity);
		const list = this.bySender.get(internal.senderKey);
		if (list === undefined || list.length <= 1) return undefined;
		if (!this.hasBlockingEarlier(list, internal, options)) return undefined;
		return this.waitLoop(internal, options);
	}

	/** Return the in-flight earlier ticket currently blocking `ticket` (following any wait chain), or `undefined`. */
	blockingTicket(ticket: SendOrderTicket): SendOrderTicket | undefined {
		let cursor = (ticket as InternalTicket).waitingOn;
		let head: InternalTicket | undefined;
		while (cursor !== undefined && cursor.phase !== "done") {
			head = cursor;
			cursor = cursor.waitingOn;
		}
		return head;
	}

	/** Return the most recent earlier ticket that `ticket` waited on (even if it just finished). */
	lastBlockingTicket(ticket: SendOrderTicket): SendOrderTicket | undefined {
		return (ticket as InternalTicket).lastBlocker;
	}

	/** Mark a ticket done, wake any waiting later sends, and prune empty sender entries. */
	finish(ticket: SendOrderTicket): void {
		const internal = ticket as InternalTicket;
		if (internal.phase === "done") return;
		internal.phase = "done";
		internal.waitingOn = undefined;
		const targetWait = internal.targetKnownWait;
		internal.targetKnownWait = undefined;
		targetWait?.resolve();
		const unboundedWait = internal.unboundedWait;
		internal.unboundedWait = undefined;
		unboundedWait?.resolve();
		const committingWait = internal.committingWait;
		internal.committingWait = undefined;
		committingWait?.resolve();
		const finishedWait = internal.finishedWait;
		internal.finishedWait = undefined;
		finishedWait?.resolve();
		const list = this.bySender.get(internal.senderKey);
		if (list !== undefined) {
			const index = list.indexOf(internal);
			if (index !== -1) list.splice(index, 1);
			if (list.length === 0) this.bySender.delete(internal.senderKey);
		}
	}

	/** Unblock all waiting sends and clear all state when the router closes. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const list of this.bySender.values()) {
			for (const ticket of list) {
				ticket.phase = "done";
				ticket.waitingOn = undefined;
				ticket.targetKnownWait?.resolve();
				ticket.targetKnownWait = undefined;
				ticket.unboundedWait?.resolve();
				ticket.unboundedWait = undefined;
				ticket.committingWait?.resolve();
				ticket.committingWait = undefined;
				ticket.finishedWait?.resolve();
				ticket.finishedWait = undefined;
			}
		}
		this.bySender.clear();
	}

	private waitKind(
		earlier: InternalTicket,
		current: InternalTicket,
		options: WaitForEarlierOptions,
	): "skip" | "target" | "commit" | "finish" {
		if (earlier.phase === "done") return "skip";
		if (earlier.phase === "committing") {
			// Plain local follow-on sends share the same `DeliveredMessageCache` FIFO batch; outbox/unbounded/remote sends
			// must wait until `earlier`'s `afterDurable(forward)` has written to `target.socket` (`phase === "done"`).
			if (current.isLocal && !current.unbounded) return "skip";
			const same =
				earlier.targetIdentity === options.targetIdentity ||
				(earlier.targetIdentity !== undefined && options.sameTargetAs?.includes(earlier.targetIdentity) === true);
			return same ? "finish" : "skip";
		}
		if (earlier.phase === "resolved") {
			const same =
				earlier.targetIdentity === options.targetIdentity ||
				(earlier.targetIdentity !== undefined && options.sameTargetAs?.includes(earlier.targetIdentity) === true);
			if (!same) return "skip";
			return current.isLocal && !current.unbounded && earlier.isLocal && !earlier.unbounded ? "commit" : "finish";
		}
		// Earlier remote send is still resolving its target identity.
		if (earlier.previousTargetIdentity === options.targetIdentity) return "target";
		if (earlier.pendingLocalTargetIdentities?.has(options.targetIdentity)) return "finish";
		if (current.isLocal && options.targetRegSeq !== undefined && options.targetRegSeq <= earlier.arrivedRegSeq) {
			const matchesAlias = earlier.rawTarget === options.awaitedId || earlier.rawTarget === options.aliasId;
			if (!matchesAlias) return "skip";
		}
		if (options.targetMatch !== undefined && !rawTargetCouldMatch(earlier.rawTarget, options.targetMatch)) {
			return "skip";
		}
		return "target";
	}

	private isBounded(current: InternalTicket, earlier: InternalTicket, hasBound: boolean): boolean {
		// A `"committing"` ticket is finishing a local `deliveredMessages` sync (independent of the shared store),
		// so `localBound` must not let a later outbox/reply send bypass it before `forward()` writes to `target.socket`.
		if (earlier.phase === "committing") return false;
		return current.isLocal && (!earlier.isLocal || earlier.unbounded) && hasBound;
	}

	private extensionRemainingMs(earlier: InternalTicket, options: WaitForEarlierOptions): number {
		const silenceMs =
			typeof options.progressSilenceMs === "function"
				? options.progressSilenceMs(earlier)
				: (options.progressSilenceMs ?? 0);
		if (silenceMs <= 0 || options.blockerProgressAt === undefined) return 0;
		const progressAt = options.blockerProgressAt(earlier);
		if (progressAt === undefined) return 0;
		const now = performance.now();
		const capUntil = options.maxLocalWaitUntil ?? Number.POSITIVE_INFINITY;
		return Math.max(0, Math.min(capUntil, progressAt + silenceMs) - now);
	}

	private hasBlockingEarlier(
		list: readonly InternalTicket[],
		current: InternalTicket,
		options: WaitForEarlierOptions,
	): boolean {
		const hasBound = options.localBound !== undefined || options.localBoundExpired === true;
		for (const earlier of list) {
			if (earlier.seq >= current.seq) break;
			if (this.waitKind(earlier, current, options) === "skip") continue;
			if (
				options.localBoundExpired === true &&
				this.isBounded(current, earlier, hasBound) &&
				this.extensionRemainingMs(earlier, options) <= 0
			)
				continue;
			return true;
		}
		return false;
	}

	private awaitTargetKnown(ticket: InternalTicket): Promise<void> {
		if (ticket.phase !== "resolving" || this.closed) return Promise.resolve();
		ticket.targetKnownWait ??= createDeferredWait();
		return ticket.targetKnownWait.promise;
	}

	private awaitUnbounded(ticket: InternalTicket): Promise<void> {
		if (!ticket.isLocal || ticket.unbounded || ticket.phase === "done" || this.closed) return Promise.resolve();
		ticket.unboundedWait ??= createDeferredWait();
		return ticket.unboundedWait.promise;
	}

	private awaitCommittingOrFinished(ticket: InternalTicket): Promise<void> {
		if (ticket.phase === "committing" || ticket.phase === "done" || this.closed) return Promise.resolve();
		ticket.committingWait ??= createDeferredWait();
		return ticket.committingWait.promise;
	}

	private awaitFinished(ticket: InternalTicket): Promise<void> {
		if (ticket.phase === "done" || this.closed) return Promise.resolve();
		ticket.finishedWait ??= createDeferredWait();
		return ticket.finishedWait.promise;
	}

	private async waitLoop(current: InternalTicket, options: WaitForEarlierOptions): Promise<void> {
		let localBoundExpired = options.localBoundExpired === true;
		const boundPromise = localBoundExpired
			? undefined
			: options.localBound?.then(() => {
					localBoundExpired = true;
				});
		const hasBound = localBoundExpired || boundPromise !== undefined;
		try {
			while (!this.closed && current.phase !== "done") {
				const list = this.bySender.get(current.senderKey);
				if (list === undefined) return;
				let waited = false;
				for (const earlier of list) {
					if (earlier.seq >= current.seq) break;
					const kind = this.waitKind(earlier, current, options);
					if (kind === "skip") continue;
					const bounded = this.isBounded(current, earlier, hasBound);
					const wait =
						kind === "target"
							? this.awaitTargetKnown(earlier)
							: kind === "commit"
								? this.awaitCommittingOrFinished(earlier)
								: this.awaitFinished(earlier);
					if (bounded && localBoundExpired) {
						const remainingMs = this.extensionRemainingMs(earlier, options);
						if (remainingMs <= 0) continue;
						let extTimer: ReturnType<typeof setTimeout> | undefined;
						const extExpired = new Promise<"expired">((resolve) => {
							extTimer = setTimeout(() => resolve("expired"), Math.ceil(remainingMs));
							extTimer.unref?.();
						});
						current.waitingOn = earlier;
						current.lastBlocker = earlier;
						try {
							await Promise.race([wait, extExpired]);
						} finally {
							clearTimeout(extTimer);
							current.waitingOn = undefined;
						}
						waited = true;
						break;
					}
					current.waitingOn = earlier;
					current.lastBlocker = earlier;
					if (bounded && boundPromise !== undefined) await Promise.race([wait, boundPromise]);
					else if (earlier.phase !== "committing" && !earlier.unbounded && current.isLocal && hasBound)
						await Promise.race([wait, this.awaitUnbounded(earlier)]);
					else await wait;
					current.waitingOn = undefined;
					waited = true;
					break;
				}
				if (!waited) return;
			}
		} finally {
			current.waitingOn = undefined;
		}
	}
}
