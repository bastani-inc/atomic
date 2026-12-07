import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import {
	CHILD_ROLE,
	CHILD_TASK,
	LAUNCH_PROMPT,
	SmokeModelServer,
	STEER_PROBE_PROMPT,
} from "../../scripts/perf/delivery-smoke/model-server.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

async function startServer(): Promise<{ server: SmokeModelServer; post: (body: string) => Promise<string> }> {
	const dir = mkdtempSync(join(tmpdir(), "delivery-smoke-model-"));
	const server = new SmokeModelServer({
		children: 1,
		childName: "smoke-child",
		readPath: join(dir, "NOTES.md"),
		lifetimeMinMs: 600_000,
		lifetimeMaxMs: 600_001,
		deltas: 0,
		deltaIntervalMs: 0,
		searchEvery: 6,
		progressEvery: 12,
		broadcastEveryMs: 60_000,
		words: ["kalo", "miten"],
		eventsFile: join(dir, "events.jsonl"),
		random: () => 0.5,
		shellClock: "$(date +%s%3N)",
	});
	const port = await server.listen();
	cleanups.push(async () => {
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const post = async (body: string): Promise<string> =>
		(await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", body })).text();
	return { server, post };
}

/** An `openai-completions` request body as Atomic sends it: messages first, then the tools. */
function request(contents: readonly string[], session?: string): string {
	return JSON.stringify({
		model: "smoke-model",
		messages: contents.map((content) => ({ role: "user", content })),
		stream: true,
		...(session === undefined ? {} : { prompt_cache_key: session }),
		tools: [],
	});
}

const progress = (sender: string, turn: number): string => `SMOKE-PROGRESS ${sender} ${turn} 1796550000000`;
const broadcast = (seq: number): string => `SMOKE-BROADCAST ${seq} 1796550000000`;

test("a progress message that arrives after a later one from its sender is out of order, across a compaction", async () => {
	const { server, post } = await startServer();
	await post(request([progress("s0g0", 12), progress("s0g0", 24)]));
	await post(request([progress("s0g0", 12), progress("s0g0", 24), progress("s1g0", 12)]));
	assert.deepEqual(
		[server.faults.parentOutOfOrder, server.faults.parentDuplicates],
		[0, 0],
		"repeats of seen messages",
	);

	// The context was cleared: the next request is shorter, and the sender's turn 36 arrives before its turn 30.
	await post(request([progress("s0g0", 36)]));
	await post(request([progress("s0g0", 36), progress("s0g0", 30)]));
	assert.equal(server.faults.parentOutOfOrder, 1);

	await post(request([progress("s1g0", 24), progress("s1g0", 24)]));
	assert.equal(server.faults.parentDuplicates, 1, "a message twice in one request is a duplicate");
});

test("a subagent whose context was cleared is still recognised, and a broadcast older than one it saw is out of order", async () => {
	const { server, post } = await startServer();
	const task = `${CHILD_ROLE} Work through the queue. ${CHILD_TASK} s0 g0: keep working through the queue.`;
	await post(request([task, broadcast(1), broadcast(2)], "session-a"));
	assert.equal(server.faults.childBroadcastOutOfOrder, 0);

	// After a compaction the task text is gone; the session still names the subagent, and broadcast 3 then 2 arrive.
	await post(request([CHILD_ROLE, broadcast(3)], "session-a"));
	await post(request([CHILD_ROLE, broadcast(3), broadcast(2)], "session-a"));
	assert.equal(server.faults.childBroadcastOutOfOrder, 0, "broadcast 2 was seen before the compaction: a repeat");
	await post(request([CHILD_ROLE, broadcast(5)], "session-a"));
	await post(request([CHILD_ROLE, broadcast(5), broadcast(4)], "session-a"));
	assert.equal(server.faults.childBroadcastOutOfOrder, 1);
	assert.equal(server.totals.childRequests, 5, "every request after the clear reached the subagent's script");
});

test("the model reports one prompt token for every 4 bytes of the request, counting UTF-8 bytes", async () => {
	const { post } = await startServer();
	const body = request(["é".repeat(1000)]);
	const reply = await post(body);
	const prompt = Number(/"prompt_tokens":(\d+)/.exec(reply)?.[1]);
	assert.equal(prompt, Math.ceil(Buffer.byteLength(body, "utf8") / 4));
	assert.ok(prompt > Math.ceil(body.length / 4), "a 2-byte character counts twice");
});

test("the steer probe starts when its prompt reaches the main session with other messages after it", async () => {
	const { server, post } = await startServer();
	await post(request([LAUNCH_PROMPT]));
	// A busy main session takes the typed prompt as a steer at its next tool boundary, together with the subagents'
	// messages that arrived meanwhile: the prompt is then not the request's last message.
	await post(request([LAUNCH_PROMPT, STEER_PROBE_PROMPT, progress("s0g0", 12)]));
	assert.equal(server.steerProbeRunning(), true);
});
