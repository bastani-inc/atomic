import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@bastani/atomic";
import { describe, test, vi } from "vitest";
import { StorageUnavailableError } from "../../packages/coding-agent/src/core/storage/session/errors.js";
import {
	DeliveredMessageCache,
	getDeliveredMessageAuthorityKeyPath,
} from "../../packages/intercom/broker/delivered-message-cache.js";
import { InboundIdleQueue } from "../../packages/intercom/inbound-idle-queue.js";
import {
	SUBAGENT_RESULT_INTERCOM_DELIVERY_EVENT,
	SUBAGENT_RESULT_INTERCOM_EVENT,
} from "../../packages/intercom/intercom-utils.js";
import { rejectLazyResultRelay } from "../../packages/intercom/lazy-subagent-ack.js";
import { registerSubagentRelay } from "../../packages/intercom/subagent-relay.js";
import { registerTerminalOrderingBarrier } from "../../packages/intercom/terminal-ordering-barrier.js";

interface RelayHarnessOptions {
	liveChecks: boolean[];
	local?: boolean;
	localMatches?: boolean[];
	localFailures?: number;
	runtimeStarted?: boolean;
	ownerGroup?: string;
	localDeliveryMaxEntries?: number;
	localDeliveryAuthority?: DeliveredMessageCache;
	afterLocalDelivery?(): void;
	appendCommit?: Promise<void>;
	/** The broker client's send rejects with this, as after its connection dropped. */
	sendFailure?: Error;
	/** The broker client's send answers with this instead of delivered. */
	sendAnswer?: object;
}

function createRelayHarness(options: RelayHarnessOptions) {
	const listeners = new Map<string, Array<(payload: unknown) => void>>();
	const deliveries: Array<{ requestId?: string; delivered?: boolean; error?: string; unconfirmed?: boolean }> = [];
	const errorEntries: Array<{ type: string; error?: string }> = [];
	let ensureConnectedCalls = 0;
	let sendCalls = 0;
	let localDeliveries = 0;
	let localMatchIndex = 0;
	let liveCheckIndex = 0;
	const sentMessageIds: Array<string | undefined> = [];
	const localEntries: Array<{ from: { group?: string } }> = [];
	const client = {
		async send(_target: string, input: { messageId?: string }) {
			sendCalls += 1;
			sentMessageIds.push(input.messageId);
			if (options.sendFailure) throw options.sendFailure;
			return options.sendAnswer ?? { delivered: true };
		},
	} as never;
	const pi = {
		async appendEntry(type: string, data: { error?: string }) {
			await options.appendCommit;
			errorEntries.push({ type, error: data.error });
		},
		events: {
			on(event: string, handler: (payload: unknown) => void) {
				const handlers = listeners.get(event) ?? [];
				handlers.push(handler);
				listeners.set(event, handlers);
				return () => {
					const index = handlers.indexOf(handler);
					if (index >= 0) handlers.splice(index, 1);
				};
			},
			emit(event: string, payload: unknown) {
				if (event === SUBAGENT_RESULT_INTERCOM_DELIVERY_EVENT) {
					deliveries.push(payload as { requestId?: string; delivered?: boolean });
				}
				for (const handler of listeners.get(event) ?? []) handler(payload);
			},
		},
	};
	const context = { cwd: "/tmp" } as ExtensionContext;

	registerSubagentRelay(
		pi as never,
		{
			runtimeGeneration: () => 1,
			runtimeStarted: () => options.runtimeStarted ?? true,
			runtimeContext: () => context,
			getLiveContext: () => (options.liveChecks[liveCheckIndex++] ? context : null),
			currentSessionTargetMatches: () => options.localMatches?.[localMatchIndex++] ?? options.local ?? false,
			sendIncomingMessage: (entry: { from: { group?: string } }) => {
				localEntries.push(entry);
				localDeliveries += 1;
				if (localDeliveries <= (options.localFailures ?? 0)) throw new Error("local send failed");
				options.afterLocalDelivery?.();
			},
			ensureConnected: async () => {
				ensureConnectedCalls += 1;
				return client;
			},
			resolveSessionTarget: async () => "resolved-target",
			homeGroup: () => options.ownerGroup ?? "default",
			localDeliveryAuthority:
				options.localDeliveryAuthority ??
				(options.localDeliveryMaxEntries === undefined
					? undefined
					: new DeliveredMessageCache(undefined, options.localDeliveryMaxEntries)),
		} as never,
	);

	return {
		deliveries,
		errorEntries,
		emitResult(overrides: { to?: string; message?: string; requestId?: string } = {}) {
			pi.events.emit(SUBAGENT_RESULT_INTERCOM_EVENT, {
				to: overrides.to ?? "target",
				message: overrides.message ?? "done",
				requestId: overrides.requestId ?? "request-1",
			});
		},
		counts: () => ({ ensureConnectedCalls, sendCalls, localDeliveries }),
		sentMessageIds,
		localEntries,
	};
}

async function settleRelay(): Promise<void> {
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function createTerminalRelayDispatchHarness(withBatchSend: boolean) {
	const listeners = new Map<string, Array<(payload: unknown) => void>>();
	const sentMessageOptions: Array<Record<string, unknown> | undefined> = [];
	const sentMessagesOptions: Array<Record<string, unknown> | undefined> = [];
	const context = { cwd: "/tmp" } as ExtensionContext;
	const pi = {
		events: {
			on(event: string, handler: (payload: unknown) => void) {
				const handlers = listeners.get(event) ?? [];
				handlers.push(handler);
				listeners.set(event, handlers);
				return () => {
					const index = handlers.indexOf(handler);
					if (index >= 0) handlers.splice(index, 1);
				};
			},
			emit(event: string, payload: unknown) {
				for (const handler of listeners.get(event) ?? []) handler(payload);
			},
		},
		sendMessage(_message: unknown, options?: Record<string, unknown>) {
			sentMessageOptions.push(options);
		},
		...(withBatchSend
			? {
					sendMessages(_messages: unknown[], options?: Record<string, unknown>) {
						sentMessagesOptions.push(options);
					},
				}
			: {}),
		async appendEntry() {},
	};
	const unregister = registerTerminalOrderingBarrier(pi as never, {
		queue: new InboundIdleQueue(),
		toMessage: (entry) => ({
			customType: "intercom_message",
			content: entry.bodyText,
			display: true,
			details: entry,
		}),
		deliver: () => undefined,
	});
	registerSubagentRelay(pi as never, {
		runtimeGeneration: () => 1,
		runtimeStarted: () => true,
		runtimeContext: () => context,
		getLiveContext: () => context,
		currentSessionTargetMatches: () => true,
		sendIncomingMessage: () => {
			throw new Error("terminal result should be dispatched through the ordering barrier");
		},
		ensureConnected: async () => {
			throw new Error("terminal result should not connect to the broker");
		},
		resolveSessionTarget: async () => "target",
	});
	return { pi, sentMessageOptions, sentMessagesOptions, unregister };
}

async function assertTerminalRelayDispatch(withBatchSend: boolean): Promise<void> {
	const harness = createTerminalRelayDispatchHarness(withBatchSend);
	try {
		harness.pi.events.emit(SUBAGENT_RESULT_INTERCOM_EVENT, {
			to: "target",
			message: "done",
			requestId: "request-1",
			runId: "run-1",
			children: [{ intercomTarget: "target" }],
		});
		await settleRelay();
		const expected = [{ triggerTurn: true, stageAdmissionKey: "intercom:request-1" }];
		if (withBatchSend) {
			assert.deepEqual(harness.sentMessagesOptions, expected);
			assert.deepEqual(harness.sentMessageOptions, []);
		} else {
			assert.deepEqual(harness.sentMessageOptions, expected);
			assert.deepEqual(harness.sentMessagesOptions, []);
		}
	} finally {
		harness.unregister();
	}
}

test("terminal result relays carry an admission identity through pi.sendMessages", async () => {
	await assertTerminalRelayDispatch(true);
});

test("terminal result relays carry an admission identity through dispatchRelayFallback", async () => {
	await assertTerminalRelayDispatch(false);
});

describe("subagent result relay lifecycle acknowledgements", () => {
	test("negatively acknowledges once when the relay is retired before connecting", async () => {
		const harness = createRelayHarness({ liveChecks: [false] });

		harness.emitResult();
		await settleRelay();

		assert.deepEqual(harness.deliveries, [{ requestId: "request-1", delivered: false }]);
		assert.deepEqual(harness.counts(), { ensureConnectedCalls: 0, sendCalls: 0, localDeliveries: 0 });
	});

	test("a broker send that fails after it started is acknowledged as unconfirmed, not refused (#4521)", async () => {
		const harness = createRelayHarness({
			liveChecks: [true, true, true],
			sendFailure: new Error("connection closed"),
		});
		harness.emitResult();
		await settleRelay();
		assert.equal(harness.counts().sendCalls, 1);
		assert.deepEqual(harness.deliveries, [
			{ requestId: "request-1", delivered: false, error: "connection closed", unconfirmed: true },
		]);
		const retired = createRelayHarness({
			liveChecks: [true, true, false],
			sendFailure: new Error("connection closed"),
		});
		retired.emitResult();
		await settleRelay();
		assert.deepEqual(retired.deliveries, [
			{ requestId: "request-1", delivered: false, error: "connection closed", unconfirmed: true },
		]);
	});

	test("a broker send answered outcome unknown is acknowledged as unconfirmed, not refused", async () => {
		const sendAnswer = {
			id: "request-1",
			delivered: false,
			reason: "The recipient did not confirm that it saved the message in time.",
			reasonCode: "outcome_unknown",
		};
		const harness = createRelayHarness({ liveChecks: [true, true, true], sendAnswer });
		harness.emitResult();
		await settleRelay();
		assert.equal(harness.deliveries.length, 1);
		assert.equal(harness.deliveries[0]?.delivered, false);
		assert.equal(harness.deliveries[0]?.unconfirmed, true, "acknowledged as refused");
		assert.match(harness.deliveries[0]?.error ?? "", /outcome unknown, it may still arrive/);
		const retired = createRelayHarness({ liveChecks: [true, true, false], sendAnswer });
		retired.emitResult();
		await settleRelay();
		assert.deepEqual(retired.deliveries, [{ requestId: "request-1", delivered: false, unconfirmed: true }]);
	});

	test("negatively acknowledges once when the relay retires while connecting", async () => {
		const harness = createRelayHarness({ liveChecks: [true, false] });

		harness.emitResult();
		await settleRelay();

		assert.deepEqual(harness.deliveries, [{ requestId: "request-1", delivered: false }]);
		assert.deepEqual(harness.counts(), { ensureConnectedCalls: 1, sendCalls: 0, localDeliveries: 0 });
	});

	test("acknowledges the completed send once if the relay retires after its side effect", async () => {
		const harness = createRelayHarness({ liveChecks: [true, true, false] });

		harness.emitResult();
		await settleRelay();

		assert.deepEqual(harness.deliveries, [{ requestId: "request-1", delivered: true }]);
		assert.deepEqual(harness.counts(), { ensureConnectedCalls: 1, sendCalls: 1, localDeliveries: 0 });
	});

	test("passes the stable completion request id to the broker as messageId", async () => {
		const harness = createRelayHarness({ liveChecks: [true, true, true] });
		harness.emitResult();
		await settleRelay();
		assert.deepEqual(harness.sentMessageIds, ["request-1"]);
	});

	test("lazy relay initialization failure emits a definitive negative acknowledgement", () => {
		const emitted: unknown[] = [];
		const pi = { events: { emit: (_event: string, payload: unknown) => emitted.push(payload) } } as never;
		rejectLazyResultRelay(pi, SUBAGENT_RESULT_INTERCOM_EVENT, { requestId: "lazy-request" }, new Error("retired"));
		assert.deepEqual(emitted, [{ requestId: "lazy-request", delivered: false, error: "retired" }]);
	});

	test("acknowledges an accepted local completion replay without forwarding twice", async () => {
		const harness = createRelayHarness({ liveChecks: [true, true], local: true });
		harness.emitResult();
		await settleRelay();
		harness.emitResult();
		await settleRelay();
		assert.equal(harness.counts().localDeliveries, 1);
		assert.deepEqual(harness.deliveries, [
			{ requestId: "request-1", delivered: true },
			{ requestId: "request-1", delivered: true },
		]);
	});

	test("negatively acknowledges an uncertain in-flight replay without repeating the side effect", async () => {
		const harness = createRelayHarness({ liveChecks: [true, true], local: true });
		harness.emitResult();
		harness.emitResult();
		await settleRelay();
		assert.equal(harness.counts().localDeliveries, 1);
		assert.deepEqual(
			harness.deliveries.map(({ delivered }) => delivered),
			[false, true],
		);
		assert.match(harness.deliveries[0]?.error ?? "", /uncertain local delivery state/);
	});

	test("local failure acknowledgement stays independent while a rejected diagnostic commit is safely awaited", async () => {
		let rejectCommit: (error: Error) => void = () => {};
		const commit = new Promise<void>((_resolve, reject) => {
			rejectCommit = reject;
		});
		let observed: () => void = () => {};
		const diagnostic = new Promise<void>((resolve) => {
			observed = resolve;
		});
		const failure = new StorageUnavailableError({ adapter: "test", location: "relay" }, new Error("write failed"));
		const errors: Error[] = [];
		const spy = vi.spyOn(console, "error").mockImplementation((label: string, error: Error) => {
			assert.equal(label, "Failed to record local subagent relay error:");
			errors.push(error);
			observed();
		});
		try {
			const harness = createRelayHarness({
				liveChecks: [true],
				local: true,
				localFailures: 1,
				appendCommit: commit,
			});
			harness.emitResult();
			await settleRelay();
			assert.equal(harness.deliveries[0]?.delivered, false);
			assert.equal(harness.errorEntries.length, 0);
			assert.equal(errors.length, 0);
			rejectCommit(failure);
			await diagnostic;
			assert.deepEqual(errors, [failure]);
		} finally {
			spy.mockRestore();
		}
	});

	test("rejects conflicting local request-id reuse without forwarding the new payload", async () => {
		const harness = createRelayHarness({ liveChecks: [true, true], local: true });
		harness.emitResult();
		await settleRelay();
		harness.emitResult({ message: "different" });
		await settleRelay();
		assert.equal(harness.counts().localDeliveries, 1);
		assert.deepEqual(
			harness.deliveries.map((entry) => entry.delivered),
			[true, false],
		);
	});

	test("actual local relay refuses a new ID at authority capacity before delivery and on replay", async () => {
		const harness = createRelayHarness({
			liveChecks: [true, true, true, true, true],
			local: true,
			localDeliveryMaxEntries: 2,
		});
		for (const requestId of ["retained-1", "retained-2"]) {
			harness.emitResult({ requestId });
			await settleRelay();
		}
		harness.emitResult({ requestId: "at-capacity" });
		await settleRelay();
		harness.emitResult({ requestId: "at-capacity" });
		await settleRelay();
		harness.emitResult({ requestId: "retained-1" });
		await settleRelay();

		assert.equal(harness.counts().localDeliveries, 2, "neither refused attempt may run the local side effect");
		assert.deepEqual(
			harness.deliveries.map(({ requestId, delivered }) => ({ requestId, delivered })),
			[
				{ requestId: "retained-1", delivered: true },
				{ requestId: "retained-2", delivered: true },
				{ requestId: "at-capacity", delivered: false },
				{ requestId: "at-capacity", delivered: false },
				{ requestId: "retained-1", delivered: true },
			],
		);
	});

	test("actual local relay keeps the production 10,001st live ID fail-closed", async () => {
		const boundary = 10_000;
		const harness = createRelayHarness({
			liveChecks: Array(boundary + 2).fill(true),
			local: true,
		});
		for (let index = 0; index <= boundary; index += 1) {
			harness.emitResult({ requestId: `production-${index}` });
		}
		await settleRelay();
		assert.equal(harness.counts().localDeliveries, boundary);
		assert.deepEqual(
			harness.deliveries.find(({ requestId }) => requestId === `production-${boundary}`)?.delivered,
			false,
		);

		harness.emitResult({ requestId: `production-${boundary}` });
		await settleRelay();
		assert.equal(harness.counts().localDeliveries, boundary, "replay of the unreserved newest ID stays refused");
		assert.equal(harness.deliveries.at(-1)?.delivered, false);
	});

	test("local result handoffs carry the relay owner group", async () => {
		const harness = createRelayHarness({ liveChecks: [true], local: true, ownerGroup: "reviewers" });
		harness.emitResult();
		await settleRelay();
		assert.equal(harness.localEntries[0]?.from.group, "reviewers");
	});

	test("local delivered-id caches are isolated per relay session", async () => {
		const first = createRelayHarness({ liveChecks: [true], local: true });
		const second = createRelayHarness({ liveChecks: [true], local: true });
		first.emitResult();
		second.emitResult();
		await settleRelay();
		assert.equal(first.counts().localDeliveries, 1);
		assert.equal(second.counts().localDeliveries, 1);
	});
	test("negatively acknowledges a local failure without an unhandled rejection and can retry", async () => {
		const harness = createRelayHarness({ liveChecks: [true, true], local: true, localFailures: 1 });
		harness.emitResult();
		await settleRelay();
		harness.emitResult();
		await settleRelay();
		assert.equal(harness.counts().localDeliveries, 2);
		assert.deepEqual(harness.deliveries, [
			{ requestId: "request-1", delivered: false, error: "local send failed" },
			{ requestId: "request-1", delivered: true },
		]);
	});

	test("a durable authority failure after the local side effect safely refuses replay", async () => {
		const directory = mkdtempSync(join(tmpdir(), "intercom-local-relay-authority-"));
		const authority = new DeliveredMessageCache(60_000, 2, join(directory, "authority.sqlite"));
		try {
			const harness = createRelayHarness({
				liveChecks: [true, true],
				local: true,
				localDeliveryAuthority: authority,
				afterLocalDelivery: () => authority.close(),
			});
			harness.emitResult();
			await settleRelay();
			harness.emitResult();
			await settleRelay();
			assert.equal(harness.counts().localDeliveries, 1);
			assert.deepEqual(
				harness.deliveries.map(({ delivered }) => delivered),
				[false, false],
			);
			assert.ok(harness.deliveries.every(({ error }) => typeof error === "string"));
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test("an invalid local authority refuses before the relay side effect", async () => {
		const directory = mkdtempSync(join(tmpdir(), "intercom-invalid-local-relay-authority-"));
		const storagePath = join(directory, "authority.sqlite");
		writeFileSync(getDeliveredMessageAuthorityKeyPath(storagePath), Buffer.alloc(32));
		try {
			const harness = createRelayHarness({
				liveChecks: [true],
				local: true,
				localDeliveryAuthority: new DeliveredMessageCache(60_000, 2, storagePath),
			});
			harness.emitResult();
			await settleRelay();
			assert.equal(harness.counts().localDeliveries, 0);
			assert.equal(harness.deliveries[0]?.delivered, false);
			assert.match(harness.deliveries[0]?.error ?? "", /authority is invalid/);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test("guards local delivery after target resolution too", async () => {
		const harness = createRelayHarness({
			liveChecks: [true, true, true, true],
			localMatches: [false, true, false, true],
			localFailures: 1,
		});
		harness.emitResult();
		await settleRelay();
		harness.emitResult();
		await settleRelay();
		assert.equal(harness.counts().ensureConnectedCalls, 2);
		assert.deepEqual(
			harness.deliveries.map((entry) => entry.delivered),
			[false, true],
		);
	});

	test("delivers locally when the runtime never started but the target matches this session", async () => {
		const harness = createRelayHarness({ liveChecks: [false, false], runtimeStarted: false, local: true });
		harness.emitResult();
		await settleRelay();
		assert.equal(harness.counts().localDeliveries, 1);
		assert.deepEqual(harness.deliveries, [{ requestId: "request-1", delivered: true }]);
		assert.deepEqual(harness.errorEntries, []);
	});

	test("acknowledges quietly when the runtime never started and the target is remote", async () => {
		const harness = createRelayHarness({ liveChecks: [false, false], runtimeStarted: false, local: false });
		harness.emitResult();
		await settleRelay();
		assert.deepEqual(harness.deliveries, [
			{ requestId: "request-1", delivered: false, error: "Intercom runtime not initialized" },
		]);
		assert.equal(
			harness.counts().ensureConnectedCalls,
			0,
			"an uninitialized runtime never attempts a broker connection",
		);
		assert.deepEqual(harness.errorEntries, [], "no misleading connection-error entries are recorded");
	});
});
