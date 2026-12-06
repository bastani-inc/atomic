import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, test } from "vitest";
import type { AgentSession } from "../../packages/coding-agent/src/core/agent-session.js";
import type { ExtensionAPI } from "../../packages/coding-agent/src/core/extensions/index.js";
import { runSingleInProcess } from "../../packages/subagents/src/runs/foreground/inprocess-run-sync.js";
import type { SubagentStartProgress } from "../../packages/subagents/src/runs/shared/start-progress.js";
import { liveChildEnvironment } from "../helpers/live-child-environment.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

test("a child whose task an extension handled is running once a later message starts its first turn", async () => {
	const env = await liveChildEnvironment(cleanups);
	const taskEntered = Promise.withResolvers<void>();
	const taskRelease = Promise.withResolvers<void>();
	const lateEntered = Promise.withResolvers<void>();
	const lateRelease = Promise.withResolvers<void>();
	const firstTurn = Promise.withResolvers<void>();
	const providerRelease = Promise.withResolvers<void>();
	const opened = Promise.withResolvers<AgentSession>();
	const stop = new AbortController();
	const reports: (SubagentStartProgress | undefined)[] = [];
	env.faux.setResponses([
		async () => {
			firstTurn.resolve();
			await providerRelease.promise;
			return fauxAssistantMessage("answered the later message");
		},
	]);
	const run = runSingleInProcess(
		env.root,
		{
			name: "worker",
			description: "worker",
			systemPrompt: "",
			systemPromptMode: "replace",
			inheritProjectContext: false,
			inheritSkills: false,
			source: "user",
			filePath: "/tmp/worker.md",
		},
		"handled task",
		env.options("handled-task", {
			resourceLoaderInheritanceSnapshot: {
				extensionFactories: [
					(api: ExtensionAPI) => {
						api.on("input", async (event) => {
							if (event.text === "handled task") {
								taskEntered.resolve();
								await taskRelease.promise;
								return { action: "handled" };
							}
							if (event.text === "late user message") {
								lateEntered.resolve();
								await lateRelease.promise;
							}
						});
					},
				],
			},
			taskExecution: {
				signal: stop.signal,
				reportActivity() {},
				bindTranscript(bound) {
					if (bound.chatSession) opened.resolve(bound.chatSession as AgentSession);
				},
				onExecution() {},
				reportStart(progress) {
					reports.push(progress);
				},
			},
		}),
	);
	let sent: Promise<unknown> | undefined;
	try {
		const session = await opened.promise;
		await taskEntered.promise;
		sent = session.prompt("late user message", { streamingBehavior: "steer" });
		void sent.catch(() => {});
		await lateEntered.promise;
		// The task's prompt settles, handled, with no turn: its start is not shown as over.
		taskRelease.resolve();
		await setImmediate();
		assert.equal(reports.at(-1)?.step, "dispatching-task", JSON.stringify(reports));
		// The later message starts the child's first turn: now it runs.
		lateRelease.resolve();
		await firstTurn.promise;
		assert.equal(reports.at(-1), undefined, JSON.stringify(reports));
	} finally {
		taskRelease.resolve();
		lateRelease.resolve();
		providerRelease.resolve();
		stop.abort("user");
		await Promise.allSettled([run, sent]);
	}
}, 20_000);
