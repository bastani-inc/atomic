/**
 * Loopback `openai-completions` endpoint for the subagent start/fork/resume latency benchmark.
 *
 * Roles:
 * - busy child (system prompt SSPROLE=busy, task `SSP-BUSY <i>`): never finishes. Each turn streams a few deltas, then
 *   runs a background `bash` every 2nd turn, a progress message every `msgEvery` turns, else a `read`.
 * - big child (SSPROLE=big, task `SSP-BIG`): `bigTurns` turns of a foreground `bash` that prints a large output, then
 *   finishes. A later `SSP-RESUME <k>` prompt (a resume probe) is answered at once and ends the run again.
 * - probe child (last user message `SSP-NEW <k>` or `SSP-FORK <k>`): answers at once.
 * - parent: `SSP-LAUNCH` launches the busy children and the big child; `SSP-PROBE <kind> <k>` emits one probe call.
 *
 * Every probe records when the parent's response carrying the call ended and when the probe's first request arrived.
 */
import { appendFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface ServerOptions {
	readonly busy: number;
	readonly bigTurns: number;
	readonly bigCommand: string;
	readonly readPath: string;
	readonly deltas: number;
	readonly deltaIntervalMs: number;
	readonly msgEvery: number;
	readonly eventsFile: string;
}

const FILLER = [
	"checking the module and its tests before the next change",
	"**step** reading `src/module.ts` and comparing the output",
	"- a list item that wraps in a narrow terminal pane and keeps going",
	"> quoted output from the last command",
] as const;

export class StartModelServer {
	private readonly server = createServer((request, response) => void this.handle(request, response));
	private readonly open = new Set<ServerResponse>();
	private nextCallId = 0;
	readonly busyTurns = new Map<string, number>();
	readonly busyLastAt = new Map<string, number>();
	bigTurns = 0;
	bigDone = false;
	bigRunId: string | undefined;
	launched = false;
	readonly probeEmitted = new Map<string, number>();
	readonly probeFirst = new Map<string, number>();
	readonly probeToolResult = new Map<string, number>();
	private pendingProbe: string | undefined;
	requests = { parent: 0, busy: 0, big: 0, probe: 0 };

	constructor(private readonly options: ServerOptions) {}

	async listen(): Promise<number> {
		await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
		return (this.server.address() as AddressInfo).port;
	}

	async close(): Promise<void> {
		for (const response of this.open) response.destroy();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	liveBusy(withinMs: number): number {
		const now = Date.now();
		let live = 0;
		for (const at of this.busyLastAt.values()) if (now - at <= withinMs) live++;
		return live;
	}

	event(record: object): void {
		appendFileSync(this.options.eventsFile, `${JSON.stringify({ t: Date.now(), ...record })}\n`);
	}

	private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const arrived = Date.now();
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = Buffer.concat(chunks).toString("utf8");
		response.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		this.open.add(response);
		response.on("close", () => this.open.delete(response));
		const model = /"model":"([^"]+)"/.exec(body.slice(0, 1024))?.[1] ?? "ssp-model";
		try {
			const lastUser = lastUserText(body);
			const lastAssistant = body.lastIndexOf('"role":"assistant"');
			const fresh = body.slice(Math.max(lastAssistant, 0));
			const probe = /SSP-(NEW|FORK|RESUME) (\d+)/.exec(lastUser) ?? /SSP-(RESUME) (\d+)/.exec(fresh);
			const role = /SSPROLE=(busy|big)/.exec(body.slice(0, 64 * 1024))?.[1];
			if (probe && (role === undefined || role === "big") && !/SSP-PROBE/.test(lastUser)) {
				const key = `${probe[1]!.toLowerCase()}-${probe[2]}`;
				// A probe's first request: a new launch, a fork, or the big child resumed with its probe message.
				if (!this.probeFirst.has(key)) {
					this.probeFirst.set(key, arrived);
					this.event({ kind: "probe-first-request", probe: key, at: arrived, bodyBytes: body.length });
				}
				this.requests.probe++;
				return this.answer(response, model, `probe ${key} done.`);
			}
			if (role === "busy") return await this.busy(body, response, model);
			if (role === "big") return this.big(response, model);
			return this.parent(body, lastUser, response, model, arrived);
		} catch (error) {
			this.event({ kind: "server-error", error: String(error) });
			if (!response.writableEnded) finish(response, model, "stop");
		}
	}

	private async busy(body: string, response: ServerResponse, model: string): Promise<void> {
		const key = /SSP-BUSY (\d+)/.exec(body)?.[1] ?? "?";
		const turn = (this.busyTurns.get(key) ?? 0) + 1;
		this.busyTurns.set(key, turn);
		this.busyLastAt.set(key, Date.now());
		this.requests.busy++;
		for (let index = 0; index < this.options.deltas; index++) {
			if (response.destroyed) return;
			writeChunk(response, model, { content: `${index ? " " : ""}b${key} ${FILLER[index % FILLER.length]}` });
			await sleep(this.options.deltaIntervalMs);
		}
		const calls: object[] = [];
		if (turn % 2 === 0) {
			const seconds = 1 + Math.floor(Math.random() * 4);
			calls.push(
				this.toolCall("bash", {
					command: `sleep ${seconds}; echo SSPDONE ${key} ${turn}`,
					wait: { kind: "background" },
				}),
			);
		}
		if (turn % this.options.msgEvery === 0)
			calls.push(
				this.toolCall("contact_supervisor", { reason: "progress_update", message: `SSPMSG ${key} ${turn}` }),
			);
		if (calls.length === 0) calls.push(this.toolCall("read", { path: this.options.readPath }));
		this.calls(response, model, calls);
	}

	private big(response: ServerResponse, model: string): void {
		this.requests.big++;
		if (this.bigTurns >= this.options.bigTurns) {
			if (!this.bigDone) this.event({ kind: "big-done", turns: this.bigTurns });
			this.bigDone = true;
			this.answer(response, model, "big history done.");
			return;
		}
		this.bigTurns++;
		this.calls(response, model, [this.toolCall("bash", { command: this.options.bigCommand })]);
	}

	private parent(body: string, lastUser: string, response: ServerResponse, model: string, arrived: number): void {
		this.requests.parent++;
		// The tool result of the last probe call arrived with this request.
		if (this.pendingProbe !== undefined && body.lastIndexOf('"role":"tool"') > body.lastIndexOf('"role":"user"')) {
			this.probeToolResult.set(this.pendingProbe, arrived);
			const toolAt = body.lastIndexOf('"role":"tool"');
			this.event({
				kind: "probe-tool-result",
				probe: this.pendingProbe,
				at: arrived,
				sample: body.slice(toolAt, toolAt + 700),
			});
			this.pendingProbe = undefined;
		}
		if (this.bigRunId === undefined && this.launched) {
			const match = /subagent-ssp-big-([0-9a-f]{8})-(\d+)/.exec(body);
			if (match) {
				this.bigRunId = `${match[1]}:${Number(match[2]) - 1}`;
				this.event({ kind: "big-child-id", id: this.bigRunId });
			}
		}
		const answered = body.lastIndexOf('"role":"tool"') > body.lastIndexOf('"role":"user"');
		if (answered) {
			this.answer(response, model, "ok");
			return;
		}
		if (lastUser.includes("SSP-LAUNCH") && !this.launched) {
			this.launched = true;
			const tasks = [
				...Array.from({ length: this.options.busy }, (_, index) => ({
					agent: "ssp-busy",
					task: `SSP-BUSY ${index}: keep working.`,
				})),
				{ agent: "ssp-big", task: "SSP-BIG: build a long history." },
			];
			this.event({ kind: "launch", count: tasks.length });
			this.calls(response, model, [this.toolCall("subagent", { tasks, wait: { kind: "background" } })]);
			return;
		}
		// Steering that arrives while the request is prepared joins it after the probe, so the probe needn't be the last user
		// message: take the first probe after the last assistant message that hasn't had its call yet.
		const fresh = body.slice(Math.max(body.lastIndexOf('"role":"assistant"'), 0));
		const probe = [...fresh.matchAll(/SSP-PROBE (new|fork|resume) (\d+)(?: ([0-9a-f]{8}:\d+))?/g)].find(
			([, kind, k]) => !this.probeEmitted.has(`${kind}-${k}`),
		);
		if (probe) {
			const [, kind, k, id] = probe;
			const key = `${kind}-${k}`;
			const call =
				kind === "resume"
					? this.toolCall("subagent", { action: "resume", id, message: `SSP-RESUME ${k}` })
					: this.toolCall("subagent", {
							agent: "ssp-probe",
							task: `SSP-${kind!.toUpperCase()} ${k}`,
							...(kind === "fork" ? { context: "fork" } : {}),
							wait: { kind: "background" },
						});
			this.pendingProbe = key;
			this.calls(response, model, [call]);
			const emitted = Date.now();
			this.probeEmitted.set(key, emitted);
			this.event({ kind: "probe-emitted", probe: key, at: emitted, parentBodyBytes: body.length });
			return;
		}
		this.answer(response, model, "ok");
	}

	private calls(response: ServerResponse, model: string, calls: object[]): void {
		writeChunk(response, model, { tool_calls: calls.map((call, index) => ({ ...call, index })) });
		finish(response, model, "tool_calls");
	}

	private answer(response: ServerResponse, model: string, text: string): void {
		writeChunk(response, model, { content: text });
		finish(response, model, "stop");
	}

	private toolCall(name: string, args: object) {
		return {
			index: 0,
			id: `call_ssp_${++this.nextCallId}`,
			type: "function",
			function: { name, arguments: JSON.stringify(args) },
		};
	}
}

/** The text of the last user message of an openai-completions request body. */
function lastUserText(body: string): string {
	const at = body.lastIndexOf('"role":"user"');
	if (at < 0) return "";
	return body.slice(at, at + 2000);
}

function writeChunk(response: ServerResponse, model: string, delta: object): void {
	if (response.destroyed) return;
	response.write(
		`data: ${JSON.stringify({ id: "chatcmpl-ssp", object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
	);
}

function finish(response: ServerResponse, model: string, reason: "stop" | "tool_calls"): void {
	if (response.destroyed) return;
	response.write(
		`data: ${JSON.stringify({
			id: "chatcmpl-ssp",
			object: "chat.completion.chunk",
			created: 0,
			model,
			choices: [{ index: 0, delta: {}, finish_reason: reason }],
			usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 },
		})}\n\n`,
	);
	response.write("data: [DONE]\n\n");
	response.end();
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
