/**
 * Loopback `openai-completions` endpoint that scripts the delivery smoke: one main session that keeps background
 * subagents running, and the subagents' own turns.
 *
 * Roles (from the request body):
 * - subagent: its system prompt holds {@link CHILD_ROLE}; its task is `SMOKE-CHILD s<slot> g<generation>`. Each turn
 *   streams a few deltas, then calls tools: a background `bash` every 2nd turn (it prints
 *   `SMOKE-DONE <key> <seq> <epoch ms>` when it ends), a `contact_supervisor` progress update every 12th turn, a
 *   background `history://` search every `searchEvery` turns, and otherwise a `read`. After its lifetime it stops, and
 *   the main session launches the next generation of its slot.
 * - main: `SMOKE-LAUNCH` launches every slot; later requests relaunch finished slots, broadcast to `subagents:*`
 *   every `broadcastEveryMs`, and run a background bash every 5th request. `SMOKE-STEER-PROBE` runs a foreground
 *   `sleep 8` while the driver types steers.
 *
 * Request bodies grow append-only, so each request's new text is the part after the previous request's length.
 */
import { appendFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { IntercomTraffic } from "./checks.js";

/** Marks a subagent's system prompt, so a request can be told from the main session's. */
export const CHILD_ROLE = "SMOKECHILDROLE";
export const LAUNCH_PROMPT = "SMOKE-LAUNCH";
export const STEER_PROBE_PROMPT = "SMOKE-STEER-PROBE";
export const NUDGE_PROMPT = "SMOKE-NUDGE";
/** The text a finished shell prints: `SMOKE-DONE <child key> <seq> <epoch ms>`. */
export const SHELL_DONE = "SMOKE-DONE";
export const CHILD_TASK = "SMOKE-CHILD";
export const CHILD_FINISHED = "SMOKE-FINISHED";
const PROGRESS = "SMOKE-PROGRESS";
const BROADCAST = "SMOKE-BROADCAST";
const REFUSED_LAUNCH = "commands are already running in this session";
/** The start of the system prompt Atomic sends when it asks a model to summarize a conversation. */
const SUMMARY_REQUEST = "You are a context summarization assistant.";

export interface ServerOptions {
	readonly children: number;
	readonly childName: string;
	readonly readPath: string;
	readonly lifetimeMinMs: number;
	readonly lifetimeMaxMs: number;
	readonly deltas: number;
	readonly deltaIntervalMs: number;
	readonly searchEvery: number;
	readonly progressEvery: number;
	readonly broadcastEveryMs: number;
	readonly words: readonly string[];
	readonly eventsFile: string;
	readonly random: () => number;
	/** The shell expression a background command prints its end time with, in ms since the epoch. */
	readonly shellClock: string;
}

interface ChildState {
	readonly key: string;
	readonly bornAt: number;
	readonly lifetimeMs: number;
	turns: number;
	seq: number;
	prevLen: number;
	lastRequestAt: number;
	finishedAt?: number;
	/** Shell seq -> when it should end (ms). */
	readonly pending: Map<number, number>;
	searchSentAt?: number;
	progressCall?: { id: string; messageId: string };
	/** The most duplicates of a broadcast one request held, already counted. */
	broadcastDuplicates: number;
	/** Every broadcast any of this subagent's requests showed, and the highest sequence number among them. */
	readonly broadcastsSeen: Set<number>;
	broadcastHighest: number;
	searchPattern?: string;
	continueUrl?: string;
	pages: number;
	readonly historyTasks: Map<string, number>;
}

/** What one minute of the run saw. */
export interface Window {
	requests: { child: number; parent: number };
	shellsLaunched: number;
	launchRefused: number;
	noticeLatency: number[];
	progressLatency: number[];
	broadcastLatency: number[];
	searchDone: number[];
	searches: number;
	launched: number;
	finished: number;
	errors: { child: number; parent: number };
	errorSamples: string[];
	progressAnswers: number;
	progressNotDelivered: number;
	progressNotDeliveredSamples: string[];
}

/** Duplicate and out-of-order intercom deliveries, counted once each over the whole run. */
export interface IntercomFaults {
	parentDuplicates: number;
	parentOutOfOrder: number;
	childBroadcastDuplicates: number;
	childBroadcastOutOfOrder: number;
}

/** What the steer probe saw: undefined until it ran. */
export interface SteerReport {
	readonly sentAt: number;
	readonly resultAt: number | null;
	readonly typedAt: Record<number, number>;
	readonly seenAt: Record<number, number>;
	readonly order: readonly number[];
	readonly duplicates: number;
	readonly firstSeenAfterToolResultMs: number | null;
}

const FILLER = [
	"checking the module and its tests before the next change",
	"**step** reading `src/module.ts` and comparing the output",
	"- a list item that wraps in a narrow terminal pane and keeps going",
	"> quoted output from the last command",
	"the build passed; moving to the next file in the queue",
	"```ts\nconst value = compute(1, 2);\n```",
] as const;

function newWindow(): Window {
	return {
		requests: { child: 0, parent: 0 },
		shellsLaunched: 0,
		launchRefused: 0,
		noticeLatency: [],
		progressLatency: [],
		broadcastLatency: [],
		searchDone: [],
		searches: 0,
		launched: 0,
		finished: 0,
		errors: { child: 0, parent: 0 },
		errorSamples: [],
		progressAnswers: 0,
		progressNotDelivered: 0,
		progressNotDeliveredSamples: [],
	};
}

export class SmokeModelServer {
	private readonly server = createServer((request, response) => void this.handle(request, response));
	private readonly open = new Set<ServerResponse>();
	private readonly children = new Map<string, ChildState>();
	private readonly slotGeneration: number[] = [];
	private readonly toRelaunch: { slot: number; finishedAt: number }[] = [];
	private readonly seenNotices = new Set<string>();
	private readonly seenProgress = new Set<string>();
	private readonly seenBroadcasts = new Set<string>();
	private readonly countedParentFaults = new Set<string>();
	/** When a main-session request first carried the steer probe's prompt. */
	private steerPromptSeenAt?: number;
	private steer?: {
		callId: string;
		sentAt: number;
		resultAt?: number;
		typedAt: Record<number, number>;
		seenAt: Record<number, number>;
		order: number[];
		duplicates: number;
	};
	private readonly broadcastsSent: { seq: number; sentAt: number }[] = [];
	private readonly progressSent = new Map<string, { sentAt: number; reportedNotDelivered: boolean }>();
	private readonly progressSeenByParent = new Set<string>();
	/** The highest progress turn seen from each sender, in any request. */
	private readonly progressHighest = new Map<string, number>();
	private parentLastRequestAt = 0;
	private parentPrevLen = 0;
	/** Session id (the request's `prompt_cache_key`) -> subagent key, for requests whose context no longer names it. */
	private readonly sessionChildren = new Map<string, string>();
	/** Size of the main session's requests, in bytes: they shrink when a compaction clears its context. */
	parentRequestBytes = { last: 0, max: 0 };
	private parentRequests = 0;
	private lastBroadcastAt = 0;
	private broadcastSeq = 0;
	private nextCallId = 0;
	private launchedInitial = false;
	private window = newWindow();
	readonly faults: IntercomFaults = {
		parentDuplicates: 0,
		parentOutOfOrder: 0,
		childBroadcastDuplicates: 0,
		childBroadcastOutOfOrder: 0,
	};
	readonly totals = {
		launched: 0,
		finished: 0,
		shells: 0,
		searches: 0,
		broadcasts: 0,
		parentRequests: 0,
		childRequests: 0,
		summaries: 0,
	};

	constructor(private readonly options: ServerOptions) {
		for (let slot = 0; slot < options.children; slot++) this.slotGeneration.push(0);
	}

	async listen(): Promise<number> {
		await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
		return (this.server.address() as AddressInfo).port;
	}

	async close(): Promise<void> {
		for (const response of this.open) response.destroy();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	/** Slots that finished and still wait for the main session to relaunch them. */
	pendingRelaunch(): { count: number; oldestMs: number } {
		const now = Date.now();
		return {
			count: this.toRelaunch.length,
			oldestMs: this.toRelaunch.length === 0 ? 0 : now - Math.min(...this.toRelaunch.map((r) => r.finishedAt)),
		};
	}

	/** Subagents that have not finished and sent a request within `withinMs`. */
	liveChildren(withinMs: number): number {
		const now = Date.now();
		let live = 0;
		for (const child of this.children.values()) {
			if (child.finishedAt === undefined && now - child.lastRequestAt <= withinMs) live++;
		}
		return live;
	}

	takeWindow(): Window {
		const done = this.window;
		this.window = newWindow();
		return done;
	}

	/** D3: what was sent over Intercom and what each recipient's transcript held, for `countIntercomLoss`. */
	intercomTraffic(): IntercomTraffic {
		return {
			broadcasts: [...this.broadcastsSent],
			children: [...this.children.values()].map((child) => ({
				key: child.key,
				firstRequestAt: child.bornAt,
				lastRequestAt: child.lastRequestAt,
				broadcastsSeen: child.broadcastsSeen,
			})),
			progress: [...this.progressSent].map(([id, sent]) => ({ id, ...sent })),
			parentLastRequestAt: this.parentLastRequestAt,
			progressSeenByParent: this.progressSeenByParent,
		};
	}

	/** The steer probe's tool call is running: the driver may type its steers now. */
	steerProbeRunning(): boolean {
		return this.steer !== undefined && this.steer.resultAt === undefined;
	}

	/** Whether the main session's model has been sent the steer probe's prompt. */
	steerPromptSeen(): boolean {
		return this.steerPromptSeenAt !== undefined;
	}

	noteSteerTyped(n: number): void {
		if (this.steer !== undefined) this.steer.typedAt[n] = Date.now();
	}

	steerReport(): SteerReport | undefined {
		const steer = this.steer;
		if (steer === undefined) return undefined;
		const first = steer.seenAt[1];
		return {
			sentAt: steer.sentAt,
			resultAt: steer.resultAt ?? null,
			typedAt: { ...steer.typedAt },
			seenAt: { ...steer.seenAt },
			order: [...steer.order],
			duplicates: steer.duplicates,
			firstSeenAfterToolResultMs:
				first === undefined || steer.resultAt === undefined ? null : first - steer.resultAt,
		};
	}

	private event(record: object): void {
		appendFileSync(this.options.eventsFile, `${JSON.stringify({ t: Date.now(), ...record })}\n`);
	}

	private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const raw = Buffer.concat(chunks);
		const body = raw.toString("utf8");
		response.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		this.open.add(response);
		response.on("close", () => this.open.delete(response));
		const model = /"model":"([^"]+)"/.exec(body.slice(0, 1024))?.[1] ?? "smoke-model";
		promptTokens.set(response, Math.ceil(raw.length / BYTES_PER_TOKEN));
		try {
			// A summary Atomic asks for when it compacts with a model: any short text without the smoke's markers.
			if (body.includes(SUMMARY_REQUEST)) {
				this.totals.summaries++;
				this.answer(response, model, "The session keeps background subagents working through a queue.");
			} else if (body.includes(CHILD_ROLE)) await this.child(body, response, model);
			else this.parent(body, response, model, raw.length);
		} catch (error) {
			this.event({ kind: "server-error", error: String(error) });
			if (!response.writableEnded) finish(response, model, "stop");
		}
	}

	private countErrors(tail: string, role: "child" | "parent"): void {
		for (let index = tail.indexOf('"isError":true'); index >= 0; index = tail.indexOf('"isError":true', index + 1)) {
			this.window.errors[role]++;
			if (this.window.errorSamples.length < 6) {
				const start = Math.max(0, tail.lastIndexOf('"content"', index));
				this.window.errorSamples.push(`${role}: ${tail.slice(start, Math.min(index, start + 400))}`);
			}
		}
		for (let index = tail.indexOf(REFUSED_LAUNCH); index >= 0; index = tail.indexOf(REFUSED_LAUNCH, index + 1)) {
			this.window.launchRefused++;
		}
	}

	private scanNotices(tail: string, child: ChildState, now: number): void {
		for (const match of tail.matchAll(new RegExp(`${SHELL_DONE} (s\\d+g\\d+) (\\d+) (\\d{13})`, "g"))) {
			const id = `${match[1]}:${match[2]}`;
			if (this.seenNotices.has(id)) continue;
			this.seenNotices.add(id);
			this.window.noticeLatency.push(now - Number(match[3]));
			this.children.get(match[1] ?? "")?.pending.delete(Number(match[2]));
		}
		for (const match of tail.matchAll(new RegExp(`${BROADCAST} (\\d+) (\\d{13})`, "g"))) {
			const id = `${child.key}:${match[1]}`;
			if (this.seenBroadcasts.has(id)) continue;
			this.seenBroadcasts.add(id);
			this.window.broadcastLatency.push(now - Number(match[2]));
		}
	}

	private async child(body: string, response: ServerResponse, model: string): Promise<void> {
		const now = Date.now();
		// A compaction clears the subagent's context, task included: after one, its session names it.
		const session = sessionOf(body);
		const task = new RegExp(`${CHILD_TASK} s(\\d+) g(\\d+)`).exec(body);
		const key = task ? `s${Number(task[1])}g${Number(task[2])}` : session && this.sessionChildren.get(session);
		if (key === undefined) return this.answer(response, model, "no task");
		if (task && session) this.sessionChildren.set(session, key);
		const slot = Number(/^s(\d+)g/.exec(key)?.[1]);
		let child = this.children.get(key);
		if (child === undefined) {
			const span = this.options.lifetimeMaxMs - this.options.lifetimeMinMs;
			child = {
				key,
				bornAt: now,
				lifetimeMs: this.options.lifetimeMinMs + Math.floor(this.options.random() * span),
				turns: 0,
				seq: 0,
				prevLen: 0,
				lastRequestAt: now,
				pending: new Map(),
				broadcastDuplicates: 0,
				broadcastsSeen: new Set(),
				broadcastHighest: 0,
				pages: 0,
				historyTasks: new Map(),
			};
			this.children.set(key, child);
		}
		this.window.requests.child++;
		this.totals.childRequests++;
		const end = messagesEnd(body);
		// A body shorter than the last one was compacted: scan all of it again.
		const tail = body.slice(end < child.prevLen ? 0 : Math.max(0, child.prevLen - 2048), end);
		child.prevLen = end;
		child.lastRequestAt = now;
		this.scanNotices(tail, child, now);
		if (child.progressCall !== undefined) {
			const answer = toolAnswer(tail, child.progressCall.id);
			if (answer !== undefined) {
				this.window.progressAnswers++;
				if (answer.isError || !/\bsent\b|delivered/i.test(answer.text)) {
					const sent = this.progressSent.get(child.progressCall.messageId);
					if (sent !== undefined) sent.reportedNotDelivered = true;
					this.window.progressNotDelivered++;
					if (this.window.progressNotDeliveredSamples.length < 4)
						this.window.progressNotDeliveredSamples.push(answer.text.slice(0, 300));
				}
				child.progressCall = undefined;
			}
		}
		this.scanBroadcastOrder(child, body.slice(0, end));
		this.countErrors(tail, "child");
		if (child.searchSentAt !== undefined) {
			const running = /\(task (history-\d+)\)/.exec(tail);
			if (running?.[1] !== undefined) child.historyTasks.set(running[1], child.searchSentAt);
			else {
				this.window.searchDone.push(now - child.searchSentAt);
				this.noteContinue(child, tail);
			}
			child.searchSentAt = undefined;
		}
		for (const match of tail.matchAll(/Background history search completed: [^\n]*\\nTask: (history-\d+)/g)) {
			const sentAt = child.historyTasks.get(match[1] ?? "");
			if (sentAt === undefined) continue;
			child.historyTasks.delete(match[1] ?? "");
			this.window.searchDone.push(now - sentAt);
			this.noteContinue(child, tail.slice(match.index ?? 0));
		}
		if (child.finishedAt !== undefined) return this.answer(response, model, CHILD_FINISHED);
		child.turns++;
		await this.stream(response, model, key);
		if (response.destroyed) return;
		const turn = child.turns;
		const running = [...child.pending.values()].some((endsAt) => endsAt > Date.now() - 1000);
		if (Date.now() - child.bornAt > child.lifetimeMs && !running) {
			child.finishedAt = Date.now();
			child.pending.clear();
			this.toRelaunch.push({ slot, finishedAt: child.finishedAt });
			this.window.finished++;
			this.totals.finished++;
			return this.answer(response, model, `${CHILD_FINISHED} ${key} after ${turn} turns.`);
		}
		const calls: ToolCall[] = [];
		const late = Date.now() - child.bornAt > child.lifetimeMs - 15_000;
		if (turn % 2 === 0 && !late) {
			const seq = ++child.seq;
			const seconds = 1 + Math.floor(this.options.random() * 5);
			child.pending.set(seq, Date.now() + seconds * 1000);
			calls.push(
				this.toolCall("bash", {
					command: `sleep ${seconds}; echo ${SHELL_DONE} ${key} ${seq} ${this.options.shellClock}`,
					wait: { kind: "background" },
				}),
			);
			this.window.shellsLaunched++;
			this.totals.shells++;
		}
		if (turn % this.options.progressEvery === 0) {
			const call = this.toolCall("contact_supervisor", {
				reason: "progress_update",
				message: `${PROGRESS} ${key} ${turn} ${Date.now()}`,
			});
			const messageId = `${key}:${turn}`;
			this.progressSent.set(messageId, { sentAt: Date.now(), reportedNotDelivered: false });
			child.progressCall = { id: call.id, messageId };
			calls.push(call);
		}
		if (turn % this.options.searchEvery === Math.floor(this.options.searchEvery / 2)) {
			calls.push(this.searchCall(child));
			child.searchSentAt = Date.now();
			this.window.searches++;
			this.totals.searches++;
		}
		if (calls.length === 0) calls.push(this.toolCall("read", { path: this.options.readPath }));
		this.calls(response, model, calls);
	}

	/** Half literal word pairs, half `word\d+ \w*word` patterns; follows a search's next page up to 4 times. */
	private searchCall(child: ChildState): ToolCall {
		const words = this.options.words;
		const a = words[Math.floor(this.options.random() * words.length)];
		const b = words[Math.floor(this.options.random() * words.length)];
		const fresh = this.options.random() < 0.5 ? `${a} ${b}` : `${a}\\d+ \\w*${b}`;
		const follow = child.continueUrl !== undefined && child.searchPattern !== undefined && child.pages < 4;
		const pattern = follow ? (child.searchPattern as string) : fresh;
		const paths = follow ? (child.continueUrl as string) : "history://sessions";
		child.pages = follow ? child.pages + 1 : 0;
		child.searchPattern = pattern;
		child.continueUrl = undefined;
		return this.toolCall("search", { pattern, paths, wait: { kind: "background" } });
	}

	/**
	 * Progress messages in the main session's transcript, in transcript order. A sender's message seen twice is a
	 * duplicate; a lower turn after a higher one from the same sender is out of order. Each counts once.
	 */
	private scanParentOrder(messages: string): void {
		const inRequest = new Set<string>();
		for (const match of messages.matchAll(new RegExp(`${PROGRESS} (s\\d+g\\d+) (\\d+) (\\d{13})`, "g"))) {
			const sender = match[1] ?? "";
			const id = `${sender}:${match[2]}`;
			const turn = Number(match[2]);
			if (inRequest.has(id)) {
				if (!this.countedParentFaults.has(`dup:${id}`)) {
					this.countedParentFaults.add(`dup:${id}`);
					this.faults.parentDuplicates++;
				}
				continue;
			}
			inRequest.add(id);
			// Order is judged when a message first appears, against everything from its sender seen before, in this
			// request or an earlier one: a compaction can clear the earlier ones from the context.
			if (this.progressSeenByParent.has(id)) continue;
			this.progressSeenByParent.add(id);
			const before = this.progressHighest.get(sender);
			if (before !== undefined && turn < before) this.faults.parentOutOfOrder++;
			this.progressHighest.set(sender, Math.max(before ?? 0, turn));
		}
	}

	/** The main session's broadcasts in a subagent's transcript: once each, in order. */
	private scanBroadcastOrder(child: ChildState, messages: string): void {
		const inRequest = new Set<number>();
		let duplicates = 0;
		for (const match of messages.matchAll(new RegExp(`${BROADCAST} (\\d+) (\\d{13})`, "g"))) {
			const n = Number(match[1]);
			if (inRequest.has(n)) {
				duplicates++;
				continue;
			}
			inRequest.add(n);
			// As for progress messages: order is judged when a broadcast first appears, across compactions.
			if (child.broadcastsSeen.has(n)) continue;
			child.broadcastsSeen.add(n);
			if (n < child.broadcastHighest) this.faults.childBroadcastOutOfOrder++;
			child.broadcastHighest = Math.max(child.broadcastHighest, n);
		}
		this.faults.childBroadcastDuplicates += Math.max(0, duplicates - child.broadcastDuplicates);
		child.broadcastDuplicates = Math.max(duplicates, child.broadcastDuplicates);
	}

	private scanSteers(messages: string, tail: string, now: number): void {
		const steer = this.steer;
		if (steer === undefined) return;
		if (steer.resultAt === undefined && toolAnswer(tail, steer.callId) !== undefined) steer.resultAt = now;
		// Order of first appearance across requests: a compaction can clear steers the model already saw.
		const inRequest: number[] = [];
		let duplicates = 0;
		for (const match of messages.matchAll(/\bSTEER-(\d+)\b/g)) {
			const n = Number(match[1]);
			if (inRequest.includes(n)) duplicates++;
			else inRequest.push(n);
			if (!steer.order.includes(n)) steer.order.push(n);
			steer.seenAt[n] ??= now;
		}
		steer.duplicates = Math.max(steer.duplicates, duplicates);
	}

	private noteContinue(child: ChildState, text: string): void {
		const url = /continue with (history:\/\/sessions\?[^\s\]"\\]+)/.exec(text)?.[1];
		if (url !== undefined) child.continueUrl = url;
	}

	private parent(body: string, response: ServerResponse, model: string, bytes: number): void {
		const now = Date.now();
		this.parentLastRequestAt = now;
		this.parentRequests++;
		this.totals.parentRequests++;
		this.window.requests.parent++;
		const end = messagesEnd(body);
		const tail = body.slice(end < this.parentPrevLen ? 0 : Math.max(0, this.parentPrevLen - 2048), end);
		this.parentPrevLen = end;
		this.parentRequestBytes = { last: bytes, max: Math.max(this.parentRequestBytes.max, bytes) };
		this.countErrors(tail, "parent");
		this.scanParentOrder(body.slice(0, end));
		this.scanSteers(body.slice(0, end), tail, now);
		for (const match of tail.matchAll(new RegExp(`${PROGRESS} (s\\d+g\\d+) (\\d+) (\\d{13})`, "g"))) {
			const id = `${match[1]}:${match[2]}`;
			if (this.seenProgress.has(id)) continue;
			this.seenProgress.add(id);
			this.window.progressLatency.push(now - Number(match[3]));
		}
		const lastUser = body.lastIndexOf('"role":"user"');
		const prompt = lastUser < 0 ? "" : body.slice(lastUser, lastUser + 400);
		const answered = lastUser >= 0 && body.indexOf('"role":"tool"', lastUser) >= 0;
		if (!this.launchedInitial && prompt.includes(LAUNCH_PROMPT) && !answered) {
			this.launchedInitial = true;
			const tasks = this.slotGeneration.map((generation, slot) => this.task(slot, generation));
			this.window.launched += tasks.length;
			this.totals.launched += tasks.length;
			this.event({ kind: "launch", count: tasks.length });
			this.calls(response, model, [this.toolCall("subagent", { tasks })]);
			return;
		}
		if (!this.launchedInitial) {
			this.answer(response, model, "ok");
			return;
		}
		// A busy main session takes the typed probe as a steer at its next tool boundary, together with the messages that
		// arrived meanwhile, so the probe need not be the last one: it starts when it came after the model's last turn.
		const probeAt = body.lastIndexOf(STEER_PROBE_PROMPT, end);
		if (probeAt >= 0) this.steerPromptSeenAt ??= now;
		if (this.steer === undefined && probeAt > body.lastIndexOf('"role":"assistant"', end)) {
			const call = this.toolCall("bash", { command: "sleep 8; echo steer-probe-done" });
			this.steer = { callId: call.id, sentAt: now, typedAt: {}, seenAt: {}, order: [], duplicates: 0 };
			this.calls(response, model, [call]);
			return;
		}
		const ready = this.toRelaunch.filter((r) => now - r.finishedAt >= 1000);
		if (ready.length > 0) {
			const tasks = ready.map((r) => {
				this.slotGeneration[r.slot] = (this.slotGeneration[r.slot] ?? 0) + 1;
				return this.task(r.slot, this.slotGeneration[r.slot] ?? 0);
			});
			for (const r of ready) this.toRelaunch.splice(this.toRelaunch.indexOf(r), 1);
			this.window.launched += tasks.length;
			this.totals.launched += tasks.length;
			this.calls(response, model, [this.toolCall("subagent", { tasks })]);
			return;
		}
		// The results of the main session's last tool call arrived and nothing new came in: end the turn.
		if (answered) {
			this.answer(response, model, "ok");
			return;
		}
		if (now - this.lastBroadcastAt >= this.options.broadcastEveryMs) {
			this.lastBroadcastAt = now;
			this.broadcastSeq++;
			this.totals.broadcasts++;
			this.broadcastsSent.push({ seq: this.broadcastSeq, sentAt: now });
			this.calls(response, model, [
				this.toolCall("intercom", {
					action: "send",
					to: "subagents:*",
					message: `${BROADCAST} ${this.broadcastSeq} ${Date.now()}`,
				}),
			]);
			return;
		}
		if (this.parentRequests % 5 === 0) {
			this.calls(response, model, [
				this.toolCall("bash", { command: "sleep 2; echo main-tick", wait: { kind: "background" } }),
			]);
			return;
		}
		this.answer(response, model, "ok");
	}

	private task(slot: number, generation: number): object {
		return {
			agent: this.options.childName,
			task: `${CHILD_TASK} s${slot} g${generation}: keep working through the queue.`,
		};
	}

	private async stream(response: ServerResponse, model: string, key: string): Promise<void> {
		for (let index = 0; index < this.options.deltas; index++) {
			if (response.destroyed) return;
			writeChunk(response, model, { content: `${index === 0 ? "" : " "}${key} ${FILLER[index % FILLER.length]}` });
			await sleep(this.options.deltaIntervalMs);
		}
	}

	private calls(response: ServerResponse, model: string, calls: readonly ToolCall[]): void {
		writeChunk(response, model, { tool_calls: calls.map((call, index) => ({ ...call, index })) });
		finish(response, model, "tool_calls");
	}

	private answer(response: ServerResponse, model: string, text: string): void {
		writeChunk(response, model, { content: text });
		finish(response, model, "stop");
	}

	private toolCall(name: string, args: object): ToolCall {
		return {
			id: `call_smoke_${++this.nextCallId}`,
			type: "function",
			function: { name, arguments: JSON.stringify(args) },
		};
	}
}

interface ToolCall {
	readonly id: string;
	readonly type: "function";
	readonly function: { readonly name: string; readonly arguments: string };
}

/** The tool result for `callId` in an `openai-completions` request body, if it is there. */
function toolAnswer(text: string, callId: string): { text: string; isError: boolean } | undefined {
	const at = text.indexOf(`"tool_call_id":"${callId}"`);
	if (at < 0) return undefined;
	const start = text.lastIndexOf('{"role":"tool"', at);
	const slice = text.slice(start < 0 ? Math.max(0, at - 4000) : start, at);
	const content = /"content":"((?:[^"\\]|\\.)*)"/.exec(slice)?.[1] ?? slice;
	return { text: content, isError: /error|not delivered|failed|refused/i.test(content) && !/\bsent\b/i.test(content) };
}

/** Where the request's `messages` array ends: the `tools` array follows it, so new messages land just before. */
function messagesEnd(body: string): number {
	const tools = body.lastIndexOf(',"tools":[');
	return tools < 0 ? body.length : tools;
}

function writeChunk(response: ServerResponse, model: string, delta: object): void {
	if (response.destroyed) return;
	response.write(
		`data: ${JSON.stringify({ id: "chatcmpl-smoke", object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
	);
}

/**
 * The model reports the prompt's size in tokens, about 4 bytes of the request each, so the context grows the way it
 * does with a real provider and Atomic compacts it once it nears the model's window.
 */
const BYTES_PER_TOKEN = 4;
const promptTokens = new WeakMap<ServerResponse, number>();

/** The session a request belongs to: Atomic sends it as `prompt_cache_key` when the model's compat enables it. */
function sessionOf(body: string): string | undefined {
	return /"prompt_cache_key":"([^"]+)"/.exec(body)?.[1];
}

function finish(response: ServerResponse, model: string, reason: "stop" | "tool_calls"): void {
	if (response.destroyed) return;
	const prompt = promptTokens.get(response) ?? 0;
	response.write(
		`data: ${JSON.stringify({
			id: "chatcmpl-smoke",
			object: "chat.completion.chunk",
			created: 0,
			model,
			choices: [{ index: 0, delta: {}, finish_reason: reason }],
			usage: { prompt_tokens: prompt, completion_tokens: 100, total_tokens: prompt + 100 },
		})}\n\n`,
	);
	response.write("data: [DONE]\n\n");
	response.end();
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
