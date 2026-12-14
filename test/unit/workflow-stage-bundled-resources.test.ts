/// <reference path="../../packages/coding-agent/src/utils/highlight-js-lib-index.d.ts" />

import assert from "node:assert/strict";

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, test } from "vitest";

import { inheritChildSessionOptions } from "../../packages/coding-agent/src/core/child-session-options.js";
import { discoverAgentsAll } from "../../packages/subagents/src/agents/agents.js";

const tempDirs: string[] = [];
const ENV_KEYS = [
	"ATOMIC_SUBAGENT_CHILD",
	"ATOMIC_SUBAGENT_FANOUT_CHILD",
	"PI_SUBAGENT_CHILD",
	"PI_SUBAGENT_FANOUT_CHILD",
	"ATOMIC_CODING_AGENT_DIR",
	"PI_CODING_AGENT_DIR",
] as const;

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
	}
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function snapshotEnv(): Map<string, string | undefined> {
	return new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot: ReadonlyMap<string, string | undefined>): void {
	for (const key of ENV_KEYS) {
		const value = snapshot.get(key);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

describe("workflow stage bundled resources", () => {
	test("discovers bundled agents and respects parent tools and specialist allowlists (#8191)", async () => {
		const snapshot = snapshotEnv();
		const cwd = tempDir("atomic-workflow-stage-agents-cwd-");
		const agentDir = join(cwd, "agent");
		mkdirSync(agentDir, { recursive: true });
		try {
			process.env.ATOMIC_CODING_AGENT_DIR = agentDir;
			delete process.env.PI_CODING_AGENT_DIR;

			const builtinAgents = (await discoverAgentsAll(cwd, { projectTrusted: true })).builtin;
			const parent = { cwd, tools: ["read", "edit", "write", "intercom", "codemode"] };
			for (const name of [
				"code-simplifier",
				"debugger",
				"worker",
				"codebase-analyzer",
				"codebase-locator",
				"codebase-online-researcher",
				"codebase-pattern-finder",
				"codebase-research-analyzer",
				"codebase-research-locator",
			]) {
				const agent = builtinAgents.find((entry) => entry.name === name);
				assert.ok(agent, `expected bundled subagent ${name}`);
				assert.equal(agent.model, "auto", name);
				assert.equal(agent.fallbackModels, undefined, name);
				const child = inheritChildSessionOptions(parent, { tools: agent.tools });
				assert.deepEqual(
					child.tools,
					parent.tools.filter((tool) => !agent.tools || agent.tools.includes(tool)),
					name,
				);
				if (name === "debugger") {
					assert.match(agent.systemPrompt, /apply the smallest in-scope fix with `edit` or `write`/i);
				}
			}
		} finally {
			restoreEnv(snapshot);
		}
	});

	// #3105: Intercom no longer bypasses explicit tool suppression.
	// #3105: noTools all activates no tools, without a mandatory exception.
	// #3105: the parent-selected subagent tool does not implicitly select Intercom.
});
