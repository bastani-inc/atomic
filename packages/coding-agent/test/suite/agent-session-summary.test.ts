import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@bastani/atomic-agent-core";
import { fauxAssistantMessage, getApiProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.js";
import { DefaultResourceLoader } from "../../src/core/resource-loader.js";
import type { SessionSummaryEntry } from "../../src/core/session-manager.js";
import { SessionManager } from "../../src/core/session-manager.js";
import { RpcSessionBinding } from "../../src/modes/rpc/rpc-session-binding.js";
import { createHarness as createSuiteHarness, type Harness, type HarnessOptions } from "./harness.js";

/**
 * `_maybeGenerateSessionSummary` runs fire-and-forget after `agent_end`. These tests drive real
 * turns through the faux provider and assert on what reaches the session file.
 */

/** Bounded wait for the background summary; the faux provider answers in-process. */
const SUMMARY_DEADLINE_MS = 2_000;
/** Long enough for a summary that was going to happen to have happened. */
const SUMMARY_SETTLE_MS = 250;

function summaryEntries(harness: Harness): SessionSummaryEntry[] {
	return harness.sessionManager.getEntries().filter((e): e is SessionSummaryEntry => e.type === "session_summary");
}

async function waitForSummary(harness: Harness, count = 1): Promise<SessionSummaryEntry> {
	const deadline = Date.now() + SUMMARY_DEADLINE_MS;
	while (Date.now() < deadline) {
		const found = summaryEntries(harness);
		if (found.length >= count) return found[found.length - 1]!;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("timed out waiting for a session_summary entry");
}

/** Summaries are generated only for saved sessions, so each harness here saves to its own directory. */
async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
	if (options.sessionManager) return createSuiteHarness(options);
	const dir = mkdtempSync(join(tmpdir(), "atomic-summary-suite-"));
	const harness = await createSuiteHarness({ ...options, sessionManager: await SessionManager.create(dir, dir) });
	return {
		...harness,
		cleanup: async () => {
			await harness.cleanup();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

async function settle(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, SUMMARY_SETTLE_MS));
}

/** Two turns, so the branch clears the minimum-entry guard. */
async function runTwoTurns(harness: Harness): Promise<void> {
	await harness.session.prompt("add resume summaries");
	await harness.session.prompt("now wire up the picker");
}

describe("session summary generation", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it.each(["tui", "rpc"] as const)("backfills an opened %s session without waiting for another turn", async (mode) => {
		const harness = await createHarness();
		harnesses.push(harness);
		for (let turn = 0; turn < 2; turn++) {
			await harness.sessionManager.appendMessage({ role: "user", content: "restore this work", timestamp: turn });
			await harness.sessionManager.appendMessage(fauxAssistantMessage("previous work"));
		}
		harness.setResponses([fauxAssistantMessage("Backfilled summary")]);

		await harness.session.bindExtensions({ mode });

		assert.equal((await waitForSummary(harness)).summary, "Backfilled summary");
	});

	it("leaves shared-file opening summaries to the engine rather than its presentation host", async () => {
		const host = await createHarness();
		harnesses.push(host);
		const manager = await SessionManager.create(host.tempDir, join(host.tempDir, "sessions"));
		for (let turn = 0; turn < 2; turn++) {
			await manager.appendMessage({ role: "user", content: "old work", timestamp: turn });
			await manager.appendMessage(fauxAssistantMessage("old response"));
		}
		const presentation = await createHarness({ sessionManager: manager });
		harnesses.push(presentation);
		const releaseHost = Promise.withResolvers<void>();
		presentation.setResponses([
			async () => {
				await releaseHost.promise;
				return fauxAssistantMessage("Stale host summary");
			},
		]);
		const child = await createHarness({ sessionManager: await SessionManager.open(manager.getSessionFile()!) });
		harnesses.push(child);
		await child.sessionManager.appendMessage({ role: "user", content: "new engine work", timestamp: 3 });
		const newest = await child.sessionManager.appendMessage(fauxAssistantMessage("new engine response"));
		child.setResponses([fauxAssistantMessage("Engine summary")]);

		await presentation.session.bindExtensions({ mode: "tui", isPresentationOnly: true });
		await child.session.bindExtensions({ mode: "rpc" });
		await waitForSummary(child);
		releaseHost.resolve();
		await settle();

		assert.equal(presentation.getPendingResponseCount(), 1);
		const reopened = await SessionManager.open(manager.getSessionFile()!);
		assert.equal(
			reopened.getBranch().some((entry) => entry.id === newest),
			true,
		);
		assert.equal(reopened.getEntries().filter((entry) => entry.type === "session_summary").length, 1);
	});

	it.each([false, true])(
		"backfills after deferred RPC startup cancels an opening request (stale: %s)",
		async (stale) => {
			const directory = await createHarness();
			harnesses.push(directory);
			const resourceLoader = new DefaultResourceLoader({
				cwd: directory.tempDir,
				agentDir: directory.tempDir,
				builtinPackagePaths: [],
				noExtensions: true,
				noBuiltinExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await resourceLoader.reload();
			const harness = await createHarness({ resourceLoader });
			harnesses.push(harness);
			harness.session.agent.streamFunction = getApiProvider(harness.faux.api)!.streamSimple;
			if (stale) {
				const anchor = await harness.sessionManager.appendMessage({
					role: "user",
					content: "earlier",
					timestamp: 0,
				});
				await harness.sessionManager.appendSessionSummary("Old summary", anchor);
			}
			for (let turn = 0; turn < 2; turn++) {
				await harness.sessionManager.appendMessage({ role: "user", content: "restore work", timestamp: turn + 1 });
				await harness.sessionManager.appendMessage(fauxAssistantMessage("response"));
			}
			const started = Promise.withResolvers<void>();
			harness.setResponses([
				async (_context, options) => {
					started.resolve();
					await new Promise<void>((resolve) =>
						options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
					);
					return fauxAssistantMessage("Cancelled opening summary");
				},
				fauxAssistantMessage("Startup summary"),
			]);
			await harness.session.bindExtensions({ mode: "rpc" });
			await started.promise;
			const runtime = new AgentSessionRuntime(
				harness.session,
				{
					cwd: harness.tempDir,
					agentDir: harness.tempDir,
					modelRuntime: harness.session.modelRuntime,
					settingsManager: harness.settingsManager,
					resourceLoader,
					diagnostics: [],
				},
				async () => {
					throw new Error("unused runtime factory");
				},
			);
			const binding = new RpcSessionBinding({
				runtimeHost: runtime,
				output: () => {},
				pendingExtensionRequests: new Map(),
				requestShutdown: () => {},
			});
			await binding.loadDeferredResources();
			assert.equal((await waitForSummary(harness, stale ? 2 : 1)).summary, "Startup summary");
		},
	);

	it("refreshes a stale summary when a session is resumed", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const anchor = await harness.sessionManager.appendMessage({
			role: "user",
			content: "earlier work",
			timestamp: 1,
		});
		await harness.sessionManager.appendSessionSummary("Old summary", anchor);
		for (let turn = 0; turn < 2; turn++) {
			await harness.sessionManager.appendMessage({ role: "user", content: "new work", timestamp: turn + 2 });
			await harness.sessionManager.appendMessage(fauxAssistantMessage("done"));
		}
		harness.setResponses([fauxAssistantMessage("Refreshed summary")]);

		await harness.session.bindExtensions({ mode: "tui" });
		await waitForSummary(harness, 2);

		assert.deepEqual(
			summaryEntries(harness).map((entry) => entry.summary),
			["Old summary", "Refreshed summary"],
		);
	});

	it("does not regenerate a current summary on open or repeated binding", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		for (let turn = 0; turn < 2; turn++) {
			await harness.sessionManager.appendMessage({ role: "user", content: "work", timestamp: turn });
			await harness.sessionManager.appendMessage(fauxAssistantMessage("done"));
		}
		const anchor = harness.sessionManager.getLeafId()!;
		await harness.sessionManager.appendSessionSummary("Current summary", anchor);
		harness.setResponses([fauxAssistantMessage("Unwanted summary")]);

		await harness.session.bindExtensions({ mode: "tui" });
		await harness.session.bindExtensions({ mode: "tui" });
		await settle();

		assert.equal(harness.getPendingResponseCount(), 1);
		assert.equal(summaryEntries(harness).length, 1);
	});

	it.each(["print", "json"] as const)("does not backfill when opened in %s mode", async (mode) => {
		const harness = await createHarness();
		harnesses.push(harness);
		for (let turn = 0; turn < 2; turn++) {
			await harness.sessionManager.appendMessage({ role: "user", content: "work", timestamp: turn });
			await harness.sessionManager.appendMessage(fauxAssistantMessage("done"));
		}
		harness.setResponses([fauxAssistantMessage("Unwanted summary")]);

		await harness.session.bindExtensions({ mode });
		await settle();

		assert.equal(harness.getPendingResponseCount(), 1);
		assert.equal(summaryEntries(harness).length, 0);
	});

	it("does not wait for an uncooperative backfill provider on quit or persist its late result", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		for (let turn = 0; turn < 2; turn++) {
			await harness.sessionManager.appendMessage({ role: "user", content: "work", timestamp: turn });
			await harness.sessionManager.appendMessage(fauxAssistantMessage("done"));
		}
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		harness.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("Late summary");
			},
		]);
		await harness.session.bindExtensions({ mode: "tui" });
		await started.promise;
		const disposal = harness.session.dispose();
		const DISPOSAL_DEADLINE_MS = 1_000;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			assert.equal(
				await Promise.race([
					disposal.then(() => true),
					new Promise<boolean>((resolve) => {
						timer = setTimeout(() => resolve(false), DISPOSAL_DEADLINE_MS);
					}),
				]),
				true,
			);
		} finally {
			clearTimeout(timer);
			release.resolve();
			await disposal;
		}
		await settle();
		assert.equal(summaryEntries(harness).length, 0);
	});

	it("appends a summary anchored to the last conversation message", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([
			fauxAssistantMessage("first turn"),
			fauxAssistantMessage("second turn"),
			fauxAssistantMessage("Wiring resume summaries into the session picker"),
		]);

		await runTwoTurns(harness);
		const summary = await waitForSummary(harness);

		expect(summary.summary).toBe("Wiring resume summaries into the session picker");

		// The anchor must be the newest user/assistant message entry, never the leaf.
		const conversation = harness.sessionManager
			.getEntries()
			.filter((e) => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant"));
		expect(summary.summarizedThroughId).toBe(conversation[conversation.length - 1]?.id);
	});

	it("does not regenerate while the conversation has not moved on", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([
			fauxAssistantMessage("first turn"),
			fauxAssistantMessage("second turn"),
			fauxAssistantMessage("a summary"),
		]);

		await runTwoTurns(harness);
		await waitForSummary(harness);
		expect(harness.getPendingResponseCount()).toBe(0);

		// A second idle with no new messages must not spend another request.
		await harness.session._maybeGenerateSessionSummary();
		await settle();

		expect(summaryEntries(harness)).toHaveLength(1);
	});

	it("does not persist a summary once tree navigation has left the branch", async () => {
		// A branch_summary is not a conversation message, and navigating to an existing assistant
		// message leaves the last message id unchanged, so the anchor check alone cannot catch this.
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([
			fauxAssistantMessage("first turn"),
			fauxAssistantMessage("second turn"),
			fauxAssistantMessage("a summary of the abandoned branch"),
		]);

		const requestStarted = Promise.withResolvers<void>();
		const releaseRequest = Promise.withResolvers<void>();
		harness.setResponses([
			fauxAssistantMessage("first turn"),
			fauxAssistantMessage("second turn"),
			// Hold the summary request open so the navigation lands while it is in flight.
			async () => {
				requestStarted.resolve();
				await releaseRequest.promise;
				return fauxAssistantMessage("a summary of the abandoned branch");
			},
		]);

		await runTwoTurns(harness);
		await requestStarted.promise;

		// Push the leaf past the last assistant with a non-message entry, so navigating back to
		// that message moves the branch while leaving the anchor untouched.
		await harness.session.setSessionName("pinned");
		const assistants = harness.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "message" && entry.message.role === "assistant");
		await harness.session.navigateTree(assistants[assistants.length - 1]!.id);

		releaseRequest.resolve();
		await settle();

		expect(summaryEntries(harness)).toHaveLength(0);
	});

	it("regenerates after a branch summary retires the persisted summary", async () => {
		// A branch_summary retires the stored summary without moving the last conversation message
		// id, so the in-memory anchor cache alone would skip regeneration forever. Cancellation
		// (which every branch/navigation path performs) must drop the cache so the next idle
		// consults the retirement-aware persisted lookup and spends a fresh request.
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([
			fauxAssistantMessage("first turn"),
			fauxAssistantMessage("second turn"),
			fauxAssistantMessage("summary before retirement"),
			fauxAssistantMessage("summary after retirement"),
		]);

		await runTwoTurns(harness);
		const first = await waitForSummary(harness);
		expect(first.summary).toBe("summary before retirement");

		// Retire it the way branchWithSummary() does: a branch_summary lands on the file and the
		// session cancels any summary work, exactly as the branch and navigation paths do.
		const assistants = harness.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "message" && entry.message.role === "assistant");
		await harness.sessionManager.branchWithSummary(assistants[assistants.length - 1]!.id, "the branch was abandoned");
		harness.session.abortSessionSummary();

		await harness.session._maybeGenerateSessionSummary();
		await settle();

		const summaries = summaryEntries(harness);
		expect(summaries).toHaveLength(2);
		expect(summaries[summaries.length - 1]!.summary).toBe("summary after retirement");
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("generates nothing when the setting is disabled", async () => {
		const harness = await createHarness({ settings: { sessionSummary: { enabled: false } } });
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([fauxAssistantMessage("first turn"), fauxAssistantMessage("second turn")]);

		await runTwoTurns(harness);
		await settle();

		expect(summaryEntries(harness)).toHaveLength(0);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("swallows a credential failure instead of rejecting", async () => {
		// Regression: _getRequiredRequestAuth throws outright when no key is configured, and the
		// caller is `void this._maybeGenerateSessionSummary()`. An escaping rejection became an
		// unhandled rejection that took down a CLI child mid-run.
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });

		// Build a branch directly: without credentials the session cannot run real turns.
		await harness.sessionManager.appendMessage({ role: "user", content: "add resume summaries", timestamp: 1 });
		await harness.sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "done" }],
			timestamp: 2,
			stopReason: "stop",
			provider: "faux",
			model: "faux",
			api: "anthropic-messages",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
		});
		await harness.sessionManager.appendMessage({ role: "user", content: "and the picker", timestamp: 3 });
		await harness.sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "done again" }],
			timestamp: 4,
			stopReason: "stop",
			provider: "faux",
			model: "faux",
			api: "anthropic-messages",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
		});

		await expect(harness.session._maybeGenerateSessionSummary()).resolves.toBeUndefined();
		expect(summaryEntries(harness)).toHaveLength(0);
	});

	it("generates nothing in non-interactive modes", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		// No bindExtensions call: the session stays in its default "print" mode.
		harness.setResponses([fauxAssistantMessage("first turn"), fauxAssistantMessage("second turn")]);

		await runTwoTurns(harness);
		await settle();

		expect(summaryEntries(harness)).toHaveLength(0);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("generates nothing for an unsaved session (#4726)", async () => {
		const harness = await createSuiteHarness();
		harnesses.push(harness);
		assert.equal(harness.sessionManager.isPersisted(), false);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([
			fauxAssistantMessage("first turn"),
			fauxAssistantMessage("second turn"),
			fauxAssistantMessage("Unwanted summary"),
		]);

		await runTwoTurns(harness);
		await settle();

		assert.equal(summaryEntries(harness).length, 0);
		assert.equal(harness.getPendingResponseCount(), 1, "the summary response is never requested");
	});

	it("announces the saved summary so session stats can include its usage (#4726)", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([
			fauxAssistantMessage("first turn"),
			fauxAssistantMessage("second turn"),
			fauxAssistantMessage("Summary with usage"),
		]);

		await runTwoTurns(harness);
		const summary = await waitForSummary(harness);

		const announced = harness.eventsOfType("entry_appended").map((event) => event.entry);
		assert.deepEqual(
			announced.filter((entry) => entry.type === "session_summary"),
			[summary],
		);
		assert.ok((summary.usage?.input ?? 0) > 0, "the summary records its usage");
	});

	it("does not persist a summary once the conversation has outrun it", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([
			fauxAssistantMessage("first turn"),
			fauxAssistantMessage("second turn"),
			fauxAssistantMessage("third turn"),
		]);

		await runTwoTurns(harness);
		// Start a summary, then land another turn before it can be persisted.
		const pending = harness.session._maybeGenerateSessionSummary();
		await harness.session.prompt("and one more thing");
		await pending;
		await settle();

		for (const entry of summaryEntries(harness)) {
			const conversation = harness.sessionManager
				.getEntries()
				.filter((e) => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant"));
			expect(entry.summarizedThroughId).toBe(conversation[conversation.length - 1]?.id);
		}
	});

	it("still generates when the launch happens while the agent reports streaming", async () => {
		// `agent_end` fires with isStreaming still true, and the flag survives the whole microtask
		// queue — it only clears a macrotask later. Generation used to depend on _checkCompaction
		// happening to cross that boundary before the guard was read: true in this harness, false
		// in the real TUI, where the feature silently produced nothing and nothing retried it.
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([
			fauxAssistantMessage("first turn"),
			fauxAssistantMessage("second turn"),
			fauxAssistantMessage("a summary generated after idle"),
		]);

		const launches: Promise<void>[] = [];
		let streamingAtLaunch = false;
		harness.session.agent.subscribe((event: AgentEvent) => {
			if (event.type !== "agent_end") return;
			if (harness.session.isStreaming) streamingAtLaunch = true;
			launches.push(harness.session._maybeGenerateSessionSummary());
		});

		await runTwoTurns(harness);
		await Promise.all(launches);

		// Guards the regression itself: if this ever goes false the test has stopped reproducing
		// the condition and would pass for the wrong reason.
		expect(streamingAtLaunch).toBe(true);

		const summary = await waitForSummary(harness);
		expect(summary.summary).toBe("a summary generated after idle");
	});

	it("runs no summary work once the session has been disposed", async () => {
		// Work queued before the AbortController exists cannot be reached by abortSessionSummary(),
		// so disposal has to be recorded as state and re-checked at every async boundary.
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		const requestStarted = Promise.withResolvers<void>();
		const releaseRequest = Promise.withResolvers<void>();
		harness.setResponses([
			fauxAssistantMessage("first turn"),
			fauxAssistantMessage("second turn"),
			// Turn 2's own launch reaches the provider before dispose() lands, and is cancelled
			// mid-request. Budgeting it keeps the response below as the one thing the disposal
			// guard has to protect. The gate makes "reaches the provider first" a fact rather
			// than a race: without it, a fast dispose() cancels the launch before it spends a
			// response and the pending count depends on scheduler timing.
			async () => {
				requestStarted.resolve();
				await releaseRequest.promise;
				return fauxAssistantMessage("cancelled by disposal");
			},
			fauxAssistantMessage("must never be requested"),
		]);

		await runTwoTurns(harness);
		// Turn 2's fire-and-forget launch is now provably in flight.
		await requestStarted.promise;

		harness.session.dispose();
		releaseRequest.resolve();
		// Release the launch that was queued before disposal.
		await harness.session._maybeGenerateSessionSummary();
		await settle();

		expect(summaryEntries(harness)).toHaveLength(0);
		// The third response is still unconsumed, so the provider was never contacted.
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it("does not persist a summary when disposal lands mid-request", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });

		const requestStarted = Promise.withResolvers<void>();
		const releaseRequest = Promise.withResolvers<void>();
		harness.setResponses([
			fauxAssistantMessage("first turn"),
			fauxAssistantMessage("second turn"),
			async () => {
				requestStarted.resolve();
				await releaseRequest.promise;
				return fauxAssistantMessage("summary for a disposed session");
			},
		]);

		await runTwoTurns(harness);
		const pending = harness.session._maybeGenerateSessionSummary();
		await requestStarted.promise;

		harness.session.dispose();
		releaseRequest.resolve();
		await pending;
		await settle();

		expect(summaryEntries(harness)).toHaveLength(0);
	});

	it("collapses concurrent launches into a single request", async () => {
		// The token is claimed before waitForIdle(), so two launches can now be parked at once —
		// a state that could not exist when the claim happened after the guards.
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([
			fauxAssistantMessage("first turn"),
			fauxAssistantMessage("second turn"),
			fauxAssistantMessage("the only summary"),
		]);

		await runTwoTurns(harness);
		await Promise.all([
			harness.session._maybeGenerateSessionSummary(),
			harness.session._maybeGenerateSessionSummary(),
		]);
		await settle();

		expect(summaryEntries(harness)).toHaveLength(1);
		// One summary response consumed, not two.
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("lets a new prompt supersede a launch that is still parked", async () => {
		// A parked launch holds no AbortController, so abortSessionSummary() has to bump the token
		// to reach it. Without that, prompt() cancels nothing and the stale launch runs anyway.
		// Issue #3085 / #3087: the request-auth deadline deepens _getRequiredRequestAuth, so turn 2's
		// fire-and-forget launch can still be resolving credentials when runTwoTurns() returns.
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		const requestStarted = Promise.withResolvers<void>();
		const releaseRequest = Promise.withResolvers<void>();
		harness.setResponses([
			fauxAssistantMessage("first turn"),
			fauxAssistantMessage("second turn"),
			// Turn 2's own launch must be in flight when the next prompt arrives, so it spends a
			// request that prompt() then cancels. The parked launch under test spends none. The
			// gate makes "reached the provider" a fact rather than a race: whether the launch
			// has crossed request-auth resolution by the time runTwoTurns() resolves depends on
			// the microtask depth of that path, and a deeper path leaves the launch to be
			// cancelled before it spends anything, which shifts every later response by one.
			async () => {
				requestStarted.resolve();
				await releaseRequest.promise;
				return fauxAssistantMessage("summary the next prompt cancels");
			},
			fauxAssistantMessage("third turn"),
			fauxAssistantMessage("the surviving summary"),
		]);

		await runTwoTurns(harness);
		// Turn 2's fire-and-forget launch is now provably in flight.
		await requestStarted.promise;
		const parked = harness.session._maybeGenerateSessionSummary();
		// Without template expansion the prompt reaches abortSessionSummary() with no await before it, so the launch above
		// is still parked on waitForIdle() when the token moves, instead of having already joined turn 2's request.
		await harness.session.prompt("and one more thing", { expandPromptTemplates: false });
		releaseRequest.resolve();
		await parked;

		// Turn 3's own launch is fire-and-forget too: wait for the summary it stores rather than for a fixed time, which
		// a slow runner can outlast. Then exactly one summary, and exactly five provider calls (three turns, turn 2's
		// cancelled summary and turn 3's): the parked launch never spent a request of its own. An empty response queue
		// alone would not show that, since a call made after the queue ran out still counts.
		const surviving = await waitForSummary(harness);
		expect(surviving.summary).toBe("the surviving summary");
		await settle();
		expect(summaryEntries(harness)).toHaveLength(1);
		expect(harness.getPendingResponseCount()).toBe(0);
		expect(harness.faux.state.callCount).toBe(5);
	});

	it("never escapes as an unhandled rejection", async () => {
		// Production calls this as `void this._maybeGenerateSessionSummary()`, so anything that
		// throws — including the guards ahead of the first await — surfaces as an unhandled
		// rejection rather than a caught error. One of those took down a CLI child mid-run.
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown): void => {
			rejections.push(reason);
		};
		process.on("unhandledRejection", onRejection);
		try {
			const harness = await createHarness({ withConfiguredAuth: false });
			harnesses.push(harness);
			await harness.session.bindExtensions({ mode: "tui" });

			await harness.sessionManager.appendMessage({ role: "user", content: "add resume summaries", timestamp: 1 });
			await harness.sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "done" }],
				timestamp: 2,
				stopReason: "stop",
				provider: "faux",
				model: "faux",
				api: "anthropic-messages",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
			});
			await harness.sessionManager.appendMessage({ role: "user", content: "and the picker", timestamp: 3 });
			await harness.sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "done again" }],
				timestamp: 4,
				stopReason: "stop",
				provider: "faux",
				model: "faux",
				api: "anthropic-messages",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
			});

			// Deliberately not awaited: this is the production call shape.
			void harness.session._maybeGenerateSessionSummary();
			await settle();

			expect(rejections).toEqual([]);
			expect(summaryEntries(harness)).toHaveLength(0);
		} finally {
			process.off("unhandledRejection", onRejection);
		}
	});
});
