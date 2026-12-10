import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentTool } from "@bastani/atomic-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { describe, expect, test, vi } from "vitest";
import {
	keepCallsOwnUntil,
	resolveToolConcurrency,
	scheduleToolExecution,
	ToolExecutionScheduler,
} from "../src/core/tools/tool-concurrency.ts";
import { createHarness } from "./suite/harness.js";

function deferred() {
	return Promise.withResolvers<void>();
}

describe("tool execution scheduler", () => {
	test("shared calls overlap and an exclusive call waits for every earlier call", async () => {
		const scheduler = new ToolExecutionScheduler();
		const log: string[] = [];
		const slow = deferred();
		const fast = deferred();
		const first = scheduler.schedule("shared", async () => {
			log.push("slow:start");
			await slow.promise;
			log.push("slow:end");
		});
		const second = scheduler.schedule("shared", async () => {
			log.push("fast:start");
			await fast.promise;
			log.push("fast:end");
		});
		const exclusive = scheduler.schedule("exclusive", async () => {
			log.push("exclusive");
		});
		const after = scheduler.schedule("shared", async () => {
			log.push("after");
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(log).toEqual(["slow:start", "fast:start"]);
		fast.resolve();
		await second;
		expect(log).toEqual(["slow:start", "fast:start", "fast:end"]);
		slow.resolve();
		await Promise.all([first, exclusive, after]);
		expect(log).toEqual(["slow:start", "fast:start", "fast:end", "slow:end", "exclusive", "after"]);
	});

	test("an unblocked call starts synchronously so its abort listener is attached at once", () => {
		const scheduler = new ToolExecutionScheduler();
		const started: string[] = [];
		void scheduler.schedule("exclusive", async () => {
			started.push("exclusive");
		});
		expect(started).toEqual(["exclusive"]);
		void scheduler.schedule("shared", async () => {
			started.push("blocked");
		});
		expect(started).toEqual(["exclusive"]);
	});

	test("a failed exclusive call still releases later calls", async () => {
		const scheduler = new ToolExecutionScheduler();
		const failed = scheduler.schedule("exclusive", async () => {
			throw new Error("boom");
		});
		const later = scheduler.schedule("shared", async () => "ran");
		await expect(failed).rejects.toThrow("boom");
		await expect(later).resolves.toBe("ran");
	});

	test("nested exclusive work completes under its parent lock without admitting independent calls", async () => {
		const scheduler = new ToolExecutionScheduler();
		const enterNested = deferred();
		const releaseParent = deferred();
		const log: string[] = [];
		const parent = scheduler.schedule("exclusive", async () => {
			await enterNested.promise;
			await scheduler.schedule("exclusive", async () => {
				log.push("nested");
			});
			await releaseParent.promise;
		});
		const independent = scheduler.schedule("exclusive", async () => {
			log.push("independent");
		});
		enterNested.resolve();
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(log).toEqual(["nested"]);
		releaseParent.resolve();
		await Promise.all([parent, independent]);
		expect(log).toEqual(["nested", "independent"]);
	});

	test("shared parent rejects nested exclusive mutation and still releases independent work", async () => {
		const scheduler = new ToolExecutionScheduler();
		const calls: string[] = [];
		const parent = scheduler.schedule("shared", async () => {
			await expect(
				scheduler.schedule("exclusive", async () => {
					calls.push("mutation");
				}),
			).rejects.toThrow("concurrency: 'exclusive'");
			await scheduler.schedule("shared", async () => {
				calls.push("nested read");
			});
		});
		const independent = scheduler.schedule("exclusive", async () => {
			calls.push("independent");
		});
		await Promise.all([parent, independent]);
		expect(calls).toEqual(["nested read", "independent"]);
	});
	test("exclusive nested siblings retain ordering inside the parent lock", async () => {
		const scheduler = new ToolExecutionScheduler();
		const release = deferred();
		const calls: string[] = [];
		const parent = scheduler.schedule("exclusive", async () => {
			const first = scheduler.schedule("shared", async () => {
				calls.push("read:start");
				await release.promise;
				calls.push("read:end");
			});
			const second = scheduler.schedule("exclusive", async () => {
				calls.push("mutation");
			});
			await Promise.all([first, second]);
		});
		await Promise.resolve();
		expect(calls).toEqual(["read:start"]);
		release.resolve();
		await parent;
		expect(calls).toEqual(["read:start", "read:end", "mutation"]);
	});

	test.each(["shared", "exclusive"] as const)(
		"cancelled %s tool rejects before invocation and releases later calls",
		async (mode) => {
			const scheduler = new ToolExecutionScheduler();
			const release = deferred();
			const cancel = new AbortController();
			const calls: string[] = [];
			const tool = scheduleToolExecution(
				{
					name: "probe",
					label: "Probe",
					description: "local ordering fixture",
					parameters: Type.Object({ id: Type.String() }),
					concurrency: mode,
					execute: async (_id, args) => {
						const { id } = args as { id: string };
						calls.push(id);
						return { content: [{ type: "text", text: id }], details: undefined };
					},
				},
				scheduler,
			);
			const first = scheduler.schedule("exclusive", async () => {
				calls.push("A:start");
				await release.promise;
				calls.push("A:end");
			});
			const queued = tool.execute("B", { id: "B" }, cancel.signal);
			const rejected = expect(queued).rejects.toThrow("Operation aborted");
			const later = tool.execute("C", { id: "C" });
			expect(calls).toEqual(["A:start"]);
			cancel.abort(new Error("custom abort reason"));
			release.resolve();
			await first;
			await rejected;
			await expect(later).resolves.toEqual({ content: [{ type: "text", text: "C" }], details: undefined });
			expect(calls).toEqual(["A:start", "A:end", "C"]);
			await expect(tool.execute("D", { id: "D" }, cancel.signal)).rejects.toThrow("Operation aborted");
			expect(calls).toEqual(["A:start", "A:end", "C"]);
		},
	);

	test("a throwing concurrency resolver runs the call exclusively", () => {
		expect(resolveToolConcurrency(undefined, {})).toBe("shared");
		expect(
			resolveToolConcurrency<{ pty: boolean }>(
				() => {
					throw new Error("bad args");
				},
				{ pty: true },
			),
		).toBe("exclusive");
	});
});

describe("session tool batches", () => {
	test("a read after a write in the same assistant message sees the written file", async () => {
		const harness = await createHarness();
		try {
			const file = join(harness.tempDir, "note.txt");
			harness.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("write", { path: file, content: "after\n" }), fauxToolCall("read", { path: file })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("update the note");
			const readResult = harness.session.messages.find(
				(message) => message.role === "toolResult" && message.toolName === "read",
			);
			expect(readResult?.role === "toolResult" && JSON.stringify(readResult.content)).toContain("after");
			expect(readFileSync(file, "utf8")).toBe("after\n");
		} finally {
			await harness.cleanup();
		}
	});

	test("an extension tool's declared concurrency orders its calls", async () => {
		const log: string[] = [];
		const release = deferred();
		const probe: AgentTool = {
			name: "probe",
			label: "probe",
			description: "records ordering",
			parameters: Type.Object({ id: Type.String(), exclusive: Type.Optional(Type.Boolean()) }),
			concurrency: (args) => (args.exclusive === true ? "exclusive" : "shared"),
			execute: async (_id, params) => {
				const { id } = params as { id: string };
				log.push(`${id}:start`);
				if (id === "slow") await release.promise;
				log.push(`${id}:end`);
				return { content: [{ type: "text", text: id }], details: undefined };
			},
		};
		const harness = await createHarness({ tools: [probe], initialActiveToolNames: ["probe"] });
		try {
			harness.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("probe", { id: "slow" }),
						fauxToolCall("probe", { id: "fast" }),
						fauxToolCall("probe", { id: "last", exclusive: true }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			const prompt = harness.session.prompt("probe");
			await vi.waitFor(() => expect(log).toEqual(["slow:start", "fast:start", "fast:end"]));
			release.resolve();
			await prompt;
			expect(log).toEqual(["slow:start", "fast:start", "fast:end", "slow:end", "last:start", "last:end"]);
		} finally {
			release.resolve();
			await harness.cleanup();
		}
	});
});

test("work an exclusive call left running after it returned holds no later call, and its own calls run as the call's", async () => {
	const scheduler = new ToolExecutionScheduler();
	const work = Promise.withResolvers<void>();
	const later = Promise.withResolvers<void>();
	const order: string[] = [];
	let workDone: Promise<void> | undefined;
	const first = await scheduler.schedule("exclusive", async () => {
		workDone = work.promise.then(async () => {
			// The work's own call runs as the call's, not behind the later exclusive call that still runs.
			await scheduler.schedule("exclusive", async () => {
				order.push("work's own call");
			});
			order.push("work ended");
		});
		keepCallsOwnUntil(workDone);
		return "returned early";
	});
	assert.equal(first, "returned early");
	const laterCall = scheduler.schedule("exclusive", async () => {
		order.push("later call started");
		await later.promise;
		order.push("later call ended");
	});
	await vi.waitFor(() => assert.deepEqual(order, ["later call started"]), { timeout: 2_000 });
	work.resolve();
	await workDone;
	assert.deepEqual(order, ["later call started", "work's own call", "work ended"]);
	later.resolve();
	await laterCall;
	assert.deepEqual(order, ["later call started", "work's own call", "work ended", "later call ended"]);
});
