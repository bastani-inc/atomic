import { createTimeoutSignal, sleepFor } from "@bastani/atomic-timers";
import { execFile, spawnSync } from "child_process";
import { createHash, randomUUID } from "crypto";
import { type BigIntStats, existsSync, readdirSync, readFileSync, statSync } from "fs";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rename,
	rm,
	stat,
	utimes,
	writeFile,
} from "fs/promises";
import { arch, hostname, platform } from "os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import lockfile from "proper-lockfile";
import { setTimeout as delay } from "timers/promises";
import { ENV_OFFLINE, getBinDir, getEnvValue, VERSION } from "../config.js";
import { createChildProcessEnvironment } from "./child-process.ts";
import { createGitEnvironment } from "./git-env.ts";
import {
	attachGitCleanupFailure,
	GIT_MINIMUM_VERSION,
	type GitInstallPhase,
	GitProvisionConfigError,
	type GitProvisionError,
	type GitProvisionPhase,
	GitProvisionTimeoutError,
	type GitRejectedSystemGit,
	GitUnavailableError,
	type GitUnavailableFields,
	isGitProvisionError,
	type SerializedGitProvisionError,
} from "./git-errors.ts";
import { gitInstallCommand, type OsRelease, readOsRelease, readOsReleaseAsync } from "./git-install-command.ts";
import {
	findHelperExecutableAsync,
	type HelperLaunch,
	helperLaunchAsync,
	missingHelperOptions,
} from "./helper-command.ts";
import {
	isManagedToolError,
	ManagedToolDownloadError,
	type ManagedToolError,
	type ManagedToolName,
	type ManagedToolRequestPhase,
	ManagedToolTimeoutError,
} from "./managed-tool-errors.ts";
import { fetchWithRetry } from "./management-http.ts";
import { pathExists } from "./path-exists.ts";
import { getPiUserAgent } from "./pi-user-agent.ts";
import { windowsPowerShellEnvironment } from "./windows-powershell.ts";

const TOOLS_DIR = getBinDir();
const NETWORK_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;

function isOfflineModeEnabled(): boolean {
	const value = getEnvValue(ENV_OFFLINE);
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

interface ToolConfig {
	name: string;
	repo: string; // GitHub repo (e.g., "sharkdp/fd")
	binaryName: string; // Name of the binary inside the archive
	systemBinaryNames?: string[]; // Alternative system command names to try before downloading
	tagPrefix: string; // Prefix for tags (e.g., "v" for v1.0.0, "" for 1.0.0)
	getAssetName: (version: string, target: string) => string;
}

// Map Node's platform/arch to the release target suffix shared by fd and ripgrep.
// Only x64 and arm64 are mapped. Other architectures (e.g. ARM32 `arm`, `ia32`)
// must not fall back to x86-64 binaries (earendil-works/pi#11209).
function getReleaseTarget(plat: string, architecture: string): string | undefined {
	const archStr = architecture === "arm64" ? "aarch64" : architecture === "x64" ? "x86_64" : undefined;
	if (!archStr) return undefined;
	if (plat === "darwin") return `${archStr}-apple-darwin.tar.gz`;
	if (plat === "linux") return `${archStr}-unknown-linux-musl.tar.gz`;
	if (plat === "win32") return `${archStr}-pc-windows-msvc.zip`;
	return undefined;
}

const TOOLS: Record<string, ToolConfig> = {
	fd: {
		name: "fd",
		repo: "sharkdp/fd",
		binaryName: "fd",
		systemBinaryNames: ["fd", "fdfind"],
		tagPrefix: "v",
		getAssetName: (version, target) => `fd-v${version}-${target}`,
	},
	rg: {
		name: "ripgrep",
		repo: "BurntSushi/ripgrep",
		binaryName: "rg",
		tagPrefix: "",
		getAssetName: (version, target) => `ripgrep-${version}-${target}`,
	},
};

/**
 * The absolute path of `cmd` in PATH's absolute directories (never the working directory), when it runs
 * `cmd --version` successfully; null otherwise.
 */
async function systemCommandPath(cmd: string): Promise<string | null> {
	const env = createChildProcessEnvironment();
	const file = await findHelperExecutableAsync(cmd, { env });
	if (file === undefined) return null;
	return new Promise((resolvePromise) => {
		execFile(file, ["--version"], { env }, (error) => {
			resolvePromise(error === null || error === undefined ? file : null);
		});
	});
}

// Get the path to a tool (system-wide or in our tools dir)
export function getToolPath(tool: "fd" | "rg"): Promise<string | null>;
export function getToolPath(tool: "git", options?: ResolveGitOptions): Promise<string>;
export async function getToolPath(tool: "fd" | "rg" | "git", options?: ResolveGitOptions): Promise<string | null> {
	if (tool === "git") return (await resolveGit(options)).path;
	const config = TOOLS[tool];
	if (!config) return null;

	// Check our tools directory first
	const localPath = join(TOOLS_DIR, config.binaryName + (platform() === "win32" ? ".exe" : ""));
	if (await pathExists(localPath)) {
		return localPath;
	}

	// Then PATH: the tool's absolute path there, so it never starts from the working directory.
	const systemBinaryNames = config.systemBinaryNames ?? [config.binaryName];
	for (const systemBinaryName of systemBinaryNames) {
		const systemPath = await systemCommandPath(systemBinaryName);
		if (systemPath !== null) return systemPath;
	}

	return null;
}

interface ManagedToolRequest {
	readonly tool: ManagedToolName;
	readonly phase: ManagedToolRequestPhase;
	readonly url: string;
	readonly timeoutMs: number;
	readonly init: RequestInit;
}

// A bare "fetch failed" TypeError hides the actionable detail (DNS, TLS, refused) in its cause chain. Depth-capped to
// guard against circular chains.
function describeFailure(error: unknown): string {
	const messages: string[] = [];
	for (
		let current: unknown = error, depth = 0;
		current instanceof Error && depth < 5;
		current = current.cause, depth++
	) {
		if (!messages.includes(current.message)) messages.push(current.message);
	}
	return messages.length > 0 ? messages.join(": ") : String(error);
}

// One release request under its own time limit. Every failure is reported as a typed error that names the request's
// URL and keeps the underlying failure as its cause.
async function requestManagedTool<T>(
	request: ManagedToolRequest,
	read: (response: Response) => Promise<T>,
): Promise<T> {
	const { tool, phase, url, timeoutMs } = request;
	const startedAt = Date.now();
	const { signal: timeout, clear } = createTimeoutSignal(timeoutMs);
	try {
		return await read(await fetchWithRetry(url, { ...request.init, signal: timeout }));
	} catch (error) {
		if (isManagedToolError(error)) throw error;
		if (timeout.aborted)
			throw new ManagedToolTimeoutError(
				{ tool, phase, url, timeoutMs, elapsedMs: Date.now() - startedAt },
				{ cause: error },
			);
		throw new ManagedToolDownloadError({ tool, phase, url, detail: describeFailure(error) }, { cause: error });
	} finally {
		clear();
	}
}

// Resolve the latest release version from the release page redirect, avoiding
// the anonymous api.github.com quota shared by corporate proxies and CI runners.
export async function getLatestVersion(tool: ManagedToolName): Promise<string> {
	const url = `https://github.com/${TOOLS[tool].repo}/releases/latest`;
	const init: RequestInit = { headers: { "User-Agent": getPiUserAgent(VERSION) }, redirect: "manual" };
	return requestManagedTool(
		{ tool, phase: "resolve-version", url, timeoutMs: NETWORK_TIMEOUT_MS, init },
		async (response) => {
			try {
				await response.body?.cancel();
			} catch {
				// Discarding the redirect body is best-effort.
			}
			const unexpected = (detail: string) =>
				new ManagedToolDownloadError({ tool, phase: "resolve-version", url, httpStatus: response.status, detail });
			const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
			if (!location) throw unexpected("no release redirect");
			const tag = new URL(location, "https://github.com").pathname.split("/").pop();
			if (!tag || !location.includes("/releases/tag/")) throw unexpected(`redirected to ${location}`);
			let decodedTag: string;
			try {
				decodedTag = decodeURIComponent(tag);
			} catch {
				throw unexpected(`redirected to ${location}`);
			}
			const version = decodedTag.replace(/^v/, "");
			if (!version || version.includes("..") || !/^[0-9A-Za-z._+-]+$/.test(version)) {
				throw unexpected(`redirected to ${location}`);
			}
			return version;
		},
	);
}

async function downloadFile(tool: ManagedToolName, url: string, dest: string): Promise<void> {
	const archive = await requestManagedTool(
		{ tool, phase: "download", url, timeoutMs: DOWNLOAD_TIMEOUT_MS, init: {} },
		async (response) => {
			if (!response.ok || !response.body)
				throw new ManagedToolDownloadError({
					tool,
					phase: "download",
					url,
					httpStatus: response.status,
					...(response.ok ? { detail: "empty response body" } : {}),
				});
			return Buffer.from(await response.arrayBuffer());
		},
	);
	await writeFile(dest, archive);
}

async function findBinaryRecursively(rootDir: string, binaryFileName: string): Promise<string | null> {
	const stack: string[] = [rootDir];

	while (stack.length > 0) {
		const currentDir = stack.pop();
		if (!currentDir) continue;

		const entries = await readdir(currentDir, { withFileTypes: true });
		for (const entry of entries) {
			const fullPath = join(currentDir, entry.name);
			if (entry.isFile() && entry.name === binaryFileName) {
				return fullPath;
			}
			if (entry.isDirectory()) {
				stack.push(fullPath);
			}
		}
	}

	return null;
}

function formatExecFileFailure(
	error: Error & { code?: number | string | null },
	stdout: string,
	stderr: string,
): string {
	const trimmedStderr = stderr.trim();
	if (trimmedStderr) {
		return trimmedStderr;
	}
	const trimmedStdout = stdout.trim();
	if (trimmedStdout) {
		return trimmedStdout;
	}
	if (typeof error.code === "number") {
		return `exit status ${error.code}`;
	}
	if (error.message) {
		return error.message;
	}
	return "exit status unknown";
}

function runExtractionCommand(
	command: string,
	args: string[],
	env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
	const childEnv = createChildProcessEnvironment(undefined, env);
	return helperLaunchAsync(command, { env: childEnv }).then(
		(launch) =>
			new Promise((resolvePromise) => {
				execFile(launch.file, args, { env: childEnv, ...missingHelperOptions(launch) }, (error, stdout, stderr) => {
					if (!error) {
						resolvePromise(null);
						return;
					}
					resolvePromise(
						`${command}: ${formatExecFileFailure(error, String(stdout ?? ""), String(stderr ?? ""))}`,
					);
				});
			}),
	);
}

async function extractTarGzArchive(archivePath: string, extractDir: string, assetName: string): Promise<void> {
	const failure = await runExtractionCommand("tar", ["xzf", archivePath, "-C", extractDir]);
	if (failure) {
		throw new Error(`Failed to extract ${assetName}: ${failure}`);
	}
}

async function getWindowsTarCommand(): Promise<string> {
	const systemRoot = process.env.SystemRoot;
	if (systemRoot) {
		const systemTar = join(systemRoot, "System32", "tar.exe");
		if (await pathExists(systemTar)) {
			return systemTar;
		}
	}
	return "tar.exe";
}

async function extractZipArchive(archivePath: string, extractDir: string, assetName: string): Promise<void> {
	const failures: string[] = [];

	if (platform() === "win32") {
		// Windows ships bsdtar as tar.exe, which supports zip files. Prefer the
		// System32 binary over Git Bash's GNU tar, which does not handle zip archives.
		const tarFailure = await runExtractionCommand(await getWindowsTarCommand(), [
			"xf",
			archivePath,
			"-C",
			extractDir,
		]);
		if (!tarFailure) return;
		failures.push(tarFailure);

		const script =
			"& { param($archive, $destination) $ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $archive -DestinationPath $destination -Force }";
		const powershellFailure = await runExtractionCommand(
			"powershell.exe",
			[
				"-NoLogo",
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"Bypass",
				"-Command",
				script,
				archivePath,
				extractDir,
			],
			windowsPowerShellEnvironment(),
		);
		if (!powershellFailure) return;
		failures.push(powershellFailure);
	} else {
		const unzipFailure = await runExtractionCommand("unzip", ["-q", archivePath, "-d", extractDir]);
		if (!unzipFailure) return;
		failures.push(unzipFailure);

		const tarFailure = await runExtractionCommand("tar", ["xf", archivePath, "-C", extractDir]);
		if (!tarFailure) return;
		failures.push(tarFailure);
	}

	throw new Error(`Failed to extract ${assetName}: ${failures.join("; ")}`);
}

// Download and install a tool
async function downloadTool(tool: "fd" | "rg"): Promise<string> {
	const config = TOOLS[tool];
	if (!config) throw new Error(`Unknown tool: ${tool}`);

	const plat = platform();
	const architecture = arch();
	const target = getReleaseTarget(plat, architecture);
	if (!target) {
		throw new Error(`Unsupported platform: ${plat}/${architecture}`);
	}

	// fd is pinned on darwin/x64; skip the version lookup there.
	const version =
		tool === "fd" && plat === "darwin" && architecture === "x64" ? "10.3.0" : await getLatestVersion(tool);
	const assetName = config.getAssetName(version, target);

	// Create tools directory
	await mkdir(TOOLS_DIR, { recursive: true });

	const downloadUrl = `https://github.com/${config.repo}/releases/download/${config.tagPrefix}${version}/${assetName}`;
	const archivePath = join(TOOLS_DIR, assetName);
	const binaryExt = plat === "win32" ? ".exe" : "";
	const binaryPath = join(TOOLS_DIR, config.binaryName + binaryExt);

	// Download
	await downloadFile(tool, downloadUrl, archivePath);

	// Extract into a unique temp directory. fd and rg downloads can run concurrently
	// during startup, so sharing a fixed directory causes races.
	const extractDir = join(
		TOOLS_DIR,
		`extract_tmp_${config.binaryName}_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
	);
	await mkdir(extractDir, { recursive: true });

	try {
		if (assetName.endsWith(".tar.gz")) {
			await extractTarGzArchive(archivePath, extractDir, assetName);
		} else if (assetName.endsWith(".zip")) {
			await extractZipArchive(archivePath, extractDir, assetName);
		} else {
			throw new Error(`Unsupported archive format: ${assetName}`);
		}

		// Find the binary in extracted files. Some archives contain files directly
		// at root, others nest under a versioned subdirectory.
		const binaryFileName = config.binaryName + binaryExt;
		const extractedDir = join(extractDir, assetName.replace(/\.(tar\.gz|zip)$/, ""));
		const extractedBinaryCandidates = [join(extractedDir, binaryFileName), join(extractDir, binaryFileName)];
		let extractedBinary: string | undefined;
		for (const candidate of extractedBinaryCandidates) {
			if (await pathExists(candidate)) {
				extractedBinary = candidate;
				break;
			}
		}

		if (!extractedBinary) {
			extractedBinary = (await findBinaryRecursively(extractDir, binaryFileName)) ?? undefined;
		}

		if (extractedBinary) {
			await rename(extractedBinary, binaryPath);
		} else {
			throw new Error(`Binary not found in archive: expected ${binaryFileName} under ${extractDir}`);
		}

		// Make executable (Unix only)
		if (plat !== "win32") {
			await chmod(binaryPath, 0o755);
		}
	} finally {
		// Cleanup
		await rm(archivePath, { force: true });
		await rm(extractDir, { recursive: true, force: true });
	}

	return binaryPath;
}

// Termux package names for tools
const TERMUX_PACKAGES: Record<string, string> = {
	fd: "fd",
	rg: "ripgrep",
};

/** A managed-tool readiness update, reported to the caller that asked. */
export interface ToolStatus {
	type: "info" | "warning";
	message: string;
	/** The typed failure behind a warning about a failed fd or ripgrep download: the request's URL and its cause. */
	error?: ManagedToolError;
}

/**
 * Ensure a tool is available, downloading if necessary.
 *
 * Progress and problems are reported through `onStatus`; the function never
 * writes to the console itself, because in a fullscreen session a console
 * write lands in the alternate screen and corrupts the frame. Callers without
 * a status sink stay silent.
 *
 * Returns the tool path, or undefined if unavailable. When a download fails, the
 * last warning carries the typed failure as `error`.
 */
export async function ensureTool(
	tool: "fd" | "rg" | "git",
	onStatus?: (status: ToolStatus) => void,
): Promise<string | undefined> {
	if (tool === "git") return ensureGit(onStatus);

	const existingPath = await getToolPath(tool);
	if (existingPath) {
		return existingPath;
	}

	const config = TOOLS[tool];
	if (!config) return undefined;

	if (isOfflineModeEnabled()) {
		onStatus?.({ type: "warning", message: `${config.name} not found. Offline mode enabled, skipping download.` });
		return undefined;
	}

	// On Android/Termux, Linux binaries don't work due to Bionic libc incompatibility.
	// Users must install via pkg.
	if (platform() === "android") {
		const pkgName = TERMUX_PACKAGES[tool] ?? tool;
		onStatus?.({ type: "warning", message: `${config.name} not found. Install with: pkg install ${pkgName}` });
		return undefined;
	}

	// Prebuilt downloads only exist for the targets mapped in getReleaseTarget.
	if (!getReleaseTarget(platform(), arch())) {
		onStatus?.({
			type: "warning",
			message: `${config.name} not found. Automatic download is not supported on ${platform()}/${arch()}. Install ${config.name} with your system package manager.`,
		});
		return undefined;
	}

	// Tool not found - download it
	onStatus?.({ type: "info", message: `${config.name} not found. Downloading...` });

	try {
		const path = await downloadTool(tool);
		onStatus?.({ type: "info", message: `${config.name} installed to ${path}` });
		return path;
	} catch (e) {
		onStatus?.(
			isManagedToolError(e)
				? { type: "warning", message: e.message, error: e }
				: { type: "warning", message: `Failed to download ${config.name}: ${describeFailure(e)}` },
		);
		return undefined;
	}
}

/**
 * The failure of a search that needs fd or ripgrep when neither PATH nor Atomic's tools folder has it and Atomic didn't
 * download it, with `warning` saying why (offline mode, or a platform with no download), and how to install it.
 */
export function missingSearchTool(tool: "fd" | "rg", warning: string | undefined): Error {
	const install =
		tool === "rg"
			? "Install ripgrep so `rg` is on PATH, for example with `brew install ripgrep` on macOS or `sudo apt install ripgrep` on Debian and Ubuntu, then search again."
			: "Install fd so `fd` or `fdfind` is on PATH, for example with `brew install fd` on macOS or `sudo apt install fd-find` on Debian and Ubuntu, then search again.";
	const name = tool === "rg" ? "ripgrep (`rg`)" : "`fd`";
	const why = warning === undefined ? "" : ` (${warning.replace(/\.$/, "")})`;
	return new Error(
		`Atomic runs this search with ${name}, which isn't installed, and Atomic didn't download it${why}. ${install}`,
	);
}

// Git is provisioned as a complete distribution (helpers, templates, CA bundle), not a single binary, so it has its
// own pinned release table, layout, and environment.

export type GitTargetKey =
	| "darwin-x64"
	| "darwin-arm64"
	| "linux-x64"
	| "linux-arm64"
	| "linux-arm"
	| "win32-x64"
	| "win32-arm64"
	| "win32-ia32";

export interface GitRelease {
	readonly repo: string;
	readonly tag: string;
	readonly version: string;
	readonly assets: Readonly<Record<GitTargetKey, { readonly name: string; readonly sha256: string }>>;
}

/** The pinned desktop/dugite-native release Atomic provisions; every archive is verified against its SHA-256 here. */
export const GIT_RELEASE: GitRelease = {
	repo: "desktop/dugite-native",
	tag: "v2.56.0-2",
	version: "2.56.0",
	assets: {
		"darwin-x64": {
			name: "dugite-native-v2.56.0-a44aeca-macOS-x64.tar.gz",
			sha256: "52cc663281e1ec2f1d76ba781193ca4847e62dbbf767f6c99ec9ec5b978a7659",
		},
		"darwin-arm64": {
			name: "dugite-native-v2.56.0-a44aeca-macOS-arm64.tar.gz",
			sha256: "1110de343de11cc6f469b782b60f36217b9199b5e06875dd65baa26dd60563c7",
		},
		"linux-x64": {
			name: "dugite-native-v2.56.0-a44aeca-ubuntu-x64.tar.gz",
			sha256: "1efd8ce0516b670b6b6d0f49ecaf395ceb8cf7fff3f5857259763d97a1238df9",
		},
		"linux-arm64": {
			name: "dugite-native-v2.56.0-a44aeca-ubuntu-arm64.tar.gz",
			sha256: "d5ce120515bf3013a014e6a918aa87ec0f7a6f5f9687c48d50127e637cb9b6c2",
		},
		"linux-arm": {
			name: "dugite-native-v2.56.0-a44aeca-ubuntu-arm.tar.gz",
			sha256: "7a14edae189f791e64f8d037c8e3830acd648cd1ad891db40c8d6469d33b36cd",
		},
		"win32-x64": {
			name: "dugite-native-v2.56.0-a44aeca-windows-x64.tar.gz",
			sha256: "f1e17876337d7be143e5d51976da36643d65528125cfbc14d57f171de0fd5f14",
		},
		"win32-arm64": {
			name: "dugite-native-v2.56.0-a44aeca-windows-arm64.tar.gz",
			sha256: "1834e7817589f25f97ae0f309ef4733578a6b8dbd438ed29f898d075e6ead4c2",
		},
		"win32-ia32": {
			name: "dugite-native-v2.56.0-a44aeca-windows-x86.tar.gz",
			sha256: "ef98c4e84c916e95ee1b3c894240f37db264b06265999e841a6eb54822899da4",
		},
	},
};

/** The Linux builds link against glibc 2.34. */
const GIT_GLIBC_MINIMUM = "2.34";
const GIT_PROBE_TIMEOUT_MS = 10_000;
const GIT_STAGING_PREFIX = ".git-staging-";
const GIT_RELEASES_DIR = "releases";
const GIT_SELECTED_RELEASE = "selected";
const GIT_RELEASE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface GitProvisionSettings {
	readonly release: GitRelease;
	readonly downloadTimeoutMs: number;
	readonly extractTimeoutMs: number;
	readonly verifyTimeoutMs: number;
	readonly lockWaitTimeoutMs: number;
	readonly lockStaleMs: number;
	readonly lockUpdateMs: number;
	readonly lockPollMs: number;
}

const DEFAULT_GIT_PROVISION_SETTINGS: GitProvisionSettings = {
	release: GIT_RELEASE,
	downloadTimeoutMs: 600_000,
	extractTimeoutMs: 300_000,
	verifyTimeoutMs: 30_000,
	lockWaitTimeoutMs: 900_000,
	lockStaleMs: 20_000,
	lockUpdateMs: 5_000,
	lockPollMs: 250,
};

let gitProvisionSettings = DEFAULT_GIT_PROVISION_SETTINGS;

/** Provision from a test release with short limits while `callback` runs. Not part of the public API. */
export async function withGitProvisionSettingsForTest<T>(
	overrides: Partial<GitProvisionSettings>,
	callback: () => Promise<T>,
): Promise<T> {
	const previous = gitProvisionSettings;
	gitProvisionSettings = { ...previous, ...overrides };
	try {
		return await callback();
	} finally {
		gitProvisionSettings = previous;
	}
}

export type GitLibc = { readonly family: "glibc"; readonly version?: string } | { readonly family: "musl" };

export interface GitDistributionTarget {
	readonly key: GitTargetKey;
	readonly asset: string;
	readonly sha256: string;
	readonly url: string;
}

type UnsupportedPlatformFields = Extract<GitUnavailableFields, { readonly code: "unsupported-platform" }>;
export type GitTargetResolution =
	| { readonly supported: true; readonly target: GitDistributionTarget }
	| { readonly supported: false; readonly fields: UnsupportedPlatformFields };

/** Where the portable git lives once installed: `<getBinDir()>/git`. */
export function getGitInstallDir(): string {
	return join(TOOLS_DIR, "git");
}

/** Compare major.minor.patch versions; a missing component counts as 0. */
function compareVersions(left: string, right: string): number {
	const leftParts = left.split(".").map(Number);
	const rightParts = right.split(".").map(Number);
	for (const index of [0, 1, 2]) {
		const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

/** `git version 2.39.5 (Apple Git-154)` → `2.39.5`; undefined when the output is not a git version line. */
export function parseGitVersion(output: string): string | undefined {
	const match = /^git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(output.trim());
	return match === null ? undefined : `${match[1]}.${match[2]}.${match[3] ?? "0"}`;
}

function supportedArchitecture(plat: string, architecture: string): boolean {
	if (plat === "darwin") return architecture === "x64" || architecture === "arm64";
	if (plat === "linux") return architecture === "x64" || architecture === "arm64" || architecture === "arm";
	return architecture === "x64" || architecture === "arm64" || architecture === "ia32";
}

/** Map a platform, architecture, and (on Linux) libc to the pinned asset, or say why there is none. */
export function getGitDistributionTarget(
	plat: string,
	architecture: string,
	libc: GitLibc | undefined,
	release: GitRelease = GIT_RELEASE,
	osRelease?: OsRelease,
): GitTargetResolution {
	const unsupported = (
		reason: UnsupportedPlatformFields["reason"],
		extra: { readonly libc?: string } = {},
	): GitTargetResolution => {
		const installCommand = gitInstallCommand(plat, osRelease, libc?.family === "musl");
		return {
			supported: false,
			fields: {
				code: "unsupported-platform",
				reason,
				platform: plat,
				arch: architecture,
				...extra,
				...(installCommand === undefined ? {} : { installCommand }),
			},
		};
	};
	if (plat !== "darwin" && plat !== "linux" && plat !== "win32") return unsupported("platform");
	if (libc?.family === "musl") return unsupported("musl", { libc: "musl" });
	if (libc?.version !== undefined && compareVersions(libc.version, GIT_GLIBC_MINIMUM) < 0)
		return unsupported("glibc-too-old", { libc: `glibc ${libc.version}` });
	if (!supportedArchitecture(plat, architecture)) return unsupported("architecture");
	const key = `${plat}-${architecture}` as GitTargetKey;
	const asset = release.assets[key];
	return {
		supported: true,
		target: {
			key,
			asset: asset.name,
			sha256: asset.sha256,
			url: `https://github.com/${release.repo}/releases/download/${release.tag}/${asset.name}`,
		},
	};
}

let detectedLibc: GitLibc | undefined;

function muslLoaderPresent(): boolean {
	return ["/lib", "/usr/lib"].some(
		(directory) => existsSync(directory) && readdirSync(directory).some((name) => name.startsWith("ld-musl-")),
	);
}

async function muslLoaderPresentAsync(): Promise<boolean> {
	for (const directory of ["/lib", "/usr/lib"]) {
		if (!(await pathExists(directory))) continue;
		const entries = await readdir(directory);
		if (entries.some((name) => name.startsWith("ld-musl-"))) return true;
	}
	return false;
}

/** glibc from the runtime report; otherwise musl when its loader exists. */
export function detectLinuxLibc(): GitLibc {
	if (detectedLibc !== undefined) return detectedLibc;
	const report = process.report?.getReport() as { readonly header?: { readonly glibcVersionRuntime?: string } };
	const glibcVersion = report?.header?.glibcVersionRuntime;
	detectedLibc =
		typeof glibcVersion === "string"
			? { family: "glibc", version: glibcVersion }
			: muslLoaderPresent()
				? { family: "musl" }
				: { family: "glibc" };
	return detectedLibc;
}

async function detectLinuxLibcAsync(): Promise<GitLibc> {
	if (detectedLibc !== undefined) return detectedLibc;
	const report = process.report?.getReport() as { readonly header?: { readonly glibcVersionRuntime?: string } };
	const glibcVersion = report?.header?.glibcVersionRuntime;
	detectedLibc =
		typeof glibcVersion === "string"
			? { family: "glibc", version: glibcVersion }
			: (await muslLoaderPresentAsync())
				? { family: "musl" }
				: { family: "glibc" };
	return detectedLibc;
}

/** The command that installs git on this machine, as an error field (os-release is read once per process). */
function installCommandField(): { readonly installCommand?: string } {
	const plat = platform();
	const installCommand = gitInstallCommand(plat, plat === "linux" ? readOsRelease() : undefined);
	return installCommand === undefined ? {} : { installCommand };
}

async function installCommandFieldAsync(): Promise<{ readonly installCommand?: string }> {
	const plat = platform();
	const installCommand = gitInstallCommand(plat, plat === "linux" ? await readOsReleaseAsync() : undefined);
	return installCommand === undefined ? {} : { installCommand };
}

/** Where this error happened, and the command that installs git here. */
function hostPlatform(): { readonly platform: string; readonly arch: string; readonly installCommand?: string } {
	return { platform: platform(), arch: arch(), ...installCommandField() };
}

async function hostPlatformAsync(): Promise<{
	readonly platform: string;
	readonly arch: string;
	readonly installCommand?: string;
}> {
	return { platform: platform(), arch: arch(), ...(await installCommandFieldAsync()) };
}

function currentGitTarget(): GitTargetResolution {
	const plat = platform();
	return getGitDistributionTarget(
		plat,
		arch(),
		plat === "linux" ? detectLinuxLibc() : undefined,
		gitProvisionSettings.release,
		plat === "linux" ? readOsRelease() : undefined,
	);
}

async function currentGitTargetAsync(): Promise<GitTargetResolution> {
	const plat = platform();
	return getGitDistributionTarget(
		plat,
		arch(),
		plat === "linux" ? await detectLinuxLibcAsync() : undefined,
		gitProvisionSettings.release,
		plat === "linux" ? await readOsReleaseAsync() : undefined,
	);
}

interface GitDistributionLayout {
	readonly root: string;
	readonly executable: string;
	readonly execPath: string;
	readonly templateDir: string;
	readonly systemConfig?: string;
	readonly caBundle?: string;
	readonly shellPathEntry: string;
	/** Git for Windows: its system configuration leaves `core.longpaths` off, which fails paths over 260 characters. */
	readonly longPaths?: true;
}

function windowsGitSubfolder(architecture: string): string {
	if (architecture === "arm64") return "clangarm64";
	return architecture === "ia32" ? "mingw32" : "ucrt64";
}

function gitLayout(root: string, plat: string, architecture: string): GitDistributionLayout {
	if (plat === "win32") {
		const subfolder = join(root, windowsGitSubfolder(architecture));
		return {
			root,
			executable: join(root, "cmd", "git.exe"),
			execPath: join(subfolder, "libexec", "git-core"),
			templateDir: join(subfolder, "share", "git-core", "templates"),
			caBundle: join(subfolder, "etc", "ssl", "certs", "ca-bundle.crt"),
			shellPathEntry: join(root, "cmd"),
			longPaths: true,
		};
	}
	return {
		root,
		executable: join(root, "bin", "git"),
		execPath: join(root, "libexec", "git-core"),
		templateDir: join(root, "share", "git-core", "templates"),
		systemConfig: join(root, "etc", "gitconfig"),
		...(plat === "linux" ? { caBundle: join(root, "ssl", "cacert.pem") } : {}),
		shellPathEntry: join(root, "bin"),
	};
}

function currentGitLayout(root = getGitInstallDir()): GitDistributionLayout {
	return gitLayout(root, platform(), arch());
}

/**
 * The variables a portable git needs. Caller-provided `GIT_CONFIG_SYSTEM` and `GIT_SSL_CAINFO` win; a defaulted
 * `GIT_SSL_CAINFO` takes precedence over `http.sslCAInfo` in git configuration. On Windows `core.longpaths=true` is
 * added after the caller's own `GIT_CONFIG_COUNT` entries, so paths over 260 characters work (#4932).
 */
function portableGitEnv(layout: GitDistributionLayout, baseEnv: NodeJS.ProcessEnv): Record<string, string> {
	const env: Record<string, string> = { GIT_EXEC_PATH: layout.execPath, GIT_TEMPLATE_DIR: layout.templateDir };
	if (layout.systemConfig !== undefined && !baseEnv.GIT_CONFIG_SYSTEM) env.GIT_CONFIG_SYSTEM = layout.systemConfig;
	if (layout.caBundle !== undefined && !baseEnv.GIT_SSL_CAINFO) env.GIT_SSL_CAINFO = layout.caBundle;
	if (layout.longPaths) {
		const count = Number.parseInt(baseEnv.GIT_CONFIG_COUNT ?? "", 10);
		const index = Number.isInteger(count) && count > 0 ? count : 0;
		env[`GIT_CONFIG_KEY_${index}`] = "core.longpaths";
		env[`GIT_CONFIG_VALUE_${index}`] = "true";
		env.GIT_CONFIG_COUNT = String(index + 1);
	}
	return env;
}

function pathValueOf(env: NodeJS.ProcessEnv): string {
	const key = Object.keys(env).find((name) => name.toLowerCase() === "path") ?? "PATH";
	return env[key] ?? "";
}

function isWithin(child: string, parent: string): boolean {
	const fromParent = relative(parent, child);
	return fromParent !== ".." && !fromParent.startsWith(`..${sep}`) && !isAbsolute(fromParent);
}

interface SystemGitCandidate {
	readonly path: string;
	readonly signature: string;
}

function systemGitSignature(candidate: string, stats: BigIntStats): string {
	return JSON.stringify([
		candidate,
		String(stats.dev),
		String(stats.ino),
		String(stats.size),
		String(stats.mtimeNs),
		String(stats.ctimeNs),
		String(stats.mode),
	]);
}

/**
 * How a PATH lookup treats a failure to read a candidate it can't classify, such as EIO: `throw` surfaces it when
 * Atomic picks the git it runs; `skip` treats the candidate as no git, as a shell's own PATH search does.
 */
type UnreadableCandidate = "throw" | "skip";

/** A candidate that fails with these is never a git anyone can run: no permission, or a symbolic link loop. */
function isUnusableCandidateFailure(error: unknown): boolean {
	const code = errnoCode(error);
	return code === "EACCES" || code === "EPERM" || code === "ELOOP";
}

function inspectSystemGitCandidate(
	candidate: string,
	plat: string,
	unreadable: UnreadableCandidate = "throw",
): SystemGitCandidate | undefined {
	try {
		const stats = statSync(candidate, { bigint: true, throwIfNoEntry: false });
		if (stats?.isFile() !== true || (plat !== "win32" && (stats.mode & 0o111n) === 0n)) return undefined;
		return {
			path: candidate,
			signature: systemGitSignature(candidate, stats),
		};
	} catch (error) {
		if (unreadable === "skip" || isUnusableCandidateFailure(error)) return undefined;
		throw error;
	}
}

async function inspectSystemGitCandidateAsync(
	candidate: string,
	plat: string,
	unreadable: UnreadableCandidate = "throw",
): Promise<SystemGitCandidate | undefined> {
	try {
		const stats = await stat(candidate, { bigint: true }).catch((error: unknown) => {
			if (errnoCode(error) === "ENOENT" || errnoCode(error) === "ENOTDIR") return undefined;
			throw error;
		});
		if (stats?.isFile() !== true || (plat !== "win32" && (stats.mode & 0o111n) === 0n)) return undefined;
		return {
			path: candidate,
			signature: systemGitSignature(candidate, stats),
		};
	} catch (error) {
		if (unreadable === "skip" || isUnusableCandidateFailure(error)) return undefined;
		throw error;
	}
}

/**
 * The first git in an absolute PATH directory, ignoring Atomic's own portable copy. Empty and relative entries name
 * the working directory, which may be an untrusted repository, so they are never searched.
 */
function findSystemGit(
	pathValue: string,
	portableRoot: string,
	plat: string,
	unreadable: UnreadableCandidate = "throw",
): SystemGitCandidate | undefined {
	const executable = plat === "win32" ? "git.exe" : "git";
	for (const entry of pathValue.split(delimiter)) {
		if (!isAbsolute(entry)) continue;
		const directory = resolve(entry);
		if (isWithin(directory, portableRoot)) continue;
		const candidate = inspectSystemGitCandidate(join(directory, executable), plat, unreadable);
		if (candidate !== undefined) return candidate;
	}
	return undefined;
}

async function findSystemGitAsync(
	pathValue: string,
	portableRoot: string,
	plat: string,
	unreadable: UnreadableCandidate = "throw",
): Promise<SystemGitCandidate | undefined> {
	const executable = plat === "win32" ? "git.exe" : "git";
	for (const entry of pathValue.split(delimiter)) {
		if (!isAbsolute(entry)) continue;
		const directory = resolve(entry);
		if (isWithin(directory, portableRoot)) continue;
		const candidate = await inspectSystemGitCandidateAsync(join(directory, executable), plat, unreadable);
		if (candidate !== undefined) return candidate;
	}
	return undefined;
}

const SYSTEM_GIT_MEMO_LIMIT = 16;

/** The git each PATH last held, so the next shell lookup checks that one file instead of every PATH directory. */
const systemGitOnPathMemo = new Map<string, string>();

function systemGitMemoKey(pathValue: string, portableRoot: string, plat: string): string {
	return `${portableRoot}\0${plat}\0${pathValue}`;
}

function rememberSystemGit(key: string, candidate: SystemGitCandidate | undefined): void {
	systemGitOnPathMemo.delete(key);
	if (candidate === undefined) return;
	systemGitOnPathMemo.set(key, candidate.path);
	if (systemGitOnPathMemo.size > SYSTEM_GIT_MEMO_LIMIT) {
		const oldest = systemGitOnPathMemo.keys().next().value;
		if (oldest !== undefined) systemGitOnPathMemo.delete(oldest);
	}
}

/**
 * Whether any git is on PATH, as a shell's own PATH search sees it: a candidate that can't be read counts as no git.
 * The same answer as a full scan, checking the git it found last first.
 */
function hasSystemGit(pathValue: string, portableRoot: string, plat: string): boolean {
	const key = systemGitMemoKey(pathValue, portableRoot, plat);
	const remembered = systemGitOnPathMemo.get(key);
	if (remembered !== undefined && inspectSystemGitCandidate(remembered, plat, "skip") !== undefined) return true;
	const candidate = findSystemGit(pathValue, portableRoot, plat, "skip");
	rememberSystemGit(key, candidate);
	return candidate !== undefined;
}

async function hasSystemGitAsync(pathValue: string, portableRoot: string, plat: string): Promise<boolean> {
	const key = systemGitMemoKey(pathValue, portableRoot, plat);
	const remembered = systemGitOnPathMemo.get(key);
	if (remembered !== undefined && (await inspectSystemGitCandidateAsync(remembered, plat, "skip")) !== undefined) {
		return true;
	}
	const candidate = await findSystemGitAsync(pathValue, portableRoot, plat, "skip");
	rememberSystemGit(key, candidate);
	return candidate !== undefined;
}

function probeGitVersion(executable: string, overrides: Record<string, string> | undefined): string | undefined {
	const result = spawnSync(executable, ["--version"], {
		timeout: GIT_PROBE_TIMEOUT_MS,
		env: createGitEnvironment(overrides, createChildProcessEnvironment()),
	});
	return result.status === 0 ? parseGitVersion(String(result.stdout)) : undefined;
}

function probeGitVersionAsync(
	executable: string,
	overrides: Record<string, string> | undefined,
): Promise<string | undefined> {
	return new Promise((resolvePromise) => {
		execFile(
			executable,
			["--version"],
			{
				timeout: GIT_PROBE_TIMEOUT_MS,
				env: createGitEnvironment(overrides, createChildProcessEnvironment()),
			},
			(error, stdout) => {
				if (error !== null) {
					resolvePromise(undefined);
					return;
				}
				resolvePromise(parseGitVersion(String(stdout)));
			},
		);
	});
}

/** Undefined when no git is on PATH. */
type SystemGitProbe =
	| undefined
	| { readonly kind: "usable"; readonly path: string; readonly version: string }
	| { readonly kind: "rejected"; readonly rejected: GitRejectedSystemGit };

interface CachedSystemGitProbe {
	readonly probe: Exclude<SystemGitProbe, undefined>;
	readonly signature: string;
}

const systemGitProbes = new Map<string, CachedSystemGitProbe>();
const provisionedGitVersions = new Map<string, string>();
let lastProvisionFailure: GitProvisionError | undefined;

/** Forget probes and the last provisioning failure, as a new process would. Not part of the public API. */
export function resetGitProvisionStateForTest(): void {
	sweptAbandonedInstalls = false;
	staleRefresh = undefined;
	systemGitProbes.clear();
	systemGitOnPathMemo.clear();
	provisionedGitVersions.clear();
	lastProvisionFailure = undefined;
}

function probeSystemGit(): SystemGitProbe {
	const pathValue = pathValueOf(process.env);
	const root = getGitInstallDir();
	const key = `${root}\0${pathValue}`;
	const cached = systemGitProbes.get(key);
	const candidate = findSystemGit(pathValue, root, platform());
	if (candidate === undefined) return undefined;
	if (cached?.signature === candidate.signature) return cached.probe;
	const { path, signature } = candidate;
	const version = probeGitVersion(path, undefined);
	const probe: Exclude<SystemGitProbe, undefined> =
		version === undefined
			? { kind: "rejected", rejected: { path, problem: "probe-failed" } }
			: compareVersions(version, GIT_MINIMUM_VERSION) < 0
				? { kind: "rejected", rejected: { path, problem: "below-minimum", version } }
				: { kind: "usable", path, version };
	systemGitProbes.set(key, { probe, signature });
	return probe;
}

async function probeSystemGitAsync(): Promise<SystemGitProbe> {
	const pathValue = pathValueOf(process.env);
	const root = getGitInstallDir();
	const key = `${root}\0${pathValue}`;
	const cached = systemGitProbes.get(key);
	const candidate = await findSystemGitAsync(pathValue, root, platform());
	if (candidate === undefined) return undefined;
	if (cached?.signature === candidate.signature) return cached.probe;
	const { path, signature } = candidate;
	const version = await probeGitVersionAsync(path, undefined);
	const probe: Exclude<SystemGitProbe, undefined> =
		version === undefined
			? { kind: "rejected", rejected: { path, problem: "probe-failed" } }
			: compareVersions(version, GIT_MINIMUM_VERSION) < 0
				? { kind: "rejected", rejected: { path, problem: "below-minimum", version } }
				: { kind: "usable", path, version };
	systemGitProbes.set(key, { probe, signature });
	return probe;
}

const GIT_RELEASE_MARKER = ".atomic-git-release.json";

/** What an installed distribution records about the pinned release it came from. */
export interface GitReleaseMarker {
	readonly tag: string;
	readonly asset: string;
	readonly sha256: string;
}

function markerOf(target: GitDistributionTarget): GitReleaseMarker {
	return { tag: gitProvisionSettings.release.tag, asset: target.asset, sha256: target.sha256 };
}

/**
 * The marker a current install of this machine's build carries, or undefined where no build exists. A pin bump
 * changes it even when the git version is the same, because dugite-native republishes builds under new tags.
 */
export function getGitReleaseMarker(): GitReleaseMarker | undefined {
	const target = currentGitTarget();
	return target.supported ? markerOf(target.target) : undefined;
}

/** The recorded marker; a missing, unreadable or corrupt one counts as an older release, so the install is redone. */
function readReleaseMarker(layout: GitDistributionLayout): GitReleaseMarker | undefined {
	try {
		return JSON.parse(readFileSync(join(layout.root, GIT_RELEASE_MARKER), "utf-8")) as GitReleaseMarker;
	} catch {
		return undefined;
	}
}

async function readReleaseMarkerAsync(layout: GitDistributionLayout): Promise<GitReleaseMarker | undefined> {
	try {
		return JSON.parse(await readFile(join(layout.root, GIT_RELEASE_MARKER), "utf-8")) as GitReleaseMarker;
	} catch {
		return undefined;
	}
}

function isCurrentRelease(layout: GitDistributionLayout, target: GitDistributionTarget): boolean {
	const expected = markerOf(target);
	const recorded = readReleaseMarker(layout);
	return recorded?.tag === expected.tag && recorded.asset === expected.asset && recorded.sha256 === expected.sha256;
}

async function isCurrentReleaseAsync(layout: GitDistributionLayout, target: GitDistributionTarget): Promise<boolean> {
	const expected = markerOf(target);
	const recorded = await readReleaseMarkerAsync(layout);
	return recorded?.tag === expected.tag && recorded.asset === expected.asset && recorded.sha256 === expected.sha256;
}

function probeProvisionedGit(layout: GitDistributionLayout): string | undefined {
	if (!existsSync(layout.executable)) {
		provisionedGitVersions.delete(layout.executable);
		return undefined;
	}
	const cached = provisionedGitVersions.get(layout.executable);
	if (cached !== undefined) return cached;
	const version = probeGitVersion(layout.executable, portableGitEnv(layout, process.env));
	if (version !== undefined) provisionedGitVersions.set(layout.executable, version);
	return version;
}

async function probeProvisionedGitAsync(layout: GitDistributionLayout): Promise<string | undefined> {
	if (!(await pathExists(layout.executable))) {
		provisionedGitVersions.delete(layout.executable);
		return undefined;
	}
	const cached = provisionedGitVersions.get(layout.executable);
	if (cached !== undefined) return cached;
	const version = await probeGitVersionAsync(layout.executable, portableGitEnv(layout, process.env));
	if (version !== undefined) provisionedGitVersions.set(layout.executable, version);
	return version;
}

function gitReleasesDir(): string {
	return join(getGitInstallDir(), GIT_RELEASES_DIR);
}

/** The release the last upgrade selected; a missing or malformed selection means none. */
function selectedReleaseLayout(): GitDistributionLayout | undefined {
	let name: string;
	try {
		name = readFileSync(join(gitReleasesDir(), GIT_SELECTED_RELEASE), "utf-8").trim();
	} catch (error) {
		if (errnoCode(error) === "ENOENT" || errnoCode(error) === "ENOTDIR") return undefined;
		throw new GitUnavailableError(
			{
				code: "install-failed",
				phase: "verify",
				asset: join(GIT_RELEASES_DIR, GIT_SELECTED_RELEASE),
				installDir: getGitInstallDir(),
				detail: "the selected Git release marker must be a readable file",
				...hostPlatform(),
			},
			{ cause: error },
		);
	}
	return GIT_RELEASE_NAME.test(name) ? currentGitLayout(join(gitReleasesDir(), name)) : undefined;
}

async function selectedReleaseLayoutAsync(): Promise<GitDistributionLayout | undefined> {
	let name: string;
	try {
		name = (await readFile(join(gitReleasesDir(), GIT_SELECTED_RELEASE), "utf-8")).trim();
	} catch (error) {
		if (errnoCode(error) === "ENOENT" || errnoCode(error) === "ENOTDIR") return undefined;
		throw new GitUnavailableError(
			{
				code: "install-failed",
				phase: "verify",
				asset: join(GIT_RELEASES_DIR, GIT_SELECTED_RELEASE),
				installDir: getGitInstallDir(),
				detail: "the selected Git release marker must be a readable file",
				...(await hostPlatformAsync()),
			},
			{ cause: error },
		);
	}
	return GIT_RELEASE_NAME.test(name) ? currentGitLayout(join(gitReleasesDir(), name)) : undefined;
}

/** Provisioned releases, newest publication first. Published releases are never moved or removed. */
function provisionedGitLayouts(): readonly GitDistributionLayout[] {
	const selected = selectedReleaseLayout();
	return selected === undefined ? [currentGitLayout()] : [selected, currentGitLayout()];
}

async function provisionedGitLayoutsAsync(): Promise<readonly GitDistributionLayout[]> {
	const selected = await selectedReleaseLayoutAsync();
	return selected === undefined ? [currentGitLayout()] : [selected, currentGitLayout()];
}

interface ProvisionedGit {
	readonly layout: GitDistributionLayout;
	readonly version: string;
}

/** A working install of the pinned release; an install of another release does not count. */
async function findCurrentGitAsync(target: GitDistributionTarget): Promise<ProvisionedGit | undefined> {
	for (const layout of await provisionedGitLayoutsAsync()) {
		if (!(await isCurrentReleaseAsync(layout, target))) continue;
		const version = await probeProvisionedGitAsync(layout);
		if (version !== undefined) return { layout, version };
	}
	return undefined;
}

async function findRetainedGitAsync(target: GitDistributionTarget): Promise<ProvisionedGit | undefined> {
	let names: string[];
	try {
		names = await readdir(gitReleasesDir());
	} catch (error) {
		if (errnoCode(error) === "ENOENT" || errnoCode(error) === "ENOTDIR") return undefined;
		throw await installFailedAsync(
			"verify",
			target,
			currentGitLayout(),
			error,
			"the retained Git releases directory must be readable",
		);
	}
	for (const name of names) {
		if (!GIT_RELEASE_NAME.test(name)) continue;
		const layout = currentGitLayout(join(gitReleasesDir(), name));
		if (!(await isCurrentReleaseAsync(layout, target))) continue;
		const version = await probeProvisionedGitAsync(layout);
		if (version !== undefined) return { layout, version };
	}
	return undefined;
}

/** The working install of the pinned release, else the newest working install of another release. */
function findProvisionedGit(target: GitTargetResolution): ProvisionedGit | undefined {
	if (!target.supported) return undefined;
	for (const layout of provisionedGitLayouts()) {
		if (!isCurrentRelease(layout, target.target)) continue;
		const version = probeProvisionedGit(layout);
		if (version !== undefined) return { layout, version };
	}
	for (const layout of provisionedGitLayouts()) {
		const version = probeProvisionedGit(layout);
		if (version !== undefined) return { layout, version };
	}
	return undefined;
}

async function findProvisionedGitAsync(target: GitTargetResolution): Promise<ProvisionedGit | undefined> {
	if (!target.supported) return undefined;
	const current = await findCurrentGitAsync(target.target);
	if (current !== undefined) return current;
	for (const layout of await provisionedGitLayoutsAsync()) {
		const version = await probeProvisionedGitAsync(layout);
		if (version !== undefined) return { layout, version };
	}
	return undefined;
}

export type ResolvedGitSource = "system" | "provisioned";

/** A git executable Atomic can run, and the complete environment to run it with. */
export interface ResolvedGit {
	/** Absolute path of the executable. */
	readonly path: string;
	/** `process.env` plus, for a provisioned git, the portable variables it needs. Pass it as the child's `env`. */
	readonly env: NodeJS.ProcessEnv;
	readonly source: ResolvedGitSource;
	readonly version: string;
}

export interface ResolveGitOptions {
	/** Cancels a download in progress; the promise rejects with `signal.reason`. */
	readonly signal?: AbortSignal;
	/** Receives download progress and non-fatal warnings. */
	readonly onStatus?: (status: ToolStatus) => void;
}

interface GitSelection {
	readonly path: string;
	readonly source: ResolvedGitSource;
	readonly version: string;
	readonly layout?: GitDistributionLayout;
}

type GitLocation =
	| { readonly found: true; readonly selection: GitSelection }
	| { readonly found: false; readonly system: SystemGitProbe; readonly target: GitTargetResolution };

function provisionedSelection(provisioned: ProvisionedGit): GitSelection {
	const { layout, version } = provisioned;
	return { path: layout.executable, source: "provisioned", version, layout };
}

function locateGit(): GitLocation {
	const system = probeSystemGit();
	if (system?.kind === "usable")
		return { found: true, selection: { path: system.path, source: "system", version: system.version } };
	const target = currentGitTarget();
	const provisioned = findProvisionedGit(target);
	if (provisioned !== undefined) return { found: true, selection: provisionedSelection(provisioned) };
	return { found: false, system, target };
}

async function locateGitAsync(): Promise<GitLocation> {
	const system = await probeSystemGitAsync();
	if (system?.kind === "usable")
		return { found: true, selection: { path: system.path, source: "system", version: system.version } };
	const target = await currentGitTargetAsync();
	const provisioned = await findProvisionedGitAsync(target);
	if (provisioned !== undefined) return { found: true, selection: provisionedSelection(provisioned) };
	return { found: false, system, target };
}

function withRejectedSystemGit(fields: GitUnavailableFields, system: SystemGitProbe): GitUnavailableFields {
	return system?.kind === "rejected" ? { ...fields, systemGit: system.rejected } : fields;
}

/** The reason no git is available without downloading, or undefined when a download may proceed. */
function blockedProvisionFields(location: Extract<GitLocation, { found: false }>): GitUnavailableFields | undefined {
	if (!location.target.supported) return withRejectedSystemGit(location.target.fields, location.system);
	if (isOfflineModeEnabled())
		return withRejectedSystemGit(
			{ code: "offline", offlineVariable: ENV_OFFLINE, ...hostPlatform() },
			location.system,
		);
	return undefined;
}

async function blockedProvisionFieldsAsync(
	location: Extract<GitLocation, { found: false }>,
): Promise<GitUnavailableFields | undefined> {
	if (!location.target.supported) return withRejectedSystemGit(location.target.fields, location.system);
	if (isOfflineModeEnabled())
		return withRejectedSystemGit(
			{ code: "offline", offlineVariable: ENV_OFFLINE, ...(await hostPlatformAsync()) },
			location.system,
		);
	return undefined;
}

function toResolvedGit(selection: GitSelection): ResolvedGit {
	const env: NodeJS.ProcessEnv = { ...process.env };
	if (selection.layout !== undefined) Object.assign(env, portableGitEnv(selection.layout, process.env));
	return { path: selection.path, env, source: selection.source, version: selection.version };
}

function selectGitSync(): GitSelection {
	const location = locateGit();
	if (location.found) return location.selection;
	const blocked = blockedProvisionFields(location);
	if (blocked !== undefined) throw new GitUnavailableError(blocked);
	throw (
		lastProvisionFailure ??
		new GitUnavailableError(
			withRejectedSystemGit(
				{ code: "not-installed", installDir: getGitInstallDir(), ...hostPlatform() },
				location.system,
			),
		)
	);
}

async function selectInstalledGitAsync(): Promise<GitSelection> {
	const location = await locateGitAsync();
	if (location.found) return location.selection;
	const blocked = await blockedProvisionFieldsAsync(location);
	if (blocked !== undefined) throw new GitUnavailableError(blocked);
	throw (
		lastProvisionFailure ??
		new GitUnavailableError(
			withRejectedSystemGit(
				{ code: "not-installed", installDir: getGitInstallDir(), ...(await hostPlatformAsync()) },
				location.system,
			),
		)
	);
}

/**
 * Resolve git without downloading: a system git at or above {@link GIT_MINIMUM_VERSION}, else the provisioned copy.
 * When neither exists it throws, in this order: the {@link GitUnavailableError} for a platform or offline mode that
 * rules out provisioning; else the error the last {@link resolveGit} failed with in this process, which can be a
 * {@link GitUnavailableError} such as `download-failed` or a {@link GitProvisionTimeoutError}; else
 * {@link GitUnavailableError} `not-installed`. Call {@link resolveGit} first to provision one, and
 * {@link isRetryableGitProvisionError} to tell whether trying again can help.
 */
export function resolveGitSync(): ResolvedGit {
	return toResolvedGit(selectGitSync());
}

export async function resolveInstalledGit(): Promise<ResolvedGit> {
	return toResolvedGit(await selectInstalledGitAsync());
}

function validateResolveGitOptions(options: ResolveGitOptions): void {
	if (typeof options !== "object" || options === null)
		throw new GitProvisionConfigError({ source: "sdk", field: "options", expected: "an options object" });
	if (options.signal !== undefined && !(options.signal instanceof AbortSignal))
		throw new GitProvisionConfigError({ source: "sdk", field: "signal", expected: "an AbortSignal" });
	if (options.onStatus !== undefined && typeof options.onStatus !== "function")
		throw new GitProvisionConfigError({ source: "sdk", field: "onStatus", expected: "a function" });
}

let sweptAbandonedInstalls = false;

/** Once per process, remove the staging directories that exited installers left behind. */
async function sweepAbandonedInstallsOnce(options: ResolveGitOptions): Promise<void> {
	if (sweptAbandonedInstalls) return;
	sweptAbandonedInstalls = true;
	const binDir = dirname(getGitInstallDir());
	if (!(await pathExists(binDir))) return;
	try {
		await removeAbandonedStagingDirectories(binDir);
	} catch (error) {
		options.onStatus?.({
			type: "warning",
			message: `Could not remove abandoned git installs from ${binDir}: ${firstLine(String(error))}`,
		});
	}
}

async function selectGit(options: ResolveGitOptions): Promise<GitSelection> {
	validateResolveGitOptions(options);
	options.signal?.throwIfAborted();
	if (sharedGitProvision !== undefined && !sharedGitProvision.controller.signal.aborted) {
		return provisionedSelection(await joinExistingGitProvision(sharedGitProvision, options));
	}
	await sweepAbandonedInstallsOnce(options);
	options.signal?.throwIfAborted();
	const location = await locateGitAsync();
	options.signal?.throwIfAborted();
	if (location.found)
		return location.selection.layout === undefined
			? location.selection
			: refreshStaleInstall(location.selection, options);
	const blocked = await blockedProvisionFieldsAsync(location);
	options.signal?.throwIfAborted();
	if (blocked !== undefined) throw new GitUnavailableError(blocked);
	const target = (location.target as Extract<GitTargetResolution, { supported: true }>).target;
	return provisionedSelection(await joinGitProvision(target, location.system, options));
}

/** Why the install of an older pinned release was not updated in this process, once it was tried. */
let staleRefresh: { readonly tag: string; readonly error: GitProvisionError } | undefined;

function keepStaleInstall(selection: GitSelection, error: GitProvisionError, options: ResolveGitOptions): GitSelection {
	staleRefresh = { tag: gitProvisionSettings.release.tag, error };
	options.onStatus?.({
		type: "warning",
		message: `Could not update the portable git to ${gitProvisionSettings.release.version}; using git ${selection.version}. ${error.message}`,
	});
	return selection;
}

/**
 * Publish the pinned release beside a provisioned install of an older one when a download is possible. The older
 * install is never moved or removed, so paths and environments resolved from it keep working. An install that cannot
 * be updated keeps working, and the typed reason is recorded and reported once per process and pinned release: a
 * failed download is not retried by every later resolution, and the status surface shows the reason.
 */
async function refreshStaleInstall(selection: GitSelection, options: ResolveGitOptions): Promise<GitSelection> {
	const layout = selection.layout!;
	const target = await currentGitTargetAsync();
	if (!target.supported || (await isCurrentReleaseAsync(layout, target.target))) return selection;
	const tag = gitProvisionSettings.release.tag;
	if (isOfflineModeEnabled()) {
		if (staleRefresh?.tag === tag && staleRefresh.error.code === "offline") return selection;
		return keepStaleInstall(
			selection,
			new GitUnavailableError({ code: "offline", offlineVariable: ENV_OFFLINE, ...(await hostPlatformAsync()) }),
			options,
		);
	}
	if (staleRefresh?.tag === tag && staleRefresh.error.code !== "offline") return selection;
	try {
		const provisioned = await joinGitProvision(target.target, await probeSystemGitAsync(), options);
		staleRefresh = undefined;
		return provisionedSelection(provisioned);
	} catch (error) {
		if (!isGitProvisionError(error)) throw error;
		return keepStaleInstall(selection, error, options);
	}
}

/**
 * Resolve the git Atomic runs: a working system git at or above {@link GIT_MINIMUM_VERSION}, else the provisioned
 * copy under `getBinDir()/git`, else a verified download of the pinned portable git. A provisioned path and its
 * environment stay usable after later updates, which publish new releases beside it. Rejects with a
 * {@link GitProvisionError} when none is possible, and with `signal.reason` when cancelled.
 */
export async function resolveGit(options: ResolveGitOptions = {}): Promise<ResolvedGit> {
	return toResolvedGit(await selectGit(options));
}

/** The portable environment the resolved git needs: `GIT_EXEC_PATH`, `GIT_TEMPLATE_DIR`, and the CA bundle. Empty for a system git. */
export async function getToolEnv(
	tool: "fd" | "rg" | "git",
	options: ResolveGitOptions = {},
): Promise<Record<string, string>> {
	if (tool !== "git") return {};
	const selection = await selectGit(options);
	return selection.layout === undefined ? {} : portableGitEnv(selection.layout, process.env);
}

async function ensureGit(onStatus: ((status: ToolStatus) => void) | undefined): Promise<string | undefined> {
	try {
		return (await resolveGit({ onStatus })).path;
	} catch (error) {
		if (!isGitProvisionError(error)) throw error;
		onStatus?.({ type: "warning", message: error.message });
		return undefined;
	}
}

/** A provisioned install older than the pinned release, and why it was not updated when that was tried. */
export interface GitUpdateStatus {
	readonly pinnedTag: string;
	/** The release the install recorded; absent when it recorded none or its record is unreadable. */
	readonly installedTag?: string;
	/** Present once a replacement was tried in this process and could not be made. */
	readonly reason?: SerializedGitProvisionError;
}

/** Git as the tools status surface shows it; resolving never downloads. */
export type GitToolStatus =
	| {
			readonly source: ResolvedGitSource;
			readonly version: string;
			readonly path: string;
			readonly update?: GitUpdateStatus;
	  }
	| { readonly source: "unavailable"; readonly error: SerializedGitProvisionError };

function pendingUpdate(selection: GitSelection): GitUpdateStatus | undefined {
	const target = currentGitTarget();
	if (selection.layout === undefined || !target.supported || isCurrentRelease(selection.layout, target.target))
		return undefined;
	const tag = gitProvisionSettings.release.tag;
	const installedTag = readReleaseMarker(selection.layout)?.tag;
	return {
		pinnedTag: tag,
		...(typeof installedTag === "string" ? { installedTag } : {}),
		...(staleRefresh?.tag === tag ? { reason: staleRefresh.error.toJSON() } : {}),
	};
}

async function pendingUpdateAsync(selection: GitSelection): Promise<GitUpdateStatus | undefined> {
	const target = await currentGitTargetAsync();
	if (
		selection.layout === undefined ||
		!target.supported ||
		(await isCurrentReleaseAsync(selection.layout, target.target))
	)
		return undefined;
	const tag = gitProvisionSettings.release.tag;
	const installedTag = (await readReleaseMarkerAsync(selection.layout))?.tag;
	return {
		pinnedTag: tag,
		...(typeof installedTag === "string" ? { installedTag } : {}),
		...(staleRefresh?.tag === tag ? { reason: staleRefresh.error.toJSON() } : {}),
	};
}

export function getGitStatus(): GitToolStatus {
	try {
		const selection = selectGitSync();
		const update = pendingUpdate(selection);
		return {
			source: selection.source,
			version: selection.version,
			path: selection.path,
			...(update === undefined ? {} : { update }),
		};
	} catch (error) {
		if (!isGitProvisionError(error)) throw error;
		return { source: "unavailable", error: error.toJSON() };
	}
}

export async function getGitStatusAsync(): Promise<GitToolStatus> {
	try {
		const selection = await selectInstalledGitAsync();
		const update = await pendingUpdateAsync(selection);
		return {
			source: selection.source,
			version: selection.version,
			path: selection.path,
			...(update === undefined ? {} : { update }),
		};
	} catch (error) {
		if (!isGitProvisionError(error)) throw error;
		return { source: "unavailable", error: error.toJSON() };
	}
}

/**
 * The PATH entry and variables that expose the provisioned git to agent shells: the same release
 * {@link resolveGitSync} selects. Undefined whenever a git is on PATH (even one below the minimum), so a shell never
 * shadows the user's own git.
 */
export function getGitShellEnvironment(
	baseEnv: NodeJS.ProcessEnv,
): { readonly pathEntry: string; readonly env: Record<string, string> } | undefined {
	if (hasSystemGit(pathValueOf(baseEnv), getGitInstallDir(), platform())) return undefined;
	try {
		const provisioned = findProvisionedGit(currentGitTarget());
		if (provisioned === undefined) return undefined;
		const { layout } = provisioned;
		return { pathEntry: layout.shellPathEntry, env: portableGitEnv(layout, baseEnv) };
	} catch (error) {
		if (!isGitProvisionError(error)) throw error;
		lastProvisionFailure = error;
		return undefined;
	}
}

export async function getGitShellEnvironmentAsync(
	baseEnv: NodeJS.ProcessEnv,
): Promise<{ readonly pathEntry: string; readonly env: Record<string, string> } | undefined> {
	if (await hasSystemGitAsync(pathValueOf(baseEnv), getGitInstallDir(), platform())) return undefined;
	try {
		const provisioned = await findProvisionedGitAsync(await currentGitTargetAsync());
		if (provisioned === undefined) return undefined;
		const { layout } = provisioned;
		return { pathEntry: layout.shellPathEntry, env: portableGitEnv(layout, baseEnv) };
	} catch (error) {
		if (!isGitProvisionError(error)) throw error;
		lastProvisionFailure = error;
		return undefined;
	}
}

/**
 * Tells every caller of the shared git download a status. `starts` marks a status that describes the step now under
 * way, which a caller joining later is told first; `ends` marks the last one the download tells about its progress.
 * Other statuses, such as warnings about leftovers, are told only to the callers waiting then.
 */
type GitProvisionEmit = (status: ToolStatus, step?: "starts" | "ends") => void;

/** What a caller joining the shared git download is told first: the status of the step under way, if one is. */
type GitProvisionProgress =
	| { readonly kind: "starting" }
	| { readonly kind: "in-progress"; readonly status: ToolStatus }
	| { readonly kind: "ended" };

interface SharedGitProvision {
	readonly promise: Promise<ProvisionedGit>;
	readonly controller: AbortController;
	readonly listeners: Map<(status: ToolStatus) => void, number>;
	progress: GitProvisionProgress;
	/** The status being told to the listeners now, if one is. */
	telling: ToolStatus | undefined;
	waiters: number;
}

let sharedGitProvision: SharedGitProvision | undefined;

function startGitProvision(target: GitDistributionTarget, system: SystemGitProbe) {
	const controller = new AbortController();
	const listeners = new Map<(status: ToolStatus) => void, number>();
	const emit: GitProvisionEmit = (status, step) => {
		if (step === "starts") shared.progress = { kind: "in-progress", status };
		else if (step === "ends") shared.progress = { kind: "ended" };
		// A caller joining from a listener meanwhile is told this status by this loop, which visits listeners added during it.
		shared.telling = status;
		try {
			for (const listener of listeners.keys()) listener(status);
		} finally {
			shared.telling = undefined;
		}
	};
	const shared: SharedGitProvision = {
		controller,
		listeners,
		progress: { kind: "starting" },
		telling: undefined,
		waiters: 0,
		promise: installGitDistribution(target, system, controller.signal, emit).then(
			(provisioned) => {
				shared.progress = { kind: "ended" };
				lastProvisionFailure = undefined;
				return provisioned;
			},
			(error) => {
				shared.progress = { kind: "ended" };
				if (isGitProvisionError(error)) lastProvisionFailure = error;
				throw error;
			},
		),
	};
	void shared.promise.then(
		() => clearSharedGitProvision(shared),
		() => clearSharedGitProvision(shared),
	);
	return shared;
}

function clearSharedGitProvision(shared: SharedGitProvision): void {
	if (sharedGitProvision === shared) sharedGitProvision = undefined;
}

/**
 * Wait for the shared download. A caller joining it while a step is under way, such as the download itself, is told
 * that step's status first and then each later one; a callback already told by an earlier call is not told again.
 */
function joinExistingGitProvision(shared: SharedGitProvision, options: ResolveGitOptions): Promise<ProvisionedGit> {
	const { signal, onStatus } = options;
	if (signal?.aborted) return Promise.reject(signal.reason);
	const told = onStatus === undefined ? 0 : (shared.listeners.get(onStatus) ?? 0);
	const current =
		onStatus !== undefined &&
		told === 0 &&
		shared.progress.kind === "in-progress" &&
		shared.progress.status !== shared.telling
			? shared.progress.status
			: undefined;
	if (onStatus !== undefined) shared.listeners.set(onStatus, told + 1);
	shared.waiters += 1;
	return new Promise<ProvisionedGit>((resolvePromise, rejectPromise) => {
		let joined = true;
		const leave = (): void => {
			if (!joined) return;
			joined = false;
			shared.waiters -= 1;
			if (onStatus !== undefined) {
				const remaining = shared.listeners.get(onStatus)! - 1;
				if (remaining === 0) shared.listeners.delete(onStatus);
				else shared.listeners.set(onStatus, remaining);
			}
			signal?.removeEventListener("abort", onAbort);
		};
		function onAbort(this: AbortSignal): void {
			leave();
			if (shared.waiters === 0) shared.controller.abort(this.reason);
			rejectPromise(this.reason);
		}
		signal?.addEventListener("abort", onAbort);
		shared.promise.then(
			(provisioned) => {
				leave();
				resolvePromise(provisioned);
			},
			(error) => {
				leave();
				rejectPromise(error);
			},
		);
		if (onStatus !== undefined && current !== undefined) {
			try {
				onStatus(current);
			} catch (error) {
				leave();
				rejectPromise(error);
			}
		}
	});
}

/** Join the in-process download, or start it. The download stops only when every waiter has cancelled. */
function joinGitProvision(
	target: GitDistributionTarget,
	system: SystemGitProbe,
	options: ResolveGitOptions,
): Promise<ProvisionedGit> {
	options.signal?.throwIfAborted();
	if (sharedGitProvision === undefined || sharedGitProvision.controller.signal.aborted)
		sharedGitProvision = startGitProvision(target, system);
	return joinExistingGitProvision(sharedGitProvision, options);
}

async function installFailedAsync(
	phase: GitInstallPhase,
	target: GitDistributionTarget,
	layout: GitDistributionLayout,
	cause: unknown,
	detail?: string,
): Promise<GitUnavailableError> {
	return new GitUnavailableError(
		{
			code: "install-failed",
			phase,
			asset: target.asset,
			installDir: layout.root,
			...(await hostPlatformAsync()),
			...(detail === undefined ? {} : { detail }),
		},
		cause === undefined ? undefined : { cause },
	);
}

function errnoCode(error: unknown): string | undefined {
	return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

type GitInstallLock =
	| { readonly kind: "held"; readonly release: () => Promise<void>; readonly compromised: () => Error | undefined }
	| { readonly kind: "installed"; readonly provisioned: ProvisionedGit };

/** proper-lockfile never declares a lock stale by itself: wall-clock staleness breaks under clock skew. */
const LOCK_NEVER_STALE_MS = 2 ** 31 - 1;

const GIT_INSTALL_LOCK_NAME = "git.install.lock";
const LOCK_TRASH_INFIX = ".stale-";
/** The random UUID that ends every moved-aside lock's name, so the sweep only ever touches those fixed-length names. */
const LOCK_TRASH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Attempts at a lock path operation that fails for a moment while another process has the path open. */
const LOCK_RETRY_ATTEMPTS = 5;
const LOCK_RETRY_MS = 20;

/**
 * Errors a lock path reports for a moment while another process has it open or is removing it: EBUSY anywhere, and on
 * Windows EPERM/EACCES, which a directory opened without delete sharing or pending deletion reports.
 */
function isTransientLockError(error: unknown): boolean {
	const code = errnoCode(error);
	return code === "EBUSY" || (process.platform === "win32" && (code === "EPERM" || code === "EACCES"));
}

/** Run `operation`, again after a short wait while it fails with a transient lock error, at most a few times. */
async function retryTransient<T>(operation: () => Promise<T>): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await operation();
		} catch (error) {
			if (!isTransientLockError(error) || attempt >= LOCK_RETRY_ATTEMPTS) throw error;
		}
		await delay(LOCK_RETRY_MS);
	}
}

/**
 * Which lock directory is at `path`: its device, its inode (the NTFS file index on Windows) and its mtime, read as
 * bigints so no precision is lost. Renaming a directory keeps all three, and a lock removed and taken again is a new
 * directory, so a moved lock can be told apart from the one a waiter judged abandoned. Undefined when nothing is there.
 */
async function lockIdentity(path: string): Promise<{ readonly id: string; readonly mtime: Date } | undefined> {
	try {
		const stats = await retryTransient(() => stat(path, { bigint: true }));
		return { id: `${stats.dev}:${stats.ino}:${stats.mtimeNs}`, mtime: new Date(plainStatMtimeMs(stats.mtimeNs)) };
	} catch (error) {
		if (errnoCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

/**
 * The mtime a plain `stat` reports for `mtimeNs`, in whole milliseconds, computed as Node computes it (seconds and
 * nanoseconds summed in floating point, then rounded). proper-lockfile compares its holder's stamp with that value,
 * so a lock put back must carry exactly it.
 */
export function plainStatMtimeMs(mtimeNs: bigint): number {
	return Math.round(Number(mtimeNs / 1_000_000_000n) * 1000 + Number(mtimeNs % 1_000_000_000n) / 1_000_000);
}

/** Move `from` to `to` atomically; false when `from` is gone. */
async function moveLock(from: string, to: string): Promise<boolean> {
	try {
		await retryTransient(() => rename(from, to));
		return true;
	} catch (error) {
		if (errnoCode(error) === "ENOENT") return false;
		throw error;
	}
}

/** Delete a lock directory moved aside. One that stays busy is left for `removeAbandonedLockTrash`. */
async function removeLockTrash(path: string): Promise<void> {
	try {
		await retryTransient(() => rm(path, { recursive: true, force: true }));
	} catch (error) {
		if (!isTransientLockError(error)) throw error;
	}
}

/**
 * Remove the abandoned lock `stale`, and never a lock someone else holds. The lock is moved aside to a name of its own
 * in one atomic rename, so of all waiters that judged it abandoned only one moves it. If what was moved is not the
 * lock that was judged abandoned (it was replaced between the check and the move), it goes back at once: an exclusive
 * mkdir recreates the lock path with the moved lock's mtime, which is all its holder checks.
 *
 * Node has no rename that refuses to replace, so the put-back is not atomic: the lock path is empty from the move until
 * the mkdir. Only a waiter paused between its check and its move gets there, and a process taking the lock in that
 * instant keeps it. The holder that lost its lock sees it as compromised at its next refresh, and if it finishes
 * before that, its release removes the newcomer's lock instead. Either holder still finishes its install, which is
 * published by an atomic rename, so the cost is at most one more download, never a failed or partial install.
 */
async function takeOverStaleLock(lockPath: string, stale: string): Promise<void> {
	if ((await lockIdentity(lockPath))?.id !== stale) return;
	const trash = `${lockPath}${LOCK_TRASH_INFIX}${randomUUID()}`;
	if (!(await moveLock(lockPath, trash))) return;
	const moved = await lockIdentity(trash);
	if (moved !== undefined && moved.id !== stale) {
		try {
			await mkdir(lockPath);
			await retryTransient(() => utimes(lockPath, moved.mtime, moved.mtime));
		} catch (error) {
			// Taken in that instant, or removed again: its holder carries on without it.
			if (errnoCode(error) !== "EEXIST" && errnoCode(error) !== "ENOENT" && !isTransientLockError(error))
				throw error;
		}
	}
	await removeLockTrash(trash);
}

/**
 * Remove locks moved aside by waiters that died before deleting them. Their mtime is the abandoned lock's, so any of
 * them more than `lockStaleMs` from now, in either direction for a skewed clock, is debris; a lock moved by mistake an
 * instant ago is fresh and stays for the waiter that is putting it back.
 */
async function removeAbandonedLockTrash(lockPath: string): Promise<void> {
	const binDir = dirname(lockPath);
	const prefix = `${basename(lockPath)}${LOCK_TRASH_INFIX}`;
	const names = (await readdir(binDir)).filter(
		(name) => name.startsWith(prefix) && LOCK_TRASH_ID.test(name.slice(prefix.length)),
	);
	for (const name of names) {
		const path = join(binDir, name);
		let identity: Awaited<ReturnType<typeof lockIdentity>>;
		try {
			identity = await lockIdentity(path);
		} catch (error) {
			if (isTransientLockError(error)) continue;
			throw error;
		}
		if (identity !== undefined && Math.abs(Date.now() - identity.mtime.getTime()) >= gitProvisionSettings.lockStaleMs)
			await removeLockTrash(path);
	}
}

/**
 * Serialize installs across processes so concurrent starts download once. A waiter treats the lock as abandoned only
 * after its mtime stops changing for `lockStaleMs` of the waiter's own monotonic time, so neither clock skew nor a
 * live holder's slow download breaks it. Correctness does not depend on the lock: every release is published by an
 * atomic rename into a directory of its own, so a holder that is killed, stopped, or loses the lock never exposes a
 * partial install or removes one another process uses.
 */
async function acquireGitInstallLock(
	target: GitDistributionTarget,
	layout: GitDistributionLayout,
	signal: AbortSignal,
	emit: GitProvisionEmit,
): Promise<GitInstallLock> {
	const binDir = dirname(layout.root);
	const lockPath = join(binDir, GIT_INSTALL_LOCK_NAME);
	const startedAt = performance.now();
	let observed: string | undefined;
	let observedSince = startedAt;
	let announced = false;
	for (;;) {
		signal.throwIfAborted();
		let compromised: Error | undefined;
		try {
			const release = await lockfile.lock(binDir, {
				lockfilePath: lockPath,
				realpath: false,
				retries: 0,
				stale: LOCK_NEVER_STALE_MS,
				update: gitProvisionSettings.lockUpdateMs,
				onCompromised: (error) => {
					compromised = error;
				},
			});
			return { kind: "held", release, compromised: () => compromised };
		} catch (error) {
			// ENOENT after the lock directory was created: it vanished before its first stamp. Contend again.
			const vanished = errnoCode(error) === "ENOENT" && (error as NodeJS.ErrnoException).syscall !== "mkdir";
			if (errnoCode(error) !== "ELOCKED" && !vanished)
				throw await installFailedAsync("stage", target, layout, error, "install lock");
		}
		const provisioned = await findCurrentGitAsync(target);
		if (provisioned !== undefined) return { kind: "installed", provisioned };
		const now = performance.now();
		try {
			const identity = (await lockIdentity(lockPath))?.id;
			if (identity !== observed) {
				observed = identity;
				observedSince = now;
			} else if (identity !== undefined && now - observedSince >= gitProvisionSettings.lockStaleMs) {
				await takeOverStaleLock(lockPath, identity);
			}
		} catch (error) {
			// A lock path that stays busy is looked at again on the next poll.
			if (!isTransientLockError(error))
				throw await installFailedAsync("stage", target, layout, error, "install lock");
		}
		const elapsedMs = Math.round(now - startedAt);
		if (elapsedMs >= gitProvisionSettings.lockWaitTimeoutMs)
			throw new GitProvisionTimeoutError({
				phase: "lock",
				timeoutMs: gitProvisionSettings.lockWaitTimeoutMs,
				elapsedMs,
				...(await installCommandFieldAsync()),
			});
		if (!announced) {
			announced = true;
			emit(
				{ type: "info", message: "Another Atomic process is installing git. Waiting for it to finish..." },
				"starts",
			);
		}
		await sleepFor(gitProvisionSettings.lockPollMs, { signal });
	}
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errnoCode(error) !== "ESRCH";
	}
}

/**
 * Remove staging directories whose installer process has exited. Ownership comes from the pid in the name, never
 * from timestamps, so a skewed clock cannot make a live installer's staging look abandoned.
 */
const PID_NAMESPACE_LINK = "/proc/self/ns/pid";

/**
 * Staging names carry a tag of the host and PID namespace plus the pid, so a sweep never judges an installer whose
 * pid it cannot see, such as one in another container sharing the directory.
 */
async function stagingOwnerTag(): Promise<string> {
	const pidNamespace = (await pathExists(PID_NAMESPACE_LINK))
		? await readlink(PID_NAMESPACE_LINK).catch(() => "")
		: "";
	return createHash("sha256").update(`${hostname()}\0${pidNamespace}`).digest("hex").slice(0, 8);
}

async function removeAbandonedStagingDirectories(binDir: string): Promise<void> {
	const host = await stagingOwnerTag();
	for (const entry of await readdir(binDir)) {
		const owner = /^\.git-staging-([0-9a-f]{8})-(\d+)-/.exec(entry);
		if (owner === null || owner[1] !== host || isProcessAlive(Number(owner[2]))) continue;
		await rm(join(binDir, entry), { recursive: true, force: true });
	}
}

async function downloadGitArchive(target: GitDistributionTarget, signal: AbortSignal): Promise<Buffer> {
	const startedAt = Date.now();
	const { signal: timeout, clear } = createTimeoutSignal(gitProvisionSettings.downloadTimeoutMs);
	try {
		const response = await fetchWithRetry(target.url, {
			headers: { "User-Agent": getPiUserAgent(VERSION) },
			signal: AbortSignal.any([signal, timeout]),
		});
		if (!response.ok)
			throw new GitUnavailableError({
				code: "download-failed",
				asset: target.asset,
				url: target.url,
				httpStatus: response.status,
				...(await hostPlatformAsync()),
			});
		return Buffer.from(await response.arrayBuffer());
	} catch (error) {
		if (signal.aborted) throw signal.reason;
		if (timeout.aborted)
			throw new GitProvisionTimeoutError(
				{
					phase: "download",
					timeoutMs: gitProvisionSettings.downloadTimeoutMs,
					elapsedMs: Date.now() - startedAt,
					...(await installCommandFieldAsync()),
				},
				{ cause: error },
			);
		if (isGitProvisionError(error)) throw error;
		throw new GitUnavailableError(
			{ code: "download-failed", asset: target.asset, url: target.url, ...(await hostPlatformAsync()) },
			{ cause: error },
		);
	} finally {
		clear();
	}
}

type BoundedRunResult =
	| { readonly ok: true; readonly stdout: string }
	| { readonly ok: false; readonly detail: string };

function firstLine(text: string): string {
	return text.trim().split(/\r?\n/, 1)[0]!.slice(0, 200);
}

/** Run a provisioning step; cancellation rejects with `signal.reason`, the time limit with a typed timeout. */
async function runProvisionStep(
	command: string,
	args: readonly string[],
	options: {
		readonly signal: AbortSignal;
		readonly timeoutMs: number;
		readonly phase: GitProvisionPhase;
		readonly env: NodeJS.ProcessEnv;
	},
): Promise<BoundedRunResult> {
	const startedAt = Date.now();
	const { signal: timeout, clear } = createTimeoutSignal(options.timeoutMs);
	const timedOut = async (cause: unknown): Promise<never> => {
		throw new GitProvisionTimeoutError(
			{
				phase: options.phase,
				timeoutMs: options.timeoutMs,
				elapsedMs: Date.now() - startedAt,
				...(await installCommandFieldAsync()),
			},
			{ cause },
		);
	};
	try {
		let launch: HelperLaunch;
		try {
			// The lookup counts against the step's time limit and ends with its cancellation; then nothing starts.
			launch = await helperLaunchAsync(command, {
				env: options.env,
				signal: AbortSignal.any([options.signal, timeout]),
			});
		} catch (error) {
			if (options.signal.aborted) throw options.signal.reason;
			if (timeout.aborted) return timedOut(error);
			throw error;
		}
		// A cancellation or the time limit that came as the lookup finished still starts nothing.
		if (options.signal.aborted) throw options.signal.reason;
		if (timeout.aborted) return timedOut(timeout.reason);
		return await new Promise<BoundedRunResult>((resolvePromise, rejectPromise) => {
			execFile(
				launch.file,
				[...args],
				{
					env: createChildProcessEnvironment(undefined, options.env ?? process.env),
					maxBuffer: 16 * 1024 * 1024,
					signal: AbortSignal.any([options.signal, timeout]),
					...missingHelperOptions(launch),
				},
				(error, stdout, stderr) => {
					if (options.signal.aborted) {
						rejectPromise(options.signal.reason);
						return;
					}
					if (timeout.aborted) {
						timedOut(error).catch(rejectPromise);
						return;
					}
					if (error === null) {
						resolvePromise({ ok: true, stdout });
						return;
					}
					const status = typeof error.code === "number" ? `exited with status ${error.code}` : String(error.code);
					const reason = stderr === "" ? "" : `: ${firstLine(stderr)}`;
					resolvePromise({ ok: false, detail: `${command.split(/[\\/]/).pop()} ${status}${reason}` });
				},
			);
		});
	} finally {
		clear();
	}
}

async function gitTarCommand(): Promise<string> {
	return platform() === "win32" ? await getWindowsTarCommand() : "tar";
}

async function extractGitArchive(
	archivePath: string,
	destination: string,
	target: GitDistributionTarget,
	layout: GitDistributionLayout,
	signal: AbortSignal,
): Promise<void> {
	const result = await runProvisionStep(await gitTarCommand(), ["xzf", archivePath, "-C", destination], {
		signal,
		timeoutMs: gitProvisionSettings.extractTimeoutMs,
		phase: "extract",
		env: createChildProcessEnvironment(),
	});
	if (!result.ok) throw await installFailedAsync("extract", target, layout, undefined, result.detail);
}

/** Fail unless every path the archive lists exists in the staged tree, so an extraction that was interfered with is never published. */
async function verifyStagedEntries(
	archivePath: string,
	stagedRoot: string,
	target: GitDistributionTarget,
	layout: GitDistributionLayout,
	signal: AbortSignal,
): Promise<void> {
	const listing = await runProvisionStep(await gitTarCommand(), ["tzf", archivePath], {
		signal,
		timeoutMs: gitProvisionSettings.verifyTimeoutMs,
		phase: "verify",
		env: createChildProcessEnvironment(),
	});
	if (!listing.ok) throw await installFailedAsync("verify", target, layout, undefined, listing.detail);
	const entries = listing.stdout.split(/\r?\n/);
	const missing: string[] = [];
	for (const entry of entries) {
		const entryStats = await lstat(join(stagedRoot, entry)).catch(() => undefined);
		if (entryStats === undefined) missing.push(entry);
	}
	if (missing.length > 0)
		throw await installFailedAsync(
			"verify",
			target,
			layout,
			undefined,
			`${missing.length} archive entries are missing from the staged tree, including ${missing[0]}`,
		);
}

async function verifyGitDistribution(
	staged: GitDistributionLayout,
	target: GitDistributionTarget,
	layout: GitDistributionLayout,
	signal: AbortSignal,
): Promise<string> {
	if (!(await pathExists(staged.executable)))
		throw await installFailedAsync(
			"verify",
			target,
			layout,
			undefined,
			`${relative(staged.root, staged.executable)} is missing from the archive`,
		);
	const result = await runProvisionStep(staged.executable, ["--version"], {
		signal,
		timeoutMs: gitProvisionSettings.verifyTimeoutMs,
		phase: "verify",
		env: createGitEnvironment(portableGitEnv(staged, process.env), createChildProcessEnvironment()),
	});
	if (!result.ok) throw await installFailedAsync("verify", target, layout, undefined, result.detail);
	const version = parseGitVersion(result.stdout);
	if (version === undefined)
		throw await installFailedAsync("verify", target, layout, undefined, "git --version printed no version");
	return version;
}

type Publication = { readonly winner: ProvisionedGit } | { readonly published: GitDistributionLayout };

async function selectGitRelease(
	name: string,
	target: GitDistributionTarget,
	layout: GitDistributionLayout,
): Promise<void> {
	const selected = join(gitReleasesDir(), GIT_SELECTED_RELEASE);
	const pendingSelection = `${selected}.${name}`;
	try {
		await writeFile(pendingSelection, name);
		await rename(pendingSelection, selected);
	} catch (error) {
		const failure = await installFailedAsync("promote", target, layout, error);
		try {
			await rm(pendingSelection, { force: true });
		} catch (cleanupError) {
			attachGitCleanupFailure(failure, cleanupError);
		}
		throw failure;
	}
}

/**
 * Publish the staged distribution with one rename, never moving or removing a published release: paths and
 * environments resolved from it stay usable. The first install becomes `getGitInstallDir()`. A current install
 * published first by another process wins. Any other release goes into a directory of its own under `releases`, and
 * an atomic rename of the `selected` file makes it the release later resolutions find.
 */
async function publishGitDistribution(
	stagedRoot: string,
	target: GitDistributionTarget,
	layout: GitDistributionLayout,
): Promise<Publication> {
	try {
		await rename(stagedRoot, layout.root);
		return { published: layout };
	} catch (error) {
		if (!(await pathExists(layout.root))) throw await installFailedAsync("promote", target, layout, error);
	}
	const winner = await findCurrentGitAsync(target);
	if (winner !== undefined) return { winner };
	const name = randomUUID();
	const release = currentGitLayout(join(gitReleasesDir(), name));
	try {
		await mkdir(gitReleasesDir(), { recursive: true });
		await rename(stagedRoot, release.root);
	} catch (error) {
		throw await installFailedAsync("promote", target, layout, error);
	}
	await selectGitRelease(name, target, layout);
	return { published: release };
}

function describeSystemGitForStatus(system: SystemGitProbe): string {
	if (system?.kind !== "rejected") return "git not found.";
	return system.rejected.problem === "below-minimum"
		? `git ${system.rejected.version} at ${system.rejected.path} is older than ${GIT_MINIMUM_VERSION}.`
		: `git at ${system.rejected.path} did not report a usable version.`;
}

async function installGitDistribution(
	target: GitDistributionTarget,
	system: SystemGitProbe,
	signal: AbortSignal,
	emit: GitProvisionEmit,
): Promise<ProvisionedGit> {
	const layout = currentGitLayout();
	const binDir = dirname(layout.root);
	try {
		await mkdir(binDir, { recursive: true });
	} catch (error) {
		throw await installFailedAsync("stage", target, layout, error);
	}
	const lock = await acquireGitInstallLock(target, layout, signal, emit);
	if (lock.kind === "installed") {
		try {
			await removeAbandonedLockTrash(join(binDir, GIT_INSTALL_LOCK_NAME));
		} catch (error) {
			emit({
				type: "warning",
				message: `Could not remove an abandoned git install lock: ${firstLine(String(error))}`,
			});
		}
		return lock.provisioned;
	}
	let primary: unknown;
	try {
		try {
			await removeAbandonedLockTrash(join(binDir, GIT_INSTALL_LOCK_NAME));
		} catch (error) {
			throw await installFailedAsync("stage", target, layout, error, "install lock");
		}
		const existing = await findCurrentGitAsync(target);
		if (existing !== undefined) return existing;
		const retained = await findRetainedGitAsync(target);
		if (retained !== undefined) {
			signal.throwIfAborted();
			await selectGitRelease(basename(retained.layout.root), target, layout);
			return retained;
		}
		return await installUnderLock(target, layout, system, signal, emit);
	} catch (error) {
		primary = error;
		throw error;
	} finally {
		const compromised = lock.compromised();
		try {
			if (compromised === undefined) await lock.release();
		} catch (releaseError) {
			if (primary === undefined)
				emit({
					type: "warning",
					message: `Could not release the git install lock: ${firstLine(String(releaseError))}`,
				});
			else attachGitCleanupFailure(primary, releaseError);
		}
	}
}

async function installUnderLock(
	target: GitDistributionTarget,
	layout: GitDistributionLayout,
	system: SystemGitProbe,
	signal: AbortSignal,
	emit: GitProvisionEmit,
): Promise<ProvisionedGit> {
	const binDir = dirname(layout.root);
	let staging: string;
	try {
		await removeAbandonedStagingDirectories(binDir);
		const ownerTag = await stagingOwnerTag();
		staging = await mkdtemp(join(binDir, `${GIT_STAGING_PREFIX}${ownerTag}-${process.pid}-`));
	} catch (error) {
		throw await installFailedAsync("stage", target, layout, error);
	}
	let primary: unknown;
	try {
		emit(
			{
				type: "info",
				message: `${describeSystemGitForStatus(system)} Downloading portable git ${gitProvisionSettings.release.version}...`,
			},
			"starts",
		);
		const archive = await downloadGitArchive(target, signal);
		const actualSha256 = createHash("sha256").update(archive).digest("hex");
		if (actualSha256 !== target.sha256)
			throw new GitUnavailableError({
				code: "checksum-mismatch",
				asset: target.asset,
				url: target.url,
				expectedSha256: target.sha256,
				actualSha256,
				...(await hostPlatformAsync()),
			});
		const archivePath = join(staging, target.asset);
		const stagedRoot = join(staging, "git");
		try {
			await writeFile(archivePath, archive);
			await mkdir(stagedRoot);
		} catch (error) {
			throw await installFailedAsync("stage", target, layout, error);
		}
		await extractGitArchive(archivePath, stagedRoot, target, layout, signal);
		const stagedLayout = gitLayout(stagedRoot, platform(), arch());
		const version = await verifyGitDistribution(stagedLayout, target, layout, signal);
		await verifyStagedEntries(archivePath, stagedRoot, target, layout, signal);
		try {
			await writeFile(join(stagedRoot, GIT_RELEASE_MARKER), JSON.stringify(markerOf(target)));
		} catch (error) {
			throw await installFailedAsync("stage", target, layout, error);
		}
		signal.throwIfAborted();
		const publication = await publishGitDistribution(stagedRoot, target, layout);
		if ("winner" in publication) return publication.winner;
		const { published } = publication;
		provisionedGitVersions.set(published.executable, version);
		emit({ type: "info", message: `git ${version} installed to ${published.root}` }, "ends");
		return { layout: published, version };
	} catch (error) {
		primary = error;
		throw error;
	} finally {
		try {
			await rm(staging, { recursive: true, force: true });
		} catch (cleanupError) {
			if (primary === undefined)
				emit({
					type: "warning",
					message: `Could not remove the git staging directory ${staging}: ${firstLine(String(cleanupError))}`,
				});
			else attachGitCleanupFailure(primary, cleanupError);
		}
	}
}
