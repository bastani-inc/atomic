import type net from "node:net";
import type { BrokerMessage } from "../types.js";
import { writeMessage } from "./framing.js";
import {
	type BrokerProtocolRange,
	HOSTED_SESSIONS_PROTOCOL,
	REACH_POLICY_PROTOCOL,
	VERIFIED_REGISTRATION_PROTOCOL,
} from "./protocol-version.js";

/**
 * Broker-side socket writes.
 *
 * `socket.write()` on a socket whose writable side has already ended does not
 * throw: it returns `false`, hands `ERR_STREAM_WRITE_AFTER_END` to the write
 * callback, **destroys the socket synchronously**, and only then emits
 * `'error'`. A caller-side `try`/`catch` is therefore dead code, and a
 * writability snapshot taken anywhere other than immediately before the write
 * can go stale — the broker stores sender sockets in its pending-acknowledgment
 * maps and writes to them up to ten seconds later.
 *
 * So the check lives *inside* the write. Every broker write goes through
 * `writeMessageIfOpen`, which reports whether the frame was actually handed to
 * the socket. Callers whose next step claims a delivery — recording it in the
 * delivered-message cache, opening a reply authorization, answering
 * `delivered` — must branch on that answer instead of assuming it.
 *
 * `destroyed || writableEnded` is the whole test, matching the pre-existing
 * guards in `broker.ts`. `!socket.writable` is deliberately not part of it: it
 * is `undefined` on the socket doubles the broker unit suites inject, so adding
 * it would classify every fake as dead. Failing open on an unknown shape is the
 * safe direction here — a real ended socket always sets one of the two flags.
 */

/** True while `socket` can still accept a frame. */
export function isSocketOpenForWrite(socket: net.Socket): boolean {
	return !socket.destroyed && !socket.writableEnded;
}

/**
 * Frames the broker writes to a client socket: `BrokerMessage`, the client-validated union, and the answers this broker
 * still gives a 0.9.x session's workflow frames (see `legacy-workflow-frames.ts`). Those answers are frames 0.9.x
 * clients handle; clients of this version never send the requests they answer.
 */
export type BrokerOutboundFrame =
	| BrokerMessage
	| { type: "pending_stage_route_registered"; requestId: string }
	| { type: "live_workflow_stage_route_registered"; requestId: string }
	| { type: "workflow_invocation_claimed"; requestId: string; claimed: false };

/** A frame written while its socket's writes were held, with the outcome callback of a confirmed write. */
export interface HeldWrite {
	readonly message: BrokerOutboundFrame;
	readonly onSettled?: (written: boolean) => void;
}

/**
 * #4538: frames of protocol 2. A client of protocol 1 (Atomic 0.9.71 and earlier) ends its connection with a protocol
 * error on a frame type it does not know, so these are never written to one. Each is either the answer to a protocol 2
 * request such a client never sends, or, for `peer_rebound`, a hint it never had: its reply waits keep working as they
 * did against a broker of its own version.
 */
export const PROTOCOL_2_FRAME_TYPES: ReadonlySet<BrokerOutboundFrame["type"]> = new Set<BrokerOutboundFrame["type"]>([
	"peer_rebound",
	"released_child_reply",
	"released_children_ack",
	"restoring_recipient_wake",
	// #5999: written only to an owner that reported ended children with `messages`, which a protocol 1 client never does.
	"ended_child_wake",
	// #7133: written only in reply to a `barrier` request from a client that saw `startupBarrier: true`.
	"barrier_ack",
]);

/** #4642: frames of protocol 3, written only to a client that registered speaking it. */
export const PROTOCOL_3_FRAME_TYPES: ReadonlySet<BrokerOutboundFrame["type"]> = new Set<BrokerOutboundFrame["type"]>([
	"hosted_sessions_ack",
]);

export const PROTOCOL_4_FRAME_TYPES: ReadonlySet<BrokerOutboundFrame["type"]> = new Set<BrokerOutboundFrame["type"]>([
	"reach_ack",
	"reach_failed",
]);

/** #5607: frames written only to a client that registered saying it takes ids back (`takesIdHandoff`). */
export const ID_HANDOFF_FRAME_TYPES: ReadonlySet<BrokerOutboundFrame["type"]> = new Set<BrokerOutboundFrame["type"]>([
	"id_handoff",
]);

/** Sockets whose client registered speaking protocol 1 only. */
const protocol1Clients = new WeakSet<net.Socket>();
/** #4642: sockets whose client registered speaking protocol 3 or later. */
const hostingClients = new WeakSet<net.Socket>();
const reachClients = new WeakSet<net.Socket>();
/** #5607: sockets whose client registered saying it takes ids back. */
const idHandoffClients = new WeakSet<net.Socket>();

/** Record the protocol range the client on `socket` registered with, before anything is written to it. */
export function recordClientProtocol(socket: net.Socket, protocol: BrokerProtocolRange): void {
	if (protocol.max < VERIFIED_REGISTRATION_PROTOCOL) protocol1Clients.add(socket);
	else protocol1Clients.delete(socket);
	if (protocol.max >= HOSTED_SESSIONS_PROTOCOL) hostingClients.add(socket);
	else hostingClients.delete(socket);
	if (protocol.max >= REACH_POLICY_PROTOCOL) reachClients.add(socket);
	else reachClients.delete(socket);
}

/** #5607: record whether the client on `socket` registered saying it takes ids back, before anything is written to it. */
export function recordClientTakesIdHandoff(socket: net.Socket, takes: boolean): void {
	if (takes) idHandoffClients.add(socket);
	else idHandoffClients.delete(socket);
}

/** #4642: whether the client on `socket` registered speaking protocol 3, so it may host sessions. */
export function clientHostsSessions(socket: net.Socket): boolean {
	return hostingClients.has(socket);
}

/** Whether the client on `socket` knows the type of `message`. */
function clientKnows(socket: net.Socket, message: BrokerOutboundFrame): boolean {
	if (PROTOCOL_3_FRAME_TYPES.has(message.type)) return hostingClients.has(socket);
	if (PROTOCOL_4_FRAME_TYPES.has(message.type)) return reachClients.has(socket);
	if (ID_HANDOFF_FRAME_TYPES.has(message.type)) return idHandoffClients.has(socket);
	return !(protocol1Clients.has(socket) && PROTOCOL_2_FRAME_TYPES.has(message.type));
}

/** Multi-node S5: sockets whose frames are held until their deferred `registered` is written. */
const heldWrites = new WeakMap<net.Socket, HeldWrite[]>();

/**
 * Write one broker frame unless the socket's writable side is already gone.
 *
 * Returns `true` only when the frame was handed to the socket. A `false` answer
 * means nothing was written and nothing may be recorded as delivered; it never
 * means the peer acknowledged anything. The converse under-approximates on
 * purpose: a `true` answer is not proof of receipt either, which is why the
 * sender-side send timeout remains the terminal authority. A frame the socket's client does not know (#4538) is not
 * written either, and answers `false` the same way.
 */
export function writeMessageIfOpen(socket: net.Socket, message: BrokerOutboundFrame): boolean {
	if (!isSocketOpenForWrite(socket) || !clientKnows(socket, message)) return false;
	const held = heldWrites.get(socket);
	if (held !== undefined) {
		held.push({ message });
		return true;
	}
	writeMessage(socket, message);
	return true;
}

/**
 * Write one broker frame and report the socket write callback's outcome.
 *
 * Delivery-producing paths use this instead of treating `socket.write()`'s
 * synchronous return as success. That return only reports backpressure; an
 * immediate peer reset is reported asynchronously to the callback.
 */
export function writeMessageWithOutcome(
	socket: net.Socket,
	message: BrokerOutboundFrame,
	onSettled: (written: boolean) => void,
): void {
	if (!isSocketOpenForWrite(socket) || !clientKnows(socket, message)) {
		onSettled(false);
		return;
	}
	const held = heldWrites.get(socket);
	if (held !== undefined) {
		held.push({ message, onSettled });
		return;
	}
	let settled = false;
	const finish = (written: boolean): void => {
		if (settled) return;
		settled = true;
		onSettled(written);
	};
	try {
		writeMessage(socket, message, (error) => finish(error == null));
	} catch {
		finish(false);
	}
}

/**
 * Multi-node S5: hold every frame written to `socket` until `releaseHeldWrites`. A session whose registration
 * completes asynchronously is already routable, but its client accepts no frame before `registered`.
 */
export function holdWrites(socket: net.Socket): void {
	if (!heldWrites.has(socket)) heldWrites.set(socket, []);
}

/** Whether `socket`'s frames are being held, that is, its deferred `registered` has not been written. */
export function isHoldingWrites(socket: net.Socket): boolean {
	return heldWrites.has(socket);
}

/** Stop holding frames for `socket`; returns the frames held, in the order they were written. */
export function releaseHeldWrites(socket: net.Socket): HeldWrite[] {
	const held = heldWrites.get(socket) ?? [];
	heldWrites.delete(socket);
	return held;
}

/** Write released frames in order; a confirmed write to a closed socket reports `false`, as any write does. */
export function flushHeldWrites(socket: net.Socket, held: readonly HeldWrite[]): void {
	for (const { message, onSettled } of held) {
		if (onSettled === undefined) writeMessageIfOpen(socket, message);
		else writeMessageWithOutcome(socket, message, onSettled);
	}
}

/** Drop released frames that will never be written; each confirmed write reports `false`. */
export function discardHeldWrites(held: readonly HeldWrite[]): void {
	for (const { onSettled } of held) onSettled?.(false);
}
