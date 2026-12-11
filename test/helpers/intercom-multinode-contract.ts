import assert from "node:assert/strict";
import type {
	BrokerLeaseStore,
	BrokerMembershipSubject,
	ClaimedOutboxRow,
	HeldSend,
	HeldSendStore,
	IntercomDeliveryFrame,
	KnownSession,
	KnownSessionStore,
	Lease,
	LeaseSubject,
	OutboxClaim,
	OutboxEnqueueRequest,
	OutboxRow,
	OutboxStore,
	PendingAskStore,
	RecipientPresenceSubject,
	ReleasedAskStore,
	RestoringReservation,
	RestoringReservationRequest,
	RestoringReservationStore,
	SentMessageAuthority,
} from "../../packages/intercom/broker/multinode-state-store.js";
import { reservationKeyFor } from "../../packages/intercom/broker/multinode-state-store.js";
import type {
	WakeUpBus,
	WakeUpEvent,
	WakeUpHint,
	WakeUpListener,
	WakeUpSubscription,
} from "../../packages/intercom/broker/wake-up-bus.js";
import type { Message, SessionInfo } from "../../packages/intercom/types.js";
import { sleep } from "./runtime.js";

/**
 * Contract (conformance) suite for the multi-node seams in specs/2026-10-19-intercom-multi-node.md. Register it with
 * a fixture factory; every `connect()` must return another handle on the same shared state, standing in for a
 * broker on another host.
 */

export type MultiNodeConformanceRunner = (name: string, body: () => Promise<void>) => void;

export interface SharedStoreFixture<Store> {
	/** Another handle on the fixture's shared state, as a broker on another host would open. */
	connect(): Promise<Store>;
	close(): Promise<void>;
}

export type OpenSharedStoreFixture<Store> = () => Promise<SharedStoreFixture<Store>>;

export interface WakeUpBusFixture {
	/** Another connection to the fixture's shared bus. */
	connect(): Promise<WakeUpBus>;
	/** Drop this connection's transport once; the bus reconnects and reports a `reconnected` resync. */
	interrupt(bus: WakeUpBus): Promise<void>;
	close(): Promise<void>;
}

export type OpenWakeUpBusFixture = () => Promise<WakeUpBusFixture>;

export interface CrossNodeFixtures {
	readonly openOutbox: OpenSharedStoreFixture<OutboxStore>;
	readonly openPendingAsks: OpenSharedStoreFixture<PendingAskStore>;
	readonly openBus: OpenWakeUpBusFixture;
}

export interface CrossNodeHeldFixtures {
	readonly openReservations: OpenSharedStoreFixture<RestoringReservationStore>;
	readonly openHeldSends: OpenSharedStoreFixture<HeldSendStore>;
	readonly openOutbox: OpenSharedStoreFixture<OutboxStore>;
	readonly openBus: OpenWakeUpBusFixture;
}

/** Passed as `staleAfterMs` to treat a lease or claim of any realistic age as live. */
/** The id that names a lease subject: its recipient, broker or maintenance task. */
function subjectName(subject: LeaseSubject): string {
	if (subject.kind === "presence") return subject.targetIdentity;
	return subject.kind === "broker" ? subject.brokerId : subject.task;
}

const LIVE_MS = 3_600_000;
/** Passed as `staleAfterMs` to treat every lease or claim as expired. */
const EXPIRED_MS = -1;
/**
 * How long a published hint or a resync may take to reach a subscriber on a loaded machine. A reconnect needs two
 * polls and a reopen, and a test process starved of CPU can stall for several seconds between them. Below the
 * per-test timeout, so a missing event fails with this wait's message.
 */
const WAKE_UP_EVENT_LIMIT_MS = 20_000;
/** How long a closed subscription is watched for stray events. */
const CLOSED_SUBSCRIPTION_QUIET_MS = 100;
/** How long hints published at once may take to arrive, through the backup poll where no notification wakes it. */
const CONCURRENT_HINTS_BOUND_MS = 20_000;
/** Wait between taking a lease or claim and renewing it, so a renewal that leaves the age unchanged is observable. */
const RENEWAL_GAP_MS = 1_000;
/** Store-clock rounding allowed when a store age is compared with an interval the caller measured. */
const CLOCK_TOLERANCE_MS = 25;
/** Brokers that contend for one lease at once, standing in for brokers on several hosts. */
const CONCURRENT_BROKERS = 6;
/** How many times each contending broker takes the lease. */
const CONCURRENT_ROUNDS = 4;

const RECIPIENT = JSON.stringify(["return", "recipient-address", "team"]);
const SENDER_IDENTITY = JSON.stringify(["return", "sender-address", "team"]);
const OTHER_RECIPIENT = JSON.stringify(["session", "other-recipient"]);
const THIRD_RECIPIENT = JSON.stringify(["session", "third-recipient"]);

function sessionInfo(id: string, name: string): SessionInfo {
	return {
		id,
		name,
		cwd: "/work/ünï code ",
		model: "provider/model",
		pid: 4242,
		startedAt: 1_700_000_000_000,
		lastActivity: 1_700_000_000_500,
		status: "idle",
		groups: ["team", "Review Crew"],
		replyCapability: "live",
	};
}

const SENDER = sessionInfo("sender-session", "  sender\t");
const RECIPIENT_SESSION = sessionInfo("recipient-session", "recipient");

function frameFor(id: string, text: string, from: SessionInfo = SENDER): IntercomDeliveryFrame {
	return { type: "message", from, message: { id, timestamp: 1_700_000_001_000, content: { text } } };
}

/** Every optional field the recipient's card, reply routing and supervisor routing read. */
function richFrame(id: string): IntercomDeliveryFrame {
	const message: Message = {
		id,
		timestamp: 1_700_000_002_000,
		replyTo: "earlier-question",
		expectsReply: true,
		source: { subagentRunId: "run-7", subagentAgent: "worker", subagentIndex: 0 },
		content: {
			text: "  leading space\tand tab\n ünï 🚀 \u0000 nul and trailing  ",
			attachments: [
				{ type: "snippet", name: " notes.ts ", content: "const x = 1;\r\n", language: "ts" },
				{ type: "file", name: "empty.txt", content: "" },
			],
		},
	};
	return { type: "message", from: SENDER, message, channel: "supervisor" };
}

function request(frame: IntercomDeliveryFrame, overrides: Partial<OutboxEnqueueRequest> = {}): OutboxEnqueueRequest {
	return {
		targetIdentity: RECIPIENT,
		originBrokerId: "broker-a",
		digest: `digest:${frame.message.id}`,
		frame,
		...overrides,
	};
}

function expectStatus<Result extends { readonly status: string }, Status extends Result["status"]>(
	result: Result,
	status: Status,
): Extract<Result, { readonly status: Status }> {
	assert.equal(result.status, status, `expected ${status}, got ${JSON.stringify(result)}`);
	return result as Extract<Result, { readonly status: Status }>;
}

function assertPositiveSafeInteger(value: number, label: string): void {
	assert.ok(Number.isSafeInteger(value) && value > 0, `${label} must be a positive safe integer, got ${value}`);
}

function withShared<Store>(
	runner: MultiNodeConformanceRunner,
	name: string,
	open: OpenSharedStoreFixture<Store>,
): (label: string, body: (connect: () => Promise<Store>) => Promise<void>) => void {
	return (label, body) => {
		runner(`${name}: ${label}`, async () => {
			const fixture = await open();
			try {
				await body(() => fixture.connect());
			} finally {
				await fixture.close();
			}
		});
	};
}

function presence(targetIdentity: string, session: SessionInfo = RECIPIENT_SESSION): RecipientPresenceSubject {
	return { kind: "presence", targetIdentity, session };
}

function membership(brokerId: string): BrokerMembershipSubject {
	return { kind: "broker", brokerId, nodeId: ` host of ${brokerId} `, startedAt: 1_700_000_000_000 };
}

export function registerBrokerLeaseStoreConformance(
	runner: MultiNodeConformanceRunner,
	name: string,
	open: OpenSharedStoreFixture<BrokerLeaseStore>,
): void {
	const check = withShared(runner, `${name} leases`, open);
	const acquire = async (store: BrokerLeaseStore, holderId: string, subject: LeaseSubject = presence(RECIPIENT)) =>
		expectStatus(await store.acquire(subject, holderId, LIVE_MS), "acquired").lease;

	check("admits exactly one live holder per key across brokers", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const attempts = await Promise.all([
			a.acquire(presence(RECIPIENT), "broker-a", LIVE_MS),
			b.acquire(presence(RECIPIENT), "broker-b", LIVE_MS),
		]);
		const acquired = attempts.filter((attempt) => attempt.status === "acquired");
		const held = attempts.filter((attempt) => attempt.status === "held");
		assert.equal(acquired.length, 1);
		assert.equal(held.length, 1);
		const lease = expectStatus(acquired[0]!, "acquired").lease;
		assertPositiveSafeInteger(lease.fencingToken, "fencingToken");
		assert.deepEqual(lease.key, { kind: "presence", targetIdentity: RECIPIENT });
		assert.deepEqual(held[0], { status: "held", holderId: lease.holderId, fencingToken: lease.fencingToken });
		const loser = lease.holderId === "broker-a" ? b : a;
		assert.deepEqual(await loser.acquire(presence(RECIPIENT), "broker-c", LIVE_MS), held[0]);
	});

	check("takes over only after expiry, with a greater fencing token that fences the old holder", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const first = await acquire(a, "broker-a");
		const second = expectStatus(await b.acquire(presence(RECIPIENT), "broker-b", EXPIRED_MS), "acquired").lease;
		assert.equal(second.holderId, "broker-b");
		assert.ok(second.fencingToken > first.fencingToken);
		const fenced = { status: "stale", currentFencingToken: second.fencingToken };
		assert.deepEqual(await a.renew(first), fenced);
		assert.deepEqual(await a.renew(first, presence(RECIPIENT)), fenced);
		assert.deepEqual(await a.release(first), fenced);
		assert.deepEqual(await b.renew(second), { status: "renewed" });
		assert.equal(expectStatus(await a.read(first.key), "found").lease.holderId, "broker-b");
		assert.deepEqual(await a.acquire(presence(RECIPIENT), "broker-a", LIVE_MS), {
			status: "held",
			holderId: "broker-b",
			fencingToken: second.fencingToken,
		});
	});

	check(
		"keeps the maintenance lease apart from every presence and membership, one maintainer at a time",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			const maintenance = { kind: "maintenance", task: "retention" } as const;
			await acquire(a, "broker-a", membership("broker-a"));
			await acquire(b, "broker-b", presence(RECIPIENT));
			const first = await acquire(a, "broker-a", maintenance);
			assert.deepEqual(first.key, { kind: "maintenance", task: "retention" });
			assert.deepEqual(await b.acquire(maintenance, "broker-b", LIVE_MS), {
				status: "held",
				holderId: "broker-a",
				fencingToken: first.fencingToken,
			});
			const read = expectStatus(await b.read(first.key), "found").lease;
			assert.deepEqual(read, { ...first, subject: maintenance, ageMs: read.ageMs });
			// No listing of presences or memberships includes it.
			assert.deepEqual(
				(await b.listLive("presence", LIVE_MS)).map((lease) => subjectName(lease.subject)),
				[RECIPIENT],
			);
			assert.deepEqual(
				(await b.listLive("broker", LIVE_MS)).map((lease) => subjectName(lease.subject)),
				["broker-a"],
			);
			// The maintainer taking it again keeps it; once it is stale, another broker takes it over.
			assert.deepEqual(await a.acquire(maintenance, "broker-a", LIVE_MS), { status: "acquired", lease: first });
			const taken = expectStatus(await b.acquire(maintenance, "broker-b", EXPIRED_MS), "acquired").lease;
			assert.ok(taken.fencingToken > first.fencingToken);
			assert.equal((await a.acquire(maintenance, "broker-a", LIVE_MS)).status, "held");
			assert.deepEqual(await a.acquire({ kind: "maintenance", task: "" }, "broker-a", LIVE_MS), {
				status: "invalid",
				reason: "empty-task",
			});
		},
	);

	check("lets the holder renew and re-acquire an expired lease that nobody took over", async (connect) => {
		const a = await connect();
		const lease = await acquire(a, "broker-a");
		assert.deepEqual(await a.renew(lease), { status: "renewed" });
		const busy = presence(RECIPIENT, { ...RECIPIENT_SESSION, status: "thinking" });
		assert.deepEqual(await a.acquire(busy, "broker-a", EXPIRED_MS), { status: "acquired", lease });
		assert.deepEqual(expectStatus(await a.read(lease.key), "found").lease.subject, busy);
		const renamed = presence(RECIPIENT, { ...RECIPIENT_SESSION, name: "renamed" });
		assert.deepEqual(await a.renew(lease, renamed), { status: "renewed" });
		assert.deepEqual(expectStatus(await a.read(lease.key), "found").lease.subject, renamed);
	});

	check("resets the lease age when the holder renews or re-acquires it", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const lease = await acquire(a, "broker-a");
		const assertResetsAge = async (reset: () => Promise<void>) => {
			await sleep(RENEWAL_GAP_MS);
			const before = expectStatus(await b.read(lease.key), "found").lease.ageMs;
			assert.ok(
				before >= RENEWAL_GAP_MS - CLOCK_TOLERANCE_MS,
				`age ${before} ms did not grow over ${RENEWAL_GAP_MS} ms`,
			);
			const resetAt = Date.now();
			await reset();
			const after = expectStatus(await b.read(lease.key), "found").lease.ageMs;
			const sinceReset = Date.now() - resetAt + CLOCK_TOLERANCE_MS;
			assert.ok(after <= sinceReset, `age ${after} ms exceeds the ${sinceReset} ms since the reset`);
		};
		await assertResetsAge(async () => assert.deepEqual(await a.renew(lease), { status: "renewed" }));
		await assertResetsAge(async () =>
			assert.deepEqual(await a.acquire(presence(RECIPIENT), "broker-a", LIVE_MS), { status: "acquired", lease }),
		);
	});

	check("keeps fencing tokens increasing across release and refuses a non-holder", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const first = await acquire(a, "broker-a");
		const current = { status: "stale", currentFencingToken: first.fencingToken };
		assert.deepEqual(await b.release({ ...first, holderId: "broker-b" }), current);
		assert.deepEqual(await b.renew({ ...first, fencingToken: first.fencingToken + 1 }), current);
		assert.deepEqual(await a.release(first), { status: "released" });
		assert.deepEqual(await a.read(first.key), { status: "missing" });
		assert.deepEqual(await a.release(first), { status: "stale" });
		assert.deepEqual(await a.renew(first), { status: "stale" });
		const next = await acquire(b, "broker-b");
		assert.ok(next.fencingToken > first.fencingToken);
		assert.deepEqual(await a.renew(first), { status: "stale", currentFencingToken: next.fencingToken });
	});

	check("reads detached lease state with the subject verbatim", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const subject = presence(RECIPIENT, { ...RECIPIENT_SESSION, name: "  spaced\tname ünï 🚀 " });
		const snapshot = structuredClone(subject);
		const lease = expectStatus(await a.acquire(subject, "broker-a", LIVE_MS), "acquired").lease;
		Reflect.set(subject.session, "name", "mutated after acquire");
		const found = expectStatus(await b.read(lease.key), "found").lease;
		assert.ok(Number.isSafeInteger(found.ageMs) && found.ageMs >= 0);
		assert.deepEqual(found, { ...lease, subject: snapshot, ageMs: found.ageMs });
		Reflect.set(found, "holderId", "mutated after read");
		Reflect.set(found.subject, "kind", "broker");
		const again = expectStatus(await b.read(lease.key), "found").lease;
		assert.deepEqual(again, { ...lease, subject: snapshot, ageMs: again.ageMs });
	});

	check("lists live leases of one kind in first-acquisition order", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const second = await acquire(a, "broker-a", presence("target-2"));
		await acquire(b, "broker-b", presence("target-1"));
		await acquire(a, "broker-a", membership("broker-a"));
		const targets = async () => (await b.listLive("presence", LIVE_MS)).map((lease) => subjectName(lease.subject));
		assert.deepEqual(await targets(), ["target-2", "target-1"]);
		assert.deepEqual(
			(await b.listLive("broker", LIVE_MS)).map((lease) => lease.subject),
			[membership("broker-a")],
		);
		assert.deepEqual(await b.listLive("presence", EXPIRED_MS), []);
		await a.release(second);
		assert.deepEqual(await targets(), ["target-1"]);
		await acquire(a, "broker-c", presence("target-2"));
		assert.deepEqual(await targets(), ["target-2", "target-1"]);
	});

	check("lists the held leases of one kind at least an age old, and none younger (#6560)", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		assert.ok(a.listAged, "the store lists aged leases");
		const released = await acquire(a, "broker-a", presence("target-3"));
		await acquire(a, "broker-a", presence("target-2"));
		await acquire(b, "broker-b", presence("target-1"));
		await acquire(a, "broker-a", membership("broker-a"));
		await a.release(released);
		const aged = async (minAgeMs: number) =>
			(await b.listAged!("presence", minAgeMs)).map((lease) => subjectName(lease.subject));
		assert.deepEqual(await aged(LIVE_MS), [], "a lease younger than the age is not listed");
		assert.deepEqual(await aged(0), ["target-2", "target-1"]);
		assert.deepEqual(
			(await b.listAged!("broker", 0)).map((lease) => lease.subject),
			[membership("broker-a")],
		);
		const [first] = await b.listAged!("presence", 0);
		assert.deepEqual(first, { ...(await b.listLive("presence", LIVE_MS))[0], ageMs: first!.ageMs });
	});

	check(
		"lists the live presences a send's target may name, and none of a session it cannot name (#6560)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			assert.ok(b.listLiveFor, "the store lists the presences a target may name");
			const host = JSON.stringify(["return", "host-1", "team"]);
			const uuid = "6F1C2A3B-0000-4000-8000-000000000001";
			const released = await acquire(a, "broker-a", presence("released", sessionInfo("released-id", "Worker")));
			await acquire(a, "broker-a", presence(host, sessionInfo(uuid, "Worker")));
			await acquire(b, "broker-b", presence("accented", sessionInfo("accented-id", "Éclair")));
			await acquire(a, "broker-a", {
				...presence("aliased", sessionInfo("aliased-id", "aliased")),
				aliases: [{ id: "alias-id", owner: "witness" }],
			});
			await acquire(b, "broker-b", presence("nul", sessionInfo("nul-id", "nul\u0000name")));
			const bystander = await acquire(
				a,
				"broker-a",
				presence("bystander", sessionInfo("bystander-id", "bystander")),
			);
			await acquire(a, "broker-a", membership("broker-a"));
			await a.release(released);
			const named = async (target: string, staleAfterMs = LIVE_MS) =>
				(await b.listLiveFor!(target, staleAfterMs)).map((lease) => subjectName(lease.subject));
			// Each target's presences, in first-acquisition order; others a store cannot index exactly may come along.
			const assertNames = async (target: string, expected: readonly string[]) => {
				const listed = await named(target);
				assert.deepEqual(
					listed.filter((identity) => expected.includes(identity)),
					expected,
					`${JSON.stringify(target)} lists ${JSON.stringify(listed)}`,
				);
				for (const identity of ["bystander", "released", "broker-a"])
					if (!expected.includes(identity))
						assert.ok(!listed.includes(identity), `${JSON.stringify(target)} lists ${identity}`);
			};
			await assertNames(uuid, [host]);
			await assertNames("WORKER", [host]);
			await assertNames(" worker ", [host]);
			await assertNames("6f1c2a3b", [host]);
			await assertNames(" host-1 ", [host]);
			await assertNames("éclair", ["accented"]);
			await assertNames("alias-id", ["aliased"]);
			await assertNames("nul-id", ["nul"]);
			assert.ok((await named("NUL\u0000NAME")).includes("nul"), "a target with a NUL character finds its session");
			await assertNames("nobody", []);
			await assertNames("bystander", ["bystander"]);
			assert.deepEqual(await named("bystander", EXPIRED_MS), []);
			// A renewal that renames the session moves its presence to the new name.
			assert.deepEqual(await a.renew(bystander, presence("bystander", sessionInfo("bystander-id", "renamed"))), {
				status: "renewed",
			});
			await assertNames("Renamed", ["bystander"]);
			assert.ok(!(await named("bystander")).includes("bystander"));
		},
	);

	check(
		"takes, renews and finds presences whose strings end in half a surrogate pair, keeping them well formed (#6560)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			// An emoji cut in half, as a UTF-16 slice of a longer name leaves it.
			const half = "Fix the build \u{1F600}".slice(0, 15);
			const whole = half.toWellFormed();
			const address = JSON.stringify(["return", half, "team"]);
			const named = await acquire(a, "broker-a", presence("half-named", sessionInfo("half-id", half)));
			const plain = await acquire(a, "broker-a", presence("plain", sessionInfo("plain-id", "plain")));
			await acquire(b, "broker-b", presence(address, sessionInfo("host-id", "host")));
			await acquire(b, "broker-b", presence("bystander", sessionInfo("bystander-id", "bystander")));
			// One heartbeat renews both, the one whose status was cut too.
			const cut = { ...sessionInfo("plain-id", "plain"), status: half };
			const heartbeat = [{ lease: named }, { lease: plain, subject: presence("plain", cut) }];
			assert.deepEqual(
				a.renewMany === undefined
					? await Promise.all(heartbeat.map(({ lease, subject }) => a.renew(lease, subject)))
					: await a.renewMany(heartbeat),
				[{ status: "renewed" }, { status: "renewed" }],
			);
			const subjectOf = async (lease: Lease) =>
				expectStatus(await b.read(lease.key), "found").lease.subject as RecipientPresenceSubject;
			assert.equal((await subjectOf(named)).session.name, whole);
			assert.equal((await subjectOf(plain)).session.status, whole);
			assert.ok(b.listLiveFor, "the store lists the presences a target may name");
			const listed = async (target: string) =>
				(await b.listLiveFor!(target, LIVE_MS)).map((lease) => subjectName(lease.subject));
			for (const target of [half, whole]) {
				const found = await listed(target);
				assert.ok(found.includes("half-named"), `${JSON.stringify(target)} lists its name's presence`);
				assert.ok(found.includes(address), `${JSON.stringify(target)} lists its return address's presence`);
				assert.ok(!found.includes("bystander"), `${JSON.stringify(target)} lists another session`);
			}
		},
	);

	check(
		"retires every live lease of one holder at once, fencing it, and leaves other holders alone (#5038)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			const member = await acquire(a, "broker-a", membership("broker-a"));
			const hosted = await acquire(a, "broker-a");
			const other = await acquire(b, "broker-b", presence(OTHER_RECIPIENT));
			assert.equal(await b.retireHolder("broker-a"), 2);
			assert.deepEqual(await b.read(member.key), { status: "missing" });
			assert.deepEqual(await b.read(hosted.key), { status: "missing" });
			assert.equal(expectStatus(await b.read(other.key), "found").lease.holderId, "broker-b");
			const taken = await acquire(b, "broker-b");
			assert.ok(taken.fencingToken > hosted.fencingToken);
			assert.deepEqual(await a.renew(hosted), { status: "stale", currentFencingToken: taken.fencingToken });
			assert.equal(await b.retireHolder("broker-a"), 0);
			assert.equal(await b.retireHolder(""), 0);
			assert.equal(expectStatus(await b.read(other.key), "found").lease.holderId, "broker-b");
		},
	);

	check("rejects empty identifiers and a renewal subject for another key", async (connect) => {
		const a = await connect();
		const empty = (reason: string) => ({ status: "invalid", reason });
		assert.deepEqual(await a.acquire(presence(""), "broker-a", LIVE_MS), empty("empty-target-identity"));
		assert.deepEqual(await a.acquire(membership(""), "broker-a", LIVE_MS), empty("empty-broker-id"));
		assert.deepEqual(await a.acquire(presence(RECIPIENT), "", LIVE_MS), empty("empty-holder-id"));
		assert.deepEqual(await a.read({ kind: "presence", targetIdentity: "" }), empty("empty-target-identity"));
		assert.deepEqual(await a.read({ kind: "broker", brokerId: "" }), empty("empty-broker-id"));
		assert.deepEqual(await a.listLive("presence", LIVE_MS), []);
		const lease = await acquire(a, "broker-a");
		assert.deepEqual(await a.renew(lease, presence(OTHER_RECIPIENT)), empty("subject-key-mismatch"));
		assert.deepEqual(await a.renew({ ...lease, holderId: "" }), empty("empty-holder-id"));
		assert.deepEqual(
			await a.release({ ...lease, key: { kind: "presence", targetIdentity: "" } }),
			empty("empty-target-identity"),
		);
		assert.deepEqual(await a.read({ kind: "presence", targetIdentity: "never acquired" }), { status: "missing" });
		assert.deepEqual(await a.renew(lease), { status: "renewed" });
	});

	check(
		"lets many brokers acquire, renew and release one lease concurrently without two holders (#6560)",
		async (connect) => {
			const brokers = await Promise.all(Array.from({ length: CONCURRENT_BROKERS }, () => connect()));
			let holder: string | undefined;
			const tokens: number[] = [];
			await Promise.all(
				brokers.map(async (store, index) => {
					const holderId = `broker-${index}`;
					for (let taken = 0; taken < CONCURRENT_ROUNDS; ) {
						const attempt = await store.acquire(presence(RECIPIENT), holderId, LIVE_MS);
						if (attempt.status !== "acquired") {
							expectStatus(attempt, "held");
							await sleep(1);
							continue;
						}
						// The lease was free until this acquisition committed, and its holder gives it up only below.
						assert.equal(holder, undefined, `${holderId} acquired the lease ${holder} holds`);
						holder = holderId;
						tokens.push(attempt.lease.fencingToken);
						assert.deepEqual(await store.renew(attempt.lease, presence(RECIPIENT)), { status: "renewed" });
						holder = undefined;
						assert.deepEqual(await store.release(attempt.lease), { status: "released" });
						taken++;
					}
				}),
			);
			assert.equal(tokens.length, CONCURRENT_BROKERS * CONCURRENT_ROUNDS);
			for (let i = 1; i < tokens.length; i++)
				assert.ok(tokens[i]! > tokens[i - 1]!, `fencing token ${tokens[i]} after ${tokens[i - 1]}`);
		},
	);

	check("hands a stale lease to one taker at a time and fences every earlier holder (#6560)", async (connect) => {
		const brokers = await Promise.all(Array.from({ length: CONCURRENT_BROKERS }, () => connect()));
		const taken = (
			await Promise.all(
				brokers.flatMap((store, index) =>
					Array.from({ length: CONCURRENT_ROUNDS }, async (_, round) => {
						// Every lease counts as stale, so each attempt takes it over from whoever holds it.
						const attempt = await store.acquire(presence(RECIPIENT), `broker-${index}-${round}`, EXPIRED_MS);
						const lease = expectStatus(attempt, "acquired").lease;
						// Its renewal races the takeovers after it: renewed while it still holds the lease, stale once it does not.
						const renewed = await store.renew(lease);
						if (renewed.status !== "renewed") expectStatus(renewed, "stale");
						return { store, lease };
					}),
				),
			)
		).sort((a, b) => a.lease.fencingToken - b.lease.fencingToken);
		const tokens = taken.map(({ lease }) => lease.fencingToken);
		assert.equal(new Set(tokens).size, tokens.length, `two takeovers got one fencing token: ${tokens.join(", ")}`);
		const last = taken.at(-1)!;
		assert.equal(expectStatus(await brokers[0]!.read(last.lease.key), "found").lease.holderId, last.lease.holderId);
		const fenced = { status: "stale", currentFencingToken: last.lease.fencingToken };
		for (const { store, lease } of taken.slice(0, -1)) assert.deepEqual(await store.renew(lease), fenced);
		assert.deepEqual(await last.store.renew(last.lease), { status: "renewed" });
	});

	check("renews with a structurally equal lease key whose properties come in another order", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const presenceLease = await acquire(a, "broker-a");
		const reorderedPresence = { ...presenceLease, key: { targetIdentity: RECIPIENT, kind: "presence" as const } };
		assert.deepEqual(await b.renew(reorderedPresence, presence(RECIPIENT)), { status: "renewed" });
		const memberLease = await acquire(a, "broker-a", membership("broker-a"));
		const reorderedMember = { ...memberLease, key: { brokerId: "broker-a", kind: "broker" as const } };
		assert.deepEqual(await b.renew(reorderedMember, membership("broker-a")), { status: "renewed" });
	});

	check(
		"renews leases together with renewMany, fencing swapped tokens and matching renew in input order (#6714)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			if (a.renewMany === undefined || b.renewMany === undefined) return;
			assert.deepEqual(await a.renewMany([]), []);
			const member = await acquire(a, "broker-a", membership("broker-a"));
			const p1Subject = presence("batch-p1", sessionInfo("p1-id", "p1-orig"));
			const p1 = await acquire(a, "broker-a", p1Subject);
			// Release and re-acquire p2 so its fencing token differs from p1's.
			const p2Subject = presence("batch-p2", sessionInfo("p2-id", "p2-orig"));
			const p2First = await acquire(a, "broker-a", p2Subject);
			expectStatus(await a.release(p2First), "released");
			const p2 = await acquire(a, "broker-a", p2Subject);
			assert.notEqual(p1.fencingToken, p2.fencingToken);
			// p3 is stolen by broker-b; p4 is released; p5 is never acquired.
			const p3Old = await acquire(a, "broker-a", presence("batch-p3", sessionInfo("p3-id", "p3-old")));
			const p3Subject = presence("batch-p3", sessionInfo("p3-id", "p3-new"));
			const p3Taken = expectStatus(await b.acquire(p3Subject, "broker-b", EXPIRED_MS), "acquired").lease;
			const p4 = await acquire(a, "broker-a", presence("batch-p4", sessionInfo("p4-id", "p4")));
			expectStatus(await a.release(p4), "released");
			const p5: Lease = {
				key: { kind: "presence", targetIdentity: "batch-p5-missing" },
				holderId: "broker-a",
				fencingToken: 1,
			};

			// Swapped fencing tokens between p1 and p2 must renew neither and must not overwrite either subject.
			const swapped = await a.renewMany([
				{
					lease: { ...p1, fencingToken: p2.fencingToken },
					subject: presence("batch-p1", sessionInfo("p1-id", "swapped-1")),
				},
				{
					lease: { ...p2, fencingToken: p1.fencingToken },
					subject: presence("batch-p2", sessionInfo("p2-id", "swapped-2")),
				},
			]);
			assert.deepEqual(swapped, [
				{ status: "stale", currentFencingToken: p1.fencingToken },
				{ status: "stale", currentFencingToken: p2.fencingToken },
			]);
			assert.deepEqual(expectStatus(await b.read(p1.key), "found").lease.subject, p1Subject);
			assert.deepEqual(expectStatus(await b.read(p2.key), "found").lease.subject, p2Subject);

			// Mixed batch in non-sorted order: owned, stolen, released, missing, duplicates (same & differing
			// holder/token with mixed subject/no-subject), non-integer token, and invalid entries.
			const p1Updated = presence("batch-p1", sessionInfo("p1-id", "p1-updated"));
			const p2FirstUpdate = presence("batch-p2", sessionInfo("p2-id", "p2-step-1"));
			const p2SecondUpdate = presence("batch-p2", sessionInfo("p2-id", "p2-step-2"));
			const mixed = await a.renewMany([
				{ lease: p5 },
				{ lease: p2, subject: p2FirstUpdate },
				{ lease: p3Old, subject: presence("batch-p3", sessionInfo("p3-id", "stolen-overwrite")) },
				{ lease: p1, subject: p1Updated },
				{ lease: p1 },
				{
					lease: { ...p1, holderId: "broker-intruder" },
					subject: presence("batch-p1", sessionInfo("p1-id", "intruder-overwrite")),
				},
				{ lease: p4 },
				{ lease: { ...p2, fencingToken: 1.5 } },
				{ lease: member },
				{ lease: { ...member, holderId: "" } },
				{ lease: member, subject: p1Updated },
				{ lease: p2, subject: p2SecondUpdate },
			]);
			assert.deepEqual(mixed, [
				{ status: "stale" },
				{ status: "renewed" },
				{ status: "stale", currentFencingToken: p3Taken.fencingToken },
				{ status: "renewed" },
				{ status: "renewed" },
				{ status: "stale", currentFencingToken: p1.fencingToken },
				{ status: "stale" },
				{ status: "stale", currentFencingToken: p2.fencingToken },
				{ status: "renewed" },
				{ status: "invalid", reason: "empty-holder-id" },
				{ status: "invalid", reason: "subject-key-mismatch" },
				{ status: "renewed" },
			]);
			assert.deepEqual(expectStatus(await b.read(p1.key), "found").lease.subject, p1Updated);
			assert.deepEqual(expectStatus(await b.read(p2.key), "found").lease.subject, p2SecondUpdate);
			assert.deepEqual(expectStatus(await b.read(p3Taken.key), "found").lease.subject, p3Subject);
			assert.deepEqual(expectStatus(await b.read(member.key), "found").lease.subject, membership("broker-a"));

			// Age reset applies only to owned leases, never to a lost lease in the same batch.
			await sleep(RENEWAL_GAP_MS);
			const p1Before = expectStatus(await b.read(p1.key), "found").lease.ageMs;
			const p3Before = expectStatus(await b.read(p3Taken.key), "found").lease.ageMs;
			assert.ok(p1Before >= RENEWAL_GAP_MS - CLOCK_TOLERANCE_MS);
			assert.ok(p3Before >= RENEWAL_GAP_MS - CLOCK_TOLERANCE_MS);
			const renewStarted = Date.now();
			assert.deepEqual(await a.renewMany([{ lease: p1 }, { lease: p3Old }]), [
				{ status: "renewed" },
				{ status: "stale", currentFencingToken: p3Taken.fencingToken },
			]);
			const p1After = expectStatus(await b.read(p1.key), "found").lease.ageMs;
			const p3After = expectStatus(await b.read(p3Taken.key), "found").lease.ageMs;
			assert.ok(p1After <= Date.now() - renewStarted + CLOCK_TOLERANCE_MS, `owned lease age ${p1After}`);
			assert.ok(p3After >= p3Before - CLOCK_TOLERANCE_MS, `lost lease age ${p3After} reset from ${p3Before}`);

			// Overlapping batches in opposite input orders lock in (kind, key) order without deadlocking.
			const rounds = await Promise.all([
				a.renewMany([{ lease: p2 }, { lease: p1 }, { lease: member }]),
				b.renewMany([{ lease: member }, { lease: p1 }, { lease: p2 }]),
				a.renewMany([{ lease: p1 }, { lease: member }, { lease: p2 }]),
				b.renewMany([{ lease: p2 }, { lease: member }, { lease: p1 }]),
			]);
			for (const round of rounds)
				assert.deepEqual(round, [{ status: "renewed" }, { status: "renewed" }, { status: "renewed" }]);
		},
	);
}

export function registerOutboxStoreConformance(
	runner: MultiNodeConformanceRunner,
	name: string,
	open: OpenSharedStoreFixture<OutboxStore>,
): void {
	const check = withShared(runner, `${name} outbox`, open);
	const insert = async (
		store: OutboxStore,
		frame: IntercomDeliveryFrame,
		overrides: Partial<OutboxEnqueueRequest> = {},
	) => expectStatus(await store.enqueue(request(frame, overrides)), "inserted").row;
	const claimAll = async (
		store: OutboxStore,
		claimantId: string,
		staleAfterMs = LIVE_MS,
		targetIdentity = RECIPIENT,
	) => expectStatus(await store.claim({ claimantId, targetIdentity, staleAfterMs }), "claimed").rows;
	const ids = (rows: ReadonlyArray<ClaimedOutboxRow | OutboxRow>) =>
		rows.map((entry) => ("claim" in entry ? entry.row.messageId : entry.messageId));

	check(
		"renews claims together, each answered as renewClaim answers it, in the order given (#6560)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			if (a.renewClaims === undefined) return;
			for (const id of ["r1", "r2", "r3", "r4", "r5"]) await insert(a, frameFor(id, id));
			await insert(a, frameFor("o1", "other"), { targetIdentity: OTHER_RECIPIENT });
			const [r1, r2, r3, r4, r5] = await claimAll(a, "broker-a");
			const [o1] = await claimAll(b, "broker-b", LIVE_MS, OTHER_RECIPIENT);
			expectStatus(await b.markDelivered(r2!.claim), "delivered");
			expectStatus(await b.releaseClaim(r3!.claim), "released");
			const answers = await b.renewClaims!([
				r4!.claim,
				r2!.claim,
				{ ...r5!.claim, token: "not-its-token" },
				r3!.claim,
				{ messageId: "missing", claimantId: "broker-a", token: "t", attempt: 1 },
				o1!.claim,
				{ ...r1!.claim, messageId: "" },
				r1!.claim,
			]);
			assert.deepEqual(
				answers.map((answer) => answer.status),
				["renewed", "settled", "stale", "stale", "unknown", "renewed", "invalid", "renewed"],
			);
			// Renewed claims are still the claims: a renewal of one again, alone, finds it current.
			assert.equal((await a.renewClaim(r4!.claim)).status, "renewed");
			assert.equal((await a.renewClaim(o1!.claim)).status, "renewed");
		},
	);

	check(
		"renewClaims matches each claim as a whole triple and never renews swapped tokens (#6712)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			if (a.renewClaims === undefined) return;
			for (const id of ["s1", "s2", "s3"]) await insert(a, frameFor(id, id));
			await insert(a, frameFor("so1", "other"), { targetIdentity: OTHER_RECIPIENT });
			const [s1, s2, s3] = await claimAll(a, "broker-a");
			const [so1] = await claimAll(b, "broker-b", LIVE_MS, OTHER_RECIPIENT);
			const swapped = [
				{ ...s1!.claim, token: s2!.claim.token },
				{ ...s2!.claim, token: s1!.claim.token },
			];
			assert.deepEqual(
				(await b.renewClaims!(swapped)).map((answer) => answer.status),
				["stale", "stale"],
			);
			assert.deepEqual(
				(await b.renewClaims!([s3!.claim, ...swapped, so1!.claim])).map((answer) => answer.status),
				["renewed", "stale", "stale", "renewed"],
			);
			// Duplicate entries for the same row: the matching triple renews and the mismatched one reports stale.
			assert.deepEqual(
				(await b.renewClaims!([s3!.claim, { ...s3!.claim, token: "wrong" }])).map((answer) => answer.status),
				["renewed", "stale"],
			);
			// Swapped tokens must not refresh claim_renewed_at: after sleeping past RENEWAL_GAP_MS/2, another broker takes over.
			await sleep(RENEWAL_GAP_MS);
			assert.deepEqual(
				(await b.renewClaims!(swapped)).map((answer) => answer.status),
				["stale", "stale"],
			);
			expectStatus(await a.markDelivered(s3!.claim), "delivered");
			assert.deepEqual(ids(await claimAll(b, "broker-b", RENEWAL_GAP_MS / 2)), ["s1", "s2"]);
			assert.deepEqual(await b.renewClaims!([]), []);
			assert.deepEqual(
				(
					await b.renewClaims!([
						{ ...so1!.claim, messageId: "" },
						{ ...so1!.claim, claimantId: "" },
					])
				).map((answer) => answer.status),
				["invalid", "invalid"],
			);
		},
	);

	check(
		"names, in one read, the recipients that have queued or claimed rows and no other (#6560)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			if (a.withUndelivered === undefined) return;
			assert.deepEqual([...(await a.withUndelivered([]))], []);
			await insert(a, frameFor("queued", "one"));
			await insert(a, frameFor("claimed", "two"), { targetIdentity: OTHER_RECIPIENT });
			await insert(a, frameFor("settled", "three"), { targetIdentity: "settled-recipient" });
			const [claimed] = await claimAll(b, "broker-b", LIVE_MS, OTHER_RECIPIENT);
			assert.equal(claimed?.row.messageId, "claimed");
			const [settling] = await claimAll(b, "broker-b", LIVE_MS, "settled-recipient");
			assert.equal(expectStatus(await b.markDelivered(settling!.claim), "delivered").row.state, "delivered");
			const found = await b.withUndelivered!([
				RECIPIENT,
				OTHER_RECIPIENT,
				"settled-recipient",
				"nobody",
				'it\'s "quoted"',
			]);
			assert.deepEqual([...found].sort(), [RECIPIENT, OTHER_RECIPIENT].sort());
		},
	);

	check(
		"releases claims together with mixed answers, pair matching, duplicates, and unwritten attempt counting (#6713)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			if (a.releaseClaims === undefined) return;
			assert.deepEqual(await a.releaseClaims([]), []);
			assert.deepEqual(
				await a.releaseClaims([
					{ messageId: "", claimantId: "broker-a", token: "t", attempt: 1 },
					{ messageId: "m", claimantId: "", token: "t", attempt: 1 },
				]),
				[
					{ status: "invalid", reason: "empty-message-id" },
					{ status: "invalid", reason: "empty-claimant-id" },
				],
			);

			for (const id of ["c1", "c2", "c3", "c4", "c5", "c6", "c7"]) await insert(a, frameFor(id, id));
			await insert(a, frameFor("o1", "other"), { targetIdentity: OTHER_RECIPIENT });
			const [c1, c2, c3, c4, c5, c6, c7] = await claimAll(a, "broker-a");
			const [o1] = await claimAll(b, "broker-b", LIVE_MS, OTHER_RECIPIENT);
			expectStatus(await b.markDelivered(c2!.claim), "delivered");
			expectStatus(await b.markFailed(c3!.claim, "refused"), "failed");
			expectStatus(await b.releaseClaim(c4!.claim), "released");

			// Swapped tokens across two valid rows must never match or modify either row (including claim_attempts).
			const swapped = await b.releaseClaims!(
				[
					{ ...c5!.claim, token: c6!.claim.token },
					{ ...c6!.claim, token: c5!.claim.token },
				],
				{ unwritten: true },
			);
			assert.deepEqual(swapped, [{ status: "stale" }, { status: "stale" }]);
			assert.equal(expectStatus(await a.read("c5"), "found").row.state, "claimed");
			assert.equal(expectStatus(await a.read("c5"), "found").row.claimAttempts, 1);
			assert.equal(expectStatus(await a.read("c6"), "found").row.state, "claimed");
			assert.equal(expectStatus(await a.read("c6"), "found").row.claimAttempts, 1);

			// Mixed batch in arbitrary order: valid (two claimants), delivered, failed, wrong token, wrong claimant,
			// already released, missing, invalid, duplicate identical claim, and wrong-then-valid on same messageId.
			const answers = await b.releaseClaims!([
				c5!.claim,
				c2!.claim,
				c3!.claim,
				{ ...c6!.claim, token: "not-its-token" },
				{ ...c6!.claim, claimantId: "broker-other" },
				c4!.claim,
				{ messageId: "missing", claimantId: "broker-a", token: "t", attempt: 1 },
				o1!.claim,
				{ ...c1!.claim, messageId: "" },
				{ ...c1!.claim, claimantId: "" },
				c1!.claim,
				c1!.claim,
				{ ...c7!.claim, token: "wrong-before-right" },
				c7!.claim,
			]);
			assert.deepEqual(
				answers.map((answer) => answer.status),
				[
					"released",
					"settled",
					"settled",
					"stale",
					"stale",
					"stale",
					"unknown",
					"released",
					"invalid",
					"invalid",
					"released",
					"stale",
					"stale",
					"released",
				],
			);
			assert.equal(expectStatus(answers[1]!, "settled").row.state, "delivered");
			assert.equal(expectStatus(answers[2]!, "settled").row.state, "failed");
			assert.equal(expectStatus(answers[2]!, "settled").row.failureReason, "refused");
			// Written releases return rows to queued and keep claimAttempts = 1.
			for (const id of ["c1", "c5", "c7", "o1"]) {
				const row = expectStatus(await a.read(id), "found").row;
				assert.equal(row.state, "queued");
				assert.equal(row.claimAttempts, 1);
			}
			// Untouched c6 is still claimed by broker-a.
			assert.equal(expectStatus(await a.read("c6"), "found").row.state, "claimed");
			assert.equal((await a.renewClaim(c6!.claim)).status, "renewed");

			// Unwritten batch release decrements claimAttempts with floor 0 and never decrements non-matching claims.
			await insert(a, frameFor("u1", "unwritten-1"));
			await insert(a, frameFor("u2", "unwritten-2"));
			// Release c6 written first so broker-b can claim the recipient's queued rows cleanly.
			assert.deepEqual(await a.releaseClaim(c6!.claim), { status: "released" });
			const claimed = await claimAll(b, "broker-b");
			const byId = new Map(claimed.map((entry) => [entry.row.messageId, entry]));
			const u1 = byId.get("u1")!;
			const u2 = byId.get("u2")!;
			const c1Again = byId.get("c1")!;
			assert.equal(u1.row.claimAttempts, 1);
			assert.equal(u2.row.claimAttempts, 1);
			assert.equal(c1Again.row.claimAttempts, 2);

			const unwrittenAnswers = await a.releaseClaims!(
				[u1.claim, u1.claim, { ...u2.claim, token: "wrong" }, c1Again.claim],
				{ unwritten: true },
			);
			assert.deepEqual(unwrittenAnswers, [
				{ status: "released" },
				{ status: "stale" },
				{ status: "stale" },
				{ status: "released" },
			]);
			assert.equal(expectStatus(await b.read("u1"), "found").row.state, "queued");
			assert.equal(expectStatus(await b.read("u1"), "found").row.claimAttempts, 0);
			assert.equal(expectStatus(await b.read("u2"), "found").row.state, "claimed");
			assert.equal(expectStatus(await b.read("u2"), "found").row.claimAttempts, 1);
			assert.equal(expectStatus(await b.read("c1"), "found").row.state, "queued");
			assert.equal(expectStatus(await b.read("c1"), "found").row.claimAttempts, 1);
		},
	);

	check(
		"settles concurrent markDelivered calls in call order with repeated ids, mixed outcomes, and special characters (#6716)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			const specialId = 'quote"\\$0\n\t';
			const numericId = "123";
			for (const id of ["d1", "d2", "d3", "d4", "d5", specialId, numericId]) await insert(a, frameFor(id, id));
			await insert(a, frameFor("do1", "other"), { targetIdentity: OTHER_RECIPIENT });
			const claimed = await claimAll(a, "broker-a");
			assert.equal(claimed.length, 7);
			const [d1, d2, d3, d4, d5, dw1, dw2] = claimed;
			const [do1] = await claimAll(a, 'broker"\\$0', LIVE_MS, OTHER_RECIPIENT);
			assert.ok(d1 && d2 && d3 && d4 && d5 && dw1 && dw2 && do1);
			expectStatus(await a.markFailed(d3.claim, "refused"), "failed");

			const calls: readonly OutboxClaim[] = [
				d1.claim,
				{ ...d1.claim, token: "wrong-token" },
				d1.claim,
				{ ...d2.claim, token: "wrong-token" },
				d2.claim,
				d3.claim,
				{ ...d1.claim, claimantId: "other-broker" },
				{ ...d1.claim, messageId: "never-queued" },
				{ ...d4.claim, token: d5.claim.token },
				{ ...d5.claim, token: d4.claim.token },
				dw1.claim,
				dw2.claim,
				do1.claim,
			];
			const resolvedOrder: number[] = [];
			const results = await Promise.all(
				calls.map((entry, index) =>
					a.markDelivered(entry).then((result) => {
						resolvedOrder.push(index);
						return result;
					}),
				),
			);
			const summarize = (result: Awaited<ReturnType<OutboxStore["markDelivered"]>>) =>
				"row" in result ? `${result.status} ${result.row.messageId} ${result.row.state}` : result.status;
			assert.deepEqual(results.map(summarize), [
				"delivered d1 delivered",
				"settled d1 delivered",
				"settled d1 delivered",
				"stale",
				"delivered d2 delivered",
				"settled d3 failed",
				"settled d1 delivered",
				"unknown",
				"stale",
				"stale",
				`delivered ${specialId} delivered`,
				`delivered ${numericId} delivered`,
				"delivered do1 delivered",
			]);
			assert.deepEqual(
				resolvedOrder,
				calls.map((_, index) => index),
			);

			assert.deepEqual(await a.markDelivered({ ...d4.claim, messageId: "" }), {
				status: "invalid",
				reason: "empty-message-id",
			});
			assert.deepEqual(await a.markDelivered({ ...d4.claim, claimantId: "" }), {
				status: "invalid",
				reason: "empty-claimant-id",
			});

			for (const id of ["d1", "d2", specialId, numericId, "do1"])
				assert.equal(expectStatus(await b.read(id), "found").row.state, "delivered");
			assert.equal(expectStatus(await b.read("d3"), "found").row.state, "failed");
			for (const id of ["d4", "d5"]) assert.equal(expectStatus(await b.read(id), "found").row.state, "claimed");

			assert.deepEqual((await Promise.all([a.markDelivered(d4.claim), a.markDelivered(d5.claim)])).map(summarize), [
				"delivered d4 delivered",
				"delivered d5 delivered",
			]);
		},
	);

	check("writes one row per message id and reports duplicates and conflicts", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const frame = frameFor("m1", "hello");
		const row = await insert(a, frame);
		assertPositiveSafeInteger(row.sequence, "sequence");
		assert.deepEqual(row, {
			sequence: row.sequence,
			messageId: "m1",
			targetIdentity: RECIPIENT,
			originBrokerId: "broker-a",
			digest: "digest:m1",
			frame,
			state: "queued",
			claimAttempts: 0,
		});
		assert.deepEqual(await b.enqueue(request(frame)), { status: "duplicate", row });
		assert.deepEqual(await b.enqueue(request(frame, { originBrokerId: "broker-b" })), { status: "duplicate", row });
		assert.deepEqual(await b.enqueue(request(frame, { targetIdentity: OTHER_RECIPIENT })), {
			status: "duplicate",
			row,
		});
		assert.deepEqual(await b.enqueue(request(frame, { digest: "other digest" })), {
			status: "conflict",
			messageId: "m1",
		});
		assert.deepEqual(await b.enqueue(request(frame, { targetIdentity: OTHER_RECIPIENT, digest: "other digest" })), {
			status: "conflict",
			messageId: "m1",
		});
		assert.deepEqual(expectStatus(await b.listUndelivered(OTHER_RECIPIENT), "listed").rows, []);
		const racing = await Promise.all([
			a.enqueue(request(frameFor("m2", "race"))),
			b.enqueue(request(frameFor("m2", "race"))),
		]);
		assert.deepEqual(racing.map((result) => result.status).sort(), ["duplicate", "inserted"]);
		assert.deepEqual(ids(expectStatus(await b.listUndelivered(RECIPIENT), "listed").rows), ["m1", "m2"]);
	});

	check("releases every claim of one claimant at once so the queue can be claimed again (#5038)", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await insert(a, frameFor("m1", "first"));
		await insert(a, frameFor("m2", "second"));
		await insert(a, frameFor("m3", "other"), { targetIdentity: OTHER_RECIPIENT });
		const [first] = await claimAll(a, "broker-dead");
		await claimAll(b, "broker-b", LIVE_MS, OTHER_RECIPIENT);
		const delivered = expectStatus(
			await b.claim({ claimantId: "broker-b", targetIdentity: RECIPIENT, staleAfterMs: LIVE_MS }),
			"held",
		);
		assert.equal(delivered.claimantId, "broker-dead");
		assert.ok(first);
		assert.equal(await b.releaseClaimsOf("broker-dead"), 2);
		assert.deepEqual(await a.renewClaim(first.claim), { status: "stale" });
		const again = await claimAll(b, "broker-b");
		assert.deepEqual(ids(again), ["m1", "m2"]);
		assert.equal(again[0]!.row.claimAttempts, 2);
		assert.equal(expectStatus(await a.read("m3"), "found").row.state, "claimed");
		assert.equal(await b.releaseClaimsOf("broker-dead"), 0);
		await b.markDelivered(again[0]!.claim);
		assert.equal(await b.releaseClaimsOf("broker-b"), 2);
		assert.equal(expectStatus(await a.read("m1"), "found").row.state, "delivered");
	});

	check("a claim handed back as never written to its recipient does not count as an attempt", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await insert(a, frameFor("m1", "first"));
		const [unwritten] = await claimAll(a, "broker-a");
		assert.ok(unwritten);
		assert.equal(unwritten.row.claimAttempts, 1);
		assert.deepEqual(await a.releaseClaim(unwritten.claim, { unwritten: true }), { status: "released" });
		const read = expectStatus(await b.read("m1"), "found").row;
		assert.equal(read.state, "queued");
		assert.equal(read.claimAttempts, 0);
		const [written] = await claimAll(b, "broker-b");
		assert.ok(written);
		assert.equal(written.row.claimAttempts, 1);
		assert.deepEqual(await b.releaseClaim(written.claim), { status: "released" });
		assert.equal(expectStatus(await a.read("m1"), "found").row.claimAttempts, 1);
	});

	check("stores and returns the delivery frame verbatim and detached", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const frame = richFrame("rich");
		const snapshot = structuredClone(frame);
		await insert(a, frame);
		Reflect.set(frame.message.content, "text", "mutated after enqueue");
		const found = expectStatus(await b.read("rich"), "found").row;
		assert.deepEqual(found.frame, snapshot);
		Reflect.set(found.frame.message.content, "text", "mutated after read");
		const claimed = await claimAll(b, "broker-b");
		assert.deepEqual(
			claimed.map((entry) => entry.row.frame),
			[snapshot],
		);
	});

	check("claims a recipient's rows in insertion order and keeps recipients apart", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const first = await insert(a, frameFor("z-9", "one"));
		await insert(b, frameFor("x1", "other"), { targetIdentity: OTHER_RECIPIENT });
		await insert(a, frameFor("a-1", "two"));
		await insert(b, frameFor("m-5", "three"), { originBrokerId: "broker-c" });
		const listed = expectStatus(await a.listUndelivered(RECIPIENT), "listed").rows;
		assert.deepEqual(ids(listed), ["z-9", "a-1", "m-5"]);
		assert.ok(listed.every((row) => row.state === "queued" && row.claimAttempts === 0));
		const claimed = await claimAll(b, "broker-b");
		assert.deepEqual(ids(claimed), ["z-9", "a-1", "m-5"]);
		assert.ok(claimed.every((entry, index) => index === 0 || entry.row.sequence > claimed[index - 1]!.row.sequence));
		assert.ok(claimed[0]!.row.sequence >= first.sequence);
		for (const entry of claimed) {
			assert.equal(entry.row.state, "claimed");
			assert.equal(entry.row.claimAttempts, 1);
			assert.equal(entry.claim.attempt, 1);
			assert.equal(entry.claim.claimantId, "broker-b");
			assert.equal(entry.claim.messageId, entry.row.messageId);
			assert.ok(entry.claim.token.length > 0);
		}
		assert.equal(new Set(claimed.map((entry) => entry.claim.token)).size, 3);
		assert.deepEqual(ids(expectStatus(await a.listUndelivered(OTHER_RECIPIENT), "listed").rows), ["x1"]);
		const inFlight = expectStatus(await a.listUndelivered(RECIPIENT), "listed").rows;
		assert.deepEqual(ids(inFlight), ["z-9", "a-1", "m-5"]);
		assert.ok(inFlight.every((row) => row.state === "claimed" && row.claimAttempts === 1));
	});

	check(
		"counts a row's place among its recipient's undelivered rows as rows ahead of it are delivered or fail (#4896)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			await insert(a, frameFor("p1", "one"));
			await insert(b, frameFor("elsewhere", "other"), { targetIdentity: OTHER_RECIPIENT });
			await insert(a, frameFor("p2", "two"));
			await insert(b, frameFor("p3", "three"));
			await insert(a, frameFor("p4", "four"));
			const positions = async () =>
				Promise.all(
					["p1", "p2", "p3", "p4"].map(async (messageId) => {
						const counted = await b.undeliveredPosition(RECIPIENT, messageId);
						return counted.status === "positioned" ? counted.position : counted.status;
					}),
				);
			assert.deepEqual(await positions(), [1, 2, 3, 4]);
			assert.deepEqual(await a.undeliveredPosition(OTHER_RECIPIENT, "elsewhere"), {
				status: "positioned",
				position: 1,
			});
			assert.deepEqual(await a.undeliveredPosition(OTHER_RECIPIENT, "p2"), { status: "missing" });
			const [first, second, third] = await claimAll(a, "broker-a");
			assert.ok(first && second && third);
			assert.deepEqual(await positions(), [1, 2, 3, 4], "a claimed row is still undelivered");
			await a.markDelivered(first.claim);
			assert.deepEqual(await positions(), ["missing", 1, 2, 3]);
			await a.markFailed(third.claim, "refused");
			assert.deepEqual(await positions(), ["missing", 1, "missing", 2]);
			await a.releaseClaim(second.claim);
			assert.deepEqual(await positions(), ["missing", 1, "missing", 2], "a released claim keeps its place");
			assert.deepEqual(await b.undeliveredPosition(RECIPIENT, "unknown"), { status: "missing" });
			assert.deepEqual(await b.undeliveredPosition("", "p2"), {
				status: "invalid",
				reason: "empty-target-identity",
			});
			assert.deepEqual(await b.undeliveredPosition(RECIPIENT, ""), {
				status: "invalid",
				reason: "empty-message-id",
			});
			assert.deepEqual(ids(expectStatus(await b.listUndelivered(RECIPIENT, 1), "listed").rows), ["p2"]);
		},
	);

	check("keeps one claimant per recipient while its claims are live", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await insert(a, frameFor("m1", "one"));
		assert.deepEqual(ids(await claimAll(a, "broker-a")), ["m1"]);
		assert.deepEqual(await b.claim({ claimantId: "broker-b", targetIdentity: RECIPIENT, staleAfterMs: LIVE_MS }), {
			status: "held",
			claimantId: "broker-a",
		});
		assert.deepEqual(await claimAll(a, "broker-a"), []);
		await insert(b, frameFor("m2", "two"));
		assert.deepEqual(ids(await claimAll(a, "broker-a")), ["m2"]);
		await insert(a, frameFor("race", "race"), { targetIdentity: OTHER_RECIPIENT });
		const racing = await Promise.all([
			a.claim({ claimantId: "broker-a", targetIdentity: OTHER_RECIPIENT, staleAfterMs: LIVE_MS }),
			b.claim({ claimantId: "broker-b", targetIdentity: OTHER_RECIPIENT, staleAfterMs: LIVE_MS }),
		]);
		assert.deepEqual(racing.map((result) => result.status).sort(), ["claimed", "held"]);
		const winner = expectStatus(racing.find((result) => result.status === "claimed")!, "claimed");
		assert.deepEqual(ids(winner.rows), ["race"]);
	});

	check("lets another broker claim a different recipient while one recipient's claim is live", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await insert(a, frameFor("m1", "one"));
		await insert(a, frameFor("m2", "two"), { targetIdentity: OTHER_RECIPIENT });
		assert.deepEqual(ids(await claimAll(a, "broker-a")), ["m1"]);
		const other = await claimAll(b, "broker-b", LIVE_MS, OTHER_RECIPIENT);
		assert.deepEqual(ids(other), ["m2"]);
		assert.equal(other[0]!.claim.claimantId, "broker-b");
		assert.deepEqual(
			await a.claim({ claimantId: "broker-a", targetIdentity: OTHER_RECIPIENT, staleAfterMs: LIVE_MS }),
			{ status: "held", claimantId: "broker-b" },
		);
		assert.deepEqual(await b.claim({ claimantId: "broker-b", targetIdentity: RECIPIENT, staleAfterMs: LIVE_MS }), {
			status: "held",
			claimantId: "broker-a",
		});
	});

	check("resets a claim's age when its claimant renews it", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await insert(a, frameFor("m1", "one"));
		const [claimed] = await claimAll(a, "broker-a");
		assert.ok(claimed);
		await sleep(RENEWAL_GAP_MS);
		const renewedAt = Date.now();
		assert.deepEqual(await a.renewClaim(claimed.claim), { status: "renewed" });
		const window = Date.now() - renewedAt + RENEWAL_GAP_MS / 2;
		assert.deepEqual(await b.claim({ claimantId: "broker-b", targetIdentity: RECIPIENT, staleAfterMs: window }), {
			status: "held",
			claimantId: "broker-a",
		});
		assert.equal(expectStatus(await a.markDelivered(claimed.claim), "delivered").row.messageId, "m1");
	});

	check("redelivers after claim expiry with a new token and fences the stale claimant", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await insert(a, frameFor("m1", "one"));
		const [stale] = await claimAll(a, "broker-a");
		const [fresh] = await claimAll(b, "broker-b", EXPIRED_MS);
		assert.ok(stale && fresh);
		assert.notEqual(fresh.claim.token, stale.claim.token);
		assert.equal(fresh.claim.attempt, 2);
		assert.equal(fresh.row.claimAttempts, 2);
		assert.deepEqual(await a.markDelivered(stale.claim), { status: "stale" });
		assert.deepEqual(await a.markFailed(stale.claim, "late"), { status: "stale" });
		assert.deepEqual(await a.renewClaim(stale.claim), { status: "stale" });
		assert.deepEqual(await a.releaseClaim(stale.claim), { status: "stale" });
		assert.deepEqual(await a.renewClaim({ ...fresh.claim, claimantId: "broker-a" }), { status: "stale" });
		assert.equal(expectStatus(await a.read("m1"), "found").row.state, "claimed");
		const delivered = expectStatus(await b.markDelivered(fresh.claim), "delivered").row;
		assert.deepEqual(delivered, { ...fresh.row, state: "delivered" });
	});

	check("fences a claimant's own superseded token after it re-claims an expired row", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await insert(a, frameFor("m1", "one"));
		const [old] = await claimAll(a, "broker-a");
		const [renewed] = await claimAll(a, "broker-a", EXPIRED_MS);
		assert.ok(old && renewed);
		assert.notEqual(renewed.claim.token, old.claim.token);
		assert.equal(renewed.claim.attempt, 2);
		assert.equal(renewed.claim.claimantId, "broker-a");
		assert.deepEqual(await a.markDelivered(old.claim), { status: "stale" });
		assert.deepEqual(await a.markFailed(old.claim, "late"), { status: "stale" });
		assert.deepEqual(await a.renewClaim(old.claim), { status: "stale" });
		assert.deepEqual(await a.releaseClaim(old.claim), { status: "stale" });
		assert.equal(expectStatus(await b.read("m1"), "found").row.state, "claimed");
		assert.deepEqual(await a.renewClaim(renewed.claim), { status: "renewed" });
		const delivered = expectStatus(await a.markDelivered(renewed.claim), "delivered").row;
		assert.deepEqual(delivered, { ...renewed.row, state: "delivered" });
	});

	check("reports delivered only after the recipient's acknowledgement, then settles later writes", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await insert(a, frameFor("m1", "one"));
		const [claimed] = await claimAll(b, "broker-b");
		assert.ok(claimed);
		assert.equal(expectStatus(await a.read("m1"), "found").row.state, "claimed");
		assert.deepEqual(await b.renewClaim(claimed.claim), { status: "renewed" });
		assert.equal(expectStatus(await a.read("m1"), "found").row.state, "claimed");
		const delivered = expectStatus(await b.markDelivered(claimed.claim), "delivered").row;
		assert.equal(delivered.state, "delivered");
		assert.deepEqual(await a.read("m1"), { status: "found", row: delivered });
		const settled = { status: "settled", row: delivered };
		assert.deepEqual(await b.markDelivered(claimed.claim), settled);
		assert.deepEqual(await b.renewClaim(claimed.claim), settled);
		assert.deepEqual(await b.releaseClaim(claimed.claim), settled);
		assert.deepEqual(await a.markFailed({ ...claimed.claim, token: "forged" }, "late"), settled);
		assert.deepEqual(await claimAll(a, "broker-a", EXPIRED_MS), []);
		assert.deepEqual(expectStatus(await a.listUndelivered(RECIPIENT), "listed").rows, []);
		assert.deepEqual(await a.enqueue(request(frameFor("m1", "one"))), { status: "duplicate", row: delivered });
	});

	check("returns a released claim to the queue and redelivers it in order", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await insert(a, frameFor("z-first", "one"));
		await insert(a, frameFor("a-second", "two"));
		const [first, second] = await claimAll(a, "broker-a");
		assert.ok(first && second);
		assert.equal(first.row.messageId, "z-first");
		assert.deepEqual(await a.releaseClaim(first.claim), { status: "released" });
		assert.equal(expectStatus(await b.read("z-first"), "found").row.state, "queued");
		assert.deepEqual(await b.markDelivered(first.claim), { status: "stale" });
		assert.deepEqual(await b.claim({ claimantId: "broker-b", targetIdentity: RECIPIENT, staleAfterMs: LIVE_MS }), {
			status: "held",
			claimantId: "broker-a",
		});
		const [again] = await claimAll(a, "broker-a");
		assert.ok(again);
		assert.equal(again.row.messageId, "z-first");
		assert.equal(again.claim.attempt, 2);
		assert.deepEqual(ids(await claimAll(b, "broker-b", EXPIRED_MS)), ["z-first", "a-second"]);
	});

	check("settles a refused row as failed with its reason verbatim", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await insert(a, frameFor("m1", "one"));
		const [claimed] = await claimAll(b, "broker-b");
		assert.ok(claimed);
		const reason = "  refused: recipient left group `team` \n";
		const failed = expectStatus(await b.markFailed(claimed.claim, reason), "failed").row;
		assert.deepEqual(failed, { ...claimed.row, state: "failed", failureReason: reason });
		assert.deepEqual(await a.read("m1"), { status: "found", row: failed });
		assert.deepEqual(await b.markDelivered(claimed.claim), { status: "settled", row: failed });
		assert.deepEqual(await claimAll(a, "broker-a", EXPIRED_MS), []);
	});

	check("rejects empty identifiers and reports unknown rows explicitly", async (connect) => {
		const a = await connect();
		const empty = (reason: string) => ({ status: "invalid", reason });
		const frame = frameFor("m1", "one");
		assert.deepEqual(await a.enqueue(request(frame, { targetIdentity: "" })), empty("empty-target-identity"));
		assert.deepEqual(await a.enqueue(request(frame, { originBrokerId: "" })), empty("empty-broker-id"));
		assert.deepEqual(await a.enqueue(request(frameFor("", "no id"))), empty("empty-message-id"));
		assert.deepEqual(
			await a.claim({ claimantId: "", targetIdentity: RECIPIENT, staleAfterMs: LIVE_MS }),
			empty("empty-claimant-id"),
		);
		assert.deepEqual(
			await a.claim({ claimantId: "broker-a", targetIdentity: "", staleAfterMs: LIVE_MS }),
			empty("empty-target-identity"),
		);
		assert.deepEqual(await a.read(""), empty("empty-message-id"));
		assert.deepEqual(await a.listUndelivered(""), empty("empty-target-identity"));
		assert.deepEqual(await a.read("unknown"), { status: "missing" });
		assert.deepEqual(await claimAll(a, "broker-a"), []);
		const unknown: OutboxClaim = { messageId: "unknown", claimantId: "broker-a", token: "token", attempt: 1 };
		assert.deepEqual(await a.markDelivered(unknown), { status: "unknown" });
		assert.deepEqual(await a.markFailed(unknown, "reason"), { status: "unknown" });
		assert.deepEqual(await a.renewClaim(unknown), { status: "unknown" });
		assert.deepEqual(await a.releaseClaim(unknown), { status: "unknown" });
		assert.deepEqual(await a.markDelivered({ ...unknown, messageId: "" }), empty("empty-message-id"));
		assert.deepEqual(await a.markDelivered({ ...unknown, claimantId: "" }), empty("empty-claimant-id"));
		assert.deepEqual(await a.listUndelivered(RECIPIENT), { status: "listed", rows: [] });
	});

	check("prunes only settled rows, after which a message id is new again", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const queued = await insert(a, frameFor("m3", "three"), { targetIdentity: OTHER_RECIPIENT });
		await insert(a, frameFor("in-flight", "in flight"), { targetIdentity: THIRD_RECIPIENT });
		const [inFlight] = await claimAll(a, "broker-a", LIVE_MS, THIRD_RECIPIENT);
		assert.ok(inFlight);
		await insert(a, frameFor("m1", "one"));
		await insert(a, frameFor("m2", "two"));
		const [first, second] = await claimAll(b, "broker-b");
		assert.ok(first && second);
		await b.markDelivered(first.claim);
		await b.markFailed(second.claim, "refused");
		assert.ok(second.row.sequence > queued.sequence);
		assert.equal(await a.prune(LIVE_MS), 0);
		assert.equal(await a.prune(EXPIRED_MS), 2);
		assert.deepEqual(await b.read("m1"), { status: "missing" });
		assert.deepEqual(await b.read("m2"), { status: "missing" });
		assert.equal(expectStatus(await b.read("m3"), "found").row.state, "queued");
		assert.deepEqual(await b.read("in-flight"), { status: "found", row: inFlight.row });
		assert.equal(expectStatus(await a.markDelivered(inFlight.claim), "delivered").row.messageId, "in-flight");
		const reinserted = await insert(b, frameFor("m1", "one"));
		assert.ok(
			reinserted.sequence > second.row.sequence,
			`sequence ${reinserted.sequence} reused after pruning the newest row ${second.row.sequence}`,
		);
	});
}

export function registerHeldSendStoreConformance(
	runner: MultiNodeConformanceRunner,
	name: string,
	open: OpenSharedStoreFixture<HeldSendStore>,
): void {
	const check = withShared(runner, `${name} held sends`, open);
	const held = (messageId: string, reservationKey = "capability-1", text = "held"): HeldSend => ({
		reservationKey,
		originBrokerId: "broker-a",
		senderSessionId: "sender-session",
		request: {
			type: "send",
			to: " worker ",
			awaitRestoringRecipient: true,
			attemptId: `attempt-${messageId}`,
			message: { id: messageId, timestamp: 1_700_000_003_000, content: { text } },
		},
	});

	check("keeps the wake chain a send was held with, while it counts", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const chained = { ...held("chained", "capability-chain"), chain: { depth: 3, remainingMs: 60_000 } };
		assert.deepEqual(await a.hold(chained), { status: "held" });
		assert.deepEqual(await a.hold(held("plain", "capability-chain")), { status: "held" });
		assert.deepEqual(
			await a.hold({ ...held("starts-none", "capability-chain"), chain: { depth: 1, remainingMs: 60_000 } }),
			{ status: "held" },
		);
		const listed = expectStatus(await b.list("capability-chain"), "listed").sends;
		assert.equal(listed[0]?.chain?.depth, 3);
		assert.ok((listed[0]?.chain?.remainingMs ?? 0) > 50_000 && (listed[0]?.chain?.remainingMs ?? 0) <= 60_000);
		// A send held without a chain, as by an older broker, has none; one from a sender that starts none says so.
		assert.deepEqual(listed.slice(1), [
			held("plain", "capability-chain"),
			{ ...held("starts-none", "capability-chain"), chain: { depth: 1, remainingMs: 0 } },
		]);
		const taken = expectStatus(await b.take("capability-chain"), "taken").sends;
		assert.equal(taken[0]?.chain?.depth, 3);
	});

	check("holds sends per reservation in insertion order and hands each over once", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const first = held("z-held", "capability-1", "  first \u0000 ünï ");
		const snapshot = structuredClone(first);
		assert.deepEqual(await a.hold(first), { status: "held" });
		Reflect.set(first.request, "to", "mutated after hold");
		assert.deepEqual(await b.hold(held("m-held", "capability-2")), { status: "held" });
		assert.deepEqual(await a.hold(held("a-held")), { status: "held" });
		assert.deepEqual(await b.hold(held("z-held", "capability-2")), { status: "duplicate" });
		const listed = expectStatus(await b.list("capability-1"), "listed").sends;
		assert.deepEqual(listed, [snapshot, held("a-held")]);
		Reflect.set(listed[0]!.request, "to", "mutated after list");
		const racing = await Promise.all([a.take("capability-1"), b.take("capability-1")]);
		const taken = racing.flatMap((result) => expectStatus(result, "taken").sends);
		assert.deepEqual(taken, [snapshot, held("a-held")]);
		assert.deepEqual(await a.take("capability-1"), { status: "taken", sends: [] });
		assert.deepEqual(await a.list("capability-2"), { status: "listed", sends: [held("m-held", "capability-2")] });
		assert.deepEqual(await a.hold(held("b-held", "capability-2")), { status: "held" });
		assert.deepEqual(await a.drop("m-held"), { status: "dropped" });
		assert.deepEqual(await b.drop("m-held"), { status: "missing" });
		assert.deepEqual(await b.list("capability-2"), { status: "listed", sends: [held("b-held", "capability-2")] });
		assert.deepEqual(await b.hold(held("z-held")), { status: "held" });
	});

	check("rejects empty identifiers", async (connect) => {
		const a = await connect();
		const empty = (reason: string) => ({ status: "invalid", reason });
		assert.deepEqual(await a.hold({ ...held("h1"), reservationKey: "" }), empty("empty-reservation-key"));
		assert.deepEqual(await a.hold({ ...held("h1"), originBrokerId: "" }), empty("empty-broker-id"));
		assert.deepEqual(await a.hold({ ...held("h1"), senderSessionId: "" }), empty("empty-session-id"));
		assert.deepEqual(await a.hold(held("")), empty("empty-message-id"));
		assert.deepEqual(await a.list(""), empty("empty-reservation-key"));
		assert.deepEqual(await a.take(""), empty("empty-reservation-key"));
		assert.deepEqual(await a.drop(""), empty("empty-message-id"));
		assert.deepEqual(await a.list("capability-1"), { status: "listed", sends: [] });
	});
}

const RESERVATION_KEY = reservationKeyFor("capability-worker");
const TEAMMATE = { sessionId: "teammate-session", groups: ["Review Crew", "team"] };
const OUTSIDER = { sessionId: "outsider-session", groups: ["other"] };

function reservationRequest(overrides: Partial<RestoringReservationRequest> = {}): RestoringReservationRequest {
	return {
		reservationKey: RESERVATION_KEY,
		ownerSessionId: "supervisor-session",
		ownerBrokerId: "broker-b",
		childName: " Worker ",
		childTarget: "worker",
		aliases: ["atomic-session-7", "intercom-old-7"],
		group: "team",
		dormant: false,
		wake: false,
		...overrides,
	};
}

export function registerRestoringReservationStoreConformance(
	runner: MultiNodeConformanceRunner,
	name: string,
	open: OpenSharedStoreFixture<RestoringReservationStore>,
): void {
	const check = withShared(runner, `${name} restoring reservations`, open);
	const reserve = async (store: RestoringReservationStore, overrides: Partial<RestoringReservationRequest> = {}) =>
		expectStatus(await store.reserve(reservationRequest(overrides)), "reserved");
	const expected = (fencingToken: number, overrides: Partial<RestoringReservation> = {}): RestoringReservation => ({
		reservationKey: RESERVATION_KEY,
		ownerSessionId: "supervisor-session",
		ownerBrokerId: "broker-b",
		childName: " Worker ",
		childTarget: "worker",
		targets: ["worker", "atomic-session-7", "intercom-old-7"],
		group: "team",
		dormant: false,
		wake: false,
		wakeGeneration: 0,
		fencingToken,
		...overrides,
	});

	check(
		"finds a reservation by every target for its owner and its group only, as detached copies",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			const aliases = ["atomic-session-7", "intercom-old-7"];
			const reserved = await reserve(b, { aliases });
			aliases.push("late-alias");
			aliases[0] = "mutated-alias";
			assertPositiveSafeInteger(reserved.lease.fencingToken, "fencingToken");
			assert.deepEqual(reserved, {
				status: "reserved",
				lease: {
					reservationKey: RESERVATION_KEY,
					ownerSessionId: "supervisor-session",
					fencingToken: reserved.lease.fencingToken,
				},
				superseded: [],
			});
			const reservation = expected(reserved.lease.fencingToken);
			for (const target of reservation.targets) {
				assert.deepEqual(await a.lookup(target, TEAMMATE, LIVE_MS), { status: "reserved", reservation });
			}
			assert.deepEqual(await a.lookup("worker", { sessionId: "supervisor-session", groups: [] }, LIVE_MS), {
				status: "reserved",
				reservation,
			});
			assert.deepEqual(await a.lookup("worker", OUTSIDER, LIVE_MS), { status: "none" });
			for (const target of [" Worker ", "Worker", "late-alias", "mutated-alias", "unknown"]) {
				assert.deepEqual(await a.lookup(target, TEAMMATE, LIVE_MS), { status: "none" });
			}
			const found = expectStatus(await a.lookup("worker", TEAMMATE, LIVE_MS), "reserved").reservation;
			found.targets.push("mutated-target");
			Reflect.set(found, "group", "other");
			const read = expectStatus(await b.read(RESERVATION_KEY), "active");
			assert.deepEqual(read.reservation, reservation);
			assert.ok(Number.isSafeInteger(read.ageMs) && read.ageMs >= 0, `ageMs ${read.ageMs}`);
			read.reservation.targets.length = 0;
			assert.deepEqual(await a.lookup("intercom-old-7", TEAMMATE, LIVE_MS), { status: "reserved", reservation });

			const subKey = reservationKeyFor("capability-home-sub");
			const subReserved = await reserve(b, {
				reservationKey: subKey,
				childTarget: "sub-worker",
				aliases: [],
				group: "team/sub",
			});
			const subReservation = expected(subReserved.lease.fencingToken, {
				reservationKey: subKey,
				childTarget: "sub-worker",
				targets: ["sub-worker"],
				group: "team/sub",
			});
			assert.deepEqual(await a.lookup("sub-worker", TEAMMATE, LIVE_MS), { status: "none" });
			assert.deepEqual(
				await a.lookup(
					"sub-worker",
					{ sessionId: "policy-sender", groups: ["other", "team"], home: "other" },
					LIVE_MS,
				),
				{ status: "none" },
			);
			assert.deepEqual(
				await a.lookup(
					"sub-worker",
					{ sessionId: "policy-sender", groups: ["team", "other"], home: "team" },
					LIVE_MS,
				),
				{ status: "reserved", reservation: subReservation },
			);
		},
	);

	check("refuses as gone while marked gone and ends on release, with an optional refusal", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const { lease } = await reserve(b);
		const gone = "  Subagent `Worker` is gone:\t ünï \u0000 ";
		assert.deepEqual(await b.release(lease, { gone }), { status: "gone" });
		assert.deepEqual(await a.lookup("atomic-session-7", TEAMMATE, LIVE_MS), {
			status: "gone",
			reservation: expected(lease.fencingToken, { gone }),
		});
		assert.deepEqual(await b.renew(lease), { status: "renewed" });
		assert.deepEqual(await b.release(lease), { status: "released" });
		assert.deepEqual(await a.read(RESERVATION_KEY), { status: "ended", end: { outcome: "released" } });
		assert.deepEqual(await a.lookup("worker", TEAMMATE, LIVE_MS), { status: "none" });
		assert.deepEqual(await b.renew(lease), { status: "stale" });
		assert.deepEqual(await b.release(lease), { status: "stale" });
		const refusingKey = reservationKeyFor("capability-refusing");
		const refusing = await reserve(b, { reservationKey: refusingKey });
		const refusal = " restored on another host \n";
		assert.deepEqual(await b.release(refusing.lease, { refusal }), { status: "released" });
		assert.deepEqual(await a.read(refusingKey), { status: "ended", end: { outcome: "released", refusal } });
		const bothKey = reservationKeyFor("capability-both");
		const both = await reserve(b, { reservationKey: bothKey });
		assert.deepEqual(await b.release(both.lease, { gone: "gone wins", refusal }), { status: "gone" });
		assert.equal(expectStatus(await a.lookup("worker", TEAMMATE, LIVE_MS), "gone").reservation.gone, "gone wins");
	});

	check("stops holding new sends once its owner stops renewing, until renewed", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const { lease } = await reserve(b);
		assert.deepEqual(await a.lookup("worker", TEAMMATE, EXPIRED_MS), { status: "none" });
		assert.equal((await a.lookup("worker", TEAMMATE, LIVE_MS)).status, "reserved");
		await sleep(RENEWAL_GAP_MS);
		const before = expectStatus(await a.read(RESERVATION_KEY), "active").ageMs;
		assert.ok(before >= RENEWAL_GAP_MS - CLOCK_TOLERANCE_MS, `age ${before} before renewing`);
		const renewStarted = Date.now();
		assert.deepEqual(await b.renew(lease), { status: "renewed" });
		const after = expectStatus(await a.read(RESERVATION_KEY), "active").ageMs;
		assert.ok(after <= Date.now() - renewStarted + CLOCK_TOLERANCE_MS, `age ${after} after renewing`);
		const window = Date.now() - renewStarted + RENEWAL_GAP_MS / 2;
		assert.equal((await a.lookup("worker", TEAMMATE, window)).status, "reserved");
	});

	check("fences renew and release to the current owner, and lets the capability holder take over", async (connect) => {
		const [a, b, c] = [await connect(), await connect(), await connect()];
		const first = await reserve(b);
		const again = await reserve(b, { aliases: ["extra-alias"] });
		assert.deepEqual(again, first);
		const current = { status: "stale", currentFencingToken: first.lease.fencingToken };
		const intruder = { ...first.lease, ownerSessionId: "intruder-session" };
		const superseded = { ...first.lease, fencingToken: first.lease.fencingToken + 1_000 };
		for (const lease of [intruder, superseded]) {
			assert.deepEqual(await a.renew(lease), current);
			assert.deepEqual(await a.release(lease), current);
			assert.deepEqual(await a.release(lease, { gone: "not the owner" }), current);
		}
		const takeover = await reserve(c, {
			ownerSessionId: "restarted-supervisor",
			ownerBrokerId: "broker-c",
			aliases: [],
		});
		assert.deepEqual(takeover.superseded, []);
		assert.equal(takeover.lease.ownerSessionId, "restarted-supervisor");
		assert.ok(takeover.lease.fencingToken > first.lease.fencingToken);
		const fenced = { status: "stale", currentFencingToken: takeover.lease.fencingToken };
		assert.deepEqual(await b.renew(first.lease), fenced);
		assert.deepEqual(await b.release(first.lease), fenced);
		assert.deepEqual(expectStatus(await a.read(RESERVATION_KEY), "active").reservation, {
			...expected(takeover.lease.fencingToken),
			ownerSessionId: "restarted-supervisor",
			ownerBrokerId: "broker-c",
			wakeGeneration: 1,
			targets: ["worker", "atomic-session-7", "intercom-old-7", "extra-alias"],
		});
		assert.deepEqual(await c.renew(takeover.lease), { status: "renewed" });
		assert.deepEqual(await c.release(takeover.lease), { status: "released" });
		assert.deepEqual(await c.renew(takeover.lease), { status: "stale" });
		const reopened = await reserve(b);
		assert.ok(reopened.lease.fencingToken > takeover.lease.fencingToken);
	});

	check("replaces its owner's earlier reservation of the same child, gone marker included", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const earlierKey = reservationKeyFor("capability-earlier");
		const earlier = await reserve(b, { reservationKey: earlierKey });
		assert.deepEqual(await b.release(earlier.lease, { gone: "gone before the restart" }), { status: "gone" });
		const fresh = await reserve(b, { aliases: ["fresh-alias"] });
		assert.deepEqual(fresh.superseded, [earlierKey]);
		assert.deepEqual(await a.read(earlierKey), {
			status: "ended",
			end: { outcome: "superseded", by: RESERVATION_KEY },
		});
		assert.deepEqual(await a.lookup("worker", TEAMMATE, LIVE_MS), {
			status: "reserved",
			reservation: expected(fresh.lease.fencingToken, {
				targets: ["worker", "atomic-session-7", "intercom-old-7", "fresh-alias"],
			}),
		});
		assert.deepEqual(await b.renew(earlier.lease), { status: "stale" });
		const peerKey = reservationKeyFor("capability-peer");
		const peer = await reserve(a, { reservationKey: peerKey, ownerSessionId: "peer-supervisor", aliases: [] });
		assert.deepEqual(peer.superseded, []);
		assert.equal((await a.read(RESERVATION_KEY)).status, "active");
	});

	check(
		"consumes a registered child's reservation and its dormant reservations in the child's groups",
		async (connect) => {
			const [a, b, c] = [await connect(), await connect(), await connect()];
			const dormantKey = reservationKeyFor("capability-dormant");
			const otherGroupKey = reservationKeyFor("capability-other-group");
			const lateKey = reservationKeyFor("capability-late");
			const goneKey = reservationKeyFor("capability-gone");
			const launcher = await reserve(a, {
				reservationKey: dormantKey,
				ownerSessionId: "launcher-session",
				ownerBrokerId: "broker-a",
				aliases: ["atomic-session-7"],
				dormant: true,
			});
			await reserve(a, {
				reservationKey: otherGroupKey,
				ownerSessionId: "other-launcher",
				aliases: [],
				group: "other",
				dormant: true,
			});
			const restoring = await reserve(b, { aliases: ["intercom-old-7"] });
			assert.deepEqual(restoring.superseded, [dormantKey]);
			assert.deepEqual(await c.read(dormantKey), {
				status: "ended",
				end: { outcome: "superseded", by: RESERVATION_KEY },
			});
			assert.deepEqual(await c.lookup("atomic-session-7", TEAMMATE, LIVE_MS), {
				status: "reserved",
				reservation: expected(restoring.lease.fencingToken),
			});
			assert.deepEqual(await a.renew(launcher.lease), { status: "stale" });
			const peerKey = reservationKeyFor("capability-peer-restorer");
			const peer = await reserve(b, { reservationKey: peerKey, ownerSessionId: "peer-supervisor", aliases: [] });
			assert.deepEqual(peer.superseded, []);
			const late = await reserve(a, {
				reservationKey: lateKey,
				ownerSessionId: "late-launcher",
				aliases: [],
				dormant: true,
			});
			assert.deepEqual(late.superseded, []);
			assert.deepEqual(
				await c.consume(RESERVATION_KEY, { childTarget: "worker", groups: ["team", "Review Crew"] }),
				{
					status: "consumed",
					reservationKeys: [RESERVATION_KEY, lateKey],
				},
			);
			for (const key of [RESERVATION_KEY, lateKey]) {
				assert.deepEqual(await a.read(key), { status: "ended", end: { outcome: "consumed" } });
			}
			assert.equal(
				expectStatus(await a.lookup("worker", TEAMMATE, LIVE_MS), "reserved").reservation.reservationKey,
				peerKey,
			);
			const otherGroup = expectStatus(
				await a.lookup("worker", { sessionId: "other-launcher", groups: [] }, LIVE_MS),
				"reserved",
			);
			assert.equal(otherGroup.reservation.reservationKey, otherGroupKey);
			assert.deepEqual(await b.consume(RESERVATION_KEY, { childTarget: "worker", groups: ["team"] }), {
				status: "consumed",
				reservationKeys: [],
			});
			const gone = await reserve(b, { reservationKey: goneKey, ownerSessionId: "gone-owner", aliases: [] });
			assert.deepEqual(await b.release(gone.lease, { gone: "gone" }), { status: "gone" });
			assert.deepEqual(await c.consume(goneKey), { status: "consumed", reservationKeys: [] });
			assert.equal((await a.lookup("worker", { sessionId: "gone-owner", groups: [] }, LIVE_MS)).status, "gone");
		},
	);

	check(
		"carries the wake flag and a replaced alias list through reserve, lookup and read (#4326)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			const first = await reserve(b, { wake: true });
			assert.deepEqual(
				expectStatus(await a.lookup("worker", TEAMMATE, LIVE_MS), "reserved").reservation,
				expected(first.lease.fencingToken, { wake: true }),
			);
			await reserve(b, { wake: false, aliases: ["fresh-alias"], replaceAliases: true });
			assert.deepEqual(
				expectStatus(await a.read(RESERVATION_KEY), "active").reservation,
				expected(first.lease.fencingToken, {
					wake: false,
					wakeGeneration: 1,
					targets: ["worker", "fresh-alias"],
				}),
			);
			assert.deepEqual(await a.lookup("atomic-session-7", TEAMMATE, LIVE_MS), { status: "none" });
		},
	);

	check(
		"hands a wake request to the owner's broker once, only while the reservation is wakeable (#4326)",
		async (connect) => {
			const [a, b, c] = [await connect(), await connect(), await connect()];
			const parkedKey = reservationKeyFor("capability-parked");
			const goneKey = reservationKeyFor("capability-gone-wake");
			const { lease } = await reserve(b, { wake: true });
			await reserve(b, {
				reservationKey: parkedKey,
				childName: "parked",
				childTarget: "parked",
				aliases: [],
				wake: false,
			});
			const gone = await reserve(b, {
				reservationKey: goneKey,
				childName: "gone",
				childTarget: "gone",
				aliases: [],
				ownerSessionId: "gone-owner",
				wake: true,
			});
			assert.deepEqual(await b.release(gone.lease, { gone: "gone" }), { status: "gone" });
			assert.deepEqual(await a.requestWake(parkedKey), { status: "not-wakeable" });
			assert.deepEqual(await a.requestWake(goneKey), { status: "not-wakeable" });
			assert.deepEqual(await a.requestWake(reservationKeyFor("capability-unknown")), { status: "not-wakeable" });
			assert.deepEqual(await a.requestWake(RESERVATION_KEY), { status: "requested" });
			assert.deepEqual(await c.requestWake(RESERVATION_KEY), { status: "requested" });
			assert.deepEqual(await a.takeWakeRequests("broker-a"), { status: "taken", requests: [] });
			assert.deepEqual(await a.takeWakeRequests("broker-b"), {
				status: "taken",
				requests: [
					{
						reservationKey: RESERVATION_KEY,
						ownerSessionId: "supervisor-session",
						childName: " Worker ",
						fencingToken: lease.fencingToken,
						wakeGeneration: 0,
					},
				],
			});
			assert.deepEqual(await c.takeWakeRequests("broker-b"), { status: "taken", requests: [] });
			assert.deepEqual(await a.requestWake(RESERVATION_KEY), { status: "requested" });
			assert.deepEqual(await a.takeWakeRequests(""), { status: "invalid", reason: "empty-broker-id" });
			assert.deepEqual(await a.requestWake(""), { status: "invalid", reason: "empty-reservation-key" });
		},
	);

	check(
		"keeps the chain of the send that asked for a wake, and a deferral only for the wake generation it was made for",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			const { lease } = await reserve(b, { wake: true });
			const { wakeGeneration } = expectStatus(await a.read(RESERVATION_KEY), "active").reservation;
			const epoch = { fencingToken: lease.fencingToken, wakeGeneration };
			const claim = { ...epoch, messageId: "chained-send", chain: { depth: 3, remainingMs: 60_000 } };
			assert.deepEqual(await a.requestWake(RESERVATION_KEY, claim), { status: "requested" });
			const taken = expectStatus(await b.takeWakeRequests("broker-b"), "taken").requests;
			assert.equal(taken.length, 1);
			assert.deepEqual(
				{ fencingToken: taken[0]?.fencingToken, wakeGeneration: taken[0]?.wakeGeneration },
				epoch,
				"a request names the wake generation it was taken for",
			);
			assert.equal(taken[0]?.chain?.depth, 3);
			assert.ok((taken[0]?.chain?.remainingMs ?? 0) > 50_000 && (taken[0]?.chain?.remainingMs ?? 0) <= 60_000);
			// A wake asked for again without a known chain, as after a broker restart, keeps the chain kept.
			assert.deepEqual(await a.requestWake(RESERVATION_KEY), { status: "requested" });
			assert.equal(expectStatus(await b.takeWakeRequests("broker-b"), "taken").requests[0]?.chain?.depth, 3);
			// A send that starts no chain asks with depth 1: the chain of an earlier send does not stay with the generation.
			const root = { ...epoch, messageId: "root-send", chain: { depth: 1, remainingMs: 0 } };
			assert.deepEqual(await a.requestWake(RESERVATION_KEY, root), { status: "requested" });
			assert.equal(expectStatus(await b.takeWakeRequests("broker-b"), "taken").requests[0]?.chain, undefined);

			assert.equal(expectStatus(await a.read(RESERVATION_KEY), "active").reservation.wakeDueInMs, undefined);
			assert.deepEqual(await b.deferWake?.(RESERVATION_KEY, epoch, 30_000), { status: "deferred" });
			const due = expectStatus(await a.read(RESERVATION_KEY), "active").reservation.wakeDueInMs ?? 0;
			assert.ok(due > 20_000 && due <= 30_000, `due in ${due} ms`);
			assert.deepEqual(
				await b.deferWake?.(RESERVATION_KEY, { ...epoch, wakeGeneration: wakeGeneration + 1 }, 30_000),
				{ status: "stale" },
			);
			assert.deepEqual(
				await b.deferWake?.(RESERVATION_KEY, { ...epoch, fencingToken: lease.fencingToken + 1 }, 30_000),
				{ status: "stale" },
			);
			assert.deepEqual(await b.deferWake?.(reservationKeyFor("capability-unknown"), epoch, 30_000), {
				status: "stale",
			});
			assert.deepEqual(await b.deferWake?.("", epoch, 30_000), {
				status: "invalid",
				reason: "empty-reservation-key",
			});
			// Deferred until its wake goes out, whatever the clocks say; only the owner's word for this generation ends it.
			assert.equal(expectStatus(await a.read(RESERVATION_KEY), "active").reservation.wakeDeferred, true);
			assert.deepEqual(await b.wakeWentOut?.(RESERVATION_KEY, { ...epoch, wakeGeneration: wakeGeneration + 1 }), {
				status: "stale",
			});
			assert.equal(expectStatus(await a.read(RESERVATION_KEY), "active").reservation.wakeDeferred, true);
			assert.deepEqual(await b.wakeWentOut?.(RESERVATION_KEY, epoch), { status: "deferred" });
			const sent = expectStatus(await a.read(RESERVATION_KEY), "active").reservation;
			assert.deepEqual(
				{ deferred: sent.wakeDeferred, due: sent.wakeDueInMs },
				{ deferred: undefined, due: undefined },
			);
			assert.deepEqual(await b.wakeWentOut?.(RESERVATION_KEY, epoch), { status: "stale" });
			// Written to its owner: the reservation says so for this wake generation alone.
			assert.equal(sent.wakeSent, undefined);
			assert.deepEqual(await b.wakeSent?.(RESERVATION_KEY, { ...epoch, wakeGeneration: wakeGeneration + 1 }), {
				status: "stale",
			});
			assert.deepEqual(await b.wakeSent?.(RESERVATION_KEY, epoch), { status: "deferred" });
			assert.equal(expectStatus(await a.read(RESERVATION_KEY), "active").reservation.wakeSent, true);

			// Parked and made wakeable again: a new wake generation, with neither the deferral nor the chain of the last one.
			await reserve(b, { wake: false });
			await reserve(b, { wake: true });
			assert.equal(
				expectStatus(await a.read(RESERVATION_KEY), "active").reservation.wakeSent,
				undefined,
				"nor its wake that went out",
			);
			assert.equal(expectStatus(await a.read(RESERVATION_KEY), "active").reservation.wakeDueInMs, undefined);
			assert.deepEqual(await a.requestWake(RESERVATION_KEY), { status: "requested" });
			assert.deepEqual(expectStatus(await b.takeWakeRequests("broker-b"), "taken").requests, [
				{
					reservationKey: RESERVATION_KEY,
					ownerSessionId: "supervisor-session",
					childName: " Worker ",
					fencingToken: lease.fencingToken,
					wakeGeneration: wakeGeneration + 1,
				},
			]);
		},
	);

	check(
		"keeps a released child's key with its live owner: another owner's reserve is not-owner and changes nothing (#4326)",
		async (connect) => {
			const [a, b, c] = [await connect(), await connect(), await connect()];
			const releasedKey = "released:worker";
			const first = await reserve(b, { reservationKey: releasedKey, wake: true, staleAfterMs: LIVE_MS });
			const before = expectStatus(await a.read(releasedKey), "active").reservation;
			const intruder = {
				reservationKey: releasedKey,
				ownerSessionId: "intruder-session",
				ownerBrokerId: "broker-c",
			};
			const notOwner = { status: "not-owner", ownerSessionId: "supervisor-session" };
			assert.deepEqual(
				await c.reserve(reservationRequest({ ...intruder, aliases: [], wake: false, staleAfterMs: LIVE_MS })),
				notOwner,
			);
			assert.deepEqual(await c.reserve(reservationRequest(intruder)), notOwner);
			assert.deepEqual(expectStatus(await a.read(releasedKey), "active").reservation, before);
			assert.deepEqual(await b.renew(first.lease), { status: "renewed" });
			const again = await reserve(b, { reservationKey: releasedKey, wake: false, staleAfterMs: LIVE_MS });
			assert.deepEqual(again.lease, first.lease);
			const takeover = await reserve(c, {
				...intruder,
				ownerSessionId: "restarted-owner",
				staleAfterMs: EXPIRED_MS,
			});
			assert.ok(takeover.lease.fencingToken > first.lease.fencingToken);
			assert.deepEqual(await b.renew(first.lease), {
				status: "stale",
				currentFencingToken: takeover.lease.fencingToken,
			});
			assert.deepEqual(await c.release(takeover.lease), { status: "released" });
			const reopened = await reserve(b, { reservationKey: releasedKey, staleAfterMs: LIVE_MS });
			assert.equal(reopened.lease.ownerSessionId, "supervisor-session");
		},
	);

	check(
		"ends a released child's reservation only when its owner authorized the child that registers in its group (#4326)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			const releasedKey = "released:worker";
			const otherKey = "released:reviewer";
			await reserve(b, { reservationKey: releasedKey, wake: true });
			await reserve(b, {
				reservationKey: otherKey,
				childName: "reviewer",
				childTarget: "reviewer",
				aliases: [],
				wake: true,
			});
			const owner = "supervisor-session";
			const registered = { childTarget: "worker", groups: ["team"] };
			const untouched = { status: "consumed", reservationKeys: [] };
			assert.deepEqual(
				await a.consume(releasedKey, { ...registered, groups: ["elsewhere"], authorizedBy: owner }),
				untouched,
			);
			assert.deepEqual(
				await a.consume(releasedKey, registered),
				untouched,
				"sharing the name and group is not enough",
			);
			assert.deepEqual(
				await a.consume(releasedKey, { ...registered, authorizedBy: "another-session" }),
				untouched,
				"another session's capability is not enough",
			);
			assert.equal((await a.read(releasedKey)).status, "active");
			assert.deepEqual(
				await a.consume(releasedKey, { ...registered, authorizedBy: owner, sessionId: "registered-child-session" }),
				{
					status: "consumed",
					reservationKeys: [releasedKey],
				},
			);
			assert.deepEqual(
				await a.read(releasedKey),
				{
					status: "ended",
					end: {
						outcome: "consumed",
						sessionId: "registered-child-session",
						childTarget: registered.childTarget,
						authorizedBy: owner,
					},
				},
				"the registering session and name are kept with the end",
			);
			assert.equal((await a.read(otherKey)).status, "active");
		},
	);

	check("prunes ended and unrenewed reservations, and keeps later tokens greater", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const first = await reserve(b);
		const endedKey = reservationKeyFor("capability-reviewer");
		const ended = await reserve(b, {
			reservationKey: endedKey,
			childName: "reviewer",
			childTarget: "reviewer",
			aliases: [],
		});
		assert.deepEqual(await b.release(ended.lease), { status: "released" });
		assert.equal(await a.prune(LIVE_MS), 0);
		assert.equal((await a.read(RESERVATION_KEY)).status, "active");
		assert.equal(await a.prune(EXPIRED_MS), 2);
		assert.deepEqual(await a.read(RESERVATION_KEY), { status: "missing" });
		assert.deepEqual(await a.read(endedKey), { status: "missing" });
		const reopened = await reserve(b);
		assert.ok(reopened.lease.fencingToken > first.lease.fencingToken);
		assert.deepEqual(await b.renew(first.lease), {
			status: "stale",
			currentFencingToken: reopened.lease.fencingToken,
		});
	});

	check("rejects empty identifiers", async (connect) => {
		const a = await connect();
		const empty = (reason: string) => ({ status: "invalid", reason });
		const lease = { reservationKey: RESERVATION_KEY, ownerSessionId: "supervisor-session", fencingToken: 1 };
		assert.deepEqual(await a.reserve(reservationRequest({ reservationKey: "" })), empty("empty-reservation-key"));
		assert.deepEqual(await a.reserve(reservationRequest({ ownerSessionId: "" })), empty("empty-session-id"));
		assert.deepEqual(await a.reserve(reservationRequest({ ownerBrokerId: "" })), empty("empty-broker-id"));
		assert.deepEqual(await a.reserve(reservationRequest({ childName: "" })), empty("empty-child-name"));
		assert.deepEqual(await a.reserve(reservationRequest({ childTarget: "" })), empty("empty-target"));
		assert.deepEqual(await a.reserve(reservationRequest({ aliases: ["alias", ""] })), empty("empty-target"));
		assert.deepEqual(await a.reserve(reservationRequest({ group: "" })), empty("empty-group"));
		assert.deepEqual(await a.lookup("", TEAMMATE, LIVE_MS), empty("empty-target"));
		assert.deepEqual(
			await a.lookup("worker", { sessionId: "", groups: ["team"] }, LIVE_MS),
			empty("empty-session-id"),
		);
		assert.deepEqual(await a.renew({ ...lease, reservationKey: "" }), empty("empty-reservation-key"));
		assert.deepEqual(await a.renew({ ...lease, ownerSessionId: "" }), empty("empty-session-id"));
		assert.deepEqual(await a.release({ ...lease, reservationKey: "" }), empty("empty-reservation-key"));
		assert.deepEqual(await a.release({ ...lease, ownerSessionId: "" }, { gone: "gone" }), empty("empty-session-id"));
		assert.deepEqual(await a.consume(""), empty("empty-reservation-key"));
		assert.deepEqual(await a.consume(RESERVATION_KEY, { childTarget: "", groups: ["team"] }), empty("empty-target"));
		assert.deepEqual(await a.read(""), empty("empty-reservation-key"));
		assert.deepEqual(await a.read(RESERVATION_KEY), { status: "missing" });
	});

	check(
		"renews restoring reservations together with renewMany, fencing swapped tokens and preserving gone markers (#6714)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			if (a.renewMany === undefined) return;
			assert.deepEqual(await a.renewMany([]), []);
			const k1 = reservationKeyFor("batch-resv-1");
			const k2 = reservationKeyFor("batch-resv-2");
			const k3 = reservationKeyFor("batch-resv-3");
			const k4 = reservationKeyFor("batch-resv-4");
			const k5 = reservationKeyFor("batch-resv-5");
			const r1 = (await reserve(a, { reservationKey: k1, childTarget: "child-1", aliases: [] })).lease;
			const r2 = (await reserve(a, { reservationKey: k2, childTarget: "child-2", aliases: [] })).lease;
			assert.notEqual(r1.fencingToken, r2.fencingToken);
			const r3 = (await reserve(a, { reservationKey: k3, childTarget: "child-3", aliases: [] })).lease;
			expectStatus(await a.release(r3, { gone: "child exited" }), "gone");
			const r4 = (await reserve(a, { reservationKey: k4, childTarget: "child-4", aliases: [] })).lease;
			expectStatus(await a.release(r4), "released");
			const r5Old = (await reserve(a, { reservationKey: k5, childTarget: "child-5", aliases: [] })).lease;
			const r5Taken = (
				await reserve(b, {
					reservationKey: k5,
					ownerSessionId: "other-supervisor",
					ownerBrokerId: "broker-b",
					childTarget: "child-5",
					aliases: [],
				})
			).lease;
			assert.ok(r5Taken.fencingToken > r5Old.fencingToken);

			// Swapped fencing tokens must renew neither reservation.
			assert.deepEqual(
				await a.renewMany([
					{ ...r1, fencingToken: r2.fencingToken },
					{ ...r2, fencingToken: r1.fencingToken },
				]),
				[
					{ status: "stale", currentFencingToken: r1.fencingToken },
					{ status: "stale", currentFencingToken: r2.fencingToken },
				],
			);

			// Mixed batch in non-sorted input order: active, gone marker, ended, stolen, missing, duplicates
			// (matching & wrong owner), non-integer token, and invalid entries.
			const missing = {
				reservationKey: reservationKeyFor("batch-resv-missing"),
				ownerSessionId: "s",
				fencingToken: 1,
			};
			const mixed = await a.renewMany([
				r3,
				r4,
				r5Old,
				missing,
				r2,
				{ ...r1, ownerSessionId: "intruder" },
				r1,
				r1,
				{ ...r2, fencingToken: 1.5 },
				{ ...r1, reservationKey: "" },
				{ ...r1, ownerSessionId: "" },
			]);
			assert.deepEqual(mixed, [
				{ status: "renewed" },
				{ status: "stale" },
				{ status: "stale", currentFencingToken: r5Taken.fencingToken },
				{ status: "stale" },
				{ status: "renewed" },
				{ status: "stale", currentFencingToken: r1.fencingToken },
				{ status: "renewed" },
				{ status: "renewed" },
				{ status: "stale", currentFencingToken: r2.fencingToken },
				{ status: "invalid", reason: "empty-reservation-key" },
				{ status: "invalid", reason: "empty-session-id" },
			]);

			// Age reset applies to active and gone-marked owned reservations, never to stolen ones.
			await sleep(RENEWAL_GAP_MS);
			const r1Before = expectStatus(await b.read(k1), "active").ageMs;
			const r3Before = expectStatus(await b.read(k3), "active").ageMs;
			const r5Before = expectStatus(await b.read(k5), "active").ageMs;
			assert.ok(r1Before >= RENEWAL_GAP_MS - CLOCK_TOLERANCE_MS);
			assert.ok(r3Before >= RENEWAL_GAP_MS - CLOCK_TOLERANCE_MS);
			assert.ok(r5Before >= RENEWAL_GAP_MS - CLOCK_TOLERANCE_MS);
			const renewStarted = Date.now();
			assert.deepEqual(await a.renewMany([r1, r3, r5Old]), [
				{ status: "renewed" },
				{ status: "renewed" },
				{ status: "stale", currentFencingToken: r5Taken.fencingToken },
			]);
			const r1After = expectStatus(await b.read(k1), "active").ageMs;
			const r3After = expectStatus(await b.read(k3), "active").ageMs;
			const r5After = expectStatus(await b.read(k5), "active").ageMs;
			const bound = Date.now() - renewStarted + CLOCK_TOLERANCE_MS;
			assert.ok(r1After <= bound, `active reservation age ${r1After}`);
			assert.ok(r3After <= bound, `gone marker reservation age ${r3After}`);
			assert.ok(
				r5After >= r5Before - CLOCK_TOLERANCE_MS,
				`stolen reservation age ${r5After} reset from ${r5Before}`,
			);
		},
	);
}

export function registerPendingAskStoreConformance(
	runner: MultiNodeConformanceRunner,
	name: string,
	open: OpenSharedStoreFixture<PendingAskStore>,
): void {
	const check = withShared(runner, `${name} pending asks`, open);
	const ask = (senderSessionId: string, targetSessionId: string, messageId: string) => ({
		senderSessionId,
		targetSessionId,
		messageId,
	});
	const reply = (replySenderSessionId: string, replyTargetSessionId: string, replyTo: string) => ({
		replySenderSessionId,
		replyTargetSessionId,
		replyTo,
	});

	check("matches only the exact reverse route of a recorded ask and clears it once", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		assert.deepEqual(await a.record(ask("sender", "target", "q1")), { status: "recorded" });
		assert.deepEqual(await b.record(ask("sender", "target", "q1")), { status: "duplicate" });
		const second = ask("sender", "target", "q3");
		assert.deepEqual(await b.record(second), { status: "recorded" });
		Reflect.set(second, "messageId", "mutated after record");
		assert.deepEqual(await b.matchesReply(reply("target", "sender", "q1")), { status: "match" });
		assert.deepEqual(await b.matchesReply(reply("sender", "target", "q1")), { status: "no-match" });
		assert.deepEqual(await b.matchesReply(reply("target", "sender", "q2")), { status: "no-match" });
		assert.deepEqual(await b.matchesReply(reply("someone", "sender", "q1")), { status: "no-match" });
		assert.deepEqual(await b.matchesReply(reply("target", "someone", "q1")), { status: "no-match" });
		assert.deepEqual(await b.clearReply(reply("target", "sender", "q1")), { status: "cleared" });
		assert.deepEqual(await a.clearReply(reply("target", "sender", "q1")), { status: "no-match" });
		assert.deepEqual(await a.matchesReply(reply("target", "sender", "q1")), { status: "no-match" });
		assert.deepEqual(await a.matchesReply(reply("target", "sender", "q3")), { status: "match" });
		assert.deepEqual(await a.clearReply(reply("target", "sender", "q3")), { status: "cleared" });
		assert.deepEqual(await b.matchesReply(reply("target", "sender", "q3")), { status: "no-match" });
	});

	check(
		"does not record an ask again once it is answered or failed, but does once its route only moved (#4997)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			assert.deepEqual(await a.record(ask("sender", "target", "q1")), { status: "recorded" });
			assert.deepEqual(await b.clearReply(reply("target", "sender", "q1")), { status: "cleared" });
			assert.deepEqual(await a.record(ask("sender", "target", "q1")), { status: "settled" });
			assert.equal(await b.isSettled(reply("target", "sender", "q1")), true);
			assert.equal(await b.isSettled(reply("target", "other-sender", "q1")), false);
			assert.deepEqual(await b.matchesReply(reply("target", "sender", "q1")), { status: "no-match" });
			// Settled even with no route recorded: another broker answered it from its own routes.
			assert.deepEqual(await a.clearReply(reply("target", "sender", "q2")), { status: "no-match" });
			assert.deepEqual(await b.record(ask("sender", "target", "q2")), { status: "settled" });
			// Only the exact ask is settled.
			assert.deepEqual(await b.record(ask("other-sender", "target", "q1")), { status: "recorded" });
			assert.deepEqual(await a.record(ask("sender", "target", "q3")), { status: "recorded" });
			assert.deepEqual(await b.releaseRoute(reply("target", "sender", "q3")), { status: "cleared" });
			assert.deepEqual(await b.releaseRoute(reply("target", "sender", "q3")), { status: "no-match" });
			assert.equal(await a.isSettled(reply("target", "sender", "q3")), false);
			assert.deepEqual(await a.record(ask("sender", "target", "q3")), { status: "recorded" });
		},
	);

	check("prunes a sender's asks and hands a target's asks over in insertion order", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await a.record(ask("sender", "target", "q1"));
		await b.record(ask("sender-2", "target", "q-z"));
		await a.record(ask("sender", "target-2", "q3"));
		await b.record(ask("sender-2", "target", "q-a"));
		await a.record(ask("both", "target-3", "q-both-sent"));
		await b.record(ask("sender-3", "both", "q-both-asked"));
		assert.deepEqual(await b.pruneSender("sender"), { status: "pruned", removed: 2 });
		assert.deepEqual(await b.pruneSender("unknown"), { status: "pruned", removed: 0 });
		assert.deepEqual(await a.takeForTarget("target"), {
			status: "taken",
			asks: [ask("sender-2", "target", "q-z"), ask("sender-2", "target", "q-a")],
		});
		assert.deepEqual(await b.takeForTarget("target"), { status: "taken", asks: [] });
		assert.deepEqual(await b.matchesReply(reply("target-2", "sender", "q3")), { status: "no-match" });
		assert.deepEqual(await a.takeForTarget("both"), {
			status: "taken",
			asks: [ask("sender-3", "both", "q-both-asked")],
		});
		assert.deepEqual(await b.matchesReply(reply("target-3", "both", "q-both-sent")), { status: "match" });
		await b.record(ask("sender-4", "both", "q-both-later"));
		assert.deepEqual(await a.pruneSender("both"), { status: "pruned", removed: 1 });
		assert.deepEqual(await b.takeForTarget("both"), {
			status: "taken",
			asks: [ask("sender-4", "both", "q-both-later")],
		});
	});

	check("rejects empty identifiers", async (connect) => {
		const a = await connect();
		const empty = (reason: string) => ({ status: "invalid", reason });
		assert.deepEqual(await a.record(ask("", "target", "q1")), empty("empty-session-id"));
		assert.deepEqual(await a.record(ask("sender", "", "q1")), empty("empty-session-id"));
		assert.deepEqual(await a.record(ask("sender", "target", "")), empty("empty-message-id"));
		assert.deepEqual(await a.matchesReply(reply("", "sender", "q1")), empty("empty-session-id"));
		assert.deepEqual(await a.matchesReply(reply("target", "sender", "")), empty("empty-message-id"));
		assert.deepEqual(await a.clearReply(reply("target", "", "q1")), empty("empty-session-id"));
		assert.deepEqual(await a.pruneSender(""), empty("empty-session-id"));
		assert.deepEqual(await a.takeForTarget(""), empty("empty-session-id"));
		assert.deepEqual(await a.listForSender(""), empty("empty-session-id"));
	});

	check("lists a sender's asks in insertion order without removing them (#4386)", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await a.record(ask("asker", "target-2", "q-later-target"));
		await b.record(ask("someone", "target", "q-other"));
		await a.record(ask("asker", "target", "q-first-target"));
		const listed = {
			status: "listed",
			asks: [ask("asker", "target-2", "q-later-target"), ask("asker", "target", "q-first-target")],
		};
		assert.deepEqual(await b.listForSender("asker"), listed);
		assert.deepEqual(await a.listForSender("asker"), listed);
		assert.deepEqual(await a.listForSender("nobody"), { status: "listed", asks: [] });
		assert.deepEqual(await b.matchesReply(reply("target", "asker", "q-first-target")), { status: "match" });
	});

	check(
		"parks a released target's asks for its owner, still matching its replies, and rebinds them once (#4386)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			const park = { ownerSessionId: "owner", reservationKey: "released:worker" };
			await a.record(ask("asker", "child", "q1"));
			await b.record(ask("asker-2", "child", "q2"));
			await a.record(ask("asker", "someone-else", "q3"));
			assert.deepEqual(await b.parkForTarget("child", park), { status: "parked", parked: 2 });
			assert.deepEqual(await a.parkForTarget("nobody", park), { status: "parked", parked: 0 });
			assert.deepEqual(await a.matchesReply(reply("child", "asker", "q1")), { status: "match" });
			assert.deepEqual(await a.rebindParked({ ...park, reservationKey: "released:other" }, "child-again"), {
				status: "rebound",
				asks: [],
			});
			assert.deepEqual(await b.rebindParked({ ...park, ownerSessionId: "another-owner" }, "child-again"), {
				status: "rebound",
				asks: [],
			});
			assert.deepEqual(await a.rebindParked(park, "child-again"), {
				status: "rebound",
				asks: [
					{ ...ask("asker", "child-again", "q1"), previousTargetSessionId: "child" },
					{ ...ask("asker-2", "child-again", "q2"), previousTargetSessionId: "child" },
				],
			});
			assert.deepEqual(await b.rebindParked(park, "child-again"), { status: "rebound", asks: [] }, "rebound once");
			assert.deepEqual(await b.matchesReply(reply("child-again", "asker", "q1")), { status: "match" });
			assert.deepEqual(await b.matchesReply(reply("child", "asker", "q1")), { status: "no-match" });
			assert.deepEqual(
				await a.takeParked("owner"),
				{ status: "taken", asks: [] },
				"a rebound ask is no longer parked",
			);
			assert.deepEqual(await a.takeForTarget("child-again"), {
				status: "taken",
				asks: [ask("asker", "child-again", "q1"), ask("asker-2", "child-again", "q2")],
			});
		},
	);

	check("hands a dropped subagent's or a departed owner's parked asks over once (#4386)", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await a.record(ask("asker", "child-1", "q1"));
		await a.record(ask("asker", "child-2", "q2"));
		await a.record(ask("asker", "child-3", "q3"));
		await a.parkForTarget("child-1", { ownerSessionId: "owner", reservationKey: "released:one" });
		await a.parkForTarget("child-2", { ownerSessionId: "owner", reservationKey: "released:two" });
		await a.parkForTarget("child-3", { ownerSessionId: "other-owner", reservationKey: "released:three" });
		// #4992: listing leaves each ask for its own `clearReply`, once its asker's failure is queued.
		assert.deepEqual(await b.listParked("owner"), {
			status: "listed",
			asks: [ask("asker", "child-1", "q1"), ask("asker", "child-2", "q2")],
		});
		assert.deepEqual(await b.listParked("owner", "released:two"), {
			status: "listed",
			asks: [ask("asker", "child-2", "q2")],
		});
		assert.deepEqual(await a.listForTarget("child-3"), { status: "listed", asks: [ask("asker", "child-3", "q3")] });
		assert.deepEqual(await a.listForTarget(""), { status: "invalid", reason: "empty-session-id" });
		assert.deepEqual(await a.listParked(""), { status: "invalid", reason: "empty-session-id" });
		assert.deepEqual(await a.listParked("owner", ""), { status: "invalid", reason: "empty-reservation-key" });
		assert.deepEqual(await b.takeParked("owner", "released:one"), {
			status: "taken",
			asks: [ask("asker", "child-1", "q1")],
		});
		assert.deepEqual(await b.takeParked("owner", "released:one"), { status: "taken", asks: [] });
		assert.deepEqual(await a.takeParked("owner"), { status: "taken", asks: [ask("asker", "child-2", "q2")] });
		assert.deepEqual(await b.matchesReply(reply("child-3", "asker", "q3")), { status: "match" });
		assert.deepEqual(await b.matchesReply(reply("child-2", "asker", "q2")), { status: "no-match" });
		const empty = (reason: string) => ({ status: "invalid", reason });
		const park = { ownerSessionId: "owner", reservationKey: "released:one" };
		assert.deepEqual(await a.parkForTarget("", park), empty("empty-session-id"));
		assert.deepEqual(await a.parkForTarget("child-3", { ...park, ownerSessionId: "" }), empty("empty-session-id"));
		assert.deepEqual(
			await a.parkForTarget("child-3", { ...park, reservationKey: "" }),
			empty("empty-reservation-key"),
		);
		assert.deepEqual(await a.rebindParked(park, ""), empty("empty-session-id"));
		assert.deepEqual(await a.rebindParked({ ...park, ownerSessionId: "" }, "x"), empty("empty-session-id"));
		assert.deepEqual(await a.rebindParked({ ...park, reservationKey: "" }, "x"), empty("empty-reservation-key"));
		assert.deepEqual(await a.takeParked(""), empty("empty-session-id"));
		assert.deepEqual(await a.takeParked("owner", ""), empty("empty-reservation-key"));
		assert.deepEqual(await a.takeParked("other-owner"), { status: "taken", asks: [ask("asker", "child-3", "q3")] });
	});

	check(
		"marks an ended target's unanswered asks once, until each is cleared or keeps only its route (#4992)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			await a.record(ask("asker", "recipient", "q1"));
			await a.record(ask("asker-2", "recipient", "q2"));
			await a.record(ask("asker", "child", "q4"));
			await a.record(ask("asker", "other-child", "q5"));
			await a.parkForTarget("child", { ownerSessionId: "owner", reservationKey: "released:child" });
			await a.parkForTarget("other-child", { ownerSessionId: "owner", reservationKey: "released:other" });
			assert.deepEqual(await b.listEnded(0), { status: "listed", asks: [] }, "nothing ended yet");

			assert.deepEqual(await a.endForTarget("recipient"), {
				status: "listed",
				asks: [ask("asker", "recipient", "q1"), ask("asker-2", "recipient", "q2")],
			});
			assert.deepEqual(
				await b.endForTarget("recipient"),
				{
					status: "listed",
					asks: [ask("asker", "recipient", "q1"), ask("asker-2", "recipient", "q2")],
				},
				"ending again returns the same asks",
			);
			assert.deepEqual(await b.endParked("owner", "released:child"), {
				status: "listed",
				asks: [ask("asker", "child", "q4")],
			});
			assert.deepEqual(await b.listEnded(0), {
				status: "listed",
				asks: [ask("asker", "recipient", "q1"), ask("asker-2", "recipient", "q2"), ask("asker", "child", "q4")],
			});
			assert.deepEqual(await b.listEnded(60_000), { status: "listed", asks: [] }, "not ended long enough ago");
			// An ended parked ask is not taken up again when its subagent registers again.
			assert.deepEqual(
				await a.rebindParked({ ownerSessionId: "owner", reservationKey: "released:child" }, "child-2"),
				{
					status: "rebound",
					asks: [],
				},
			);

			assert.deepEqual(await a.unmarkEnded(reply("recipient", "asker", "q1")), { status: "marked" });
			assert.deepEqual(
				await a.matchesReply(reply("recipient", "asker", "q1")),
				{ status: "match" },
				"its route stays",
			);
			assert.deepEqual(await a.clearReply(reply("recipient", "asker-2", "q2")), { status: "cleared" });
			assert.deepEqual(await b.listEnded(0), { status: "listed", asks: [ask("asker", "child", "q4")] });
			assert.deepEqual(await a.unmarkEnded(reply("nobody", "asker", "q1")), { status: "no-match" });
			const empty = (reason: string) => ({ status: "invalid", reason });
			assert.deepEqual(await a.endForTarget(""), empty("empty-session-id"));
			assert.deepEqual(await a.endParked(""), empty("empty-session-id"));
			assert.deepEqual(await a.endParked("owner", ""), empty("empty-reservation-key"));
			assert.deepEqual(await a.unmarkEnded(reply("", "asker", "q1")), empty("empty-session-id"));
		},
	);

	check(
		"ends a lost target's unanswered, unparked asks once, returning each only to the call that marked it (#5154)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			await a.record(ask("asker", "lost", "q1"));
			await a.record(ask("asker-2", "lost", "q2"));
			await a.record(ask("asker", "lost", "q4"));
			await a.record(ask("asker", "other", "q5"));
			await a.record(ask("asker", "child", "q6"));
			await a.parkForTarget("child", { ownerSessionId: "owner", reservationKey: "released:child" });
			await a.endForTarget("other");

			assert.deepEqual(await a.endLost("lost"), {
				status: "listed",
				asks: [ask("asker", "lost", "q1"), ask("asker-2", "lost", "q2"), ask("asker", "lost", "q4")],
			});
			assert.deepEqual(
				await b.endLost("lost"),
				{ status: "listed", asks: [] },
				"already marked: not returned again",
			);
			assert.deepEqual(await b.endLost("other"), { status: "listed", asks: [] }, "an ended target's ask is not");
			assert.deepEqual(await b.endLost("child"), { status: "listed", asks: [] }, "a parked ask is kept");
			const ended = await b.listEnded(0);
			assert.deepEqual(
				ended.status === "listed" ? ended.asks.map((ended) => ended.messageId).sort() : ended,
				["q1", "q2", "q4", "q5"],
				"marked ended, so a broker that stops before telling them leaves them to the ended sweep",
			);
			assert.deepEqual(await a.endLost(""), { status: "invalid", reason: "empty-session-id" });
		},
	);
}

/** An outbox and the ask routes its replies claim, opened on one database as a broker opens them. */
export interface ReplyRouteStores {
	readonly outbox: OutboxStore;
	readonly pendingAsks: PendingAskStore;
}

/**
 * A reply's claim on its ask's shared route, through the public store calls a broker makes: queued with its claim
 * in one write, handed over only under the live delivery claim, then settled, or reopened only before any handoff.
 */
export function registerReplyRouteClaimConformance(
	runner: MultiNodeConformanceRunner,
	name: string,
	open: OpenSharedStoreFixture<ReplyRouteStores>,
): void {
	const check = withShared(runner, `${name} reply route claims`, open);
	const ASKER = "asker";
	const REPLIER = "replier";
	const asked = (messageId: string, targetSessionId = REPLIER) => ({
		senderSessionId: ASKER,
		targetSessionId,
		messageId,
	});
	const routeOf = (askId: string, replier = REPLIER) => ({
		replySenderSessionId: replier,
		replyTargetSessionId: ASKER,
		replyTo: askId,
	});
	const replyFrame = (id: string, askId: string, replier = REPLIER): IntercomDeliveryFrame => ({
		type: "message",
		from: sessionInfo(replier, replier),
		message: { id, timestamp: 1_700_000_003_000, replyTo: askId, content: { text: id } },
		replyClaim: { askerSessionId: ASKER },
	});
	const queue = (
		stores: ReplyRouteStores,
		id: string,
		askId: string,
		kind: "reply" | "failure" = "reply",
		replier = REPLIER,
	) =>
		stores.outbox.enqueue(
			request(replyFrame(id, askId, replier), { routeClaim: { route: routeOf(askId, replier), kind } }),
		);
	const claimRows = async (stores: ReplyRouteStores, claimantId: string, staleAfterMs = LIVE_MS) =>
		expectStatus(await stores.outbox.claim({ claimantId, targetIdentity: RECIPIENT, staleAfterMs }), "claimed").rows;

	check("a reply claims its open route in the write that queues it, and no other reply can", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await a.pendingAsks.record(asked("q1"));
		const first = expectStatus(await queue(a, "r1", "q1"), "inserted").row;
		assert.deepEqual(await b.pendingAsks.matchesReply(routeOf("q1")), { status: "claimed" });
		assert.deepEqual(
			await b.pendingAsks.listForTarget(REPLIER),
			{ status: "listed", asks: [] },
			"answered, not open",
		);
		assert.deepEqual(await b.pendingAsks.endForTarget(REPLIER), { status: "listed", asks: [] }, "never ended");
		assert.deepEqual(await queue(b, "r2", "q1"), { status: "unclaimable" }, "a second reply takes nothing");
		assert.equal((await b.outbox.read("r2")).status, "missing", "and queues nothing");
		assert.equal(expectStatus(await queue(b, "r1", "q1"), "duplicate").row.sequence, first.sequence, "its own retry");
		assert.deepEqual(
			await a.outbox.enqueue(
				request(replyFrame("r3", "q-none"), { routeClaim: { route: routeOf("q-none"), kind: "reply" } }),
			),
			{
				status: "unclaimable",
			},
		);
		assert.equal((await a.outbox.read("r3")).status, "missing");
	});

	check("an ended route takes only its failure's claim, and a claimed route never ends", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await a.pendingAsks.record(asked("q1"));
		await a.pendingAsks.record(asked("q2"));
		expectStatus(await queue(a, "r2", "q2"), "inserted");
		assert.deepEqual(await b.pendingAsks.endForTarget(REPLIER), { status: "listed", asks: [asked("q1")] });
		assert.deepEqual(await queue(b, "r1", "q1"), { status: "unclaimable" }, "no reply claims an ended route");
		expectStatus(await queue(b, "f1", "q1", "failure"), "inserted");
		assert.deepEqual(await a.pendingAsks.listEnded(0), { status: "listed", asks: [] }, "its failure holds it");
		assert.deepEqual(await a.pendingAsks.unmarkEnded(routeOf("q1")), { status: "no-match" }, "and it stays ended");
		assert.deepEqual(
			await queue(a, "f2", "q2", "failure"),
			{ status: "unclaimable" },
			"an open route takes no failure",
		);
	});

	check(
		"the handoff marks a claim only under the live delivery claim, and only a claim never handed off reopens",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			await a.pendingAsks.record(asked("q1"));
			const row = expectStatus(await queue(a, "r1", "q1"), "inserted").row;
			const [stale] = await claimRows(b, "broker-b");
			const ref = { route: routeOf("q1"), sequence: row.sequence, replyId: "r1" };
			const handoff = (delivery: OutboxClaim) => ({ route: routeOf("q1"), sequence: row.sequence, delivery });
			assert.deepEqual(await b.pendingAsks.beginHandoff(handoff({ ...stale!.claim, token: "another" })), {
				status: "refused",
			});
			// Another broker takes the row over: the first claim no longer hands anything over.
			const [live] = await claimRows(a, "broker-a", EXPIRED_MS);
			assert.deepEqual(await b.pendingAsks.beginHandoff(handoff(stale!.claim)), { status: "refused" });
			assert.deepEqual(await a.pendingAsks.beginHandoff(handoff(live!.claim)), { status: "handed" });
			assert.deepEqual(
				await a.pendingAsks.beginHandoff(handoff(live!.claim)),
				{ status: "handed" },
				"a replay may hand over again",
			);
			assert.deepEqual(
				await b.pendingAsks.reopenClaim(ref),
				{ status: "no-match" },
				"a handoff may have written it",
			);
			assert.deepEqual(await b.pendingAsks.matchesReply(routeOf("q1")), { status: "claimed" });
			assert.deepEqual(await b.pendingAsks.settleClaim({ ...ref, sequence: row.sequence + 1 }), {
				status: "no-match",
			});
			assert.equal(await b.pendingAsks.isSettled(routeOf("q1")), false);
			expectStatus(await a.outbox.markDelivered(live!.claim), "delivered");
			assert.deepEqual(await b.pendingAsks.settleClaim(ref), { status: "cleared" });
			assert.equal(await a.pendingAsks.isSettled(routeOf("q1")), true);
			assert.deepEqual(await a.pendingAsks.matchesReply(routeOf("q1")), { status: "no-match" });
			assert.deepEqual(await a.pendingAsks.record(asked("q1")), { status: "settled" });
		},
	);

	check(
		"a stale reopen or settlement of an earlier claim leaves a later claim, and nothing settled",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			await a.pendingAsks.record(asked("q1"));
			const first = expectStatus(await queue(a, "r1", "q1"), "inserted").row;
			const [claimed] = await claimRows(a, "broker-a");
			expectStatus(await a.outbox.markFailed(claimed!.claim, "refused before handoff"), "failed");
			const firstRef = { route: routeOf("q1"), sequence: first.sequence, replyId: "r1" };
			assert.deepEqual(await a.pendingAsks.reopenClaim(firstRef), { status: "marked" });
			assert.deepEqual(await b.pendingAsks.matchesReply(routeOf("q1")), { status: "match" }, "open again");
			expectStatus(await queue(b, "r2", "q1"), "inserted");
			// The first reopen's answer was lost and it runs again; a late settlement of the first claim arrives too.
			assert.deepEqual(await a.pendingAsks.reopenClaim(firstRef), { status: "no-match" });
			assert.deepEqual(await a.pendingAsks.settleClaim(firstRef), { status: "no-match" });
			assert.deepEqual(
				await a.pendingAsks.clearReply(routeOf("q1")),
				{ status: "no-match" },
				"nor does a claimless clear",
			);
			assert.deepEqual(await b.pendingAsks.matchesReply(routeOf("q1")), { status: "claimed" });
			assert.equal(await b.pendingAsks.isSettled(routeOf("q1")), false, "nothing remembered settled");
		},
	);

	check(
		"a released asker's open routes move in the write that takes them; a claimed one stays for its reply",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			await a.pendingAsks.record(asked("q1"));
			await a.pendingAsks.record(asked("q2"));
			await a.pendingAsks.record(asked("q3", "other"));
			const row = expectStatus(await queue(a, "r1", "q1"), "inserted").row;
			await a.pendingAsks.endForTarget("other");
			assert.deepEqual(await b.pendingAsks.takeOpenForSender(ASKER), { status: "taken", asks: [asked("q2")] });
			assert.deepEqual(await b.pendingAsks.takeOpenForSender(ASKER), { status: "taken", asks: [] }, "taken once");
			assert.deepEqual(
				await b.pendingAsks.pruneSender(ASKER),
				{ status: "pruned", removed: 1 },
				"the ended one goes",
			);
			assert.deepEqual(await a.pendingAsks.matchesReply(routeOf("q1")), { status: "claimed" }, "the claim stays");
			const [delivery] = await claimRows(a, "broker-a");
			assert.deepEqual(
				await a.pendingAsks.beginHandoff({
					route: routeOf("q1"),
					sequence: row.sequence,
					delivery: delivery!.claim,
				}),
				{ status: "handed" },
				"and its reply is still handed over",
			);
		},
	);

	check(
		"owners of a route leave a claimed one alone, and its generation advances without losing the claim",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			await a.pendingAsks.record(asked("q1"));
			await a.pendingAsks.record(asked("q2"));
			const row = expectStatus(await queue(a, "r1", "q1"), "inserted").row;
			const advanced = await b.pendingAsks.record(asked("q1"), { advanceGeneration: true });
			assert.equal(advanced.status, "duplicate");
			const order = (advanced as { readonly order?: number }).order;
			assert.equal(typeof order, "number");
			assert.deepEqual(await a.pendingAsks.matchesReply(routeOf("q1")), { status: "claimed" }, "the claim stays");
			assert.deepEqual(await b.pendingAsks.releaseRoute(routeOf("q1"), order), { status: "no-match" });
			assert.deepEqual(await b.pendingAsks.releaseRoute(routeOf("q1")), { status: "no-match" });
			assert.deepEqual(await b.pendingAsks.listForSender(ASKER), { status: "listed", asks: [asked("q2")] });
			assert.deepEqual(await b.pendingAsks.takeForTarget(REPLIER), { status: "taken", asks: [asked("q2")] });
			await a.pendingAsks.record(asked("q3", "child"));
			expectStatus(await queue(a, "r3", "q3", "reply", "child"), "inserted");
			assert.deepEqual(
				await a.pendingAsks.parkForTarget("child", { ownerSessionId: "owner", reservationKey: "released:child" }),
				{
					status: "parked",
					parked: 1,
				},
			);
			assert.deepEqual(
				await b.pendingAsks.rebindParked({ ownerSessionId: "owner", reservationKey: "released:child" }, "child-2"),
				{
					status: "rebound",
					asks: [],
				},
			);
			assert.deepEqual(await b.pendingAsks.takeParked("owner"), { status: "taken", asks: [] });
			assert.deepEqual(await a.pendingAsks.matchesReply(routeOf("q3", "child")), { status: "claimed" });
			// The claim still hands its reply over after the generation advanced.
			const [delivery] = await claimRows(a, "broker-a");
			assert.equal(delivery!.row.sequence, row.sequence);
			assert.deepEqual(
				await a.pendingAsks.beginHandoff({
					route: routeOf("q1"),
					sequence: row.sequence,
					delivery: delivery!.claim,
				}),
				{ status: "handed" },
			);
		},
	);

	check(
		"terminal claim sweep settles delivered and post-handoff failures, reopens pre-handoff failures, and outbox.prune keeps referenced rows",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			// 1. Delivered outbox row whose settleClaim did not run: prune keeps it; sweep settles; next prune removes it.
			await a.pendingAsks.record(asked("q-del"));
			const delRow = expectStatus(await queue(a, "r-del", "q-del"), "inserted").row;
			const [delDelivery] = await claimRows(b, "broker-b");
			assert.deepEqual(
				await b.pendingAsks.beginHandoff({
					route: routeOf("q-del"),
					sequence: delRow.sequence,
					delivery: delDelivery!.claim,
				}),
				{ status: "handed" },
			);
			expectStatus(await b.outbox.markDelivered(delDelivery!.claim), "delivered");
			assert.equal(await a.outbox.prune(-1), 0, "referenced delivered row stays until sweep settles its route");
			assert.deepEqual(await a.pendingAsks.settleTerminalClaims?.(), { status: "settled", settled: 1, reopened: 0 });
			assert.equal(await b.pendingAsks.isSettled(routeOf("q-del")), true);
			assert.deepEqual(await b.pendingAsks.matchesReply(routeOf("q-del")), { status: "no-match" });
			assert.equal(await a.outbox.prune(-1), 1, "unreferenced delivered row is pruned after sweep");

			// 2. Failed before handoff (+C): prune keeps it; sweep reopens without tombstone; next prune removes it.
			await a.pendingAsks.record(asked("q-pre"));
			expectStatus(await queue(a, "r-pre", "q-pre"), "inserted");
			const [preDelivery] = await claimRows(b, "broker-b");
			expectStatus(await b.outbox.markFailed(preDelivery!.claim, "pre-handoff failure"), "failed");
			assert.equal(await a.outbox.prune(-1), 0, "referenced pre-handoff failed row stays until sweep");
			assert.deepEqual(await a.pendingAsks.settleTerminalClaims?.(), { status: "settled", settled: 0, reopened: 1 });
			assert.equal(await b.pendingAsks.isSettled(routeOf("q-pre")), false);
			assert.deepEqual(await b.pendingAsks.matchesReply(routeOf("q-pre")), { status: "match" });
			assert.equal(await a.outbox.prune(-1), 1);

			// 3. Failed after possible handoff (-C): prune keeps it; sweep closes with tombstone; next prune removes it.
			await a.pendingAsks.record(asked("q-post"));
			const postRow = expectStatus(await queue(a, "r-post", "q-post"), "inserted").row;
			const [postDelivery] = await claimRows(b, "broker-b");
			assert.deepEqual(
				await b.pendingAsks.beginHandoff({
					route: routeOf("q-post"),
					sequence: postRow.sequence,
					delivery: postDelivery!.claim,
				}),
				{ status: "handed" },
			);
			expectStatus(await b.outbox.markFailed(postDelivery!.claim, "post-handoff failure"), "failed");
			assert.equal(await a.outbox.prune(-1), 0, "referenced post-handoff failed row stays until sweep");
			assert.deepEqual(await a.pendingAsks.settleTerminalClaims?.(), { status: "settled", settled: 1, reopened: 0 });
			assert.equal(await b.pendingAsks.isSettled(routeOf("q-post")), true);
			assert.deepEqual(await b.pendingAsks.matchesReply(routeOf("q-post")), { status: "no-match" });
			assert.equal(await a.outbox.prune(-1), 1);
		},
	);

	check(
		"a failure claim that failed before handoff can be replaced on retry with a fresh sequence, while old-sequence settle/reopen is a no-op",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			await a.pendingAsks.record(asked("q-fail-retry"));
			assert.deepEqual(await a.pendingAsks.endForTarget(REPLIER), {
				status: "listed",
				asks: [asked("q-fail-retry")],
			});
			assert.deepEqual(await a.pendingAsks.matchesReply(routeOf("q-fail-retry")), { status: "ended" });

			// First failure claim fails before handoff (+C), e.g. expired undelivered.
			const first = expectStatus(await queue(a, "ended:q-fail-retry", "q-fail-retry", "failure"), "inserted").row;
			const [firstDelivery] = await claimRows(b, "broker-b");
			expectStatus(await b.outbox.markFailed(firstDelivery!.claim, "expired undelivered"), "failed");
			assert.deepEqual(await b.pendingAsks.settleTerminalClaims?.(), { status: "settled", settled: 0, reopened: 1 });
			assert.deepEqual(await b.pendingAsks.matchesReply(routeOf("q-fail-retry")), { status: "ended" });
			assert.deepEqual(await b.pendingAsks.listEnded(0), { status: "listed", asks: [asked("q-fail-retry")] });

			// Retry with the same message id & digest replaces the failed row with a strictly greater sequence.
			const retry = expectStatus(await queue(b, "ended:q-fail-retry", "q-fail-retry", "failure"), "inserted").row;
			assert.ok(retry.sequence > first.sequence, `expected new sequence > ${first.sequence}, got ${retry.sequence}`);
			assert.deepEqual(await a.pendingAsks.listEnded(0), { status: "listed", asks: [] });
			// Late settle/reopen for the old sequence is a total no-op and does not disturb the new claim.
			const staleRef = { route: routeOf("q-fail-retry"), sequence: first.sequence, replyId: first.messageId };
			assert.deepEqual(await a.pendingAsks.reopenClaim(staleRef), { status: "no-match" });
			assert.deepEqual(await a.pendingAsks.settleClaim(staleRef), { status: "no-match" });
			assert.equal(await a.pendingAsks.isSettled(routeOf("q-fail-retry")), false);

			// Once handed off (-C) and failed, sweep closes with a tombstone and a retry cannot replace the failed row.
			const [retryDelivery] = await claimRows(a, "broker-a");
			assert.equal(retryDelivery!.row.sequence, retry.sequence);
			assert.deepEqual(
				await a.pendingAsks.beginHandoff({
					route: routeOf("q-fail-retry"),
					sequence: retry.sequence,
					delivery: retryDelivery!.claim,
				}),
				{ status: "handed" },
			);
			expectStatus(await a.outbox.markFailed(retryDelivery!.claim, "post-handoff failure"), "failed");
			assert.deepEqual(await b.pendingAsks.settleTerminalClaims?.(), { status: "settled", settled: 1, reopened: 0 });
			assert.equal(await a.pendingAsks.isSettled(routeOf("q-fail-retry")), true);
			assert.deepEqual(await queue(a, "ended:q-fail-retry", "q-fail-retry", "failure"), { status: "unclaimable" });
			const preserved = await a.outbox.read("ended:q-fail-retry");
			assert.ok(
				preserved.status === "found" &&
					preserved.row.sequence === retry.sequence &&
					preserved.row.state === "failed",
			);
		},
	);
}

export function registerReleasedAskStoreConformance(
	runner: MultiNodeConformanceRunner,
	name: string,
	open: OpenSharedStoreFixture<ReleasedAskStore>,
): void {
	const check = withShared(runner, `${name} released asks`, open);
	const KEEP_MS = 3_600_000;
	const asked = (questionId: string, replierSessionId = "replier", childName = " Worker\t1 ") => ({
		questionId,
		askerSessionId: "asker",
		replierSessionId,
		childName,
		ownerSessionId: "owner",
	});
	const by = (questionId: string, replyMessageId: string, replierSessionId = "replier") => ({
		questionId,
		replierSessionId,
		replyMessageId,
	});

	check("keeps an ask once, verbatim, and finds it only under its replier", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		assert.deepEqual(await a.keep([asked("q1"), asked("q2", "other-replier")], KEEP_MS), { status: "kept", kept: 2 });
		assert.deepEqual(await b.keep([asked("q1", "replier", "renamed"), asked("q3")], KEEP_MS), {
			status: "kept",
			kept: 1,
		});
		assert.deepEqual(await b.keep([], KEEP_MS), { status: "kept", kept: 0 });
		assert.deepEqual(await b.lookup({ questionId: "q1", replierSessionId: "replier" }), {
			status: "found",
			ask: { ...asked("q1"), state: "open" },
		});
		assert.deepEqual(await a.lookup({ questionId: "q2", replierSessionId: "replier" }), { status: "missing" });
		assert.deepEqual(await a.lookup({ questionId: "q2", replierSessionId: "other-replier" }), {
			status: "found",
			ask: { ...asked("q2", "other-replier"), state: "open" },
		});
	});

	check(
		"lists the asks still open to a replier, oldest first, and none claimed or past their deadline (#4852)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			await a.keep([asked("q1"), asked("q2"), asked("q3"), asked("q4", "other-replier")], KEEP_MS);
			await a.keep([asked("lapsed")], -1);
			await b.claim(by("q2", "reply-1"));
			assert.deepEqual(await b.openForReplier("replier"), {
				status: "listed",
				asks: [
					{ ...asked("q1"), state: "open" },
					{ ...asked("q3"), state: "open" },
				],
			});
			assert.deepEqual(await a.openForReplier("nobody"), { status: "listed", asks: [] });
			assert.deepEqual(await a.openForReplier(""), { status: "invalid", reason: "empty-session-id" });
		},
	);

	check("lets exactly one reply claim an ask, and answers that reply's retries", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await a.keep([asked("q1")], KEEP_MS);
		const claimed = { ...asked("q1"), state: "claimed", replyMessageId: "reply-1" };
		assert.deepEqual(await a.claim(by("q1", "reply-1")), { status: "claimed", ask: claimed });
		assert.deepEqual(await b.claim(by("q1", "reply-1")), { status: "claimed", ask: claimed });
		assert.deepEqual(await b.claim(by("q1", "reply-2")), { status: "taken", ask: claimed });
		assert.deepEqual(await b.lookup({ questionId: "q1", replierSessionId: "replier" }), {
			status: "found",
			ask: claimed,
		});
		assert.deepEqual(await a.claim(by("q1", "reply-1", "someone-else")), { status: "missing" });
		assert.deepEqual(await b.answer(by("q1", "reply-2")), { status: "stale" });
		assert.deepEqual(await b.answer(by("q1", "reply-1")), { status: "settled" });
		assert.deepEqual(await a.answer(by("q1", "reply-1")), { status: "settled" });
		const answered = { ...claimed, state: "answered" };
		assert.deepEqual(await a.claim(by("q1", "reply-1")), { status: "claimed", ask: answered });
		assert.deepEqual(await a.claim(by("q1", "reply-2")), { status: "taken", ask: answered });
		assert.deepEqual(await a.reopen(by("q1", "reply-1")), { status: "stale" });
		assert.deepEqual(await a.answer(by("missing", "reply-1")), { status: "missing" });
	});

	check("reopens an ask only for the reply that claimed it", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await a.keep([asked("q1")], KEEP_MS);
		await a.claim(by("q1", "reply-1"));
		assert.deepEqual(await b.reopen(by("q1", "reply-2")), { status: "stale" });
		assert.deepEqual(await b.reopen(by("q1", "reply-1")), { status: "settled" });
		assert.deepEqual(await a.lookup({ questionId: "q1", replierSessionId: "replier" }), {
			status: "found",
			ask: { ...asked("q1"), state: "open" },
		});
		assert.deepEqual(await a.reopen(by("q1", "reply-1")), { status: "stale" });
		assert.deepEqual(await a.answer(by("q1", "reply-1")), { status: "stale" });
		assert.deepEqual(await a.claim(by("q1", "reply-2")), {
			status: "claimed",
			ask: { ...asked("q1"), state: "claimed", replyMessageId: "reply-2" },
		});
		assert.deepEqual(await b.reopen(by("missing", "reply-1")), { status: "missing" });
	});

	check("loses an open ask at its deadline but keeps a claimed one until it is pruned", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await a.keep([asked("open-past-deadline")], -1);
		await a.keep([asked("claimed-then-lapsed")], RENEWAL_GAP_MS);
		assert.equal(
			(await b.claim(by("claimed-then-lapsed", "reply-1"))).status,
			"claimed",
			"claimed before its deadline",
		);
		await a.keep([asked("open-in-time")], KEEP_MS);
		await sleep(RENEWAL_GAP_MS + RENEWAL_GAP_MS / 2);
		assert.deepEqual(await b.lookup({ questionId: "open-past-deadline", replierSessionId: "replier" }), {
			status: "missing",
		});
		assert.deepEqual(await b.claim(by("open-past-deadline", "reply-1")), { status: "missing" });
		assert.deepEqual(await a.claim(by("claimed-then-lapsed", "reply-2")), {
			status: "taken",
			ask: { ...asked("claimed-then-lapsed"), state: "claimed", replyMessageId: "reply-1" },
		});
		assert.equal(await b.prune(KEEP_MS), 0);
		assert.equal(await b.prune(0), 2);
		assert.deepEqual(await a.claim(by("claimed-then-lapsed", "reply-1")), { status: "missing" });
		assert.deepEqual((await a.lookup({ questionId: "open-in-time", replierSessionId: "replier" })).status, "found");
	});

	check(
		"lets a reply take over only a claim its holder abandoned, and only from that holder (#4386)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			await a.keep([asked("q1"), asked("q2")], KEEP_MS);
			await a.claim(by("q1", "abandoned"));
			const over = (replyMessageId: string, staleReplyMessageId: string, staleAfterMs: number) => ({
				...by("q1", replyMessageId),
				staleReplyMessageId,
				staleAfterMs,
			});
			const heldBy = (replyMessageId: string) => ({ ...asked("q1"), state: "claimed", replyMessageId });
			assert.deepEqual(await b.supersede(over("new", "abandoned", LIVE_MS)), {
				status: "taken",
				ask: heldBy("abandoned"),
			});
			assert.deepEqual(await b.supersede(over("new", "someone-else", EXPIRED_MS)), {
				status: "taken",
				ask: heldBy("abandoned"),
			});
			assert.deepEqual(await b.supersede(over("abandoned", "someone-else", EXPIRED_MS)), {
				status: "claimed",
				ask: heldBy("abandoned"),
			});
			await sleep(RENEWAL_GAP_MS);
			const newClaimStarted = Date.now();
			assert.deepEqual(await b.supersede(over("new", "abandoned", RENEWAL_GAP_MS / 2)), {
				status: "claimed",
				ask: heldBy("new"),
			});
			assert.deepEqual(await a.supersede(over("newer", "abandoned", EXPIRED_MS)), {
				status: "taken",
				ask: heldBy("new"),
			});
			// Younger than the elapsed time since it was made, by a margin no older claim could pass.
			const freshWindow = Date.now() - newClaimStarted + RENEWAL_GAP_MS / 2;
			assert.deepEqual(await a.supersede(over("newer", "new", freshWindow)), {
				status: "taken",
				ask: heldBy("new"),
			});
			assert.deepEqual(await a.answer(by("q1", "new")), { status: "settled" });
			assert.deepEqual(await a.supersede(over("newer", "new", EXPIRED_MS)), {
				status: "taken",
				ask: { ...heldBy("new"), state: "answered" },
			});
			assert.deepEqual(await b.supersede({ ...over("x", "y", EXPIRED_MS), questionId: "q2" }), {
				status: "taken",
				ask: { ...asked("q2"), state: "open" },
			});
			assert.deepEqual(await b.supersede({ ...over("x", "y", EXPIRED_MS), questionId: "missing" }), {
				status: "missing",
			});
			const empty = (reason: string) => ({ status: "invalid", reason });
			assert.deepEqual(await b.supersede(over("x", "", EXPIRED_MS)), empty("empty-message-id"));
			assert.deepEqual(await b.supersede(over("", "y", EXPIRED_MS)), empty("empty-message-id"));
			assert.deepEqual(
				await b.supersede({ ...over("x", "y", EXPIRED_MS), replierSessionId: "" }),
				empty("empty-session-id"),
			);
		},
	);

	check("a new claim of a reopened ask starts its age afresh (#4386)", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await a.keep([asked("q1")], KEEP_MS);
		await a.claim(by("q1", "first"));
		await sleep(RENEWAL_GAP_MS);
		assert.deepEqual(await b.reopen(by("q1", "first")), { status: "settled" });
		const secondClaimStarted = Date.now();
		await b.claim(by("q1", "second"));
		// The first claim's age, carried over, would exceed this window by at least RENEWAL_GAP_MS / 2.
		const freshWindow = Date.now() - secondClaimStarted + RENEWAL_GAP_MS / 2;
		assert.deepEqual(
			await a.supersede({ ...by("q1", "third"), staleReplyMessageId: "second", staleAfterMs: freshWindow }),
			{ status: "taken", ask: { ...asked("q1"), state: "claimed", replyMessageId: "second" } },
		);
	});

	check("rejects empty identifiers before writing anything", async (connect) => {
		const a = await connect();
		const empty = (reason: string) => ({ status: "invalid", reason });
		assert.deepEqual(await a.keep([asked("q1"), asked("")], KEEP_MS), empty("empty-message-id"));
		assert.deepEqual(await a.keep([{ ...asked("q1"), askerSessionId: "" }], KEEP_MS), empty("empty-session-id"));
		assert.deepEqual(await a.keep([asked("q1", "")], KEEP_MS), empty("empty-session-id"));
		assert.deepEqual(await a.keep([asked("q1", "replier", "")], KEEP_MS), empty("empty-child-name"));
		assert.deepEqual(await a.keep([{ ...asked("q1"), ownerSessionId: "" }], KEEP_MS), empty("empty-session-id"));
		assert.deepEqual(await a.lookup({ questionId: "q1", replierSessionId: "replier" }), { status: "missing" });
		assert.deepEqual(await a.lookup({ questionId: "", replierSessionId: "replier" }), empty("empty-message-id"));
		assert.deepEqual(await a.lookup({ questionId: "q1", replierSessionId: "" }), empty("empty-session-id"));
		await a.keep([asked("q1")], KEEP_MS);
		for (const write of [a.claim, a.answer, a.reopen]) {
			assert.deepEqual(await write(by("q1", "")), empty("empty-message-id"));
			assert.deepEqual(await write(by("", "reply-1")), empty("empty-message-id"));
			assert.deepEqual(await write(by("q1", "reply-1", "")), empty("empty-session-id"));
		}
		assert.deepEqual(await a.lookup({ questionId: "q1", replierSessionId: "replier" }), {
			status: "found",
			ask: { ...asked("q1"), state: "open" },
		});
	});
}

export function registerSentMessageAuthorityConformance(
	runner: MultiNodeConformanceRunner,
	name: string,
	open: OpenSharedStoreFixture<SentMessageAuthority>,
): void {
	const check = withShared(runner, `${name} sent messages`, open);
	const route = { targetSessionId: "recipient-session", senderGroupIdentity: "team" };

	check("recognizes a same-id retry through another broker and refuses a different payload", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const key = { messageId: "m1", digest: "d1" };
		const reservedRoute = { ...route };
		assert.deepEqual(await a.reserve({ ...key, targetIdentity: RECIPIENT, questionRoute: reservedRoute }), {
			status: "reserved",
		});
		Reflect.set(reservedRoute, "targetSessionId", "mutated after reserve");
		assert.deepEqual(await b.reserve({ ...key, targetIdentity: RECIPIENT }), { status: "match", state: "reserved" });
		assert.deepEqual(await b.reserve({ ...key, digest: "d2", targetIdentity: RECIPIENT }), { status: "conflict" });
		const found = expectStatus(await b.lookup(key), "match");
		assert.deepEqual(found, { status: "match", state: "reserved", targetIdentity: RECIPIENT, questionRoute: route });
		Reflect.set(found.questionRoute!, "senderGroupIdentity", "mutated after lookup");
		assert.deepEqual(await b.lookup(key), {
			status: "match",
			state: "reserved",
			targetIdentity: RECIPIENT,
			questionRoute: route,
		});
		assert.deepEqual(await b.accept({ ...key, digest: "d2" }), { status: "conflict" });
		assert.deepEqual(await b.accept(key), { status: "accepted" });
		assert.deepEqual(await a.accept(key), { status: "accepted" });
		assert.deepEqual(await a.reserve({ ...key, targetIdentity: RECIPIENT }), { status: "match", state: "accepted" });
		assert.deepEqual(await a.lookup({ ...key, digest: "d2" }), { status: "conflict" });
		assert.deepEqual(await a.lookup({ messageId: "unknown", digest: "d1" }), { status: "miss" });
		assert.deepEqual(await a.accept({ messageId: "unknown", digest: "d1" }), { status: "missing" });
		await a.reserve({ messageId: "plain", digest: "d", targetIdentity: OTHER_RECIPIENT });
		assert.deepEqual(await b.lookup({ messageId: "plain", digest: "d" }), {
			status: "match",
			state: "reserved",
			targetIdentity: OTHER_RECIPIENT,
		});
	});

	check("forgets a failed reservation so a retry is new, and prunes old records", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const key = { messageId: "m1", digest: "d1" };
		await a.reserve({ ...key, targetIdentity: RECIPIENT });
		assert.deepEqual(await b.forget({ ...key, digest: "d2" }), { status: "conflict" });
		assert.deepEqual(await b.forget(key), { status: "forgotten" });
		assert.deepEqual(await a.lookup(key), { status: "miss" });
		assert.deepEqual(await a.forget(key), { status: "missing" });
		assert.deepEqual(await a.reserve({ ...key, targetIdentity: RECIPIENT }), { status: "reserved" });
		assert.equal(await b.prune(LIVE_MS), 0);
		assert.equal(await b.prune(EXPIRED_MS), 1);
		assert.deepEqual(await a.lookup(key), { status: "miss" });
	});

	check("rejects empty identifiers", async (connect) => {
		const a = await connect();
		const empty = (reason: string) => ({ status: "invalid", reason });
		assert.deepEqual(
			await a.reserve({ messageId: "", digest: "d", targetIdentity: RECIPIENT }),
			empty("empty-message-id"),
		);
		assert.deepEqual(
			await a.reserve({ messageId: "m1", digest: "d", targetIdentity: "" }),
			empty("empty-target-identity"),
		);
		assert.deepEqual(await a.accept({ messageId: "", digest: "d" }), empty("empty-message-id"));
		assert.deepEqual(await a.lookup({ messageId: "", digest: "d" }), empty("empty-message-id"));
		assert.deepEqual(await a.forget({ messageId: "", digest: "d" }), empty("empty-message-id"));
		assert.deepEqual(await a.lookup({ messageId: "m1", digest: "d" }), { status: "miss" });
	});
}

/** S5 amendment (spec §14): sessions brokers hosted, so a send to one with no live presence is queued. */
export function registerKnownSessionStoreConformance(
	runner: MultiNodeConformanceRunner,
	name: string,
	open: OpenSharedStoreFixture<KnownSessionStore>,
): void {
	const check = withShared(runner, `${name} known sessions`, open);
	const known = (overrides: Partial<KnownSession> = {}): KnownSession => ({
		targetIdentity: RECIPIENT,
		intercomSessionId: "recipient-session",
		name: "  Réviewer\tÖne ",
		atomicSessionId: "atomic-recipient",
		group: "team",
		groups: ["team", "review crew"],
		...overrides,
	});
	const withoutAge = (sessions: readonly { readonly ageMs: number }[]) =>
		sessions.map(({ ageMs, ...session }) => {
			assert.ok(
				Number.isSafeInteger(ageMs) && ageMs >= 0,
				`ageMs must be a non-negative safe integer, got ${ageMs}`,
			);
			return session;
		});

	check(
		"finds a session recorded through another broker by Intercom id, Atomic id or name, verbatim",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			const recorded = known();
			assert.deepEqual(await a.record(recorded), { status: "recorded" });
			Reflect.set(recorded, "name", "mutated after record");
			const expected = { ...known(), groups: ["team", "review crew"] };
			for (const target of ["recipient-session", "atomic-recipient", "  réviewer\töne ", "  RÉVIEWER\tÖNE "]) {
				const found = expectStatus(await b.lookup(target, LIVE_MS), "found");
				assert.deepEqual(withoutAge(found.sessions), [expected], target);
			}
			const found = expectStatus(await b.lookup("recipient-session", LIVE_MS), "found");
			found.sessions[0]?.groups.push("mutated after lookup");
			assert.deepEqual(withoutAge(expectStatus(await a.lookup("recipient-session", LIVE_MS), "found").sessions), [
				expected,
			]);
			for (const target of ["Réviewer", "recipient", "RECIPIENT-SESSION", "unknown"]) {
				assert.deepEqual(await a.lookup(target, LIVE_MS), { status: "found", sessions: [] }, target);
			}
			await a.record({ targetIdentity: OTHER_RECIPIENT, intercomSessionId: "bare", group: "team", groups: [] });
			const bare = expectStatus(await b.lookup("bare", LIVE_MS), "found");
			assert.deepEqual(withoutAge(bare.sessions), [
				{ targetIdentity: OTHER_RECIPIENT, intercomSessionId: "bare", group: "team", groups: [] },
			]);
		},
	);

	check(
		"keeps the recipient attributes that gate delivery, so an offline session is refused as a live one",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			await a.record(known({ recipientPurpose: "control", replyCapability: "terminal" }));
			const found = expectStatus(await b.lookup("recipient-session", LIVE_MS), "found");
			assert.deepEqual(withoutAge(found.sessions), [
				{ ...known(), groups: ["team", "review crew"], recipientPurpose: "control", replyCapability: "terminal" },
			]);
			await a.record(known());
			const replaced = expectStatus(await b.lookup("recipient-session", LIVE_MS), "found");
			assert.deepEqual(withoutAge(replaced.sessions), [{ ...known(), groups: ["team", "review crew"] }]);
		},
	);

	check("replaces an identity's record in place, keeping its first-record order", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await a.record(known({ intercomSessionId: "z-9", name: "shared" }));
		await b.record(known({ targetIdentity: THIRD_RECIPIENT, intercomSessionId: "a-1", name: "shared" }));
		await b.record(known({ intercomSessionId: "m-5", name: "shared", groups: ["elsewhere"] }));
		const found = expectStatus(await a.lookup("shared", LIVE_MS), "found");
		assert.deepEqual(
			found.sessions.map((session) => [session.targetIdentity, session.intercomSessionId, session.groups]),
			[
				[RECIPIENT, "m-5", ["elsewhere"]],
				[THIRD_RECIPIENT, "a-1", ["team", "review crew"]],
			],
		);
		assert.deepEqual(await a.lookup("z-9", LIVE_MS), { status: "found", sessions: [] });
	});

	check(
		"lists a session marked lost once it has been lost long enough, until it is recorded again (#5154)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			await a.record(known());
			await a.record(known({ targetIdentity: OTHER_RECIPIENT, intercomSessionId: "other-session" }));
			assert.deepEqual(await b.listLost(0), [], "nothing lost yet");

			await b.markLost([RECIPIENT, THIRD_RECIPIENT]);
			assert.deepEqual(
				withoutAge(await a.listLost(0)),
				[{ ...known(), groups: ["team", "review crew"] }],
				"only a recorded identity is marked",
			);
			assert.deepEqual(await a.listLost(LIVE_MS), [], "not lost long enough");
			await a.markLost([]);

			await a.record(known());
			assert.deepEqual(await b.listLost(0), [], "recording it again clears the mark");
		},
	);

	check("ignores records older than the retention and prunes them", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await a.record(known());
		assert.deepEqual(await b.lookup("recipient-session", EXPIRED_MS), { status: "found", sessions: [] });
		assert.equal(await b.prune(LIVE_MS), 0);
		assert.equal(expectStatus(await b.lookup("recipient-session", LIVE_MS), "found").sessions.length, 1);
		assert.equal(await b.prune(EXPIRED_MS), 1);
		assert.deepEqual(await a.lookup("recipient-session", LIVE_MS), { status: "found", sessions: [] });
	});

	check("grants an Intercom id, on any broker, only to the return address it is bound to", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		assert.deepEqual(await a.binding("id-1", LIVE_MS), { status: "unbound" });
		assert.deepEqual(await a.bind("id-1", "return-1", LIVE_MS), { status: "bound" });
		assert.deepEqual(await b.bind("id-1", "return-2", LIVE_MS), { status: "refused", returnAddress: "return-1" });
		assert.deepEqual(await b.bind("id-1", "return-1", LIVE_MS), { status: "bound" });
		assert.deepEqual(await b.binding("id-1", LIVE_MS), { status: "bound", returnAddress: "return-1" });
		assert.deepEqual(await b.bind("id-2", "", LIVE_MS), { status: "bound" });
		assert.deepEqual(await a.bind("id-2", "return-1", LIVE_MS), { status: "refused", returnAddress: "" });
	});

	check("binds an id first to the return address of its earliest known record", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await a.record(known());
		await a.record(known({ targetIdentity: OTHER_RECIPIENT, atomicSessionId: "atomic-other" }));
		assert.deepEqual(await b.bind("recipient-session", "atomic-other", LIVE_MS), {
			status: "refused",
			returnAddress: "atomic-recipient",
		});
		assert.deepEqual(await b.bind("recipient-session", "atomic-recipient", LIVE_MS), { status: "bound" });
		await a.record({ targetIdentity: THIRD_RECIPIENT, intercomSessionId: "bare", group: "team", groups: [] });
		assert.deepEqual(await b.bind("bare", "return-1", LIVE_MS), { status: "refused", returnAddress: "" });
		assert.deepEqual(await b.bind("expired", "return-1", EXPIRED_MS), { status: "bound" });
	});

	check("lets a binding older than the retention go, and prunes it", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		await a.bind("id-1", "return-1", LIVE_MS);
		assert.deepEqual(await b.binding("id-1", EXPIRED_MS), { status: "unbound" });
		await b.prune(LIVE_MS);
		assert.deepEqual(await b.binding("id-1", LIVE_MS), { status: "bound", returnAddress: "return-1" });
		await b.prune(EXPIRED_MS);
		assert.deepEqual(await a.binding("id-1", LIVE_MS), { status: "unbound" });
		await a.bind("id-2", "return-1", LIVE_MS);
		assert.deepEqual(await b.bind("id-2", "return-2", EXPIRED_MS), { status: "bound" });
		assert.deepEqual(await a.binding("id-2", LIVE_MS), { status: "bound", returnAddress: "return-2" });
	});

	check("rejects empty identifiers", async (connect) => {
		const a = await connect();
		const empty = (reason: string) => ({ status: "invalid", reason });
		assert.deepEqual(await a.bind("", "return-1", LIVE_MS), empty("empty-session-id"));
		assert.deepEqual(await a.binding("", LIVE_MS), empty("empty-session-id"));
		assert.deepEqual(await a.record(known({ targetIdentity: "" })), empty("empty-target-identity"));
		assert.deepEqual(await a.record(known({ intercomSessionId: "" })), empty("empty-session-id"));
		assert.deepEqual(await a.record(known({ group: "" })), empty("empty-group"));
		assert.deepEqual(await a.lookup("", LIVE_MS), empty("empty-target"));
		assert.deepEqual(await a.lookup("recipient-session", LIVE_MS), { status: "found", sessions: [] });
	});
}

/** Collects one subscription's events and waits for the next matching one. */
class WakeUpRecorder {
	readonly events: WakeUpEvent[] = [];
	private readonly waiters: Array<() => void> = [];
	readonly listener: WakeUpListener = (event) => {
		this.events.push(event);
		for (const wake of this.waiters.splice(0)) wake();
	};

	mark(): number {
		return this.events.length;
	}

	hints(): WakeUpHint[] {
		return this.events.flatMap((event) => (event.kind === "hint" ? [event.hint] : []));
	}

	async next(predicate: (event: WakeUpEvent) => boolean, from = 0): Promise<WakeUpEvent> {
		const deadline = Date.now() + WAKE_UP_EVENT_LIMIT_MS;
		for (;;) {
			const found = this.events.slice(from).find(predicate);
			if (found !== undefined) return found;
			const remaining = deadline - Date.now();
			if (remaining <= 0) assert.fail(`no matching wake-up event within ${WAKE_UP_EVENT_LIMIT_MS} ms`);
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, remaining);
				this.waiters.push(() => {
					clearTimeout(timer);
					resolve();
				});
			});
		}
	}
}

async function subscribe(
	bus: WakeUpBus,
	brokerId: string,
): Promise<{ recorder: WakeUpRecorder; subscription: WakeUpSubscription }> {
	const recorder = new WakeUpRecorder();
	const subscription = expectStatus(await bus.subscribe(brokerId, recorder.listener), "subscribed").subscription;
	assert.equal(subscription.brokerId, brokerId);
	return { recorder, subscription };
}

const isHintFor = (brokerId: string, reason: WakeUpHint["reason"]) => (event: WakeUpEvent) =>
	event.kind === "hint" && event.hint.brokerId === brokerId && event.hint.reason === reason;

export function registerWakeUpBusConformance(
	runner: MultiNodeConformanceRunner,
	name: string,
	open: OpenWakeUpBusFixture,
): void {
	const check = (label: string, body: (fixture: WakeUpBusFixture) => Promise<void>) => {
		runner(`${name} wake-up bus: ${label}`, async () => {
			const fixture = await open();
			try {
				await body(fixture);
			} finally {
				await fixture.close();
			}
		});
	};

	check("starts every subscription with a resync so the broker catches up", async (fixture) => {
		const bus = await fixture.connect();
		const { recorder } = await subscribe(bus, "broker-a");
		await recorder.next((event) => event.kind === "resync");
		assert.deepEqual(recorder.events[0], { kind: "resync", cause: "subscribed" });
	});

	check("delivers a hint only to the addressed broker, carrying nothing but the hint", async (fixture) => {
		const [a, b] = [await fixture.connect(), await fixture.connect()];
		const onA = await subscribe(a, "broker-a");
		const onB = await subscribe(b, "broker-b");
		const toB: WakeUpHint = { brokerId: "broker-b", reason: "outbox", version: 3 };
		assert.deepEqual(await a.publish(toB), { status: "published" });
		assert.deepEqual(await onB.recorder.next(isHintFor("broker-b", "outbox")), { kind: "hint", hint: toB });
		const toA: WakeUpHint = { brokerId: "broker-a", reason: "outcome", version: 4 };
		assert.deepEqual(await b.publish(toA), { status: "published" });
		assert.deepEqual(await onA.recorder.next(isHintFor("broker-a", "outcome")), { kind: "hint", hint: toA });
		assert.ok(onA.recorder.hints().every((hint) => hint.brokerId === "broker-a"));
		assert.ok(onB.recorder.hints().every((hint) => hint.brokerId === "broker-b"));
	});

	check("treats a hint for a broker with no subscriber as a harmless no-op", async (fixture) => {
		const bus = await fixture.connect();
		const result = await bus.publish({ brokerId: "broker-without-subscriber", reason: "outbox", version: 1 });
		assert.ok(result.status === "published" || result.status === "unavailable");
	});

	check("resyncs after a reconnect and keeps delivering hints", async (fixture) => {
		const [a, b] = [await fixture.connect(), await fixture.connect()];
		const { recorder } = await subscribe(b, "broker-b");
		await recorder.next((event) => event.kind === "resync");
		const mark = recorder.mark();
		await fixture.interrupt(b);
		assert.deepEqual(await recorder.next((event) => event.kind === "resync", mark), {
			kind: "resync",
			cause: "reconnected",
		});
		const hint: WakeUpHint = { brokerId: "broker-b", reason: "outbox", version: 9 };
		const afterReconnect = recorder.mark();
		await a.publish(hint);
		assert.deepEqual(await recorder.next(isHintFor("broker-b", "outbox"), afterReconnect), { kind: "hint", hint });
	});

	check(
		"stops delivering after a subscription or connection closes, and refuses a later subscribe",
		async (fixture) => {
			const [a, b] = [await fixture.connect(), await fixture.connect()];
			const closed = await subscribe(b, "broker-b");
			await closed.recorder.next((event) => event.kind === "resync");
			await closed.subscription.close();
			await closed.subscription.close();
			const mark = closed.recorder.mark();
			await a.publish({ brokerId: "broker-b", reason: "outbox", version: 1 });
			await sleep(CLOSED_SUBSCRIPTION_QUIET_MS);
			assert.equal(closed.recorder.mark(), mark);
			const open = await subscribe(b, "broker-b");
			await open.recorder.next((event) => event.kind === "resync");
			await b.close();
			await b.close();
			const openMark = open.recorder.mark();
			await a.publish({ brokerId: "broker-b", reason: "outbox", version: 2 });
			await sleep(CLOSED_SUBSCRIPTION_QUIET_MS);
			assert.equal(open.recorder.mark(), openMark);
			assert.deepEqual(await b.publish({ brokerId: "broker-a", reason: "outbox", version: 1 }), {
				status: "unavailable",
			});
			assert.deepEqual(await b.subscribe("broker-b", () => {}), { status: "unavailable" });
		},
	);

	check("delivers each hint published at once from several connections exactly once (#6560)", async (fixture) => {
		const publishers = [await fixture.connect(), await fixture.connect(), await fixture.connect()];
		const { recorder } = await subscribe(publishers[0]!, "broker-a");
		await recorder.next((event) => event.kind === "resync");
		const versions = Array.from({ length: 30 }, (_, index) => index + 1);
		const published = await Promise.all(
			versions.map((version) =>
				publishers[version % publishers.length]!.publish({ brokerId: "broker-a", reason: "outbox", version }),
			),
		);
		assert.ok(published.every((result) => result.status === "published"));
		const deadline = performance.now() + CONCURRENT_HINTS_BOUND_MS;
		while (recorder.hints().length < versions.length && performance.now() < deadline) await sleep(20);
		await sleep(CLOSED_SUBSCRIPTION_QUIET_MS);
		assert.deepEqual(
			recorder
				.hints()
				.map((hint) => hint.version)
				.sort((left, right) => left - right),
			versions,
		);
	});

	check("rejects an empty broker id", async (fixture) => {
		const bus = await fixture.connect();
		const empty = { status: "invalid", reason: "empty-broker-id" };
		assert.deepEqual(await bus.publish({ brokerId: "", reason: "outbox", version: 1 }), empty);
		assert.deepEqual(await bus.subscribe("", () => {}), empty);
	});
}

interface SimulatedBroker {
	readonly brokerId: string;
	readonly outbox: OutboxStore;
	readonly asks: PendingAskStore;
	readonly bus: WakeUpBus;
	readonly recorder: WakeUpRecorder;
}

/**
 * Two brokers that share only the store and the bus, as the spec's round trip describes. "Writing a frame to the
 * recipient's socket" is the claimed row's frame; "the recipient acknowledges `received`" is `markDelivered`.
 */
export function registerCrossNodeRoundTripConformance(
	runner: MultiNodeConformanceRunner,
	name: string,
	fixtures: CrossNodeFixtures,
): void {
	const check = (
		label: string,
		body: (a: SimulatedBroker, b: SimulatedBroker, bus: WakeUpBusFixture) => Promise<void>,
	) => {
		runner(`${name} cross-node round trip: ${label}`, async () => {
			const outboxFixture = await fixtures.openOutbox();
			const askFixture = await fixtures.openPendingAsks();
			const busFixture = await fixtures.openBus();
			try {
				const broker = async (brokerId: string): Promise<SimulatedBroker> => {
					const bus = await busFixture.connect();
					const { recorder } = await subscribe(bus, brokerId);
					await recorder.next((event) => event.kind === "resync");
					return {
						brokerId,
						outbox: await outboxFixture.connect(),
						asks: await askFixture.connect(),
						bus,
						recorder,
					};
				};
				await body(await broker("broker-a"), await broker("broker-b"), busFixture);
			} finally {
				await busFixture.close();
				await askFixture.close();
				await outboxFixture.close();
			}
		});
	};
	const send = async (
		origin: SimulatedBroker,
		host: SimulatedBroker,
		targetIdentity: string,
		frame: IntercomDeliveryFrame,
	) => {
		const row = expectStatus(
			await origin.outbox.enqueue({
				targetIdentity,
				originBrokerId: origin.brokerId,
				digest: `digest:${frame.message.id}`,
				frame,
			}),
			"inserted",
		).row;
		await origin.bus.publish({ brokerId: host.brokerId, reason: "outbox", version: row.sequence });
		return row;
	};
	const claimFor = async (host: SimulatedBroker, targetIdentity: string) =>
		expectStatus(
			await host.outbox.claim({ claimantId: host.brokerId, targetIdentity, staleAfterMs: LIVE_MS }),
			"claimed",
		).rows;
	const acknowledge = async (host: SimulatedBroker, claimed: ClaimedOutboxRow) => {
		const row = expectStatus(await host.outbox.markDelivered(claimed.claim), "delivered").row;
		await host.bus.publish({ brokerId: row.originBrokerId, reason: "outcome", version: row.sequence });
		return row;
	};

	check("delivers the local frame across nodes and reports delivered only after the acknowledgement", async (a, b) => {
		const localFrames = [richFrame("z-cross"), frameFor("a-cross", "  plain peer message  ")];
		const mark = b.recorder.mark();
		for (const frame of localFrames) await send(a, b, RECIPIENT, frame);
		await b.recorder.next(isHintFor("broker-b", "outbox"), mark);
		const claimed = await claimFor(b, RECIPIENT);
		assert.deepEqual(
			claimed.map((entry) => entry.row.frame),
			localFrames,
		);
		for (const frame of localFrames) {
			assert.equal(expectStatus(await a.outbox.read(frame.message.id), "found").row.state, "claimed");
		}
		const outcomeMark = a.recorder.mark();
		for (const entry of claimed) await acknowledge(b, entry);
		await a.recorder.next(isHintFor("broker-a", "outcome"), outcomeMark);
		for (const frame of localFrames) {
			assert.equal(expectStatus(await a.outbox.read(frame.message.id), "found").row.state, "delivered");
		}
	});

	check("routes an ask and its reply back across nodes through the shared ask route", async (a, b) => {
		const question = frameFor("ask-1", "Which file?");
		const askFrame: IntercomDeliveryFrame = { ...question, message: { ...question.message, expectsReply: true } };
		const replyRoute = {
			replySenderSessionId: RECIPIENT_SESSION.id,
			replyTargetSessionId: SENDER.id,
			replyTo: "ask-1",
		};
		await send(a, b, RECIPIENT, askFrame);
		const [claimedAsk] = await claimFor(b, RECIPIENT);
		assert.ok(claimedAsk);
		assert.deepEqual(claimedAsk.row.frame, askFrame);
		assert.deepEqual(await b.asks.matchesReply(replyRoute), { status: "no-match" });
		assert.deepEqual(
			await b.asks.record({ senderSessionId: SENDER.id, targetSessionId: RECIPIENT_SESSION.id, messageId: "ask-1" }),
			{ status: "recorded" },
		);
		await acknowledge(b, claimedAsk);
		const replyFrame: IntercomDeliveryFrame = {
			type: "message",
			from: RECIPIENT_SESSION,
			message: {
				id: "reply-1",
				timestamp: 1_700_000_004_000,
				replyTo: "ask-1",
				content: { text: " src/index.ts " },
			},
		};
		assert.deepEqual(await b.asks.matchesReply(replyRoute), { status: "match" });
		const mark = a.recorder.mark();
		await send(b, a, SENDER_IDENTITY, replyFrame);
		await a.recorder.next(isHintFor("broker-a", "outbox"), mark);
		const [claimedReply] = await claimFor(a, SENDER_IDENTITY);
		assert.ok(claimedReply);
		assert.deepEqual(claimedReply.row.frame, replyFrame);
		const outcomeMark = b.recorder.mark();
		await acknowledge(a, claimedReply);
		assert.deepEqual(await a.asks.clearReply(replyRoute), { status: "cleared" });
		await b.recorder.next(isHintFor("broker-b", "outcome"), outcomeMark);
		assert.equal(expectStatus(await b.outbox.read("reply-1"), "found").row.state, "delivered");
		assert.equal(expectStatus(await a.outbox.read("ask-1"), "found").row.state, "delivered");
		assert.deepEqual(await b.asks.matchesReply(replyRoute), { status: "no-match" });
	});

	check("keeps an ask's reply route when its broker stops before marking it delivered", async (a, b) => {
		const question = frameFor("ask-interrupted", "Which branch?");
		const askFrame: IntercomDeliveryFrame = { ...question, message: { ...question.message, expectsReply: true } };
		const ask = { senderSessionId: SENDER.id, targetSessionId: RECIPIENT_SESSION.id, messageId: "ask-interrupted" };
		const replyRoute = {
			replySenderSessionId: RECIPIENT_SESSION.id,
			replyTargetSessionId: SENDER.id,
			replyTo: "ask-interrupted",
		};
		await send(a, b, RECIPIENT, askFrame);
		const [first] = await claimFor(b, RECIPIENT);
		assert.ok(first);
		// The recipient saved the ask: its route is recorded first, then broker B stops before `markDelivered`.
		assert.deepEqual(await b.asks.record(ask), { status: "recorded" });
		assert.deepEqual(await a.asks.matchesReply(replyRoute), { status: "match" });
		assert.equal(expectStatus(await a.outbox.read("ask-interrupted"), "found").row.state, "claimed");
		// The unsettled row is claimed again after the claim expires; repeating both writes is safe.
		const reclaimed = expectStatus(
			await a.outbox.claim({ claimantId: "broker-c", targetIdentity: RECIPIENT, staleAfterMs: EXPIRED_MS }),
			"claimed",
		).rows;
		assert.deepEqual(
			reclaimed.map((entry) => entry.row.messageId),
			["ask-interrupted"],
		);
		assert.deepEqual(await a.asks.record(ask), { status: "duplicate" });
		expectStatus(await a.outbox.markDelivered(reclaimed[0]!.claim), "delivered");
		assert.deepEqual(await b.asks.matchesReply(replyRoute), { status: "match" });
	});

	check("recovers lost wake-ups from the outbox alone, including after a reconnect", async (a, b, bus) => {
		for (const id of ["lost-z", "lost-a", "lost-m"]) {
			expectStatus(await a.outbox.enqueue(request(frameFor(id, id))), "inserted");
		}
		assert.deepEqual(b.recorder.hints(), []);
		assert.deepEqual(
			(await claimFor(b, RECIPIENT)).map((entry) => entry.row.messageId),
			["lost-z", "lost-a", "lost-m"],
		);
		const mark = b.recorder.mark();
		await bus.interrupt(b.bus);
		await b.recorder.next((event) => event.kind === "resync" && event.cause === "reconnected", mark);
		expectStatus(await a.outbox.enqueue(request(frameFor("while-away", "while away"))), "inserted");
		assert.deepEqual(
			(await claimFor(b, RECIPIENT)).map((entry) => entry.row.messageId),
			["while-away"],
		);
	});

	check("collapses coalesced and duplicate wake-ups into one outbox read", async (a, b) => {
		const mark = b.recorder.mark();
		for (const id of ["burst-z", "burst-a", "burst-m"]) await send(a, b, RECIPIENT, frameFor(id, id));
		await b.recorder.next(isHintFor("broker-b", "outbox"), mark);
		const reads = [await claimFor(b, RECIPIENT), await claimFor(b, RECIPIENT), await claimFor(b, RECIPIENT)];
		assert.deepEqual(
			reads.map((rows) => rows.map((entry) => entry.row.messageId)),
			[["burst-z", "burst-a", "burst-m"], [], []],
		);
		await a.bus.publish({ brokerId: "broker-b", reason: "outbox", version: 0 });
		assert.deepEqual(await claimFor(b, OTHER_RECIPIENT), []);
	});
}

interface SimulatedHeldBroker {
	readonly brokerId: string;
	readonly reservations: RestoringReservationStore;
	readonly heldSends: HeldSendStore;
	readonly outbox: OutboxStore;
	readonly bus: WakeUpBus;
	readonly recorder: WakeUpRecorder;
}

const CHILD_IDENTITY = JSON.stringify(["session", "restored-worker"]);
const SENDER_IN_GROUP = { sessionId: SENDER.id, groups: ["team", "Review Crew"] };

/**
 * The held path of the spec's round trip: the sender's broker A sees a child its supervisor restores on broker B,
 * holds the send and owns its dispatch; the broker that ends the hold only records the end and wakes A.
 */
export function registerCrossNodeHeldRoundTripConformance(
	runner: MultiNodeConformanceRunner,
	name: string,
	fixtures: CrossNodeHeldFixtures,
): void {
	const check = (label: string, body: (a: SimulatedHeldBroker, b: SimulatedHeldBroker) => Promise<void>) => {
		runner(`${name} cross-node held round trip: ${label}`, async () => {
			const reservationFixture = await fixtures.openReservations();
			const heldFixture = await fixtures.openHeldSends();
			const outboxFixture = await fixtures.openOutbox();
			const busFixture = await fixtures.openBus();
			try {
				const broker = async (brokerId: string): Promise<SimulatedHeldBroker> => {
					const bus = await busFixture.connect();
					const { recorder } = await subscribe(bus, brokerId);
					await recorder.next((event) => event.kind === "resync");
					return {
						brokerId,
						reservations: await reservationFixture.connect(),
						heldSends: await heldFixture.connect(),
						outbox: await outboxFixture.connect(),
						bus,
						recorder,
					};
				};
				await body(await broker("broker-a"), await broker("broker-b"));
			} finally {
				await busFixture.close();
				await outboxFixture.close();
				await heldFixture.close();
				await reservationFixture.close();
			}
		});
	};
	const heldRequest = (id: string, text: string): HeldSend["request"] => ({
		type: "send",
		to: "worker",
		awaitRestoringRecipient: true,
		attemptId: `attempt-${id}`,
		message: { id, timestamp: 1_700_000_005_000, content: { text } },
	});
	const holdThroughOrigin = async (origin: SimulatedHeldBroker, request: HeldSend["request"]) => {
		const found = expectStatus(await origin.reservations.lookup("worker", SENDER_IN_GROUP, LIVE_MS), "reserved");
		const send: HeldSend = {
			reservationKey: found.reservation.reservationKey,
			originBrokerId: origin.brokerId,
			senderSessionId: SENDER.id,
			request,
		};
		assert.deepEqual(await origin.heldSends.hold(send), { status: "held" });
		return send;
	};
	const wakeOrigins = async (ending: SimulatedHeldBroker, reservationKey: string) => {
		const sends = expectStatus(await ending.heldSends.list(reservationKey), "listed").sends;
		for (const brokerId of new Set(sends.map((send) => send.originBrokerId))) {
			await ending.bus.publish({ brokerId, reason: "outcome", version: 0 });
		}
		return sends;
	};

	check(
		"holds a send for a child restored on another node and delivers it once the child registers there",
		async (a, b) => {
			const reserved = expectStatus(await b.reservations.reserve(reservationRequest()), "reserved");
			assert.deepEqual(await a.reservations.lookup("worker", OUTSIDER, LIVE_MS), { status: "none" });
			const request = heldRequest("held-z", "  held across nodes \u0000 ünï ");
			const send = await holdThroughOrigin(a, request);
			assert.equal(send.reservationKey, RESERVATION_KEY);
			assert.ok(!send.reservationKey.includes("capability-worker"));

			const heldMark = a.recorder.mark();
			assert.deepEqual(
				await b.reservations.consume(reserved.lease.reservationKey, { childTarget: "worker", groups: ["team"] }),
				{
					status: "consumed",
					reservationKeys: [RESERVATION_KEY],
				},
			);
			assert.deepEqual(await wakeOrigins(b, RESERVATION_KEY), [send]);
			await a.recorder.next(isHintFor("broker-a", "outcome"), heldMark);
			assert.deepEqual(await a.reservations.read(RESERVATION_KEY), {
				status: "ended",
				end: { outcome: "consumed" },
			});
			assert.deepEqual(await a.heldSends.drop(request.message.id), { status: "dropped" });
			assert.deepEqual(await b.heldSends.drop(request.message.id), { status: "missing" });
			assert.deepEqual(await a.reservations.lookup("worker", SENDER_IN_GROUP, LIVE_MS), { status: "none" });

			const frame: IntercomDeliveryFrame = { type: "message", from: SENDER, message: request.message };
			const outboxMark = b.recorder.mark();
			const row = expectStatus(
				await a.outbox.enqueue({
					targetIdentity: CHILD_IDENTITY,
					originBrokerId: a.brokerId,
					digest: "digest:held-z",
					frame,
				}),
				"inserted",
			).row;
			await a.bus.publish({ brokerId: b.brokerId, reason: "outbox", version: row.sequence });
			await b.recorder.next(isHintFor("broker-b", "outbox"), outboxMark);
			const [claimed] = expectStatus(
				await b.outbox.claim({ claimantId: b.brokerId, targetIdentity: CHILD_IDENTITY, staleAfterMs: LIVE_MS }),
				"claimed",
			).rows;
			assert.ok(claimed);
			assert.deepEqual(claimed.row.frame, frame);
			const outcomeMark = a.recorder.mark();
			expectStatus(await b.outbox.markDelivered(claimed.claim), "delivered");
			await b.bus.publish({ brokerId: a.brokerId, reason: "outcome", version: row.sequence });
			await a.recorder.next(isHintFor("broker-a", "outcome"), outcomeMark);
			assert.equal(expectStatus(await a.outbox.read("held-z"), "found").row.state, "delivered");
			assert.deepEqual(await a.heldSends.list(RESERVATION_KEY), { status: "listed", sends: [] });
		},
	);

	check("refuses a held send with the gone reason its supervisor reports on another node", async (a, b) => {
		const { lease } = expectStatus(await b.reservations.reserve(reservationRequest()), "reserved");
		const request = heldRequest("held-gone", "are you there?");
		const send = await holdThroughOrigin(a, request);
		const gone = "Subagent `Worker` did not survive the restart and is gone.";
		const mark = a.recorder.mark();
		assert.deepEqual(await b.reservations.release(lease, { gone }), { status: "gone" });
		assert.deepEqual(await wakeOrigins(b, RESERVATION_KEY), [send]);
		await a.recorder.next(isHintFor("broker-a", "outcome"), mark);
		assert.equal(expectStatus(await a.reservations.read(RESERVATION_KEY), "active").reservation.gone, gone);
		assert.deepEqual(await a.heldSends.drop(request.message.id), { status: "dropped" });
		const later = expectStatus(await a.reservations.lookup("atomic-session-7", SENDER_IN_GROUP, LIVE_MS), "gone");
		assert.equal(later.reservation.gone, gone);
		assert.deepEqual(await a.outbox.read("held-gone"), { status: "missing" });
	});
}

/**
 * One broker's handles on the stores a returning session's registration and a queued row use, and its wake-up bus, on
 * one database.
 */
export interface ReturningSessionStores {
	readonly leases: BrokerLeaseStore;
	readonly knownSessions: KnownSessionStore;
	readonly outbox: OutboxStore;
	readonly bus: WakeUpBus;
}

/**
 * #5607: what the stores give a returning session whose broker stalled. A row queued for an offline recipient reports
 * the broker its presence names as the row is written, and a claim that went unanswered keeps its id only while the
 * binding is still the claim's and no other broker holds the session's live presence.
 */
export function registerReturningSessionConformance(
	runner: MultiNodeConformanceRunner,
	name: string,
	open: OpenSharedStoreFixture<ReturningSessionStores>,
): void {
	const opened = withShared(runner, `${name} returning sessions`, open);
	// Every handle's wake-up bus is closed with the test, whatever it used.
	const check = (label: string, body: (connect: () => Promise<ReturningSessionStores>) => Promise<void>) =>
		opened(label, async (connect) => {
			const handles: ReturningSessionStores[] = [];
			try {
				await body(async () => {
					const handle = await connect();
					handles.push(handle);
					return handle;
				});
			} finally {
				await Promise.all(handles.map((handle) => handle.bus.close()));
			}
		});
	const RETURN_ADDRESS = "recipient-address";
	const reclaimOf = (claim: string, freshId: string, brokerId = "broker-a") => ({
		intercomSessionId: "recipient-session",
		returnAddress: RETURN_ADDRESS,
		claim,
		retentionMs: LIVE_MS,
		brokerId,
		presenceStaleAfterMs: LIVE_MS,
		freshId,
	});

	check("an enqueue for an offline recipient wakes the broker holding its live presence (#5607)", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		{
			const onB = await subscribe(b.bus, "broker-b");
			await onB.recorder.next((event) => event.kind === "resync");
			const enqueue = (id: string, overrides: Partial<OutboxEnqueueRequest>) =>
				a.outbox.enqueue(request(frameFor(id, id), overrides)).then((result) => expectStatus(result, "inserted"));
			const before = await enqueue("m1", { wakeHostWithinMs: LIVE_MS });
			assert.equal(before.woke, undefined, "no broker holds its presence yet");
			expectStatus(await b.leases.acquire(presence(RECIPIENT), "broker-b", LIVE_MS), "acquired");
			const after = await enqueue("m2", { wakeHostWithinMs: LIVE_MS });
			assert.equal(after.woke, "broker-b");
			assert.deepEqual(await onB.recorder.next(isHintFor("broker-b", "outbox")), {
				kind: "hint",
				hint: { brokerId: "broker-b", reason: "outbox", version: after.row.sequence, targetIdentity: RECIPIENT },
			});
			const stale = await enqueue("m3", { wakeHostWithinMs: EXPIRED_MS });
			assert.equal(stale.woke, undefined, "a lease past the bound names no broker");
			const unasked = await enqueue("m4", {});
			assert.equal("woke" in unasked, false, "a sender that found its recipient online wakes nobody here");
			const listed = expectStatus(await a.outbox.listUndelivered(RECIPIENT), "listed");
			assert.deepEqual(
				[before, after, stale, unasked].map((inserted) => inserted.row),
				listed.rows,
				"the rows read back as a plain enqueue writes them",
			);
		}
	});

	check("an unanswered claim keeps its id while the binding is still its own (#5607)", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const reclaim = a.knownSessions.reclaim;
		assert.ok(reclaim !== undefined, "the store reclaims ids");
		expectStatus(await a.knownSessions.bind("recipient-session", RETURN_ADDRESS, LIVE_MS, "claim-1"), "bound");
		assert.deepEqual(await reclaim(reclaimOf("claim-1", "fresh-1")), { status: "kept" });
		assert.deepEqual(await b.knownSessions.binding("fresh-1", LIVE_MS), { status: "unbound" }, "nothing else bound");

		// A later registration of the same session claimed it since: this claim's answer is no longer the binding's.
		expectStatus(await b.knownSessions.bind("recipient-session", RETURN_ADDRESS, LIVE_MS, "claim-2"), "bound");
		assert.deepEqual(await reclaim(reclaimOf("claim-1", "fresh-2")), {
			status: "fresh",
			binding: { status: "bound" },
		});
		assert.deepEqual(await b.knownSessions.binding("fresh-2", LIVE_MS), {
			status: "bound",
			returnAddress: RETURN_ADDRESS,
		});
		// So is a binding refreshed without a claim, as a registered session's broker refreshes it.
		expectStatus(await b.knownSessions.bind("recipient-session", RETURN_ADDRESS, LIVE_MS), "bound");
		expectStatus(await reclaim(reclaimOf("claim-2", "fresh-3")), "fresh");
	});

	check("an unanswered claim does not keep an id another broker's live session presents (#5607)", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const reclaim = a.knownSessions.reclaim;
		assert.ok(reclaim !== undefined, "the store reclaims ids");
		expectStatus(await a.knownSessions.bind("recipient-session", RETURN_ADDRESS, LIVE_MS, "claim-1"), "bound");
		expectStatus(await a.leases.acquire(presence(RECIPIENT), "broker-a", LIVE_MS), "acquired");
		assert.deepEqual(await reclaim(reclaimOf("claim-1", "fresh-1")), { status: "kept" }, "its own broker's presence");
		// Another broker's session takes the presence over: the id is live there.
		await a.leases.retireHolder("broker-a");
		expectStatus(await b.leases.acquire(presence(RECIPIENT), "broker-b", LIVE_MS), "acquired");
		expectStatus(await reclaim(reclaimOf("claim-1", "fresh-2")), "fresh");
		assert.deepEqual(await reclaim({ ...reclaimOf("claim-1", "fresh-3"), presenceStaleAfterMs: EXPIRED_MS }), {
			status: "kept",
		});
	});

	check(
		"an unanswered claim's fresh id is bound as `bind` binds it, also over a session recorded under it (#5607)",
		async (connect) => {
			const [a] = [await connect()];
			const reclaim = a.knownSessions.reclaim;
			assert.ok(reclaim !== undefined, "the store reclaims ids");
			// A record from before bindings existed holds the id for its own return address.
			assert.deepEqual(
				await a.knownSessions.record({
					targetIdentity: OTHER_RECIPIENT,
					intercomSessionId: "recorded-session",
					atomicSessionId: "someone-else",
					group: "team",
					groups: ["team"],
				}),
				{ status: "recorded" },
			);
			assert.deepEqual(await reclaim(reclaimOf("never-written", "recorded-session")), {
				status: "fresh",
				binding: { status: "refused", returnAddress: "someone-else" },
			});
		},
	);

	check(
		"an unanswered claim does not keep an id another broker presents in another group of the session (#5607)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			const reclaim = a.knownSessions.reclaim;
			assert.ok(reclaim !== undefined, "the store reclaims ids");
			expectStatus(await a.knownSessions.bind("recipient-session", RETURN_ADDRESS, LIVE_MS, "claim-1"), "bound");
			// A session whose return address only starts the same way is another session.
			const lookalike = JSON.stringify(["return", `${RETURN_ADDRESS}-2`, "team"]);
			expectStatus(await b.leases.acquire(presence(lookalike), "broker-b", LIVE_MS), "acquired");
			assert.deepEqual(await reclaim(reclaimOf("claim-1", "fresh-1")), { status: "kept" });
			const otherGroup = JSON.stringify(["return", RETURN_ADDRESS, "another group"]);
			expectStatus(await b.leases.acquire(presence(otherGroup), "broker-b", LIVE_MS), "acquired");
			expectStatus(await reclaim(reclaimOf("claim-1", "fresh-2")), "fresh");
		},
	);

	check(
		"an unanswered claim does not keep an id presented in another group by a session whose return address is any text (#5607)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			const reclaim = a.knownSessions.reclaim;
			assert.ok(reclaim !== undefined, "the store reclaims ids");
			// Characters outside the basic plane, quotes and a backslash, as a return address may hold.
			const address = 'ünï 🚀 "quoted" \\ 𝄞';
			expectStatus(await a.knownSessions.bind("recipient-session", address, LIVE_MS, "claim-1"), "bound");
			const elsewhere = JSON.stringify(["return", address, "another group"]);
			expectStatus(await b.leases.acquire(presence(elsewhere), "broker-b", LIVE_MS), "acquired");
			expectStatus(await reclaim({ ...reclaimOf("claim-1", "fresh-1"), returnAddress: address }), "fresh");
		},
	);

	check("an unanswered claim of an id bound to another return address gets the fresh id (#5607)", async (connect) => {
		const [a, b] = [await connect(), await connect()];
		const reclaim = a.knownSessions.reclaim;
		assert.ok(reclaim !== undefined, "the store reclaims ids");
		expectStatus(await b.knownSessions.bind("recipient-session", "someone-else", LIVE_MS, "theirs"), "bound");
		expectStatus(await a.knownSessions.bind("recipient-session", RETURN_ADDRESS, LIVE_MS, "claim-1"), "refused");
		assert.deepEqual(await reclaim(reclaimOf("claim-1", "fresh-1")), {
			status: "fresh",
			binding: { status: "bound" },
		});
		assert.deepEqual(await reclaim({ ...reclaimOf("theirs", "fresh-2") }), {
			status: "fresh",
			binding: { status: "bound" },
		});
		assert.deepEqual(await b.knownSessions.binding("recipient-session", LIVE_MS), {
			status: "bound",
			returnAddress: "someone-else",
		});
	});
}

/**
 * #5607: an Intercom id has at most one owning registration: another registration of the same session takes it only
 * once the owner released it, its broker was retired, or it went unrenewed past the stale age.
 */
export function registerIdOwnerConformance(
	runner: MultiNodeConformanceRunner,
	name: string,
	open: OpenSharedStoreFixture<KnownSessionStore>,
): void {
	const check = withShared(runner, `${name} id owners`, open);
	const ID = "owned-session";
	const ADDRESS = "owned-address";
	const owner = (token: string, brokerId = `broker-${token}`, staleAfterMs = LIVE_MS) => ({
		token,
		brokerId,
		staleAfterMs,
	});
	const owners = (store: KnownSessionStore) => {
		assert.ok(store.owners !== undefined, "the store keeps owners");
		return store.owners;
	};

	check(
		"one registration owns an id; another of the same session takes it once the first released it (#5607)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			assert.deepEqual(await a.bind(ID, ADDRESS, LIVE_MS, undefined, owner("first")), { status: "bound" });
			assert.deepEqual(
				await a.bind(ID, ADDRESS, LIVE_MS, "claim", owner("first")),
				{ status: "bound" },
				"its own again",
			);
			assert.deepEqual(await b.bind(ID, ADDRESS, LIVE_MS, undefined, owner("second")), {
				status: "held",
				ownerBroker: "broker-first",
			});
			assert.deepEqual(await b.bind(ID, "another-address", LIVE_MS, undefined, owner("third")), {
				status: "refused",
				returnAddress: ADDRESS,
			});
			// A release with another token, and a bind without an owner, leave the owner as it is.
			await owners(b).release({ intercomSessionId: ID, token: "second" });
			assert.deepEqual(await b.bind(ID, ADDRESS, LIVE_MS), { status: "bound" });
			assert.deepEqual(await b.bind(ID, ADDRESS, LIVE_MS, undefined, owner("second")), {
				status: "held",
				ownerBroker: "broker-first",
			});
			await owners(a).release({ intercomSessionId: ID, token: "first" });
			assert.deepEqual(await b.bind(ID, ADDRESS, LIVE_MS, undefined, owner("second")), { status: "bound" });
			assert.deepEqual(await a.bind(ID, ADDRESS, LIVE_MS, undefined, owner("first")), {
				status: "held",
				ownerBroker: "broker-second",
			});
		},
	);

	check(
		"a known session is found by the other id it answers to, until it is recorded without one (#5607)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			const record = {
				targetIdentity: JSON.stringify(["return", ADDRESS, "team"]),
				intercomSessionId: "fresh-id",
				atomicSessionId: ADDRESS,
				group: "team",
				groups: ["team"],
			};
			assert.deepEqual(await a.record({ ...record, aliasSessionId: "awaited-id" }), { status: "recorded" });
			const found = await b.lookup("awaited-id", LIVE_MS);
			assert.deepEqual(
				found.status === "found"
					? found.sessions.map((session) => [session.intercomSessionId, session.aliasSessionId])
					: found,
				[["fresh-id", "awaited-id"]],
			);
			assert.deepEqual(await a.record(record), { status: "recorded" });
			assert.deepEqual(await b.lookup("awaited-id", LIVE_MS), { status: "found", sessions: [] });
		},
	);

	check(
		"an owner its broker no longer renews is taken once stale; a retired broker's owners at once (#5607)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			assert.deepEqual(await a.bind(ID, ADDRESS, LIVE_MS, undefined, owner("first", "broker-a")), {
				status: "bound",
			});
			await sleep(RENEWAL_GAP_MS);
			assert.deepEqual(
				await b.bind(ID, ADDRESS, LIVE_MS, undefined, owner("second", "broker-b", RENEWAL_GAP_MS / 2)),
				{ status: "bound" },
			);
			// Renewed by its broker, an owner holds past that age.
			assert.deepEqual(await owners(b).renew([{ intercomSessionId: ID, token: "second" }]), [
				{ intercomSessionId: ID, token: "second" },
			]);
			assert.deepEqual(
				await a.bind(ID, ADDRESS, LIVE_MS, undefined, owner("first", "broker-a", RENEWAL_GAP_MS / 2)),
				{ status: "held", ownerBroker: "broker-b" },
			);
			// A renewal of a token that no longer owns the id brings nothing back, and says so.
			assert.deepEqual(await owners(a).renew([{ intercomSessionId: ID, token: "first" }]), []);
			await owners(a).retireBroker("broker-b");
			assert.deepEqual(await a.bind(ID, ADDRESS, LIVE_MS, undefined, owner("first", "broker-a")), {
				status: "bound",
			});
		},
	);

	check(
		"a renewal names back exactly the pairs still owned, never an id another registration owns under a shared token (#5607)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			assert.deepEqual(await a.bind("id-1", ADDRESS, LIVE_MS, undefined, owner("token-1")), { status: "bound" });
			assert.deepEqual(await a.bind("id-2", ADDRESS, LIVE_MS, undefined, owner("token-2")), { status: "bound" });
			assert.deepEqual(await b.bind("id-3", "other-address", LIVE_MS, undefined, owner("token-3")), {
				status: "bound",
			});
			await owners(b).release({ intercomSessionId: "id-2", token: "token-2" });
			const renewed = await owners(a).renew([
				{ intercomSessionId: "id-1", token: "token-1" },
				{ intercomSessionId: "id-2", token: "token-2" },
				// A token that owns another id renews only that id.
				{ intercomSessionId: "id-1", token: "token-3" },
			]);
			assert.deepEqual(renewed, [{ intercomSessionId: "id-1", token: "token-1" }]);
		},
	);

	check(
		"an unanswered claim keeps its id only for its own owner, and gives a grant it does not use back (#5607)",
		async (connect) => {
			const [a, b] = [await connect(), await connect()];
			const reclaim = a.reclaim;
			assert.ok(reclaim !== undefined, "the store reclaims ids");
			const request = (claim: string, freshId: string, token: string) => ({
				intercomSessionId: ID,
				returnAddress: ADDRESS,
				claim,
				retentionMs: LIVE_MS,
				brokerId: "broker-a",
				presenceStaleAfterMs: LIVE_MS,
				freshId,
				owner: owner(token, "broker-a"),
			});
			// The claim's write landed: the id is kept for its owner.
			assert.deepEqual(await a.bind(ID, ADDRESS, LIVE_MS, "claim-1", owner("first", "broker-a")), {
				status: "bound",
			});
			assert.deepEqual(await reclaim(request("claim-1", "fresh-1", "first")), { status: "kept" });
			assert.deepEqual(await b.bind(ID, ADDRESS, LIVE_MS, undefined, owner("second")), {
				status: "held",
				ownerBroker: "broker-a",
			});
			// Another live registration owns it: not kept, and the fresh id is bound to this registration's owner.
			await owners(a).release({ intercomSessionId: ID, token: "first" });
			assert.deepEqual(await b.bind(ID, ADDRESS, LIVE_MS, "claim-2", owner("second")), { status: "bound" });
			assert.deepEqual(await a.bind(ID, ADDRESS, LIVE_MS, "claim-3", owner("third", "broker-a")), {
				status: "held",
				ownerBroker: "broker-second",
			});
			assert.deepEqual(await reclaim(request("claim-2", "fresh-2", "third")), {
				status: "fresh",
				binding: { status: "bound" },
			});
			assert.deepEqual(await owners(a).renew([{ intercomSessionId: "fresh-2", token: "third" }]), [
				{ intercomSessionId: "fresh-2", token: "third" },
			]);
			assert.deepEqual(await owners(b).renew([{ intercomSessionId: ID, token: "second" }]), [
				{ intercomSessionId: ID, token: "second" },
			]);
			// A claim whose own write took the id but is not kept (another broker presents the session) gives it back.
			await owners(b).release({ intercomSessionId: ID, token: "second" });
			assert.deepEqual(await a.bind(ID, ADDRESS, LIVE_MS, "claim-4", owner("fourth", "broker-a")), {
				status: "bound",
			});
			assert.deepEqual(await reclaim({ ...request("claim-4", "fresh-3", "fourth"), claim: "not-this-claim" }), {
				status: "fresh",
				binding: { status: "bound" },
			});
			assert.deepEqual(await b.bind(ID, ADDRESS, LIVE_MS, undefined, owner("fifth")), { status: "bound" });
		},
	);
}
