import { setLongTimeout } from "@bastani/atomic-timers";
import type { BashResult } from "../../core/bash-executor.ts";
import type { BashOutputChannel } from "../../core/tools/bash.js";
import type { RpcEvent, RpcResponse } from "./rpc-types.ts";

export interface RpcEventSource {
	onEvent(listener: (event: RpcEvent) => void): () => void;
	getStderr(): string;
	onEventWaitFailure?(reject: (error: Error) => void): () => void;
}

export function waitForRpcIdle(source: RpcEventSource, timeout: number): Promise<void> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let unsubscribe = () => {};
		let unsubscribeFailure = () => {};
		const finish = (outcome: () => void): void => {
			if (settled) return;
			settled = true;
			timer.clear();
			unsubscribe();
			unsubscribeFailure();
			outcome();
		};
		const timer = setLongTimeout(() => {
			finish(() => reject(new Error(`Timeout waiting for agent to become idle. Stderr: ${source.getStderr()}`)));
		}, timeout);
		unsubscribe = source.onEvent((event) => {
			if (event.type !== "agent_settled") return;
			finish(() => resolve());
		});
		unsubscribeFailure = source.onEventWaitFailure?.((error) => finish(() => reject(error))) ?? (() => {});
	});
}

export function collectRpcEvents(source: RpcEventSource, timeout: number): Promise<RpcEvent[]> {
	return new Promise((resolve, reject) => {
		let events: RpcEvent[] | undefined = [];
		let settled = false;
		let unsubscribe = () => {};
		let unsubscribeFailure = () => {};
		const finish = (outcome: () => void): void => {
			if (settled) return;
			settled = true;
			timer.clear();
			unsubscribe();
			unsubscribeFailure();
			outcome();
		};
		const timer = setLongTimeout(() => {
			finish(() => {
				if (events) events.length = 0;
				events = undefined;
				reject(new Error(`Timeout collecting events. Stderr: ${source.getStderr()}`));
			});
		}, timeout);
		unsubscribe = source.onEvent((event) => {
			events?.push(event);
			if (event.type !== "agent_settled") return;
			finish(() => {
				const collected = events ?? [];
				events = undefined;
				resolve(collected);
			});
		});
		unsubscribeFailure =
			source.onEventWaitFailure?.((error) =>
				finish(() => {
					if (events) events.length = 0;
					events = undefined;
					reject(error);
				}),
			) ?? (() => {});
	});
}

/**
 * Run a user bash command, forwarding only the output of that request.
 *
 * The id is learned from the send itself, so the subscription is registered
 * before the command starts and still filters by correlation.
 */
export async function runUserBashWithUpdates(
	source: RpcEventSource,
	command: string,
	onUpdate: (delta: string, channel: BashOutputChannel) => void,
	options: { excludeFromContext?: boolean; onRequestId?: (id: string) => void } | undefined,
	send: (
		body: { type: "user_bash"; command: string; excludeFromContext?: boolean },
		onRequestId: (id: string) => void,
	) => Promise<RpcResponse>,
): Promise<BashResult> {
	let requestId: string | undefined;
	const unsubscribe = source.onEvent((event) => {
		if (event.type === "bash_execution_update" && event.id === requestId) onUpdate(event.delta, event.channel);
	});
	try {
		const response = await send(
			{ type: "user_bash", command, excludeFromContext: options?.excludeFromContext },
			(id) => {
				requestId = id;
				options?.onRequestId?.(id);
			},
		);
		if (!response.success) throw new Error(response.error);
		return (response as Extract<RpcResponse, { success: true; data: unknown }>).data as BashResult;
	} finally {
		unsubscribe();
	}
}
