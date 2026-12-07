/** A broker connection, as far as the send order needs it. */
export interface SendConnection {
	isConnected?(): boolean;
}

/**
 * The order of one session's sends, asks and replies. A call takes its place when it is made. Its write on a broker
 * connection waits until every earlier call that has not finished has written on that same connection and is not
 * waiting to write again, so the broker reads the session's messages in the order the session made the calls, also
 * after a reconnect or a retry. A write does not wait for earlier calls' answers: writes on one connection stay
 * pipelined, and the connection keeps their order.
 */
export class SendOrder {
	private readonly places: SendPlace[] = [];
	private readonly waiting = new Set<() => void>();

	/** Takes the next place in call order. Take it before the call's first `await`. */
	take(): SendPlace {
		const place = new SendPlace(this);
		this.places.push(place);
		return place;
	}

	/** Whether every unfinished place before `place` lets a write on `connection` go ahead. */
	clearBefore(place: SendPlace, connection: SendConnection): boolean {
		for (const earlier of this.places) {
			if (earlier === place) return true;
			if (!earlier.letsWrite(connection)) return false;
		}
		return true;
	}

	/** Resolves once `check` holds after a change, or once `signal` aborts. */
	wait(check: () => boolean, signal: AbortSignal | undefined): Promise<void> {
		if (check() || signal?.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			const wake = () => {
				if (!check() && !signal?.aborted) return;
				this.waiting.delete(wake);
				signal?.removeEventListener("abort", wake);
				resolve();
			};
			this.waiting.add(wake);
			signal?.addEventListener("abort", wake, { once: true });
		});
	}

	changed(): void {
		for (let index = this.places.length - 1; index >= 0; index -= 1) {
			if (this.places[index]!.isFinished()) this.places.splice(index, 1);
		}
		for (const wake of [...this.waiting]) wake();
	}
}

const connected = (connection: SendConnection): boolean => connection.isConnected?.() !== false;

/** One call's place in its session's {@link SendOrder}. */
export class SendPlace {
	private writtenOn: SendConnection | undefined;
	private finished = false;
	private parts: SendPlace[] | undefined;

	constructor(
		private readonly order: SendOrder,
		private readonly whole?: SendPlace,
	) {}

	/** Whether this call may write on `connection` now. */
	mayWrite(connection: SendConnection): boolean {
		return this.order.clearBefore(this.whole ?? this, connection);
	}

	/**
	 * Resolves once this call may write on `connection`, once `connection` is lost (connect again and wait on the new
	 * connection), or once `signal` aborts. It checks again each time it resumes, so when it resolves with
	 * {@link mayWrite} true, writing right away, with no `await` in between, keeps the order. Then call {@link wrote}.
	 */
	async ready(connection: SendConnection, signal?: AbortSignal): Promise<void> {
		const settled = () => this.mayWrite(connection) || !connected(connection);
		while (!settled() && !signal?.aborted) await this.order.wait(settled, signal);
	}

	/** This call wrote on `connection`, so later calls may write after it there. */
	wrote(connection: SendConnection): void {
		this.writtenOn = connection;
		this.order.changed();
	}

	/** This call writes again: later calls wait for that write. */
	rewrite(): void {
		this.writtenOn = undefined;
		this.order.changed();
	}

	/** Its message was answered, or the call ended: it no longer holds later calls. */
	finish(): void {
		if (this.finished) return;
		this.finished = true;
		for (const part of this.parts ?? []) part.finish();
		this.order.changed();
	}

	/**
	 * Splits this place into `count` places for one call's several messages, such as a pattern send's one per
	 * recipient. They keep this place in call order and do not wait for each other; later calls wait for all of them.
	 */
	divide(count: number): SendPlace[] {
		this.parts = Array.from({ length: count }, () => new SendPlace(this.order, this));
		this.order.changed();
		return this.parts;
	}

	letsWrite(connection: SendConnection): boolean {
		if (this.finished) return true;
		if (this.parts !== undefined) return this.parts.every((part) => part.letsWrite(connection));
		return this.writtenOn === connection;
	}

	isFinished(): boolean {
		return this.finished || (this.parts !== undefined && this.parts.every((part) => part.isFinished()));
	}
}
