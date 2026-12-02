/**
 * Fixtures for the resume-scenarios benchmark: an agent directory whose model is a loopback provider, a project
 * repository with optional linked worktrees, LFS files and a blueprint, and a session recorded against them with an
 * exact snapshot of every checkout, so a resume on this machine finds each checkout as the session left it.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createSessionHeader } from "../../../packages/coding-agent/src/core/session-manager-entries.ts";
import type { SessionEntry } from "../../../packages/coding-agent/src/core/session-manager-types.ts";
import { resolveSessionStore } from "../../../packages/coding-agent/src/core/session-storage.ts";
import type { Settings } from "../../../packages/coding-agent/src/core/settings-manager.ts";
import { captureWorktreeSnapshot } from "../../../packages/coding-agent/src/core/worktree-snapshot/capture.ts";
import { DEFAULT_WORKTREE_SNAPSHOT_SETTINGS } from "../../../packages/coding-agent/src/core/worktree-snapshot/settings.ts";
import type { WorktreeSnapshot } from "../../../packages/coding-agent/src/core/worktree-snapshot/types.ts";

export interface PostgresTarget {
	/** `postgresql://user@host:port/database`, without a password. */
	readonly url: string;
	/** Environment variable holding the password. */
	readonly passwordEnv: string;
	/** Module Atomic loads the adapter from: a package name, or a path. */
	readonly adapter: string;
}

export interface ScenarioFixtureOptions {
	readonly dir: string;
	/** Tracked files in the project. */
	readonly files: number;
	/** Files tracked with Git LFS, 0 for none. */
	readonly lfsFiles: number;
	/** Checkouts the session records: the project and `checkouts - 1` linked worktrees. */
	readonly checkouts: number;
	/** History entries. */
	readonly entries: number;
	/** Subagent children recorded as running when the session stopped. */
	readonly subagents: number;
	/** A `.atomic/blueprint.yaml` whose maintenance runs `npm install` on an unchanged lockfile. */
	readonly blueprint: boolean;
	readonly postgres?: PostgresTarget;
	/** Port of the loopback provider. */
	readonly port: number;
	/** Also record a second session with the same snapshots, for the pooled-worktree scenario. */
	readonly secondSession: boolean;
	/**
	 * A cache directory every fixture shares as its agent directory's `cache`, so the first resume of a scenario does not
	 * pay for compiling the bundled extensions, which only a first run on a machine does.
	 */
	readonly sharedCache?: string;
}

export interface ScenarioFixture {
	readonly agentDir: string;
	readonly project: string;
	readonly checkouts: readonly string[];
	readonly sessionId: string;
	/** A session forked from it, sharing its history and snapshots, as a fork-context subagent's is. */
	readonly forkId: string;
	readonly secondSessionId?: string;
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function settingsFor(options: ScenarioFixtureOptions): Partial<Settings> & Record<string, unknown> {
	return {
		defaultProvider: "benchmark-loopback",
		defaultModel: "benchmark-model",
		lastChangelogVersion: "0.0.0",
		firstRunOnboardingStartedVersion: "0.0.0",
		onboardedVersion: "0.0.0",
		defaultProjectTrust: "always",
		sessionSummary: { enabled: false },
		...(options.postgres
			? {
					storage: {
						adapter: options.postgres.adapter,
						options: { url: options.postgres.url },
						secrets: { password: { env: options.postgres.passwordEnv } },
					},
				}
			: {}),
	};
}

function writeAgentDir(agentDir: string, options: ScenarioFixtureOptions): void {
	mkdirSync(agentDir, { recursive: true });
	const model = {
		id: "benchmark-model",
		name: "benchmark-model",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 16_000,
		maxTokens: 1024,
	};
	const provider = {
		baseUrl: `http://127.0.0.1:${options.port}/v1`,
		api: "openai-completions",
		apiKey: "benchmark",
		models: [model],
	};
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { "benchmark-loopback": provider } }));
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settingsFor(options)));
	if (options.sharedCache !== undefined) {
		mkdirSync(options.sharedCache, { recursive: true });
		symlinkSync(options.sharedCache, join(agentDir, "cache"));
	}
}

const BLUEPRINT = `maintenance:
  - name: Install dependencies
    run: npm install --ignore-scripts --no-audit --no-fund --offline
`;

function createProject(project: string, options: ScenarioFixtureOptions): void {
	mkdirSync(project, { recursive: true });
	git(project, "init", "-q", "-b", "main");
	git(project, "config", "user.email", "bench@example.com");
	git(project, "config", "user.name", "bench");
	git(project, "config", "commit.gpgsign", "false");
	git(project, "remote", "add", "origin", "https://example.com/bench/project.git");
	for (let index = 0; index < options.files; index++) {
		const directory = join(project, "src", `module-${Math.floor(index / 100)}`);
		if (index % 100 === 0) mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, `file-${index}.ts`), `export const value${index} = ${index};\n`);
	}
	if (options.blueprint) {
		mkdirSync(join(project, ".atomic"), { recursive: true });
		writeFileSync(join(project, ".atomic", "blueprint.yaml"), BLUEPRINT);
		writeFileSync(join(project, "package.json"), `${JSON.stringify({ name: "bench", private: true })}\n`);
		writeFileSync(
			join(project, "package-lock.json"),
			`${JSON.stringify({ name: "bench", lockfileVersion: 3, requires: true, packages: { "": { name: "bench" } } })}\n`,
		);
	}
	if (options.lfsFiles > 0) {
		git(project, "lfs", "install", "--local");
		writeFileSync(join(project, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
		mkdirSync(join(project, "assets"), { recursive: true });
		for (let index = 0; index < options.lfsFiles; index++) {
			writeFileSync(join(project, "assets", `blob-${index}.bin`), Buffer.alloc(64 * 1024, index % 251));
		}
	}
	git(project, "add", "-A");
	git(project, "commit", "-q", "-m", "initial");
}

/** History of `count` entries: turns of a user message, a tool call, its 2 KB result and an answer. */
function history(count: number) {
	const entries: SessionEntry[] = [];
	let parentId: string | null = null;
	let time = Date.now() - count * 1000;
	const usage = {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const push = (entry: Record<string, unknown>) => {
		const id = `e${entries.length.toString(36)}`;
		time += 1000;
		entries.push({ ...entry, id, parentId, timestamp: new Date(time).toISOString() } as SessionEntry);
		parentId = id;
	};
	const output = "o".repeat(2_000);
	let turn = 0;
	while (entries.length < count) {
		turn++;
		const callId = `call-${turn}`;
		push({ type: "message", message: { role: "user", content: `request ${turn}`, timestamp: time } });
		push({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command: `echo ${turn}` } }],
				api: "openai-completions",
				provider: "benchmark-loopback",
				model: "benchmark-model",
				usage,
				stopReason: "toolUse",
				timestamp: time,
			},
		});
		push({
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: callId,
				toolName: "bash",
				content: [{ type: "text", text: output }],
				isError: false,
				timestamp: time,
			},
		});
		push({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: `done ${turn}` }],
				api: "openai-completions",
				provider: "benchmark-loopback",
				model: "benchmark-model",
				usage,
				stopReason: "stop",
				timestamp: time,
			},
		});
	}
	return { entries, push };
}

export async function createScenarioFixture(options: ScenarioFixtureOptions): Promise<ScenarioFixture> {
	const agentDir = join(options.dir, "agent");
	const project = join(options.dir, "project");
	writeAgentDir(agentDir, options);
	createProject(project, options);
	const checkouts = [project];
	for (let index = 1; index < options.checkouts; index++) {
		const worktree = join(options.dir, `worktree-${index}`);
		git(project, "worktree", "add", "-q", "-b", `work-${index}`, worktree);
		writeFileSync(join(worktree, `work-${index}.txt`), "work in progress\n");
		checkouts.push(worktree);
	}
	writeFileSync(join(project, "notes.md"), "uncommitted edit\n");

	const settings = settingsFor(options) as Settings;
	const store = await resolveSessionStore(project, { agentDir, settings });
	try {
		const snapshots: WorktreeSnapshot[] = [];
		for (const root of checkouts) {
			const capture = await captureWorktreeSnapshot(root, {
				settings: DEFAULT_WORKTREE_SNAPSHOT_SETTINGS,
				blobs: store.snapshotBlobs,
			});
			if (capture.status !== "captured") throw new Error(`capture of ${root}: ${capture.status}`);
			snapshots.push(capture.snapshot);
		}
		const record = async (sessionId: string): Promise<void> => {
			const { entries, push } = history(options.entries);
			for (let child = 0; child < options.subagents; child++) {
				push({
					type: "custom",
					customType: "subagent-child",
					data: {
						version: 1,
						childId: `run-${child}:0`,
						runId: `run-${child}`,
						index: 0,
						agent: "worker",
						state: "running",
						cwd: checkouts[child % checkouts.length],
						owner: { kind: "session", sessionId },
						taskId: `task-${child}`,
						childSessionId: randomUUID(),
					},
				});
			}
			// The checkout the session works in is snapshotted last, so it is the latest.
			for (const index of [...checkouts.keys()].reverse()) {
				push({
					type: "worktree_snapshot",
					root: checkouts[index],
					snapshotId: snapshots[index]!.id,
					snapshot: snapshots[index],
				});
			}
			const { type: _type, ...header } = createSessionHeader(sessionId, project);
			await store.create(header, entries);
		};
		const sessionId = randomUUID();
		await record(sessionId);
		const secondSessionId = options.secondSession ? randomUUID() : undefined;
		if (secondSessionId) await record(secondSessionId);
		const { SessionManager } = await import("../../../packages/coding-agent/src/core/session-manager.ts");
		const source = await SessionManager.open(store, sessionId, undefined, { history: "tail" });
		const fork = await source.forkTo(project, store, { id: randomUUID() });
		return {
			agentDir,
			project,
			checkouts,
			sessionId,
			forkId: fork.getSessionId(),
			...(secondSessionId ? { secondSessionId } : {}),
		};
	} finally {
		await store.close();
	}
}
