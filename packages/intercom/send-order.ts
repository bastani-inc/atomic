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
	clearBefore(place: SendPlace, connection: object): boolean {
		for (const earlier of this.places) {
			if (earlier === place) return true;
			if (!earlier.letsWrite(connection)) return false;
		}
		return true;
	}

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

/** One call's place in its session's {@link SendOrder}. */
export class SendPlace {
	private writtenOn: object | undefined;
	private finished = false;
	private parts: SendPlace[] | undefined;

	constructor(
		private readonly order: SendOrder,
		private readonly whole?: SendPlace,
	) {}

	/**
	 * Resolves once this call may write on `connection`, or once `signal` aborts. Write right after it resolves, with
	 * no `await` in between, then call {@link wrote}.
	 */
	ready(connection: object, signal?: AbortSignal): Promise<void> {
		const turn = this.whole ?? this;
		return this.order.wait(() => this.order.clearBefore(turn, connection), signal);
	}

	/** This call wrote on `connection`, so later calls may write after it there. */
	wrote(connection: object): void {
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

	letsWrite(connection: object): boolean {
		if (this.finished) return true;
		if (this.parts !== undefined) return this.parts.every((part) => part.letsWrite(connection));
		return this.writtenOn === connection;
	}

	isFinished(): boolean {
		return this.finished || (this.parts !== undefined && this.parts.every((part) => part.isFinished()));
	}
}
