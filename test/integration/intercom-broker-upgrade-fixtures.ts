import { mkdtempSync } from "node:fs";
import { BROKER_UPGRADE_STOP_TIMEOUT_MS } from "../../packages/intercom/broker/broker-stop.js";
import { BROKER_READY_TIMEOUT_MS } from "../../packages/intercom/broker/startup-timeout.js";

/** Covers one upgrade stop window plus two broker start windows (old and successor). */
export const UPGRADE_TEST_TIMEOUT_MS = BROKER_UPGRADE_STOP_TIMEOUT_MS + 2 * BROKER_READY_TIMEOUT_MS;

export const WAIT = { timeout: BROKER_READY_TIMEOUT_MS, interval: 25 };

export type SessionInfo = import("../../packages/intercom/types.js").SessionInfo;

export type BrokerQuery = Awaited<
	ReturnType<typeof import("../../packages/intercom/broker/control.js").queryIntercomBroker>
>;

/**
 * Where each test's agent directory goes. The 0.9.71 broker binds its socket inside it, with the path as it is, and
 * macOS takes no socket path longer than 103 bytes: there the directory is a short one under /tmp rather than under the
 * run's temporary directory, which macOS keeps deep under /var/folders.
 */
export const agentDirRoot = process.platform === "darwin" ? mkdtempSync("/tmp/iu-") : process.env.ATOMIC_TEST_RUN_DIR;

export const cleanups: Array<() => Promise<void> | void> = [];

export async function control() {
	return import("../../packages/intercom/broker/control.js");
}

export function session(name: string, cwd: string): Omit<SessionInfo, "id"> {
	return {
		name,
		model: "previous-model",
		cwd,
		pid: process.pid,
		status: "idle",
		startedAt: Date.now(),
		lastActivity: Date.now(),
		group: "default",
		groups: ["default"],
	};
}

/** A part of a second no write time a FAT or exFAT volume keeps has (they keep 2 s and 10 ms steps). */
export const SUB_MILLISECOND_S = 0.000_345_6;

export interface FakeLegacyBrokerOptions {
	/** How long it keeps accepting connections after acknowledging a shutdown, as a Windows named pipe does until its process has exited. */
	readonly exitDelayMs?: number;
	readonly storage?: { digest: string; source: "env" | "settings" };
	readonly sessions?: number;
	/** `malformed`: an unreadable status report. `dropped`: closes the status request, as a broker older than it does. */
	readonly status?: "report" | "malformed" | "dropped";
	/** `dropped`: closes the shutdown request unanswered. `ignored`: acknowledges it and never exits. */
	readonly shutdown?: "exits" | "dropped" | "ignored";
	/** Hold the Nth (1-based) `broker_status` request open without answering until `shutdown` closes all sockets. */
	readonly holdStatusRequest?: number;
}
