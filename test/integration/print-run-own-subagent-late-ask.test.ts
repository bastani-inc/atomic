/**
 * A print run whose own subagent asks it something just as the run ends exits without waiting out the broker's wait
 * for a confirmation the quitting run can't give.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { RECIPIENT_RECEIPT_TIMEOUT_MS } from "../../packages/intercom/retry-policy.js";
import { removeTempRootReleasingBroker } from "../helpers/detached-broker.js";
import { makeTempDirectory, moduleDir, readStreamText, spawnProcess } from "../helpers/runtime.js";
import { messageText, startScriptedChatServer } from "../helpers/scripted-chat-server.js";

const CLI = join(moduleDir(import.meta.url), "../../packages/coding-agent/dist/cli.js");
const CLI_RUN_TIMEOUT_MS = 90_000;
const BROKER_CLEANUP_TIMEOUT_MS = 30_000;

test(
	"a print run exits soon after its answer although its own subagent asks it something as it ends",
	async () => {
		const root = makeTempDirectory("print-run-own-subagent-late-ask-");
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });

		let answeredAt: number | undefined;
		let childAsked = false;
		const childWaiting = Promise.withResolvers<void>();
		const answering = Promise.withResolvers<void>();
		const server = await startScriptedChatServer(async ({ messages }) => {
			const users = messages
				.filter((message) => message.role === "user")
				.map(messageText)
				.join("\n");
			const toolResults = messages.filter((message) => message.role === "tool").length;
			if (users.includes("CHILD-LATE-ASK")) {
				if (toolResults > 0) return { label: "child-done", text: "CHILD-DONE", chunks: 1, chunkDelayMs: 0 };
				// The worker asks as the run's answer goes out, so its question lands as the run ends.
				childWaiting.resolve();
				await answering.promise;
				const supervisor = /supervisor session "([^"]+)"/.exec(messages.map(messageText).join("\n"))?.[1];
				assert.ok(supervisor, "the worker's prompt names its supervisor session");
				childAsked = true;
				return {
					label: "child-ask",
					text: "",
					chunks: 1,
					chunkDelayMs: 0,
					toolCalls: [
						{
							name: "intercom",
							arguments: {
								action: "ask",
								to: supervisor,
								message: "LATE-QUESTION",
								wait: { kind: "foreground", budgetMs: 30_000 },
							},
						},
					],
				};
			}
			if (users.includes("LATE-ASK-RUN")) {
				if (toolResults === 0) {
					return {
						label: "parent-launch",
						text: "Launching a worker.",
						chunks: 1,
						chunkDelayMs: 0,
						toolCalls: [
							{
								name: "subagent",
								arguments: {
									context: "fresh",
									agent: "worker",
									task: "CHILD-LATE-ASK: ask your supervisor one question.",
									heartbeatMs: 0,
								},
							},
						],
					};
				}
				// The run answers once its worker is about to ask.
				await childWaiting.promise;
				answering.resolve();
				answeredAt = performance.now();
				return { label: "parent-answer", text: "PARENT-ANSWER", chunks: 1, chunkDelayMs: 0 };
			}
			return { label: "other", text: "OTHER", chunks: 1, chunkDelayMs: 0 };
		});

		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					scripted: {
						api: "openai-completions",
						apiKey: "fixture",
						baseUrl: server.baseUrl,
						models: [
							{
								id: "local",
								name: "local",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 200000,
								maxTokens: 4096,
							},
						],
					},
				},
			}),
		);
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				defaultProvider: "scripted",
				defaultModel: "local",
				lastChangelogVersion: "0.0.0",
				firstRunOnboardingStartedVersion: "0.0.0",
				onboardedVersion: "0.0.0",
				sessionSummary: { enabled: false },
			}),
		);
		const osEnv: Record<string, string> = {};
		for (const key of ["PATH", "SystemRoot", "ComSpec", "PATHEXT", "TMPDIR", "TMP", "TEMP"]) {
			const value = process.env[key];
			if (value !== undefined) osEnv[key] = value;
		}

		try {
			const run = spawnProcess(
				[
					process.execPath,
					CLI,
					"--offline",
					"--no-mcp",
					"--provider",
					"scripted",
					"--model",
					"local",
					"-p",
					"LATE-ASK-RUN: launch a worker and finish.",
				],
				{
					cwd,
					env: {
						...osEnv,
						HOME: root,
						USERPROFILE: root,
						ATOMIC_CODING_AGENT_DIR: agentDir,
						ATOMIC_CODING_AGENT_SESSION_DIR: "",
						ATOMIC_STORAGE: "",
						ATOMIC_SESSIONS_STORAGE: "",
						ATOMIC_INTERCOM_SESSION_ID: "",
						ATOMIC_SKIP_VERSION_CHECK: "1",
						ATOMIC_TELEMETRY: "0",
					},
					stdout: "pipe",
					stderr: "pipe",
					timeout: CLI_RUN_TIMEOUT_MS,
				},
			);
			const [code, stdout, stderr] = await Promise.all([
				run.exited.then((exitCode) => ({ exitCode, at: performance.now() })),
				readStreamText(run.stdout),
				readStreamText(run.stderr),
			]);
			assert.equal(code.exitCode, 0, stderr);
			assert.match(stdout, /PARENT-ANSWER/);
			assert.ok(
				childAsked && answeredAt !== undefined,
				`the worker asked as the run ended; served: ${server.completed}`,
			);
			// Before, the worker's question waited out the broker's whole wait for the quitting run to confirm it, and the
			// run's exit waited for the worker.
			const exitAfter = code.at - answeredAt;
			assert.ok(
				exitAfter < RECIPIENT_RECEIPT_TIMEOUT_MS,
				`the run exited ${Math.round(exitAfter)} ms after its answer`,
			);
		} finally {
			try {
				await server.close();
			} finally {
				await removeTempRootReleasingBroker(root, agentDir);
			}
		}
	},
	CLI_RUN_TIMEOUT_MS + BROKER_CLEANUP_TIMEOUT_MS,
);
