import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AgentSession,
	AuthStorage,
	createAgentSession,
	initSnapshotWorktree,
	ModelRuntime,
	prepareSnapshotBase,
	SessionManager,
	type SnapshotSdkOptions,
} from "@bastani/atomic";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import { announceSessionSnapshots } from "../../packages/coding-agent/src/core/agent-session-snapshots.js";
import { chainHeadObjectKey } from "../../packages/coding-agent/src/core/snapshot-storage/types.js";
import { attachPrivateLinuxCopyReadOnly } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import { SNAPSHOT_POINTER_CUSTOM_TYPE } from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	readChainMarker,
	resolveWorktreeStateDir,
	tempOwnerTag,
	writeRestoreFilesMarker,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { createRpcCommandHandler } from "../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js";

const IMAGE_BYTES = 512 * 1024 * 1024;

/** Runs once after the next check that a version is in storage, as a change another machine makes then would. */
const afterGenerationCheck = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }));
vi.mock("../../packages/coding-agent/src/core/snapshots/restore.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/restore.js")>();
	return {
		...actual,
		assertGenerationStored: async (options: Parameters<typeof actual.assertGenerationStored>[0]) => {
			await actual.assertGenerationStored(options);
			const run = afterGenerationCheck.run;
			afterGenerationCheck.run = undefined;
			run?.();
		},
	};
});
const cleanups: Array<() => void | Promise<void>> = [];
const tempDirs: string[] = [];

afterEach(async () => {
	afterGenerationCheck.run = undefined;
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function linuxXfsRoot(): string | undefined {
	const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
	if (process.platform !== "linux" || !xfsRoot) return undefined;
	const canSudo =
		(typeof process.getuid === "function" && process.getuid() === 0) ||
		spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0;
	return canSudo ? xfsRoot : undefined;
}

function unmount(mountPoint: string): void {
	const root = typeof process.getuid === "function" && process.getuid() === 0;
	spawnSync(root ? "umount" : "sudo", root ? [mountPoint] : ["-n", "umount", mountPoint], { stdio: "ignore" });
}

interface Workspace {
	readonly root: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly sessionDir: string;
	readonly snapshots: SnapshotSdkOptions;
}

async function snapshotWorktree(xfsRoot: string): Promise<Workspace> {
	const root = mkdtempSync(join(xfsRoot, "atomic-restore-files-session-"));
	tempDirs.push(root);
	const cwd = join(root, "worktree");
	const agentDir = join(root, "agent");
	const sessionDir = join(root, "sessions");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });
	const snapshots: SnapshotSdkOptions = {
		on: true,
		storage: pathToFileURL(join(root, "store")).toString(),
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		imageSizeBytes: IMAGE_BYTES,
	};
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: IMAGE_BYTES,
		setup: (mp) => writeFileSync(join(mp, "README.md"), "base\n"),
		snapshots,
		agentDir,
		env: {},
	});
	await initSnapshotWorktree({ cwd, baseId: prepared.base.baseId, snapshots, agentDir, env: {} });
	cleanups.push(() => unmount(cwd));
	return { root, cwd, agentDir, sessionDir, snapshots };
}

async function openSession(ws: Workspace, sessionManager: SessionManager): Promise<AgentSession> {
	const faux = registerFauxProvider();
	cleanups.push(() => faux.unregister());
	const credentials = AuthStorage.inMemory();
	await credentials.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: join(ws.agentDir, "models.json") });
	const model = faux.getModel();
	modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
	const { session } = await createAgentSession({
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		modelRuntime,
		model,
		noTools: "all",
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		sessionManager,
		snapshots: ws.snapshots,
	});
	cleanups.push(() => session.dispose().catch(() => {}));
	return session;
}

async function saved(session: AgentSession): Promise<number> {
	const report = await session.snapshots.save({ reason: "manual" });
	if (!report.saved) throw report.error;
	return report.generation;
}

/** A session in a real worktree with two turns, each followed by a save: version 1 then version 2. */
async function sessionWithTwoSavedTurns(ws: Workspace) {
	const sessionManager = await SessionManager.create(ws.cwd, ws.sessionDir);
	const session = await openSession(ws, sessionManager);
	await sessionManager.appendMessage({ role: "user", content: "write version one", timestamp: 1 });
	writeFileSync(join(ws.cwd, "app.js"), "v1\n");
	assert.equal(await saved(session), 1);
	const secondPrompt = await sessionManager.appendMessage({
		role: "user",
		content: "write version two",
		timestamp: 2,
	});
	writeFileSync(join(ws.cwd, "app.js"), "v2\n");
	assert.equal(await saved(session), 2);
	return { session, sessionManager, secondPrompt };
}

describe("going back in a conversation and restoring that point's files", () => {
	test("the saved files at a prompt are those from before it, and restoring them moves both the conversation and the files", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const ws = await snapshotWorktree(xfsRoot);
		const { session, sessionManager, secondPrompt } = await sessionWithTwoSavedTurns(ws);

		const offer = await session.snapshots.savedFilesAt(secondPrompt);
		assert.equal(offer?.generation, 1);
		assert.equal(offer?.isCurrent, false);
		// Where the conversation is: an entry after the last turn's save, with an edit made since in a shell.
		// Where the conversation is: an answer after the second save, then the save at the end of that turn, then an
		// edit in a shell.
		const leaf = await sessionManager.appendCustomEntry("test.where-it-was", {});
		writeFileSync(join(ws.cwd, "app.js"), "v2 answer\n");
		assert.equal(await saved(session), 3);
		// Other records the session keeps at that point, such as a session summary, come before the next save.
		await sessionManager.appendCustomEntry("test.record-at-that-point", {});
		writeFileSync(join(ws.cwd, "notes.txt"), "edited in a shell after the last save\n");
		assert.equal((await session.snapshots.savedFilesAt(leaf))?.isCurrent, true);

		const result = await session.navigateTree(secondPrompt, { restoreFiles: true });

		assert.equal(result.cancelled, false);
		assert.equal(result.filesRestoreError, undefined);
		assert.equal(result.filesRestored?.status, "restored");
		assert.equal(result.filesRestored?.generation, 1);
		assert.equal(readFileSync(join(ws.cwd, "app.js"), "utf8"), "v1\n");
		assert.equal(result.editorText, "write version two");
		assert.equal(result.filesRestored?.previousGeneration, 4, "the shell edit was saved first");
		const back = await session.snapshots.savedFilesAt(leaf);
		assert.equal(back?.generation, 4, "where the conversation was offers the files saved right before the restore");
		assert.equal(back?.isCurrent, false);

		await session.navigateTree(leaf, { restoreFiles: true });
		assert.equal(readFileSync(join(ws.cwd, "notes.txt"), "utf8"), "edited in a shell after the last save\n");
		assert.equal(readFileSync(join(ws.cwd, "app.js"), "utf8"), "v2 answer\n");
	});

	test("a restore refused because another program uses the worktree moves only the conversation, and the files can follow later", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const ws = await snapshotWorktree(xfsRoot);
		const { session, sessionManager, secondPrompt } = await sessionWithTwoSavedTurns(ws);
		const program = spawn("sleep", ["300"], { cwd: ws.cwd, stdio: "ignore" });
		cleanups.push(() => {
			program.kill();
		});

		const refused = await session.navigateTree(secondPrompt, { restoreFiles: true });

		assert.equal(refused.filesRestoreError?.code, "busy");
		assert.match(refused.filesRestoreError?.message ?? "", new RegExp(`sleep \\(pid ${program.pid}\\)`));
		assert.equal(refused.filesRestoreError?.previousGeneration, undefined, "no file changed");
		assert.equal(readFileSync(join(ws.cwd, "app.js"), "utf8"), "v2\n");
		const here = sessionManager.getLeafId()!;
		const saved = await session.snapshots.savedFilesAt(here);
		assert.equal(saved?.generation, 1);
		assert.equal(saved?.isCurrent, false, "the files here aren't the ones saved here");

		program.kill();
		await new Promise((resolve) => program.once("exit", resolve));
		const later = await session.navigateTree(here, { restoreFiles: true });

		assert.equal(later.filesRestored?.status, "restored");
		assert.equal(readFileSync(join(ws.cwd, "app.js"), "utf8"), "v1\n");
	});

	test("asking for the saved files at an entry the session doesn't have is an error", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const ws = await snapshotWorktree(xfsRoot);
		const { session } = await sessionWithTwoSavedTurns(ws);

		await assert.rejects(
			session.snapshots.savedFilesAt("no-such-entry"),
			/This session has no entry "no-such-entry"/,
		);
	});

	test("without restoreFiles, moving the conversation leaves the files alone", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const ws = await snapshotWorktree(xfsRoot);
		const { session, secondPrompt } = await sessionWithTwoSavedTurns(ws);

		const result = await session.navigateTree(secondPrompt);

		assert.equal(result.filesRestored, undefined);
		assert.equal(readFileSync(join(ws.cwd, "app.js"), "utf8"), "v2\n");
	});

	test("a restore that stopped part way is only reported when the session opens again, and restoring at the current point finishes it", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const ws = await snapshotWorktree(xfsRoot);
		const { session, sessionManager } = await sessionWithTwoSavedTurns(ws);
		const sessionFile = sessionManager.getSessionFile();
		assert.ok(sessionFile !== undefined);
		await session.dispose();
		const { stateDir } = await resolveWorktreeStateDir(ws.snapshots.imageDir!, ws.cwd);
		const chain = (await readChainMarker(stateDir))!.chain;
		// A restore toward version 2, the files of the point the conversation is at, stopped before it reached app.js.
		await writeRestoreFilesMarker(stateDir, {
			version: 1,
			chain,
			targetGeneration: 2,
			previousGeneration: 1,
			startedAt: new Date().toISOString(),
		});
		writeFileSync(join(ws.cwd, "app.js"), "v1\n");
		writeFileSync(join(ws.cwd, "notes.txt"), "written after the restore stopped\n");
		// The killed restore's read-only copy is still attached, its record beside it.
		const copyDir = join(stateDir, `.atomic-restore-files-2147483646-${await tempOwnerTag()}-AbCdEf`, "target");
		mkdirSync(join(copyDir, "files"), { recursive: true });
		copyFileSync(join(stateDir, "worktree.img"), join(copyDir, "generation.img"));
		writeFileSync(
			join(copyDir, "copy.json"),
			JSON.stringify({
				version: 1,
				format: "xfs-raw",
				imagePath: join(copyDir, "generation.img"),
				folder: join(copyDir, "files"),
			}),
		);
		await attachPrivateLinuxCopyReadOnly(join(copyDir, "generation.img"), join(copyDir, "files"));
		cleanups.push(() => unmount(join(copyDir, "files")));

		const reopened = await openSession(ws, await SessionManager.open(sessionFile, ws.sessionDir));
		const notices: string[] = [];
		reopened.subscribe((event) => {
			if (event.type === "snapshot_restored" && event.notice !== undefined) notices.push(event.notice);
		});
		announceSessionSnapshots(reopened);

		assert.equal(readFileSync(join(ws.cwd, "app.js"), "utf8"), "v1\n", "opening changed no file");
		assert.equal(readFileSync(join(ws.cwd, "notes.txt"), "utf8"), "written after the restore stopped\n");
		assert.equal(notices.length, 1);
		assert.match(notices[0]!, /to version 2 stopped part way, so some files are from it and some from before/);
		assert.match(notices[0]!, /To finish it, open \/tree, select the point you went to, and choose Restore files/);
		assert.match(notices[0]!, /saved as version 1/);
		assert.match(notices[0]!, /had left a read-only copy of a saved version attached; Atomic detached it/);
		assert.equal(existsSync(copyDir), false);

		const leaf = reopened.sessionManager.getLeafId()!;
		const atLeaf = await reopened.snapshots.savedFilesAt(leaf);
		assert.equal(atLeaf?.isCurrent, false, "while the restore is unfinished, no version is current");
		const result = await reopened.navigateTree(leaf, { restoreFiles: true });

		assert.equal(result.filesRestoreError, undefined);
		assert.equal(result.filesRestored?.status, "restored");
		assert.equal(result.filesRestored?.generation, 2);
		assert.equal(result.filesRestored?.previousGeneration, 3, "the mixed files were saved first");
		assert.equal(readFileSync(join(ws.cwd, "app.js"), "utf8"), "v2\n");
		assert.equal(existsSync(join(ws.cwd, "notes.txt")), false, "saved first as the files from before, then restored");
		const after = reopened.sessionManager.getLeafId()!;
		const addedSince: string[] = [];
		for (let id = after; id !== leaf; ) {
			const entry = reopened.sessionManager.getEntry(id)!;
			addedSince.push(entry.type === "custom" ? entry.customType : entry.type);
			id = entry.parentId!;
		}
		assert.ok(
			addedSince.length > 0 && addedSince.every((type) => type === SNAPSHOT_POINTER_CUSTOM_TYPE),
			`the conversation stays where it is; only the saves are recorded after it: ${addedSince.join(", ")}`,
		);
		assert.equal((await reopened.snapshots.savedFilesAt(after))?.isCurrent, true);
	});

	test("over RPC, a restore whose save first is refused names what an RPC client sends, not the SDK's options", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const ws = await snapshotWorktree(xfsRoot);
		const { session, secondPrompt } = await sessionWithTwoSavedTurns(ws);
		const { stateDir } = await resolveWorktreeStateDir(ws.snapshots.imageDir!, ws.cwd);
		const chain = (await readChainMarker(stateDir))!.chain;
		const headPath = join(ws.root, "store", ...chainHeadObjectKey(chain).split("/"));
		const head = readFileSync(headPath);
		// The chain's head goes from storage (another machine, say) once the restore has found the version it asked for, so
		// the save the restore makes first is refused.
		const headGoesAfterTheCheck = () => {
			writeFileSync(headPath, head);
			afterGenerationCheck.run = () => rmSync(headPath);
		};
		writeFileSync(join(ws.cwd, "app.js"), "v3\n");
		const handle = createRpcCommandHandler({
			runtimeHost: { services: { agentDir: ws.agentDir, cwd: ws.cwd } } as never,
			getSession: () => session as never,
			rebindSession: async () => {},
			output: () => {},
		});
		const rpcAdvice = "send set_snapshots with a new `chain`, then save_snapshot again";

		headGoesAfterTheCheck();
		const restored = await handle({ id: "r", type: "restore_files", generation: 1 });
		assert.ok(restored !== undefined && !restored.success, JSON.stringify(restored));
		assert.ok(restored.error.includes(rpcAdvice), restored.error);
		assert.ok(!restored.error.includes("with the same options"), restored.error);

		headGoesAfterTheCheck();
		const moved = await handle({
			id: "n",
			type: "navigate_tree",
			targetId: secondPrompt,
			options: { restoreFiles: true },
		});
		assert.ok(moved?.success && moved.command === "navigate_tree", JSON.stringify(moved));
		const error = (moved.data as { filesRestoreError?: { message: string } }).filesRestoreError?.message ?? "";
		assert.ok(error.includes(rpcAdvice), error);
		assert.ok(!error.includes("with the same options"), error);
		assert.equal(readFileSync(join(ws.cwd, "app.js"), "utf8"), "v3\n", "no file changed");
	});

	test("opening a session detaches every copy killed restores left attached, and names the one it can't with the command that does", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const ws = await snapshotWorktree(xfsRoot);
		const { session, sessionManager } = await sessionWithTwoSavedTurns(ws);
		const sessionFile = sessionManager.getSessionFile();
		assert.ok(sessionFile !== undefined);
		await session.dispose();
		const { stateDir } = await resolveWorktreeStateDir(ws.snapshots.imageDir!, ws.cwd);
		const tag = await tempOwnerTag();
		/** A copy as a killed restore leaves it: its record, its file, and an image attached read-only at its folder. */
		const plant = async (staging: string, copy: string, attach?: string) => {
			const copyDir = join(staging, copy);
			mkdirSync(join(copyDir, "files"), { recursive: true });
			const imagePath = join(copyDir, "generation.img");
			copyFileSync(join(stateDir, "worktree.img"), imagePath);
			writeFileSync(
				join(copyDir, "copy.json"),
				JSON.stringify({ version: 1, format: "xfs-raw", imagePath, folder: join(copyDir, "files") }),
			);
			if (attach !== undefined) copyFileSync(join(stateDir, "worktree.img"), attach);
			await attachPrivateLinuxCopyReadOnly(attach ?? imagePath, join(copyDir, "files"));
			cleanups.push(() => unmount(join(copyDir, "files")));
		};
		const killed = join(stateDir, `.atomic-restore-files-2147483646-${tag}-AbCdEf`);
		await plant(killed, "target");
		await plant(killed, "saved");
		// Its record names one image, but another one is attached at its folder.
		const foreign = join(stateDir, `.atomic-restore-files-2147483645-${tag}-AbCdEf`);
		await plant(foreign, "target", join(foreign, "other.img"));

		const reopened = await openSession(ws, await SessionManager.open(sessionFile, ws.sessionDir));
		const notices: string[] = [];
		reopened.subscribe((event) => {
			if (event.type === "snapshot_restored" && event.notice !== undefined) notices.push(event.notice);
		});
		announceSessionSnapshots(reopened);

		assert.equal(notices.length, 1);
		assert.match(
			notices[0]!,
			/had left 2 read-only copies of saved versions attached; Atomic detached them\. A restore of files that stopped part way left a read-only copy attached at /u,
		);
		assert.match(
			notices[0]!,
			/left a read-only copy attached at ".*target\/files" that Atomic couldn't detach: .*holds ".*other\.img", not the copy .* To see what is attached there, run `findmnt /u,
		);
		assert.equal(notices[0]!.match(/couldn't detach/gu)?.length, 1, "only the copy it couldn't detach is named");
		assert.equal(existsSync(killed), false, "the detached copies' folder is gone");
		assert.equal(existsSync(join(foreign, "target", "files", "app.js")), true, "the other image stays attached");
	});

	test("`atomic snapshots status` in a worktree detaches a copy a killed restore left attached, and says so", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const ws = await snapshotWorktree(xfsRoot);
		const { stateDir } = await resolveWorktreeStateDir(ws.snapshots.imageDir!, ws.cwd);
		const staging = join(stateDir, `.atomic-restore-files-2147483646-${await tempOwnerTag()}-AbCdEf`);
		const copyDir = join(staging, "target");
		mkdirSync(join(copyDir, "files"), { recursive: true });
		const imagePath = join(copyDir, "generation.img");
		copyFileSync(join(stateDir, "worktree.img"), imagePath);
		writeFileSync(
			join(copyDir, "copy.json"),
			JSON.stringify({ version: 1, format: "xfs-raw", imagePath, folder: join(copyDir, "files") }),
		);
		await attachPrivateLinuxCopyReadOnly(imagePath, join(copyDir, "files"));
		cleanups.push(() => unmount(join(copyDir, "files")));
		const out: string[] = [];

		const code = await runSnapshotsCommand(["status"], {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			env: {
				ATOMIC_SNAPSHOTS: "1",
				ATOMIC_SNAPSHOTS_STORAGE: ws.snapshots.storage!,
				ATOMIC_SNAPSHOTS_IMAGE_DIR: ws.snapshots.imageDir!,
				ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: ws.snapshots.baseCacheDir!,
			},
			stdout: (line) => out.push(line),
			stderr: (line) => out.push(line),
		});

		assert.equal(code, 0, out.join("\n"));
		assert.ok(
			out.includes(
				`Detached the read-only copy a stopped restore of files had left at "${join(copyDir, "files")}".`,
			),
			out.join("\n"),
		);
		assert.equal(existsSync(staging), false, "the copy's folder is gone");
	});

	test("a copy a restore killed before its read-only remount left mounted writable is named at the next open and by status, with how to detach it, and left alone", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const ws = await snapshotWorktree(xfsRoot);
		const { session, sessionManager } = await sessionWithTwoSavedTurns(ws);
		const sessionFile = sessionManager.getSessionFile();
		assert.ok(sessionFile !== undefined);
		await session.dispose();
		const { stateDir } = await resolveWorktreeStateDir(ws.snapshots.imageDir!, ws.cwd);
		// The copy as the read-write mount left it, before the remount that makes it read-only ran.
		const staging = join(stateDir, `.atomic-restore-files-2147483646-${await tempOwnerTag()}-AbCdEf`);
		const copyDir = join(staging, "target");
		mkdirSync(join(copyDir, "files"), { recursive: true });
		const imagePath = join(copyDir, "generation.img");
		copyFileSync(join(stateDir, "worktree.img"), imagePath);
		writeFileSync(
			join(copyDir, "copy.json"),
			JSON.stringify({ version: 1, format: "xfs-raw", imagePath, folder: join(copyDir, "files") }),
		);
		const root = typeof process.getuid === "function" && process.getuid() === 0;
		const mount = ["mount", "-o", "loop,nouuid", imagePath, join(copyDir, "files")];
		const mounted = spawnSync(root ? mount[0]! : "sudo", root ? mount.slice(1) : ["-n", ...mount], {
			encoding: "utf8",
		});
		assert.equal(mounted.status, 0, mounted.stderr);
		cleanups.push(() => unmount(join(copyDir, "files")));
		const named = `A restore of files that stopped part way left a read-only copy attached at "${join(copyDir, "files")}" that Atomic couldn't detach: `;

		const reopened = await openSession(ws, await SessionManager.open(sessionFile, ws.sessionDir));
		const notices: string[] = [];
		reopened.subscribe((event) => {
			if (event.type === "snapshot_restored" && event.notice !== undefined) notices.push(event.notice);
		});
		announceSessionSnapshots(reopened);
		const out: string[] = [];
		await runSnapshotsCommand(["status"], {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			env: {
				ATOMIC_SNAPSHOTS: "1",
				ATOMIC_SNAPSHOTS_STORAGE: ws.snapshots.storage!,
				ATOMIC_SNAPSHOTS_IMAGE_DIR: ws.snapshots.imageDir!,
				ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: ws.snapshots.baseCacheDir!,
			},
			stdout: (line) => out.push(line),
			stderr: (line) => out.push(line),
		});

		assert.equal(notices.length, 1);
		assert.ok(notices[0]!.includes(named), notices[0]);
		assert.match(
			notices[0]!,
			/is mounted writable, not as a read-only copy.* To see what is attached there, run `findmnt /u,
		);
		assert.doesNotMatch(notices[0]!, /To detach it/u, "a writable mount isn't the copy: nothing says to detach it");
		const line = out.find((text) => text.startsWith("A stopped restore of files left a read-only copy attached at"));
		assert.match(
			line ?? out.join("\n"),
			/is mounted writable, not as a read-only copy.* To see what is attached there, run `findmnt /u,
		);
		assert.equal(existsSync(join(copyDir, "files", "app.js")), true, "still mounted, nothing removed from it");
		assert.equal(existsSync(imagePath), true, "its image file stays");
	});
});
