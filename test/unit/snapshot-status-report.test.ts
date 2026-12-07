import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, parse, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../packages/coding-agent/src/config.js";
import { worktreeInOtherImageFolderMessage } from "../../packages/coding-agent/src/core/snapshots/capture.js";
import { quoteShellWord } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	initSnapshotWorktree,
	readChainMarker,
	resolveEffectiveSnapshotConfig,
	resolveWorktreeStateDir,
	type SnapshotMountController,
	saveSnapshot,
	saveSnapshotInternal,
	setCliSnapshotFlags,
	snapshotStatus,
	turnEndSnapshotSupport,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { ProjectTrustStore } from "../../packages/coding-agent/src/core/trust-manager.ts";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

/**
 * What the file system answers differently in a test: a folder whose write check answers as a read-only file system
 * does, and folders that can't be looked at. `opened`, while set, collects every file read or opened.
 */
const fsFaults = vi.hoisted(() => ({
	readOnlyFolder: undefined as string | undefined,
	unreadable: undefined as ((path: string) => boolean) | undefined,
	opened: undefined as string[] | undefined,
}));

async function fsPromisesWithFaults(actual: typeof import("node:fs/promises")) {
	return {
		...actual,
		readFile: (async (path: Parameters<typeof actual.readFile>[0], ...rest: unknown[]) => {
			fsFaults.opened?.push(resolve(String(path)));
			return (actual.readFile as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof actual.readFile,
		open: (async (path: Parameters<typeof actual.open>[0], ...rest: unknown[]) => {
			fsFaults.opened?.push(resolve(String(path)));
			return (actual.open as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof actual.open,
		access: (async (path: Parameters<typeof actual.access>[0], mode?: number) => {
			if (resolve(String(path)) === fsFaults.readOnlyFolder && mode === actual.constants.W_OK) {
				throw Object.assign(new Error(`EROFS: read-only file system, access '${String(path)}'`), {
					code: "EROFS",
					path: String(path),
				});
			}
			return actual.access(path, mode);
		}) as typeof actual.access,
		stat: (async (path: Parameters<typeof actual.stat>[0], ...rest: unknown[]) => {
			if (fsFaults.unreadable?.(resolve(String(path)))) {
				// Failing only after a real look at the disk, as an I/O error does, so a caller that keeps asking still lets
				// timers run.
				await actual.stat(path).catch(() => undefined);
				throw Object.assign(new Error(`EIO: i/o error, stat '${String(path)}'`), {
					code: "EIO",
					path: String(path),
				});
			}
			return (actual.stat as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof actual.stat,
	};
}

vi.mock("node:fs/promises", async (importOriginal) =>
	fsPromisesWithFaults(await importOriginal<typeof import("node:fs/promises")>()),
);
vi.mock("fs/promises", async (importOriginal) =>
	fsPromisesWithFaults(await importOriginal<typeof import("node:fs/promises")>()),
);

afterEach(() => {
	fsFaults.readOnlyFolder = undefined;
	fsFaults.unreadable = undefined;
	fsFaults.opened = undefined;
	setCliSnapshotFlags(undefined);
	vi.unstubAllEnvs();
	removeSnapshotSandboxes();
});

const CHAIN = "status-chain";
const SOURCES = "ATOMIC_SNAPSHOTS_SETTINGS_SOURCES";
const REMOVED_SETUP_COMMAND =
	"`resume.setupCommand` was removed in 0.11.0; move setup commands into `.atomic/blueprint.yaml` (or `~/.atomic/agent/blueprint.yaml`) under `maintenance`.";
const COULD_NOT_CHECK_QUICK_COPY =
	"Turn-end snapshots are off: Atomic couldn't check whether the folder that holds this worktree's disk image can make a quick copy. Snapshots are saved when the session sleeps or closes.";

function writeJson(path: string, value: unknown): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, JSON.stringify(value));
}

async function savedChain() {
	const sandbox = createSnapshotSandbox("atomic-status-");
	const mock = createMockMount();
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	const { stateDir } = await resolveWorktreeStateDir(sandbox.imageDir, mountA);
	return { sandbox, mock, snapshots, common, prepared, mountA, imageA: init.imagePath, stateDir };
}

async function save(env: Awaited<ReturnType<typeof savedChain>>, cwd: string, fill: number, chain = CHAIN) {
	const marker = await readChainMarker((await resolveWorktreeStateDir(env.sandbox.imageDir, cwd)).stateDir);
	writeImageBlock(marker!.imagePath, BLOCK * 4, fill);
	const saved = await saveSnapshot({ cwd, chain, ...env.common });
	if (!saved.saved) throw saved.error;
	return saved;
}

describe("the status report", () => {
	test("with snapshots on and no storage, still reports the folders it would use", async () => {
		const sandbox = createSnapshotSandbox("atomic-status-");
		const report = await snapshotStatus({
			cwd: sandbox.mount("a"),
			agentDir: sandbox.agentDir,
			env: {},
			snapshots: { on: true, imageDir: sandbox.imageDir, baseCacheDir: sandbox.baseCacheDir },
		});
		assert.equal(report.imageDir, sandbox.imageDir);
		assert.equal(report.baseCacheDir, sandbox.baseCacheDir);
		assert.equal(report.configError?.code, "no-storage");
	});

	test.skipIf(process.platform !== "linux")(
		"when a setting doesn't resolve, says what was asked for and why it doesn't work",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-status-");
			const report = await snapshotStatus({
				cwd: sandbox.mount("a"),
				agentDir: sandbox.agentDir,
				env: {},
				snapshots: { on: true, storage: sandbox.storeUrl, chunkSizeBytes: 1000 },
			});
			const { configError, ...rest } = report;
			assert.deepEqual(rest, {
				on: true,
				active: false,
				source: "sdk",
				imageFormat: "xfs-raw",
				turnEndSupported: false,
				turnEndNote: COULD_NOT_CHECK_QUICK_COPY,
			});
			assert.equal(configError?.code, "invalid-setting");
		},
	);

	test("when the settings can't be loaded at all, reports snapshots off by default", async () => {
		const sandbox = createSnapshotSandbox("atomic-status-");
		const report = await snapshotStatus({
			cwd: sandbox.mount("a"),
			agentDir: sandbox.agentDir,
			env: { [SOURCES]: "nonsense" },
		});
		assert.equal(report.on, false);
		assert.equal(report.source, "default");
		assert.equal(report.configError?.code, "invalid-setting");
	});

	test("names the chain of the worktree's record as the default when a chain setting isn't text", async () => {
		const env = await savedChain();
		const report = await snapshotStatus({
			cwd: env.mountA,
			...env.common,
			snapshots: { ...env.snapshots, chain: 42 as never },
		});
		assert.equal(report.chain, CHAIN);
		assert.equal(report.chainSource, "default");
	});

	test("says when the storage folder is on a read-only file system", async () => {
		const sandbox = createSnapshotSandbox("atomic-status-");
		const folder = resolve(sandbox.root, "read-only");
		mkdirSync(folder);
		fsFaults.readOnlyFolder = folder;
		const report = await snapshotStatus({
			cwd: sandbox.mount("a"),
			agentDir: sandbox.agentDir,
			env: {},
			snapshots: { on: true, storage: pathToFileURL(join(folder, "atomic-store")).toString() },
		});
		assert.deepEqual(report.configError, {
			code: "access-denied",
			message:
				`Atomic can't write to ${folder}: the file system is read-only. Make that folder writable, or choose a ` +
				"folder you own: for snapshot storage set snapshots.storage (for example `atomic snapshots on --storage " +
				"file://$HOME/atomic-snapshots`), and for worktree images set snapshots.imageDir.",
		});
	});

	test("stops at the root when no folder on the way up to the storage folder can be looked at", async () => {
		const sandbox = createSnapshotSandbox("atomic-status-");
		const storage = resolve(sandbox.root, "unreadable", "atomic-store");
		const root = parse(storage).root;
		fsFaults.unreadable = (path) => path === root || storage === path || storage.startsWith(`${path}${sep}`);
		fsFaults.readOnlyFolder = root;
		const report = await snapshotStatus({
			cwd: sandbox.mount("a"),
			agentDir: sandbox.agentDir,
			env: {},
			snapshots: { on: true, storage: pathToFileURL(storage).toString() },
		});
		assert.equal(report.configError?.code, "access-denied");
		assert.ok(
			report.configError?.message.startsWith(`Atomic can't write to ${root}: the file system is read-only.`),
			report.configError?.message,
		);
	});

	test.skipIf(process.platform !== "win32")(
		"says where it can't write when storage is on a drive that isn't there",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-status-");
			const drive = missingDrive();
			const report = await snapshotStatus({
				cwd: sandbox.mount("a"),
				agentDir: sandbox.agentDir,
				env: {},
				snapshots: { on: true, storage: `file:///${drive}:/atomic-store` },
			});
			assert.equal(report.configError?.code, "access-denied");
			assert.match(report.configError?.message ?? "", new RegExp(`^Atomic can't write to ${drive}:\\\\: `, "u"));
		},
	);

	test("names no last save for a worktree that was set up but never saved", async () => {
		const env = await savedChain();
		const report = await snapshotStatus({ cwd: env.mountA, ...env.common });
		assert.equal(report.chain, CHAIN);
		assert.equal("last" in report, false);
	});

	test("doesn't call a worktree whose image is gone, or whose mount can't be checked, not mounted", async () => {
		const env = await savedChain();
		const unsure: SnapshotMountController = {
			...env.mock.controller,
			isMounted: async () => {
				throw new Error("can't tell");
			},
		};
		const report = await snapshotStatus({
			cwd: env.mountA,
			...env.common,
			snapshots: { ...env.snapshots, mountController: unsure },
		});
		assert.equal("notMounted" in report, false);
		const notMounted: SnapshotMountController = { ...env.mock.controller, isMounted: async () => false };
		rmSync(env.imageA);
		const gone = await snapshotStatus({
			cwd: env.mountA,
			...env.common,
			snapshots: { ...env.snapshots, mountController: notMounted },
		});
		assert.equal("notMounted" in gone, false);
	});

	describe("lists a removed resume.setupCommand", () => {
		function setup() {
			const sandbox = createSnapshotSandbox("atomic-status-");
			const cwd = sandbox.mount("work");
			mkdirSync(cwd, { recursive: true });
			return { sandbox, cwd };
		}
		const removed = (report: Awaited<ReturnType<typeof snapshotStatus>>) =>
			(report.removedSettings ?? []).filter((notice) => notice.key === "resume.setupCommand");

		test("from the global settings, unless the global settings are left out", async () => {
			const { sandbox, cwd } = setup();
			writeJson(join(sandbox.agentDir, "settings.json"), { resume: { setupCommand: "npm ci" } });
			const status = (env: NodeJS.ProcessEnv) => snapshotStatus({ cwd, agentDir: sandbox.agentDir, env });
			const expected = [{ key: "resume.setupCommand", source: "global", message: REMOVED_SETUP_COMMAND }];
			assert.deepEqual(removed(await status({})), expected);
			assert.deepEqual(removed(await status({ [SOURCES]: "global" })), expected);
			assert.deepEqual(removed(await status({ [SOURCES]: "project" })), []);
		});

		test("only when it is set", async () => {
			const { sandbox, cwd } = setup();
			writeJson(join(sandbox.agentDir, "settings.json"), { resume: { other: true } });
			assert.deepEqual(removed(await snapshotStatus({ cwd, agentDir: sandbox.agentDir, env: {} })), []);
		});

		test("from a project the settings sources leave in alone", async () => {
			const { sandbox, cwd } = setup();
			writeJson(join(cwd, ".atomic", "settings.json"), { resume: { setupCommand: "npm ci" } });
			new ProjectTrustStore(sandbox.agentDir).set(cwd, true);
			assert.deepEqual(
				removed(await snapshotStatus({ cwd, agentDir: sandbox.agentDir, env: { [SOURCES]: "project" } })),
				[{ key: "resume.setupCommand", source: "project", message: REMOVED_SETUP_COMMAND }],
			);
		});

		test("from a trusted project's settings", async () => {
			const { sandbox, cwd } = setup();
			writeJson(join(cwd, ".atomic", "settings.json"), { resume: { setupCommand: "npm ci" } });
			new ProjectTrustStore(sandbox.agentDir).set(cwd, true);
			assert.deepEqual(removed(await snapshotStatus({ cwd, agentDir: sandbox.agentDir, env: {} })), [
				{ key: "resume.setupCommand", source: "project", message: REMOVED_SETUP_COMMAND },
			]);
		});
	});

	describe("says whether the worktree is behind its chain's head", () => {
		test("when the head has the worktree's generation but another snapshot", async () => {
			const env = await savedChain();
			const gen1 = await save(env, env.mountA, 0xaa);
			const marker = (await readChainMarker(env.stateDir))!;
			await writeChainMarker(env.stateDir, { ...marker, snapshotId: "snap-elsewhere" });
			const report = await snapshotStatus({ cwd: env.mountA, ...env.common });
			assert.equal(report.behind?.localGeneration, 1);
			assert.equal(report.behind?.headGeneration, 1);
			assert.equal(report.behind?.headSnapshotId, gen1.snapshotId);
		});

		test("not when the worktree is ahead of a head that went back", async () => {
			const env = await savedChain();
			await save(env, env.mountA, 0xaa);
			const headPath = join(env.sandbox.storeDir, "heads", `${CHAIN}.json`);
			const gen1Head = readFileSync(headPath);
			await save(env, env.mountA, 0xbb);
			writeFileSync(headPath, gen1Head);
			const report = await snapshotStatus({ cwd: env.mountA, ...env.common });
			assert.equal("behind" in report, false);
		});

		test("not when the status is asked for another chain", async () => {
			const env = await savedChain();
			await save(env, env.mountA, 0xaa);
			const mountB = env.sandbox.mount("b");
			await initSnapshotWorktree({
				cwd: mountB,
				baseId: env.prepared.base.baseId,
				chain: "other-chain",
				...env.common,
			});
			await save(env, mountB, 0xcc, "other-chain");
			await save(env, mountB, 0xdd, "other-chain");
			const report = await snapshotStatus({
				cwd: env.mountA,
				...env.common,
				snapshots: { ...env.snapshots, chain: "other-chain" },
			});
			assert.equal(report.chain, "other-chain");
			assert.equal("behind" in report, false);
		});
	});

	test("reports where prepared bases are kept, and how many generations are kept, only when set", async () => {
		const env = await savedChain();
		const baseStore = pathToFileURL(join(env.sandbox.root, "base-store")).href;
		const set = await snapshotStatus({
			cwd: env.mountA,
			...env.common,
			snapshots: { ...env.snapshots, baseStorage: baseStore, keepGenerations: 3 },
		});
		assert.equal(set.baseStorage, baseStore);
		assert.equal(set.baseStorageType, "local");
		assert.equal(set.keepGenerations, 3);
		const unset = await snapshotStatus({ cwd: env.mountA, ...env.common });
		assert.equal("baseStorage" in unset, false);
		assert.equal("keepGenerations" in unset, false);
	});

	test("reports the credential it was given", async () => {
		const sandbox = createSnapshotSandbox("atomic-status-");
		const report = await snapshotStatus({
			cwd: sandbox.mount("a"),
			agentDir: sandbox.agentDir,
			env: {},
			snapshots: {
				on: true,
				storage: sandbox.storeUrl,
				credential: { type: "azure-sas", sas: "sv=2024&sig=abc", expiresAt: "2030-01-01T00:00:00.000Z" },
			},
		});
		assert.deepEqual(report.credential, { type: "azure-sas", expiresAt: "2030-01-01T00:00:00.000Z", source: "sdk" });
	});

	test("uses the command line's snapshot flags as their layer, until they are cleared", async () => {
		const sandbox = createSnapshotSandbox("atomic-status-");
		const status = () => snapshotStatus({ cwd: sandbox.mount("a"), agentDir: sandbox.agentDir, env: {} });
		setCliSnapshotFlags({ chain: "chain-from-flags" });
		const flagged = await status();
		assert.equal(flagged.chain, "chain-from-flags");
		assert.equal(flagged.chainSource, "cli");
		setCliSnapshotFlags({});
		assert.equal("chain" in (await status()), false);
		setCliSnapshotFlags({ chain: "chain-from-flags" });
		setCliSnapshotFlags(undefined);
		assert.equal("chain" in (await status()), false);
	});

	test.skipIf(process.platform !== "linux")("leaves no folder of the store open", async () => {
		const env = await savedChain();
		await save(env, env.mountA, 0xaa);
		const storeDir = realpathSync(env.sandbox.storeDir);
		const openInStore = () =>
			readdirSync("/proc/self/fd").filter((fd) => {
				try {
					return readlinkSync(join("/proc/self/fd", fd)) === storeDir;
				} catch {
					return false;
				}
			}).length;
		const before = openInStore();
		await snapshotStatus({ cwd: env.mountA, ...env.common });
		assert.equal(openInStore(), before);
	});
});

describe("a worktree whose image is in another image folder", () => {
	const WORKTREE_FOLDER = `wt-${"0123456789abcdef01234567"}`;

	/** A controller that says `mountPoint` holds the image at `imagePath`, as after snapshots.imageDir changed. */
	function mountedFrom(imagePath: string | undefined): SnapshotMountController {
		return { ...createMockMount().controller, mountedImagePath: async () => imagePath };
	}

	async function statusWith(sandbox: SnapshotSandbox, cwd: string, controller: SnapshotMountController) {
		return snapshotStatus({
			cwd,
			agentDir: sandbox.agentDir,
			env: {},
			snapshots: { ...snapshotSettings(sandbox, controller) },
		});
	}

	test("is reported with how to keep or move it, and the command that unmounts it here", async () => {
		const sandbox = createSnapshotSandbox("atomic-status-");
		const cwd = sandbox.mount("a");
		const otherDir = join(sandbox.root, "old-images");
		const imagePath = join(otherDir, WORKTREE_FOLDER, "worktree.img");
		const unmount: Partial<Record<NodeJS.Platform, string>> = {
			linux: `sudo umount ${quoteShellWord(cwd)}`,
			darwin: `hdiutil detach ${quoteShellWord(cwd)}`,
			win32: `Dismount-DiskImage -ImagePath ${quoteShellWord(imagePath)}`,
		};
		const report = await statusWith(sandbox, cwd, mountedFrom(imagePath));
		assert.deepEqual(report.imageInOtherFolder, {
			imagePath,
			imageDir: otherDir,
			message:
				`${cwd} is a snapshot worktree whose image is in ${otherDir}, but snapshots.imageDir is now ` +
				`${sandbox.imageDir}, so Atomic doesn't save it. To keep using it, set snapshots.imageDir back to ${otherDir}. ` +
				`To move it to ${sandbox.imageDir}: with snapshots.imageDir set back, save it, set snapshots.imageDir to ` +
				`${sandbox.imageDir} again, unmount it (\`${unmount[process.platform]}\`), and from outside it run ` +
				`\`atomic snapshots restore --chain CHAIN_ID --into ${quoteShellWord(cwd)}\`.`,
		});
	});

	test("names the command that unmounts it on each system", () => {
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		const mountPoint = "/work/wt one";
		const imagePath = "/old images/wt-0123456789abcdef01234567/worktree.img";
		const commands = {
			linux: `sudo umount ${quoteShellWord(mountPoint, "linux")}`,
			darwin: `hdiutil detach ${quoteShellWord(mountPoint, "darwin")}`,
			win32: `Dismount-DiskImage -ImagePath ${quoteShellWord(imagePath, "win32")}`,
		};
		for (const [system, command] of Object.entries(commands)) {
			Object.defineProperty(process, "platform", { ...platform, value: system });
			let message: string;
			try {
				message = worktreeInOtherImageFolderMessage(mountPoint, "/images", { imagePath, imageDir: "/old images" });
			} finally {
				Object.defineProperty(process, "platform", platform);
			}
			assert.ok(
				message.includes(`, unmount it (\`${command}\`), and from outside it run `),
				`${system}: ${message}`,
			);
		}
	});

	for (const [label, imagePath] of [
		["a relative path", (_sandbox: SnapshotSandbox) => join("old-images", WORKTREE_FOLDER, "worktree.img")],
		[
			"an image in snapshots.imageDir",
			(sandbox: SnapshotSandbox) => join(sandbox.imageDir, WORKTREE_FOLDER, "worktree.img"),
		],
		[
			"a folder not named like a worktree's",
			(sandbox: SnapshotSandbox) => join(sandbox.root, "old", "images", "worktree.img"),
		],
		[
			"a name with more before it",
			(sandbox: SnapshotSandbox) => join(sandbox.root, "old", `x${WORKTREE_FOLDER}`, "worktree.img"),
		],
		[
			"a name with more after it",
			(sandbox: SnapshotSandbox) => join(sandbox.root, "old", `${WORKTREE_FOLDER}x`, "worktree.img"),
		],
	] as const) {
		test(`isn't reported for ${label}`, async () => {
			const sandbox = createSnapshotSandbox("atomic-status-");
			const report = await statusWith(sandbox, sandbox.mount("a"), mountedFrom(imagePath(sandbox)));
			assert.equal("imageInOtherFolder" in report, false);
		});
	}

	test("isn't reported for a worktree set up in snapshots.imageDir", async () => {
		const env = await savedChain();
		const elsewhere = join(env.sandbox.root, "old-images", WORKTREE_FOLDER, "worktree.img");
		const report = await snapshotStatus({
			cwd: env.mountA,
			...env.common,
			snapshots: {
				...env.snapshots,
				mountController: { ...env.mock.controller, mountedImagePath: async () => elsewhere },
			},
		});
		assert.equal("imageInOtherFolder" in report, false);
	});

	test("a save with only the settings files to go by says a folder that holds no image isn't a snapshot worktree", async () => {
		const sandbox = createSnapshotSandbox("atomic-status-");
		const cwd = sandbox.mount("a");
		writeJson(join(sandbox.agentDir, "settings.json"), {
			snapshots: {
				on: true,
				storage: sandbox.storeUrl,
				imageDir: sandbox.imageDir,
				baseCacheDir: sandbox.baseCacheDir,
			},
		});
		const saved = await saveSnapshotInternal({ cwd, agentDir: sandbox.agentDir, env: {} });
		assert.ok(!saved.saved);
		assert.equal(saved.error.code, "not-mounted");
	});

	test("a save of a folder that holds no image says it isn't a snapshot worktree", async () => {
		const sandbox = createSnapshotSandbox("atomic-status-");
		const cwd = sandbox.mount("a");
		const saved = await saveSnapshotInternal({
			cwd,
			agentDir: sandbox.agentDir,
			env: {},
			snapshots: snapshotSettings(sandbox, mountedFrom(undefined)),
		});
		assert.equal(saved.saved, false);
		assert.ok(!saved.saved);
		assert.equal(saved.error.code, "not-mounted");
		assert.equal(
			saved.error.message,
			`${cwd} isn't a snapshot worktree, so there is nothing to save. To make one, create a base with ` +
				"`atomic snapshots base create --repo <url>`, then run `atomic snapshots init --base <baseId> --worktree <dir>` " +
				"and work in that folder.",
		);
		assert.equal(saved.error.retryable, false);
	});
});

describe("whether a worktree takes turn-end snapshots", () => {
	test.skipIf(process.platform !== "linux")(
		"is decided for the worktree, with snapshots on and no storage yet",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-turn-end-");
			const support = await turnEndSnapshotSupport({
				cwd: sandbox.mount("a"),
				agentDir: sandbox.agentDir,
				env: {},
				snapshots: { on: true, imageDir: sandbox.imageDir },
			});
			assert.notEqual(support.quickCopy, undefined);
		},
	);

	test.skipIf(process.platform !== "linux")("reads the settings of the agent folder it is given", async () => {
		const sandbox = createSnapshotSandbox("atomic-turn-end-");
		const elsewhere = join(sandbox.root, "other-agent");
		writeJson(join(elsewhere, "settings.json"), { snapshots: { chunkSizeBytes: 1000 } });
		vi.stubEnv(ENV_AGENT_DIR, elsewhere);
		const support = await turnEndSnapshotSupport({
			cwd: sandbox.mount("a"),
			agentDir: sandbox.agentDir,
			env: {},
			snapshots: { imageDir: sandbox.imageDir },
		});
		assert.notEqual(support.quickCopy, undefined);
	});
});

describe("resolving snapshot settings", () => {
	test("an SDK storage tuning reaches the configuration", async () => {
		const sandbox = createSnapshotSandbox("atomic-settings-");
		const config = await resolveEffectiveSnapshotConfig({
			cwd: sandbox.mount("a"),
			agentDir: sandbox.agentDir,
			env: {},
			sdk: { on: true, storage: sandbox.storeUrl, tuning: { maxRetries: 2 } },
		});
		assert.equal(config.tuning.maxRetries, 2);
	});

	test("needs a storage location for snapshots that are on, unless the caller says otherwise", async () => {
		const sandbox = createSnapshotSandbox("atomic-settings-");
		const base = { cwd: sandbox.mount("a"), agentDir: sandbox.agentDir, env: {}, sdk: { on: true } };
		await assert.rejects(
			resolveEffectiveSnapshotConfig(base),
			(error: { code?: string }) => error.code === "no-storage",
		);
		const lenient = await resolveEffectiveSnapshotConfig({ ...base, requireStorageWhenEnabled: false });
		assert.equal(lenient.storage, undefined);
	});

	test("a chain the caller names wins over the SDK's chain when the command line passes its flags too", async () => {
		const sandbox = createSnapshotSandbox("atomic-settings-");
		const config = await resolveEffectiveSnapshotConfig({
			cwd: sandbox.mount("a"),
			agentDir: sandbox.agentDir,
			env: {},
			cli: {},
			sdk: { on: true, storage: sandbox.storeUrl, chain: "chain-sdk" },
			chainOverride: "chain-arg",
		});
		assert.equal(config.chain, "chain-arg");
	});

	test("a chain the caller names stays with the command line's flags when the settings sources leave the SDK out", async () => {
		const sandbox = createSnapshotSandbox("atomic-settings-");
		const config = await resolveEffectiveSnapshotConfig({
			cwd: sandbox.mount("a"),
			agentDir: sandbox.agentDir,
			env: { [SOURCES]: "cli" },
			cli: { on: true, storage: sandbox.storeUrl },
			chainOverride: "chain-arg",
		});
		assert.equal(config.chain, "chain-arg");
		assert.equal(config.chainSource, "cli");
	});

	test("opens no settings file when the settings sources leave out the global and the project settings", async () => {
		const sandbox = createSnapshotSandbox("atomic-settings-");
		const cwd = sandbox.mount("work");
		writeJson(join(sandbox.agentDir, "settings.json"), { snapshots: { chain: "global-chain" } });
		writeJson(join(cwd, ".atomic", "settings.json"), { snapshots: { chain: "project-chain" } });
		new ProjectTrustStore(sandbox.agentDir).set(cwd, true);
		fsFaults.opened = [];
		const config = await resolveEffectiveSnapshotConfig({
			cwd,
			agentDir: sandbox.agentDir,
			env: { [SOURCES]: "env,flags" },
			requireStorageWhenEnabled: false,
		});
		const opened = fsFaults.opened;
		fsFaults.opened = undefined;
		assert.equal(config.chainSource, "default");
		assert.deepEqual(
			opened.filter((path) => path.endsWith("settings.json")),
			[],
		);
	});

	describe("of a project", () => {
		function project(sandbox: SnapshotSandbox) {
			const cwd = sandbox.mount("work");
			writeJson(join(sandbox.agentDir, "settings.json"), { snapshots: { chain: "global-chain" } });
			writeJson(join(cwd, ".atomic", "settings.json"), { snapshots: { chain: "project-chain" } });
			return cwd;
		}
		const chainOf = async (sandbox: SnapshotSandbox, cwd: string, env: NodeJS.ProcessEnv = {}) =>
			(
				await resolveEffectiveSnapshotConfig({
					cwd,
					agentDir: sandbox.agentDir,
					env,
					requireStorageWhenEnabled: false,
				})
			).chain;

		test("count in a trusted project only when the settings sources allow the project", async () => {
			const sandbox = createSnapshotSandbox("atomic-settings-");
			const cwd = project(sandbox);
			new ProjectTrustStore(sandbox.agentDir).set(cwd, true);
			assert.equal(await chainOf(sandbox, cwd), "project-chain");
			assert.equal(await chainOf(sandbox, cwd, { [SOURCES]: "global,project" }), "project-chain");
			assert.equal(await chainOf(sandbox, cwd, { [SOURCES]: "global" }), "global-chain");
		});

		test("count in a project trusted by the global default", async () => {
			const sandbox = createSnapshotSandbox("atomic-settings-");
			const cwd = project(sandbox);
			writeJson(join(sandbox.agentDir, "settings.json"), {
				defaultProjectTrust: "always",
				snapshots: { chain: "global-chain" },
			});
			assert.equal(await chainOf(sandbox, cwd), "project-chain");
		});

		test("don't count in a project that only trusts itself", async () => {
			const sandbox = createSnapshotSandbox("atomic-settings-");
			const cwd = project(sandbox);
			writeJson(join(cwd, ".atomic", "settings.json"), {
				defaultProjectTrust: "always",
				snapshots: { chain: "project-chain" },
			});
			assert.equal(await chainOf(sandbox, cwd), "global-chain");
		});

		test("count when only the project is allowed", async () => {
			const sandbox = createSnapshotSandbox("atomic-settings-");
			const cwd = project(sandbox);
			new ProjectTrustStore(sandbox.agentDir).set(cwd, true);
			assert.equal(await chainOf(sandbox, cwd, { [SOURCES]: "project" }), "project-chain");
		});

		test("take the settings sources from the environment given, not the process's", async () => {
			const sandbox = createSnapshotSandbox("atomic-settings-");
			const cwd = project(sandbox);
			new ProjectTrustStore(sandbox.agentDir).set(cwd, true);
			vi.stubEnv(SOURCES, "global");
			assert.equal(await chainOf(sandbox, cwd, {}), "project-chain");
		});

		test("the global settings count when only they are allowed", async () => {
			const sandbox = createSnapshotSandbox("atomic-settings-");
			const cwd = project(sandbox);
			assert.equal(await chainOf(sandbox, cwd, { [SOURCES]: "global" }), "global-chain");
		});
	});
});

/** A drive letter with no drive behind it. */
function missingDrive(): string {
	for (const letter of "QRSTUVWXYZ") if (!existsSync(`${letter}:\\`)) return letter;
	throw new Error("every drive letter from Q to Z is in use");
}
