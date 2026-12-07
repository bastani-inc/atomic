import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ExtensionContext } from "@bastani/atomic";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { resolveSessionStore } from "../../packages/coding-agent/src/core/session-storage.js";
import type { SessionStore } from "../../packages/coding-agent/src/core/storage/session/types.js";
import { AgentTaskHost } from "../../packages/coding-agent/src/core/tasks/agent-adapter.js";
import type { TaskId } from "../../packages/coding-agent/src/core/tasks/contracts.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agents.js";
import { SUBAGENT_SUPERVISOR_AUTHORIZATION_EVENT } from "../../packages/subagents/src/intercom/supervisor-authorization.js";
import { runSync } from "../../packages/subagents/src/runs/foreground/execution.js";
import {
	createSubagentChildRecordSink,
	SUBAGENT_CHILD_RECORD_TYPE,
	type SubagentChildRecord,
} from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import {
	restoreSubagentChild,
	SUBAGENT_AWAIT_INTERCOM_PEER_EVENT,
	SUBAGENT_RELEASE_RESTORING_CHILD_EVENT,
	SUBAGENT_RESERVE_RESTORING_CHILD_EVENT,
	type SubagentChildRestoreDeps,
	type SubagentReleaseRestoringChildRequest,
	type SubagentReserveRestoringChildRequest,
} from "../../packages/subagents/src/runs/foreground/subagent-child-restore.js";
import { runAgentTask } from "../../packages/subagents/src/runs/foreground/task-execution.js";
import { createForkContextResolver } from "../../packages/subagents/src/shared/fork-context.js";
import type { RunSyncOptions } from "../../packages/subagents/src/shared/types.js";
import { sleep } from "../helpers/runtime.js";

export const RECORD_POLL_MS = 10;

export function taskHost(owner: string): AgentTaskHost {
	return new AgentTaskHost({
		scope: { kind: "session", sessionId: `${owner}-${randomUUID()}` },
		authorizeLaunch() {},
	});
}

export const RECORD_WAIT_MS = 5_000;

/**
 * How long a launch may take to record its child's session and launch. The product gives a child's start 5 minutes
 * (SUBAGENT_SESSION_START_TIMEOUT_MS); this stays inside the test's own 30 s budget. On a loaded Windows machine,
 * opening the child's session files, or recording the launch, sometimes took 5 s or more while the event loop stayed
 * free, though half the launches took about 30 ms.
 */
export const LAUNCH_RECORD_WAIT_MS = 20_000;

export const agent: AgentConfig = {
	name: "worker",
	description: "worker",
	source: "project",
	filePath: "worker.md",
	systemPrompt: "Work",
	systemPromptMode: "replace",
	inheritProjectContext: false,
	inheritSkills: false,
};

export interface Parent {
	readonly sessionManager: SessionManager;
	readonly ctx: (host: AgentTaskHost) => ExtensionContext;
	readonly pi: SubagentChildRestoreDeps["pi"];
	readonly authorizations: string[];
	readonly awaitedPeers: Array<{ name: string; group?: string }>;
	/** What the parent asked Intercom's broker to hold for its restoring children, in order. */
	readonly holds: Array<
		{ reserve: string; aliases: readonly string[]; group?: string } | { release: string; gone?: string }
	>;
}

export function parentSession(cwd: string, sessionManager: SessionManager = SessionManager.inMemory(cwd)): Parent {
	const authorizations: string[] = [];
	const awaitedPeers: Array<{ name: string; group?: string }> = [];
	const holds: Parent["holds"] = [];
	const events = {
		on: () => () => {},
		emit(channel: string, data: object) {
			if (channel === SUBAGENT_SUPERVISOR_AUTHORIZATION_EVENT) {
				const request = data as { childName: string; completion?: Promise<object> };
				authorizations.push(request.childName);
				request.completion = Promise.resolve({
					capability: `fresh-capability-${authorizations.length}`,
					supervisorSessionId: "resumed-parent",
					childName: request.childName,
				});
			}
			if (channel === SUBAGENT_AWAIT_INTERCOM_PEER_EVENT) {
				const request = data as { name: string; group?: string; completion?: Promise<boolean> };
				awaitedPeers.push({ name: request.name, ...(request.group ? { group: request.group } : {}) });
				request.completion = Promise.resolve(true);
			}
			if (channel === SUBAGENT_RESERVE_RESTORING_CHILD_EVENT) {
				const request = data as SubagentReserveRestoringChildRequest;
				holds.push({
					reserve: request.capability,
					aliases: request.aliases,
					...(request.group ? { group: request.group } : {}),
				});
				request.completion = Promise.resolve();
			}
			if (channel === SUBAGENT_RELEASE_RESTORING_CHILD_EVENT) {
				const request = data as SubagentReleaseRestoringChildRequest;
				holds.push({ release: request.capability, ...(request.gone === undefined ? {} : { gone: request.gone }) });
				request.completion = Promise.resolve();
			}
		},
	};
	const atomic = {
		events,
		appendEntry: async (customType: string, data?: SubagentChildRecord) => {
			await sessionManager.appendCustomEntry(customType, data);
		},
		getSessionName: () => "parent-session",
	} as unknown as SubagentChildRestoreDeps["pi"];
	const ctx = (host: AgentTaskHost) =>
		({
			cwd,
			sessionManager,
			getAgentTaskHost: () => host,
			modelRegistry: { getAvailable: () => [], getAll: () => [], find: () => undefined },
			model: undefined,
			thinkingLevel: undefined,
		}) as unknown as ExtensionContext;
	return { sessionManager, ctx, pi: atomic, authorizations, awaitedPeers, holds };
}

export function records(parent: Parent): SubagentChildRecord[] {
	return parent.sessionManager
		.getEntries()
		.flatMap((entry) =>
			entry.type === "custom" && entry.customType === SUBAGENT_CHILD_RECORD_TYPE
				? [entry.data as SubagentChildRecord]
				: [],
		);
}

export async function waitForRecord(
	parent: Parent,
	state: SubagentChildRecord["state"],
	accept: (record: SubagentChildRecord) => boolean = () => true,
	waitMs = RECORD_WAIT_MS,
): Promise<SubagentChildRecord> {
	const deadline = Date.now() + waitMs;
	while (Date.now() < deadline) {
		const record = records(parent).find((candidate) => candidate.state === state && accept(candidate));
		if (record) return record;
		await sleep(RECORD_POLL_MS);
	}
	throw new Error(`No ${state} child record within ${waitMs}ms`);
}

export async function launchInterruptedChild(
	cwd: string,
	parent: Parent,
	runId: string,
	group = "lane-group",
	childSessionManager?: SessionManager,
	launchOptions: Partial<RunSyncOptions> = {},
) {
	const host = taskHost("parent-before-restart");
	const neverReleased = Promise.withResolvers<void>();
	const options: RunSyncOptions = {
		cwd,
		runId,
		index: 0,
		sessionDir: join(cwd, "children", runId),
		...(childSessionManager ? { sessionManager: childSessionManager } : {}),
		...launchOptions,
		intercomSessionName: `subagent-worker-${runId}-1`,
		intercomGroup: group,
		orchestratorIntercomTarget: "parent-session",
	};
	const recordChild = createSubagentChildRecordSink(parent.pi, parent.ctx(host));
	const response = await runAgentTask({
		host,
		cwd,
		agents: [agent],
		agent: "worker",
		task: "original task",
		options,
		recordChild,
		runtime: {
			runSync: (...args) =>
				runSync(args[0], args[1], args[2], args[3], {
					...args[4],
					testSession: { output: "never", promptGate: neverReleased.promise, abortResolvesPrompt: true },
				}),
		},
	});
	assert.equal(response.kind, "admitted");
	// The launch model and thinking level follow the first record once the child's session exists.
	const running = await waitForRecord(
		parent,
		"running",
		(record) => record.launchLeafId !== undefined,
		LAUNCH_RECORD_WAIT_MS,
	);
	await host.close("session-close");
	// Closing records the child's last state after it returns; a copy of the session must see that record.
	await recordChild.flushed?.();
	return running;
}

export function restoreDeps(parent: Parent, launched: RunSyncOptions[]): SubagentChildRestoreDeps {
	return {
		pi: parent.pi,
		config: {},
		discoverAgents: () => ({ agents: [agent] }),
		runtime: {
			runSync: (...args) => {
				launched.push(args[4]);
				return runSync(args[0], args[1], args[2], args[3], { ...args[4], testSession: { output: "resumed" } });
			},
		},
	};
}

export async function openDefaultStore(cwd: string): Promise<SessionStore> {
	return resolveSessionStore(cwd, {
		sessionStore: { kind: "sqlite", path: join(cwd, "sessions.sqlite"), prefix: "" },
	});
}

export async function launchForkedSqliteChild(
	cwd: string,
	runId: string,
	setup?: {
		parentModel: { provider: string; id: string };
		parentThinking: string;
		launchOptions: Partial<RunSyncOptions>;
	},
) {
	const store = await openDefaultStore(cwd);
	const parentManager = await SessionManager.create(store, cwd);
	await parentManager.appendMessage({ role: "user", content: "parent request", timestamp: Date.now() });
	if (setup) {
		await parentManager.appendModelChange(setup.parentModel.provider, setup.parentModel.id);
		await parentManager.appendThinkingLevelChange(setup.parentThinking);
	}
	const parent = parentSession(cwd, parentManager);
	const forked = await createForkContextResolver(parentManager, "fork").sessionManagerForIndex(0);
	assert.ok(forked);
	assert.equal(forked.getSessionFile(), undefined, "a SQLite child session has no session file");
	const running = await launchInterruptedChild(cwd, parent, runId, "lane-group", forked, setup?.launchOptions);
	await store.close();
	return { parentId: parentManager.getSessionId(), running };
}

export async function resumeSqliteParent(cwd: string, parentId: string) {
	const store = await openDefaultStore(cwd);
	const parent = parentSession(cwd, await SessionManager.open(store, parentId, cwd));
	return { store, parent };
}

/** A resumed parent on `haiku` that restores child `runId:0` and reports what each restored execution returned. */
export async function restoreOnHaiku(parent: Parent, resumedHost: AgentTaskHost, runId: string) {
	const sonnet = { provider: "anthropic", id: "claude-sonnet-5-5", reasoning: true };
	const haiku = { provider: "anthropic", id: "claude-haiku-5", reasoning: true };
	const opus = { provider: "anthropic", id: "claude-opus-5", reasoning: true };
	const models = [sonnet, haiku, opus];
	const resumedCtx = {
		...parent.ctx(resumedHost),
		model: haiku,
		thinkingLevel: "low",
		modelRegistry: {
			getAvailable: () => models,
			getAll: () => models,
			find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
			hasConfiguredAuth: () => true,
		},
	} as unknown as ExtensionContext;
	const results: Awaited<ReturnType<typeof runSync>>[] = [];
	const deps: SubagentChildRestoreDeps = {
		...restoreDeps(parent, []),
		runtime: {
			runSync: async (...args) => {
				const result = await runSync(args[0], args[1], args[2], args[3], {
					...args[4],
					testSession: { output: "resumed" },
				});
				results.push(result);
				return result;
			},
		},
	};
	const outcome = await restoreSubagentChild(deps, resumedCtx, `${runId}:0`);
	assert.equal(outcome.kind, "restored");
	assert.ok((await resumedHost.waitForTask(outcome.taskId as TaskId)).ok);
	return results;
}
