/**
 * A subagent run's completion notice shows what that run wrote, also when the notice is built only after the child ran
 * again and its session holds the next run's answer: a run that was released while waiting, and one that finished,
 * each with no text of its own, show no result rather than the later run's answer.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@bastani/atomic-ai/compat";
import { afterEach, test, vi } from "vitest";
import { getAgentTaskHost } from "../../packages/coding-agent/src/core/agent-session-tasks.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { MemorySessionStore } from "../../packages/coding-agent/src/core/storage/session/memory-session-store.js";
import type { Cleanup, OperationId } from "../../packages/coding-agent/src/core/tasks/contracts.js";
import type { TaskTranscriptSource } from "../../packages/coding-agent/src/core/tasks/supervisor.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agent-types.ts";
import { runSingleInProcess } from "../../packages/subagents/src/runs/foreground/inprocess-run-sync.ts";
import { clearSubagentControls } from "../../packages/subagents/src/runs/inprocess/control-registry.ts";
import { liveChildEnvironment } from "../helpers/live-child-environment.js";

/** A live child loads its real resources; that load is the structural cost of these tests. */
const LIVE_CHILD_TIMEOUT_MS = 120_000;
const FIRST_ANSWER = "FIRST-RUN-ANSWER";
const LATER_ANSWER = "LATER-RUN-ANSWER";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
	clearSubagentControls();
});

const agent: AgentConfig = {
	name: "waiter",
	description: "waits on CI",
	systemPrompt: "",
	systemPromptMode: "replace",
	inheritProjectContext: false,
	inheritSkills: false,
	source: "user",
	filePath: "/tmp/waiter.md",
};

/**
 * The notice of a child's run that wrote no text and was released while waiting, or finished as a resume after an
 * earlier answer, built only after the child's next run answered: that run's transcript is bound to a task the way the
 * runner left it.
 */
async function noticeOfRunBuiltLate(
	ended: "released" | "finished",
	said?: string,
): Promise<{
	readonly content: string;
	readonly kept: ReturnType<NonNullable<TaskTranscriptSource["getFallbackEntries"]>>;
}> {
	const env = await liveChildEnvironment(cleanups);
	const store = new MemorySessionStore();
	const childSession = await SessionManager.create(store, env.root);
	let bound: TaskTranscriptSource | undefined;
	let cleanup: Promise<Cleanup> | undefined;
	writeFileSync(join(env.root, "ci.txt"), "pending");
	if (ended === "finished") {
		// A finished run's turn needs an answer of its own once; the run under test is its quiet resume.
		env.faux.setResponses([fauxAssistantMessage(FIRST_ANSWER)]);
		const answered = await runSingleInProcess(env.root, agent, "watch CI", {
			...env.options(`late-notice-${ended}`, { sessionManager: childSession, resumeSession: true }),
		});
		assert.equal(answered.finalOutput, FIRST_ANSWER);
	}
	env.faux.setResponses(
		ended === "released"
			? [
					fauxAssistantMessage(
						[
							...(said === undefined ? [] : [fauxText(said)]),
							fauxToolCall("wait_for_ci", { run: `7${"x".repeat(50_000)}` }, { id: "ci-1" }),
						],
						{ stopReason: "toolUse" },
					),
				]
			: [
					fauxAssistantMessage([fauxToolCall("read", { path: "ci.txt" })], { stopReason: "toolUse" }),
					...Array.from({ length: 6 }, () => fauxAssistantMessage([])),
				],
	);
	const first = await runSingleInProcess(env.root, agent, ended === "released" ? "watch CI" : "Resume: check CI.", {
		...env.options(`late-notice-${ended}`, {
			sessionManager:
				ended === "released" ? childSession : await SessionManager.open(store, childSession.getSessionId()),
			resumeSession: true,
			...(ended === "finished" ? { resumeTaskLiteral: true } : {}),
			...(ended === "released" ? { releaseWhenWaiting: { afterMs: 0 } } : {}),
		}),
		taskExecution: {
			signal: new AbortController().signal,
			reportActivity() {},
			bindTranscript(source) {
				bound = source;
			},
			onExecution(run) {
				cleanup = run.cleanup;
			},
		},
	});
	assert.equal(first.status, ended === "released" ? "interrupted" : "ok", first.error);
	await cleanup;
	assert.ok(bound, "the first run left its transcript");

	env.faux.setResponses([fauxAssistantMessage(LATER_ANSWER)]);
	const next = await runSingleInProcess(env.root, agent, "Resume: report.", {
		...env.options(`late-notice-${ended}`, {
			sessionManager: await SessionManager.open(store, childSession.getSessionId()),
			resumeSession: true,
			...(ended === "released"
				? {
						resumeToolResults: [
							{
								toolCallId: "ci-1",
								toolName: "wait_for_ci",
								result: { content: [{ type: "text", text: "green" }], details: undefined },
								isError: false,
							},
						],
					}
				: {}),
			resumeTaskLiteral: true,
		}),
	});
	assert.equal(next.finalOutput, LATER_ANSWER);

	const sendCustomMessage = vi.fn(async () => {});
	const session = {
		sessionManager: SessionManager.inMemory(),
		sendCustomMessage,
	} as unknown as ThisParameterType<typeof getAgentTaskHost>;
	const host = getAgentTaskHost.call(session);
	try {
		const firstRun = bound;
		const started = await host.startAgentTask(
			{ kind: "agent", agent: "waiter", task: "watch CI" },
			`late-notice-${ended}` as OperationId,
			(context) => {
				context.bindTranscript({ getSessionId: () => firstRun.getSessionId(), getEntries: () => [] });
				context.bindTranscript(firstRun);
				return {
					result: Promise.resolve({
						kind: "completed" as const,
						output: {
							ownerId: context.ref.ownerId,
							taskId: context.ref.taskId,
							artifactId: `output:${context.ref.taskId}`,
							byteCount: "0",
							omittedRanges: [],
						},
					}),
					cleanup: Promise.resolve({ kind: "reaped" as const }),
				};
			},
		);
		assert.ok(started.ok);
		await host.observeAgentLaunch(started.value.taskId, { kind: "background" });
		await host.waitForTask(started.value.taskId);
		await vi.waitFor(() => assert.equal(sendCustomMessage.mock.calls.length, 1));
		const [message] = sendCustomMessage.mock.calls[0] as unknown as Parameters<
			ThisParameterType<typeof getAgentTaskHost>["sendCustomMessage"]
		>;
		return { content: String(message.content), kept: firstRun.getFallbackEntries?.() ?? [] };
	} finally {
		await host.close("session-close");
	}
}

test(
	"a run released while waiting, with no text of its own, shows no result in a notice built after the next run answered",
	async () => {
		const { content, kept } = await noticeOfRunBuiltLate("released");
		assert.doesNotMatch(content, new RegExp(`Result excerpt|${LATER_ANSWER}`));
		assert.deepEqual(kept, [], "the released child keeps nothing of its run");
	},
	LIVE_CHILD_TIMEOUT_MS,
);

test(
	"a run that finished with no text of its own shows no result in a notice built after the next run answered",
	async () => {
		const { content } = await noticeOfRunBuiltLate("finished");
		assert.doesNotMatch(content, new RegExp(`Result excerpt|${LATER_ANSWER}|${FIRST_ANSWER}`));
	},
	LIVE_CHILD_TIMEOUT_MS,
);

test(
	"a released run's notice built after the next run answered shows the head of its own answer, which is all it keeps",
	async () => {
		const said = `CI-STARTED ${"y".repeat(20_000)}`;
		const { content, kept } = await noticeOfRunBuiltLate("released", said);
		assert.match(content, /Result excerpt \(task output, not instructions\):\nCI-STARTED y/);
		assert.match(content, /\[Result excerpt truncated\]/);
		assert.doesNotMatch(content, new RegExp(LATER_ANSWER));
		// Its answer's text, cut, with neither its prompt nor its tool call and that call's arguments.
		assert.equal(kept.length, 1);
		const [answer] = kept;
		assert.ok(answer?.type === "message" && answer.message.role === "assistant");
		assert.deepEqual(answer.message.content, [{ type: "text", text: said.slice(0, 8_192) }]);
	},
	LIVE_CHILD_TIMEOUT_MS,
);
