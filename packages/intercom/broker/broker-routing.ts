import {
	IntercomRoutingTimeoutError,
	IntercomRoutingUnavailableError,
} from "@bastani/atomic";
import { IntercomBrokerRetiringError } from "../recoverable-disconnect.js";
import { isBrokerStatusReport } from "./broker-status.js";
import { BROKER_CONTROL_TIMEOUT_MS, controlRequest } from "./control-request.js";
import { getBrokerSocketPathAsync } from "./paths.js";
import { type BrokerProtocolRange, protocolRangeOf } from "./protocol-version.js";
import { isUnansweredCloseFromRetiringBroker, snapshotBrokerPidBeforeRequest } from "./retiring-broker-check.js";
import { BROKER_READY_TIMEOUT_MS } from "./startup-timeout.js";

export interface BrokerRouting {
	readonly acrossMachines: boolean;
	readonly hasSharedStorage: boolean;
	/** #4538: the protocol versions the broker accepts; a broker that advertises none speaks protocol 1. */
	readonly protocol: BrokerProtocolRange;
}

/**
 * #6980: a broker accepts connections as soon as it listens, while it may still be finishing its start-up (loading the
 * code of the store an earlier broker left, for one), and on a loaded machine that holds its first answers for seconds.
 * So the answer is waited for as long as a start is (`brokerStartupTimeoutMs`), never less than a control request's
 * 5 s. A broker that exits or closes the request ends the wait at once; only one that stays connected and silent
 * waits it out. An aborted `signal` (the session ended) sends nothing and ends the wait: the call rejects with its reason.
 */
export async function queryBrokerRouting(
	agentDir: string,
	brokerStartupTimeoutMs: number = BROKER_READY_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<BrokerRouting> {
	signal?.throwIfAborted();
	const startedAt = Date.now();
	const timeoutMs = Math.max(BROKER_CONTROL_TIMEOUT_MS, brokerStartupTimeoutMs);
	const [socketPath, pidBefore] = await Promise.all([
		getBrokerSocketPathAsync(process.platform, agentDir),
		snapshotBrokerPidBeforeRequest(agentDir),
	]);
	const answer = await controlRequest(socketPath, "broker_status", "broker_status", timeoutMs, signal);
	signal?.throwIfAborted();
	if (!answer.connected) throw new IntercomBrokerRetiringError();
	if (answer.timedOut === true) {
		throw new IntercomRoutingTimeoutError({
			timeoutMs,
			elapsedMs: Math.max(Date.now() - startedAt, timeoutMs),
			phase: "broker_status",
		});
	}
	const reply = answer.reply;
	if (reply === undefined) {
		if (await isUnansweredCloseFromRetiringBroker(socketPath, agentDir, pidBefore)) {
			throw new IntercomBrokerRetiringError();
		}
		throw new IntercomRoutingUnavailableError("unsupported", "broker_status");
	}
	if (typeof reply !== "object" || reply === null || Array.isArray(reply) || !isBrokerStatusReport(reply.report)) {
		throw new IntercomRoutingUnavailableError("malformed", "broker_status");
	}
	return {
		acrossMachines: reply.report.multiNode.status !== "off",
		hasSharedStorage: reply.report.storage !== undefined,
		protocol: protocolRangeOf(reply.report.protocol),
	};
}
