import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "../../packages/coding-agent/src/index.js";
import { createGitEnvironment } from "../../packages/coding-agent/src/utils/git-env.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agent-types.js";
import { trackedRunWorktreeCount } from "../../packages/subagents/src/runs/foreground/run-worktrees.js";
import { SUBAGENT_CHILD_RECORD_TYPE } from "../../packages/subagents/src/runs/foreground/subagent-child-card-state.js";
import type { SubagentChildRecord } from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import { createSubagentExecutor } from "../../packages/subagents/src/runs/foreground/subagent-executor.js";
import type {
	ExecutorDeps,
	SubagentParamsLike,
} from "../../packages/subagents/src/runs/foreground/subagent-executor-types.js";
import type { SingleResult, SubagentToolResult } from "../../packages/subagents/src/shared/types.js";
import { spawnSyncCollect } from "../helpers/runtime.js";

export const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };

export const cleanups: Array<() => void> = [];

export function git(cwd: string, ...args: string[]): string {
	const result = spawnSyncCollect(["git", ...args], { cwd, env: createGitEnvironment() });
	assert.equal(result.exitCode, 0, `git ${args.join(" ")}: ${result.stderr.toString()}`);
	return result.stdout.toString("utf8").trim();
}

export function makeRepo(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-named-worktree-")));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const repo = join(root, "repo");
	mkdirSync(repo);
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.email", "test@example.com");
	git(repo, "config", "user.name", "Test");
	git(repo, "config", "commit.gpgsign", "false");
	writeFileSync(join(repo, "README.md"), "hello\n");
	git(repo, "add", "README.md");
	git(repo, "commit", "-q", "-m", "init");
	return repo;
}

export function namedWorktreePathLock(repo: string, branch: string): string {
	const dir = join(repo, ".git", "objects", "info", "atomic-named-worktree-locks");
	mkdirSync(dir, { recursive: true });
	const target = join(repo, ".atomic", "worktrees", branch.replaceAll("/", "+"));
	const key = process.platform === "win32" ? target.toLowerCase() : target;
	return join(dir, `path-${createHash("sha256").update(key).digest("hex")}.lock`);
}

export const agent: AgentConfig = {
	name: "worker",
	description: "worker",
	systemPromptMode: "replace",
	inheritProjectContext: false,
	inheritSkills: false,
	systemPrompt: "Test agent",
	source: "project",
	filePath: "/tmp/worker.md",
};

export interface Harness {
	readonly launches: Array<{
		task: string;
		cwd: string | undefined;
		trackedWorktrees: number;
		worktreeSource: string | undefined;
	}>;
	readonly records: SubagentChildRecord[];
	execute(params: SubagentParamsLike): Promise<SubagentToolResult>;
}

export function makeHarness(cwd: string): Harness {
	const launches: Harness["launches"] = [];
	const records: SubagentChildRecord[] = [];
	const executor = createSubagentExecutor({
		pi: {
			events: { on: () => () => {}, emit: () => {} },
			getSessionName: () => "parent",
			appendEntry: async (customType: string, data: SubagentChildRecord) => {
				if (customType === SUBAGENT_CHILD_RECORD_TYPE) records.push(data);
			},
		} as unknown as ExecutorDeps["pi"],
		state: {
			baseCwd: "",
			currentSessionId: null,
			subagentInProgress: false,
			foregroundControls: new Map(),
			lastForegroundControlId: null,
			pendingForegroundControlNotices: new Map(),
			lastUiContext: null,
		},
		config: { parallel: { concurrency: 4, maxTasks: 50 } },
		tempArtifactsDir: join(cwd, "..", "artifacts"),
		getSubagentSessionRoot: () => join(cwd, "..", "sessions"),
		expandTilde: (value) => value,
		discoverAgents: () => ({ agents: [agent] }),
		runtime: {
			runSync: async (_cwd, _agents, name, task, options): Promise<SingleResult> => {
				launches.push({
					task,
					cwd: options.cwd,
					trackedWorktrees: trackedRunWorktreeCount(),
					worktreeSource: options.worktreeSource,
				});
				return { agent: name, task, status: "ok", messages: [], usage, finalOutput: "done" };
			},
		},
	});
	const ctx = {
		cwd,
		mode: "tui",
		hasUI: false,
		ui: {},
		model: undefined,
		modelRegistry: { getAvailable: () => [] },
		sessionManager: {
			getSessionFile: () => undefined,
			getSessionId: () => `parent-${Math.random()}`,
			getLeafId: () => null,
			getEntries: () => [],
		},
		isIdle: () => true,
		isProjectTrusted: () => true,
		abort: () => {},
		hasPendingMessages: () => false,
		shutdown: () => {},
		getContextUsage: () => undefined,
		compact: () => {},
		getSystemPrompt: () => "",
	} as unknown as ExtensionContext;
	return {
		launches,
		records,
		execute: (params) => executor.execute("call", params, new AbortController().signal, undefined, ctx),
	};
}

export function text(result: SubagentToolResult): string {
	return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}
