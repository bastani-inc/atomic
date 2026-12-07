/** A background command whose process ends before it settles gets one notice: interrupted by a restart (#7111). */
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import type { SessionOpenMarker } from "../src/core/storage/session/types.js";
import {
	pendingTaskCompletionIntents,
	type TaskCompletionEnvelope,
	TaskCompletionOutbox,
} from "../src/core/tasks/completion.js";
import { interruptedCommandOutput } from "../src/core/tasks/completion-message.js";
import type { Generation, OwnerId, Sequence, SettlementReceipt, TaskId } from "../src/core/tasks/contracts.js";
import { createTestResourceLoader } from "./utilities.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/interrupted-command-host.ts", import.meta.url));
const ANOTHER_PROCESS = fileURLToPath(new URL("./fixtures/another-atomic-command.ts", import.meta.url));
const REPOSITORY = fileURLToPath(new URL("../../../", import.meta.url));
// Atomic's sources import `.js` specifiers that name `.ts` files; this hook resolves them directly under Node.
const RESOLVE_TS_SOURCES = `import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
	try { return nextResolve(specifier, context); }
	catch (error) { if (/^\\.\\.?\\//.test(specifier) && specifier.endsWith(".js")) return nextResolve(specifier.slice(0, -3) + ".ts", context); throw error; }
} });`;
const RESOLVE_TS_SOURCES_URL = `data:text/javascript,${encodeURIComponent(RESOLVE_TS_SOURCES)}`;
/** Loading an agent session in a new Node process. */
const HOST_TIMEOUT_MS = 120_000;

const spawnedChildren: ChildProcess[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	try {
		for (const child of spawnedChildren.splice(0))
			if (child.exitCode === null && child.signalCode === null) {
				const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
				child.kill("SIGKILL");
				await exited;
			}
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		vi.unstubAllEnvs();
	}
});

const OWNER = "owner-1-0" as OwnerId;
const TASK = "task-1-0-3" as TaskId;
const earlier: SessionOpenMarker = { token: "101-aaaaaaaaaaaaaaaa", pid: 101, host: "this-host" };
const later: SessionOpenMarker = { token: "202-bbbbbbbbbbbbbbbb", pid: 202, host: "this-host" };

function settled(taskId: TaskId, completionId: string): SettlementReceipt {
	return {
		taskId,
		cursor: { generation: "1" as Generation, sequence: "9" as Sequence },
		result: { kind: "completed", exitCode: 0 },
		completionId,
	};
}

/** The outbox of one process on `manager`: what it admits, and whether the earlier process still runs. */
function processOutbox(manager: SessionManager, launcher: SessionOpenMarker, earlierRuns = false) {
	const admitted: TaskCompletionEnvelope[] = [];
	const outbox = new TaskCompletionOutbox(
		manager,
		() => true,
		async (envelope) => {
			admitted.push(envelope);
			return undefined;
		},
		() => {},
		() => true,
		() => {},
		{ launcher, launcherRuns: async (marker) => earlierRuns && marker.token === earlier.token },
	);
	return { outbox, admitted };
}

async function session(): Promise<SessionManager> {
	return SessionManager.create(new MemorySessionStore(), process.cwd());
}

describe("a background command whose process ends before it settles (#7111)", () => {
	test("gets one notice in the next process, interrupted by a restart, and none after that", async () => {
		const store = new MemorySessionStore();
		const manager = await SessionManager.create(store, process.cwd());
		const child = await SessionManager.create(store, process.cwd());
		const childId = child.getSessionId();
		const first = new TaskCompletionOutbox(
			manager,
			() => true,
			async () => undefined,
			() => {},
			() => true,
			() => {},
			{ launcher: earlier, childRecords: () => child },
		);
		await first.saveInterruptedFallback(OWNER, TASK, { title: "npm run dev" });
		await first.saveInterruptedFallback(OWNER, "task-1-0-4" as TaskId, {
			title: "child server",
			launchedBy: childId,
		});
		// The process ends here, both commands with it.

		const admitted: TaskCompletionEnvelope[] = [];
		const next = new TaskCompletionOutbox(
			manager,
			() => true,
			async (envelope) => {
				admitted.push(envelope);
				return undefined;
			},
			() => {},
			() => true,
			() => {},
			{ launcher: later, launcherRuns: async () => false, childRecords: () => child },
		);
		// Parent flush delivers only the parent's own interrupted command, never a child's.
		await next.flushRestored();
		assert.equal(admitted.length, 1);
		assert.equal(admitted[0]!.interruptedByRestart, true);
		assert.equal(admitted[0]!.title, "npm run dev");
		assert.equal(admitted[0]!.launchedBy, undefined);
		assert.deepEqual(pendingTaskCompletionIntents(manager), []);

		// Adopting the child's session delivers the child's interrupted command to the child route.
		next.adoptLaunchedIntents(childId, child);
		await next.flushRestored(childId);
		assert.equal(admitted.length, 2);
		assert.equal(admitted[1]!.interruptedByRestart, true);
		assert.equal(admitted[1]!.title, "child server");
		assert.equal(admitted[1]!.launchedBy, childId, "it goes to the subagent that launched the command");
		assert.deepEqual(pendingTaskCompletionIntents(child), []);

		const third = processOutbox(manager, { ...later, token: "303-cccccccccccccccc", pid: 303 });
		await third.outbox.flushRestored();
		assert.deepEqual(third.admitted, []);
	});

	test("gets no restart notice while the process that runs it still runs", async () => {
		const manager = await session();
		await processOutbox(manager, earlier).outbox.saveInterruptedFallback(OWNER, TASK, { title: "sleep 600" });

		const other = processOutbox(manager, later, true);
		await other.outbox.flushRestored();
		assert.deepEqual(other.admitted, []);
		assert.equal(pendingTaskCompletionIntents(manager).length, 1, "it is kept for when that process ends");
	});

	test("that settles gets only its own notice, whatever order the two are saved in", async () => {
		// Saved while it runs, then replaced by its own intent when it settles.
		const replaced = await session();
		const first = processOutbox(replaced, earlier);
		await first.outbox.saveInterruptedFallback(OWNER, TASK, { title: "make" });
		first.outbox.record(OWNER, settled(TASK, "completion-task-1-0-3-a"), "command");
		await first.outbox.flush();
		assert.deepEqual(
			first.admitted.map(({ completionId }) => completionId),
			["completion-task-1-0-3-a"],
		);
		assert.deepEqual(pendingTaskCompletionIntents(replaced), []);

		// It settled and its own intent was saved before the restart notice was: the next process only acknowledges it.
		const late = await session();
		const racing = processOutbox(late, earlier);
		racing.outbox.record(OWNER, settled(TASK, "completion-task-1-0-3-b"), "command");
		await racing.outbox.flush();
		await racing.outbox.saveInterruptedFallback(OWNER, TASK, { title: "make" });
		const next = processOutbox(late, later);
		await next.outbox.flushRestored();
		assert.deepEqual(next.admitted, []);
		assert.deepEqual(pendingTaskCompletionIntents(late), []);
	});

	test("saves no restart notice once its own intent is saved", async () => {
		const manager = await session();
		const first = processOutbox(manager, earlier);
		first.outbox.record(OWNER, settled(TASK, "completion-task-1-0-3-c"), "command");
		await first.outbox.flush();
		await first.outbox.saveInterruptedFallback(OWNER, TASK, { settledCompletionId: "completion-task-1-0-3-c" });
		assert.equal(
			manager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "task-completion-intent").length,
			1,
		);
	});
});

/** The notices of commands a restart interrupted that `manager` holds. */
function interruptedNotices(manager: SessionManager): string[] {
	return manager
		.getEntries()
		.flatMap((entry) =>
			entry.type === "custom_message" &&
			entry.customType === "task-completion" &&
			String((entry.details as { completionId?: unknown } | undefined)?.completionId).startsWith(
				"restart-interrupted:",
			)
				? [typeof entry.content === "string" ? entry.content : JSON.stringify(entry.content)]
				: [],
		);
}

/** Reopens the session saved in `file`, as Atomic does after it restarted, and runs its recovery. */
async function reopen(root: string, sessionDir: string, file: string): Promise<SessionManager> {
	const manager = await SessionManager.open(file, sessionDir, root);
	const { session } = await createAgentSession({
		cwd: root,
		agentDir: root,
		sessionManager: manager,
		settingsManager: SettingsManager.inMemory(),
		resourceLoader: createTestResourceLoader(),
		tools: ["bash", "powershell"],
	});
	cleanups.push(async () => {
		await session.closeSessionTasks();
		session.dispose();
	});
	await session.startPendingRecovery("resume");
	return manager;
}

/**
 * Starts a host in `root` whose background command writes its first lines, then kills the host with it, as a crash
 * would: the session saved in `sessionDir` is left with the command running when Atomic ended.
 */
async function killHostWithRunningCommand(root: string, sessionDir: string): Promise<{ file: string; taskId: string }> {
	const child = spawn(process.execPath, ["--import", RESOLVE_TS_SOURCES_URL, FIXTURE, root, sessionDir], {
		cwd: REPOSITORY,
		stdio: ["ignore", "pipe", "pipe"],
	});
	spawnedChildren.push(child);
	const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	let errors = "";
	child.stderr.on("data", (chunk: Buffer) => {
		errors += chunk.toString();
	});
	const ready = await new Promise<{ file: string; taskId: string }>((resolve, reject) => {
		let output = "";
		child.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString();
			const line = output
				.split("\n")
				.find((candidate, index, lines) => index < lines.length - 1 && candidate.startsWith("{"));
			if (line !== undefined) resolve(JSON.parse(line) as { file: string; taskId: string });
		});
		child.once("exit", (code, signal) =>
			reject(new Error(`the host ended before it was ready (code=${code}, signal=${signal}): ${errors}`)),
		);
	});
	child.kill("SIGKILL");
	await ended;
	return ready;
}

test(
	"a background command running when Atomic is killed gets one notice with its output when the session reopens (#7111)",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "interrupted-command-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
		const sessionDir = join(root, "sessions");
		const ready = await killHostWithRunningCommand(root, sessionDir);

		const reopened = await reopen(root, sessionDir, ready.file);
		await vi.waitFor(() => assert.equal(interruptedNotices(reopened).length, 1), { timeout: 10_000 });
		const [notice] = interruptedNotices(reopened);
		assert.match(notice!, /interrupted by a restart/);
		// Where file owners cannot be read, as on Windows, the output file is not trusted and no output is shown.
		// The notice's first line names the command, whose text holds "second line" too: the output is what follows
		// the excerpt heading.
		if (process.platform === "win32") assert.doesNotMatch(notice!, /Result excerpt/);
		else
			assert.match(
				notice!,
				/Result excerpt[\s\S]*second line/,
				"it shows what the command wrote before the restart",
			);
		assert.deepEqual(pendingTaskCompletionIntents(reopened), []);

		const again = await reopen(root, sessionDir, ready.file);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(interruptedNotices(again).length, 1, "a later reopen shows it no second time");
	},
	HOST_TIMEOUT_MS,
);

// Every Atomic process removes the output files of ended processes from its temporary directory when it starts its
// first command. One that starts before the killed session reopens must leave that session's output file for its notice.
test.skipIf(process.platform === "win32")(
	"a killed command's output is still shown when another Atomic process ran a command before the session reopened (#7111)",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "interrupted-command-other-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
		// The host, the other process and the reopened session share a temporary directory of their own, so the other
		// process's cleanup looks at the host's output file and at no other test's files.
		const temporary = join(root, "tmp");
		mkdirSync(temporary);
		vi.stubEnv("TMPDIR", temporary);
		const sessionDir = join(root, "sessions");
		const ready = await killHostWithRunningCommand(root, sessionDir);

		// An output file two days old, of a process that doesn't run: the other process's cleanup removes it, which shows
		// the cleanup has run over this directory before the session reopens.
		const expired = join(
			temporary,
			`atomic-command-${2_000_000_000 + Math.floor(Math.random() * 100_000_000)}-task-0.1-ff`,
		);
		writeFileSync(expired, "old output\n");
		const twoDaysAgo = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
		utimesSync(expired, twoDaysAgo, twoDaysAgo);
		const other = spawn(process.execPath, ["--import", RESOLVE_TS_SOURCES_URL, ANOTHER_PROCESS, root, expired], {
			cwd: REPOSITORY,
			stdio: ["ignore", "ignore", "pipe"],
		});
		spawnedChildren.push(other);
		let errors = "";
		other.stderr.on("data", (chunk: Buffer) => {
			errors += chunk.toString();
		});
		const code = await new Promise<number | null>((resolve) => other.once("exit", (exitCode) => resolve(exitCode)));
		assert.equal(code, 0, `the other Atomic process failed: ${errors}`);

		const reopened = await reopen(root, sessionDir, ready.file);
		await vi.waitFor(() => assert.equal(interruptedNotices(reopened).length, 1), { timeout: 10_000 });
		assert.match(
			interruptedNotices(reopened)[0]!,
			/Result excerpt[\s\S]*second line/,
			"it shows what the command wrote before the restart",
		);
	},
	HOST_TIMEOUT_MS,
);

test("a background command whose restart notice cannot be saved still returns its task id, then gets its one notice (#7111)", async () => {
	const root = mkdtempSync(join(tmpdir(), "interrupted-command-refused-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
	const manager = SessionManager.inMemory(root);
	const { session } = await createAgentSession({
		cwd: root,
		agentDir: root,
		sessionManager: manager,
		settingsManager: SettingsManager.inMemory(),
		resourceLoader: createTestResourceLoader(),
		tools: ["bash", "powershell"],
	});
	cleanups.push(async () => {
		await session.closeSessionTasks();
		session.dispose();
	});
	const appendCustomEntries = manager.appendCustomEntries.bind(manager);
	let refused = false;
	manager.appendCustomEntries = async (entries) => {
		if (!refused && entries.some(({ data }) => (data as { interruptedByRestart?: unknown })?.interruptedByRestart)) {
			refused = true;
			throw new Error("the store refused the write");
		}
		return appendCustomEntries(entries);
	};
	const shell = process.platform === "win32" ? "powershell" : "bash";
	const command = shell === "powershell" ? "Start-Sleep -Seconds 1; Write-Output 'done'" : "sleep 1; printf done";
	const tool = session.agent.state.tools.find((item) => item.name === shell)!;
	const result = await tool.execute("launch", { command, wait: { kind: "background" } });
	const taskId = (result.details as { observation?: { taskId?: string } }).observation?.taskId;
	assert.ok(taskId, "the model gets the task id");
	assert.equal(refused, true);

	const notices = () =>
		manager
			.getEntries()
			.filter(
				(entry) =>
					entry.type === "custom_message" &&
					entry.customType === "task-completion" &&
					(entry.details as { taskId?: string }).taskId === taskId,
			);
	await vi.waitFor(() => assert.equal(notices().length, 1), { timeout: 20_000, interval: 50 });
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(notices().length, 1);
	assert.doesNotMatch(
		String((notices()[0]!.details as { completionId?: string }).completionId),
		/^restart-interrupted:/,
		"its own notice, not a restart one",
	);
});

describe("the output shown with a command a restart interrupted (#7111)", () => {
	/** An interrupted command's envelope, as a process with `pid` on this host saved it. */
	function interrupted(
		pid: number,
		taskId: string,
		spool?: { readonly spoolFile?: string; readonly spoolDev?: string; readonly spoolIno?: string },
	): TaskCompletionEnvelope {
		return {
			completionId: `restart-interrupted:${pid}:${OWNER}:${taskId}`,
			ownerId: OWNER,
			taskId: taskId as TaskId,
			terminalSequence: "0" as Sequence,
			result: { kind: "cancelled", cause: "shutdown" },
			display: false,
			taskKind: "command",
			interruptedByRestart: true,
			launcher: { token: `${pid}-dddddddddddddddd`, pid, host: hostname() },
			...spool,
		};
	}

	/** A file named like the output file of `taskId` of a process with `pid`, made by `make`, removed afterwards. */
	function outputFile(pid: number, taskId: string, make: (path: string) => void, suffix = "0".repeat(32)): string {
		const name = `atomic-command-${pid}-${taskId}.1765000000000-${suffix}`;
		const path = join(tmpdir(), name);
		make(path);
		cleanups.push(() => rmSync(path, { force: true }));
		return name;
	}

	test.skipIf(process.platform === "win32")(
		"is the end of the exact attempt-bound spool file the command's process wrote, and omits legacy unbound spools",
		async () => {
			const pid = 2_000_000_000 + Math.floor(Math.random() * 100_000_000);
			const spoolFile = outputFile(pid, "task-1-0-7", (path) => {
				writeFileSync(path, "building\nalmost done\n", { mode: 0o600 });
				chmodSync(path, 0o600);
			});
			const st = statSync(join(tmpdir(), spoolFile), { bigint: true });
			// Legacy envelope without spoolFile omits output instead of scanning tmpdir by PID+taskId.
			assert.equal(await interruptedCommandOutput(interrupted(pid, "task-1-0-7")), undefined);
			// Basename alone without exact kernel (dev, ino) fails closed.
			assert.equal(await interruptedCommandOutput(interrupted(pid, "task-1-0-7", { spoolFile })), undefined);
			// Mismatched inode/device fails closed even when filename matches.
			assert.equal(
				await interruptedCommandOutput(
					interrupted(pid, "task-1-0-7", { spoolFile, spoolDev: String(st.dev), spoolIno: String(st.ino + 1n) }),
				),
				undefined,
			);
			const output = await interruptedCommandOutput(
				interrupted(pid, "task-1-0-7", { spoolFile, spoolDev: String(st.dev), spoolIno: String(st.ino) }),
			);
			assert.equal(output?.text, "building\nalmost done\n");
		},
	);

	test.skipIf(process.platform === "win32")(
		"refuses a file accessible to group or other accounts and reads only the bound private spool among decoys",
		async () => {
			const pid = 2_000_000_000 + Math.floor(Math.random() * 100_000_000);
			const wideFile = outputFile(pid, "task-1-0-10", (path) => {
				writeFileSync(path, "forged output\n", { mode: 0o644 });
				chmodSync(path, 0o644);
			});
			assert.equal(
				await interruptedCommandOutput(interrupted(pid, "task-1-0-10", { spoolFile: wideFile })),
				undefined,
			);

			const decoyPid = pid + 1;
			const taskId = "task-1-0-11";
			const secretDir = mkdtempSync(join(tmpdir(), "interrupted-decoy-secret-"));
			const secret = join(secretDir, "secret.txt");
			writeFileSync(secret, "secret contents\n", { mode: 0o600 });
			cleanups.push(() => rmSync(secretDir, { recursive: true, force: true }));

			const prefix = `atomic-command-${decoyPid}-${taskId}.`;
			const realName = `${prefix}1765000000000-${"b".repeat(32)}`;
			const realPath = join(tmpdir(), realName);
			const decoyLink = join(tmpdir(), `${prefix}1765000000000-${"0".repeat(32)}`);
			const decoyWide = join(tmpdir(), `${prefix}1765000000000-${"a".repeat(32)}`);
			const decoyFifo = join(tmpdir(), `${prefix}1765000000000-${"f".repeat(32)}`);
			symlinkSync(secret, decoyLink);
			writeFileSync(decoyWide, "forged wide output\n", { mode: 0o644 });
			chmodSync(decoyWide, 0o644);
			execFileSync("mkfifo", [decoyFifo]);
			writeFileSync(realPath, "real private output\n", { mode: 0o600 });
			chmodSync(realPath, 0o600);
			cleanups.push(() => {
				for (const path of [decoyLink, decoyWide, decoyFifo, realPath]) rmSync(path, { force: true });
			});

			const matching = readdirSync(tmpdir()).filter((entry) => entry.startsWith(prefix));
			assert.equal(matching.length, 4);
			const st = statSync(realPath, { bigint: true });
			const output = await interruptedCommandOutput(
				interrupted(decoyPid, taskId, { spoolFile: realName, spoolDev: String(st.dev), spoolIno: String(st.ino) }),
			);
			assert.equal(output?.text, "real private output\n");
		},
	);

	test("is not read through a link or from a pipe put in the file's place", async () => {
		const secret = join(mkdtempSync(join(tmpdir(), "interrupted-secret-")), "secret.txt");
		writeFileSync(secret, "not the command's output\n");
		cleanups.push(() => rmSync(join(secret, ".."), { recursive: true, force: true }));
		const linked = 2_000_000_000 + Math.floor(Math.random() * 100_000_000);
		const linkName = outputFile(linked, "task-1-0-8", (path) => symlinkSync(secret, path));
		assert.equal(
			await interruptedCommandOutput(interrupted(linked, "task-1-0-8", { spoolFile: linkName })),
			undefined,
		);

		if (process.platform === "win32") return;
		const piped = linked + 1;
		const pipeName = outputFile(piped, "task-1-0-9", (path) => execFileSync("mkfifo", [path]));
		assert.equal(
			await interruptedCommandOutput(interrupted(piped, "task-1-0-9", { spoolFile: pipeName })),
			undefined,
		);
	});
});
