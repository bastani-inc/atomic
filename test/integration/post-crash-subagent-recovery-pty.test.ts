import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, test } from "vitest";
import { removeTempRootReleasingBroker } from "../helpers/detached-broker.js";
import { prepareAgentDir, prepareInstalledPackage } from "../helpers/event-loop-guard-fixture.js";
import { type PtyProgram, startPtyProgram } from "../helpers/pty-program.js";
import {
	type RecordedProcess,
	recordProcess,
	signalRecordedProcess,
	waitUntilGone,
} from "../helpers/recorded-process.js";
import { makeTempDirectory, moduleDir, readTextSync, sleep } from "../helpers/runtime.js";
import { type ChatRequest, messageText } from "../helpers/scripted-chat-server.js";

const PACKAGE = join(moduleDir(import.meta.url), "../../packages/coding-agent");
/** Real PTY session with two isolated-engine process lifetimes (initial + post-crash recovery) and a subagent turn. */
const POST_CRASH_PTY_TIMEOUT_MS = 120_000;
const STEP_TIMEOUT_MS = 45_000;
const POLL_MS = 50;
const PROVIDER = "guard-loopback";
const MODEL = "guard-model";

const PID_EXTENSION = `import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const cfg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixture.json"), "utf8"));
let recordedStartup = false;
export default (atomic) => {
	atomic.on("session_start", async (event, ctx) => {
		if (ctx.subagentPolicy !== undefined) {
			if (cfg.delayRestoredChildStartMs) {
				let pids = [];
				try {
					pids = readFileSync(cfg.pidFile, "utf8").split(/\\r?\\n/u).filter(Boolean);
				} catch {}
				if (pids.length >= 2) {
					await new Promise((resolve) => {
						const t = setTimeout(resolve, cfg.delayRestoredChildStartMs);
						ctx.sessionSignal?.addEventListener("abort", () => {
							clearTimeout(t);
							resolve();
						}, { once: true });
					});
				}
			}
			return;
		}
		if (ctx.isPresentationOnly === true || (event.reason !== "startup" && event.reason !== "resume") || recordedStartup) return;
		const sessionId = ctx.sessionManager.getSessionId();
		if (cfg.resumeFile && event.reason === "startup") {
			let reopening = false;
			try { reopening = readFileSync(cfg.pidFile, "utf8").length > 0; } catch {}
			if (reopening) {
				const children = new Map();
				for (const entry of ctx.sessionManager.getEntries())
					if (entry.type === "custom" && entry.customType === "subagent-child") children.set(entry.data.childId, entry.data);
				appendFileSync(cfg.resumeFile, JSON.stringify([...children.values()]));
			}
		}
		appendFileSync(cfg.pidFile, JSON.stringify({ pid: process.pid, sessionId }) + "\\n");
		recordedStartup = true;
	});
	atomic.events.on("subagent:await-intercom-peer", () => {
		if (!cfg.restoreFile) return;
		appendFileSync(cfg.restoreFile, JSON.stringify({ pid: process.pid }) + "\\n");
	});
	atomic.on("session_shutdown", (_event, ctx) => {
		if (ctx.subagentPolicy !== undefined || ctx.isPresentationOnly === true || !cfg.shutdownFile) return;
		const gone = ctx.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "subagent-child-record" && entry.data?.terminalStatus === "gone")
			.length;
		appendFileSync(cfg.shutdownFile, JSON.stringify({ pid: process.pid, gone }) + "\\n");
	});
};`;

async function readBody(request: IncomingMessage): Promise<string> {
	const parts: Buffer[] = [];
	for await (const part of request) parts.push(part as Buffer);
	return Buffer.concat(parts).toString("utf8");
}

function sseChunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
	return `data: ${JSON.stringify({
		id: "scripted",
		object: "chat.completion.chunk",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	})}\n\n`;
}

function sseEnd(response: ServerResponse, finishReason: "stop" | "tool_calls"): void {
	response.write(sseChunk({}, finishReason));
	response.write(
		`data: ${JSON.stringify({
			id: "scripted",
			object: "chat.completion.chunk",
			choices: [],
			usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
		})}\n\n`,
	);
	response.end("data: [DONE]\n\n");
}

function readPids(file: string): number[] {
	try {
		return readTextSync(file, "utf8")
			.split(/\r?\n/u)
			.filter(Boolean)
			.map((line) => (JSON.parse(line) as { pid: number }).pid);
	} catch {
		return [];
	}
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs: number, what: string): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = fn();
		if (value !== undefined) return value;
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}`);
		await sleep(POLL_MS);
	}
}

/** The extension records one main-session startup per engine. Windows can reuse a retired engine's PID. */
function waitForEngineStartup(pidFile: string, generation: number): Promise<number> {
	return waitFor(() => readPids(pidFile)[generation - 1], STEP_TIMEOUT_MS, `engine #${generation} startup`);
}

describe("post-crash subagent recovery in a real PTY", () => {
	test.each(["engine crash", "/quit"] as const)(
		"restores running subagents into /tasks after %s",
		async (ending) => {
			const quitting = ending !== "engine crash";
			const childCount = quitting ? 3 : 1;
			const root = makeTempDirectory("atomic-post-crash-subagent-");
			const agentDir = join(root, "agent");
			const project = join(root, "project");
			const sessionsDir = join(root, "sessions");
			const installed = join(root, "installed");
			const pidFile = join(root, "engine-pids.jsonl");
			const resumeFile = join(root, "resumed-children.json");
			const extension = join(root, "record-pid.ts");

			const childGen1Started = Promise.withResolvers<void>();
			const childGen2Started = Promise.withResolvers<void>();
			const releaseChildGen2 = Promise.withResolvers<void>();
			const openResponses = new Set<ServerResponse>();
			const requestLog: string[] = [];
			let childRequests = 0;

			const server = createServer((request, response) => {
				openResponses.add(response);
				response.once("close", () => openResponses.delete(response));
				void (async () => {
					const parsed = JSON.parse(await readBody(request)) as ChatRequest;
					const last = parsed.messages.at(-1);
					const allText = parsed.messages.map((message) => messageText(message)).join("\n");
					const lastUser = [...parsed.messages].reverse().find((message) => message.role === "user");
					const lastUserText = messageText(lastUser);
					const isChild = !allText.includes("LAUNCH_WORKER") && allText.includes("HOLD_WORKER_TASK");
					requestLog.push(
						`${isChild ? "child" : "main"}(msgs=${parsed.messages.length},last=${last?.role}:${messageText(last).slice(0, 80)})`,
					);
					response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
					response.write(sseChunk({ role: "assistant", content: "" }));

					if (isChild) {
						childRequests++;
						if (childRequests <= childCount) {
							response.write(sseChunk({ content: "working before shutdown" }));
							if (childRequests === childCount) childGen1Started.resolve();
							// Hold the streams open until the first engine ends.
							await new Promise<void>((resolve) => {
								response.once("close", resolve);
							});
							return;
						}
						response.write(sseChunk({ content: "continuing after restart" }));
						if (childRequests === childCount * 2) childGen2Started.resolve();
						await Promise.race([
							releaseChildGen2.promise,
							new Promise<void>((resolve) => response.once("close", resolve)),
						]);
						if (!response.destroyed) sseEnd(response, "stop");
						return;
					}

					if (last?.role === "tool" && allText.includes("LAUNCH_WORKER")) {
						response.write(sseChunk({ content: "WORKER_LAUNCHED_OK" }));
						sseEnd(response, "stop");
						return;
					}

					if (last?.role === "user" && lastUserText.includes("LAUNCH_WORKER")) {
						response.write(sseChunk({ content: "Launching worker." }));
						response.write(
							sseChunk({
								tool_calls: [
									{
										index: 0,
										id: "call_launch_worker",
										type: "function",
										function: {
											name: "subagent",
											arguments: JSON.stringify({
												context: "fresh",
												model: `${PROVIDER}/${MODEL}`,
												...(quitting
													? {
															tasks: [1, 2, 3].map((i) => ({
																agent: "worker",
																task: `HOLD_WORKER_TASK_${i}`,
															})),
														}
													: { agent: "worker", task: "HOLD_WORKER_TASK" }),
											}),
										},
									},
								],
							}),
						);
						sseEnd(response, "tool_calls");
						return;
					}

					response.write(sseChunk({ content: "ok" }));
					sseEnd(response, "stop");
				})().catch(() => {
					if (!response.headersSent) response.writeHead(500);
					response.end();
				});
			});
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			const { port } = server.address() as AddressInfo;

			let program: PtyProgram | undefined;
			let engine1Proc: RecordedProcess | undefined;
			try {
				prepareAgentDir(agentDir, `http://127.0.0.1:${port}/v1`);
				// Crash recovery is automatic even when an ordinary resume would ask.
				const subagentConfigDir = join(agentDir, "extensions", "subagent");
				mkdirSync(subagentConfigDir, { recursive: true });
				writeFileSync(
					join(subagentConfigDir, "config.json"),
					JSON.stringify({ resumeInFlight: quitting ? "auto" : "ask" }),
				);
				prepareInstalledPackage(PACKAGE, installed);
				mkdirSync(project, { recursive: true });
				mkdirSync(sessionsDir, { recursive: true });
				writeFileSync(join(root, "fixture.json"), JSON.stringify({ pidFile, resumeFile }));
				writeFileSync(extension, PID_EXTENSION);

				const start = (sessionId?: string) =>
					startPtyProgram({
						executable: process.execPath,
						args: [
							join(PACKAGE, "dist/cli.js"),
							"--offline",
							"--no-mcp",
							"--approve",
							...(!quitting ? ["--session-dir", sessionsDir] : []),
							...(sessionId === undefined ? [] : ["--session", sessionId]),
							"-e",
							extension,
						],
						cwd: project,
						env: {
							...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
							HOME: root,
							USERPROFILE: root,
							ATOMIC_CODING_AGENT_DIR: agentDir,
							ATOMIC_PACKAGE_DIR: installed,
							ATOMIC_SKIP_VERSION_CHECK: "1",
							ATOMIC_TELEMETRY: "0",
							CI: "0",
							NODE_ENV: "",
							VITEST: "",
							PATH: process.env.PATH ?? "",
						},
						timeoutMs: POST_CRASH_PTY_TIMEOUT_MS,
						cols: 120,
						rows: 40,
					});

				program = start();
				const engine1Pid = await waitFor(() => readPids(pidFile)[0], STEP_TIMEOUT_MS, "first engine pid");
				engine1Proc = await recordProcess(engine1Pid);

				await program.waitForScreen((screen) => screen.includes("guard-model"), STEP_TIMEOUT_MS, "initial prompt");
				program.write("LAUNCH_WORKER\r");

				// Wait until each worker is streaming and the main turn finished launching them.
				await Promise.race([
					childGen1Started.promise,
					sleep(STEP_TIMEOUT_MS).then(() => {
						throw new Error(
							`Child never started in engine #1. pids=${JSON.stringify(readPids(pidFile))} requests=${JSON.stringify(requestLog)}\nScreen:\n${program?.screen()}`,
						);
					}),
				]);
				await program.waitForScreen(
					(screen) => screen.includes("WORKER_LAUNCHED_OK"),
					STEP_TIMEOUT_MS,
					"main launch reply",
				);

				if (quitting) {
					const { sessionId } = JSON.parse(readTextSync(pidFile, "utf8").trim()) as { sessionId: string };
					const quitOutputStart = program.output().length;
					program.write("/quit\r");
					assert.deepEqual(await program.exited, { exitCode: 0, timedOut: false });
					assert.doesNotMatch(
						program.output().slice(quitOutputStart),
						/Failed to save a subagent-child record|SessionClosed/,
					);
					program = start(sessionId);
				} else {
					assert.equal(await signalRecordedProcess(engine1Proc, "SIGKILL"), true);
					await waitUntilGone(engine1Proc, 10_000);
				}

				// Replacement engine starts and automatically restores the running workers.
				await waitForEngineStartup(pidFile, 2);

				await Promise.race([
					childGen2Started.promise,
					sleep(STEP_TIMEOUT_MS).then(() => {
						throw new Error(
							`Child never restored in engine #2. pids=${JSON.stringify(readPids(pidFile))} requests=${JSON.stringify(requestLog)}\nScreen:\n${program?.screen()}`,
						);
					}),
				]);

				// Open /tasks in the real PTY and verify worker is listed without any user resume prompt or recovery error.
				program.write("/tasks\r");
				await program.waitForScreen(
					(screen) =>
						screen.includes("enter/→ open") && screen.includes("worker") && screen.includes("HOLD_WORKER_TASK"),
					STEP_TIMEOUT_MS,
					"restored worker listed in /tasks",
				);
				const tasksScreen = program.screen();
				assert.doesNotMatch(tasksScreen, /Resume interrupted subagents/i);
				assert.doesNotMatch(tasksScreen, /Session recovery failed/i);
				assert.equal(childRequests, childCount * 2, "each child launched and restored exactly once");
				if (quitting) {
					const children = JSON.parse(readTextSync(resumeFile, "utf8")) as {
						state: string;
						childSessionId: string;
						elapsedSpan?: { endedAt?: number };
					}[];
					assert.equal(new Set(children.map((child) => child.childSessionId)).size, childCount);
					assert.ok(
						children.every(
							(child) => child.state === "running" && typeof child.elapsedSpan?.endedAt === "number",
						),
						"the owner durably saved each interrupted child's final elapsed span without making it terminal",
					);
				}

				// Close /tasks, let restored worker finish, and quit cleanly.
				releaseChildGen2.resolve();
				program.write("\x1b");
				await program.waitForScreen((screen) => !screen.includes("enter/→ open"), STEP_TIMEOUT_MS, "/tasks closed");
				program.write("/quit\r");
				const exit = await program.exited;
				assert.equal(exit.timedOut, false);
			} finally {
				releaseChildGen2.resolve();
				for (const res of [...openResponses]) res.destroy();
				program?.kill();
				server.closeAllConnections?.();
				await new Promise<void>((resolve) => server.close(() => resolve()));
				await removeTempRootReleasingBroker(root, agentDir);
			}
		},
		POST_CRASH_PTY_TIMEOUT_MS,
	);

	test(
		"a second crash while the restored subagent is mid-restore pauses it in engine #3 with no duplicate wake notes and recovers once on explicit resume (#6856)",
		async () => {
			const root = makeTempDirectory("atomic-post-crash-second-");
			const agentDir = join(root, "agent");
			const project = join(root, "project");
			const sessionsDir = join(root, "sessions");
			const installed = join(root, "installed");
			const pidFile = join(root, "engine-pids.jsonl");
			const extension = join(root, "record-pid.ts");

			const childGen1Started = Promise.withResolvers<void>();
			const childGen2Started = Promise.withResolvers<void>();
			const childGen3Started = Promise.withResolvers<void>();
			const releaseChildGen3 = Promise.withResolvers<void>();
			const openResponses = new Set<ServerResponse>();
			const childRequestsPayloads: ChatRequest[] = [];

			const server = createServer((request, response) => {
				openResponses.add(response);
				response.once("close", () => openResponses.delete(response));
				void (async () => {
					const parsed = JSON.parse(await readBody(request)) as ChatRequest;
					const last = parsed.messages.at(-1);
					const allText = parsed.messages.map((message) => messageText(message)).join("\n");
					const lastUser = [...parsed.messages].reverse().find((message) => message.role === "user");
					const lastUserText = messageText(lastUser);
					const isChild = !allText.includes("LAUNCH_WORKER") && allText.includes("HOLD_WORKER_TASK");
					response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
					response.write(sseChunk({ role: "assistant", content: "" }));

					if (isChild) {
						childRequestsPayloads.push(parsed);
						const n = childRequestsPayloads.length;
						if (n === 1) {
							response.write(sseChunk({ content: "gen1 working" }));
							childGen1Started.resolve();
							await new Promise<void>((resolve) => response.once("close", resolve));
							return;
						}
						if (n === 2) {
							response.write(sseChunk({ content: "gen2 mid-restore" }));
							childGen2Started.resolve();
							await new Promise<void>((resolve) => response.once("close", resolve));
							return;
						}
						response.write(sseChunk({ content: "gen3 recovered" }));
						childGen3Started.resolve();
						await Promise.race([
							releaseChildGen3.promise,
							new Promise<void>((resolve) => response.once("close", resolve)),
						]);
						if (!response.destroyed) sseEnd(response, "stop");
						return;
					}

					if (last?.role === "tool" && allText.includes("RESUME_PAUSED_WORKER")) {
						response.write(sseChunk({ content: "WORKER_RESUMED_OK" }));
						sseEnd(response, "stop");
						return;
					}

					if (last?.role === "user" && lastUserText.includes("RESUME_PAUSED_WORKER")) {
						const match = /action:\s*"resume",\s*id:\s*"([^"]+)"/.exec(allText);
						assert.ok(match?.[1], `expected recovery notice with resume child id in prompt: ${allText}`);
						response.write(sseChunk({ content: "Resuming paused worker." }));
						response.write(
							sseChunk({
								tool_calls: [
									{
										index: 0,
										id: "call_resume_worker_3",
										type: "function",
										function: {
											name: "subagent",
											arguments: JSON.stringify({
												action: "resume",
												id: match[1],
												message: "CONTINUE_AFTER_CRASH_LOOP",
											}),
										},
									},
								],
							}),
						);
						sseEnd(response, "tool_calls");
						return;
					}

					if (last?.role === "tool" && allText.includes("LAUNCH_WORKER")) {
						response.write(sseChunk({ content: "WORKER_LAUNCHED_OK" }));
						sseEnd(response, "stop");
						return;
					}

					if (last?.role === "user" && lastUserText.includes("LAUNCH_WORKER")) {
						response.write(sseChunk({ content: "Launching worker." }));
						response.write(
							sseChunk({
								tool_calls: [
									{
										index: 0,
										id: "call_launch_worker_2",
										type: "function",
										function: {
											name: "subagent",
											arguments: JSON.stringify({
												context: "fresh",
												agent: "worker",
												model: `${PROVIDER}/${MODEL}`,
												task: "HOLD_WORKER_TASK",
											}),
										},
									},
								],
							}),
						);
						sseEnd(response, "tool_calls");
						return;
					}

					response.write(sseChunk({ content: "ok" }));
					sseEnd(response, "stop");
				})().catch(() => {
					if (!response.headersSent) response.writeHead(500);
					response.end();
				});
			});
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			const { port } = server.address() as AddressInfo;

			let program: PtyProgram | undefined;
			try {
				prepareAgentDir(agentDir, `http://127.0.0.1:${port}/v1`);
				prepareInstalledPackage(PACKAGE, installed);
				mkdirSync(project, { recursive: true });
				mkdirSync(sessionsDir, { recursive: true });
				writeFileSync(join(root, "fixture.json"), JSON.stringify({ pidFile }));
				writeFileSync(extension, PID_EXTENSION);

				program = startPtyProgram({
					executable: process.execPath,
					args: [
						join(PACKAGE, "dist/cli.js"),
						"--offline",
						"--no-mcp",
						"--approve",
						"--session-dir",
						sessionsDir,
						"-e",
						extension,
					],
					cwd: project,
					env: {
						...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
						HOME: root,
						USERPROFILE: root,
						ATOMIC_CODING_AGENT_DIR: agentDir,
						ATOMIC_PACKAGE_DIR: installed,
						ATOMIC_SKIP_VERSION_CHECK: "1",
						ATOMIC_TELEMETRY: "0",
						CI: "0",
						NODE_ENV: "",
						VITEST: "",
						PATH: process.env.PATH ?? "",
					},
					timeoutMs: POST_CRASH_PTY_TIMEOUT_MS,
					cols: 120,
					rows: 40,
				});

				const engine1Pid = await waitFor(() => readPids(pidFile)[0], STEP_TIMEOUT_MS, "engine #1 pid");
				const engine1Proc = await recordProcess(engine1Pid);

				await program.waitForScreen((screen) => screen.includes("guard-model"), STEP_TIMEOUT_MS, "initial prompt");
				program.write("LAUNCH_WORKER\r");
				await Promise.race([
					childGen1Started.promise,
					sleep(STEP_TIMEOUT_MS).then(() => {
						throw new Error(`Child never started in gen1. Screen:\n${program?.screen()}`);
					}),
				]);
				await program.waitForScreen(
					(screen) => screen.includes("WORKER_LAUNCHED_OK"),
					STEP_TIMEOUT_MS,
					"main launch reply",
				);

				// Crash #1 -> engine #2 restores worker.
				assert.equal(await signalRecordedProcess(engine1Proc, "SIGKILL"), true);
				await waitUntilGone(engine1Proc, 10_000);

				const engine2Proc = await recordProcess(await waitForEngineStartup(pidFile, 2));
				await Promise.race([
					childGen2Started.promise,
					sleep(STEP_TIMEOUT_MS).then(() => {
						throw new Error(`Child never restored in gen2. Screen:\n${program?.screen()}`);
					}),
				]);

				// Crash #2 while worker is mid-restore in engine #2 -> engine #3 trips the crash-loop guard and pauses the child.
				assert.equal(await signalRecordedProcess(engine2Proc, "SIGKILL"), true);
				await waitUntilGone(engine2Proc, 10_000);

				await waitForEngineStartup(pidFile, 3);
				await program.waitForScreen(
					(screen) =>
						screen.includes("Paused · awaiting resume") &&
						screen.includes("Session recovery") &&
						screen.includes("paused · awaiting resume"),
					STEP_TIMEOUT_MS,
					"engine #3 crash-loop pause notice",
				);
				assert.equal(
					childRequestsPayloads.length,
					2,
					"crash-loop guard pauses the child in engine #3 instead of auto-restarting it",
				);
				assert.doesNotMatch(program.screen(), /Session recovery failed/i);

				// Explicit user resume recovers the paused child exactly once with no duplicate restart wake notes.
				program.write("RESUME_PAUSED_WORKER\r");
				await Promise.race([
					childGen3Started.promise,
					sleep(STEP_TIMEOUT_MS).then(() => {
						throw new Error(`Child never resumed explicitly in gen3. Screen:\n${program?.screen()}`);
					}),
				]);
				await program.waitForScreen(
					(screen) => screen.includes("WORKER_RESUMED_OK"),
					STEP_TIMEOUT_MS,
					"explicit resume reply in gen3",
				);

				assert.equal(
					childRequestsPayloads.length,
					3,
					"exactly one child turn per generation (initial, auto-restore, explicit resume)",
				);
				const gen2Notes = childRequestsPayloads[1]!.messages.filter((message) =>
					messageText(message).includes("Atomic restarted while you were working"),
				);
				const gen3Notes = childRequestsPayloads[2]!.messages.filter((message) =>
					messageText(message).includes("Atomic restarted while you were working"),
				);
				assert.equal(gen2Notes.length, 1, `expected 1 restart note in gen2, got ${gen2Notes.length}`);
				assert.equal(
					gen3Notes.length,
					1,
					`expected no duplicate restart note on explicit gen3 resume, got ${gen3Notes.length}`,
				);
				assert.ok(
					childRequestsPayloads[2]!.messages.some((message) =>
						messageText(message).includes("CONTINUE_AFTER_CRASH_LOOP"),
					),
					"explicit resume delivers the user's message to the recovered child",
				);

				program.write("/tasks\r");
				await program.waitForScreen(
					(screen) =>
						screen.includes("enter/→ open") &&
						screen.includes("worker") &&
						screen.includes("CONTINUE_AFTER_CRASH_LOOP"),
					STEP_TIMEOUT_MS,
					"resumed worker listed in /tasks after explicit resume",
				);
				assert.doesNotMatch(program.screen(), /Session recovery failed/i);

				releaseChildGen3.resolve();
				program.write("\x1b");
				await program.waitForScreen((screen) => !screen.includes("enter/→ open"), STEP_TIMEOUT_MS, "/tasks closed");
				program.write("/quit\r");
				const exit = await program.exited;
				assert.equal(exit.timedOut, false);
			} finally {
				releaseChildGen3.resolve();
				for (const res of [...openResponses]) res.destroy();
				program?.kill();
				server.closeAllConnections?.();
				await new Promise<void>((resolve) => server.close(() => resolve()));
				await removeTempRootReleasingBroker(root, agentDir);
			}
		},
		POST_CRASH_PTY_TIMEOUT_MS,
	);

	test(
		"/quit during post-crash subagent recovery exits promptly with session_shutdown executed instead of hanging on awaitIntercomPeer",
		async () => {
			const root = makeTempDirectory("atomic-post-crash-quit-");
			const agentDir = join(root, "agent");
			const project = join(root, "project");
			const sessionsDir = join(root, "sessions");
			const installed = join(root, "installed");
			const pidFile = join(root, "engine-pids.jsonl");
			const restoreFile = join(root, "engine-restore.jsonl");
			const shutdownFile = join(root, "engine-shutdown.jsonl");
			const extension = join(root, "record-pid.ts");

			const childGen1Started = Promise.withResolvers<void>();
			const openResponses = new Set<ServerResponse>();

			const server = createServer((request, response) => {
				openResponses.add(response);
				response.once("close", () => openResponses.delete(response));
				void (async () => {
					const parsed = JSON.parse(await readBody(request)) as ChatRequest;
					const last = parsed.messages.at(-1);
					const allText = parsed.messages.map((message) => messageText(message)).join("\n");
					const lastUser = [...parsed.messages].reverse().find((message) => message.role === "user");
					const lastUserText = messageText(lastUser);
					const isChild = !allText.includes("LAUNCH_WORKER") && allText.includes("HOLD_WORKER_TASK");
					response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
					response.write(sseChunk({ role: "assistant", content: "" }));

					if (isChild) {
						response.write(sseChunk({ content: "working" }));
						childGen1Started.resolve();
						await new Promise<void>((resolve) => response.once("close", resolve));
						return;
					}

					if (last?.role === "tool" && allText.includes("LAUNCH_WORKER")) {
						response.write(sseChunk({ content: "WORKER_LAUNCHED_OK" }));
						sseEnd(response, "stop");
						return;
					}

					if (last?.role === "user" && lastUserText.includes("LAUNCH_WORKER")) {
						response.write(sseChunk({ content: "Launching worker." }));
						response.write(
							sseChunk({
								tool_calls: [
									{
										index: 0,
										id: "call_launch_worker_quit",
										type: "function",
										function: {
											name: "subagent",
											arguments: JSON.stringify({
												context: "fresh",
												agent: "worker",
												model: `${PROVIDER}/${MODEL}`,
												task: "HOLD_WORKER_TASK",
											}),
										},
									},
								],
							}),
						);
						sseEnd(response, "tool_calls");
						return;
					}

					response.write(sseChunk({ content: "ok" }));
					sseEnd(response, "stop");
				})().catch(() => {
					if (!response.headersSent) response.writeHead(500);
					response.end();
				});
			});
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			const { port } = server.address() as AddressInfo;

			let program: PtyProgram | undefined;
			try {
				prepareAgentDir(agentDir, `http://127.0.0.1:${port}/v1`);
				prepareInstalledPackage(PACKAGE, installed);
				mkdirSync(project, { recursive: true });
				mkdirSync(sessionsDir, { recursive: true });
				writeFileSync(
					join(root, "fixture.json"),
					JSON.stringify({ pidFile, restoreFile, shutdownFile, delayRestoredChildStartMs: 10_000 }),
				);
				writeFileSync(extension, PID_EXTENSION);

				program = startPtyProgram({
					executable: process.execPath,
					args: [
						join(PACKAGE, "dist/cli.js"),
						"--offline",
						"--no-mcp",
						"--approve",
						"--session-dir",
						sessionsDir,
						"-e",
						extension,
					],
					cwd: project,
					env: {
						...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
						HOME: root,
						USERPROFILE: root,
						ATOMIC_CODING_AGENT_DIR: agentDir,
						ATOMIC_PACKAGE_DIR: installed,
						ATOMIC_SKIP_VERSION_CHECK: "1",
						ATOMIC_TELEMETRY: "0",
						CI: "0",
						NODE_ENV: "",
						VITEST: "",
						PATH: process.env.PATH ?? "",
					},
					timeoutMs: POST_CRASH_PTY_TIMEOUT_MS,
					cols: 120,
					rows: 40,
				});

				const engine1Pid = await waitFor(() => readPids(pidFile)[0], STEP_TIMEOUT_MS, "engine #1 pid");
				const engine1Proc = await recordProcess(engine1Pid);

				await program.waitForScreen((screen) => screen.includes("guard-model"), STEP_TIMEOUT_MS, "initial prompt");
				program.write("LAUNCH_WORKER\r");
				await Promise.race([
					childGen1Started.promise,
					sleep(STEP_TIMEOUT_MS).then(() => {
						throw new Error(`Child never started in engine #1. Screen:\n${program?.screen()}`);
					}),
				]);
				await program.waitForScreen(
					(screen) => screen.includes("WORKER_LAUNCHED_OK"),
					STEP_TIMEOUT_MS,
					"main launch reply",
				);

				// Kill engine #1; wait until engine #2 enters session_recovery_restore, then immediately send /quit.
				assert.equal(await signalRecordedProcess(engine1Proc, "SIGKILL"), true);
				await waitUntilGone(engine1Proc, 10_000);

				const engine2Pid = await waitFor(
					() => readPids(restoreFile)[0],
					STEP_TIMEOUT_MS,
					"engine #2 entering awaitIntercomPeer during post-crash restore",
				);
				const quitSentAt = Date.now();
				program.write("/quit\r");
				const exit = await program.exited;
				const quitElapsedMs = Date.now() - quitSentAt;
				assert.equal(exit.timedOut, false);
				assert.ok(
					quitElapsedMs < 4_000,
					`expected /quit during post-crash recovery to exit cleanly (<4000ms, not hit ENGINE_SHUTDOWN_GRACE_MS), took ${quitElapsedMs}ms`,
				);
				const shutdownRecords = readTextSync(shutdownFile, "utf8")
					.split(/\r?\n/u)
					.filter(Boolean)
					.map((line) => JSON.parse(line) as { pid: number; gone: number });
				const engine2Shutdown = shutdownRecords.find((record) => record.pid === engine2Pid);
				assert.ok(
					engine2Shutdown !== undefined,
					`expected session_shutdown to run in replacement engine ${engine2Pid}, saw ${JSON.stringify(shutdownRecords)}`,
				);
				assert.equal(
					engine2Shutdown.gone,
					0,
					"aborting post-crash restore on /quit must never mark a healthy child gone",
				);
			} finally {
				for (const res of [...openResponses]) res.destroy();
				program?.kill();
				server.closeAllConnections?.();
				await new Promise<void>((resolve) => server.close(() => resolve()));
				await removeTempRootReleasingBroker(root, agentDir);
			}
		},
		POST_CRASH_PTY_TIMEOUT_MS,
	);
});
