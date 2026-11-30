import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import {
	MemorySessionStore,
	type SessionHistoryDirectory,
	type SessionHistoryFiles,
} from "../../packages/coding-agent/src/core/storage/session/memory-session-store.js";
import { AgentTaskHost } from "../../packages/coding-agent/src/core/tasks/agent-adapter.js";
import { runSync } from "../../packages/subagents/src/runs/foreground/execution.js";
import { runAgentTask } from "../../packages/subagents/src/runs/foreground/task-execution.js";
import { clearSubagentControls } from "../../packages/subagents/src/runs/inprocess/control-registry.js";
import { liveChildEnvironment } from "../helpers/live-child-environment.js";
import { agent } from "../helpers/released-task-launch.js";

const CHILD_TIMEOUT_MS = 120_000;
/** Far less than the 60 s a session's shutdown waits before it reports a step that never finished. */
const CLOSE_WAIT_MS = 10_000;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
	clearSubagentControls();
});

/** `work`'s result, or "still waiting" once `ms` passed first. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | "still waiting"> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const waited = new Promise<"still waiting">((resolve) => {
		timer = setTimeout(() => resolve("still waiting"), ms);
	});
	try {
		return await Promise.race([work, waited]);
	} finally {
		clearTimeout(timer);
	}
}

/** History files kept by the test: what the store moved out of its memory, without a boot lookup of their own. */
function historyDirectory(): SessionHistoryDirectory & { readonly removed: () => boolean } {
	const files = new Map<number, Uint8Array>();
	const at = (file: number) => files.get(file) ?? new Uint8Array();
	let removed = false;
	return {
		path: "released-history",
		async write(file, data, previous) {
			const before = previous === undefined ? new Uint8Array() : at(previous.file).subarray(0, previous.bytes);
			files.set(file, Buffer.concat([before, data]));
		},
		read: async (file) => at(file),
		readRange: async (file, position, length) => ({
			bytes: at(file).subarray(position, position + length),
			size: at(file).byteLength,
		}),
		removeFile: async (file) => void files.delete(file),
		remove: async () => {
			files.clear();
			removed = true;
		},
		removed: () => removed,
	};
}

/**
 * Released history whose directory is not there yet, as on Windows while a process's first release looks up the boot
 * time in PowerShell: `asked` settles once a release waits for it, and `create()` lets it be created.
 */
function historyFilesNotThereYet() {
	const asked = Promise.withResolvers<void>();
	const created = Promise.withResolvers<void>();
	const directory = historyDirectory();
	const history: SessionHistoryFiles = {
		createDirectory: async () => {
			asked.resolve();
			await created.promise;
			return directory;
		},
		report: () => {},
	};
	return { history, directory, asked: asked.promise, create: () => created.resolve() };
}

/** An owner over an in-memory store whose one subagent has finished, its history waiting for its directory. */
async function ownerOfFinishedChild() {
	const env = await liveChildEnvironment(cleanups);
	const files = historyFilesNotThereYet();
	const store = new MemorySessionStore(undefined, files.history);
	let storeClosed = false;
	cleanups.push(async () => {
		if (!storeClosed) await store.close();
	});
	const owner = await SessionManager.create(store, env.root);
	const host = new AgentTaskHost({
		scope: { kind: "session", sessionId: owner.getSessionId() },
		authorizeLaunch() {},
	});
	let ownerClose: ReturnType<AgentTaskHost["close"]> | undefined;
	cleanups.push(async () => void (await (ownerClose ?? host.close("session-close"))));
	cleanups.push(files.create);
	env.faux.setResponses([
		{ role: "assistant", content: [{ type: "text", text: "Checked the build." }], stopReason: "stop" } as never,
	]);
	const response = await runAgentTask({
		host,
		cwd: env.root,
		agents: [agent],
		agent: "waiter",
		task: "check the build",
		options: { ...env.options("finished", { sessionStore: store }), index: 0 },
		runtime: { runSync },
	});
	assert.equal(response.kind, "admitted");
	const [task] = host.taskRecords();
	assert.ok(task);
	const settled = await host.waitForTask(task.ref.taskId);
	assert.ok(settled.ok && settled.value.kind === "settled", JSON.stringify(settled));
	await files.asked;
	return {
		store,
		owner,
		files,
		closeOwner: () => {
			ownerClose = host.close("session-close");
			return ownerClose;
		},
		closeStore: () => {
			storeClosed = true;
			return store.close();
		},
	};
}

test(
	"closing its owner does not wait for a finished subagent's history to leave memory, which still does once it can",
	async () => {
		const h = await ownerOfFinishedChild();

		const closed = await within(h.closeOwner(), CLOSE_WAIT_MS);
		assert.ok(closed !== "still waiting", "the owner's close waited for the child's history to leave memory");
		assert.ok(closed.ok, JSON.stringify(closed));

		h.files.create();
		await vi.waitFor(
			() =>
				assert.ok(
					h.store.historyBytes().onDisk > 0,
					`the release did not go on by itself: ${JSON.stringify(h.store.historyBytes())}`,
				),
			{ timeout: CLOSE_WAIT_MS },
		);
		const child = await childSession(h.store, h.owner);
		assert.ok(child);
		const history = (await h.store.load(child)).entries;
		assert.ok(
			history.some(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					JSON.stringify(entry.message.content).includes("Checked the build."),
			),
			"the child's history is whole",
		);
	},
	CHILD_TIMEOUT_MS,
);

test(
	"its store closing after its owner, while a finished subagent's history waits for its directory, closes at once and removes the directory once created",
	async () => {
		const h = await ownerOfFinishedChild();
		const ownerClosed = await within(h.closeOwner(), CLOSE_WAIT_MS);
		assert.ok(ownerClosed !== "still waiting" && ownerClosed.ok, JSON.stringify(ownerClosed));

		const storeClosed = await within(
			h.closeStore().then(() => "closed" as const),
			CLOSE_WAIT_MS,
		);
		assert.equal(storeClosed, "closed", "the store's close waited for the directory the child's release asked for");

		h.files.create();
		await vi.waitFor(() => assert.ok(h.files.directory.removed(), "the directory created after the close was kept"), {
			timeout: CLOSE_WAIT_MS,
		});
	},
	CHILD_TIMEOUT_MS,
);

/** The one session the child created in its owner's store. */
async function childSession(store: MemorySessionStore, owner: SessionManager): Promise<string | undefined> {
	for await (const summary of store.list({ includeInternal: true, withoutSearchText: true }))
		if (summary.id !== owner.getSessionId()) return summary.id;
	return undefined;
}
