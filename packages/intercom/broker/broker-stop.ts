import { IntercomBrokerStopTimeoutError } from "@bastani/atomic";
import { type BrokerProcess, laterProcessProbe } from "./broker-process.js";
import { BROKER_CONTROL_TIMEOUT_MS, controlRequest } from "./control-request.js";
import { isValidPositivePid } from "./process-group-signal.js";

/** How long a stop waits for the broker to exit after its shutdown request; its multi-node close is bounded at 2 s. */
export const BROKER_STOP_TIMEOUT_MS = 10_000;

/**
 * How long replacing an older broker waits for its process to exit once it acknowledged the shutdown. A broker of
 * Atomic 0.9.71 or older on Windows can take about 30 s with sessions connected: its health watchdog waits on the pipe
 * the broker has just closed, and the process exits only after that wait.
 */
export const BROKER_UPGRADE_STOP_TIMEOUT_MS = 60_000;
const EXIT_POLL_INTERVAL_MS = 50;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isProcessAlive(pid: number): boolean {
	if (!isValidPositivePid(pid)) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export type BrokerShutdownAnswer = "acknowledged" | "gone" | "unanswered";

/**
 * Ask the broker on `socketPath` to shut down. `gone`: nothing answered on the socket any more. `unanswered`: a broker
 * accepted the connection but closed it or stayed silent without acknowledging, as one older than the request does.
 */
export async function requestBrokerShutdown(
	socketPath: string,
	timeoutMs: number = BROKER_CONTROL_TIMEOUT_MS,
): Promise<BrokerShutdownAnswer> {
	const answer = await controlRequest(socketPath, "shutdown", "shutdown_ack", timeoutMs);
	if (!answer.connected) return "gone";
	return answer.reply === undefined ? "unanswered" : "acknowledged";
}

/**
 * Wait until the broker process `pid` has exited. The process, not the socket, decides: Windows can briefly accept a
 * named-pipe connection after its broker has terminated, and a successor can bind the pipe only once it has exited.
 * With `found`, the broker as it was found ({@link identifyBrokerProcess}), a pid that now names a later process also
 * counts as exited, so a pid Windows gave to another process is not waited for until the bound. `readCurrentStart` reads
 * the pid's start on a poll (by default however this platform reads it). `onPoll` runs on every poll while it is alive.
 */
export async function waitForBrokerExit(
	pid: number,
	timeoutMs: number = BROKER_STOP_TIMEOUT_MS,
	onPoll?: () => void | Promise<void>,
	found?: BrokerProcess | Promise<BrokerProcess>,
	readCurrentStart?: (pid: number) => Promise<string | undefined>,
): Promise<void> {
	const startedAt = Date.now();
	const isLater = found === undefined ? () => false : laterProcessProbe(found, readCurrentStart);
	while (isProcessAlive(pid) && !isLater()) {
		const elapsedMs = Date.now() - startedAt;
		if (elapsedMs >= timeoutMs) throw new IntercomBrokerStopTimeoutError({ pid, timeoutMs, elapsedMs });
		await onPoll?.();
		await sleep(EXIT_POLL_INTERVAL_MS);
	}
}
