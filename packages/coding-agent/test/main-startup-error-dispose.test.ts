import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { AgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import { findSessionOpenHolder } from "../src/core/session-open-markers.js";
import { main } from "../src/main.js";
import { bunExecutable } from "./cli-test-helpers.js";

const cli = resolve(import.meta.dirname, "../src/cli.ts");
const PROVIDER_ENV_PATTERN =
	/(?:^|_)(?:API_KEY|TOKEN|SECRET)$|^(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE|AZURE|AWS|COPILOT|MISTRAL|GROQ|CEREBRAS|XAI|OPENROUTER|VERCEL|BEDROCK|VERTEX|MINIMAX|ZAI|KIMI|HUGGINGFACE|OLLAMA)_/i;

class ProcessExit extends Error {
	readonly code: number | string | null | undefined;

	constructor(code: number | string | null | undefined) {
		super(`process.exit(${code})`);
		this.code = code;
	}
}

function listFilesUnder(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		return entry.isDirectory() ? listFilesUnder(path) : [path];
	});
}

function cleanEnv(home: string, agentDir: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && !PROVIDER_ENV_PATTERN.test(key)) env[key] = value;
	}
	env.HOME = home;
	env.USERPROFILE = home;
	env.ATOMIC_CODING_AGENT_DIR = agentDir;
	env.ATOMIC_OFFLINE = "1";
	return env;
}

function seedJsonlSession(root: string, sessionId: string, cwd: string): string {
	const sessionsDir = join(root, "sessions");
	mkdirSync(sessionsDir, { recursive: true });
	const header = {
		type: "session",
		version: 4,
		id: sessionId,
		createdAt: new Date().toISOString(),
		cwd,
	};
	writeFileSync(join(sessionsDir, `${sessionId}.jsonl`), `${JSON.stringify(header)}\n`, "utf8");
	return sessionsDir;
}

const dirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function setEnv(key: string, value: string | undefined): void {
	if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	savedEnv.clear();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("CLI startup errors after runtime creation dispose the runtime before exiting", () => {
	for (const scenario of [
		{
			name: "runtime diagnostic error (--api-key without model)",
			args: (sessionsDir: string) => [
				"--no-extensions",
				"--session-dir",
				sessionsDir,
				"--session",
				"startup-error",
				"--api-key",
				"test-key",
				"-p",
				"hello",
			],
			expectedStderr: "--api-key requires a model",
			clearSessionModel: false,
		},
		{
			name: "missing model in print mode",
			args: (sessionsDir: string) => [
				"--no-extensions",
				"--session-dir",
				sessionsDir,
				"--session",
				"startup-error",
				"-p",
				"hello",
			],
			expectedStderr: "No models available",
			clearSessionModel: true,
		},
	]) {
		test(`main() awaits runtime.dispose() before process.exit(1) on ${scenario.name}`, async () => {
			const root = mkdtempSync(join(tmpdir(), "atomic-startup-error-main-"));
			dirs.push(root);
			const home = join(root, "home");
			const agentDir = join(root, "agent");
			mkdirSync(home, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			const sessionsDir = seedJsonlSession(root, "startup-error", process.cwd());
			for (const key of Object.keys(process.env)) {
				if (PROVIDER_ENV_PATTERN.test(key)) setEnv(key, undefined);
			}
			setEnv("HOME", home);
			setEnv("USERPROFILE", home);
			setEnv("ATOMIC_CODING_AGENT_DIR", agentDir);
			setEnv("ATOMIC_OFFLINE", "1");

			if (scenario.clearSessionModel) {
				const originalSession = Object.getOwnPropertyDescriptor(AgentSessionRuntime.prototype, "session")!.get!;
				vi.spyOn(AgentSessionRuntime.prototype, "session", "get").mockImplementation(function (
					this: AgentSessionRuntime,
				) {
					const session = originalSession.call(this);
					return new Proxy(session, {
						get(target, prop, receiver) {
							if (prop === "model") return undefined;
							const value = Reflect.get(target, prop, receiver);
							return typeof value === "function" ? value.bind(target) : value;
						},
					});
				});
			}

			let disposeStarted = false;
			let disposeFinished = false;
			let disposedBeforeExit = false;
			let markerObservedBeforeDispose = false;
			const originalDispose = AgentSessionRuntime.prototype.dispose;
			vi.spyOn(AgentSessionRuntime.prototype, "dispose").mockImplementation(function (
				this: AgentSessionRuntime,
				options,
			) {
				disposeStarted = true;
				return findSessionOpenHolder("startup-error", { agentDir })
					.then((holder) => {
						markerObservedBeforeDispose = holder?.pid === process.pid;
						return originalDispose.call(this, options);
					})
					.finally(() => {
						disposeFinished = true;
					});
			});

			const errors: string[] = [];
			vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
				errors.push(args.map(String).join(" "));
			});
			vi.spyOn(process, "exit").mockImplementation(((code?: number | string | null) => {
				disposedBeforeExit = disposeFinished;
				throw new ProcessExit(code);
			}) as typeof process.exit);

			const thrown = await main(scenario.args(sessionsDir)).then(
				() => undefined,
				(error: unknown) => error,
			);
			assert.ok(thrown instanceof ProcessExit, `expected process.exit, got: ${String(thrown)}`);
			assert.equal(thrown.code, 1);
			assert.equal(disposeStarted, true, "runtime.dispose() must be called before exit");
			assert.equal(
				markerObservedBeforeDispose,
				true,
				"file-backed open-session marker must be held before runtime.dispose() removes it",
			);
			assert.equal(disposedBeforeExit, true, "runtime.dispose() must settle before process.exit(1)");
			assert.ok(
				errors.join("\n").includes(scenario.expectedStderr),
				`expected "${scenario.expectedStderr}" in stderr:\n${errors.join("\n")}`,
			);
			assert.deepEqual(listFilesUnder(join(agentDir, "open-sessions")), []);
		});
	}

	test("exited CLI child processes leave no open-session marker or staged temp file on startup errors", () => {
		const cases = [
			{
				args: (sessionsDir: string) => [
					"--session-dir",
					sessionsDir,
					"--session",
					"startup-error",
					"--api-key",
					"test-key",
					"-p",
					"hello",
				],
				expectedStderr: "--api-key requires a model",
			},
			{
				args: (sessionsDir: string) => [
					"--session-dir",
					sessionsDir,
					"--session",
					"startup-error",
					"worker",
					"start",
					"--slots",
					"2",
				],
				expectedStderr: "Unknown option",
			},
		];
		for (const entry of cases) {
			const root = mkdtempSync(join(tmpdir(), "atomic-startup-error-cli-"));
			dirs.push(root);
			const home = join(root, "home");
			const agentDir = join(root, "agent");
			mkdirSync(home, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			const sessionsDir = seedJsonlSession(root, "startup-error", root);
			const args = entry.args(sessionsDir);
			const result = spawnSync(bunExecutable(), [cli, ...args], {
				cwd: root,
				env: cleanEnv(home, agentDir),
				encoding: "utf8",
				timeout: 60_000,
				windowsHide: true,
			});
			assert.equal(result.status, 1, `args=${args.join(" ")}\nstderr=${result.stderr}`);
			assert.ok(
				result.stderr.includes(entry.expectedStderr),
				`expected "${entry.expectedStderr}" in stderr:\n${result.stderr}`,
			);
			assert.deepEqual(
				listFilesUnder(join(agentDir, "open-sessions")),
				[],
				`left files in open-sessions for args=${args.join(" ")}`,
			);
		}
	}, 120_000);
});
