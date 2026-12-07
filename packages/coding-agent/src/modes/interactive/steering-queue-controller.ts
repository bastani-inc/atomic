import { randomUUID } from "node:crypto";
import type { ClearedQueue, PromptDisposition } from "../../core/agent-session-types.js";
import { isRpcRequestAcceptedFailure, type RpcAcceptedRequestFailure } from "../rpc/rpc-transport-error.ts";
import { combineQueuedMessagesForEditor } from "./chat-input-actions.ts";

/**
 * One chat's steering: what a message typed while the agent works does, how the chat shows it as queued until the
 * agent's session confirms it, and how every queued message comes back to the editor. The same controller serves the
 * main chat and a subagent chat, so a message is queued, listed, restored and delivered the same way in both. Each
 * chat supplies its agent as a {@link SteeringTarget} and its editor's own queue as a {@link SteeringEditorQueue}.
 */

/** The lane a queued message waits in: a steering message goes in at the next turn boundary, a follow-up after the run. */
export type SteeringLane = "steer" | "followUp";

/** How a submission asks to be sent: `auto` lets the controller choose from what the target is doing. */
export type SteeringSubmitLane = "auto" | SteeringLane;

/** A message held for the target, before it lists it as queued. Its identity is the copy's identity. */
export interface SteeringQueuedMessage {
	text: string;
	mode: SteeringLane;
	/** The id the target queues it with, which names it when the target reports taking it (see `noteTaken`). */
	id?: string;
}

/** The target's own queue, in the order it delivers each lane. */
export interface SteeringQueueLists {
	readonly steering: readonly string[];
	readonly followUp: readonly string[];
}

export interface SteeringPromptOptions {
	/** Queue the message in this lane instead of starting a turn. Left out, the message starts a turn. */
	streamingBehavior?: SteeringLane;
	/** Called once when the target accepts (`true`, with how it dispatched the message) or refuses (`false`) it. */
	preflightResult?: (success: boolean, disposition?: PromptDisposition) => void;
	/** When the message is queued, the id the target queues it with. */
	queuedMessageId?: string;
	/** Ephemeral send id linking this prompt submission to its relayed user `message_start`. */
	originSendId?: string;
}

export interface SteeringClearOptions {
	preserveUnprotectedCustomMessages?: boolean;
}

/**
 * The agent session a chat steers: the main chat's session, or a subagent's. Delivery happens inside the target, so
 * every message it accepts reaches its model as typed, one per turn boundary, steering messages before follow-ups.
 */
export interface SteeringTarget {
	/** Whether the target is working: streaming, retrying, or running a tool. */
	readonly busy: boolean;
	/** Whether the target holds its queue until the user sends again: an interrupted main chat, a paused subagent. */
	readonly paused: boolean;
	/**
	 * Whether the target can be lost with what it queued, as an isolated engine that crashes is, and the chat then gives
	 * those messages back ({@link SteeringQueueController.loseTarget}). Only then does the controller remember a message
	 * the target accepted until a listing shows it.
	 */
	readonly canBeLost?: boolean;
	/**
	 * Whether every listing the target sends after answering a submission accounts for it: still queued, taken and being
	 * delivered (each such message reported with what it took, as a subagent's view status does), or done. A message the
	 * target accepted is then remembered only until the next listing, which takes over from it, so a loss before that
	 * listing gives it back and none is kept after (see {@link canBeLost}).
	 */
	readonly listsAfterEachAnswer?: boolean;
	/** The target's queue as it last listed it. */
	queued(): SteeringQueueLists;
	/** Send `text`: queued in `streamingBehavior`'s lane, or starting a turn without one. */
	prompt(text: string, options?: SteeringPromptOptions): Promise<void>;
	/**
	 * Remove every queued message and answer with what was removed. The answer is the target's own: a queue listed
	 * across a process boundary trails it, so the controller never restores from its listed copy (#4257).
	 */
	clearQueue(options?: SteeringClearOptions): Promise<ClearedQueue> | ClearedQueue;
	/** Continue a paused or finished target with `text` as its next message. Left out, a paused target is prompted. */
	resume?(text: string, lane: SteeringSubmitLane): Promise<void>;
	/**
	 * Report each queue the target lists. Left out by a host that routes the target's `queue_update` events itself
	 * and calls {@link SteeringQueueController.reconcile}.
	 */
	subscribeQueue?(listener: (queue: SteeringQueueLists) => void): () => void;
}

/**
 * The chat's editor side of its queue: messages the editor holds back from the target (input typed while compaction
 * runs), listed after the target's own, and the notifications the controller sends when the rows change.
 */
export interface SteeringEditorQueue {
	/** Messages the editor holds back from the target, oldest first. */
	held(): readonly SteeringQueuedMessage[];
	/** Take every held message for a restore. `putBack` returns them when the target cannot be reached. */
	takeHeld(): { readonly messages: readonly SteeringQueuedMessage[]; putBack(): void };
	/** The queued rows changed; rebuild them. */
	changed(): void;
	/** Draw the chat again. */
	requestRender(): void;
}

/** How the controller sends a submission. A host whose input path tracks more than the target reports decides itself. */
export type SteeringRoute = "queue" | "start" | "resume";

export interface SteeringSubmitOptions {
	/** Send this way regardless of what the target reports. Left out, the target's `busy` and `paused` decide. */
	route?: SteeringRoute;
	/** Show the message as queued from submit until the target answers. Off for input that runs at once. */
	showAsQueued?: boolean;
	/** Called when the target answers the submission, after the copy shown as queued is settled. */
	onAnswered?: (success: boolean, disposition?: PromptDisposition) => void;
	/** Called as soon as the target's call for an accepted submission returns, before `submit` settles. */
	onSent?: () => void;
	/** Ephemeral send id linking this prompt submission to its relayed user `message_start`. */
	originSendId?: string;
}

/**
 * What became of a submission.
 * - `started`, `queued`, `handled`: the target accepted it, and how.
 * - `refused`: the target did not accept it; the caller gives the text back to the editor.
 * - `lost`: the target received it but its answer did not arrive; the caller reports it and gives nothing back.
 * - `failed`: the target accepted it and the turn it started failed afterwards; nothing goes back to the editor.
 */
export type SteeringSubmitResult =
	| { readonly kind: "started" | "queued" | "handled" }
	| { readonly kind: "refused" | "failed"; readonly error: unknown }
	| { readonly kind: "lost"; readonly error: RpcAcceptedRequestFailure };

/** Every queued message, per lane: the target's, then unconfirmed submissions, then the editor's held ones. */
export interface SteeringQueuedTexts {
	steering: string[];
	followUp: string[];
}

/** The messages a restore took back, and the editor text with them in front of what was typed. */
export interface SteeringRestore {
	readonly messages: readonly string[];
	readonly text: string;
}

export class SteeringQueueController {
	/** Submissions the target has not confirmed yet, shown as queued meanwhile, in submit order. */
	private unconfirmed: SteeringQueuedMessage[] = [];
	/**
	 * Submissions the target answered as queued before any listing showed them: only the target holds them until its
	 * next listing does. A target whose process is lost meanwhile loses them with its queue.
	 */
	private acceptedUnlisted: SteeringQueuedMessage[] = [];
	/**
	 * Of {@link acceptedUnlisted}, the submissions the target started its next turn with: delivered once the target saved
	 * them, which it reports with the user message's `message_end` ({@link noteSaved}). Until then a lost target may
	 * not have saved them.
	 */
	private readonly startedUnsaved = new WeakSet<SteeringQueuedMessage>();
	/** In-flight submissions whose saved user message the target reported before its answer. */
	private readonly savedBeforeAnswer = new WeakSet<SteeringQueuedMessage>();
	/** In-flight submissions the target reported taking from its queue before its answer. */
	private readonly takenBeforeAnswer = new WeakSet<SteeringQueuedMessage>();
	/** The target's queue as the last listing showed it, so the next one shows which messages it added. */
	private lastListed: SteeringQueueLists = { steering: [], followUp: [] };
	/** Messages a lost target took with it, per lane, from {@link loseTarget} until {@link recoverTarget}. */
	private lostQueue: SteeringQueuedTexts | undefined;
	/** Submissions still on their way when the target was lost: their answer, if any, comes from the lost process. */
	private readonly inFlightAtLoss = new Set<SteeringQueuedMessage>();
	/** In-flight submissions a recovery already gave back: their late answer must not give them back again. */
	private readonly givenBackByRecovery = new WeakSet<SteeringQueuedMessage>();
	private unsubscribeQueue: (() => void) | undefined;
	readonly target: SteeringTarget;
	private readonly editor: SteeringEditorQueue;

	constructor(target: SteeringTarget, editor: SteeringEditorQueue) {
		this.target = target;
		this.editor = editor;
		this.unsubscribeQueue = target.subscribeQueue?.((queue) => {
			this.reconcile(queue);
			editor.changed();
			editor.requestRender();
		});
	}

	dispose(): void {
		this.unsubscribeQueue?.();
		this.unsubscribeQueue = undefined;
	}

	/** Every queued message, per lane: the target's, then unconfirmed submissions, then the editor's held ones. */
	allQueued(): SteeringQueuedTexts {
		const held = [...this.unconfirmed, ...this.editor.held()];
		const queued = this.target.queued();
		return {
			steering: [...queued.steering, ...held.filter((msg) => msg.mode === "steer").map((msg) => msg.text)],
			followUp: [...queued.followUp, ...held.filter((msg) => msg.mode === "followUp").map((msg) => msg.text)],
		};
	}

	/** Whether any message is queued, shown or held. */
	hasQueued(): boolean {
		const { steering, followUp } = this.allQueued();
		return steering.length > 0 || followUp.length > 0;
	}

	/**
	 * Show `message` as queued until the target answers it or lists it (#4696). Delivery waits on the target: across
	 * a process boundary that is a round trip through an event loop the agent's own work shares.
	 */
	showAsQueued(message: SteeringQueuedMessage): SteeringQueuedMessage {
		this.track([message]);
		this.editor.changed();
		this.editor.requestRender();
		return message;
	}

	/**
	 * Count `messages` as handed to the target and unconfirmed, without redrawing. They are the target's from the moment
	 * they are sent, so a restore takes them from the target's own answer and never from these copies.
	 */
	track(messages: readonly SteeringQueuedMessage[]): void {
		this.unconfirmed = [...this.unconfirmed, ...messages];
	}

	/**
	 * Stop showing `message` once the target answered it: queued, it lists the message itself; started or handled, it
	 * is no longer queued; refused, the caller gives it back. Answers whether it was still shown.
	 */
	settle(message: SteeringQueuedMessage): boolean {
		const index = this.unconfirmed.indexOf(message);
		if (index === -1) return false;
		this.unconfirmed = [...this.unconfirmed.slice(0, index), ...this.unconfirmed.slice(index + 1)];
		this.editor.changed();
		return true;
	}

	/**
	 * Stop showing copies of messages the target's queue now lists, so a confirmed message is never shown twice
	 * (#4696). Only a message this listing added confirms a copy, oldest copy first, so an identical message queued
	 * earlier does not.
	 */
	reconcile(queue: SteeringQueueLists): void {
		const previous = this.lastListed;
		this.lastListed = { steering: [...queue.steering], followUp: [...queue.followUp] };
		if (this.unconfirmed.length === 0 && this.acceptedUnlisted.length === 0) return;
		const added = {
			steer: addedMessages(previous.steering, queue.steering),
			followUp: addedMessages(previous.followUp, queue.followUp),
		};
		this.unconfirmed = this.unconfirmed.filter((message) => !takeCopy(added[message.mode], message.text));
		// A listing after the answer accounts for every message accepted until now, listed or not.
		this.acceptedUnlisted =
			this.target.listsAfterEachAnswer === true
				? []
				: this.acceptedUnlisted.filter((message) => !takeCopy(added[message.mode], message.text));
	}

	/**
	 * The target took the messages queued with `ids` from its queue: what it took is its own to account for from now on
	 * (it reports each with its receipt), so the submission it was is neither waiting for a listing nor lost with the
	 * target. Only a submission queued with one of the ids is one of them: another sender's message with the same text
	 * is not.
	 */
	noteTaken(ids: readonly string[]): void {
		for (const id of ids) {
			const accepted = this.acceptedUnlisted.findIndex((message) => message.id === id);
			if (accepted !== -1) {
				this.acceptedUnlisted.splice(accepted, 1);
				continue;
			}
			const inFlight = this.unconfirmed.find((message) => message.id === id);
			if (inFlight !== undefined) this.takenBeforeAnswer.add(inFlight);
		}
	}

	/**
	 * The target's process was lost, with every message it held (an isolated engine that crashed). Its listed queue,
	 * the messages it accepted before listing them, and any submission still on its way are collected for
	 * {@link recoverTarget}; the listing starts again empty, as a replacement process lists its own queue.
	 */
	loseTarget(): void {
		const listed = this.target.queued();
		const lost = this.lostQueue ?? { steering: [], followUp: [] };
		lost.steering.push(...listed.steering);
		lost.followUp.push(...listed.followUp);
		for (const message of this.acceptedUnlisted)
			(message.mode === "steer" ? lost.steering : lost.followUp).push(message.text);
		this.lostQueue = lost;
		this.acceptedUnlisted = [];
		this.lastListed = { steering: [], followUp: [] };
		for (const message of this.unconfirmed)
			if (!this.takenBeforeAnswer.has(message)) this.inFlightAtLoss.add(message);
	}

	/**
	 * The lost target was replaced (or could not be): every message it took with it that `delivered` does not account
	 * for, steering messages first and then follow-ups, each lane in order, as Alt+Up would have restored them.
	 * `delivered` is the user messages the replacement's history shows the lost process delivered. A submission still on
	 * its way is given back here too, once, and its late answer gives back nothing more. `unsent` are messages the lost
	 * target had already taken from its queue and provably never saved: each comes first in its lane. `undefined` when
	 * nothing was lost.
	 */
	recoverTarget(
		delivered: readonly string[] = [],
		unsent: { readonly steering: readonly string[]; readonly followUp: readonly string[] } = {
			steering: [],
			followUp: [],
		},
	): string[] | undefined {
		const lost = this.lostQueue;
		this.lostQueue = undefined;
		if (lost === undefined) {
			// An earlier recovery already gave back what was listed; these were taken by a target lost since.
			const messages = [...unsent.steering, ...unsent.followUp];
			return messages.length > 0 ? messages : undefined;
		}
		for (const message of this.inFlightAtLoss) {
			(message.mode === "steer" ? lost.steering : lost.followUp).push(message.text);
			this.givenBackByRecovery.add(message);
			if (this.settle(message)) this.editor.requestRender();
		}
		this.inFlightAtLoss.clear();
		const remaining = new Map<string, number>();
		for (const text of delivered) remaining.set(text, (remaining.get(text) ?? 0) + 1);
		const undelivered = (text: string) => !takeCopy(remaining, text);
		// What the lost target had taken from its queue was ahead of what it still listed in each lane.
		const messages = [
			...unsent.steering,
			...lost.steering.filter(undelivered),
			...unsent.followUp,
			...lost.followUp.filter(undelivered),
		];
		return messages.length > 0 ? messages : undefined;
	}

	/**
	 * The target saved a user message (its `message_end`), whose text is one of `texts` (as sent, and as typed when an
	 * `input` hook rewrote it). A submission it started its next turn with is delivered from here on, so a lost target
	 * does not take it with it: the oldest one awaiting its save goes, by its text or, failing that, as the first user
	 * message saved after it was started. Heard before the answer, it marks the in-flight submission instead.
	 */
	noteSaved(texts: readonly string[]): void {
		const awaiting = this.acceptedUnlisted.filter((message) => this.startedUnsaved.has(message));
		const saved = awaiting.find((message) => texts.includes(message.text)) ?? awaiting[0];
		if (saved !== undefined) {
			this.startedUnsaved.delete(saved);
			this.acceptedUnlisted = this.acceptedUnlisted.filter((message) => message !== saved);
			return;
		}
		const inFlight = this.unconfirmed.find(
			(message) => texts.includes(message.text) && !this.savedBeforeAnswer.has(message),
		);
		if (inFlight !== undefined) this.savedBeforeAnswer.add(inFlight);
	}

	/** How a submission is sent while the target is in its current state. */
	route(): SteeringRoute {
		if (this.target.busy && !this.target.paused) return "queue";
		if (this.target.paused && this.target.resume !== undefined) return "resume";
		return "start";
	}

	/**
	 * Send `text`. While the target works it is queued in `lane` (`auto` steers) and shown as queued until the target
	 * answers; a paused target resumes with it; an idle one starts a turn with it.
	 */
	async submit(
		text: string,
		lane: SteeringSubmitLane,
		options: SteeringSubmitOptions = {},
	): Promise<SteeringSubmitResult> {
		const route = options.route ?? this.route();
		if (route === "resume" && this.target.resume !== undefined) {
			try {
				await this.target.resume(text, lane);
				return { kind: "started" };
			} catch (error) {
				return { kind: "refused", error };
			}
		}
		const queueLane: SteeringLane | undefined = route === "queue" ? (lane === "auto" ? "steer" : lane) : undefined;
		const shown =
			queueLane !== undefined && options.showAsQueued !== false
				? this.showAsQueued({ text, mode: queueLane, id: randomUUID() })
				: undefined;
		/**
		 * Stop showing the copy. One the target took into its queue unlisted is remembered until a listing shows it; one
		 * it started its next turn with, until it saved it. A lost target may have neither.
		 */
		const settle = (kept?: "queued" | "started") => {
			if (!shown) return;
			const savedEarly = this.savedBeforeAnswer.has(shown);
			if (!this.settle(shown)) return;
			this.editor.requestRender();
			if (kept === undefined) return;
			// The target already took it from its queue: it accounts for it by its receipt.
			if (this.takenBeforeAnswer.has(shown)) return;
			if (kept === "started" && savedEarly) {
				this.inFlightAtLoss.delete(shown);
				return;
			}
			if (this.inFlightAtLoss.delete(shown)) this.addLost(shown);
			else if (this.target.canBeLost === true) {
				if (kept === "started") this.startedUnsaved.add(shown);
				this.acceptedUnlisted.push(shown);
			}
		};
		const lostOnTheWay = () => {
			if (shown && this.inFlightAtLoss.delete(shown)) this.addLost(shown);
		};
		let accepted = false;
		let disposition: PromptDisposition | undefined;
		try {
			await this.target.prompt(text, {
				...(queueLane !== undefined ? { streamingBehavior: queueLane } : {}),
				...(shown?.id === undefined ? {} : { queuedMessageId: shown.id }),
				...(options.originSendId === undefined ? {} : { originSendId: options.originSendId }),
				preflightResult: (success, answered) => {
					accepted = success;
					disposition = answered;
					settle(success ? keptByTarget(answered) : undefined);
					options.onAnswered?.(success, answered);
				},
			});
			options.onSent?.();
		} catch (error) {
			if (shown && this.givenBackByRecovery.has(shown)) return { kind: "queued" };
			settle();
			if (accepted) return { kind: "failed", error };
			if (isRpcRequestAcceptedFailure(error)) {
				lostOnTheWay();
				return { kind: "lost", error };
			}
			if (shown) this.inFlightAtLoss.delete(shown);
			return { kind: "refused", error };
		}
		if (shown && this.givenBackByRecovery.has(shown)) return { kind: "queued" };
		settle(keptByTarget(disposition));
		return { kind: disposition ?? (queueLane !== undefined ? "queued" : "started") };
	}

	/** A submission a lost target answered from its last breath: it went down with the target. */
	private addLost(message: SteeringQueuedMessage): void {
		if (this.lostQueue === undefined) return;
		(message.mode === "steer" ? this.lostQueue.steering : this.lostQueue.followUp).push(message.text);
	}

	/**
	 * Take every queued message back from the target and the editor. What the target removed is its own answer, not a
	 * listed copy of its queue (#4257); the editor's held messages follow it. A submission the target has not confirmed
	 * yet is the target's: it either lists it or reports its refusal. When the target cannot be reached nothing is
	 * removed, the held messages stay queued, and the error is thrown.
	 */
	async clearAll(options?: SteeringClearOptions): Promise<SteeringQueuedTexts> {
		// Leave the editor queue now, so nothing sends these messages while the target answers.
		const held = this.editor.takeHeld();
		// What the target accepted before it was asked: all of it was in its queue for the take-back to remove.
		const acceptedBefore = new Set(this.acceptedUnlisted);
		let removed: ClearedQueue;
		try {
			const clearing = Promise.resolve(this.target.clearQueue(options));
			this.editor.changed();
			removed = await clearing;
		} catch (error) {
			held.putBack();
			this.editor.changed();
			throw error;
		}
		// The target's answer holds the messages it accepted before listing them. A target that lists after each answer has
		// already accounted, where its answer arrived, for those it answered before; one it answered after (read with the
		// answer, before this line runs) may have been queued after the take-back, and stays until a listing accounts for it.
		this.acceptedUnlisted =
			this.target.listsAfterEachAnswer === true
				? this.acceptedUnlisted.filter((message) => !acceptedBefore.has(message))
				: [];
		// Each message goes back as it was typed, so sending it again runs `input` hooks and expansions once (#4284).
		// A session from before `typed` was added gives back only the text it queued.
		const typed = removed.typed ?? removed;
		return {
			steering: [...typed.steering, ...held.messages.filter((msg) => msg.mode === "steer").map((msg) => msg.text)],
			followUp: [
				...typed.followUp,
				...held.messages.filter((msg) => msg.mode === "followUp").map((msg) => msg.text),
			],
		};
	}

	/**
	 * Take every queued message back (Alt+Up, Escape with a queue) and put them in front of the editor's text, read
	 * once the target answered. Steering messages come first, then follow-ups, each lane in order. Answers `undefined`
	 * when nothing was queued.
	 */
	async restoreAll(editorText: () => string, options?: SteeringClearOptions): Promise<SteeringRestore | undefined> {
		return restoredQueue(await this.clearAll(options), editorText);
	}
}

/**
 * What a lost target may take with it of an accepted submission: one answered `queued` (or by a target that does not
 * say) waits in its queue, and one it `started` its next turn with is not saved yet when the answer comes. One it
 * `handled` ran at once.
 */
function keptByTarget(disposition: PromptDisposition | undefined): "queued" | "started" | undefined {
	if (disposition === undefined || disposition === "queued") return "queued";
	return disposition === "started" ? "started" : undefined;
}

/**
 * The editor text a restore leaves: every message taken back, steering messages first, then follow-ups, each lane in
 * order, in front of the editor's own text, read only when something came back. `undefined` when nothing did.
 */
export function restoredQueue(queued: SteeringQueuedTexts, editorText: () => string): SteeringRestore | undefined {
	const messages = [...queued.steering, ...queued.followUp];
	if (messages.length === 0) return undefined;
	return { messages, text: combineQueuedMessagesForEditor(messages, editorText()) };
}

function addedMessages(before: readonly string[], after: readonly string[]): Map<string, number> {
	const unmatched = new Map<string, number>();
	for (const text of before) unmatched.set(text, (unmatched.get(text) ?? 0) + 1);
	const added = new Map<string, number>();
	for (const text of after) {
		if (!takeCopy(unmatched, text)) added.set(text, (added.get(text) ?? 0) + 1);
	}
	return added;
}

function takeCopy(copies: Map<string, number>, text: string): boolean {
	const count = copies.get(text) ?? 0;
	if (count === 0) return false;
	copies.set(text, count - 1);
	return true;
}
