import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { resolveSessionStore } from "../../packages/coding-agent/src/core/session-storage.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import { FileSettingsStorage } from "../../packages/coding-agent/src/core/settings-storage.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { main } from "../../packages/coding-agent/src/main.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

class ExitCalled extends Error {
	constructor(readonly code: number | undefined) {
		super(`process.exit(${code})`);
	}
}

const STORAGE_VARIABLES = [
	"ATOMIC_STORAGE",
	"ATOMIC_SESSIONS_STORAGE",
	"ATOMIC_WORKFLOWS_JOURNAL",
	"ATOMIC_CODING_AGENT_SESSION_DIR",
	"ATOMIC_WORKFLOW_JOURNAL_PATH",
	"ATOMIC_PROFILE",
	"ATOMIC_TEAM_URL",
];

let root: string;
let umask: number;
let exitCode: typeof process.exitCode;

beforeEach(() => {
	root = makeTempDirectory("private-atomic-folders-");
	for (const name of STORAGE_VARIABLES) vi.stubEnv(name, "");
	exitCode = process.exitCode;
	// Ubuntu's default: new folders are writable by the group, which is the user's own.
	umask = process.umask(0o002);
});

afterEach(() => {
	process.umask(umask);
	process.exitCode = exitCode;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	removeTempDirectory(root);
});

/** Runs `atomic <argv>` in this process with `agentDir` as its agent directory, until it exits or returns. */
async function atomic(agentDir: string, ...argv: string[]): Promise<void> {
	vi.stubEnv("ATOMIC_CODING_AGENT_DIR", agentDir);
	vi.spyOn(process, "cwd").mockReturnValue(root);
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
		throw new ExitCalled(code);
	}) as typeof process.exit);
	await main(argv).catch((error: unknown) => {
		if (!(error instanceof ExitCalled)) throw error;
	});
	vi.restoreAllMocks();
}

function modeOf(path: string): string {
	return (statSync(path).mode & 0o7777).toString(8).padStart(4, "0");
}

// Windows has no POSIX modes or umask.
describe.skipIf(process.platform === "win32")("folders Atomic creates under umask 002", () => {
	test("a session's startup creates Atomic's folder, and the folder above it, private", async () => {
		const atomicFolder = join(root, "home", ".atomic");
		const agentDir = join(atomicFolder, "agent");
		mkdirSync(join(root, "home"));
		await atomic(agentDir, "--print", "--offline", "--no-session", "hello");
		assert.deepEqual([modeOf(atomicFolder), modeOf(agentDir)], ["0700", "0700"]);
	});

	test("asking for help, or running an atomic storage command, creates no missing agent folder", async () => {
		const agentDir = join(root, "home", ".atomic", "agent");
		for (const argv of [["--help"], ["team", "--help"], ["storage", "cleanup", "--dry-run"]]) {
			await atomic(agentDir, ...argv);
			assert.equal(existsSync(join(root, "home")), false, argv.join(" "));
		}
	});

	test("saving a global setting creates the agent folder, and the folder above it, private", async () => {
		const atomicFolder = join(root, "home", ".atomic");
		const agentDir = join(atomicFolder, "agent");
		mkdirSync(join(root, "home"));
		const settings = SettingsManager.create(root, agentDir);
		settings.setTheme("dark");
		await settings.flush();
		assert.deepEqual([modeOf(atomicFolder), modeOf(agentDir)], ["0700", "0700"]);
	});

	test("each way of writing settings creates a missing agent folder private, and a project's folder as before", async () => {
		const writes: Record<string, (storage: FileSettingsStorage, scope: "global" | "project") => unknown> = {
			withLock: (storage, scope) => storage.withLock(scope, () => "{}"),
			withLockAsync: (storage, scope) => storage.withLockAsync(scope, () => "{}"),
			withPrimaryWriteLock: (storage, scope) => storage.withPrimaryWriteLock(scope, () => "{}"),
			withPrimaryWriteLockAsync: (storage, scope) => storage.withPrimaryWriteLockAsync(scope, () => "{}"),
		};
		for (const [name, write] of Object.entries(writes)) {
			const atomicFolder = join(root, name, ".atomic");
			const agentDir = join(atomicFolder, "agent");
			const project = join(root, name, "project");
			mkdirSync(project, { recursive: true });
			const storage = new FileSettingsStorage(project, agentDir);
			await write(storage, "global");
			await write(storage, "project");
			assert.deepEqual(
				[modeOf(atomicFolder), modeOf(agentDir), modeOf(join(project, ".atomic"))],
				["0700", "0700", "0775"],
				name,
			);
		}
	});

	test("the session store's agent folder is created private", async () => {
		const agentDir = join(root, "agent");
		const store = await resolveSessionStore(root, { agentDir, settings: {} });
		try {
			assert.equal(modeOf(agentDir), "0700");
			assert.equal(modeOf(join(agentDir, "workflows")), "0700");
		} finally {
			await store.close?.();
		}
	});

	test("a SQLite store's new folders are private, and a folder that was there keeps its mode", async () => {
		const existing = join(root, "existing");
		mkdirSync(existing);
		chmodSync(existing, 0o775);
		const database = await openNodeSqliteDatabase(join(existing, "new", "deeper", "store.sqlite"));
		await database.close();
		assert.deepEqual(
			[modeOf(existing), modeOf(join(existing, "new")), modeOf(join(existing, "new", "deeper"))],
			["0775", "0700", "0700"],
		);
	});
});
