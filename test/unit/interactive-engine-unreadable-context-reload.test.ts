import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";
import {
	bunExecutable,
	decodeStream,
	moduleDir,
	readStreamText,
	type SpawnedProcess,
	spawnProcess,
} from "../helpers/runtime.js";

/** A file mode that keeps a file from being read does not, for root. */
const unreadableTest = process.platform === "win32" || process.getuid?.() === 0 ? test.skip : test;
const PREFIX = "@@ATOMIC_TEST@@";
const ENGINE_REPORT_TIMEOUT_MS = 30_000;
/** Spawns the real CLI, with or without its interactive engine, and reloads it three times. */
const ENGINE_RELOAD_SCENARIO_TIMEOUT_MS = 120_000;
/** How often the chat is read while waiting for the startup listing. */
const CHAT_POLL_INTERVAL_MS = 100;

interface HarnessReport {
	type?: string;
	output?: string;
	message?: string;
}

class Driver {
	readonly process: SpawnedProcess;
	readonly reports: HarnessReport[] = [];
	private readonly waiters = new Set<() => void>();
	private stderr = "";

	constructor(args: string[], env: Record<string, string>, cwd: string) {
		const baseEnv: Record<string, string | undefined> = { ...process.env };
		for (const key of Object.keys(baseEnv)) {
			if (key.startsWith("ATOMIC_INTERACTIVE_ENGINE_")) delete baseEnv[key];
		}
		this.process = spawnProcess(
			[bunExecutable(), join(moduleDir(import.meta.url), "fixtures", "default-main-interactive-host.ts"), ...args],
			{ cwd, env: { ...baseEnv, ...env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
		);
		void this.readReports();
		void this.readStderr();
	}

	send(command: { type: "chat_text" | "reload" }): void {
		const stdin = this.process.stdin;
		if (!stdin || typeof stdin === "number") throw new Error("fixture stdin is unavailable");
		stdin.write(`${JSON.stringify(command)}\n`);
		void stdin.flush();
	}

	async waitFor(predicate: (report: HarnessReport) => boolean, from = 0): Promise<HarnessReport> {
		const found = (): HarnessReport | undefined => this.reports.slice(from).find(predicate);
		const existing = found();
		if (existing) return existing;
		return new Promise<HarnessReport>((resolve, reject) => {
			const inspect = (): void => {
				const report = found();
				if (!report) return;
				clearTimeout(timeout);
				this.waiters.delete(inspect);
				resolve(report);
			};
			const timeout = setTimeout(() => {
				this.waiters.delete(inspect);
				reject(new Error(`Timed out waiting for a report; stderr=${this.stderr.slice(-2000)}`));
			}, ENGINE_REPORT_TIMEOUT_MS);
			this.waiters.add(inspect);
		});
	}

	/** Runs `/reload` and waits until it has finished. */
	async reload(): Promise<void> {
		const from = this.reports.length;
		this.send({ type: "reload" });
		await this.waitFor((report) => report.type === "reload_done", from);
	}

	/** The chat as the host renders it now, without styling. */
	async chat(): Promise<string> {
		const from = this.reports.length;
		this.send({ type: "chat_text" });
		return (await this.waitFor((report) => report.type === "chat_text", from)).output ?? "";
	}

	async stop(): Promise<void> {
		if (this.process.exitCode === null) this.process.kill("SIGTERM");
		await this.process.exited;
	}

	private async readReports(): Promise<void> {
		const stdout = this.process.stdout;
		if (!stdout || typeof stdout === "number") return;
		const reader = decodeStream(stdout).getReader();
		let buffer = "";
		while (true) {
			const { done, value } = await reader.read();
			if (done) return;
			buffer += value;
			for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				const marker = line.indexOf(PREFIX);
				if (marker === -1) continue;
				this.reports.push(JSON.parse(line.slice(marker + PREFIX.length)) as HarnessReport);
				for (const waiter of this.waiters) waiter();
			}
		}
	}

	private async readStderr(): Promise<void> {
		const stderr = this.process.stderr;
		if (!stderr || typeof stderr === "number") return;
		this.stderr = await readStreamText(stderr);
	}
}

/** How many times the chat names `path` as a file Atomic could not read. */
function unreadableNotices(chat: string, path: string): number {
	return chat.split("\n").filter((line) => line.includes(`Could not read ${path}`)).length;
}

for (const [mode, storage] of [
	["with its engine", undefined],
	["without an engine (memory store)", '{"memory":true}'],
] as const)
	unreadableTest(
		`an AGENTS.md that cannot be read is listed once in the chat after each /reload while it stays unreadable, and not once it can be read, ${mode} (#6977)`,
		async () => {
			// The CLI names the file under its own working directory, which is the real path: on macOS the temporary
			// directory is reached through the /var -> /private/var link.
			const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-unreadable-context-reload-")));
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const agentsFile = join(cwd, "AGENTS.md");
			mkdirSync(cwd, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			writeFileSync(agentsFile, "Project rules");
			chmodSync(agentsFile, 0o000);
			const driver = new Driver(
				["--approve", "--no-skills", "--no-prompt-templates", "--no-themes", "--offline"],
				{
					ATOMIC_CODING_AGENT_DIR: agentDir,
					ATOMIC_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
					ATOMIC_SKIP_VERSION_CHECK: "1",
					NO_COLOR: "1",
					...(storage === undefined ? {} : { ATOMIC_STORAGE: storage }),
				},
				cwd,
			);
			try {
				await driver.waitFor((report) => report.type === "input_loop_ready");
				if (storage === undefined) await driver.waitFor((report) => report.type === "engine_resources_ready");
				// The host shows its resource listing once its deferred startup has run, which can be after the engine is ready.
				await vi.waitFor(
					async () => assert.ok(unreadableNotices(await driver.chat(), agentsFile) >= 1, "listed at startup"),
					{ timeout: ENGINE_REPORT_TIMEOUT_MS, interval: CHAT_POLL_INTERVAL_MS },
				);
				assert.equal(unreadableNotices(await driver.chat(), agentsFile), 1, "listed once at startup");
				for (const reload of [1, 2]) {
					await driver.reload();
					assert.equal(
						unreadableNotices(await driver.chat(), agentsFile),
						1,
						`listed once after reload ${reload}`,
					);
				}
				chmodSync(agentsFile, 0o644);
				await driver.reload();
				assert.equal(unreadableNotices(await driver.chat(), agentsFile), 0, "gone once the file can be read");
				assert.deepEqual(
					driver.reports.filter(
						(report) => report.type === "warning" && report.message?.includes("Could not read"),
					),
					[],
					"never a chat warning as well",
				);
			} finally {
				await driver.stop();
				chmodSync(agentsFile, 0o644);
				rmSync(root, { recursive: true, force: true });
			}
		},
		ENGINE_RELOAD_SCENARIO_TIMEOUT_MS,
	);
