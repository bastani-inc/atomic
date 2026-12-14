import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentSessionEvent,
	getEnvNames,
	isSessionStartTimeoutError,
	rehydrateSessionStartError,
} from "@bastani/atomic";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { SubagentControl as NativeSubagentControl } from "@bastani/atomic-natives";
import { test, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../packages/coding-agent/src/config.js";
import { inheritChildSessionOptionsWithDefaults } from "../../packages/coding-agent/src/core/child-session-options.js";
import { buildSessionContext, SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { createHarness } from "../../packages/coding-agent/test/suite/harness.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agent-types.ts";
import { runSingleInProcess } from "../../packages/subagents/src/runs/foreground/inprocess-run-sync.ts";
import {
	clearSubagentControls,
	findSubagentControl,
} from "../../packages/subagents/src/runs/inprocess/control-registry.ts";
import { type ChildSpec, SubagentControlRuntime } from "../../packages/subagents/src/runs/inprocess/runner.ts";
import { DEFAULT_ARTIFACT_CONFIG, type TaskExecutionHooks } from "../../packages/subagents/src/shared/types.ts";
import { resultStatusLine } from "../../packages/subagents/src/tui/render-status-progress.js";
import { sleep } from "../helpers/runtime.js";

type BoundTranscriptSource = Parameters<NonNullable<TaskExecutionHooks["bindTranscript"]>>[0];

const LIVE_CHILD_RESOURCE_RELOAD_TIMEOUT_MS = 120_000;
const RESIDENT_CHILD_RUNTIMES = 1000;

function sampleAgent(): AgentConfig {
	return {
		name: "analysis",
		description: "analysis agent",
		systemPrompt: "",
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritSkills: false,
		source: "user",
		filePath: "/tmp/analysis.md",
	};
}

function sampleSpec(cwd: string): ChildSpec {
	return { taskName: "analysis", task: "inspect the fixture", agent: sampleAgent(), cwd };
}

test("a configured running capacity admits that many concurrent child turns of a run", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-capacity-"));
	clearSubagentControls();
	try {
		const capacity = 6;
		const runId = "capacity-parent-configured";
		const seeded = await runSingleInProcess(root, sampleAgent(), "inspect fixture", {
			runId,
			runningCapacity: capacity,
			sessionDir: root,
			testSession: { output: "seeded" },
		});
		assert.equal(seeded.status, "ok");
		const control = findSubagentControl(runId);
		assert.ok(control);
		const tokens: number[] = [];
		for (let index = 0; index <= capacity; index++) {
			const admitted = await control.admitChildSession(sampleSpec(root));
			assert.ok(admitted.admitted);
			const attempt: ReturnType<NativeSubagentControl["beginChildAttempt"]> = control.native.beginChildAttempt(
				admitted.admitted.identity.path,
			);
			if (index < capacity) {
				assert.ok(attempt.token);
				tokens.push(attempt.token);
			} else {
				assert.equal(attempt.refusal?.kind, "capacityExhausted");
			}
		}
		for (const token of tokens) control.native.finishChildAttempt(token, "ok");
	} finally {
		clearSubagentControls();
		rmSync(root, { recursive: true, force: true });
	}
});

test("without a configured running capacity, a run's child turns past 1000 start at once and idle children past 1000 show as cold", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-capacity-"));
	clearSubagentControls();
	try {
		const runId = "capacity-parent-default";
		const seeded = await runSingleInProcess(root, sampleAgent(), "inspect fixture", {
			runId,
			sessionDir: root,
			testSession: { output: "seeded" },
		});
		assert.equal(seeded.status, "ok");
		const control = findSubagentControl(runId);
		assert.ok(control);
		const paths: string[] = [];
		const tokens: number[] = [];
		for (let index = 0; index < RESIDENT_CHILD_RUNTIMES + 2; index++) {
			const admitted = await control.admitChildSession(sampleSpec(root));
			assert.ok(admitted.admitted);
			const attempt = control.native.beginChildAttempt(admitted.admitted.identity.path);
			assert.equal(attempt.refusal, undefined, `turn ${index + 1} starts at once`);
			assert.ok(attempt.token);
			paths.push(admitted.admitted.identity.path);
			tokens.push(attempt.token);
		}
		const loaded = () => control.native.listChildren().filter((child) => child.loaded);
		assert.equal(loaded().length, RESIDENT_CHILD_RUNTIMES + 2, "every running child stays loaded");

		for (const token of tokens) control.native.finishChildAttempt(token, "ok");
		assert.equal(loaded().length, RESIDENT_CHILD_RUNTIMES, "idle children past 1000 show as cold");
		const loadedPaths = new Set(loaded().map((child) => child.path));
		assert.equal(loadedPaths.has(paths[0]!), false, "the least recently used idle child turns cold first");
		assert.equal(loadedPaths.has(paths.at(-1)!), true);
	} finally {
		clearSubagentControls();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a run's parent depth reaches admission and the door refuses the level past the maximum", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-depth-"));
	clearSubagentControls();
	try {
		const deepestAllowed = await runSingleInProcess(root, sampleAgent(), "inspect fixture", {
			cwd: root,
			runId: "depth-parent-below-limit",
			sessionDir: join(root, "sessions", "below-limit"),
			parentDepth: 3,
			maxDepth: 4,
			testSession: { output: "deep result" },
		});

		assert.equal(deepestAllowed.status, "ok");
		const deepestControl = findSubagentControl("depth-parent-below-limit");
		assert.equal(deepestControl?.native.listChildren()[0]?.depth, 4, "a configured limit can exceed the default");

		const beyondLimit = await runSingleInProcess(root, sampleAgent(), "inspect fixture", {
			cwd: root,
			runId: "depth-parent-at-limit",
			sessionDir: join(root, "sessions", "at-limit"),
			parentDepth: 1,
			maxDepth: 1,
			testSession: { output: "deep result" },
		});

		assert.equal(beyondLimit.status, "error");
		assert.equal(beyondLimit.error, "child depth exceeds maximum 1");
	} finally {
		clearSubagentControls();
		rmSync(root, { recursive: true, force: true });
	}
});

test(
	"a live in-process child resolves qualified skills and reports missing selectors",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-skill-catalog-"));
		const agentDir = join(root, "agent");
		const userSkillDir = join(agentDir, "skills", "tdd");
		const previousAgentDir = process.env.ATOMIC_CODING_AGENT_DIR;
		mkdirSync(userSkillDir, { recursive: true });
		writeFileSync(
			join(userSkillDir, "SKILL.md"),
			"---\nname: tdd\ndescription: User TDD\n---\n\nUser-only TDD body\n",
			"utf-8",
		);
		process.env.ATOMIC_CODING_AGENT_DIR = agentDir;
		clearSubagentControls();
		try {
			const result = await runSingleInProcess(root, sampleAgent(), "inspect fixture", {
				cwd: root,
				runId: "live-qualified-skill",
				sessionDir: join(root, "sessions"),
				testSession: false,
				skills: ["tdd@builtin", "missing-skill"],
			});

			assert.deepEqual(result.skills, ["tdd@builtin"]);
			assert.equal(result.skillsWarning, "Skills not found: missing-skill");
		} finally {
			if (previousAgentDir === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
			else process.env.ATOMIC_CODING_AGENT_DIR = previousAgentDir;
			clearSubagentControls();
			rmSync(root, { recursive: true, force: true });
		}
	},
	LIVE_CHILD_RESOURCE_RELOAD_TIMEOUT_MS,
);

/**
 * Restores coverage deleted with `subagents-inprocess-fast-mode.test.ts`. The clean break removed the
 * fast-mode toggle, not thinking-level clamping: a child that asks for `xhigh` against a
 * `reasoning: false` model must still report `off`, end to end through a real in-process child. The
 * original case only touched fast mode in one fixture line, so it is restored here on a normal model.
 */
function completedOpenAIResponse(): Response {
	const message = {
		id: "msg_thinking_clamp",
		type: "message",
		status: "completed",
		role: "assistant",
		content: [{ type: "output_text", text: "ok", annotations: [] }],
		phase: "final_answer",
	};
	const events = [
		{ type: "response.created", response: { id: "resp_thinking_clamp", status: "in_progress" } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { ...message, status: "in_progress", content: [] },
		},
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok" },
		{ type: "response.output_item.done", output_index: 0, item: message },
		{
			type: "response.completed",
			response: {
				id: "resp_thinking_clamp",
				status: "completed",
				output: [message],
				usage: {
					input_tokens: 0,
					input_tokens_details: { cached_tokens: 0 },
					output_tokens: 0,
					total_tokens: 0,
				},
			},
		},
	];
	const body = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test(
	"a live in-process child reports the session's clamped thinking level",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-thinking-clamp-"));
		const agentDir = join(root, "agent");
		const agentDirEnvNames = getEnvNames(ENV_AGENT_DIR);
		const previousAgentDirEnv = Object.fromEntries(agentDirEnvNames.map((name) => [name, process.env[name]]));
		mkdirSync(join(root, ".atomic"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(root, ".atomic", "settings.json"),
			JSON.stringify({ defaultProvider: "openai", defaultModel: "non-reasoning-fixture" }),
			"utf8",
		);
		writeFileSync(
			join(agentDir, "auth.json"),
			JSON.stringify({ openai: { type: "api_key", key: "test-api-key" } }),
			"utf8",
		);
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					openai: {
						api: "openai-responses",
						baseUrl: "https://api.openai.example/v1",
						models: [
							{
								id: "non-reasoning-fixture",
								name: "Non-reasoning fixture",
								reasoning: false,
								input: ["text"],
								contextWindow: 128_000,
								maxTokens: 4_096,
							},
						],
					},
				},
			}),
			"utf8",
		);
		for (const name of agentDirEnvNames) process.env[name] = agentDir;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => completedOpenAIResponse()),
		);
		clearSubagentControls();
		try {
			const result = await runSingleInProcess(root, { ...sampleAgent(), thinking: "xhigh" }, "clamp thinking", {
				cwd: root,
				runId: "real-thinking-clamp",
				modelOverride: "openai/non-reasoning-fixture",
				testSession: false,
			});

			assert.equal(result.status, "ok");
			assert.equal(result.model, "openai/non-reasoning-fixture");
			assert.equal(result.thinking, "off");
			assert.equal(result.progress?.thinking, "off");
		} finally {
			vi.unstubAllGlobals();
			for (const name of agentDirEnvNames) {
				if (previousAgentDirEnv[name] === undefined) delete process.env[name];
				else process.env[name] = previousAgentDirEnv[name];
			}
			clearSubagentControls();
			rmSync(root, { recursive: true, force: true });
		}
	},
	LIVE_CHILD_RESOURCE_RELOAD_TIMEOUT_MS,
);

test.each([
	{ role: "+subagent", allowed: true },
	{ role: "-write", allowed: true },
	{ role: "-subagent", allowed: false },
	{ role: "sub*", excludedTools: ["subagent"], allowed: false },
])("fresh delegation follows the resolved $role selection (#8196)", async ({ role, excludedTools, allowed }) => {
	const h = await createHarness({
		childSessions: { builtins: { subagents: true, intercom: false, mcp: false, "web-access": false } },
	});
	try {
		const enabled = ["read", "write", "subagent"];
		const parent = h.session.extensionRunner.createContext().getChildSessionOptions!({
			tools: enabled,
			excludedTools,
		});
		let request = "";
		let response = "";
		h.setResponses([
			({ messages }) => {
				request = JSON.stringify(messages.find((message) => message.role === "system"));
				if (!allowed) return fauxAssistantMessage("Done");
				return fauxAssistantMessage(fauxToolCall("subagent", { action: "resume", id: "missing" }), {
					stopReason: "toolUse",
				});
			},
			({ messages }) => {
				response = JSON.stringify(messages.at(-1));
				return fauxAssistantMessage("Done");
			},
		]);
		let tools: readonly string[] = [];
		const result = await runSingleInProcess(h.tempDir, { ...sampleAgent(), tools: [role] }, "Inspect", {
			runId: "fresh-modifier",
			sessionDir: join(h.tempDir, "children"),
			testSession: false,
			getChildSessionOptions: (child) =>
				inheritChildSessionOptionsWithDefaults(parent, child, enabled, ["read", "write"]),
			onChildLaunch: (launch) => {
				tools = launch.tools ?? [];
			},
		});
		assert.equal(result.status, "ok", JSON.stringify(result));
		assert.equal(tools.includes("subagent"), allowed, JSON.stringify(tools));
		assert.match(request, allowed ? /You may launch and control subagents/ : /This session cannot launch/);
		if (allowed) assert.match(response, /Unknown subagent/);
	} finally {
		clearSubagentControls();
		await h.cleanup();
	}
});

test("wildcard delegation respects exclusions and depth at admission (#8196)", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-wildcard-"));
	try {
		const control = new SubagentControlRuntime({ path: "parent", depth: 0 }, root);
		control.registerAgents([sampleAgent()]);
		const admit = async (tools: string[], excludedTools: string[], maxDepth = 3) => {
			const { admitted } = await control.admitChildSession(
				{ ...sampleSpec(root), tools, excludedTools },
				{ path: "parent", depth: 0, maxDepth },
			);
			assert.ok(admitted);
			return admitted.policy.fanoutAuthorized;
		};
		assert.equal(await admit(["sub*"], []), true);
		assert.equal(await admit(["sub*"], ["*agent"]), false);
		assert.equal(await admit(["sub*"], [], 1), false);
		assert.equal(await admit(["re*"], []), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("admission resolves restricted child management and explicit fanout policy", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-policy-"));
	try {
		const control = new SubagentControlRuntime({ path: "parent", depth: 0 }, root);
		control.registerAgents([sampleAgent()]);
		const result = await control.admitChildSession(
			{ ...sampleSpec(root), tools: ["subagent"] },
			{ path: "parent", depth: 0 },
		);
		assert.ok(result.admitted);
		assert.equal(result.admitted.policy.managementActions, "restricted");
		assert.equal(result.admitted.policy.depth, 1);
		assert.equal(result.admitted.policy.fanoutAuthorized, true);
		const inherited = await control.admitChildSession(sampleSpec(root), { path: "parent", depth: 1 });
		assert.equal(inherited.admitted?.policy.fanoutAuthorized, true);
		const noFanout = await control.admitChildSession(
			{ ...sampleSpec(root), tools: ["read"] },
			{ path: "parent", depth: 0 },
		);
		assert.ok(noFanout.admitted);
		assert.equal(noFanout.admitted.policy.managementActions, "restricted");
		assert.equal(noFanout.admitted.policy.fanoutAuthorized, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("admission refuses a fourth layer by default", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-depth-"));
	try {
		const control = new SubagentControlRuntime({ path: "parent", depth: 0 }, root);
		control.registerAgents([sampleAgent()]);
		const admitted = await control.admitChildSession(sampleSpec(root), { path: "parent", depth: 0 });
		assert.ok(admitted.admitted);
		assert.equal(admitted.admitted.policy.depth, 1);

		const result = await control.admitChildSession(sampleSpec(root), { path: "parent", depth: 3 });
		assert.equal(result.admitted, undefined);
		assert.equal(result.refusal?.kind, "depthExceeded");
		assert.equal(result.refusal?.maxDepth, 3);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("native child identities stay terminal after ok, error, and interrupted attempts", async () => {
	for (const terminalStatus of ["ok", "error", "interrupted"] as const) {
		const native = new NativeSubagentControl(`parent-${terminalStatus}`);
		const admission = native.admitChildSession(
			{ taskName: "analysis", agentName: undefined, cwd: undefined },
			{ path: `parent-${terminalStatus}`, depth: 0 },
		);
		assert.ok(admission.child);
		const first = native.beginChildAttempt(admission.child.path);
		assert.ok(first.token);
		if (terminalStatus === "interrupted") {
			await native.terminateChildAttempt(first.token, "interrupt");
		} else {
			native.finishChildAttempt(first.token, terminalStatus);
		}

		const second = native.beginChildAttempt(admission.child.path);
		assert.equal(second.token, undefined);
		assert.equal(second.refusal?.kind, "terminalChild");
		native.publishChildStatus(admission.child.path, "running");
		assert.equal(native.listChildren()[0]?.status, terminalStatus);
	}
});

test("interrupt during async session construction does not dispatch the child prompt", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-startup-interrupt-"));
	const promptLogPath = join(root, "prompts.log");
	try {
		const control = new SubagentControlRuntime({ path: "startup-parent", depth: 0 }, join(root, "sessions"));
		control.registerAgents([sampleAgent()]);
		const admitted = (
			await control.admitChildSession(
				{ ...sampleSpec(root), testSession: { output: "not dispatched", promptLogPath } },
				{ path: "startup-parent", depth: 0 },
			)
		).admitted;
		assert.ok(admitted);
		const interrupt = new AbortController();
		const running = control.startAttempt(
			admitted,
			{},
			{
				abort: new AbortController().signal,
				interrupt: interrupt.signal,
			},
		);
		interrupt.abort();
		assert.equal((await running.promise).status, "interrupted");
		assert.equal(existsSync(promptLogPath), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("launch metadata preserves the canonical fast model ID and effective thinking level", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-thinking-metadata-"));
	const gate = Promise.withResolvers<void>();
	const launched = Promise.withResolvers<{ thinking?: string }>();
	try {
		const control = new SubagentControlRuntime({ path: "thinking-parent", depth: 0 }, join(root, "sessions"));
		control.registerAgents([sampleAgent()]);
		const admitted = (
			await control.admitChildSession(
				{
					...sampleSpec(root),
					onChildLaunch: (launch) => launched.resolve(launch),
					testSession: {
						promptGate: gate.promise,
						sessionModel: "openai-codex/gpt-5.6-sol-fast",
						sessionThinkingLevel: "off",
					},
				},
				{ path: "thinking-parent", depth: 0 },
			)
		).admitted;
		assert.ok(admitted);
		const neverAbort = new AbortController().signal;
		const running = control.startAttempt(
			admitted,
			{ modelId: "openai-codex/gpt-5.6-sol-fast", thinkingLevel: "xhigh" },
			{ abort: neverAbort, interrupt: neverAbort },
		);

		assert.equal(running.currentModel, "openai-codex/gpt-5.6-sol-fast");
		// The child's session decides the effective level once it starts; wait for its launch, not a fixed poll.
		const launch = await Promise.race([
			launched.promise,
			running.promise.then((result) => assert.fail(`the attempt ended before its launch: ${result.status}`)),
		]);
		assert.equal(launch.thinking, "off");
		assert.equal(running.currentThinking, "off");
		assert.deepEqual(control.getChildMetadata(admitted.identity.path), {
			model: "openai-codex/gpt-5.6-sol-fast",
			thinking: "off",
		});

		gate.resolve();
		assert.equal((await running.promise).status, "ok");
	} finally {
		gate.resolve();
		rmSync(root, { recursive: true, force: true });
	}
});

test("launch metadata does not invent a default thinking level", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-thinking-default-"));
	const gate = Promise.withResolvers<void>();
	try {
		const control = new SubagentControlRuntime({ path: "thinking-default-parent", depth: 0 }, join(root, "sessions"));
		control.registerAgents([sampleAgent()]);
		const admitted = (
			await control.admitChildSession(
				{ ...sampleSpec(root), testSession: { promptGate: gate.promise } },
				{ path: "thinking-default-parent", depth: 0 },
			)
		).admitted;
		assert.ok(admitted);
		const neverAbort = new AbortController().signal;
		const running = control.startAttempt(
			admitted,
			{ modelId: "anthropic/non-reasoning-fixture" },
			{ abort: neverAbort, interrupt: neverAbort },
		);

		assert.equal(running.currentThinking, undefined);
		assert.equal(control.getChildMetadata(admitted.identity.path)?.thinking, undefined);
		gate.resolve();
		assert.equal((await running.promise).status, "ok");
	} finally {
		gate.resolve();
		rmSync(root, { recursive: true, force: true });
	}
});

test("launch metadata preserves configured thinking without a model", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-thinking-config-"));
	const gate = Promise.withResolvers<void>();
	try {
		const control = new SubagentControlRuntime({ path: "thinking-config-parent", depth: 0 }, join(root, "sessions"));
		control.registerAgents([sampleAgent()]);
		const admitted = (
			await control.admitChildSession(
				{
					...sampleSpec(root),
					agent: { ...sampleAgent(), thinking: "high" },
					testSession: { promptGate: gate.promise },
				},
				{ path: "thinking-config-parent", depth: 0 },
			)
		).admitted;
		assert.ok(admitted);
		const neverAbort = new AbortController().signal;
		const running = control.startAttempt(admitted, {}, { abort: neverAbort, interrupt: neverAbort });

		assert.equal(running.currentModel, undefined);
		assert.equal(running.currentThinking, "high");
		assert.equal(control.getChildMetadata(admitted.identity.path)?.thinking, "high");
		gate.resolve();
		assert.equal((await running.promise).status, "ok");
	} finally {
		gate.resolve();
		rmSync(root, { recursive: true, force: true });
	}
});

test("parallel siblings share one control plane and persist distinct terminal artifacts", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-parallel-"));
	const artifactsDir = join(root, "artifacts");
	const sessionRoot = join(root, "sessions");
	clearSubagentControls();
	try {
		const results = await Promise.all(
			[0, 1, 2].map((index) =>
				runSingleInProcess(root, sampleAgent(), `inspect fixture ${index}`, {
					cwd: root,
					runId: "parallel-parent",
					index,
					sessionDir: join(sessionRoot, `run-${index}`),
					artifactsDir,
					artifactConfig: {
						enabled: true,
						includeInput: true,
						includeOutput: true,
						includeJsonl: true,
						includeMetadata: true,
						cleanupDays: 7,
					},
					testSession: { output: `result ${index}` },
				}),
			),
		);

		assert.deepEqual(
			results.map((result) => result.path),
			["parallel-parent/analysis_1", "parallel-parent/analysis_2", "parallel-parent/analysis_3"],
		);
		assert.deepEqual(
			results.map((result) => result.status),
			["ok", "ok", "ok"],
		);
		for (const [index, result] of results.entries()) {
			assert.ok(result.artifactPaths);
			assert.equal(readFileSync(result.artifactPaths.outputPath, "utf8"), `result ${index}`);
			assert.equal(existsSync(result.artifactPaths.metadataPath), true);
		}
		const history = readFileSync(join(artifactsDir, "run-history.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { path: string });
		assert.deepEqual(history.map((entry) => entry.path).sort(), [
			"parallel-parent/analysis_1",
			"parallel-parent/analysis_2",
			"parallel-parent/analysis_3",
		]);
	} finally {
		clearSubagentControls();
		rmSync(root, { recursive: true, force: true });
	}
});

test("in-process artifacts with omitted artifact config honor the default JSONL opt-out", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-jsonl-default-"));
	const artifactsDir = join(root, "artifacts");
	clearSubagentControls();
	try {
		assert.equal(DEFAULT_ARTIFACT_CONFIG.includeJsonl, false);
		const result = await runSingleInProcess(root, sampleAgent(), "inspect fixture", {
			cwd: root,
			runId: "jsonl-default-parent",
			sessionDir: join(root, "sessions"),
			artifactsDir,
			testSession: { output: "jsonl default" },
		});

		assert.equal(result.status, "ok");
		assert.ok(result.artifactPaths);
		assert.equal(existsSync(result.artifactPaths.jsonlPath), false);
		assert.equal(existsSync(result.artifactPaths.outputPath), true);
		assert.equal(existsSync(result.artifactPaths.metadataPath), true);
		assert.deepEqual(
			readdirSync(artifactsDir).filter((name) => name.endsWith(".jsonl") && name !== "run-history.jsonl"),
			[],
		);
	} finally {
		clearSubagentControls();
		rmSync(root, { recursive: true, force: true });
	}
});

test("in-process artifacts with includeJsonl false do not create a JSONL artifact", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-jsonl-disabled-"));
	const artifactsDir = join(root, "artifacts");
	clearSubagentControls();
	try {
		assert.equal(DEFAULT_ARTIFACT_CONFIG.includeJsonl, false);
		const result = await runSingleInProcess(root, sampleAgent(), "inspect fixture", {
			cwd: root,
			runId: "jsonl-disabled-parent",
			sessionDir: join(root, "sessions"),
			artifactsDir,
			artifactConfig: {
				...DEFAULT_ARTIFACT_CONFIG,
				includeJsonl: false,
			},
			testSession: { output: "jsonl disabled" },
		});

		assert.equal(result.status, "ok");
		assert.ok(result.artifactPaths);
		assert.equal(existsSync(result.artifactPaths.jsonlPath), false);
		assert.equal(existsSync(result.artifactPaths.outputPath), true);
		assert.equal(existsSync(result.artifactPaths.metadataPath), true);
		assert.deepEqual(
			readdirSync(artifactsDir).filter((name) => name.endsWith(".jsonl") && name !== "run-history.jsonl"),
			[],
		);
	} finally {
		clearSubagentControls();
		rmSync(root, { recursive: true, force: true });
	}
});

test("in-process enabled JSONL writing stays within 50 MiB while child events continue", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-jsonl-cap-"));
	const artifactsDir = join(root, "artifacts");
	const capBytes = 50 * 1024 * 1024;
	const payload = "x".repeat(1024 * 1024);
	const events: AgentSessionEvent[] = [
		...Array.from(
			{ length: 51 },
			(_, index): AgentSessionEvent => ({
				type: "bash_execution_update",
				id: `event-${index}`,
				channel: "stdout",
				delta: `event-${index}-${payload}`,
			}),
		),
		{
			type: "model_fallback_start",
			from: "provider/initial",
			to: "provider/fallback",
			reason: "post-cap event",
			attempt: 1,
		},
	];
	const serializedEvents = [{ type: "agent_start" } as AgentSessionEvent, ...events].map((event) =>
		JSON.stringify(event),
	);
	const expectedLines: string[] = [];
	let expectedBytes = 0;
	for (const line of serializedEvents) {
		const lineBytes = Buffer.byteLength(`${line}\n`, "utf8");
		if (expectedBytes + lineBytes <= capBytes) {
			expectedLines.push(line);
			expectedBytes += lineBytes;
		}
	}
	assert.equal(expectedLines.length, 51, "fixture should retain ordered events near the production cap");
	assert.ok(expectedBytes > capBytes - 2 * 1024 * 1024, "fixture should fill the production cap");
	assert.ok(
		serializedEvents.length > expectedLines.length,
		"the fixture must drive the writer beyond the production cap",
	);
	clearSubagentControls();
	try {
		const result = await runSingleInProcess(
			root,
			{ ...sampleAgent(), model: "provider/initial" },
			"inspect fixture",
			{
				cwd: root,
				runId: "jsonl-cap-parent",
				sessionDir: join(root, "sessions"),
				artifactsDir,
				artifactConfig: {
					...DEFAULT_ARTIFACT_CONFIG,
					includeJsonl: true,
				},
				testSession: { output: "child completed", events },
			},
		);

		assert.equal(result.status, "ok");
		assert.equal(result.finalOutput, "child completed");
		assert.deepEqual(result.attemptedModels, ["provider/initial", "provider/fallback"]);
		assert.ok(result.artifactPaths);
		assert.equal(existsSync(result.artifactPaths.jsonlPath), true);
		const jsonlBytes = statSync(result.artifactPaths.jsonlPath).size;
		assert.equal(jsonlBytes, expectedBytes);
		const actualLines = readFileSync(result.artifactPaths.jsonlPath, "utf8").trimEnd().split("\n");
		assert.deepEqual(actualLines, expectedLines);
		assert.equal(
			actualLines.some((line) => line.includes('"id":"event-49"')),
			false,
		);
		assert.equal(
			actualLines.some((line) => line.includes('"id":"event-50"')),
			false,
		);
		assert.equal(actualLines.at(-1)?.includes('"type":"model_fallback_start"'), true);
	} finally {
		clearSubagentControls();
		rmSync(root, { recursive: true, force: true });
	}
});

test("terminal artifacts use the configured prefix exactly once", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-artifact-prefix-"));
	const artifactsDir = join(root, "artifacts");
	clearSubagentControls();
	try {
		const result = await runSingleInProcess(root, sampleAgent(), "inspect fixture", {
			cwd: root,
			runId: "prefix-parent",
			index: 1,
			sessionDir: join(root, "sessions", "run-1"),
			artifactsDir,
			artifactConfig: {
				enabled: true,
				includeInput: true,
				includeOutput: true,
				includeJsonl: true,
				includeMetadata: true,
				cleanupDays: 7,
			},
			testSession: { output: "terminal result" },
		});

		assert.equal(result.status, "ok");
		assert.deepEqual(
			readdirSync(artifactsDir)
				.filter((name) => name.endsWith("_output.md") || name.endsWith("_meta.json"))
				.sort(),
			["prefix-parent_analysis_1_meta.json", "prefix-parent_analysis_1_output.md"],
		);
	} finally {
		clearSubagentControls();
		rmSync(root, { recursive: true, force: true });
	}
});
test("typed status is the sole result outcome discriminator", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-status-"));
	try {
		const result = await runSingleInProcess(root, sampleAgent(), "return a typed result", {
			cwd: root,
			runId: "typed-status-parent",
			testSession: { output: "typed result" },
		});
		assert.equal(result.status, "ok");
		assert.equal("exitCode" in result, false);
		assert.equal(resultStatusLine({ ...result, status: "skipped" }, ""), "Skipped");
		assert.equal(resultStatusLine({ ...result, status: "continued" }, ""), "Continued");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

const PARTIAL_HISTORY_METHODS = [
	"getEntrySeq",
	"findEntrySeq",
	"getLastSeq",
	"getHeldTail",
	"getOmittedHistoryTotals",
] as const;

function withoutPartialHistoryMethods<T>(run: () => Promise<T>): Promise<T> {
	const saved = new Map<string, PropertyDescriptor | undefined>();
	for (const name of PARTIAL_HISTORY_METHODS) {
		saved.set(name, Object.getOwnPropertyDescriptor(SessionManager.prototype, name));
		Reflect.deleteProperty(SessionManager.prototype, name);
	}
	return run().finally(() => {
		for (const [name, descriptor] of saved) {
			if (descriptor) Object.defineProperty(SessionManager.prototype, name, descriptor);
		}
	});
}

const OMITTED_SDK_METHODS = new Set<PropertyKey>([
	...PARTIAL_HISTORY_METHODS,
	"loadFullHistory",
	"hasFullHistory",
	"getSessionStore",
]);

function createSdkSessionManagerDouble(
	backing: SessionManager,
	omitted: ReadonlySet<PropertyKey> = OMITTED_SDK_METHODS,
): SessionManager {
	return new Proxy(backing, {
		getPrototypeOf: () => Object.prototype,
		has: (target, prop) => (omitted.has(prop) ? false : Reflect.has(target, prop)),
		get: (target, prop: keyof SessionManager) => {
			if (omitted.has(prop)) return undefined;
			const value = target[prop];
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

async function createCompactedTailSession(
	root: string,
	name: string,
): Promise<{ tail: SessionManager; leafId: string }> {
	const dir = join(root, "sessions", name);
	const writer = await SessionManager.create(root, dir);
	for (let index = 0; index < 13; index += 1) {
		await writer.appendMessage({ role: "user", content: `pre-${index}`, timestamp: index + 1 });
	}
	await writer.appendModelChange("anthropic", "claude-sonnet");
	await writer.appendCompaction("summary", null, 100, {
		strategy: "verbatim-lines",
		promptVersion: 7,
		parameters: { query: "" },
		stats: {
			linesBefore: 13,
			linesDeleted: 13,
			linesKept: 0,
			rangeCount: 1,
			tokensBefore: 100,
			tokensAfter: 10,
			percentReduction: 90,
		},
		form: "cleared",
	});
	const leafId = await writer.appendMessage({ role: "user", content: "post-compaction", timestamp: 20 });
	const tail = await SessionManager.open(writer.getSessionFile()!, undefined, root, { history: "tail" });
	assert.equal(tail.hasFullHistory(), false);
	assert.equal(tail.getEntries().length, 3);
	return { tail, leafId };
}

test("in-process subagent launch and transcript binding tolerate a SessionManager without getEntrySeq or loadFullHistory (#5316)", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-no-entry-seq-"));
	clearSubagentControls();
	try {
		await withoutPartialHistoryMethods(async () => {
			assert.equal("getEntrySeq" in SessionManager.prototype, false);
			assert.equal("findEntrySeq" in SessionManager.prototype, false);

			const freshLaunches: Array<{ leafId: string | null; leafSeq?: number }> = [];
			const freshResult = await runSingleInProcess(root, sampleAgent(), "fresh without getEntrySeq", {
				cwd: root,
				runId: "no-entry-seq-fresh",
				sessionDir: join(root, "sessions", "fresh"),
				onChildLaunch: (launch) => freshLaunches.push({ leafId: launch.leafId, leafSeq: launch.leafSeq }),
				testSession: { output: "fresh ok" },
			});
			assert.equal(freshResult.status, "ok");
			assert.deepEqual(freshLaunches, [{ leafId: null, leafSeq: 0 }]);

			const forkedSession = await SessionManager.create(root, join(root, "sessions", "forked"));
			await forkedSession.appendMessage({ role: "user", content: "turn 1", timestamp: 1 });
			await forkedSession.appendMessage({ role: "user", content: "turn 2", timestamp: 2 });
			const thirdId = await forkedSession.appendMessage({ role: "user", content: "turn 3", timestamp: 3 });

			const tailLaunches: Array<{ leafId: string | null; leafSeq?: number }> = [];
			const tailResult = await runSingleInProcess(root, sampleAgent(), "fork tail without getEntrySeq", {
				cwd: root,
				runId: "no-entry-seq-tail",
				sessionDir: join(root, "sessions", "tail"),
				sessionManager: forkedSession,
				onChildLaunch: (launch) => tailLaunches.push({ leafId: launch.leafId, leafSeq: launch.leafSeq }),
				testSession: { output: "tail ok" },
			});
			assert.equal(tailResult.status, "ok");
			assert.deepEqual(tailLaunches, [{ leafId: thirdId, leafSeq: 3 }]);

			const branchedSession = await SessionManager.create(root, join(root, "sessions", "branched"));
			const branchFirstId = await branchedSession.appendMessage({ role: "user", content: "turn 1", timestamp: 1 });
			await branchedSession.appendMessage({ role: "user", content: "turn 2", timestamp: 2 });
			await branchedSession.recordBranch(branchFirstId);
			const branchedSdk = createSdkSessionManagerDouble(branchedSession);

			const boundSources: BoundTranscriptSource[] = [];
			const boundLaunches: Array<{ leafId: string | null; leafSeq?: number }> = [];
			const control = new SubagentControlRuntime(
				{ path: "no-entry-seq-control", depth: 0 },
				join(root, "sessions", "control"),
			);
			control.registerAgents([sampleAgent()]);
			const admitted = await control.admitChildSession(
				{
					...sampleSpec(root),
					sessionManager: branchedSdk,
					testSession: { output: "branched ok" },
				},
				{ path: "no-entry-seq-control", depth: 0 },
			);
			assert.ok(admitted.admitted);
			const attempt = await control.runChildAttempt(
				admitted.admitted,
				{},
				{
					abort: new AbortController().signal,
					interrupt: new AbortController().signal,
				},
				undefined,
				{
					reportActivity: () => {},
					bindTranscript: (source) => {
						boundSources.push(source);
					},
					bindChildLaunch: (launch) => {
						boundLaunches.push({ leafId: launch.leafId, leafSeq: launch.leafSeq });
					},
				},
			);
			assert.equal(attempt.status, "ok");
			assert.deepEqual(boundLaunches, [{ leafId: branchFirstId, leafSeq: 1 }]);
			const liveTranscript = boundSources.find((source) => "chatSession" in source);
			assert.ok(liveTranscript);
			assert.equal("loadFullHistory" in liveTranscript, false);
		});

		const sdkBacking = SessionManager.inMemory(root);
		const sdkFirstId = await sdkBacking.appendMessage({ role: "user", content: "sdk 1", timestamp: 1 });
		const sdkSecondId = await sdkBacking.appendMessage({ role: "user", content: "sdk 2", timestamp: 2 });
		assert.ok(sdkFirstId);
		const sdkManager = createSdkSessionManagerDouble(sdkBacking);
		assert.equal("getEntrySeq" in sdkManager, false);
		assert.equal("getSessionStore" in sdkManager, false);
		assert.equal(sdkManager instanceof SessionManager, false);
		const sdkLaunches: Array<{ leafId: string | null; leafSeq?: number }> = [];
		const sdkResult = await runSingleInProcess(root, sampleAgent(), "sdk session manager without getEntrySeq", {
			cwd: root,
			runId: "no-entry-seq-sdk",
			sessionDir: join(root, "sessions", "sdk"),
			sessionManager: sdkManager,
			onChildLaunch: (launch) => sdkLaunches.push({ leafId: launch.leafId, leafSeq: launch.leafSeq }),
			testSession: { output: "sdk ok" },
		});
		assert.equal(sdkResult.status, "ok");
		assert.deepEqual(sdkLaunches, [{ leafId: sdkSecondId, leafSeq: 2 }]);

		const sdkSources: BoundTranscriptSource[] = [];
		const sdkControl = new SubagentControlRuntime(
			{ path: "no-entry-seq-sdk-control", depth: 0 },
			join(root, "sessions", "sdk-control"),
		);
		sdkControl.registerAgents([sampleAgent()]);
		const sdkAdmitted = await sdkControl.admitChildSession(
			{
				...sampleSpec(root),
				sessionManager: sdkManager,
				testSession: { output: "sdk settled ok" },
			},
			{ path: "no-entry-seq-sdk-control", depth: 0 },
		);
		assert.ok(sdkAdmitted.admitted);
		const sdkAttempt = await sdkControl.runChildAttempt(
			sdkAdmitted.admitted,
			{},
			{
				abort: new AbortController().signal,
				interrupt: new AbortController().signal,
			},
			undefined,
			{
				reportActivity: () => {},
				bindTranscript: (source) => {
					sdkSources.push(source);
				},
			},
		);
		assert.equal(sdkAttempt.status, "ok");
		const settledSource = sdkSources.at(-1);
		assert.ok(settledSource && "loadHistory" in settledSource && settledSource.loadHistory);
		const loadedHistory = await settledSource.loadHistory();
		assert.equal(loadedHistory.unavailable, undefined);
		assert.ok(loadedHistory.entries.length >= 4);

		const tailWithFind = await createCompactedTailSession(root, "tail-find");
		const tailFindManager = createSdkSessionManagerDouble(tailWithFind.tail, new Set<PropertyKey>(["getEntrySeq"]));
		const tailFindLaunches: Array<{ leafId: string | null; leafSeq?: number }> = [];
		const tailFindResult = await runSingleInProcess(root, sampleAgent(), "partial tail with findEntrySeq", {
			cwd: root,
			runId: "no-entry-seq-tail-find",
			sessionDir: join(root, "sessions", "tail-find-run"),
			sessionManager: tailFindManager,
			onChildLaunch: (launch) => tailFindLaunches.push({ leafId: launch.leafId, leafSeq: launch.leafSeq }),
			testSession: { output: "tail find ok" },
		});
		assert.equal(tailFindResult.status, "ok");
		assert.deepEqual(tailFindLaunches, [{ leafId: tailWithFind.leafId, leafSeq: 16 }]);
		assert.equal(tailWithFind.tail.hasFullHistory(), false);

		const tailWithHydrate = await createCompactedTailSession(root, "tail-hydrate");
		const tailHydrateManager = createSdkSessionManagerDouble(
			tailWithHydrate.tail,
			new Set<PropertyKey>(["getEntrySeq", "findEntrySeq"]),
		);
		const tailHydrateLaunches: Array<{ leafId: string | null; leafSeq?: number }> = [];
		const tailHydrateResult = await runSingleInProcess(root, sampleAgent(), "partial tail with loadFullHistory", {
			cwd: root,
			runId: "no-entry-seq-tail-hydrate",
			sessionDir: join(root, "sessions", "tail-hydrate-run"),
			sessionManager: tailHydrateManager,
			onChildLaunch: (launch) => tailHydrateLaunches.push({ leafId: launch.leafId, leafSeq: launch.leafSeq }),
			testSession: { output: "tail hydrate ok" },
		});
		assert.equal(tailHydrateResult.status, "ok");
		assert.deepEqual(tailHydrateLaunches, [{ leafId: tailWithHydrate.leafId, leafSeq: 16 }]);
		assert.equal(tailWithHydrate.tail.hasFullHistory(), false, "store identity lookup does not hydrate the manager");

		const paged = await createCompactedTailSession(root, "archive-pages");
		const oversized = await paged.tail.appendMessage({
			role: "user",
			content: "x".repeat(2 * 1024 * 1024),
			timestamp: 21,
		});
		const pagedLaunches: Array<{ leafId: string | null; leafSeq?: number }> = [];
		const pagedResult = await runSingleInProcess(root, sampleAgent(), "find a launch entry through archive pages", {
			cwd: root,
			runId: "no-index-paged-lookup",
			sessionDir: join(root, "paged-launch"),
			sessionManager: createSdkSessionManagerDouble(
				paged.tail,
				new Set(["findEntrySeq", "getEntrySeq", "getSessionStore"]),
			),
			onChildLaunch: (launch) => pagedLaunches.push({ leafId: launch.leafId, leafSeq: launch.leafSeq }),
			testSession: { output: "paged ok" },
		});
		assert.equal(pagedResult.status, "ok");
		assert.deepEqual(pagedLaunches, [{ leafId: oversized, leafSeq: 17 }]);
		assert.equal(paged.tail.hasFullHistory(), false);

		const tailUnhydratable = await createCompactedTailSession(root, "tail-unhydratable");
		const completeSource = await tailUnhydratable.tail.getSessionStore().load(tailUnhydratable.tail.getSessionId());
		const archiveControl = buildSessionContext([...completeSource.entries], tailUnhydratable.leafId);
		let captured: ReturnType<SessionManager["buildSessionContext"]>["messages"] | undefined;
		const tailUnhydratableManager = createSdkSessionManagerDouble(
			tailUnhydratable.tail,
			new Set<PropertyKey>(["getEntrySeq", "findEntrySeq", "getSessionStore", "readHistory", "readHistoryChunks"]),
		);
		const tailUnhydratableLaunches: Array<{ leafId: string | null; leafSeq?: number }> = [];
		const tailUnhydratableResult = await runSingleInProcess(
			root,
			sampleAgent(),
			"partial tail without sequence or hydration methods",
			{
				cwd: root,
				runId: "no-entry-seq-tail-unhydratable",
				sessionDir: join(root, "sessions", "tail-unhydratable-run"),
				sessionManager: tailUnhydratableManager,
				onChildLaunch: (launch) => {
					tailUnhydratableLaunches.push({ leafId: launch.leafId, leafSeq: launch.leafSeq });
					captured = tailUnhydratableManager.buildSessionContext().messages;
				},
				testSession: { output: "tail unhydratable ok" },
			},
		);
		assert.equal(tailUnhydratableResult.status, "ok");
		assert.deepEqual(tailUnhydratableLaunches, [{ leafId: tailUnhydratable.leafId, leafSeq: undefined }]);
		assert.deepEqual(captured, archiveControl.messages, "ID-only capture preserves the complete request in order");
		assert.equal(tailUnhydratable.tail.hasFullHistory(), false);
	} finally {
		clearSubagentControls();
		rmSync(root, { recursive: true, force: true });
	}
});

test("in-process subagent launch bounds asynchronous leaf-sequence fallback by sessionStartTimeoutMs (#5316)", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-leaf-seq-timeout-"));
	clearSubagentControls();
	try {
		const backing = SessionManager.inMemory(root);
		await backing.appendMessage({ role: "user", content: "turn 1", timestamp: 1 });
		const findEntered = Promise.withResolvers<void>();
		const findPending = Promise.withResolvers<number | undefined>();
		const stalledFindManager = new Proxy(backing, {
			getPrototypeOf: () => Object.prototype,
			has: (target, prop) => (prop === "getEntrySeq" ? false : Reflect.has(target, prop)),
			get: (target, prop: keyof SessionManager) => {
				if (prop === "getEntrySeq") return undefined;
				if (prop === "findEntrySeq") {
					return () => {
						findEntered.resolve();
						return findPending.promise;
					};
				}
				const value = target[prop];
				return typeof value === "function" ? value.bind(target) : value;
			},
		});

		const findLaunched = runSingleInProcess(root, sampleAgent(), "stalled findEntrySeq", {
			cwd: root,
			runId: "stalled-find-entry-seq",
			sessionDir: join(root, "sessions", "stalled-find"),
			sessionManager: stalledFindManager,
			sessionStartTimeoutMs: 100,
			testSession: { output: "done" },
		});
		await findEntered.promise;
		const findOutcome = await Promise.race([findLaunched, sleep(1_500).then(() => "hung" as const)]);
		findPending.resolve(1);
		assert.notEqual(findOutcome, "hung");
		assert.ok(findOutcome !== "hung");
		assert.equal(findOutcome.status, "error");
		assert.ok(findOutcome.startError);
		const findTimeout = rehydrateSessionStartError(findOutcome.startError);
		assert.ok(isSessionStartTimeoutError(findTimeout));
		assert.equal(findTimeout.timeoutMs, 100);

		const tailSession = await createCompactedTailSession(root, "stalled-load");
		const loadEntered = Promise.withResolvers<void>();
		const loadPending = Promise.withResolvers<number | undefined>();
		const stalledLoadManager = new Proxy(tailSession.tail, {
			getPrototypeOf: () => Object.prototype,
			has: (target, prop) => (prop === "getEntrySeq" || prop === "findEntrySeq" ? false : Reflect.has(target, prop)),
			get: (target, prop: keyof SessionManager) => {
				if (prop === "getEntrySeq" || prop === "findEntrySeq") return undefined;
				if (prop === "getSessionStore")
					return () =>
						new Proxy(target.getSessionStore(), {
							get(store, key: keyof ReturnType<SessionManager["getSessionStore"]>) {
								if (key === "findEntrySeq")
									return () => {
										loadEntered.resolve();
										return loadPending.promise;
									};
								const value = store[key];
								return typeof value === "function" ? value.bind(store) : value;
							},
						});
				const value = target[prop];
				return typeof value === "function" ? value.bind(target) : value;
			},
		});

		const loadLaunched = runSingleInProcess(root, sampleAgent(), "stalled exact store lookup", {
			cwd: root,
			runId: "stalled-load-full-history",
			sessionDir: join(root, "sessions", "stalled-load-run"),
			sessionManager: stalledLoadManager,
			resumeSession: true,
			sessionStartTimeoutMs: 100,
			testSession: { output: "done" },
		});
		await loadEntered.promise;
		const loadOutcome = await Promise.race([loadLaunched, sleep(1_500).then(() => "hung" as const)]);
		loadPending.resolve(16);
		assert.notEqual(loadOutcome, "hung");
		assert.ok(loadOutcome !== "hung");
		assert.equal(loadOutcome.status, "error");
		assert.ok(loadOutcome.startError);
		const loadTimeout = rehydrateSessionStartError(loadOutcome.startError);
		assert.ok(isSessionStartTimeoutError(loadTimeout));
		assert.equal(loadTimeout.timeoutMs, 100);
	} finally {
		clearSubagentControls();
		rmSync(root, { recursive: true, force: true });
	}
});
