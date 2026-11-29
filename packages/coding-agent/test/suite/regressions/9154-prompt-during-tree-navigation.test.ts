import assert from "node:assert/strict";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, describe, it, vi } from "vitest";
import type { AgentSessionInternalSurface } from "../../../src/core/agent-session-methods.js";
import { SessionManager } from "../../../src/core/session-manager.js";
import { openNodeSqliteDatabase } from "../../../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../../../src/core/storage/session/sql-session-store.js";
import { assistantMsg, userMsg } from "../../utilities.js";
import { createHarness, getMessageText, getUserTexts, type Harness } from "../harness.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function seedHistory(harness: Harness): Promise<string> {
	await harness.sessionManager.appendMessage(userMsg("first prompt"));
	const targetId = await harness.sessionManager.appendMessage(assistantMsg("first response"));
	await harness.sessionManager.appendMessage(userMsg("second prompt"));
	await harness.sessionManager.appendMessage(assistantMsg("second response"));
	harness.session.refreshContext();
	return targetId;
}

describe("pi #9154: prompt during tree navigation", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	// The inverse order also loses the completed prompt when navigation rebuilds the context.
	it.each(["input", "before_agent_start"] as const)("rejects navigation during an awaited %s hook", async (hook) => {
		const promptStarted = deferred();
		const promptReleased = deferred();
		const treeStarted = deferred();
		const treeReleased = deferred();
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					const pause = async () => {
						promptStarted.resolve();
						await promptReleased.promise;
					};
					if (hook === "input") atomic.on("input", pause);
					else atomic.on("before_agent_start", pause);
					atomic.on("session_before_tree", async () => {
						treeStarted.resolve();
						await treeReleased.promise;
					});
				},
			],
		});
		harnesses.push(harness);
		const targetId = await seedHistory(harness);
		harness.setResponses([fauxAssistantMessage("response to racing prompt")]);
		const prompt = harness.session.prompt("racing prompt", { source: "rpc" });
		await promptStarted.promise;
		const navigation = harness.session.navigateTree(targetId).then(
			() => undefined,
			(error: unknown) => error,
		);
		await Promise.race([treeStarted.promise, navigation]);
		try {
			promptReleased.resolve();
			await prompt;
		} finally {
			promptReleased.resolve();
			treeReleased.resolve();
		}
		const navigationError = await navigation;
		assert.ok(navigationError instanceof Error);
		assert.equal(
			navigationError.message,
			"Wait for the current response to finish before navigating the session tree.",
		);
		assert.ok(getUserTexts(harness).includes("racing prompt"));
		assert.ok(harness.session.messages.map(getMessageText).includes("response to racing prompt"));
		assert.equal((await harness.session.navigateTree(targetId)).cancelled, false);
	});

	it.each(["handled", "rejected"] as const)(
		"allows navigation after a prompt is %s during preflight",
		async (outcome) => {
			const harness = await createHarness({
				withConfiguredAuth: outcome !== "rejected",
				extensionFactories: [
					(atomic) => {
						if (outcome === "handled") atomic.on("input", async () => ({ action: "handled" }));
					},
				],
			});
			harnesses.push(harness);
			const targetId = await seedHistory(harness);
			const prompt = harness.session.prompt("not sent to the model");
			if (outcome === "handled") await prompt;
			else await assert.rejects(prompt, /No API key/);
			assert.equal((await harness.session.navigateTree(targetId)).cancelled, false);
		},
	);

	it("keeps navigation blocked when another prompt finishes preflight first", async () => {
		const started = deferred();
		const released = deferred();
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("input", async (event) => {
						if (event.text === "waiting prompt") {
							started.resolve();
							await released.promise;
						}
						return { action: "handled" };
					});
				},
			],
		});
		harnesses.push(harness);
		const targetId = await seedHistory(harness);
		const waiting = harness.session.prompt("waiting prompt");
		await started.promise;
		try {
			await harness.session.prompt("handled immediately");
			await assert.rejects(
				harness.session.navigateTree(targetId),
				/Wait for the current response to finish before navigating the session tree\./,
			);
		} finally {
			released.resolve();
			await waiting;
		}
		assert.equal((await harness.session.navigateTree(targetId)).cancelled, false);
	});

	it.each(["completed prompt", "extension command"] as const)(
		"keeps navigation blocked during a prompt's preflight after an earlier %s",
		async (earlier) => {
			const started = deferred();
			const released = deferred();
			const harness = await createHarness({
				extensionFactories: [
					(atomic) => {
						atomic.registerCommand("noop", { handler: async () => {} });
						atomic.on("input", async (event) => {
							if (event.text !== "waiting prompt") return { action: "continue" };
							started.resolve();
							await released.promise;
							return { action: "handled" };
						});
					},
				],
			});
			harnesses.push(harness);
			const targetId = await seedHistory(harness);
			harness.setResponses([fauxAssistantMessage("earlier response")]);
			await harness.session.prompt(earlier === "completed prompt" ? "earlier prompt" : "/noop");
			const waiting = harness.session.prompt("waiting prompt");
			await started.promise;
			try {
				await assert.rejects(
					harness.session.navigateTree(targetId),
					/Wait for the current response to finish before navigating the session tree\./,
				);
			} finally {
				released.resolve();
				await waiting;
			}
			assert.equal((await harness.session.navigateTree(targetId)).cancelled, false);
		},
	);

	it("runs a prompt on the selected branch even when navigation has to load it from storage (#5594)", async () => {
		const database = await openNodeSqliteDatabase(":memory:");
		const store = await SqlSessionStore.open(database);
		const reading = deferred();
		const releaseRead = deferred();
		let harness: Harness | undefined;
		try {
			const original = await SessionManager.create(store, process.cwd());
			const shared = await original.appendMessage(userMsg("shared prompt"));
			const targetId = await original.appendMessage(assistantMsg("selected answer"));
			await original.recordBranch(shared);
			await original.appendMessage(assistantMsg("abandoned answer"));
			const manager = await SessionManager.open(store, original.getSessionId(), undefined, { history: "tail" });
			assert.equal(manager.getEntry(targetId), undefined, "the selected entry must be loaded from storage");
			harness = await createHarness({ sessionManager: manager });
			harness.setResponses([fauxAssistantMessage("answer to the new prompt")]);

			const findEntrySeq = store.findEntrySeq.bind(store);
			vi.spyOn(store, "findEntrySeq").mockImplementation(async (id, entryId) => {
				if (entryId === targetId) {
					reading.resolve();
					await releaseRead.promise;
				}
				return findEntrySeq(id, entryId);
			});
			const navigation = harness.session.navigateTree(targetId);
			await Promise.race([reading.promise, navigation.then(() => assert.fail("navigation never read storage"))]);
			const held = deferred();
			const prompt = harness.session.prompt("new prompt", {
				source: "rpc",
				preflightResult: (ok, disposition) => {
					if (ok && disposition === "queued") held.resolve();
				},
			});
			try {
				// Once admitted behind navigation, the prompt needs the read to finish. Otherwise let the turn
				// finish on the wrong branch before releasing the read, so the lost turn is deterministic.
				await Promise.race([held.promise, prompt]);
			} finally {
				releaseRead.resolve();
				await Promise.allSettled([navigation, prompt]);
			}
			assert.equal((await navigation).cancelled, false);
			await prompt;
			assert.deepEqual(getUserTexts(harness), ["shared prompt", "new prompt"]);
			assert.equal(harness.session.getLastAssistantText(), "answer to the new prompt");
		} finally {
			releaseRead.resolve();
			await harness?.cleanup();
			await store.close();
			await database.close();
		}
	});

	it("allows a prompt from session_tree after the selected context is installed", async () => {
		const errors: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("session_tree", async () => {
						await harness.session.sendUserMessage("continue on the selected branch");
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({ onError: (error) => errors.push(error.error) });
		const targetId = await seedHistory(harness);
		harness.setResponses([fauxAssistantMessage("continued")]);
		await harness.session.navigateTree(targetId);
		assert.deepEqual(errors, []);
		assert.deepEqual(getUserTexts(harness), ["first prompt", "continue on the selected branch"]);
		assert.equal(harness.session.getLastAssistantText(), "continued");
	});

	it("runs waiting prompts in order before a prompt sent by a branch-change handler (#5594)", async () => {
		const preparing = deferred();
		const releaseTree = deferred();
		const handling = deferred();
		const errors: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("session_before_tree", async () => {
						preparing.resolve();
						await releaseTree.promise;
					});
					atomic.on("session_tree", async () => {
						handling.resolve();
						await harness.session.sendUserMessage("extension prompt");
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({ onError: (error) => errors.push(error.error) });
		const targetId = await seedHistory(harness);
		harness.setResponses(
			["first answer", "second answer", "extension answer"].map((text) => fauxAssistantMessage(text)),
		);
		const navigation = harness.session.navigateTree(targetId);
		await Promise.race([preparing.promise, navigation.then(() => assert.fail("navigation skipped preparation"))]);
		const accepted: string[] = [];
		const prompts = ["first waiting prompt", "second waiting prompt"].map((text) =>
			harness.session.prompt(text, {
				source: "rpc",
				expandPromptTemplates: false,
				preflightResult: (ok, disposition) => {
					if (ok && disposition === "queued") accepted.push(text);
				},
			}),
		);
		let finished = false;
		const completed = Promise.allSettled([navigation, ...prompts]).then(() => {
			finished = true;
		});
		try {
			assert.deepEqual(accepted, ["first waiting prompt", "second waiting prompt"]);
			releaseTree.resolve();
			await Promise.race([handling.promise, completed.then(() => assert.fail("navigation skipped the handler"))]);
			await vi.waitFor(() =>
				assert.equal(finished, true, "the waiting prompts and branch-change handler must settle"),
			);
			assert.equal((await navigation).cancelled, false);
			await Promise.all(prompts);
			assert.deepEqual(errors, []);
			assert.deepEqual(getUserTexts(harness), [
				"first prompt",
				"first waiting prompt",
				"second waiting prompt",
				"extension prompt",
			]);
		} finally {
			releaseTree.resolve();
			harness.session.clearQueue();
			await completed;
		}
	});

	it("does not clear a new navigation started from session_tree", async () => {
		const started = deferred();
		const released = deferred();
		let nextTargetId = "";
		let continuation: Promise<unknown> | undefined;
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("session_before_tree", async (event) => {
						if (event.preparation.targetId === nextTargetId) {
							started.resolve();
							await released.promise;
						}
					});
					atomic.on("session_tree", () => {
						continuation ??= harness.session.navigateTree(nextTargetId).then(
							() => undefined,
							(error: unknown) => error,
						);
					});
				},
			],
		});
		harnesses.push(harness);
		const targetId = await seedHistory(harness);
		nextTargetId = harness.sessionManager.getLeafId()!;
		try {
			await harness.session.navigateTree(targetId);
			assert.notEqual(continuation, undefined);
			await Promise.race([started.promise, continuation]);
			assert.equal(harness.session.isCompacting, true);
			assert.equal(harness.session.compactionReason, "branchSummary");
		} finally {
			released.resolve();
			await continuation;
		}
		assert.equal(await continuation, undefined);
		assert.equal(harness.sessionManager.getLeafId(), nextTargetId);
		assert.equal(harness.session.isCompacting, false);
		assert.equal(harness.session.compactionReason, undefined);
	});

	it("settles its compaction state when an extension cancels the navigation", async () => {
		const reasonsDuringNavigation: Array<string | undefined> = [];
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("session_before_tree", async () => {
						reasonsDuringNavigation.push(harness.session.compactionReason);
						return { cancel: true };
					});
				},
			],
		});
		harnesses.push(harness);
		const targetId = await seedHistory(harness);
		assert.equal((await harness.session.navigateTree(targetId)).cancelled, true);
		assert.deepEqual(reasonsDuringNavigation, ["branchSummary"]);
		assert.equal(harness.session.isCompacting, false);
		assert.equal(harness.session.compactionReason, undefined);
	});

	it.each(["extension", "Escape"] as const)(
		"a branch change cancelled by %s lets the waiting prompt run on the original branch (#5594)",
		async (cancelledBy) => {
			const preparing = deferred();
			const releaseTree = deferred();
			const harness = await createHarness({
				extensionFactories: [
					(atomic) => {
						atomic.on("session_before_tree", async () => {
							preparing.resolve();
							await releaseTree.promise;
							return cancelledBy === "extension"
								? { cancel: true }
								: { summary: { summary: "A summary returned after Escape" } };
						});
					},
				],
			});
			harnesses.push(harness);
			const targetId = await seedHistory(harness);
			harness.setResponses([fauxAssistantMessage("answered on the original branch")]);
			const navigation = harness.session.navigateTree(targetId, { summarize: true });
			let prompt: Promise<void> | undefined;
			try {
				await Promise.race([
					preparing.promise,
					navigation.then(() => assert.fail("navigation skipped preparation")),
				]);
				let queued = false;
				prompt = harness.session.prompt("waiting prompt", {
					source: "rpc",
					expandPromptTemplates: false,
					preflightResult: (ok, disposition) => {
						queued = ok && disposition === "queued";
					},
				});
				assert.equal(queued, true);
				// The interactive Escape handler invokes this same operation.
				if (cancelledBy === "Escape") harness.session.abortBranchSummary();
				releaseTree.resolve();
				const result = await navigation;
				await prompt;
				assert.equal(result.cancelled, true);
				assert.equal(result.aborted === true, cancelledBy === "Escape");
				assert.deepEqual(getUserTexts(harness), ["first prompt", "second prompt", "waiting prompt"]);
				assert.equal(harness.session.getLastAssistantText(), "answered on the original branch");
			} finally {
				releaseTree.resolve();
				await Promise.allSettled([navigation, prompt]);
			}
		},
	);

	it("leaves a compaction reason set by another operation alone", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const targetId = await seedHistory(harness);
		(harness.session as AgentSessionInternalSurface)._compactionReason = "threshold";
		assert.equal((await harness.session.navigateTree(targetId)).cancelled, false);
		assert.equal(harness.session.compactionReason, "threshold");
	});

	it.each(["command", "agent_settled"] as const)("allows navigation from an extension %s", async (event) => {
		let targetId = "";
		let navigated = false;
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					const navigate = async () => {
						await harness.session.navigateTree(targetId);
						navigated = true;
					};
					if (event === "command") atomic.registerCommand("rewind", { handler: navigate });
					else atomic.on("agent_settled", navigate);
				},
			],
		});
		harnesses.push(harness);
		targetId = await seedHistory(harness);
		harness.setResponses([fauxAssistantMessage("done")]);
		await harness.session.prompt(event === "command" ? "/rewind" : "finish then rewind");
		assert.equal(navigated, true);
		assert.equal(harness.sessionManager.getLeafId(), targetId);
	});
});
