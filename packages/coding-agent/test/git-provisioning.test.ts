import assert from "node:assert/strict";
import { spawnSync as runProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative } from "node:path";
import type { SpawnSyncReturns } from "child_process";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, it, onTestFinished, vi } from "vitest";
import { keptExitedPid } from "../../../test/helpers/exited-process.js";
import { ENV_AGENT_DIR, ENV_OFFLINE, VERSION } from "../src/config.js";
import { isPathInside } from "../src/utils/path-inside.js";
import { getPiUserAgent } from "../src/utils/pi-user-agent.js";
import type { ToolStatus } from "../src/utils/tools-manager.js";

// The simulated platform's programs are the mocked child processes, so every helper is found under its own name.
vi.mock("../src/utils/helper-command.ts", () => ({
	findHelperExecutable: (name: string) => name,
	findHelperExecutableAsync: async (name: string) => name,
	helperLaunch: (name: string) => ({ file: name }),
	helperLaunchAsync: async (name: string) => ({ file: name }),
	missingHelperOptions: () => ({}),
}));

type GitErrors = typeof import("../src/utils/git-errors.js");

type ToolsManager = typeof import("../src/utils/tools-manager.js");
type ProbeAnswer = { readonly status: number; readonly stdout: string };

const mocks = vi.hoisted(() => ({
	arch: vi.fn<typeof import("node:os").arch>(),
	platform: vi.fn<typeof import("node:os").platform>(),
	probes: new Map<string, ProbeAnswer>(),
	spawnSyncCommands: [] as string[],
	spawnSyncOptions: [] as { command: string; options: { timeout?: number; env?: NodeJS.ProcessEnv } }[],
	readdirSync: vi.fn(),
	rmSync: vi.fn(),
	renameSync: vi.fn(),
	writeFileSync: vi.fn(),
	existsSync: vi.fn(),
	statSync: vi.fn(),
	osRelease: undefined as import("../src/utils/git-install-command.js").OsRelease | undefined,
	osReleaseReads: 0,
	lock: undefined as
		| ((
				actual: typeof import("proper-lockfile"),
				file: string,
				options: import("proper-lockfile").LockOptions,
		  ) => Promise<() => Promise<void>>)
		| undefined,
	writeFile: vi.fn(),
	actualFs: undefined as typeof import("fs") | undefined,
	/** Wraps the async file operations the code under test makes, to stall or stop them. */
	fsGate: undefined as ((op: string, path: string, run: () => Promise<unknown>) => Promise<unknown>) | undefined,
}));

function gated<T>(op: string, path: string, run: () => T | Promise<T>): Promise<T> {
	const go = async () => run();
	return (mocks.fsGate === undefined ? go() : mocks.fsGate(op, path, go)) as Promise<T>;
}

vi.mock("os", async () => {
	const actual = await vi.importActual<typeof import("os")>("os");
	return { ...actual, arch: mocks.arch, platform: mocks.platform };
});

vi.mock("child_process", async () => {
	const actual = await vi.importActual<typeof import("child_process")>("child_process");
	const spawnSync = (command: string, args: readonly string[], options: object): SpawnSyncReturns<string> => {
		mocks.spawnSyncCommands.push(command);
		mocks.spawnSyncOptions.push({ command, options });
		const probe = mocks.probes.get(command);
		if (probe !== undefined && args[0] === "--version")
			return { pid: 9_999_999, output: [], stdout: probe.stdout, stderr: "", status: probe.status, signal: null };
		return actual.spawnSync(command, [...args], options) as SpawnSyncReturns<string>;
	};
	const execFile = (
		command: string,
		args: readonly string[],
		options: { timeout?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
		callback?: (error: (Error & { code?: number | string }) | null, stdout: string, stderr: string) => void,
	) => {
		if (options?.signal === undefined) {
			mocks.spawnSyncCommands.push(command);
			mocks.spawnSyncOptions.push({ command, options });
			const probe = mocks.probes.get(command);
			if (probe !== undefined && args[0] === "--version") {
				const err =
					probe.status === 0
						? null
						: Object.assign(new Error(`exited with status ${probe.status}`), { code: probe.status });
				callback?.(err, probe.stdout, "");
				return;
			}
		}
		return actual.execFile(command, [...args], options, callback as never);
	};
	return { ...actual, spawnSync, execFile };
});

vi.mock("../src/utils/git-install-command.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/utils/git-install-command.js")>()),
	readOsRelease: () => {
		mocks.osReleaseReads += 1;
		return mocks.osRelease;
	},
	readOsReleaseAsync: async () => {
		mocks.osReleaseReads += 1;
		return mocks.osRelease;
	},
}));

vi.mock("fs/promises", async () => {
	const actual = await vi.importActual<typeof import("fs/promises")>("fs/promises");
	mocks.writeFile.mockImplementation(actual.writeFile);
	return {
		...actual,
		access: async (path: string) => {
			if (!mocks.existsSync(path)) {
				throw Object.assign(new Error(`ENOENT: no such file or directory, access '${path}'`), { code: "ENOENT" });
			}
		},
		stat: async (path: string, options?: object) =>
			gated("stat", path, () => {
				const stats = mocks.statSync(path, options);
				if (stats === undefined) {
					throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${path}'`), {
						code: "ENOENT",
					});
				}
				return stats;
			}),
		readdir: async (path: string, options?: object) => gated("readdir", path, () => mocks.readdirSync(path, options)),
		rm: async (path: string, options?: object) => gated("rm", path, () => mocks.rmSync(path, options)),
		rename: async (from: string, to: string) => gated("rename", from, () => mocks.renameSync(from, to)),
		mkdir: async (path: string, options?: object) => gated("mkdir", path, () => actual.mkdir(path, options)),
		writeFile: async (path: string, data: unknown, ...rest: unknown[]) => {
			if (typeof data === "string") {
				return mocks.writeFileSync(path, data, ...rest);
			}
			return mocks.writeFile(path, data, ...rest);
		},
	};
});

vi.mock("fs", async () => {
	const actual = await vi.importActual<typeof import("fs")>("fs");
	mocks.actualFs = actual;
	return {
		...actual,
		existsSync: mocks.existsSync,
		statSync: mocks.statSync,
		readdirSync: mocks.readdirSync,
		rmSync: mocks.rmSync,
		renameSync: mocks.renameSync,
		writeFileSync: mocks.writeFileSync,
	};
});

vi.mock("proper-lockfile", async () => {
	const actual = await vi.importActual<typeof import("proper-lockfile")>("proper-lockfile");
	const real = (actual as typeof actual & { default?: typeof actual }).default ?? actual;
	const lock = (file: string, options: import("proper-lockfile").LockOptions) =>
		mocks.lock === undefined ? real.lock(file, options) : mocks.lock(real, file, options);
	return { ...real, lock, default: { ...real, lock } };
});

const isWindows = process.platform === "win32";
const HOST_INSTALL_COMMAND: string | undefined = (
	{ win32: "winget install --id Git.Git -e --source winget", darwin: "xcode-select --install" } as Record<
		string,
		string
	>
)[process.platform];
const hostInstallField: { readonly installCommand?: string } =
	HOST_INSTALL_COMMAND === undefined ? {} : { installCommand: HOST_INSTALL_COMMAND };
const hostInstallAdvice =
	HOST_INSTALL_COMMAND === undefined
		? "your system package manager (https://git-scm.com/downloads)"
		: `\`${HOST_INSTALL_COMMAND}\``;
function hostTag(): string {
	const pidNamespace = existsSync("/proc/self/ns/pid") ? readlinkSync("/proc/self/ns/pid") : "";
	return createHash("sha256").update(`${hostname()}\0${pidNamespace}`).digest("hex").slice(0, 8);
}
/** Node timers may fire up to a millisecond before `Date.now()` shows the full delay. */
const TIMER_EARLY_FIRE_TOLERANCE_MS = 2;
const ORIGINAL_PATH = process.env.PATH ?? "";
const HELPER_TOOLS = ["tar", "gzip", "sleep", "rm", "dirname", "touch", "mkfifo"] as const;

function helperToolsDir(): string {
	const dir = join(tempDir, "helper-tools");
	mkdirSync(dir, { recursive: true });
	if (isWindows) return dir;
	for (const tool of HELPER_TOOLS) {
		const located = runProcess("sh", ["-c", `command -v ${tool}`], {
			encoding: "utf-8",
			env: { PATH: ORIGINAL_PATH },
		});
		const target = String(located.stdout).trim();
		if (target.startsWith("/") && !existsSync(join(dir, tool))) symlinkSync(target, join(dir, tool));
	}
	return dir;
}
function executableName(): string {
	return mocks.platform() === "win32" ? "git.exe" : "git";
}

let tempDir: string;
let agentDir: string;
let installDir: string;
let tools: ToolsManager;
let GitProvisionConfigError: GitErrors["GitProvisionConfigError"];
let GitProvisionTimeoutError: GitErrors["GitProvisionTimeoutError"];
let GitUnavailableError: GitErrors["GitUnavailableError"];
let isGitProvisionError: GitErrors["isGitProvisionError"];
let isGitUnavailableError: GitErrors["isGitUnavailableError"];
let rehydrateGitProvisionError: GitErrors["rehydrateGitProvisionError"];

function makeSystemGit(version: string | undefined, status = 0): string {
	const dir = mkdtempSync(join(tempDir, "system-"));
	const path = join(dir, executableName());
	writeFileSync(path, "#!/bin/sh\nexit 0\n");
	chmodSync(path, 0o755);
	mocks.probes.set(path, { status, stdout: version === undefined ? "not git\n" : `git version ${version}\n` });
	return path;
}

function usePath(...dirs: string[]): void {
	vi.stubEnv("PATH", dirs.join(delimiter));
}

function provisionedExecutable(root = installDir): string {
	return isWindows ? join(root, "cmd", "git.exe") : join(root, "bin", "git");
}

/** Record that the install under test is the pinned release, as a finished install does. */
function markCurrentInstall(): void {
	const marker = tools.getGitReleaseMarker();
	if (marker !== undefined) writeFileSync(join(installDir, ".atomic-git-release.json"), JSON.stringify(marker));
}

function makeProvisionedGit(version = "2.56.0"): string {
	const executable = provisionedExecutable();
	mkdirSync(join(executable, ".."), { recursive: true });
	writeFileSync(executable, "#!/bin/sh\nexit 0\n");
	chmodSync(executable, 0o755);
	mocks.probes.set(executable, { status: 0, stdout: `git version ${version}\n` });
	markCurrentInstall();
	return executable;
}

interface FakeRelease {
	readonly bytes: Buffer;
	readonly release: import("../src/utils/tools-manager.js").GitRelease;
}

function archiveOf(populate: (root: string) => void): Buffer {
	const source = mkdtempSync(join(tempDir, "archive-src-"));
	populate(source);
	const archive = join(tempDir, `archive-${Math.random().toString(36).slice(2)}.tar.gz`);
	const result = runProcess("tar", ["czf", archive, "-C", source, "."], {
		env: { ...process.env, PATH: ORIGINAL_PATH },
	});
	assert.equal(result.status, 0, String(result.stderr));
	return readFileSync(archive);
}

function gitScript(body: string): (root: string) => void {
	return (root) => {
		for (const dir of ["bin", "libexec/git-core", "share/git-core/templates", "etc", "ssl"])
			mkdirSync(join(root, dir), { recursive: true });
		writeFileSync(join(root, "bin", "git"), `#!/bin/sh\n[ "$1" = "--version" ] || exit 64\n${body}\n`);
		chmodSync(join(root, "bin", "git"), 0o755);
		writeFileSync(join(root, "etc", "gitconfig"), "");
		writeFileSync(join(root, "ssl", "cacert.pem"), "");
	};
}

function releaseFor(
	bytes: Buffer,
	sha256 = createHash("sha256").update(bytes).digest("hex"),
	tag = "v0.0.0-test",
): FakeRelease {
	const asset = { name: "fake-git.tar.gz", sha256 };
	return {
		bytes,
		release: {
			repo: "example/fake-git",
			tag,
			version: "2.56.0",
			assets: {
				"darwin-x64": asset,
				"darwin-arm64": asset,
				"linux-x64": asset,
				"linux-arm64": asset,
				"linux-arm": asset,
				"win32-x64": asset,
				"win32-arm64": asset,
				"win32-ia32": asset,
			},
		},
	};
}

function serveArchive(bytes: Buffer) {
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		if (
			/^https:\/\/github\.com\/example\/fake-git\/releases\/download\/[^/]+\/fake-git\.tar\.gz$/.test(String(input))
		)
			return new Response(new Uint8Array(bytes));
		return new Response("unexpected", { status: 404 });
	});
}

/**
 * Serves the fake release's download once `release` is called, so a test can act while the download is under way:
 * `requested` settles when the download starts, after its callers were told it is downloading.
 */
function holdDownload(bytes: Buffer) {
	const requested = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
		requested.resolve();
		await released.promise;
		return new Response(new Uint8Array(bytes));
	});
	return {
		requested: requested.promise,
		release: () => released.resolve(),
		calls: () => fetchMock.mock.calls.length,
	};
}

function listLinuxLibraryDirectories(listing: Readonly<Record<string, readonly string[]>>): void {
	mocks.readdirSync.mockImplementation((path: string) => listing[path] ?? []);
	const actualExists = mocks.actualFs?.existsSync;
	mocks.existsSync.mockImplementation((path: string) => (path in listing ? true : (actualExists?.(path) ?? false)));
}

function treatFilesAsExecutable(): void {
	const actualStat = mocks.actualFs?.statSync;
	mocks.statSync.mockImplementation((path: string, options?: object) => {
		const stats = (
			actualStat as (
				path: string,
				options?: object,
			) => import("node:fs").Stats | import("node:fs").BigIntStats | undefined
		)(path, options);
		if (stats === undefined) return undefined;
		const mode = typeof stats.mode === "bigint" ? stats.mode | 0o111n : stats.mode | 0o111;
		return Object.assign(Object.create(stats), { mode });
	});
}

/**
 * Answer every later `stat` of `paths` with what it reports now, so the files stay unchanged as Atomic sees them. On
 * Windows, a scanner or indexer can update a freshly written file's change time after the test wrote it. Atomic then
 * correctly sees a changed git and probes it again.
 */
function freezeStats(...paths: string[]): void {
	const actualStat = mocks.actualFs!.statSync as (
		path: string,
		options?: object,
	) => import("node:fs").Stats | import("node:fs").BigIntStats | undefined;
	const frozenPlain = new Map(paths.map((path) => [path, actualStat(path)]));
	const frozenBigInt = new Map(paths.map((path) => [path, actualStat(path, { bigint: true })]));
	mocks.statSync.mockImplementation((path: string, options?: { bigint?: boolean }) => {
		const key = String(path);
		if (!frozenPlain.has(key)) return actualStat(path, options);
		return options?.bigint === true ? frozenBigInt.get(key) : frozenPlain.get(key);
	});
}

function leftovers(): string[] {
	const binDir = join(agentDir, "bin");
	return existsSync(binDir) ? readdirSync(binDir).filter((name) => name !== "git") : [];
}

beforeEach(async () => {
	tempDir = mkdtempSync(join(tmpdir(), "atomic-git-provision-"));
	agentDir = join(tempDir, "agent");
	installDir = join(agentDir, "bin", "git");
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	vi.stubEnv(ENV_OFFLINE, "");
	vi.stubEnv("PI_OFFLINE", "");
	vi.stubEnv("GIT_SSL_CAINFO", undefined);
	vi.stubEnv("GIT_CONFIG_SYSTEM", undefined);
	vi.stubEnv("GIT_EXEC_PATH", undefined);
	usePath(helperToolsDir());
	mocks.arch.mockReset();
	mocks.arch.mockReturnValue(process.arch);
	mocks.platform.mockReset();
	mocks.platform.mockReturnValue(process.platform);
	mocks.probes.clear();
	mocks.spawnSyncCommands.length = 0;
	vi.resetModules();
	tools = await import("../src/utils/tools-manager.js");
	({
		GitProvisionConfigError,
		GitProvisionTimeoutError,
		GitUnavailableError,
		isGitProvisionError,
		isGitUnavailableError,
		rehydrateGitProvisionError,
	} = await import("../src/utils/git-errors.js"));
	const actualFs = mocks.actualFs ?? (await vi.importActual<typeof import("fs")>("fs"));
	mocks.readdirSync.mockReset();
	mocks.readdirSync.mockImplementation(actualFs.readdirSync);
	mocks.rmSync.mockReset();
	mocks.rmSync.mockImplementation(actualFs.rmSync);
	mocks.renameSync.mockReset();
	mocks.renameSync.mockImplementation(actualFs.renameSync);
	mocks.osRelease = undefined;
	mocks.osReleaseReads = 0;
	mocks.writeFileSync.mockReset();
	mocks.writeFileSync.mockImplementation(actualFs.writeFileSync);
	mocks.existsSync.mockReset();
	mocks.existsSync.mockImplementation(actualFs.existsSync);
	mocks.statSync.mockReset();
	mocks.statSync.mockImplementation(actualFs.statSync);
	mocks.spawnSyncOptions.length = 0;
	mocks.lock = undefined;
	mocks.fsGate = undefined;
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(tempDir, { recursive: true, force: true });
});

describe("git target mapping (#4322)", () => {
	it.each([
		["darwin", "x64", "darwin-x64", "dugite-native-v2.56.0-a44aeca-macOS-x64.tar.gz"],
		["darwin", "arm64", "darwin-arm64", "dugite-native-v2.56.0-a44aeca-macOS-arm64.tar.gz"],
		["linux", "x64", "linux-x64", "dugite-native-v2.56.0-a44aeca-ubuntu-x64.tar.gz"],
		["linux", "arm64", "linux-arm64", "dugite-native-v2.56.0-a44aeca-ubuntu-arm64.tar.gz"],
		["linux", "arm", "linux-arm", "dugite-native-v2.56.0-a44aeca-ubuntu-arm.tar.gz"],
		["win32", "x64", "win32-x64", "dugite-native-v2.56.0-a44aeca-windows-x64.tar.gz"],
		["win32", "arm64", "win32-arm64", "dugite-native-v2.56.0-a44aeca-windows-arm64.tar.gz"],
		["win32", "ia32", "win32-ia32", "dugite-native-v2.56.0-a44aeca-windows-x86.tar.gz"],
	])("maps %s/%s to the pinned %s asset", (plat, architecture, key, asset) => {
		const resolution = tools.getGitDistributionTarget(plat, architecture, { family: "glibc", version: "2.39" });
		assert.ok(resolution.supported);
		assert.equal(resolution.target.key, key);
		assert.equal(resolution.target.asset, asset);
		assert.equal(
			resolution.target.url,
			`https://github.com/desktop/dugite-native/releases/download/v2.56.0-2/${asset}`,
		);
		assert.match(resolution.target.sha256, /^[0-9a-f]{64}$/);
	});

	it("pins every SHA-256 in source", () => {
		assert.deepEqual(
			Object.fromEntries(Object.entries(tools.GIT_RELEASE.assets).map(([key, asset]) => [key, asset.sha256])),
			{
				"darwin-x64": "52cc663281e1ec2f1d76ba781193ca4847e62dbbf767f6c99ec9ec5b978a7659",
				"darwin-arm64": "1110de343de11cc6f469b782b60f36217b9199b5e06875dd65baa26dd60563c7",
				"linux-x64": "1efd8ce0516b670b6b6d0f49ecaf395ceb8cf7fff3f5857259763d97a1238df9",
				"linux-arm64": "d5ce120515bf3013a014e6a918aa87ec0f7a6f5f9687c48d50127e637cb9b6c2",
				"linux-arm": "7a14edae189f791e64f8d037c8e3830acd648cd1ad891db40c8d6469d33b36cd",
				"win32-x64": "f1e17876337d7be143e5d51976da36643d65528125cfbc14d57f171de0fd5f14",
				"win32-arm64": "1834e7817589f25f97ae0f309ef4733578a6b8dbd438ed29f898d075e6ead4c2",
				"win32-ia32": "ef98c4e84c916e95ee1b3c894240f37db264b06265999e841a6eb54822899da4",
			},
		);
		assert.equal(tools.GIT_RELEASE.tag, "v2.56.0-2");
	});

	it.each([
		["linux", "x64", { family: "musl" }, { reason: "musl", libc: "musl", installCommand: "apk add git" }],
		["linux", "riscv64", { family: "musl" }, { reason: "musl", libc: "musl", installCommand: "apk add git" }],
		["linux", "x64", { family: "glibc", version: "2.31" }, { reason: "glibc-too-old", libc: "glibc 2.31" }],
		["linux", "arm64", { family: "glibc", version: "2.4" }, { reason: "glibc-too-old", libc: "glibc 2.4" }],
		["linux", "ia32", { family: "glibc" }, { reason: "architecture" }],
		["linux", "ppc64", { family: "glibc", version: "2.39" }, { reason: "architecture" }],
		["darwin", "ia32", undefined, { reason: "architecture", installCommand: "xcode-select --install" }],
		[
			"win32",
			"arm",
			undefined,
			{ reason: "architecture", installCommand: "winget install --id Git.Git -e --source winget" },
		],
		["android", "arm64", undefined, { reason: "platform", installCommand: "pkg install git" }],
		["freebsd", "x64", undefined, { reason: "platform", installCommand: "pkg install git" }],
		["openbsd", "x64", undefined, { reason: "platform", installCommand: "pkg_add git" }],
		["aix", "ppc64", undefined, { reason: "platform" }],
		["sunos", "x64", undefined, { reason: "platform", installCommand: "pkg install developer/versioning/git" }],
	] as const)("refuses %s/%s (%o) without falling back to another build", (plat, architecture, libc, expected) => {
		const resolution = tools.getGitDistributionTarget(plat, architecture, libc);
		assert.equal(resolution.supported, false);
		assert.deepEqual(resolution.supported ? undefined : resolution.fields, {
			code: "unsupported-platform",
			platform: plat,
			arch: architecture,
			...expected,
		});
	});

	it.each(["2.34", "2.35", "3.0"])("accepts glibc %s", (version) => {
		assert.ok(tools.getGitDistributionTarget("linux", "x64", { family: "glibc", version }).supported);
	});

	it.each([
		["git version 2.39.5 (Apple Git-154)", "2.39.5"],
		["git version 2.45.1.windows.1", "2.45.1"],
		["git version 2.30", "2.30.0"],
		["  git version 2.56.0\n", "2.56.0"],
		["version 2.30.0", undefined],
		["fatal: not a git version", undefined],
		["", undefined],
	])("parses %j as %s", (output, expected) => {
		assert.equal(tools.parseGitVersion(output), expected);
	});
});

describe("git resolution (#4322)", () => {
	it("prefers a system git at the minimum over the provisioned copy, without networking", async () => {
		const systemGit = makeSystemGit("2.30.0");
		makeProvisionedGit();
		usePath(join(systemGit, ".."));
		const fetchMock = vi.spyOn(globalThis, "fetch");

		const git = await tools.resolveGit();

		assert.equal(git.source, "system");
		assert.equal(git.path, systemGit);
		assert.equal(git.version, "2.30.0");
		assert.equal(git.env.GIT_EXEC_PATH, undefined);
		assert.deepEqual(await tools.getToolEnv("git"), {});
		assert.equal(await tools.getToolPath("git"), systemGit);
		assert.equal(fetchMock.mock.calls.length, 0);
	});

	it("answers getToolPath for a tool other than git, without resolving git", async () => {
		mocks.probes.set("rg", { status: 0, stdout: "ripgrep 1.0\n" });
		const fetchMock = vi.spyOn(globalThis, "fetch");

		assert.equal(await tools.getToolPath("rg"), "rg");

		assert.equal(fetchMock.mock.calls.length, 0);
		assert.equal(
			mocks.spawnSyncCommands.some((command) => command.includes("git")),
			false,
		);
	});

	it("resolves installed git asynchronously without downloading via resolveInstalledGit", async () => {
		await assert.rejects(
			() => tools.resolveInstalledGit(),
			(thrown: Error) => isGitUnavailableError(thrown) && thrown.code === "not-installed",
		);
		const executable = makeProvisionedGit("2.56.0");
		const resolved = await tools.resolveInstalledGit();
		assert.equal(resolved.source, "provisioned");
		assert.equal(resolved.path, executable);
		assert.equal(resolved.version, "2.56.0");
	});

	it.each([
		["below the minimum", "2.29.9", 0, { problem: "below-minimum", version: "2.29.9" }],
		["failing its probe", "2.40.0", 1, { problem: "probe-failed" }],
		["printing no version", undefined, 0, { problem: "probe-failed" }],
	] as const)("uses the provisioned copy over a system git %s", async (_label, version, status, rejected) => {
		const systemGit = makeSystemGit(version, status);
		const executable = makeProvisionedGit();
		usePath(join(systemGit, ".."));

		const git = await tools.resolveGit();

		assert.equal(git.source, "provisioned");
		assert.equal(git.path, executable);
		assert.equal(git.version, "2.56.0");
		vi.stubEnv(ENV_OFFLINE, "1");
		rmSync(installDir, { recursive: true });
		const error = await tools.resolveGit().then(
			() => undefined,
			(caught: Error) => caught,
		);
		assert.ok(isGitUnavailableError(error));
		assert.deepEqual(error.fields.systemGit, { path: systemGit, ...rejected });
	});

	it("returns the portable environment for a provisioned git and keeps caller CA and config", async () => {
		const executable = makeProvisionedGit();
		const git = await tools.resolveGit();
		const layoutRoot = installDir;
		const expected: Record<string, string> = isWindows
			? {
					GIT_EXEC_PATH: join(
						layoutRoot,
						process.arch === "arm64" ? "clangarm64" : process.arch === "ia32" ? "mingw32" : "ucrt64",
						"libexec",
						"git-core",
					),
					GIT_TEMPLATE_DIR: join(
						layoutRoot,
						process.arch === "arm64" ? "clangarm64" : process.arch === "ia32" ? "mingw32" : "ucrt64",
						"share",
						"git-core",
						"templates",
					),
					GIT_SSL_CAINFO: join(
						layoutRoot,
						process.arch === "arm64" ? "clangarm64" : process.arch === "ia32" ? "mingw32" : "ucrt64",
						"etc",
						"ssl",
						"certs",
						"ca-bundle.crt",
					),
					GIT_CONFIG_COUNT: "1",
					GIT_CONFIG_KEY_0: "core.longpaths",
					GIT_CONFIG_VALUE_0: "true",
				}
			: {
					GIT_EXEC_PATH: join(layoutRoot, "libexec", "git-core"),
					GIT_TEMPLATE_DIR: join(layoutRoot, "share", "git-core", "templates"),
					GIT_CONFIG_SYSTEM: join(layoutRoot, "etc", "gitconfig"),
					...(process.platform === "linux" ? { GIT_SSL_CAINFO: join(layoutRoot, "ssl", "cacert.pem") } : {}),
				};
		assert.equal(git.path, executable);
		assert.deepEqual(await tools.getToolEnv("git"), expected);
		for (const [key, value] of Object.entries(expected)) assert.equal(git.env[key], value);
		assert.deepEqual(Object.keys(git.env).sort(), Object.keys({ ...process.env, ...expected }).sort());

		vi.stubEnv("GIT_SSL_CAINFO", "/etc/corp-ca.pem");
		vi.stubEnv("GIT_CONFIG_SYSTEM", "/etc/corp-gitconfig");
		const env = await tools.getToolEnv("git");
		assert.equal(env.GIT_SSL_CAINFO, undefined);
		assert.equal(env.GIT_CONFIG_SYSTEM, undefined);
		assert.equal((await tools.resolveGit()).env.GIT_SSL_CAINFO, "/etc/corp-ca.pem");
		assert.deepEqual(await tools.getToolEnv("fd"), {});
	});

	it("does not mistake Atomic's own portable git on PATH for a system git", async () => {
		const executable = makeProvisionedGit();
		usePath(join(executable, ".."));
		const git = await tools.resolveGit();
		assert.equal(git.source, "provisioned");
		assert.equal(tools.getGitShellEnvironment(process.env)?.pathEntry, join(executable, ".."));
	});

	it("rejects with an offline GitUnavailableError before any download or extra probe", async () => {
		vi.stubEnv(ENV_OFFLINE, "1");
		const fetchMock = vi.spyOn(globalThis, "fetch");
		const error = await tools.resolveGit().catch((caught: Error) => caught);
		assert.ok(error instanceof GitUnavailableError);
		assert.equal(error.code, "offline");
		assert.deepEqual(error.fields, {
			code: "offline",
			offlineVariable: "ATOMIC_OFFLINE",
			platform: process.platform,
			arch: process.arch,
			...hostInstallField,
		});
		assert.equal(
			error.hint,
			`Unset ATOMIC_OFFLINE so Atomic can download a portable git, or install git 2.30.0 or newer with ${hostInstallAdvice}.`,
		);
		assert.equal(fetchMock.mock.calls.length, 0);
		assert.equal(mocks.spawnSyncCommands.length, 0);
		assert.equal(existsSync(join(agentDir, "bin")), false);
	});

	it("still resolves an installed portable git offline", async () => {
		vi.stubEnv(ENV_OFFLINE, "1");
		const executable = makeProvisionedGit();
		assert.equal((await tools.resolveGit()).path, executable);
		assert.equal(tools.resolveGitSync().path, executable);
	});

	it("fails fast on Alpine with the apk install command and downloads nothing", async () => {
		mocks.platform.mockReturnValue("linux");
		mocks.arch.mockReturnValue("x64");
		vi.spyOn(process.report, "getReport").mockReturnValue({ header: {} });
		listLinuxLibraryDirectories({ "/lib": ["ld-musl-x86_64.so.1", "libc.musl-x86_64.so.1"] });
		const fetchMock = vi.spyOn(globalThis, "fetch");

		const error = await tools.resolveGit().catch((caught: Error) => caught);

		assert.ok(isGitUnavailableError(error));
		assert.equal(error.code, "unsupported-platform");
		assert.deepEqual(error.fields, {
			code: "unsupported-platform",
			reason: "musl",
			platform: "linux",
			arch: "x64",
			libc: "musl",
			installCommand: "apk add git",
		});
		assert.equal(error.hint, "Install git 2.30.0 or newer with `apk add git`.");
		assert.equal(fetchMock.mock.calls.length, 0);
		assert.equal(mocks.spawnSyncCommands.length, 0);
		assert.throws(
			() => tools.resolveGitSync(),
			(thrown: Error) => isGitUnavailableError(thrown) && thrown.code === "unsupported-platform",
		);
	});

	it("uses a system git on Alpine", async () => {
		mocks.platform.mockReturnValue("linux");
		vi.spyOn(process.report, "getReport").mockReturnValue({ header: {} });
		listLinuxLibraryDirectories({ "/lib": ["ld-musl-x86_64.so.1"] });
		treatFilesAsExecutable();
		const systemGit = makeSystemGit("2.47.1");
		usePath(join(systemGit, ".."));
		assert.equal((await tools.resolveGit()).path, systemGit);
	});

	it("detects glibc from the runtime report before looking for a musl loader", () => {
		vi.spyOn(process.report, "getReport").mockReturnValue({ header: { glibcVersionRuntime: "2.36" } });
		listLinuxLibraryDirectories({ "/lib": ["ld-musl-x86_64.so.1"] });
		assert.deepEqual(tools.detectLinuxLibc(), { family: "glibc", version: "2.36" });
	});

	it("assumes glibc when neither the report nor a musl loader says otherwise", () => {
		vi.spyOn(process.report, "getReport").mockReturnValue({ header: {} });
		listLinuxLibraryDirectories({ "/lib": ["ld-linux-x86-64.so.2"] });
		assert.deepEqual(tools.detectLinuxLibc(), { family: "glibc" });
		listLinuxLibraryDirectories({ "/lib": ["ld-musl-aarch64.so.1"] });
		assert.deepEqual(tools.detectLinuxLibc(), { family: "glibc" });
	});

	it("rejects a too-old glibc before downloading", async () => {
		mocks.platform.mockReturnValue("linux");
		vi.spyOn(process.report, "getReport").mockReturnValue({ header: { glibcVersionRuntime: "2.31" } });
		const fetchMock = vi.spyOn(globalThis, "fetch");
		const error = await tools.resolveGit().catch((caught: Error) => caught);
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.code, "unsupported-platform");
		assert.equal(error.fields.code === "unsupported-platform" ? error.fields.reason : undefined, "glibc-too-old");
		assert.equal(fetchMock.mock.calls.length, 0);
	});

	it("reports a missing install synchronously and never downloads from resolveGitSync", () => {
		const fetchMock = vi.spyOn(globalThis, "fetch");
		assert.throws(
			() => tools.resolveGitSync(),
			(error: Error) =>
				error instanceof GitUnavailableError &&
				error.code === "not-installed" &&
				error.fields.code === "not-installed" &&
				error.fields.installDir === installDir,
		);
		assert.equal(fetchMock.mock.calls.length, 0);
		assert.deepEqual(tools.getGitStatus(), {
			source: "unavailable",
			error: new GitUnavailableError({
				code: "not-installed",
				installDir,
				platform: process.platform,
				arch: process.arch,
				...hostInstallField,
			}).toJSON(),
		});
	});

	it("reports git in the status surface", () => {
		const systemGit = makeSystemGit("2.43.0");
		usePath(join(systemGit, ".."));
		assert.deepEqual(tools.getGitStatus(), { source: "system", version: "2.43.0", path: systemGit });
		usePath(join(tempDir, "none"));
		const executable = makeProvisionedGit("2.56.0");
		assert.deepEqual(tools.getGitStatus(), { source: "provisioned", version: "2.56.0", path: executable });
	});

	it("reports git in the status surface without blocking the event loop", async () => {
		const systemGit = makeSystemGit("2.43.0");
		usePath(join(systemGit, ".."));
		assert.deepEqual(await tools.getGitStatusAsync(), { source: "system", version: "2.43.0", path: systemGit });
		usePath(join(tempDir, "none"));
		const executable = makeProvisionedGit("2.56.0");
		assert.deepEqual(await tools.getGitStatusAsync(), {
			source: "provisioned",
			version: "2.56.0",
			path: executable,
		});
	});

	it("caches the system probe per PATH", () => {
		const systemGit = makeSystemGit("2.43.0");
		const alternate = makeSystemGit("2.44.0");
		freezeStats(systemGit, alternate);
		usePath(join(systemGit, ".."));
		tools.resolveGitSync();
		tools.resolveGitSync();
		tools.getGitStatus();
		usePath(join(alternate, ".."));
		assert.equal(tools.resolveGitSync().path, alternate);
		usePath(join(systemGit, ".."));
		assert.equal(tools.resolveGitSync().path, systemGit);
		assert.equal(mocks.spawnSyncCommands.filter((command) => command === alternate).length, 1);
		assert.equal(mocks.spawnSyncCommands.filter((command) => command === systemGit).length, 1);
	});
	it.each([
		["below-minimum", "2.20.0", 0],
		["probe-failed", undefined, 1],
	] as const)(
		"probes an unchanged %s system git once while reusing portable git",
		async (_problem, version, status) => {
			const systemGit = makeSystemGit(version, status);
			freezeStats(systemGit);
			usePath(join(systemGit, ".."));
			const portable = makeProvisionedGit();
			const fetchMock = vi.spyOn(globalThis, "fetch");
			for (let index = 0; index < 5; index++) {
				assert.equal(tools.resolveGitSync().path, portable);
				assert.equal((await tools.resolveGit()).path, portable);
				assert.equal(tools.getGitStatus().source, "provisioned");
			}
			assert.equal(mocks.spawnSyncCommands.filter((command) => command === systemGit).length, 1);
			assert.equal(fetchMock.mock.calls.length, 0);
		},
	);

	it.each(["EACCES", "EPERM", "ELOOP"])(
		"skips a PATH directory that fails with %s and reaches a later git",
		(code) => {
			const denied = join(tempDir, "no-search");
			const systemGit = makeSystemGit("2.43.0");
			usePath(denied, join(systemGit, ".."));
			const actualStat = mocks.actualFs!.statSync as (path: string, options?: object) => unknown;
			mocks.statSync.mockImplementation((path: string, options?: object) => {
				if (String(path).startsWith(denied)) throw Object.assign(new Error(`${code}: search denied`), { code });
				return actualStat(path, options);
			});
			assert.equal(tools.resolveGitSync().path, systemGit);
			assert.deepEqual(tools.getGitStatus(), { source: "system", version: "2.43.0", path: systemGit });
		},
	);

	it("does not hide an unexpected stat failure on a PATH directory", () => {
		const broken = join(tempDir, "broken");
		const systemGit = makeSystemGit("2.43.0");
		usePath(broken, join(systemGit, ".."));
		const failure = Object.assign(new Error("EIO: disk gone"), { code: "EIO" });
		const actualStat = mocks.actualFs!.statSync as (path: string, options?: object) => unknown;
		mocks.statSync.mockImplementation((path: string, options?: object) => {
			if (String(path).startsWith(broken)) throw failure;
			return actualStat(path, options);
		});
		assert.throws(
			() => tools.resolveGitSync(),
			(thrown) => thrown === failure,
		);
	});

	it.each([
		["no git", undefined, undefined],
		["a git below the minimum", { status: 0, stdout: "git version 2.20.0\n" }, "below-minimum"],
		["a git that fails its probe", { status: 1, stdout: "" }, "probe-failed"],
	] as const)(
		"finds a git installed or upgraded on the same PATH after it saw %s",
		async (_label, before, problem) => {
			const dir = join(tempDir, "path-git");
			mkdirSync(dir, { recursive: true });
			usePath(dir);
			const path = join(dir, executableName());
			if (before !== undefined) {
				writeGit(dir, executableName(), 0o755, undefined);
				mocks.probes.set(path, before);
			}
			const first = caught(() => tools.resolveGitSync());
			assert.ok(isGitUnavailableError(first));
			assert.equal(first.code, "not-installed");
			assert.equal(first.fields.code === "not-installed" ? first.fields.systemGit?.problem : undefined, problem);
			const probesBefore = mocks.spawnSyncCommands.filter((command) => command === path).length;
			assert.equal(probesBefore, before === undefined ? 0 : 1);

			writeGit(dir, executableName(), 0o755, "2.43.0");
			writeFileSync(path, '#!/bin/sh\necho "git version 2.43.0"\n');
			assert.equal(tools.resolveGitSync().path, path);
			assert.equal((await tools.resolveGit()).path, path);
			assert.equal(tools.getGitStatus().source, "system");
			assert.equal(mocks.spawnSyncCommands.filter((command) => command === path).length, probesBefore + 1);
		},
	);

	function makeRelease(name: string, version: string, status = 0): string {
		const executable = provisionedExecutable(join(installDir, "releases", name));
		mkdirSync(join(executable, ".."), { recursive: true });
		writeFileSync(executable, "#!/bin/sh\nexit 0\n");
		chmodSync(executable, 0o755);
		mocks.probes.set(executable, { status, stdout: `git version ${version}\n` });
		return executable;
	}

	function markRelease(executable: string, marker: object | null): void {
		writeFileSync(join(dirname(dirname(executable)), ".atomic-git-release.json"), JSON.stringify(marker));
	}

	function selectRelease(name: string): void {
		writeFileSync(join(installDir, "releases", "selected"), `${name}\n`);
	}

	function shellGit(): { readonly pathEntry: string; readonly env: Record<string, string> } | undefined {
		return tools.getGitShellEnvironment({ PATH: join(tempDir, "none") });
	}

	it("resolves the selected release for the SDK and agent shells, and the base install when the selection is unusable", () => {
		const base = makeProvisionedGit("2.55.0");
		const current = tools.getGitReleaseMarker();
		markRelease(base, { ...current, tag: "v-older" });
		const selectedName = "0b8f6c1e-4d2a-4c3b-9a1f-2e3d4c5b6a7f";
		const selected = makeRelease(selectedName, "2.56.0");
		markRelease(selected, current);
		selectRelease(selectedName);

		const git = tools.resolveGitSync();
		assert.deepEqual([git.path, git.version], [selected, "2.56.0"]);
		assert.equal(isPathInside(dirname(dirname(selected)), git.env.GIT_EXEC_PATH ?? ""), true);
		assert.equal(shellGit()?.pathEntry, dirname(selected));
		assert.equal(shellGit()?.env.GIT_EXEC_PATH, git.env.GIT_EXEC_PATH);

		const outside = makeRelease(join("..", selectedName), "2.56.0");
		markRelease(outside, current);
		for (const escaping of [`../${selectedName}`, `${selectedName}/../../${selectedName}`, "x"]) {
			selectRelease(escaping);
			assert.equal(tools.resolveGitSync().path, base, escaping);
			assert.equal(shellGit()?.pathEntry, dirname(base), escaping);
		}

		const brokenName = "1c9a7d2f-5e3b-4d4c-8b2a-3f4e5d6c7b8a";
		const broken = makeRelease(brokenName, "2.57.0", 1);
		markRelease(broken, current);
		selectRelease(brokenName);
		assert.equal(tools.resolveGitSync().path, base);
		assert.equal(shellGit()?.pathEntry, dirname(base));
	});

	it("prefers an install of the pinned release over a newer selection of another release", () => {
		const base = makeProvisionedGit("2.56.0");
		const selectedName = "2d0b8e3a-6f4c-4e5d-9c3b-4a5f6e7d8c9b";
		const selected = makeRelease(selectedName, "2.57.0");
		markRelease(selected, { ...tools.getGitReleaseMarker(), tag: "v-newer" });
		selectRelease(selectedName);
		assert.equal(tools.resolveGitSync().path, base);
		assert.equal(shellGit()?.pathEntry, dirname(base));
		assert.deepEqual(tools.getGitStatus(), { source: "provisioned", version: "2.56.0", path: base });
		markRelease(base, null);
		assert.equal(tools.resolveGitSync().path, selected);
		assert.equal(shellGit()?.pathEntry, dirname(selected));
	});

	it("treats a non-directory releases path as absent and reports unreadable selection metadata as a typed failure", () => {
		const base = makeProvisionedGit("2.56.0");
		writeFileSync(join(installDir, "releases"), "");
		assert.equal(tools.resolveGitSync().path, base);
		rmSync(join(installDir, "releases"));
		mkdirSync(join(installDir, "releases", "selected"), { recursive: true });
		assert.throws(
			() => tools.resolveGitSync(),
			(error: Error) => {
				assert.ok(error instanceof GitUnavailableError);
				assert.equal(error.code, "install-failed");
				assert.equal(error.fields.code, "install-failed");
				if (error.fields.code === "install-failed") {
					assert.equal(error.fields.phase, "verify");
					assert.equal(error.fields.asset, join("releases", "selected"));
					assert.equal(error.fields.detail, "the selected Git release marker must be a readable file");
					assert.equal(error.fields.installDir, installDir);
				}
				assert.equal((error.cause as NodeJS.ErrnoException).code, "EISDIR");
				assert.ok(error.hint.length > 0);
				return true;
			},
		);
		assert.equal(tools.getGitStatus().source, "unavailable");
	});

	it("sweeps without a warning when another process removes an abandoned tree after it was listed (#5332)", async () => {
		const executable = makeProvisionedGit("2.56.0");
		const binDir = join(agentDir, "bin");
		const exited = await keptExitedPid();
		onTestFinished(() => exited.release());
		const exitedPid = exited.pid;
		const abandoned = join(binDir, `.git-staging-${hostTag()}-${exitedPid}-1`);
		mkdirSync(abandoned, { recursive: true });
		const actualFs = mocks.actualFs!;
		mocks.readdirSync.mockImplementation((path: string, options?: object) => {
			const entries = actualFs.readdirSync(path, options as never);
			if (path === binDir) actualFs.rmSync(abandoned, { recursive: true, force: true });
			return entries;
		});
		const statuses: { type: string; message: string }[] = [];
		const fetchMock = vi.spyOn(globalThis, "fetch");

		const git = await tools.resolveGit({ onStatus: (status) => statuses.push(status) });

		assert.equal(git.path, executable);
		assert.deepEqual(statuses, []);
		assert.equal(fetchMock.mock.calls.length, 0);
		assert.equal(existsSync(abandoned), false);
		assert.ok(
			mocks.rmSync.mock.calls.some(([path]) => path === abandoned),
			"the sweep attempted the listed tree",
		);
	});

	it.each([
		[null, "options", "an options object"],
		[{ signal: "stop" }, "signal", "an AbortSignal"],
		[{ onStatus: "log" }, "onStatus", "a function"],
	])("validates options %o before any probe", async (options, field, expected) => {
		const error = await tools
			.resolveGit(options as unknown as import("../src/utils/tools-manager.js").ResolveGitOptions)
			.catch((caught: Error) => caught);
		assert.ok(error instanceof GitProvisionConfigError);
		assert.equal(error.code, "invalid-option");
		assert.deepEqual(error.fields, { source: "sdk", field, expected });
		assert.equal(mocks.spawnSyncCommands.length, 0);
	});

	it("propagates an already-aborted signal's reason without probing", async () => {
		const reason = new Error("caller stopped");
		const controller = new AbortController();
		controller.abort(reason);
		await assert.rejects(tools.resolveGit({ signal: controller.signal }), (error) => error === reason);
		assert.equal(mocks.spawnSyncCommands.length, 0);
	});
});

describe("git download verification (#4322)", () => {
	it("rejects a checksum mismatch with nothing installed", async () => {
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("not the archive"));
		const target = tools.getGitDistributionTarget(process.platform, process.arch, {
			family: "glibc",
			version: "2.39",
		});
		assert.ok(target.supported);

		const error = await tools.resolveGit().catch((caught: Error) => caught);

		assert.ok(error instanceof GitUnavailableError);
		assert.equal(error.code, "checksum-mismatch");
		assert.deepEqual(error.fields, {
			code: "checksum-mismatch",
			asset: target.target.asset,
			url: target.target.url,
			expectedSha256: target.target.sha256,
			actualSha256: createHash("sha256").update("not the archive").digest("hex"),
			platform: process.platform,
			arch: process.arch,
			...hostInstallField,
		});
		assert.equal(error.platform, process.platform);
		assert.equal(error.retryable, false);
		assert.equal(fetchMock.mock.calls.length, 1);
		assert.equal(existsSync(installDir), false);
		assert.deepEqual(leftovers(), []);
		assert.equal(
			tools.resolveGitSync.bind(tools) &&
				(() => {
					try {
						tools.resolveGitSync();
						return undefined;
					} catch (thrown) {
						return thrown;
					}
				})(),
			error,
		);
	});

	it.each([
		[404, false],
		[503, true],
	])("reports HTTP %s as a typed download failure (retryable=%s)", async (status, retryable) => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("no", { status }));
		const error = await tools.resolveGit().catch((caught: Error) => caught);
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.code, "download-failed");
		assert.equal(error.fields.code === "download-failed" ? error.fields.httpStatus : undefined, status);
		assert.equal(error.retryable, retryable);
		assert.deepEqual(leftovers(), []);
	});

	it("wraps a transport failure with its cause", async () => {
		const transport = new TypeError("fetch failed");
		vi.spyOn(globalThis, "fetch").mockRejectedValue(transport);
		const error = await tools.resolveGit().catch((caught: Error) => caught);
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.code, "download-failed");
		assert.equal(error.cause, transport);
		assert.equal(error.retryable, true);
	});

	it("keeps the checksum error when removing the staging directory fails", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("not the archive"));
		const cleanup = new Error("EBUSY: staging in use");
		const actualRm = mocks.actualFs!.rmSync;
		mocks.rmSync.mockImplementation((path: string, options: object) => {
			if (String(path).includes(".git-staging-")) throw cleanup;
			return actualRm(path, options);
		});
		const error = await tools.resolveGit().catch((caught: Error) => caught);
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.code, "checksum-mismatch");
		assert.equal(error.cleanupCause, cleanup);
	});
});

describe.skipIf(isWindows)("git installation (#4322)", () => {
	it("installs a verified distribution under getBinDir()/git and reuses it offline", async () => {
		const fake = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
		const fetchMock = serveArchive(fake.bytes);
		const statuses: import("../src/utils/tools-manager.js").ToolStatus[] = [];

		const git = await tools.withGitProvisionSettingsForTest({ release: fake.release }, () =>
			tools.resolveGit({ onStatus: (status) => statuses.push(status) }),
		);

		assert.equal(git.source, "provisioned");
		assert.equal(git.path, join(installDir, "bin", "git"));
		assert.equal(git.version, "2.56.0");
		assert.equal(git.env.GIT_EXEC_PATH, join(installDir, "libexec", "git-core"));
		assert.deepEqual(statuses, [
			{ type: "info", message: "git not found. Downloading portable git 2.56.0..." },
			{ type: "info", message: `git 2.56.0 installed to ${installDir}` },
		]);
		assert.equal(fetchMock.mock.calls.length, 1);
		assert.deepEqual(leftovers(), []);

		vi.stubEnv(ENV_OFFLINE, "1");
		vi.resetModules();
		const fresh: ToolsManager = await import("../src/utils/tools-manager.js");
		assert.equal((await fresh.resolveGit()).path, git.path);
		assert.equal(fetchMock.mock.calls.length, 1);
	});

	it("shares one download between concurrent callers and survives one of them cancelling", async () => {
		const fake = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
		const fetchMock = serveArchive(fake.bytes);
		const cancelled = new AbortController();
		const reason = new Error("first caller left");
		const [first, second] = await tools.withGitProvisionSettingsForTest({ release: fake.release }, () => {
			const firstCall = tools.resolveGit({ signal: cancelled.signal }).catch((error: Error) => error);
			const secondCall = tools.resolveGit();
			cancelled.abort(reason);
			return Promise.all([firstCall, secondCall]);
		});
		assert.equal(first, reason);
		assert.ok(!(second instanceof Error));
		assert.equal(second.source, "provisioned");
		assert.equal(fetchMock.mock.calls.length, 1);
	});

	it("keeps replacement callers together when a cancelled provision finishes later", async () => {
		const fake = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
		let firstStarted!: () => void;
		let secondStarted!: () => void;
		let rejectFirst!: (reason: Error) => void;
		let finishSecond!: (response: Response) => void;
		let secondSignal: AbortSignal | undefined;
		const firstReady = new Promise<void>((resolveReady) => {
			firstStarted = resolveReady;
		});
		const secondReady = new Promise<void>((resolveReady) => {
			secondStarted = resolveReady;
		});
		const response = () => new Response(new Uint8Array(fake.bytes));
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
			if (fetchMock.mock.calls.length === 1)
				return new Promise<Response>((_resolve, reject) => {
					rejectFirst = reject;
					firstStarted();
				});
			if (fetchMock.mock.calls.length === 2)
				return new Promise<Response>((resolveResponse) => {
					secondSignal = init?.signal ?? undefined;
					finishSecond = resolveResponse;
					secondStarted();
				});
			return Promise.resolve(response());
		});
		await tools.withGitProvisionSettingsForTest({ release: fake.release, lockPollMs: 10 }, async () => {
			const firstController = new AbortController();
			const secondController = new AbortController();
			const firstReason = new Error("first caller left");
			const secondReason = new Error("second caller left");
			const first = tools.resolveGit({ signal: firstController.signal }).catch((error: Error) => error);
			await firstReady;
			firstController.abort(firstReason);
			assert.equal(await first, firstReason);
			const second = tools.resolveGit({ signal: secondController.signal }).catch((error: Error) => error);
			rejectFirst(new Error("cancelled fetch settled"));
			await secondReady;
			const third = tools.resolveGit();
			secondController.abort(secondReason);
			const sharedDownloadAborted = secondSignal?.aborted;
			finishSecond(response());
			assert.equal(await second, secondReason);
			assert.equal((await third).source, "provisioned");
			assert.equal(sharedDownloadAborted, false);
			assert.equal(fetchMock.mock.calls.length, 2);
		});
	});

	it("cancels the download when every caller cancels, installing nothing", async () => {
		const fake = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
		vi.spyOn(globalThis, "fetch").mockImplementation(
			(_input, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
				}),
		);
		const controller = new AbortController();
		const reason = new Error("user pressed escape");
		const pending = tools.withGitProvisionSettingsForTest({ release: fake.release }, () =>
			tools.resolveGit({ signal: controller.signal }),
		);
		await vi.waitFor(() => assert.ok(leftovers().some((name) => name.startsWith(".git-staging-"))));
		controller.abort(reason);
		await assert.rejects(pending, (error) => error === reason);
		await vi.waitFor(() => assert.deepEqual(leftovers(), []));
		assert.equal(existsSync(installDir), false);
		assert.throws(
			() => tools.resolveGitSync(),
			(error: Error) => isGitUnavailableError(error) && error.code === "not-installed",
		);
	});

	it("times out a stalled download with a typed timeout", async () => {
		const fake = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
		vi.spyOn(globalThis, "fetch").mockImplementation(
			(_input, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
				}),
		);
		const error = await tools
			.withGitProvisionSettingsForTest({ release: fake.release, downloadTimeoutMs: 50 }, () => tools.resolveGit())
			.catch((caught: Error) => caught);
		assert.ok(error instanceof GitProvisionTimeoutError);
		assert.equal(error.fields.phase, "download");
		assert.equal(error.fields.timeoutMs, 50);
		assert.ok(error.fields.elapsedMs >= 50 - TIMER_EARLY_FIRE_TOLERANCE_MS, String(error.fields.elapsedMs));
		assert.equal(error.retryable, true);
		assert.deepEqual(leftovers(), []);
	});

	it.each([
		["a corrupt archive", () => Buffer.from("not gzip"), "extract", /^tar exited with status \d+/],
		[
			"an archive without git",
			() => archiveOf((root) => mkdirSync(join(root, "share"))),
			"verify",
			/^bin\/git is missing from the archive$/,
		],
		[
			"a git that prints no version",
			() => archiveOf(gitScript('echo "hello"')),
			"verify",
			/^git --version printed no version$/,
		],
		[
			"a git that cannot run",
			() => archiveOf(gitScript("echo broken >&2; exit 3")),
			"verify",
			/^git exited with status 3: broken$/,
		],
	] as const)(
		"rejects %s as install-failed (%s) with nothing installed",
		async (_label, makeArchive, phase, detail) => {
			const fake = releaseFor(makeArchive());
			serveArchive(fake.bytes);
			const error = await tools
				.withGitProvisionSettingsForTest({ release: fake.release }, () => tools.resolveGit())
				.catch((caught: Error) => caught);
			assert.ok(isGitUnavailableError(error));
			assert.equal(error.code, "install-failed");
			assert.ok(error.fields.code === "install-failed");
			assert.equal(error.fields.phase, phase);
			assert.equal(error.fields.installDir, installDir);
			assert.match(error.fields.detail ?? "", detail);
			assert.equal(existsSync(installDir), false);
			assert.deepEqual(leftovers(), []);
		},
	);

	it("times out a hanging verification with a typed timeout", async () => {
		const fake = releaseFor(archiveOf(gitScript("sleep 30")));
		serveArchive(fake.bytes);
		const error = await tools
			.withGitProvisionSettingsForTest({ release: fake.release, verifyTimeoutMs: 200 }, () => tools.resolveGit())
			.catch((caught: Error) => caught);
		assert.ok(error instanceof GitProvisionTimeoutError);
		assert.deepEqual(
			{ phase: error.fields.phase, timeoutMs: error.fields.timeoutMs },
			{ phase: "verify", timeoutMs: 200 },
		);
		assert.equal(existsSync(installDir), false);
	});

	it("waits for another process's install lock and times out with a typed timeout", async () => {
		const fake = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
		const fetchMock = serveArchive(fake.bytes);
		const binDir = join(agentDir, "bin");
		mkdirSync(binDir, { recursive: true });
		const release = await lockfile.lock(binDir, { lockfilePath: join(binDir, "git.install.lock"), realpath: false });
		const statuses: string[] = [];
		try {
			const error = await tools
				.withGitProvisionSettingsForTest({ release: fake.release, lockWaitTimeoutMs: 300, lockPollMs: 20 }, () =>
					tools.resolveGit({ onStatus: (status) => statuses.push(`${status.type}: ${status.message}`) }),
				)
				.catch((caught: Error) => caught);
			assert.ok(error instanceof GitProvisionTimeoutError);
			assert.equal(error.fields.phase, "lock");
			assert.equal(error.fields.timeoutMs, 300);
			assert.equal(fetchMock.mock.calls.length, 0);
			assert.deepEqual(statuses, ["info: Another Atomic process is installing git. Waiting for it to finish..."]);
		} finally {
			await release();
		}
	});

	it("uses the install another process finishes while it waits for the lock", async () => {
		const fake = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
		const fetchMock = serveArchive(fake.bytes);
		const binDir = join(agentDir, "bin");
		mkdirSync(binDir, { recursive: true });
		const release = await lockfile.lock(binDir, { lockfilePath: join(binDir, "git.install.lock"), realpath: false });
		const pending = tools.withGitProvisionSettingsForTest({ release: fake.release, lockPollMs: 20 }, () =>
			tools.resolveGit(),
		);
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 60));
		const executable = makeProvisionedGit("2.56.0");
		const git = await pending;
		await release();
		assert.equal(git.path, executable);
		assert.equal(fetchMock.mock.calls.length, 0);
	});

	it("ignores a lock stamped in the future by a skewed clock", async () => {
		const fake = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
		serveArchive(fake.bytes);
		const lockPath = join(agentDir, "bin", "git.install.lock");
		mkdirSync(lockPath, { recursive: true });
		const future = new Date(Date.now() + 3_600_000);
		utimesSync(lockPath, future, future);
		const git = await tools.withGitProvisionSettingsForTest(
			{ release: fake.release, lockPollMs: 20, lockStaleMs: 200 },
			() => tools.resolveGit(),
		);
		assert.equal(git.source, "provisioned");
		assert.equal(existsSync(lockPath), false);
	});

	it("carries on when another waiter has already removed the stale lock", async () => {
		const fake = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
		const fetchMock = serveArchive(fake.bytes);
		const lockPath = join(agentDir, "bin", "git.install.lock");
		mkdirSync(lockPath, { recursive: true });
		const actualRemove = mocks.actualFs!.rmSync as (path: string, options?: object) => void;
		mocks.fsGate = async (op, path, run) => {
			if ((op === "rm" || op === "rename") && path === lockPath)
				actualRemove(path, { recursive: true, force: true });
			return run();
		};

		const git = await tools.withGitProvisionSettingsForTest(
			{ release: fake.release, lockPollMs: 20, lockStaleMs: 100 },
			() => tools.resolveGit(),
		);

		assert.equal(git.source, "provisioned");
		assert.equal(fetchMock.mock.calls.length, 1);
		assert.equal(existsSync(lockPath), false);
	});

	it("a waiter that pauses while taking over an abandoned lock costs neither a second download nor a failure (#4322)", async () => {
		const fake = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
		// The download outlasts the stale threshold plus the pause, so the holder is still installing when the paused
		// waiter resumes and must keep refreshing its lock for that waiter to leave it alone.
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 4_500));
			return new Response(new Uint8Array(fake.bytes));
		});
		const lockPath = join(agentDir, "bin", "git.install.lock");
		mkdirSync(lockPath, { recursive: true });
		vi.resetModules();
		const otherProcess = await import("../src/utils/tools-manager.js");
		// The first waiter to act on the abandoned lock pauses for longer than the stale threshold, as on a loaded
		// machine, so the other waiter takes the lock over and is downloading when the paused one resumes.
		let paused = false;
		mocks.fsGate = async (op, path, run) => {
			if ((op === "rm" || op === "rename") && path === lockPath && !paused) {
				paused = true;
				await new Promise((resolveDelay) => setTimeout(resolveDelay, 2_000));
			}
			return run();
		};
		// proper-lockfile refreshes a held lock at most once a second, so the stale threshold must be longer than that.
		const settings = { release: fake.release, lockPollMs: 20, lockStaleMs: 1_500, lockUpdateMs: 1_000 };

		const results = await Promise.allSettled(
			[tools, otherProcess].map((installer) =>
				installer.withGitProvisionSettingsForTest(settings, () => installer.resolveGit()),
			),
		);

		assert.ok(paused);
		for (const result of results) {
			if (result.status === "rejected") assert.fail(String(result.reason));
			assert.equal(result.value.path, provisionedExecutable());
		}
		assert.equal(fetchMock.mock.calls.length, 1, "exactly one installer downloads after the takeover");
		// A holder that never saw its lock compromised releases it; a compromised one leaves it behind.
		assert.equal(existsSync(lockPath), false, "the installer that took the lock over still held it at the end");
	}, 20_000);

	/**
	 * Kill, in effect, the installer that next makes a file operation matching `step`: the operation takes effect,
	 * and the installer never gets past it. Resolves once that has happened.
	 */
	function stopAfter(step: (op: string, path: string) => boolean): Promise<void> {
		let armed = true;
		return new Promise((stopped) => {
			mocks.fsGate = async (op, path, run) => {
				const result = await run();
				if (armed && step(op, path)) {
					armed = false;
					stopped();
					return new Promise(() => {});
				}
				return result;
			};
		});
	}

	/** A file operation that takes an abandoned lock over, on main and in every takeover design since. */
	const takeoverStep = (lockPath: string) => (op: string, path: string) =>
		((op === "rm" || op === "rename") && path === lockPath) ||
		(op === "mkdir" && basename(path).startsWith(`${basename(lockPath)}.`));

	it("installs after waiters die one after another while taking over an abandoned lock (#4322)", async () => {
		const fake = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
		const fetchMock = serveArchive(fake.bytes);
		const binDir = join(agentDir, "bin");
		const lockPath = join(binDir, "git.install.lock");
		mkdirSync(lockPath, { recursive: true });
		const settings = { release: fake.release, lockPollMs: 5, lockStaleMs: 30, lockUpdateMs: 10 };

		let git: Awaited<ReturnType<ToolsManager["resolveGit"]>> | undefined;
		let deaths = 0;
		while (git === undefined && deaths < 20) {
			const stopped = stopAfter(takeoverStep(lockPath));
			vi.resetModules();
			const installer: ToolsManager = await import("../src/utils/tools-manager.js");
			const outcome = await Promise.race([
				installer.withGitProvisionSettingsForTest(settings, () => installer.resolveGit()),
				stopped.then(() => "stopped" as const),
			]);
			if (outcome === "stopped") deaths++;
			else git = outcome;
		}

		assert.ok(deaths >= 1, "a waiter died mid-takeover");
		assert.equal(git?.path, provisionedExecutable());
		assert.equal(fetchMock.mock.calls.length, 1);
		for (const name of readdirSync(binDir)) assert.ok(name.length <= 64, name);
	});

	it("later installs remove what a waiter killed mid-takeover left in the git directory (#4322)", async () => {
		const fake = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
		serveArchive(fake.bytes);
		const lockPath = join(agentDir, "bin", "git.install.lock");
		mkdirSync(lockPath, { recursive: true });
		const settings = { release: fake.release, lockPollMs: 5, lockStaleMs: 30, lockUpdateMs: 10 };
		const stopped = stopAfter(takeoverStep(lockPath));
		vi.resetModules();
		const killed: ToolsManager = await import("../src/utils/tools-manager.js");
		void killed.withGitProvisionSettingsForTest(settings, () => killed.resolveGit());
		await stopped;
		mocks.fsGate = undefined;

		const git = await tools.withGitProvisionSettingsForTest(settings, () => tools.resolveGit());

		assert.equal(git.path, provisionedExecutable());
		assert.deepEqual(leftovers(), []);
	});

	it("keeps a healthy install another process published first and publishes beside a broken one", async () => {
		const fake = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			makeProvisionedGit("2.55.0");
			return new Response(new Uint8Array(fake.bytes));
		});
		const winner = await tools.withGitProvisionSettingsForTest({ release: fake.release }, () => tools.resolveGit());
		assert.equal(winner.version, "2.55.0");
		assert.deepEqual(leftovers(), []);

		rmSync(installDir, { recursive: true });
		vi.resetModules();
		const fresh: ToolsManager = await import("../src/utils/tools-manager.js");
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			mkdirSync(join(installDir, "broken-leftover"), { recursive: true });
			return new Response(new Uint8Array(fake.bytes));
		});
		const published = await fresh.withGitProvisionSettingsForTest({ release: fake.release }, () =>
			fresh.resolveGit(),
		);
		assert.equal(published.version, "2.56.0");
		assert.equal(dirname(dirname(dirname(published.path))), join(installDir, "releases"));
		assert.ok(existsSync(join(installDir, "broken-leftover")));
		assert.equal(fresh.resolveGitSync().path, published.path);
		assert.deepEqual(leftovers(), []);
	});

	it("reports a full disk as install-failed with nothing installed", async () => {
		const fake = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
		serveArchive(fake.bytes);
		const diskFull = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
		mocks.writeFile.mockRejectedValueOnce(diskFull);
		const error = await tools
			.withGitProvisionSettingsForTest({ release: fake.release }, () => tools.resolveGit())
			.catch((caught: Error) => caught);
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.code, "install-failed");
		assert.equal(error.fields.code === "install-failed" ? error.fields.phase : undefined, "stage");
		assert.equal(error.cause, diskFull);
		assert.equal(existsSync(installDir), false);
		assert.deepEqual(leftovers(), []);
	});

	it("removes staging left by exited installers and keeps a live installer's, whatever its timestamps", async () => {
		const fake = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
		serveArchive(fake.bytes);
		const binDir = join(agentDir, "bin");
		const exitedPid = runProcess(process.execPath, ["-e", ""]).pid;
		const abandoned = join(binDir, `.git-staging-${hostTag()}-${exitedPid}-abandoned`);
		const live = join(binDir, `.git-staging-${hostTag()}-${process.pid}-live`);
		const foreign = join(binDir, ".git-staging-unowned");
		const otherHost = join(
			binDir,
			`.git-staging-${hostTag() === "00000000" ? "11111111" : "00000000"}-${exitedPid}-x`,
		);
		for (const dir of [abandoned, live, foreign, otherHost]) mkdirSync(dir, { recursive: true });
		const skewedPast = new Date(Date.now() - 48 * 3_600_000);
		utimesSync(live, skewedPast, skewedPast);
		await tools.withGitProvisionSettingsForTest({ release: fake.release }, () => tools.resolveGit());
		assert.equal(existsSync(abandoned), false);
		assert.equal(existsSync(live), true);
		assert.equal(existsSync(foreign), true);
		assert.equal(existsSync(otherHost), true);
	});

	it("never publishes a staged tree that lost archive entries after extraction", async () => {
		const fake = releaseFor(
			archiveOf((root) => {
				gitScript('rm -f "$(dirname "$0")/../share/git-core/templates/marker"; echo "git version 2.56.0"')(root);
				writeFileSync(join(root, "share", "git-core", "templates", "marker"), "x");
			}),
		);
		serveArchive(fake.bytes);
		const error = await tools
			.withGitProvisionSettingsForTest({ release: fake.release }, () => tools.resolveGit())
			.catch((caught: Error) => caught);
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.code, "install-failed");
		assert.deepEqual(error.fields.code === "install-failed" ? [error.fields.phase, error.fields.detail] : [], [
			"verify",
			"1 archive entries are missing from the staged tree, including ./share/git-core/templates/marker",
		]);
		assert.equal(existsSync(installDir), false);
		assert.deepEqual(leftovers(), []);
	});

	it("records a failed provisioning as the reason resolveGitSync and ensureTool report", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("no", { status: 404 }));
		const statuses: import("../src/utils/tools-manager.js").ToolStatus[] = [];
		assert.equal(await tools.ensureTool("git", (status) => statuses.push(status)), undefined);
		const reported = statuses.at(-1);
		assert.equal(reported?.type, "warning");
		let thrown: Error | undefined;
		try {
			tools.resolveGitSync();
		} catch (error) {
			thrown = error as Error;
		}
		assert.ok(isGitUnavailableError(thrown));
		assert.equal(thrown.code, "download-failed");
		assert.equal(reported?.message, thrown.message);
		const status = tools.getGitStatus();
		assert.equal(status.source, "unavailable");
		assert.equal(status.source === "unavailable" ? status.error.code : undefined, "download-failed");
	});
});

describe("agent shell PATH (#4322)", () => {
	it("adds the provisioned git only when no git is on PATH", () => {
		const executable = makeProvisionedGit();
		const shell = tools.getGitShellEnvironment(process.env);
		assert.equal(shell?.pathEntry, join(executable, ".."));
		assert.equal(
			shell?.env.GIT_EXEC_PATH,
			isWindows ? shell?.env.GIT_EXEC_PATH : join(installDir, "libexec", "git-core"),
		);

		const oldSystemGit = makeSystemGit("2.20.0");
		usePath(join(oldSystemGit, ".."));
		assert.equal(tools.getGitShellEnvironment(process.env), undefined);
	});

	it("adds nothing when no portable git is installed", () => {
		assert.equal(tools.getGitShellEnvironment(process.env), undefined);
	});

	const shellEnvironmentLookups = [
		["sync", (env: NodeJS.ProcessEnv) => Promise.resolve(tools.getGitShellEnvironment(env))],
		["async", (env: NodeJS.ProcessEnv) => tools.getGitShellEnvironmentAsync(env)],
	] as const;

	it.each(shellEnvironmentLookups)(
		"checks only the git it found last on the next %s lookup, and adds the portable git once it is gone",
		async (_mode, lookup) => {
			makeProvisionedGit();
			const emptyDirs = ["a", "b", "c"].map((name) => {
				const dir = join(tempDir, `empty-${name}`);
				mkdirSync(dir, { recursive: true });
				return dir;
			});
			const systemGit = makeSystemGit("2.43.0");
			usePath(...emptyDirs, join(systemGit, ".."));
			assert.equal(await lookup(process.env), undefined);

			mocks.statSync.mockClear();
			assert.equal(await lookup(process.env), undefined);
			const checked = mocks.statSync.mock.calls.map(([path]) => String(path));
			assert.deepEqual(
				checked.filter((path) => emptyDirs.some((dir) => path.startsWith(dir))),
				[],
			);
			assert.ok(checked.includes(systemGit));

			rmSync(systemGit);
			assert.equal((await lookup(process.env))?.pathEntry, join(provisionedExecutable(), ".."));
		},
	);

	it.each(shellEnvironmentLookups)("sees a git added to PATH after a %s lookup found none", async (_mode, lookup) => {
		makeProvisionedGit();
		const laterDir = join(tempDir, "installed-later");
		mkdirSync(laterDir, { recursive: true });
		usePath(laterDir);
		assert.equal((await lookup(process.env))?.pathEntry, join(provisionedExecutable(), ".."));

		writeGit(laterDir, executableName(), 0o755, "2.43.0");
		assert.equal(await lookup(process.env), undefined);
	});

	it.skipIf(isWindows).each(shellEnvironmentLookups)(
		"scans PATH again when the git a %s lookup found last is no longer executable",
		async (_mode, lookup) => {
			makeProvisionedGit();
			const first = writeGit(join(tempDir, "first"), "git", 0o755, "2.43.0");
			const second = writeGit(join(tempDir, "second"), "git", 0o755, "2.43.0");
			usePath(join(first, ".."), join(second, ".."));
			assert.equal(await lookup(process.env), undefined);

			chmodSync(first, 0o644);
			assert.equal(await lookup(process.env), undefined);
			chmodSync(second, 0o644);
			assert.equal((await lookup(process.env))?.pathEntry, join(provisionedExecutable(), ".."));
		},
	);

	it.skipIf(isWindows).each(shellEnvironmentLookups)(
		"treats a git that is a symbolic link loop as no git, whether or not a %s lookup remembers a later git",
		async (_mode, lookup) => {
			makeProvisionedGit();
			const loopDir = join(tempDir, "loop");
			mkdirSync(loopDir, { recursive: true });
			const later = writeGit(join(tempDir, "later"), "git", 0o755, "2.43.0");
			usePath(loopDir, join(later, ".."));
			assert.equal(await lookup(process.env), undefined);

			symlinkSync("git", join(loopDir, "git"));
			assert.equal(await lookup(process.env), undefined);
			tools.resetGitProvisionStateForTest();
			assert.equal(await lookup(process.env), undefined);

			rmSync(later);
			assert.equal((await lookup(process.env))?.pathEntry, join(provisionedExecutable(), ".."));
			tools.resetGitProvisionStateForTest();
			assert.equal((await lookup(process.env))?.pathEntry, join(provisionedExecutable(), ".."));
		},
	);

	it.each(shellEnvironmentLookups)(
		"keeps a %s shell lookup working past a PATH directory that fails with EIO, before and after it remembers a git",
		async (_mode, lookup) => {
			makeProvisionedGit();
			const broken = join(tempDir, "broken");
			const systemGit = makeSystemGit("2.43.0");
			usePath(broken, join(systemGit, ".."));
			assert.equal(await lookup(process.env), undefined);

			const actualStat = mocks.actualFs!.statSync as (path: string, options?: object) => unknown;
			mocks.statSync.mockImplementation((path: string, options?: object) => {
				if (String(path).startsWith(broken)) throw Object.assign(new Error("EIO: disk gone"), { code: "EIO" });
				return actualStat(path, options);
			});
			assert.equal(await lookup(process.env), undefined);
			tools.resetGitProvisionStateForTest();
			assert.equal(await lookup(process.env), undefined);

			rmSync(systemGit);
			assert.equal((await lookup(process.env))?.pathEntry, join(provisionedExecutable(), ".."));
		},
	);

	it("ensureTool resolves git like resolveGit", async () => {
		const systemGit = makeSystemGit("2.43.0");
		usePath(join(systemGit, ".."));
		assert.equal(await tools.ensureTool("git"), systemGit);
		assert.ok(!isGitProvisionError(undefined));
		assert.ok(mocks.spawnSyncCommands.includes(systemGit));
	});
});

function writeGit(dir: string, name: string, mode: number, version: string | undefined): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, name);
	writeFileSync(path, "#!/bin/sh\nexit 0\n");
	chmodSync(path, mode);
	if (version !== undefined) mocks.probes.set(path, { status: 0, stdout: `git version ${version}\n` });
	return path;
}

function caught(run: () => unknown): Error | undefined {
	try {
		run();
		return undefined;
	} catch (error) {
		return error as Error;
	}
}

describe("git resolution details (#4322)", () => {
	it("pins the portable git version", () => {
		assert.equal(tools.GIT_RELEASE.version, "2.56.0");
	});

	it.each([
		["warning: git version 2.40.0", undefined],
		["git version 10.1.2", "10.1.2"],
		["git version 2.30.10", "2.30.10"],
	])("parses %j as %s", (output, expected) => {
		assert.equal(tools.parseGitVersion(output), expected);
	});

	it.each([
		[{ "/lib": ["libc.so.6"], "/usr/lib": ["ld-musl-aarch64.so.1"] }, "musl"],
		[{ "/lib": ["ld-musl-x86_64.so.1", "libc.so"], "/usr/lib": ["libz.so"] }, "musl"],
		[{ "/lib": ["libc.so.6"], "/usr/lib": ["libz.so"] }, "glibc"],
	] as const)("finds a musl loader in %o", (listing, family) => {
		vi.spyOn(process.report, "getReport").mockReturnValue({ header: {} });
		listLinuxLibraryDirectories(listing);
		assert.equal(tools.detectLinuxLibc().family, family);
	});

	it.each([[{}], [undefined]])("tolerates a runtime report of %o", (report) => {
		vi.spyOn(process.report, "getReport").mockReturnValue(report as object);
		mocks.readdirSync.mockImplementation(() => []);
		assert.deepEqual(tools.detectLinuxLibc(), { family: "glibc" });
	});

	it("detects libc only on Linux", async () => {
		mocks.platform.mockReturnValue("darwin");
		mocks.arch.mockReturnValue("arm64");
		vi.stubEnv(ENV_OFFLINE, "1");
		const report = vi.spyOn(process.report, "getReport").mockReturnValue({ header: {} });
		mocks.readdirSync.mockImplementation(() => ["ld-musl-aarch64.so.1"]);
		const error = await tools.resolveGit().catch((caughtError: Error) => caughtError);
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.code, "offline");
		assert.equal(report.mock.calls.length, 0);
	});

	it("gives macOS its system config and native certificate trust", async () => {
		mocks.platform.mockReturnValue("darwin");
		writeGit(join(installDir, "bin"), "git", 0o755, "2.56.0");
		markCurrentInstall();
		assert.deepEqual(await tools.getToolEnv("git"), {
			GIT_EXEC_PATH: join(installDir, "libexec", "git-core"),
			GIT_TEMPLATE_DIR: join(installDir, "share", "git-core", "templates"),
			GIT_CONFIG_SYSTEM: join(installDir, "etc", "gitconfig"),
		});
	});

	it.each([
		["x64", "ucrt64"],
		["arm64", "clangarm64"],
		["ia32", "mingw32"],
	])("lays out the Windows %s distribution under %s", async (architecture, subfolder) => {
		mocks.platform.mockReturnValue("win32");
		mocks.arch.mockReturnValue(architecture);
		writeGit(join(installDir, "cmd"), "git.exe", 0o644, "2.56.0");
		markCurrentInstall();
		assert.deepEqual(await tools.getToolEnv("git"), {
			GIT_EXEC_PATH: join(installDir, subfolder, "libexec", "git-core"),
			GIT_TEMPLATE_DIR: join(installDir, subfolder, "share", "git-core", "templates"),
			GIT_SSL_CAINFO: join(installDir, subfolder, "etc", "ssl", "certs", "ca-bundle.crt"),
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "core.longpaths",
			GIT_CONFIG_VALUE_0: "true",
		});
		assert.equal(tools.getGitShellEnvironment({ Path: join(tempDir, "none") })?.pathEntry, join(installDir, "cmd"));
	});

	it("turns on long paths for the Windows distribution after the caller's own configuration (#4932)", () => {
		mocks.platform.mockReturnValue("win32");
		mocks.arch.mockReturnValue("x64");
		writeGit(join(installDir, "cmd"), "git.exe", 0o644, "2.56.0");
		markCurrentInstall();
		const shell = tools.getGitShellEnvironment({
			Path: join(tempDir, "none"),
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "user.name",
			GIT_CONFIG_VALUE_0: "Someone",
		});
		assert.equal(shell?.env.GIT_CONFIG_COUNT, "2");
		assert.equal(shell?.env.GIT_CONFIG_KEY_0, undefined);
		assert.equal(shell?.env.GIT_CONFIG_KEY_1, "core.longpaths");
		assert.equal(shell?.env.GIT_CONFIG_VALUE_1, "true");
		for (const unusable of ["-1", "none"]) {
			const env = tools.getGitShellEnvironment({ Path: join(tempDir, "none"), GIT_CONFIG_COUNT: unusable })?.env;
			assert.equal(env?.GIT_CONFIG_COUNT, "1");
			assert.equal(env?.GIT_CONFIG_KEY_0, "core.longpaths");
		}
	});

	it("finds git.exe on a Windows PATH without an executable bit", async () => {
		mocks.platform.mockReturnValue("win32");
		const systemGit = writeGit(join(tempDir, "win-system"), "git.exe", 0o644, "2.45.1");
		writeGit(join(tempDir, "win-system"), "git", 0o755, "2.46.0");
		usePath(join(tempDir, "win-system"));
		const git = await tools.resolveGit();
		assert.equal(git.path, systemGit);
		assert.equal(git.version, "2.45.1");
	});

	it("ignores a git on PATH that is not executable", async () => {
		writeGit(join(tempDir, "not-exec"), "git", 0o644, "2.45.1");
		usePath(join(tempDir, "not-exec"));
		const error = caught(() => tools.resolveGitSync());
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.fields.systemGit, undefined);
	});

	it.skipIf(isWindows)("skips Atomic's own directory on PATH but not its parent", async () => {
		writeGit(installDir, "git", 0o755, "2.44.0");
		usePath(installDir);
		assert.equal(caught(() => tools.resolveGitSync())?.name, "GitUnavailableError");
		rmSync(installDir, { recursive: true });
		const parentGit = writeGit(join(agentDir, "bin"), "git", 0o755, "2.44.0");
		usePath(join(agentDir, "bin"));
		assert.equal(tools.resolveGitSync().path, parentGit);
	});

	it("never runs a git from an empty or relative PATH entry", () => {
		const untrusted = writeGit(join(tempDir, "untrusted-repo"), executableName(), 0o755, "2.99.0");
		const trusted = writeGit(join(tempDir, "trusted-bin"), executableName(), 0o755, "2.40.0");
		usePath("", relative(process.cwd(), join(untrusted, "..")), join(trusted, ".."));
		assert.equal(tools.resolveGitSync().path, trusted);
		assert.equal(mocks.spawnSyncCommands.includes(untrusted), false);
	});

	it("reads PATH case-insensitively and treats a missing PATH as empty", () => {
		makeProvisionedGit();
		const systemGit = makeSystemGit("2.43.0");
		assert.equal(tools.getGitShellEnvironment({ Path: join(systemGit, "..") }), undefined);
		assert.equal(tools.getGitShellEnvironment({})?.pathEntry, join(provisionedExecutable(), ".."));
	});

	it("probes git with a bounded timeout and an environment free of repository bindings", () => {
		vi.stubEnv("GIT_DIR", "/elsewhere.git");
		const executable = makeProvisionedGit();
		tools.resolveGitSync();
		const probe = mocks.spawnSyncOptions.find((call) => call.command === executable);
		assert.equal(probe?.options.timeout, 10_000);
		assert.equal(probe?.options.env?.AI_AGENT, "atomic");
		assert.equal(probe?.options.env?.GIT_DIR, undefined);
		assert.equal(
			probe?.options.env?.GIT_EXEC_PATH,
			isWindows ? probe?.options.env?.GIT_EXEC_PATH : join(installDir, "libexec", "git-core"),
		);
	});

	it("caches the provisioned probe and invalidates it when the executable disappears", () => {
		const executable = makeProvisionedGit("2.56.0");
		assert.equal(tools.resolveGitSync().version, "2.56.0");
		assert.equal(tools.resolveGitSync().version, "2.56.0");
		assert.equal(mocks.spawnSyncCommands.filter((command) => command === executable).length, 1);
		rmSync(executable);
		assert.equal(caught(() => tools.resolveGitSync())?.name, "GitUnavailableError");
		makeProvisionedGit("2.57.0");
		assert.equal(tools.resolveGitSync().version, "2.57.0");
	});

	it("rejects a non-object options value", async () => {
		const error = await tools
			.resolveGit("fast" as unknown as import("../src/utils/tools-manager.js").ResolveGitOptions)
			.catch((caughtError: Error) => caughtError);
		assert.ok(error instanceof GitProvisionConfigError);
		assert.equal(error.fields.field, "options");
	});

	it("lets unexpected resolution failures escape ensureTool and the status surface", async () => {
		mocks.platform.mockReturnValue("linux");
		vi.spyOn(process.report, "getReport").mockReturnValue({ header: {} });
		const bug = new TypeError("directory listing failed");
		listLinuxLibraryDirectories({ "/lib": [], "/usr/lib": [] });
		mocks.readdirSync.mockImplementation(() => {
			throw bug;
		});
		await assert.rejects(tools.ensureTool("git"), (error) => error === bug);
		vi.resetModules();
		const fresh: ToolsManager = await import("../src/utils/tools-manager.js");
		assert.throws(
			() => fresh.getGitStatus(),
			(error) => error === bug,
		);
		assert.throws(
			() => fresh.getGitShellEnvironment(process.env),
			(error) => error === bug,
		);
	});

	it("reports an unavailable git from ensureTool without a status sink", async () => {
		vi.stubEnv(ENV_OFFLINE, "1");
		assert.equal(await tools.ensureTool("git"), undefined);
	});

	it("keeps settings overrides scoped to their callback", async () => {
		const fake = releaseFor(Buffer.from("fake archive"));
		vi.stubEnv(ENV_OFFLINE, "1");
		await tools.withGitProvisionSettingsForTest({ release: fake.release }, async () => undefined);
		vi.stubEnv(ENV_OFFLINE, "");
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("fake archive"));
		const error = await tools.resolveGit().catch((caughtError: Error) => caughtError);
		assert.ok(isGitUnavailableError(error));
		assert.equal(
			error.fields.code === "checksum-mismatch" ? error.fields.expectedSha256 : undefined,
			tools.GIT_RELEASE.assets[
				`${process.platform}-${process.arch}` as import("../src/utils/tools-manager.js").GitTargetKey
			]?.sha256,
		);
	});
});

describe.skipIf(isWindows)("git installation details (#4322)", () => {
	const healthy = () => releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')));
	/** What a caller of a download of the fake release is told while it runs, with no git on the PATH. */
	const DOWNLOADING = "git not found. Downloading portable git 2.56.0...";
	const provision = (overrides: Parameters<ToolsManager["withGitProvisionSettingsForTest"]>[0], options = {}) =>
		tools.withGitProvisionSettingsForTest(overrides, () => tools.resolveGit(options));
	const failure = (promise: Promise<unknown>) =>
		promise.then(
			() => undefined,
			(error: Error) => error,
		);

	it("identifies itself and never probes the git it just verified", async () => {
		const fake = healthy();
		const fetchMock = serveArchive(fake.bytes);
		const git = await provision({ release: fake.release });
		const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
		assert.equal(headers["User-Agent"], getPiUserAgent(VERSION));
		tools.resolveGitSync();
		assert.equal(mocks.spawnSyncCommands.filter((command) => command === git.path).length, 0);
	});

	it.each([
		["below the minimum", "2.29.9", 0, (path: string) => `git 2.29.9 at ${path} is older than 2.30.0.`],
		["failing its probe", "2.40.0", 1, (path: string) => `git at ${path} did not report a usable version.`],
	] as const)("explains a system git %s before downloading", async (_label, version, status, explain) => {
		const systemGit = makeSystemGit(version, status);
		usePath(join(systemGit, ".."), helperToolsDir());
		const fake = healthy();
		serveArchive(fake.bytes);
		const statuses: string[] = [];
		await provision(
			{ release: fake.release },
			{ onStatus: (entry: { message: string }) => statuses.push(entry.message) },
		);
		assert.equal(statuses[0], `${explain(systemGit)} Downloading portable git 2.56.0...`);
	});

	it("retries a failed download on the next call", async () => {
		const fake = healthy();
		let attempts = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			attempts += 1;
			return attempts === 1 ? new Response("gone", { status: 404 }) : new Response(new Uint8Array(fake.bytes));
		});
		const first = await failure(provision({ release: fake.release }));
		assert.equal((first as InstanceType<GitErrors["GitUnavailableError"]>).code, "download-failed");
		assert.equal((await provision({ release: fake.release })).source, "provisioned");
	});

	it("streams one download's progress to every concurrent caller", async () => {
		const fake = healthy();
		const download = holdDownload(fake.bytes);
		const first: string[] = [];
		const second: string[] = [];
		const toldDownloading = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
		const record = (statuses: string[], told: PromiseWithResolvers<void>) => (status: ToolStatus) => {
			statuses.push(status.message);
			if (status.message === DOWNLOADING) told.resolve();
		};
		await tools.withGitProvisionSettingsForTest({ release: fake.release }, async () => {
			const both = Promise.all([
				tools.resolveGit({ onStatus: record(first, toldDownloading[0]) }),
				tools.resolveGit({ onStatus: record(second, toldDownloading[1]) }),
			]);
			// However long either caller takes to get to the download, it joins it before the download can finish.
			await Promise.all(toldDownloading.map((told) => told.promise));
			download.release();
			await both;
		});
		assert.deepEqual(first, [DOWNLOADING, `git 2.56.0 installed to ${installDir}`]);
		assert.deepEqual(second, first);
		assert.equal(download.calls(), 1);
	});

	it("tells a caller that joins a download already under way that git is downloading, then its progress", async () => {
		const fake = healthy();
		const download = holdDownload(fake.bytes);
		const first: string[] = [];
		const second: string[] = [];
		await tools.withGitProvisionSettingsForTest({ release: fake.release }, async () => {
			const started = tools.resolveGit({ onStatus: (status) => first.push(status.message) });
			await download.requested;
			assert.deepEqual(first, [DOWNLOADING]);
			const joined = tools.resolveGit({ onStatus: (status) => second.push(status.message) });
			download.release();
			await Promise.all([started, joined]);
		});
		assert.deepEqual(first, [DOWNLOADING, `git 2.56.0 installed to ${installDir}`]);
		assert.deepEqual(second, first);
		assert.equal(download.calls(), 1);
	});

	it("tells a caller that joins while the download waits for another process's install that it is waiting", async () => {
		const fake = healthy();
		serveArchive(fake.bytes);
		const binDir = join(agentDir, "bin");
		mkdirSync(binDir, { recursive: true });
		const releaseLock = await lockfile.lock(binDir, {
			lockfilePath: join(binDir, "git.install.lock"),
			realpath: false,
		});
		const waiting = "Another Atomic process is installing git. Waiting for it to finish...";
		const toldWaiting = Promise.withResolvers<void>();
		const first: string[] = [];
		const second: string[] = [];
		await tools.withGitProvisionSettingsForTest({ release: fake.release, lockPollMs: 20 }, async () => {
			const started = tools.resolveGit({
				onStatus: (status) => {
					first.push(status.message);
					if (status.message === waiting) toldWaiting.resolve();
				},
			});
			await toldWaiting.promise;
			const joined = tools.resolveGit({ onStatus: (status) => second.push(status.message) });
			await releaseLock();
			await Promise.all([started, joined]);
		});
		assert.deepEqual(first, [waiting, DOWNLOADING, `git 2.56.0 installed to ${installDir}`]);
		assert.deepEqual(second, first);
	});

	it("tells one callback each status of a shared download once, however many of its calls join it", async () => {
		const fake = healthy();
		const download = holdDownload(fake.bytes);
		const statuses: string[] = [];
		const onStatus = (status: ToolStatus) => statuses.push(status.message);
		await tools.withGitProvisionSettingsForTest({ release: fake.release }, async () => {
			const started = tools.resolveGit({ onStatus });
			await download.requested;
			const joined = tools.resolveGit({ onStatus });
			download.release();
			await Promise.all([started, joined]);
		});
		assert.deepEqual(statuses, [DOWNLOADING, `git 2.56.0 installed to ${installDir}`]);
	});

	it("tells a caller that joins from inside a status callback each status once", async () => {
		const fake = healthy();
		serveArchive(fake.bytes);
		const second: string[] = [];
		let joined: Promise<unknown> | undefined;
		const onStatus = (status: ToolStatus) => {
			if (status.message === DOWNLOADING)
				joined ??= tools.resolveGit({ onStatus: (late) => second.push(late.message) });
		};
		await tools.withGitProvisionSettingsForTest({ release: fake.release }, async () => {
			await tools.resolveGit({ onStatus });
			await joined;
		});
		assert.deepEqual(second, [DOWNLOADING, `git 2.56.0 installed to ${installDir}`]);
	});

	it("tells a caller that joins once git is installed nothing about the download it missed", async () => {
		const fake = healthy();
		serveArchive(fake.bytes);
		const second: string[] = [];
		let joined: Promise<unknown> | undefined;
		const onStatus = (status: ToolStatus) => {
			if (status.message.startsWith("git 2.56.0 installed to"))
				queueMicrotask(() => {
					joined = tools.resolveGit({ onStatus: (late) => second.push(late.message) });
				});
		};
		await tools.withGitProvisionSettingsForTest({ release: fake.release }, async () => {
			await tools.resolveGit({ onStatus });
			assert.equal((await joined!).source, "provisioned");
		});
		assert.deepEqual(second, []);
	});

	it("stops reporting to a caller that cancelled while the others continue", async () => {
		const fake = healthy();
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
			return new Response(new Uint8Array(fake.bytes));
		});
		const controller = new AbortController();
		const cancelled: string[] = [];
		const reason = new Error("left early");
		await tools.withGitProvisionSettingsForTest({ release: fake.release }, async () => {
			const leaving = tools.resolveGit({
				signal: controller.signal,
				onStatus: (status) => cancelled.push(status.message),
			});
			const staying = tools.resolveGit();
			controller.abort(reason);
			await assert.rejects(leaving, (error) => error === reason);
			await staying;
		});
		assert.deepEqual(cancelled, []);
	});

	it.each([
		["a verified download", false],
		["a checksum mismatch", true],
	])("removes only its own abort listener from the caller's signal after %s", async (_label, tampered) => {
		const fake = healthy();
		let release: (response: Response) => void = () => undefined;
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(() => new Promise<Response>((resolveResponse) => (release = resolveResponse)));
		const controller = new AbortController();
		const sentinel = () => undefined;
		controller.signal.addEventListener("abort", sentinel);
		const pending = provision({ release: fake.release }, { signal: controller.signal });
		await vi.waitFor(() => assert.equal(fetchMock.mock.calls.length, 1));
		assert.equal(getEventListeners(controller.signal, "abort").length, 2);
		release(new Response(new Uint8Array(tampered ? Buffer.from("tampered") : fake.bytes)));
		if (tampered) {
			const error = await failure(pending);
			assert.ok(isGitUnavailableError(error));
			assert.equal(error.code, "checksum-mismatch");
		} else {
			assert.equal((await pending).source, "provisioned");
		}
		assert.deepEqual(getEventListeners(controller.signal, "abort"), [sentinel]);
	});

	it("cancels while waiting for another installer's lock", async () => {
		const fake = healthy();
		serveArchive(fake.bytes);
		const binDir = join(agentDir, "bin");
		mkdirSync(binDir, { recursive: true });
		const release = await lockfile.lock(binDir, { lockfilePath: join(binDir, "git.install.lock"), realpath: false });
		try {
			const controller = new AbortController();
			const reason = new Error("stop waiting");
			const pending = provision({ release: fake.release, lockPollMs: 5_000 }, { signal: controller.signal });
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
			const startedAt = Date.now();
			controller.abort(reason);
			await assert.rejects(pending, (error) => error === reason);
			assert.ok(Date.now() - startedAt < 1_000);
		} finally {
			await release();
		}
	});

	it("reports a lock failure other than contention as install-failed", async () => {
		const fake = healthy();
		const fetchMock = serveArchive(fake.bytes);
		const denied = Object.assign(new Error("EACCES: permission denied, mkdir"), { code: "EACCES" });
		mocks.lock = async () => {
			throw denied;
		};
		const error = await failure(provision({ release: fake.release }));
		assert.ok(isGitUnavailableError(error));
		assert.deepEqual(error.fields.code === "install-failed" ? [error.fields.phase, error.fields.detail] : [], [
			"stage",
			"install lock",
		]);
		assert.equal(error.cause, denied);
		assert.equal(fetchMock.mock.calls.length, 0);
	});

	it("keeps waiting when a contended lock disappears before it can be inspected", async () => {
		const fake = healthy();
		mocks.lock = async () => {
			throw Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED" });
		};
		const error = await failure(provision({ release: fake.release, lockWaitTimeoutMs: 100, lockPollMs: 10 }));
		assert.ok(error instanceof GitProvisionTimeoutError);
		assert.equal(error.fields.phase, "lock");
	});

	it("uses an install that finished just before it acquired the lock", async () => {
		const fake = healthy();
		const fetchMock = serveArchive(fake.bytes);
		mocks.lock = async (real, file, options) => {
			makeProvisionedGit("2.55.1");
			return real.lock(file, options);
		};
		assert.equal((await provision({ release: fake.release })).version, "2.55.1");
		assert.equal(fetchMock.mock.calls.length, 0);
	});

	it("warns once when releasing the lock fails after a successful install", async () => {
		const fake = healthy();
		serveArchive(fake.bytes);
		mocks.lock = async (real, file, options) => {
			const release = await real.lock(file, options);
			return async () => {
				await release();
				throw new Error("ENOENT: lock already gone");
			};
		};
		const statuses: { type: string; message: string }[] = [];
		await provision(
			{ release: fake.release },
			{ onStatus: (status: { type: string; message: string }) => statuses.push(status) },
		);
		assert.deepEqual(statuses.at(-1), {
			type: "warning",
			message: "Could not release the git install lock: Error: ENOENT: lock already gone",
		});
	});

	it("attaches a lock release failure to the primary error", async () => {
		const fake = healthy();
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("tampered"));
		const releaseFailure = new Error("EIO: release failed");
		mocks.lock = async (real, file, options) => {
			const release = await real.lock(file, options);
			return async () => {
				await release();
				throw releaseFailure;
			};
		};
		const error = await failure(provision({ release: fake.release }));
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.code, "checksum-mismatch");
		assert.equal(error.cleanupCause, releaseFailure);
	});

	it("finishes without releasing a lock another process took over", async () => {
		const fake = healthy();
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			rmSync(join(agentDir, "bin", "git.install.lock"), { recursive: true, force: true });
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_500));
			return new Response(new Uint8Array(fake.bytes));
		});
		const statuses: string[] = [];
		const git = await provision(
			{ release: fake.release, lockUpdateMs: 1_000, lockStaleMs: 2_000 },
			{ onStatus: (status: { message: string }) => statuses.push(status.message) },
		);
		assert.equal(git.source, "provisioned");
		assert.ok(
			statuses.every((message) => !message.startsWith("Could not release")),
			statuses.join("\n"),
		);
	});

	it("reports an agent directory it cannot create as install-failed", async () => {
		writeFileSync(join(tempDir, "blocker"), "");
		vi.stubEnv(ENV_AGENT_DIR, join(tempDir, "blocker", "agent"));
		vi.resetModules();
		const fresh: ToolsManager = await import("../src/utils/tools-manager.js");
		const fake = healthy();
		serveArchive(fake.bytes);
		const error = await failure(
			fresh.withGitProvisionSettingsForTest({ release: fake.release }, () => fresh.resolveGit()),
		);
		assert.ok(isGitProvisionError(error));
		const fields = (error as InstanceType<GitErrors["GitUnavailableError"]>).fields;
		assert.deepEqual(fields.code === "install-failed" ? [fields.phase, fields.detail] : [], ["stage", undefined]);
		assert.equal((error as Error & { cause?: NodeJS.ErrnoException }).cause?.code, "ENOTDIR");
	});

	it("reports an unreadable install directory as install-failed", async () => {
		const fake = healthy();
		serveArchive(fake.bytes);
		const binDir = join(agentDir, "bin");
		const unreadable = Object.assign(new Error("EACCES: permission denied, scandir"), { code: "EACCES" });
		const actualReaddir = mocks.actualFs!.readdirSync;
		mocks.readdirSync.mockImplementation((path: string, options?: object) => {
			if (path === binDir) throw unreadable;
			return actualReaddir(path, options as never);
		});
		const error = await failure(provision({ release: fake.release }));
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.fields.code === "install-failed" ? error.fields.phase : undefined, "stage");
		assert.equal(error.cause, unreadable);
	});

	it("reports an install-failed with exactly its documented fields and no cause when tar fails", async () => {
		const fake = releaseFor(Buffer.from("not gzip"));
		serveArchive(fake.bytes);
		const error = await failure(provision({ release: fake.release }));
		assert.ok(isGitUnavailableError(error));
		assert.equal("cause" in error, false);
		assert.deepEqual(Object.keys(error.fields).sort(), [
			"arch",
			"asset",
			"code",
			"detail",
			...Object.keys(hostInstallField),
			"installDir",
			"phase",
			"platform",
		]);
	});

	it("omits the detail field when a step has none", async () => {
		const fake = healthy();
		serveArchive(fake.bytes);
		mocks.writeFile.mockRejectedValueOnce(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));
		const error = await failure(provision({ release: fake.release }));
		assert.ok(isGitUnavailableError(error));
		assert.deepEqual(Object.keys(error.fields).sort(), [
			"arch",
			"asset",
			"code",
			...Object.keys(hostInstallField),
			"installDir",
			"phase",
			"platform",
		]);
	});

	it.each([
		["a git without stderr", "exit 3", "git exited with status 3"],
		[
			"a git whose stderr starts with blank lines",
			"printf '\\n  broken\\nsecond\\n' >&2; exit 3",
			"git exited with status 3: broken",
		],
	])("summarizes %s", async (_label, body, detail) => {
		const fake = releaseFor(archiveOf(gitScript(body)));
		serveArchive(fake.bytes);
		const error = await failure(provision({ release: fake.release }));
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.fields.code === "install-failed" ? error.fields.detail : undefined, detail);
	});

	it("names a spawn failure by its code", async () => {
		const fake = releaseFor(
			archiveOf((root) => {
				gitScript('echo "git version 2.56.0"')(root);
				chmodSync(join(root, "bin", "git"), 0o644);
			}),
		);
		serveArchive(fake.bytes);
		const error = await failure(provision({ release: fake.release }));
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.fields.code === "install-failed" ? error.fields.detail : undefined, "git EACCES");
	});

	it("reports an archive that cannot be listed for verification", async () => {
		const fake = releaseFor(
			archiveOf(gitScript('rm -f "$(dirname "$0")/../../fake-git.tar.gz"; echo "git version 2.56.0"')),
		);
		serveArchive(fake.bytes);
		const error = await failure(provision({ release: fake.release }));
		assert.ok(isGitUnavailableError(error));
		assert.ok(error.fields.code === "install-failed");
		assert.equal(error.fields.phase, "verify");
		assert.match(error.fields.detail ?? "", /^tar exited with status \d+/);
		assert.equal(existsSync(installDir), false);
	});

	it("bounds the archive listing of a verified tree with a typed timeout in the verify phase", async () => {
		const marker = join(tempDir, "version-verified");
		vi.stubEnv("GIT_TEST_MARKER", marker);
		const archive = '"$(dirname "$0")/../../fake-git.tar.gz"';
		const fake = releaseFor(
			archiveOf(
				gitScript(`rm -f ${archive}; mkfifo ${archive}; echo "git version 2.56.0"; touch "$GIT_TEST_MARKER"`),
			),
		);
		serveArchive(fake.bytes);
		const error = await failure(provision({ release: fake.release, verifyTimeoutMs: 1_000 }));
		assert.ok(error instanceof GitProvisionTimeoutError);
		assert.equal(existsSync(marker), true);
		assert.equal(error.code, "provision-timeout");
		assert.deepEqual(
			{ phase: error.fields.phase, timeoutMs: error.fields.timeoutMs },
			{ phase: "verify", timeoutMs: 1_000 },
		);
		assert.ok(error.fields.elapsedMs >= 1_000 - TIMER_EARLY_FIRE_TOLERANCE_MS, String(error.fields.elapsedMs));
		assert.ok(error.cause instanceof Error);
		assert.equal(existsSync(installDir), false);
		assert.deepEqual(leftovers(), []);
	});

	it("cancels a running verification with the caller's reason", async () => {
		const marker = join(tempDir, "verifying");
		vi.stubEnv("GIT_TEST_MARKER", marker);
		const fake = releaseFor(archiveOf(gitScript('touch "$GIT_TEST_MARKER"; sleep 30')));
		serveArchive(fake.bytes);
		const controller = new AbortController();
		const reason = new Error("cancelled during verify");
		const pending = provision({ release: fake.release }, { signal: controller.signal });
		await vi.waitFor(() => assert.ok(existsSync(marker)), { timeout: 10_000 });
		const startedAt = Date.now();
		controller.abort(reason);
		await assert.rejects(pending, (error) => error === reason);
		assert.ok(Date.now() - startedAt < 5_000);
		assert.equal(existsSync(installDir), false);
		await vi.waitFor(() => assert.equal(existsSync(join(agentDir, "bin", "git.install.lock")), false));
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
		const status = tools.getGitStatus();
		assert.equal(status.source === "unavailable" ? status.error.code : undefined, "not-installed");
	});

	it("bounds extraction with a typed timeout", async () => {
		const fake = healthy();
		serveArchive(fake.bytes);
		const error = await failure(provision({ release: fake.release, extractTimeoutMs: 1 }));
		assert.ok(error instanceof GitProvisionTimeoutError);
		assert.equal(error.fields.phase, "extract");
		assert.ok(error.cause instanceof Error);
		assert.ok(error.fields.elapsedMs < 10_000);
	});

	it("bounds a stalled download with a typed timeout that keeps its cause", async () => {
		const fake = healthy();
		vi.spyOn(globalThis, "fetch").mockImplementation(
			(_input, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
				}),
		);
		const error = await failure(provision({ release: fake.release, downloadTimeoutMs: 30 }));
		assert.ok(error instanceof GitProvisionTimeoutError);
		assert.ok(error.cause !== undefined);
		assert.ok(error.fields.elapsedMs < 10_000);
	});

	it("records no failure when every caller cancels", async () => {
		const fake = healthy();
		vi.spyOn(globalThis, "fetch").mockImplementation(
			(_input, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
				}),
		);
		const controller = new AbortController();
		const pending = provision({ release: fake.release }, { signal: controller.signal });
		await vi.waitFor(() => assert.ok(leftovers().some((name) => name.startsWith(".git-staging-"))));
		controller.abort(new Error("bye"));
		await failure(pending);
		await vi.waitFor(() => assert.equal(existsSync(join(agentDir, "bin", "git.install.lock")), false));
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
		const status = tools.getGitStatus();
		assert.equal(status.source === "unavailable" ? status.error.code : undefined, "not-installed");
	});

	it("warns once when the staging directory cannot be removed after a successful install", async () => {
		const fake = healthy();
		serveArchive(fake.bytes);
		const busy = new Error("EBUSY: staging in use");
		const actualRm = mocks.actualFs!.rmSync;
		mocks.rmSync.mockImplementation((path: string, options: object) => {
			if (String(path).includes(".git-staging-")) throw busy;
			return actualRm(path, options);
		});
		const statuses: { type: string; message: string }[] = [];
		await provision(
			{ release: fake.release },
			{ onStatus: (status: { type: string; message: string }) => statuses.push(status) },
		);
		const warning = statuses.at(-1);
		assert.equal(warning?.type, "warning");
		assert.match(
			warning?.message ?? "",
			/^Could not remove the git staging directory .*\.git-staging-[0-9a-f]{8}-\d+-.*: Error: EBUSY: staging in use$/,
		);
	});

	it("reports a publish that fails before anything is in place", async () => {
		const fake = healthy();
		serveArchive(fake.bytes);
		const denied = Object.assign(new Error("EACCES: rename"), { code: "EACCES" });
		mocks.renameSync.mockImplementationOnce(() => {
			throw denied;
		});
		const error = await failure(provision({ release: fake.release }));
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.fields.code === "install-failed" ? error.fields.phase : undefined, "promote");
		assert.equal(error.cause, denied);
	});

	it("reports a failed publication beside a broken install, leaving the install in place", async () => {
		const fake = healthy();
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			mkdirSync(join(installDir, "broken"), { recursive: true });
			return new Response(new Uint8Array(fake.bytes));
		});
		const denied = Object.assign(new Error("EACCES: rename"), { code: "EACCES" });
		const actualRename = mocks.actualFs!.renameSync;
		let renames = 0;
		mocks.renameSync.mockImplementation((from: string, to: string) => {
			renames += 1;
			if (renames === 2) throw denied;
			return actualRename(from, to);
		});
		const error = await failure(provision({ release: fake.release }));
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.fields.code === "install-failed" ? error.fields.phase : undefined, "promote");
		assert.equal(error.fields.code === "install-failed" ? error.fields.installDir : undefined, installDir);
		assert.equal(error.cause, denied);
		assert.ok(existsSync(join(installDir, "broken")));
		assert.deepEqual(readdirSync(join(installDir, "releases")), []);
		assert.deepEqual(leftovers(), []);
	});

	it("keeps the selection write failure primary when no pending selection file was created", async () => {
		const fake = healthy();
		serveArchive(fake.bytes);
		mkdirSync(join(installDir, "broken"), { recursive: true });
		const selection = join(installDir, "releases", "selected");
		const denied = Object.assign(new Error("EACCES: write selection"), { code: "EACCES" });
		const actualWrite = mocks.actualFs!.writeFileSync;
		mocks.writeFileSync.mockImplementation((path: string, data: string) => {
			if (String(path).startsWith(`${selection}.`)) throw denied;
			actualWrite(path, data);
		});
		const error = await failure(provision({ release: fake.release }));
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.code, "install-failed");
		assert.equal(error.fields.code === "install-failed" ? error.fields.phase : undefined, "promote");
		assert.equal(error.cause, denied);
		assert.equal(error.cleanupCause, undefined);
		const unselected = readdirSync(join(installDir, "releases"));
		assert.equal(unselected.length, 1);
		assert.ok(existsSync(provisionedExecutable(join(installDir, "releases", unselected[0]!))));
		assert.equal(existsSync(selection), false);
	});

	it("reports a release selection that cannot be switched, keeping the complete release unselected", async () => {
		const fake = healthy();
		const fetchMock = serveArchive(fake.bytes);
		mkdirSync(join(installDir, "broken"), { recursive: true });
		const selection = join(installDir, "releases", "selected");
		const denied = Object.assign(new Error("EACCES: rename selection"), { code: "EACCES" });
		const lost = Object.assign(new Error("EIO: remove pending selection"), { code: "EIO" });
		const actualRename = mocks.actualFs!.renameSync;
		const actualRm = mocks.actualFs!.rmSync;
		mocks.renameSync.mockImplementation((from: string, to: string) => {
			if (to === selection) throw denied;
			return actualRename(from, to);
		});
		mocks.rmSync.mockImplementation((path: string, options: object) => {
			if (String(path).startsWith(`${selection}.`)) throw lost;
			return actualRm(path, options);
		});
		const error = await failure(provision({ release: fake.release }));
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.fields.code === "install-failed" ? error.fields.phase : undefined, "promote");
		assert.equal(error.cause, denied);
		assert.equal(error.cleanupCause, lost);
		assert.equal(
			caught(() => tools.resolveGitSync()),
			error,
		);
		const [unselected, pending, ...rest] = readdirSync(join(installDir, "releases")).sort();
		assert.deepEqual(rest, []);
		assert.equal(pending, `selected.${unselected}`);
		assert.ok(existsSync(provisionedExecutable(join(installDir, "releases", unselected!))));

		mocks.renameSync.mockImplementation(actualRename);
		mocks.rmSync.mockImplementation(actualRm);
		const git = await provision({ release: fake.release });
		const published = basename(dirname(dirname(git.path)));
		assert.equal(published, unselected);
		assert.equal(readFileSync(selection, "utf-8"), published);
		assert.ok(existsSync(provisionedExecutable(join(installDir, "releases", unselected!))));
		assert.equal(fetchMock.mock.calls.length, 1);
	});

	it("keeps a staging directory whose owner is alive but not ours, and one that only resembles staging", async () => {
		const fake = healthy();
		serveArchive(fake.bytes);
		const binDir = join(agentDir, "bin");
		const initOwned = join(binDir, `.git-staging-${hostTag()}-1-init`);
		const lookalike = join(binDir, `old.git-staging-${hostTag()}-${runProcess(process.execPath, ["-e", ""]).pid}-x`);
		for (const dir of [initOwned, lookalike]) mkdirSync(dir, { recursive: true });
		await provision({ release: fake.release });
		assert.equal(existsSync(initOwned), true);
		assert.equal(existsSync(lookalike), true);
	});

	it("uses the Windows tar on Windows", async () => {
		mocks.platform.mockReturnValue("win32");
		vi.stubEnv("SystemRoot", undefined);
		const fake = healthy();
		serveArchive(fake.bytes);
		const error = await failure(provision({ release: fake.release }));
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.fields.code === "install-failed" ? error.fields.detail : undefined, "tar.exe ENOENT");
	});

	it("reinstalls after the portable git was removed", async () => {
		const fake = healthy();
		const fetchMock = serveArchive(fake.bytes);
		await provision({ release: fake.release });
		rmSync(installDir, { recursive: true });
		const again = await provision({ release: fake.release });
		assert.ok(existsSync(again.path));
		assert.equal(fetchMock.mock.calls.length, 2);
	});

	it("keeps the first 200 characters of a failing step's first stderr line", async () => {
		const fake = releaseFor(archiveOf(gitScript(`echo ${"x".repeat(300)} >&2; exit 3`)));
		serveArchive(fake.bytes);
		const error = await failure(provision({ release: fake.release }));
		assert.ok(isGitUnavailableError(error));
		assert.equal(
			error.fields.code === "install-failed" ? error.fields.detail : undefined,
			`git exited with status 3: ${"x".repeat(200)}`,
		);
	});

	it("reports download progress through ensureTool", async () => {
		const fake = healthy();
		serveArchive(fake.bytes);
		const statuses: string[] = [];
		const path = await tools.withGitProvisionSettingsForTest({ release: fake.release }, () =>
			tools.ensureTool("git", (status) => statuses.push(status.message)),
		);
		assert.equal(path, join(installDir, "bin", "git"));
		assert.deepEqual(statuses, [
			"git not found. Downloading portable git 2.56.0...",
			`git 2.56.0 installed to ${installDir}`,
		]);
	});

	it("never takes over a lock whose holder keeps refreshing it, even with a clock far behind", async () => {
		const fake = healthy();
		const fetchMock = serveArchive(fake.bytes);
		const lockPath = join(agentDir, "bin", "git.install.lock");
		mkdirSync(lockPath, { recursive: true });
		let stamp = Date.now() - 6 * 3_600_000;
		const refresh = setInterval(() => {
			stamp += 50;
			utimesSync(lockPath, new Date(stamp), new Date(stamp));
		}, 50);
		try {
			const pending = provision({ release: fake.release, lockPollMs: 20, lockStaleMs: 300 });
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 800));
			assert.equal(fetchMock.mock.calls.length, 0);
			assert.equal(existsSync(lockPath), true);
			clearInterval(refresh);
			assert.equal((await pending).source, "provisioned");
			assert.equal(fetchMock.mock.calls.length, 1);
		} finally {
			clearInterval(refresh);
		}
	});

	it("tags staging by host alone where the PID namespace is not visible", async () => {
		const fake = healthy();
		serveArchive(fake.bytes);
		const actualExists = mocks.actualFs!.existsSync;
		mocks.existsSync.mockImplementation((path: string) => path !== "/proc/self/ns/pid" && actualExists(path));
		const hostOnlyTag = createHash("sha256").update(`${hostname()}\0`).digest("hex").slice(0, 8);
		const abandoned = join(
			agentDir,
			"bin",
			`.git-staging-${hostOnlyTag}-${runProcess(process.execPath, ["-e", ""]).pid}-x`,
		);
		mkdirSync(abandoned, { recursive: true });
		await provision({ release: fake.release });
		assert.equal(actualExists(abandoned), false);
	});
});

describe("git install command on this machine (#4322)", () => {
	const ubuntu = (versionId: string) => ({ id: "ubuntu", idLike: ["debian"], versionId });

	it("names the distribution's command in an offline error, reading os-release once and fetching nothing", async () => {
		mocks.osRelease = ubuntu("24.04");
		vi.stubEnv(ENV_OFFLINE, "1");
		const fetchMock = vi.spyOn(globalThis, "fetch");
		const error = await tools.resolveGit().catch((caught: Error) => caught);
		assert.ok(isGitUnavailableError(error));
		assert.equal(
			error.fields.installCommand,
			process.platform === "linux" ? "apt-get install git" : error.fields.installCommand,
		);
		if (process.platform === "linux") assert.ok(error.hint.endsWith("with `apt-get install git`."), error.hint);
		assert.equal(fetchMock.mock.calls.length, 0);
		assert.equal(mocks.osReleaseReads, process.platform === "linux" ? 2 : 0);
	});

	it("names the command in a too-old-glibc error on an old Ubuntu", async () => {
		mocks.platform.mockReturnValue("linux");
		mocks.osRelease = ubuntu("20.04");
		vi.spyOn(process.report, "getReport").mockReturnValue({ header: { glibcVersionRuntime: "2.31" } });
		const error = await tools.resolveGit().catch((caught: Error) => caught);
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.fields.installCommand, "add-apt-repository ppa:git-core/ppa && apt update && apt install git");
		assert.ok(error.hint.startsWith("Install git 2.30.0 or newer with `add-apt-repository"));
	});

	it("names apk on Alpine whether or not os-release was readable", async () => {
		mocks.platform.mockReturnValue("linux");
		vi.spyOn(process.report, "getReport").mockReturnValue({ header: {} });
		listLinuxLibraryDirectories({ "/lib": ["ld-musl-x86_64.so.1"] });
		for (const osRelease of [undefined, { id: "alpine", idLike: [] }]) {
			mocks.osRelease = osRelease;
			vi.resetModules();
			const fresh: ToolsManager = await import("../src/utils/tools-manager.js");
			const error = fresh.getGitStatus();
			assert.equal(error.source, "unavailable");
			assert.equal(error.source === "unavailable" ? error.error.fields.installCommand : undefined, "apk add git");
		}
	});

	it("carries the command on checksum, download and install failures", async () => {
		mocks.platform.mockReturnValue("linux");
		vi.spyOn(process.report, "getReport").mockReturnValue({ header: { glibcVersionRuntime: "2.39" } });
		mocks.osRelease = { id: "fedora", idLike: [] };
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("tampered"));
		const error = await tools.resolveGit().catch((caught: Error) => caught);
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.code, "checksum-mismatch");
		assert.equal(error.fields.installCommand, "dnf install git");
		assert.ok(error.hint.endsWith("with `dnf install git`."));
	});

	describe.skipIf(isWindows)("a pin bump reaches existing installs", () => {
		const provision = (overrides: Parameters<ToolsManager["withGitProvisionSettingsForTest"]>[0], options = {}) =>
			tools.withGitProvisionSettingsForTest(overrides, () => tools.resolveGit(options));
		const bytes = () => archiveOf(gitScript('echo "git version 2.56.0"'));
		const markerPath = () => join(installDir, ".atomic-git-release.json");
		const readMarker = () => JSON.parse(readFileSync(markerPath(), "utf-8"));
		const releaseMarker = (git: { readonly path: string }) =>
			JSON.parse(readFileSync(join(dirname(dirname(git.path)), ".atomic-git-release.json"), "utf-8"));
		const marked = (fake: FakeRelease) => ({
			tag: fake.release.tag,
			asset: "fake-git.tar.gz",
			sha256: fake.release.assets["linux-x64"].sha256,
		});

		async function installAs(fake: FakeRelease) {
			return provision({ release: fake.release });
		}

		it("downloads each pinned release once and reuses retained releases when pins alternate", async () => {
			const first = releaseFor(bytes(), undefined, "v2.56.0-2");
			const fetchMock = serveArchive(first.bytes);
			const installed = await installAs(first);
			assert.equal(installed.path, join(installDir, "bin", "git"));
			assert.deepEqual(readMarker(), { ...marked(first), sha256: readMarker().sha256 });
			assert.equal(readMarker().tag, "v2.56.0-2");
			assert.equal(fetchMock.mock.calls.length, 1);

			await installAs(first);
			assert.equal(fetchMock.mock.calls.length, 1);

			const rebuild = releaseFor(first.bytes, undefined, "v2.56.0-3");
			const rebuilt = await installAs(rebuild);
			assert.equal(fetchMock.mock.calls.length, 2);
			assert.equal(releaseMarker(rebuilt).tag, "v2.56.0-3");
			assert.equal(readMarker().tag, "v2.56.0-2");
			assert.equal((await installAs(rebuild)).path, rebuilt.path);
			assert.equal(fetchMock.mock.calls.length, 2);
			assert.equal((await installAs(first)).path, installed.path);
			assert.equal(fetchMock.mock.calls.length, 2);
			const third = releaseFor(first.bytes, undefined, "v2.56.0-4");
			const thirdInstall = await installAs(third);
			assert.equal(fetchMock.mock.calls.length, 3);
			assert.notEqual(thirdInstall.path, rebuilt.path);
			assert.equal(releaseMarker(thirdInstall).tag, third.release.tag);
			const retainedBefore = readdirSync(join(installDir, "releases")).sort();
			assert.equal((await installAs(rebuild)).path, rebuilt.path);
			assert.equal((await installAs(third)).path, thirdInstall.path);
			assert.equal(fetchMock.mock.calls.length, 3);
			assert.deepEqual(readdirSync(join(installDir, "releases")).sort(), retainedBefore);
			assert.deepEqual(leftovers(), []);
		});

		it("does not switch a retained release after its only caller cancels during lock acquisition", async () => {
			const first = releaseFor(bytes(), undefined, "v2.56.0-2");
			const fetchMock = serveArchive(first.bytes);
			await installAs(first);
			const second = releaseFor(first.bytes, undefined, "v2.56.0-3");
			await installAs(second);
			const third = releaseFor(first.bytes, undefined, "v2.56.0-4");
			const selected = await installAs(third);
			const controller = new AbortController();
			const reason = new Error("retained selection cancelled");
			let releaseFinished!: () => void;
			const released = new Promise<void>((resolveReleased) => {
				releaseFinished = resolveReleased;
			});
			mocks.lock = async (actual, file, options) => {
				const release = await actual.lock(file, options);
				controller.abort(reason);
				return async () => {
					await release();
					releaseFinished();
				};
			};
			await tools.withGitProvisionSettingsForTest({ release: second.release }, async () => {
				await assert.rejects(tools.resolveGit({ signal: controller.signal }), (error) => error === reason);
				await released;
			});
			const current = await tools.withGitProvisionSettingsForTest({ release: third.release }, async () =>
				tools.resolveGitSync(),
			);
			assert.equal(current.path, selected.path);
			assert.equal(fetchMock.mock.calls.length, 3);
		});

		it.each(["ENOTDIR", "EACCES"])(
			"handles retained release directory read failure %s without masking its cause",
			async (code) => {
				const first = releaseFor(bytes(), undefined, "v2.56.0-2");
				const fetchMock = serveArchive(first.bytes);
				const base = await installAs(first);
				const newer = releaseFor(first.bytes, undefined, "v2.56.0-3");
				const problem = Object.assign(new Error("retained directory read failed"), { code });
				const actualRead = mocks.actualFs!.readdirSync;
				mocks.readdirSync.mockImplementation((path: string, options?: object) => {
					if (String(path) === join(installDir, "releases")) throw problem;
					return actualRead(path, options as never);
				});
				const result = await installAs(newer);
				if (code === "ENOTDIR") {
					assert.notEqual(result.path, base.path);
					assert.equal(fetchMock.mock.calls.length, 2);
				} else {
					assert.equal(result.path, base.path);
					assert.equal(fetchMock.mock.calls.length, 1);
					const status = await tools.withGitProvisionSettingsForTest({ release: newer.release }, async () =>
						tools.getGitStatus(),
					);
					assert.equal(status.source, "provisioned");
					assert.ok(status.source === "provisioned" && status.update?.reason);
					if (status.source === "provisioned" && status.update?.reason) {
						const error = rehydrateGitProvisionError(status.update.reason);
						assert.ok(error instanceof GitUnavailableError);
						assert.equal(error.code, "install-failed");
						if (error.fields.code === "install-failed") {
							assert.equal(error.fields.phase, "verify");
							assert.equal(error.fields.detail, "the retained Git releases directory must be readable");
						}
						assert.equal((error.cause as NodeJS.ErrnoException).code, code);
					}
				}
			},
		);

		it.each([
			["unmanaged", 0],
			["00000000-0000-0000-0000-000000000001", 1],
		] as const)(
			"ignores retained candidate %s with probe status %s instead of selecting it",
			async (name, status) => {
				const first = releaseFor(bytes(), undefined, "v2.56.0-2");
				const fetchMock = serveArchive(first.bytes);
				await installAs(first);
				const newer = releaseFor(first.bytes, undefined, "v2.56.0-3");
				const candidateRoot = join(installDir, "releases", name);
				const candidate = provisionedExecutable(candidateRoot);
				writeGit(dirname(candidate), basename(candidate), 0o755, "2.56.0");
				mocks.probes.set(candidate, { status, stdout: "git version 2.56.0\n" });
				writeFileSync(join(candidateRoot, ".atomic-git-release.json"), JSON.stringify(marked(newer)));
				const result = await installAs(newer);
				assert.notEqual(result.path, candidate);
				assert.equal(result.version, "2.56.0");
				assert.equal(fetchMock.mock.calls.length, 2);
			},
		);

		it("keeps using the older install offline, and from resolveGitSync, without a request", async () => {
			const first = releaseFor(bytes(), undefined, "v2.56.0-2");
			const fetchMock = serveArchive(first.bytes);
			await installAs(first);
			const newer = releaseFor(first.bytes, undefined, "v2.56.0-3");
			fetchMock.mockClear();
			vi.stubEnv(ENV_OFFLINE, "1");
			const git = await provision({ release: newer.release });
			assert.equal(git.source, "provisioned");
			assert.equal(tools.resolveGitSync().path, git.path);
			assert.equal(fetchMock.mock.calls.length, 0);
			assert.equal(readMarker().tag, "v2.56.0-2");
		});

		it("keeps the working install and warns once when the newer release cannot be downloaded", async () => {
			const first = releaseFor(bytes(), undefined, "v2.56.0-2");
			serveArchive(first.bytes);
			await installAs(first);
			const newer = releaseFor(first.bytes, undefined, "v2.56.0-3");
			vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("gone", { status: 404 }));
			const statuses: { type: string; message: string }[] = [];
			const git = await tools.withGitProvisionSettingsForTest({ release: newer.release }, () =>
				tools.resolveGit({ onStatus: (status) => statuses.push(status) }),
			);
			assert.equal(git.source, "provisioned");
			assert.equal(readMarker().tag, "v2.56.0-2");
			assert.equal(statuses.filter((status) => status.type === "warning").length, 1);
			assert.match(
				statuses.find((status) => status.type === "warning")?.message ?? "",
				/^Could not update the portable git to 2\.56\.0; using git 2\.56\.0\. Git is unavailable: .* could not be downloaded \(HTTP 404\) \(download-failed\)/,
			);
		});

		it.each([
			["a missing marker", () => rmSync(markerPath())],
			["a corrupt marker", () => writeFileSync(markerPath(), "{not json")],
			[
				"a marker of another asset",
				() => writeFileSync(markerPath(), JSON.stringify({ ...readMarker(), asset: "other.tar.gz" })),
			],
			[
				"a marker of another checksum",
				() => writeFileSync(markerPath(), JSON.stringify({ ...readMarker(), sha256: "0".repeat(64) })),
			],
		])("treats %s as an older release", async (_label, damage) => {
			const first = releaseFor(bytes(), undefined, "v2.56.0-2");
			const fetchMock = serveArchive(first.bytes);
			const installed = await installAs(first);
			damage();
			const again = await installAs(first);
			assert.equal(fetchMock.mock.calls.length, 2);
			assert.notEqual(again.path, installed.path);
			assert.equal(releaseMarker(again).tag, "v2.56.0-2");
			assert.equal(tools.resolveGitSync().path, again.path);
			assert.deepEqual(leftovers(), []);
		});

		it("keeps the older install when the new release cannot be published", async () => {
			const first = releaseFor(bytes(), undefined, "v2.56.0-2");
			serveArchive(first.bytes);
			const older = await installAs(first);
			const newer = releaseFor(first.bytes, undefined, "v2.56.0-3");
			const denied = Object.assign(new Error("EACCES: rename"), { code: "EACCES" });
			const actualRename = mocks.actualFs!.renameSync;
			mocks.renameSync.mockImplementation((from: string, to: string) => {
				if (String(from).includes(".git-staging-") && dirname(to) === join(installDir, "releases")) throw denied;
				return actualRename(from, to);
			});
			const statuses: { type: string; message: string }[] = [];
			const git = await provision(
				{ release: newer.release },
				{ onStatus: (status: { type: string; message: string }) => statuses.push(status) },
			);
			assert.equal(git.path, older.path);
			const warnings = statuses.filter((status) => status.type === "warning");
			assert.equal(warnings.length, 1);
			assert.match(warnings[0]!.message, /could not be installed into .*\(install-failed\)/);
			assert.equal(readMarker().tag, "v2.56.0-2");
			assert.deepEqual(readdirSync(join(installDir, "releases")), []);
			assert.deepEqual(leftovers(), []);
		});

		it("sweeps abandoned staging on the next resolve even when no install is needed", async () => {
			const fake = releaseFor(bytes());
			const fetchMock = serveArchive(fake.bytes);
			await installAs(fake);
			fetchMock.mockClear();
			const binDir = join(agentDir, "bin");
			const exitedPid = runProcess(process.execPath, ["-e", ""]).pid;
			const staging = join(binDir, `.git-staging-${hostTag()}-${exitedPid}-1`);
			const live = join(binDir, `.git-staging-${hostTag()}-${process.pid}-1`);
			for (const dir of [staging, live]) mkdirSync(dir, { recursive: true });
			vi.resetModules();
			const fresh: ToolsManager = await import("../src/utils/tools-manager.js");
			await fresh.withGitProvisionSettingsForTest({ release: fake.release }, () => fresh.resolveGit());
			assert.equal(fetchMock.mock.calls.length, 0);
			assert.equal(existsSync(staging), false);
			assert.equal(existsSync(live), true);
		});

		it("reports a sweep that fails once and still resolves", async () => {
			const fake = releaseFor(bytes());
			serveArchive(fake.bytes);
			await installAs(fake);
			const binDir = join(agentDir, "bin");
			const actualReaddir = mocks.actualFs!.readdirSync;
			mocks.readdirSync.mockImplementation((path: string, options?: object) => {
				if (path === binDir) throw Object.assign(new Error("EIO: sweep failed"), { code: "EIO" });
				return actualReaddir(path, options as never);
			});
			vi.resetModules();
			const fresh: ToolsManager = await import("../src/utils/tools-manager.js");
			const statuses: { type: string; message: string }[] = [];
			const git = await fresh.withGitProvisionSettingsForTest({ release: fake.release }, () =>
				fresh.resolveGit({ onStatus: (status) => statuses.push(status) }),
			);
			assert.equal(git.source, "provisioned");
			assert.deepEqual(statuses, [
				{
					type: "warning",
					message: `Could not remove abandoned git installs from ${binDir}: Error: EIO: sweep failed`,
				},
			]);
			await fresh.withGitProvisionSettingsForTest({ release: fake.release }, () =>
				fresh.resolveGit({ onStatus: (status) => statuses.push(status) }),
			);
			assert.equal(statuses.length, 1);

			vi.resetModules();
			const quiet: ToolsManager = await import("../src/utils/tools-manager.js");
			const silent = await quiet.withGitProvisionSettingsForTest({ release: fake.release }, () =>
				quiet.resolveGit(),
			);
			assert.equal(silent.source, "provisioned");
		});
	});

	describe.skipIf(isWindows)("replacement details", () => {
		const provision = (overrides: Parameters<ToolsManager["withGitProvisionSettingsForTest"]>[0], options = {}) =>
			tools.withGitProvisionSettingsForTest(overrides, () => tools.resolveGit(options));
		const bytes = () => archiveOf(gitScript('echo "git version 2.56.0"'));
		const markerPath = () => join(installDir, ".atomic-git-release.json");

		async function installOlder() {
			const first = releaseFor(bytes(), undefined, "v2.56.0-2");
			const fetchMock = serveArchive(first.bytes);
			await provision({ release: first.release });
			return { first, fetchMock, newer: releaseFor(first.bytes, undefined, "v2.56.0-3") };
		}

		it("publishes the newer release beside the older one, whose resolved path and environment keep working", async () => {
			const { newer } = await installOlder();
			const older = tools.resolveGitSync();
			const runsOlder = () =>
				runProcess(older.path, ["--version"], { encoding: "utf-8", env: older.env }).stdout.trim();
			const actualRename = mocks.actualFs!.renameSync;
			const observedDuringPublication: string[] = [];
			mocks.renameSync.mockImplementation((from: string, to: string) => {
				observedDuringPublication.push(runsOlder());
				actualRename(from, to);
				observedDuringPublication.push(runsOlder());
			});
			const git = await provision({ release: newer.release });
			assert.equal(git.source, "provisioned");
			assert.equal(git.version, "2.56.0");
			assert.notEqual(git.path, older.path);
			assert.equal(older.path, join(installDir, "bin", "git"));
			const releaseRoot = dirname(dirname(git.path));
			assert.equal(dirname(releaseRoot), join(installDir, "releases"));
			assert.equal(git.env.GIT_EXEC_PATH, join(releaseRoot, "libexec", "git-core"));
			assert.equal(
				JSON.parse(readFileSync(join(releaseRoot, ".atomic-git-release.json"), "utf-8")).tag,
				"v2.56.0-3",
			);
			assert.equal(JSON.parse(readFileSync(markerPath(), "utf-8")).tag, "v2.56.0-2");
			assert.ok(observedDuringPublication.length >= 4);
			assert.ok(observedDuringPublication.every((output) => output === "git version 2.56.0"));
			assert.equal(runsOlder(), "git version 2.56.0");
			assert.equal(tools.resolveGitSync().path, git.path);
			assert.deepEqual(leftovers(), []);
		});

		it("gives concurrent callers in a process the one release their shared update published", async () => {
			const { newer, fetchMock } = await installOlder();
			const [first, second] = await tools.withGitProvisionSettingsForTest({ release: newer.release }, () =>
				Promise.all([tools.resolveGit(), tools.resolveGit()]),
			);
			assert.equal(fetchMock.mock.calls.length, 2);
			assert.equal(first.path, second.path);
			assert.equal(dirname(dirname(dirname(first.path))), join(installDir, "releases"));
			assert.deepEqual(readdirSync(join(installDir, "releases")).sort(), [
				basename(dirname(dirname(first.path))),
				"selected",
			]);
		});

		it("uses the release another process publishes while it waits for the install lock", async () => {
			const { newer, fetchMock } = await installOlder();
			const binDir = join(agentDir, "bin");
			const release = await lockfile.lock(binDir, {
				lockfilePath: join(binDir, "git.install.lock"),
				realpath: false,
			});
			const pending = tools.withGitProvisionSettingsForTest({ release: newer.release, lockPollMs: 20 }, () =>
				tools.resolveGit(),
			);
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 60));
			const name = "3e1c9f4b-7a5d-4f6e-8d4c-5b6a7f8e9d0c";
			const executable = provisionedExecutable(join(installDir, "releases", name));
			mkdirSync(dirname(executable), { recursive: true });
			writeFileSync(executable, '#!/bin/sh\necho "git version 2.57.0"\n');
			chmodSync(executable, 0o755);
			const marker = await tools.withGitProvisionSettingsForTest({ release: newer.release }, async () =>
				tools.getGitReleaseMarker(),
			);
			writeFileSync(join(installDir, "releases", name, ".atomic-git-release.json"), JSON.stringify(marker));
			writeFileSync(join(installDir, "releases", "selected"), name);
			const git = await pending;
			await release();
			assert.deepEqual([git.path, git.version], [executable, "2.57.0"]);
			assert.equal(fetchMock.mock.calls.length, 1);
		});

		it("reinstalls beside a marker that cannot be read as a file", async () => {
			const { first, fetchMock } = await installOlder();
			rmSync(markerPath());
			mkdirSync(markerPath());
			const again = await provision({ release: first.release });
			assert.equal(fetchMock.mock.calls.length, 2);
			assert.equal(
				JSON.parse(readFileSync(join(dirname(dirname(again.path)), ".atomic-git-release.json"), "utf-8")).tag,
				"v2.56.0-2",
			);
		});

		it("rejects with the caller's reason when cancelled while a newer release downloads", async () => {
			const { newer } = await installOlder();
			vi.spyOn(globalThis, "fetch").mockImplementation(
				(_input, init) =>
					new Promise((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
					}),
			);
			const controller = new AbortController();
			const reason = new Error("stop updating");
			const pending = provision({ release: newer.release }, { signal: controller.signal });
			await vi.waitFor(() => assert.ok(leftovers().some((name) => name.startsWith(".git-staging-"))));
			controller.abort(reason);
			await assert.rejects(pending, (error) => error === reason);
			assert.equal(JSON.parse(readFileSync(markerPath(), "utf-8")).tag, "v2.56.0-2");
		});

		it("keeps the older install without an onStatus sink when the download fails", async () => {
			const { newer } = await installOlder();
			vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("gone", { status: 404 }));
			const git = await provision({ release: newer.release });
			assert.equal(git.source, "provisioned");
		});

		it("fails the install, publishing nothing, when the release marker cannot be written", async () => {
			const first = releaseFor(bytes(), undefined, "v2.56.0-2");
			serveArchive(first.bytes);
			const denied = Object.assign(new Error("EACCES: write marker"), { code: "EACCES" });
			const actualWrite = mocks.actualFs!.writeFileSync;
			mocks.writeFileSync.mockImplementation((path: string, ...rest: unknown[]) => {
				if (String(path).endsWith(".atomic-git-release.json")) throw denied;
				return (actualWrite as (...args: unknown[]) => unknown)(path, ...rest);
			});
			const error = await provision({ release: first.release }).catch((caught: Error) => caught);
			assert.ok(isGitUnavailableError(error));
			assert.equal(error.fields.code === "install-failed" ? error.fields.phase : undefined, "stage");
			assert.equal(error.cause, denied);
			assert.equal(existsSync(installDir), false);
			assert.deepEqual(leftovers(), []);
		});
	});

	it("names the platform command without reading os-release off Linux", async () => {
		mocks.platform.mockReturnValue("darwin");
		mocks.arch.mockReturnValue("arm64");
		vi.stubEnv(ENV_OFFLINE, "1");
		const error = await tools.resolveGit().catch((caught: Error) => caught);
		assert.ok(isGitUnavailableError(error));
		assert.equal(error.fields.installCommand, "xcode-select --install");
		assert.equal(mocks.osReleaseReads, 0);
	});

	it("forgets probes and the last failure when reset, as a new process would", async () => {
		const systemGit = makeSystemGit("2.43.0");
		usePath(join(systemGit, ".."));
		assert.equal(tools.resolveGitSync().version, "2.43.0");
		mocks.probes.set(systemGit, { status: 0, stdout: "git version 2.50.0\n" });
		assert.equal(tools.resolveGitSync().version, "2.43.0");
		tools.resetGitProvisionStateForTest();
		assert.equal(tools.resolveGitSync().version, "2.50.0");

		usePath(join(tempDir, "none"));
		makeProvisionedGit("2.56.0");
		assert.equal(tools.resolveGitSync().version, "2.56.0");
		mocks.probes.set(provisionedExecutable(), { status: 0, stdout: "git version 2.57.0\n" });
		assert.equal(tools.resolveGitSync().version, "2.56.0");
		tools.resetGitProvisionStateForTest();
		assert.equal(tools.resolveGitSync().version, "2.57.0");

		const exited = await keptExitedPid();
		onTestFinished(() => exited.release());
		const leftover = join(agentDir, "bin", `.git-staging-${hostTag()}-${exited.pid}-1`);
		mkdirSync(leftover, { recursive: true });
		await tools.resolveGit();
		assert.equal(existsSync(leftover), false);
		mkdirSync(leftover, { recursive: true });
		await tools.resolveGit();
		assert.equal(existsSync(leftover), true);
		tools.resetGitProvisionStateForTest();
		await tools.resolveGit();
		assert.equal(existsSync(leftover), false);

		rmSync(installDir, { recursive: true });
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("gone", { status: 404 }));
		await tools.resolveGit().catch(() => undefined);
		assert.equal((caught(() => tools.resolveGitSync()) as { code?: string }).code, "download-failed");
		tools.resetGitProvisionStateForTest();
		assert.equal((caught(() => tools.resolveGitSync()) as { code?: string }).code, "not-installed");
	});

	describe.skipIf(isWindows)("a refresh that cannot be made is not retried by every resolution", () => {
		const provision = (overrides: Parameters<ToolsManager["withGitProvisionSettingsForTest"]>[0], options = {}) =>
			tools.withGitProvisionSettingsForTest(overrides, () => tools.resolveGit(options));

		async function installOlder() {
			const first = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')), undefined, "v2.56.0-2");
			serveArchive(first.bytes);
			await provision({ release: first.release });
			return { first, newer: releaseFor(first.bytes, undefined, "v2.56.0-3") };
		}

		/** Every download attempt answers 503, so one provisioning cycle is three requests; earlier calls are forgotten. */
		function failDownloads() {
			const fetchMock = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () => new Response("busy", { status: 503 }));
			fetchMock.mockClear();
			return fetchMock;
		}

		it("makes one download cycle and one warning however many times git is resolved", async () => {
			const { newer } = await installOlder();
			const fetchMock = failDownloads();
			const warnings: string[] = [];
			const onStatus = (status: { type: string; message: string }) => {
				if (status.type === "warning") warnings.push(status.message);
			};
			await tools.withGitProvisionSettingsForTest({ release: newer.release }, async () => {
				for (const _ of [1, 2, 3, 4]) await tools.resolveGit({ onStatus });
				await tools.getToolPath("git", { onStatus });
				await tools.getToolEnv("git", { onStatus });
			});
			assert.equal(fetchMock.mock.calls.length, 3);
			assert.equal(warnings.length, 1);
			assert.match(warnings[0]!, /\(HTTP 503\) \(download-failed\)/);

			tools.resetGitProvisionStateForTest();
			await provision({ release: newer.release }, { onStatus });
			assert.equal(fetchMock.mock.calls.length, 6);
			assert.equal(warnings.length, 2);
		});

		it("records the typed reason, shows it in the status, and clears it once the update succeeds", async () => {
			const { newer } = await installOlder();
			const pending = tools.withGitProvisionSettingsForTest({ release: newer.release }, async () =>
				tools.getGitStatus(),
			);
			const before = await pending;
			assert.equal(before.source, "provisioned");
			assert.deepEqual(before.source === "unavailable" ? undefined : before.update, {
				pinnedTag: "v2.56.0-3",
				installedTag: "v2.56.0-2",
			});

			failDownloads();
			const failed = await tools.withGitProvisionSettingsForTest({ release: newer.release }, async () => {
				await tools.resolveGit();
				return tools.getGitStatus();
			});
			assert.ok(failed.source !== "unavailable" && failed.update?.reason !== undefined);
			const reason = rehydrateGitProvisionError(failed.update.reason);
			assert.ok(reason instanceof GitUnavailableError);
			assert.equal(reason.code, "download-failed");
			assert.equal(failed.update.pinnedTag, "v2.56.0-3");
			assert.equal(failed.update.installedTag, "v2.56.0-2");

			tools.resetGitProvisionStateForTest();
			serveArchive(newer.bytes);
			await provision({ release: newer.release });
			const current = await tools.withGitProvisionSettingsForTest({ release: newer.release }, async () =>
				tools.getGitStatus(),
			);
			assert.ok(current.source !== "unavailable");
			assert.equal(current.update, undefined);
		});

		it("records the offline reason with the install command, warns once, and retries when online", async () => {
			const { newer } = await installOlder();
			mocks.osRelease = { id: "debian", idLike: [] };
			mocks.platform.mockReturnValue("linux");
			const fetchMock = vi.spyOn(globalThis, "fetch");
			fetchMock.mockClear();
			vi.stubEnv(ENV_OFFLINE, "1");
			const warnings: string[] = [];
			const onStatus = (status: { type: string; message: string }) => {
				if (status.type === "warning") warnings.push(status.message);
			};
			const status = await tools.withGitProvisionSettingsForTest({ release: newer.release }, async () => {
				await tools.resolveGit({ onStatus });
				await tools.resolveGit({ onStatus });
				return tools.getGitStatus();
			});
			assert.equal(fetchMock.mock.calls.length, 0);
			assert.equal(warnings.length, 1);
			assert.ok(status.source !== "unavailable" && status.update?.reason !== undefined);
			const reason = rehydrateGitProvisionError(status.update.reason);
			assert.ok(reason instanceof GitUnavailableError);
			assert.equal(reason.code, "offline");
			assert.equal(reason.fields.installCommand, "apt-get install git");

			vi.stubEnv(ENV_OFFLINE, "");
			const online = serveArchive(newer.bytes);
			online.mockClear();
			await provision({ release: newer.release });
			assert.equal(online.mock.calls.length, 1);
		});

		it("warns again for a different pinned release while offline, but not twice for the same one", async () => {
			const { newer } = await installOlder();
			vi.stubEnv(ENV_OFFLINE, "1");
			const warnings: string[] = [];
			const onStatus = (status: { type: string; message: string }) => {
				if (status.type === "warning") warnings.push(status.message);
			};
			const later = releaseFor(newer.bytes, undefined, "v2.56.0-4");
			await provision({ release: newer.release }, { onStatus });
			await provision({ release: newer.release }, { onStatus });
			assert.equal(warnings.length, 1);
			await provision({ release: later.release }, { onStatus });
			await provision({ release: later.release }, { onStatus });
			assert.equal(warnings.length, 2);
		});

		it("reports the offline reason after a failed download of the same release once the network is gone", async () => {
			const { newer } = await installOlder();
			failDownloads();
			const reasons: string[] = [];
			const onStatus = (status: { type: string; message: string }) => {
				if (status.type === "warning") reasons.push(status.message);
			};
			await provision({ release: newer.release }, { onStatus });
			vi.stubEnv(ENV_OFFLINE, "1");
			await provision({ release: newer.release }, { onStatus });
			assert.equal(reasons.length, 2);
			assert.match(reasons[0]!, /\(download-failed\)/);
			assert.match(reasons[1]!, /\(offline\)/);
		});

		it("shows a pending update without an installed tag when the install recorded none", async () => {
			const { newer } = await installOlder();
			rmSync(join(installDir, ".atomic-git-release.json"));
			const status = await tools.withGitProvisionSettingsForTest({ release: newer.release }, async () =>
				tools.getGitStatus(),
			);
			assert.ok(status.source !== "unavailable");
			assert.deepEqual(status.update, { pinnedTag: "v2.56.0-3" });
		});

		it("never takes the install lock to resolve an install of the pinned release", async () => {
			const first = releaseFor(archiveOf(gitScript('echo "git version 2.56.0"')), undefined, "v2.56.0-2");
			serveArchive(first.bytes);
			await provision({ release: first.release });
			let locks = 0;
			mocks.lock = async (real, file, options) => {
				locks += 1;
				return real.lock(file, options);
			};
			await provision({ release: first.release });
			await provision({ release: first.release });
			assert.equal(locks, 0);
		});
	});
});

describe("shared git status subscriptions (#4322)", () => {
	it.each([false, true])("keeps shared status callbacks registered, cancellation=%s", async (cancelOne) => {
		const fake = releaseFor(Buffer.from("invalid archive"), "0".repeat(64));
		const fetchMock = serveArchive(fake.bytes);
		const onStatus = vi.fn<(status: import("../src/utils/tools-manager.js").ToolStatus) => void>();
		const controller = new AbortController();
		const reason = new Error("one status subscriber left");
		await tools.withGitProvisionSettingsForTest({ release: fake.release }, async () => {
			const first = tools.resolveGit({ signal: controller.signal, onStatus }).catch((error: Error) => error);
			const second = tools.resolveGit({ onStatus }).catch((error: Error) => error);
			if (cancelOne) controller.abort(reason);
			onStatus.mockClear();
			const firstResult = await first;
			const secondResult = await second;
			assert.ok(secondResult instanceof GitUnavailableError);
			assert.equal(secondResult.code, "checksum-mismatch");
			assert.equal(secondResult.platform, process.platform);
			assert.equal(firstResult, cancelOne ? reason : secondResult);
		});
		assert.deepEqual(
			onStatus.mock.calls.map(([status]) => status.type),
			["info"],
		);
		assert.equal(fetchMock.mock.calls.length, 1);
		assert.equal(existsSync(installDir), false);
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	});

	it("stops a shared callback when its last subscriber cancels while another caller continues", async () => {
		const fake = releaseFor(Buffer.from("invalid archive"), "0".repeat(64));
		const fetchMock = serveArchive(fake.bytes);
		const sharedStatus = vi.fn<(status: import("../src/utils/tools-manager.js").ToolStatus) => void>();
		const survivingStatus = vi.fn<(status: import("../src/utils/tools-manager.js").ToolStatus) => void>();
		const firstController = new AbortController();
		const secondController = new AbortController();
		const firstReason = new Error("first subscriber left");
		const secondReason = new Error("last shared subscriber left");
		await tools.withGitProvisionSettingsForTest({ release: fake.release }, async () => {
			const first = tools
				.resolveGit({ signal: firstController.signal, onStatus: sharedStatus })
				.catch((error: Error) => error);
			const second = tools
				.resolveGit({ signal: secondController.signal, onStatus: sharedStatus })
				.catch((error: Error) => error);
			const surviving = tools.resolveGit({ onStatus: survivingStatus }).catch((error: Error) => error);
			firstController.abort(firstReason);
			secondController.abort(secondReason);
			sharedStatus.mockClear();
			survivingStatus.mockClear();
			assert.equal(await first, firstReason);
			assert.equal(await second, secondReason);
			const error = await surviving;
			assert.ok(error instanceof GitUnavailableError);
			assert.equal(error.code, "checksum-mismatch");
			assert.equal(error.platform, process.platform);
		});
		assert.equal(sharedStatus.mock.calls.length, 0);
		assert.deepEqual(
			survivingStatus.mock.calls.map(([status]) => status.type),
			["info"],
		);
		assert.equal(fetchMock.mock.calls.length, 1);
		assert.equal(getEventListeners(firstController.signal, "abort").length, 0);
		assert.equal(getEventListeners(secondController.signal, "abort").length, 0);
	});
});
