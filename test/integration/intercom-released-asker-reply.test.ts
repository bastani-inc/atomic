import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, test, vi } from "vitest";
import { IntercomBrokerFixture } from "../helpers/intercom-broker-fixture.js";
import { sleep } from "../helpers/runtime.js";

const repoRoot = resolve(import.meta.dirname, "../..");
const brokerFixture = new IntercomBrokerFixture(mkdtempSync(join(tmpdir(), "released-asker-reply-")));
brokerFixture.overrideAgentDir();
const { getBrokerSocketPath } = await import("../../packages/intercom/broker/paths.js");
const { getJitiCliPath } = await import("../../packages/intercom/broker/spawn.js");
const { IntercomClient } = await import("../../packages/intercom/broker/client.js");
const { createMessageReader } = await import("../../packages/intercom/broker/framing.js");
const { RECIPIENT_RECEIPT_TIMEOUT_MS, SEND_RESPONSE_TIMEOUT_MS } = await import(
	"../../packages/intercom/retry-policy.js"
);

type Client = InstanceType<typeof IntercomClient>;
type Message = import("../../packages/intercom/types.js").Message;
type ReleasedChildReply = import("../../packages/intercom/broker/client.js").ReleasedChildReply;
const pendingAnswers = new Map<string, { resolve(message: Message): void; reject(error: Error): void }>();

const REAL_BROKER_TEST_TIMEOUT_MS = 60_000;
const STALLED_OWNER_TEST_TIMEOUT_MS = 30_000;
const WAIT = { timeout: 10_000, interval: 20 };
const BROKER_START_WAIT_MS = 90_000;
const BROKER_START_HOOK_TIMEOUT_MS = BROKER_START_WAIT_MS + 5_000;

let broker: ChildProcess | undefined;

async function connect(
	name: string,
	options: {
		ownerToken?: string;
		supervisor?: { capability: string; supervisorSessionId: string };
		returnAddress?: string;
		preferredSessionId?: string;
	} = {},
): Promise<Client> {
	const client = new IntercomClient(
		options.returnAddress ?? randomUUID(),
		options.preferredSessionId === undefined ? {} : { preferredSessionId: options.preferredSessionId },
	);
	await client.connect(
		{
			name,
			model: "test-model",
			cwd: repoRoot,
			pid: process.pid,
			status: "idle",
			startedAt: Date.now(),
			lastActivity: Date.now(),
			group: "default",
			groups: ["default"],
		},
		options.supervisor,
		options.ownerToken,
	);
	brokerFixture.onCleanup(() => client.disconnect().catch(() => undefined));
	return client;
}

function sessionIdOf(client: Client): string {
	const id = client.sessionId;
	assert.ok(id);
	return id;
}

function recordMessages(client: Client): Message[] {
	const received: Message[] = [];
	client.on("message", (_from: object, message: Message) => received.push(message));
	return received;
}

function recordReplies(owner: Client): ReleasedChildReply[] {
	const replies: ReleasedChildReply[] = [];
	owner.on("released_child_reply", (notice: ReleasedChildReply) => {
		replies.push(notice);
		const pending = pendingAnswers.get(notice.replyTo);
		if (pending !== undefined) {
			pendingAnswers.delete(notice.replyTo);
			pending.resolve(notice.message);
		}
		owner.acknowledgeReleasedChildReply(notice, pending !== undefined);
	});
	return replies;
}

function handoffAt(replies: readonly ReleasedChildReply[], index: number): ReleasedChildReply {
	const reply = replies[index];
	assert.ok(reply, `no reply was handed to the owner at ${index}`);
	return reply;
}

function outcome(promise: Promise<Message>): Promise<string> {
	return promise.then(
		(message) => `resolved:${message.content.text}`,
		(error: Error) => `rejected:${error.message}`,
	);
}

interface ReleasedAsk {
	readonly owner: Client;
	readonly childName: string;
	readonly childSessionId: string;
	readonly questionId: string;
	readonly wait: Promise<Message>;
	readonly call: AbortController;
}

async function waitUntilGone(observer: Client, childName: string): Promise<void> {
	await vi.waitFor(async () => {
		const sessions = await observer.listSessions();
		assert.equal(
			sessions.some((session) => session.name === childName),
			false,
		);
	}, WAIT);
}

async function releaseAsker(
	label: string,
	ask: (child: Client, questionId: string) => Promise<{ readonly delivered: boolean }>,
	replierOf: (owner: Client) => Promise<{ readonly sessionId: string; readonly received: Message[] }>,
	order: "disconnect-first" | "reserve-first",
	keepWait = true,
	sharedOwner?: Client,
): Promise<ReleasedAsk> {
	const childName = `subagent-asker-${label}`;
	const owner = sharedOwner ?? (await connect(`owner-${label}`, { ownerToken: randomUUID() }));
	const { capability, supervisorSessionId } = await owner.authorizeSupervisorChild(childName);
	const child = await connect(childName, { supervisor: { capability, supervisorSessionId } });
	const childSessionId = sessionIdOf(child);
	const replier = await replierOf(owner);
	const call = new AbortController();
	const questionId = randomUUID();
	const answer = Promise.withResolvers<Message>();
	void answer.promise.catch(() => undefined);
	if (keepWait) pendingAnswers.set(questionId, answer);
	else answer.reject(new Error("Session shutting down"));
	call.signal.addEventListener(
		"abort",
		() => {
			pendingAnswers.delete(questionId);
			answer.reject(new Error("Cancelled"));
		},
		{ once: true },
	);
	assert.equal((await ask(child, questionId)).delivered, true);
	await vi.waitFor(() => assert.ok(replier.received.some((message) => message.id === questionId)), WAIT);
	// The production owner persists the reply before acknowledging it; this broker fixture models that acknowledgement.
	if (order === "reserve-first") await owner.reserveReleasedChildren([{ childName, wake: true }]);
	await child.disconnect();
	await waitUntilGone(owner, childName);
	if (order === "disconnect-first") await owner.reserveReleasedChildren([{ childName, wake: true }]);
	return { owner, childName, childSessionId, questionId, wait: answer.promise, call };
}

function peerAsk(replierName: string) {
	return (child: Client, questionId: string) =>
		child.send(replierName, { messageId: questionId, text: "Which file holds the config?", expectsReply: true });
}

function peerReplier(name: string) {
	return async () => {
		const replier = await connect(name);
		return { sessionId: sessionIdOf(replier), received: recordMessages(replier), client: replier };
	};
}

function replyTo(replier: Client, released: ReleasedAsk, text: string) {
	return replier.send(released.childSessionId, {
		text,
		replyTo: released.questionId,
		requirePendingReply: true,
		expectedRecipientId: released.childSessionId,
	});
}

beforeAll(async () => {
	const extensionDir = join(repoRoot, "packages/intercom");
	broker = spawn(process.execPath, [getJitiCliPath(extensionDir), join(extensionDir, "broker/broker.ts")], {
		env: { ...process.env, ATOMIC_CODING_AGENT_DIR: brokerFixture.agentDir },
		stdio: "ignore",
	});
	brokerFixture.trackBroker(broker);
	await brokerFixture.holdSession(getBrokerSocketPath(process.platform, brokerFixture.agentDir), BROKER_START_WAIT_MS);
}, BROKER_START_HOOK_TIMEOUT_MS);
afterAll(() => brokerFixture.cleanup());

for (const order of ["disconnect-first", "reserve-first"] as const) {
	test(
		`a released child's ask is routed to its owner exactly once (${order}) (#4326)`,
		async () => {
			const replierName = `replier-${order}`;
			let replierClient: Client | undefined;
			const released = await releaseAsker(
				`ask-${order}`,
				peerAsk(replierName),
				async () => {
					const made = await peerReplier(replierName)();
					replierClient = made.client;
					return made;
				},
				order,
			);
			assert.ok(replierClient);
			const replies = recordReplies(released.owner);
			const first = await replyTo(replierClient, released, "src/config.ts");
			assert.equal(first.delivered, true, first.reason);
			// The replier heard `delivered` only once the answered question is on disk.
			const records = new DatabaseSync(join(brokerFixture.agentDir, "intercom", "delivered-messages.sqlite"), {
				readOnly: true,
			});
			try {
				const row = records
					.prepare("SELECT question_answered AS answered FROM delivered_messages WHERE message_id = ?")
					.get(released.questionId);
				assert.equal(Number(row?.answered), 1);
			} finally {
				records.close();
			}
			assert.equal(await outcome(released.wait), "resolved:src/config.ts");
			assert.equal(replies.length, 1);
			assert.deepEqual(
				{ childName: replies[0]?.childName, replyTo: replies[0]?.replyTo, text: replies[0]?.message.content.text },
				{ childName: released.childName, replyTo: released.questionId, text: "src/config.ts" },
			);
			assert.equal((await released.owner.brokerStatus())?.heldSends, 0, "the reply is not also held for the child");

			const second = await replyTo(replierClient, released, "a second answer");
			assert.equal(second.delivered, false);
			assert.equal(replies.length, 1, "a second reply never reaches the owner");
			assert.equal((await released.owner.brokerStatus())?.heldSends, 0);
		},
		REAL_BROKER_TEST_TIMEOUT_MS,
	);
}

test(
	"a supervisor decision waiting in a released child is answered by the supervisor through the same path (#4326)",
	async () => {
		const owners: Client[] = [];
		const released = await releaseAsker(
			"decision",
			(child, questionId) => {
				const supervisorSessionId = child.supervisorSessionId;
				assert.ok(supervisorSessionId);
				return child.sendToSupervisor(supervisorSessionId, {
					messageId: questionId,
					text: "Approve the schema change?",
					expectsReply: true,
				});
			},
			async (owner) => {
				owners.push(owner);
				return { sessionId: sessionIdOf(owner), received: recordMessages(owner) };
			},
			"disconnect-first",
		);
		assert.equal(owners[0], released.owner);
		const replies = recordReplies(released.owner);
		const answer = await replyTo(released.owner, released, "Approved.");
		assert.equal(answer.delivered, true, answer.reason);
		assert.equal(await outcome(released.wait), "resolved:Approved.");
		assert.equal(replies.length, 1);
	},
	REAL_BROKER_TEST_TIMEOUT_MS,
);

test(
	"a reply finds no route once the owner is gone or dropped the child, and is refused when no wait is left (#4326)",
	async () => {
		for (const ending of ["owner-gone", "dropped"] as const) {
			const replierName = `replier-${ending}`;
			let replierClient: Client | undefined;
			const released = await releaseAsker(
				ending,
				peerAsk(replierName),
				async () => {
					const made = await peerReplier(replierName)();
					replierClient = made.client;
					return made;
				},
				"reserve-first",
			);
			assert.ok(replierClient);
			const replies = recordReplies(released.owner);
			if (ending === "owner-gone") {
				await released.owner.disconnect();
				await waitUntilGone(replierClient, `owner-${ending}`);
			} else {
				await released.owner.dropReleasedChildren([released.childName]);
			}
			const refused = await replyTo(replierClient, released, "too late");
			assert.equal(refused.delivered, false, ending);
			assert.equal(replies.length, 0, ending);
			released.call.abort();
			assert.equal(await outcome(released.wait), "rejected:Cancelled", ending);
		}

		let replierClient: Client | undefined;
		const unwaited = await releaseAsker(
			"unwaited",
			peerAsk("replier-unwaited"),
			async () => {
				const made = await peerReplier("replier-unwaited")();
				replierClient = made.client;
				return made;
			},
			"disconnect-first",
			false,
		);
		assert.ok(replierClient);
		const replies = recordReplies(unwaited.owner);
		const refused = await replyTo(replierClient, unwaited, "nobody waits");
		assert.equal(refused.delivered, false);
		assert.match(refused.reason ?? "", /is released and no longer waiting for this reply/);
		assert.equal(replies.length, 1);
		assert.equal(await outcome(unwaited.wait), "rejected:Session shutting down");
		const retry = Promise.withResolvers<Message>();
		pendingAnswers.set(unwaited.questionId, retry);
		const accepted = await replyTo(replierClient, unwaited, "saved on retry");
		assert.equal(accepted.delivered, true, accepted.reason);
		assert.equal((await retry.promise).content.text, "saved on retry");
		assert.equal(replies.length, 2);
	},
	REAL_BROKER_TEST_TIMEOUT_MS,
);

test(
	"a reply handed to an owner that leaves before confirming it is reported uncertain, not delivered (#4326)",
	async () => {
		let replierClient: Client | undefined;
		const released = await releaseAsker(
			"unconfirmed",
			peerAsk("replier-unconfirmed"),
			async () => {
				const made = await peerReplier("replier-unconfirmed")();
				replierClient = made.client;
				return made;
			},
			"reserve-first",
		);
		assert.ok(replierClient);
		const handed: ReleasedChildReply[] = [];
		released.owner.on("released_child_reply", (notice: ReleasedChildReply) => handed.push(notice));
		const reply = replyTo(replierClient, released, "unconfirmed answer");
		await vi.waitFor(() => assert.equal(handed.length, 1), WAIT);
		await released.owner.disconnect();
		const result = await reply;
		assert.equal(result.delivered, false);
		assert.match(result.reason ?? "", /uncertain/);
		released.call.abort();
		assert.equal(await outcome(released.wait), "rejected:Cancelled");
	},
	REAL_BROKER_TEST_TIMEOUT_MS,
);

test(
	"two replies that carry one message id are never mixed up: the second is refused and the first still settles on its owner's confirmation (#4326)",
	async () => {
		const [first, second] = await Promise.all(
			(["conflict-a", "conflict-b"] as const).map(async (label) => {
				let replierClient: Client | undefined;
				const released = await releaseAsker(
					label,
					peerAsk(`replier-${label}`),
					async () => {
						const made = await peerReplier(`replier-${label}`)();
						replierClient = made.client;
						return made;
					},
					"reserve-first",
				);
				assert.ok(replierClient);
				return { released, replier: replierClient, handed: [] as ReleasedChildReply[] };
			}),
		);
		for (const side of [first, second]) {
			side.released.owner.on("released_child_reply", (notice: ReleasedChildReply) => side.handed.push(notice));
		}
		const sharedId = randomUUID();
		const answerOf = (side: typeof first, text: string, messageId: string) =>
			side.replier.send(side.released.childSessionId, {
				text,
				messageId,
				replyTo: side.released.questionId,
				requirePendingReply: true,
				expectedRecipientId: side.released.childSessionId,
			});

		const firstAnswer = answerOf(first, "for the first", sharedId);
		await vi.waitFor(() => assert.equal(first.handed.length, 1), WAIT);
		const refused = await answerOf(second, "for the second", sharedId);
		assert.equal(refused.delivered, false);
		assert.equal(refused.reasonCode, "message_id_conflict");
		assert.equal(second.handed.length, 0, "the refused reply never reaches its owner");

		first.released.owner.acknowledgeReleasedChildReply(handoffAt(first.handed, 0), true);
		const settled = await firstAnswer;
		assert.equal(settled.delivered, true, settled.reason);

		const retried = answerOf(second, "for the second, again", randomUUID());
		await vi.waitFor(() => assert.equal(second.handed.length, 1), WAIT);
		assert.equal(second.handed[0]?.message.content.text, "for the second, again", "the second route was kept");
		second.released.owner.acknowledgeReleasedChildReply(handoffAt(second.handed, 0), true);
		assert.equal((await retried).delivered, true);
		for (const side of [first, second]) side.released.call.abort();
	},
	REAL_BROKER_TEST_TIMEOUT_MS,
);

test(
	"a reply whose owner never confirms it is reported uncertain before the sender's own wait ends, and a late confirmation changes nothing (#4326)",
	async () => {
		let replierClient: Client | undefined;
		const released = await releaseAsker(
			"stalled",
			peerAsk("replier-stalled"),
			async () => {
				const made = await peerReplier("replier-stalled")();
				replierClient = made.client;
				return made;
			},
			"reserve-first",
		);
		assert.ok(replierClient);
		const handed: ReleasedChildReply[] = [];
		released.owner.on("released_child_reply", (notice: ReleasedChildReply) => handed.push(notice));
		const result = await replyTo(replierClient, released, "saved slowly");
		assert.equal(handed.length, 1);
		assert.equal(result.delivered, false);
		assert.match(result.reason ?? "", /uncertain/);
		assert.equal(released.owner.acknowledgeReleasedChildReply(handoffAt(handed, 0), true), true);
		assert.equal((await released.owner.brokerStatus())?.heldSends, 0, "a late confirmation leaves nothing behind");
		released.call.abort();
		assert.equal(await outcome(released.wait), "rejected:Cancelled");
	},
	STALLED_OWNER_TEST_TIMEOUT_MS,
);

test(
	"a reply handed to a released subagent's owner tells its sender the broker answers within the owner's confirmation wait, so a late answer still settles the call (#4326)",
	async () => {
		let replierClient: Client | undefined;
		const released = await releaseAsker(
			"held-answer",
			peerAsk("replier-held-answer"),
			async () => {
				const made = await peerReplier("replier-held-answer")();
				replierClient = made.client;
				return made;
			},
			"reserve-first",
		);
		assert.ok(replierClient);
		// What the broker writes to the replier's connection, as its client reads it.
		const frames: Array<Record<string, unknown>> = [];
		(replierClient as unknown as { socket: net.Socket }).socket.on(
			"data",
			createMessageReader(
				(message) => {
					if (typeof message === "object" && message !== null && !Array.isArray(message))
						frames.push(message as Record<string, unknown>);
				},
				() => undefined,
			),
		);
		const handed: ReleasedChildReply[] = [];
		released.owner.on("released_child_reply", (notice: ReleasedChildReply) => handed.push(notice));
		const messageId = randomUUID();
		const reply = replierClient.send(released.childSessionId, {
			text: "held answer",
			messageId,
			replyTo: released.questionId,
			requirePendingReply: true,
			expectedRecipientId: released.childSessionId,
		});
		await vi.waitFor(() => assert.equal(handed.length, 1), WAIT);
		// The owner has RECIPIENT_RECEIPT_TIMEOUT_MS to confirm, so the call waits that long, and more, for the broker's
		// answer rather than its own shorter deadline: a broker slowed past that deadline still settles it.
		await vi.waitFor(
			() =>
				assert.deepEqual(
					frames
						.filter((frame) => frame.type === "send_held" && frame.messageId === messageId)
						.map((frame) => frame.timeoutMs),
					[RECIPIENT_RECEIPT_TIMEOUT_MS],
				),
			WAIT,
		);
		assert.equal(released.owner.acknowledgeReleasedChildReply(handoffAt(handed, 0), true), true);
		const settled = await reply;
		assert.equal(settled.delivered, true, settled.reason);
		released.call.abort();
	},
	REAL_BROKER_TEST_TIMEOUT_MS,
);

// Windows can't stop a process and let it go on later.
test.skipIf(process.platform === "win32")(
	"a reply whose owner never confirms it is answered uncertain even when the broker is held up past the call's own deadline (#4326)",
	async () => {
		let replierClient: Client | undefined;
		const released = await releaseAsker(
			"held-up-broker",
			peerAsk("replier-held-up-broker"),
			async () => {
				const made = await peerReplier("replier-held-up-broker")();
				replierClient = made.client;
				return made;
			},
			"reserve-first",
		);
		assert.ok(replierClient);
		const brokerPid = broker?.pid;
		assert.ok(brokerPid !== undefined);
		const handed: ReleasedChildReply[] = [];
		released.owner.on("released_child_reply", (notice: ReleasedChildReply) => handed.push(notice));
		const sent = performance.now();
		// Observed from the start, so a call that fails while the broker is stopped is seen as failed, not as unhandled.
		const outcome = replierClient
			.send(released.childSessionId, {
				text: "never confirmed",
				replyTo: released.questionId,
				requirePendingReply: true,
				expectedRecipientId: released.childSessionId,
			})
			.then(
				(result) => ({ result }),
				(error: unknown) => ({ error }),
			);
		await vi.waitFor(() => assert.equal(handed.length, 1), WAIT);
		// A busy machine holds the broker up from before the owner's confirmation wait ends until after the call's own
		// deadline: the broker's "uncertain" comes only then.
		await sleep(Math.max(0, RECIPIENT_RECEIPT_TIMEOUT_MS - 2_000 - (performance.now() - sent)));
		const stoppedAt = performance.now() - sent;
		// The broker armed its confirmation timer after the reply was sent, so it can't have fired yet.
		assert.ok(stoppedAt < RECIPIENT_RECEIPT_TIMEOUT_MS - 500, `stopped ${Math.round(stoppedAt)} ms after the reply`);
		process.kill(brokerPid, "SIGSTOP");
		try {
			await sleep(Math.max(0, SEND_RESPONSE_TIMEOUT_MS + 1_000 - (performance.now() - sent)));
		} finally {
			process.kill(brokerPid, "SIGCONT");
		}
		assert.ok(performance.now() - sent > SEND_RESPONSE_TIMEOUT_MS, "held up past the call's own deadline");
		const settled = await outcome;
		assert.ok("result" in settled, `the call failed: ${"error" in settled ? String(settled.error) : ""}`);
		assert.equal(settled.result.delivered, false);
		assert.match(settled.result.reason ?? "", /uncertain/);
		released.call.abort();
	},
	STALLED_OWNER_TEST_TIMEOUT_MS,
);

test(
	"a late confirmation of a timed-out reply never confirms another reply that reuses its message id (#4326)",
	async () => {
		const owner = await connect("owner-reused-id", { ownerToken: randomUUID() });
		const released = async (label: string) => {
			let replierClient: Client | undefined;
			const asked = await releaseAsker(
				label,
				peerAsk(`replier-${label}`),
				async () => {
					const made = await peerReplier(`replier-${label}`)();
					replierClient = made.client;
					return made;
				},
				"reserve-first",
				true,
				owner,
			);
			assert.ok(replierClient);
			return { released: asked, replier: replierClient };
		};
		const first = await released("reused-a");
		const second = await released("reused-b");
		const handed: ReleasedChildReply[] = [];
		owner.on("released_child_reply", (notice: ReleasedChildReply) => handed.push(notice));
		const reusedId = randomUUID();
		const answerOf = (side: typeof first, text: string) =>
			side.replier.send(side.released.childSessionId, {
				text,
				messageId: reusedId,
				replyTo: side.released.questionId,
				requirePendingReply: true,
				expectedRecipientId: side.released.childSessionId,
			});

		const timedOut = await answerOf(first, "for the first");
		assert.equal(timedOut.delivered, false);
		assert.match(timedOut.reason ?? "", /uncertain/);

		let secondSettled = false;
		const secondAnswer = answerOf(second, "for the second");
		void secondAnswer.then(
			() => {
				secondSettled = true;
			},
			() => {
				secondSettled = true;
			},
		);
		await vi.waitFor(() => assert.equal(handed.length, 2), WAIT);
		assert.equal(handoffAt(handed, 1).message.content.text, "for the second");
		assert.notEqual(handoffAt(handed, 0).handoffId, handoffAt(handed, 1).handoffId);

		assert.equal(owner.acknowledgeReleasedChildReply(handoffAt(handed, 0), true), true);
		assert.equal(
			owner.acknowledgeReleasedChildReply({ ...handoffAt(handed, 1), handoffId: randomUUID() }, true),
			true,
		);
		await owner.brokerStatus();
		await new Promise((resolveWait) => setTimeout(resolveWait, 300));
		assert.equal(secondSettled, false, "the first reply's late confirmation did not confirm the second reply");

		assert.equal(owner.acknowledgeReleasedChildReply(handoffAt(handed, 1), true), true);
		const settled = await secondAnswer;
		assert.equal(settled.delivered, true, settled.reason);
		for (const side of [first, second]) side.released.call.abort();
	},
	STALLED_OWNER_TEST_TIMEOUT_MS,
);

test(
	"a reply whose sender disconnects before its owner confirms it keeps no handoff behind, and the sender can answer again after reconnecting (#4326)",
	async () => {
		const returnAddress = randomUUID();
		let replierClient: Client | undefined;
		const released = await releaseAsker(
			"sender-gone",
			peerAsk("replier-sender-gone"),
			async () => {
				replierClient = await connect("replier-sender-gone", { returnAddress });
				return { sessionId: sessionIdOf(replierClient), received: recordMessages(replierClient) };
			},
			"reserve-first",
		);
		assert.ok(replierClient);
		const replierSessionId = sessionIdOf(replierClient);
		const handed: ReleasedChildReply[] = [];
		released.owner.on("released_child_reply", (notice: ReleasedChildReply) => handed.push(notice));
		void replyTo(replierClient, released, "first try").catch(() => undefined);
		await vi.waitFor(() => assert.equal(handed.length, 1), WAIT);
		// The replier's session can be resumed (#4751): it is only away, so the ask waiting for it does not fail.
		await replierClient.disconnect({ resumable: true });
		await waitUntilGone(released.owner, "replier-sender-gone");
		released.owner.acknowledgeReleasedChildReply(handoffAt(handed, 0), true);

		const back = await connect("replier-sender-gone", { returnAddress, preferredSessionId: replierSessionId });
		assert.equal(sessionIdOf(back), replierSessionId);
		const retry = replyTo(back, released, "second try");
		await vi.waitFor(() => assert.equal(handed.length, 2), WAIT);
		assert.equal(handed[1]?.message.content.text, "second try");
		released.owner.acknowledgeReleasedChildReply(handoffAt(handed, 1), true);
		assert.equal((await retry).delivered, true);
		released.call.abort();
	},
	REAL_BROKER_TEST_TIMEOUT_MS,
);

test(
	"a reply to a released child's ask that no call waits for wakes the child and reaches it once as a message (#4751)",
	async () => {
		let replierClient: Client | undefined;
		const released = await releaseAsker(
			"async-ask",
			peerAsk("replier-async-ask"),
			async () => {
				const made = await peerReplier("replier-async-ask")();
				replierClient = made.client;
				return made;
			},
			"reserve-first",
			false,
		);
		assert.ok(replierClient);
		const handoffs: ReleasedChildReply[] = [];
		// The child's `ask` already returned, so its owner tells the broker to deliver the reply to the child itself.
		released.owner.on("released_child_reply", (notice: ReleasedChildReply) => {
			handoffs.push(notice);
			released.owner.acknowledgeReleasedChildReply(notice, false, true);
		});
		const wakes: string[] = [];
		released.owner.on("restoring_recipient_wake", (notice: { childName: string }) => wakes.push(notice.childName));

		const reply = replyTo(replierClient, released, "src/config.ts");
		await vi.waitFor(() => assert.deepEqual(wakes, [released.childName]), WAIT);
		// The owner wakes the child: it registers again under the owner's authorization and takes the held reply.
		const { capability, supervisorSessionId } = await released.owner.authorizeSupervisorChild(released.childName);
		const woken = new IntercomClient(randomUUID(), { preferredSessionId: released.childSessionId });
		const received = recordMessages(woken);
		await woken.connect(
			{
				name: released.childName,
				model: "test-model",
				cwd: repoRoot,
				pid: process.pid,
				status: "idle",
				startedAt: Date.now(),
				lastActivity: Date.now(),
				group: "default",
				groups: ["default"],
			},
			{ capability, supervisorSessionId },
		);
		brokerFixture.onCleanup(() => woken.disconnect().catch(() => undefined));
		const delivered = await reply;
		assert.equal(delivered.delivered, true, delivered.reason);
		await vi.waitFor(() => assert.equal(received.length, 1), WAIT);
		assert.deepEqual(
			{ replyTo: received[0]?.replyTo, text: received[0]?.content.text },
			{ replyTo: released.questionId, text: "src/config.ts" },
		);
		assert.equal(handoffs.length, 1);
		const again = await replyTo(replierClient, released, "a second answer");
		assert.equal(again.delivered, false, "the ask takes one reply");
		await sleep(200);
		assert.equal(received.length, 1, "the reply reaches the child exactly once");
	},
	REAL_BROKER_TEST_TIMEOUT_MS,
);

test(
	"a recipient that ends while a released child's ask waits for it fails that ask once, waking the child (#4751)",
	async () => {
		let replierClient: Client | undefined;
		const released = await releaseAsker(
			"recipient-ends",
			peerAsk("replier-recipient-ends"),
			async () => {
				const made = await peerReplier("replier-recipient-ends")();
				replierClient = made.client;
				return made;
			},
			"reserve-first",
			false,
		);
		assert.ok(replierClient);
		const handoffs: ReleasedChildReply[] = [];
		released.owner.on("released_child_reply", (notice: ReleasedChildReply) => {
			handoffs.push(notice);
			released.owner.acknowledgeReleasedChildReply(notice, false, true);
		});
		const wakes: string[] = [];
		released.owner.on("restoring_recipient_wake", (notice: { childName: string }) => wakes.push(notice.childName));

		// The recipient's session ends for good before it replies.
		await replierClient.disconnect();
		await vi.waitFor(() => assert.equal(handoffs.length, 1), WAIT);
		assert.equal(handoffs[0]?.replyTo, released.questionId);
		assert.match(handoffs[0]?.message.replyError ?? "", /ended before replying/);
		await vi.waitFor(() => assert.deepEqual(wakes, [released.childName]), WAIT);

		const { capability, supervisorSessionId } = await released.owner.authorizeSupervisorChild(released.childName);
		const woken = new IntercomClient(randomUUID(), { preferredSessionId: released.childSessionId });
		const received = recordMessages(woken);
		await woken.connect(
			{
				name: released.childName,
				model: "test-model",
				cwd: repoRoot,
				pid: process.pid,
				status: "idle",
				startedAt: Date.now(),
				lastActivity: Date.now(),
				group: "default",
				groups: ["default"],
			},
			{ capability, supervisorSessionId },
		);
		brokerFixture.onCleanup(() => woken.disconnect().catch(() => undefined));
		await vi.waitFor(() => assert.equal(received.length, 1), WAIT);
		assert.equal(received[0]?.replyTo, released.questionId);
		assert.match(received[0]?.replyError ?? "", /ended before replying/);
		await sleep(200);
		assert.equal(received.length, 1, "the failed ask reaches the child exactly once");
	},
	REAL_BROKER_TEST_TIMEOUT_MS,
);

test(
	"a released child's failed ask survives its owner leaving before saving the handoff, and reaches the child once (#4751)",
	async () => {
		let replierClient: Client | undefined;
		const ownerReturnAddress = randomUUID();
		const ownerToken = randomUUID();
		const owner = await connect("owner-failed-handoff", { ownerToken, returnAddress: ownerReturnAddress });
		const ownerId = sessionIdOf(owner);
		const released = await releaseAsker(
			"failed-handoff",
			peerAsk("replier-failed-handoff"),
			async () => {
				const made = await peerReplier("replier-failed-handoff")();
				replierClient = made.client;
				return made;
			},
			"reserve-first",
			false,
			owner,
		);
		assert.ok(replierClient);
		const handoffs: ReleasedChildReply[] = [];
		owner.on("released_child_reply", (notice: ReleasedChildReply) => handoffs.push(notice));
		// The recipient ends; the owner is handed the failed ask but leaves before it saves it.
		await replierClient.disconnect();
		await vi.waitFor(() => assert.equal(handoffs.length, 1), WAIT);
		await owner.disconnect({ resumable: true });

		// The owner is back under its id and reserves the child again: the child is woken for the kept failed ask.
		const back = await connect("owner-failed-handoff", {
			ownerToken,
			returnAddress: ownerReturnAddress,
			preferredSessionId: ownerId,
		});
		assert.equal(sessionIdOf(back), ownerId);
		const wakes: string[] = [];
		back.on("restoring_recipient_wake", (notice: { childName: string }) => wakes.push(notice.childName));
		await back.reserveReleasedChildren([{ childName: released.childName, wake: true }]);
		await vi.waitFor(() => assert.deepEqual(wakes, [released.childName]), WAIT);
		const { capability, supervisorSessionId } = await back.authorizeSupervisorChild(released.childName);
		const woken = new IntercomClient(randomUUID(), { preferredSessionId: released.childSessionId });
		const received = recordMessages(woken);
		await woken.connect(
			{
				name: released.childName,
				model: "test-model",
				cwd: repoRoot,
				pid: process.pid,
				status: "idle",
				startedAt: Date.now(),
				lastActivity: Date.now(),
				group: "default",
				groups: ["default"],
			},
			{ capability, supervisorSessionId },
		);
		brokerFixture.onCleanup(() => woken.disconnect().catch(() => undefined));
		await vi.waitFor(() => assert.equal(received.length, 1), WAIT);
		assert.equal(received[0]?.replyTo, released.questionId);
		assert.match(received[0]?.replyError ?? "", /ended before replying/);
		await sleep(200);
		assert.equal(received.length, 1, "the failed ask reaches the child exactly once");
	},
	REAL_BROKER_TEST_TIMEOUT_MS,
);
