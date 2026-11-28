import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { access, lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { compare, valid } from "semver";
import { APP_NAME, ENV_PACKAGE_DIR, ENV_SELF_UPDATE_COMMAND, getEnvNames } from "./config.js";
import { type BinaryInstall, findBinaryInstall } from "./config-binary-install.js";
import { isOfflineModeEnabled } from "./core/package-manager-env.ts";
import {
	processLaunch,
	processLaunchAsync,
	spawnLaunchedProcess,
	spawnLaunchedProcessSync,
} from "./utils/child-process.ts";
import { fetchWithRetry } from "./utils/management-http.ts";
import { detectLinuxLibc } from "./utils/tools-manager.ts";

const RELEASES = "https://github.com/bastani-inc/atomic/releases";
const RELEASES_API = "https://api.github.com/repos/bastani-inc/atomic/releases";
const RELEASE_TIMEOUT = { timeoutMs: 10_000 };
const DOWNLOAD_TIMEOUT = { timeoutMs: 15 * 60_000 };
const FIRST_ARCHIVE_RELEASE = "0.8.30-alpha.1";
const FIRST_MUSL_ARCHIVE_RELEASE = "0.9.11-alpha.11";
// Earlier verified archives did not ship every separately bundled runtime file.
const FIRST_CURRENT_ARCHIVE_LAYOUT = "0.9.20-alpha.4";
const RELEASE_TAG = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-alpha\.[1-9]\d*)?$/;
interface BinaryUpdateOptions {
	executable?: string;
	version?: string;
	prerelease?: boolean;
	force?: boolean;
	releases?: string;
	api?: string;
}

type BinaryUpdateResult =
	| { status: "current"; version: string }
	| { status: "updated"; previous: string; version: string };

function isReleaseTag(tag: string): boolean {
	return RELEASE_TAG.test(tag) && valid(tag) === tag;
}

async function checkWritable(install: BinaryInstall): Promise<void> {
	for (const path of [install.root, join(install.root, "versions"), ...(install.binDir ? [install.binDir] : [])]) {
		try {
			await access(path, constants.W_OK);
		} catch (error) {
			throw new Error(`The install directory is not writable: ${path}`, { cause: error });
		}
	}
}

interface ReleaseMetadata {
	tag_name?: string;
	draft?: boolean;
}

async function githubMetadata<T>(url: string): Promise<T> {
	const token = new URL(url).origin === "https://api.github.com" && (process.env.GITHUB_TOKEN || process.env.GH_TOKEN);
	const headers = { accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
	return fetchWithRetry(url, { headers, redirect: "error" }, RELEASE_TIMEOUT, async (response) => {
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(`Could not resolve the GitHub release (HTTP ${response.status}).`);
		}
		return (await response.json()) as T;
	});
}

function requestedVersion(options: BinaryUpdateOptions): string | undefined {
	return options.version ?? (options.prerelease ? undefined : process.env.ATOMIC_VERSION || undefined);
}

export async function resolveBinaryRelease(options: BinaryUpdateOptions): Promise<string> {
	if (isOfflineModeEnabled()) throw new Error("Cannot update the release install in offline mode.");
	const releases = options.releases ?? RELEASES;
	const api = options.api ?? RELEASES_API;
	const requested = requestedVersion(options);
	if (requested !== undefined) {
		if (!isReleaseTag(requested)) throw new Error("Expected a release version like 1.2.3 or 1.2.3-alpha.1.");
		// As in the installers, exact releases are available by tag without consulting the rate-limited API.
		return requested;
	}
	if (options.prerelease) {
		const published = await githubMetadata<ReleaseMetadata[]>(`${api}?per_page=100`);
		const tag = published
			.flatMap((release) =>
				!release.draft && release.tag_name && isReleaseTag(release.tag_name) ? [release.tag_name] : [],
			)
			.sort((a, b) => compare(b, a))[0];
		if (tag) return tag;
	} else {
		// Like the standalone installers, try the stable web redirect before using the rate-limited API.
		const tag = await fetchWithRetry(
			`${releases}/latest`,
			{ redirect: "manual" },
			RELEASE_TIMEOUT,
			async (response) => {
				await response.body?.cancel();
				const location = response.headers.get("location");
				if (response.status < 300 || response.status >= 400 || !location) return undefined;
				const target = new URL(location, releases);
				const prefix = `${new URL(releases).pathname}/tag/`;
				if (target.origin !== new URL(releases).origin || !target.pathname.startsWith(prefix)) return undefined;
				return target.pathname.slice(prefix.length);
			},
		).catch(() => undefined);
		if (tag && isReleaseTag(tag) && !tag.includes("-")) return tag;
		const release = await githubMetadata<ReleaseMetadata>(`${api}/latest`);
		if (release.tag_name && isReleaseTag(release.tag_name) && !release.tag_name.includes("-"))
			return release.tag_name;
	}
	throw new Error("No published Atomic release was found for that channel.");
}

function releaseAsset(): string {
	const platform = process.platform;
	let arch: string = process.arch;
	const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
	if (platform === "win32") {
		const architecture = (env.PROCESSOR_ARCHITEW6432 || env.PROCESSOR_ARCHITECTURE || "").toUpperCase();
		if (architecture === "ARM64") arch = "arm64";
		if (architecture === "AMD64" || architecture === "X86_64") arch = "x64";
	} else if (platform === "darwin" && arch === "x64") {
		const result = spawnLaunchedProcessSync(
			processLaunch("/usr/sbin/sysctl", { env }),
			["-in", "hw.optional.arm64"],
			{
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				env,
			},
		);
		if (result.status === 0 && result.stdout.trim() === "1") arch = "arm64";
	}
	if (arch === "x64" || arch === "arm64") {
		if (platform === "win32") return `atomic-windows-${arch}.zip`;
		if (platform === "darwin") return `atomic-darwin-${arch}.tar.gz`;
		if (platform === "linux") {
			const suffix = detectLinuxLibc().family === "musl" ? "-musl" : "";
			return `atomic-linux-${arch}${suffix}.tar.gz`;
		}
	}
	throw new Error(`No Atomic release archive is available for ${platform} ${arch}.`);
}

async function download(url: string, name: string, path: string): Promise<void> {
	await fetchWithRetry(url, undefined, DOWNLOAD_TIMEOUT, async (response) => {
		if (!response.ok || !response.body) {
			await response.body?.cancel();
			throw new Error(`Could not download ${name} (HTTP ${response.status}).`);
		}
		await pipeline(Readable.from(response.body), createWriteStream(path, { flags: "wx" }));
	});
}

async function verifyArchive(archive: string, manifest: string, asset: string): Promise<void> {
	const rows = (await readFile(manifest, "utf8"))
		.split(/\r?\n/)
		.map((line) => line.trim().split(/\s+/))
		.filter((fields) => fields[1]?.replace(/^\*/, "") === asset);
	if (rows.length !== 1) throw new Error(`SHA256SUMS must contain exactly one row for ${asset}.`);
	const [expected, , extra] = rows[0];
	if (!/^[\da-f]{64}$/i.test(expected) || extra !== undefined) {
		throw new Error(`SHA256SUMS row for ${asset} is malformed.`);
	}
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(archive)) hash.update(chunk);
	if (hash.digest("hex") !== expected.toLowerCase()) throw new Error(`Checksum verification failed for ${asset}.`);
}

async function run(
	command: string,
	args: string[],
	env: NodeJS.ProcessEnv,
	failure: string,
	onLine?: (line: string) => void,
): Promise<void> {
	const launch = await processLaunchAsync(command, { env });
	await new Promise<void>((resolve, reject) => {
		const child = spawnLaunchedProcess(launch, args, {
			env,
			stdio: ["ignore", onLine ? "pipe" : "inherit", "inherit"],
		});
		if (onLine && child.stdout) createInterface({ input: child.stdout }).on("line", onLine);
		child.once("error", (error) => reject(new Error(`${failure}: ${error.message}`, { cause: error })));
		child.once("close", (code, signal) => {
			if (code === 0) resolve();
			else reject(new Error(`${failure} (${signal ?? `exit code ${code}`}).`));
		});
	});
}

const EXTRACT_WINDOWS_INSTALLER = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($env:ATOMIC_UPDATE_ARCHIVE)
try {
    $entry = $zip.GetEntry('install.ps1')
    if ($null -ne $entry) {
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $env:ATOMIC_UPDATE_INSTALLER)
    }
}
finally { $zip.Dispose() }
`;

async function selectInstaller(extracted: string, install: BinaryInstall): Promise<string> {
	// An older archive may not ship a script. Use the one shipped in the running payload, not PATH or the network.
	const bundled = join(dirname(install.executable), basename(extracted));
	for (const path of [extracted, bundled]) {
		try {
			if (!(await lstat(path)).isFile()) throw new Error(`The release installer is not a regular file: ${path}`);
			return path;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	throw new Error(
		"Neither release includes an installer for this update. Reinstall with the official release installer.",
	);
}

async function installArchive(
	install: BinaryInstall,
	archive: string,
	dir: string,
	tag: string,
	executable?: string,
): Promise<void> {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		ATOMIC_INSTALL_DIR: install.root,
		ATOMIC_BIN_DIR: install.binDir ?? join(install.root, "bin"),
	};
	for (const name of [...getEnvNames(ENV_PACKAGE_DIR), "GITHUB_TOKEN", "GH_TOKEN"]) delete env[name];
	const retry = `Retry \`${APP_NAME} update\` or reinstall with the official release installer.`;
	const legacyLayout = compare(tag, FIRST_CURRENT_ARCHIVE_LAYOUT) < 0;
	const installFailure =
		"Could not update the release install; retry the update or reinstall with the official release installer";
	if (install.binDir) {
		const extracted = join(dir, "install.ps1");
		const command = "powershell.exe";
		const args = ["-NoLogo", "-NoProfile", "-NonInteractive"];
		await run(
			command,
			[...args, "-EncodedCommand", Buffer.from(EXTRACT_WINDOWS_INSTALLER, "utf16le").toString("base64")],
			{
				...env,
				ATOMIC_UPDATE_ARCHIVE: archive,
				ATOMIC_UPDATE_INSTALLER: extracted,
			},
			"Could not read the installer from the verified release archive",
		);
		const installer = await selectInstaller(extracted, install);
		await run(
			command,
			[
				...args,
				"-ExecutionPolicy",
				"Bypass",
				"-File",
				installer,
				"-Ref",
				tag,
				"-UpdateFrom",
				install.executable,
				"-UpdateArchive",
				archive,
				...(installer !== extracted && legacyLayout ? ["-LegacyLayout"] : []),
			],
			env,
			installFailure,
		);
	} else {
		const member = "atomic/install.sh";
		const extracted = join(dir, member);
		let hasInstaller = false;
		await run("tar", ["-tzf", archive], env, "Could not read the verified release archive", (line) => {
			if (line === member) hasInstaller = true;
		});
		if (hasInstaller) {
			await run(
				"tar",
				["-xzf", archive, "-C", dir, member],
				env,
				"Could not read the installer from the verified release archive",
			);
		}
		const installer = await selectInstaller(extracted, install);
		await run(
			"sh",
			[
				installer,
				"--ref",
				tag,
				"--update-from",
				install.executable,
				"--update-archive",
				archive,
				...(installer !== extracted && legacyLayout ? ["--legacy-layout"] : []),
			],
			env,
			installFailure,
		);
	}

	// A successful installer exit does not prove it switched the active launcher.
	const installed = await findBinaryInstall(executable);
	const failed = `Could not update ${APP_NAME} to ${tag}:`;
	if (!installed || installed.root !== install.root) {
		throw new Error(`${failed} could not find the active launcher in this installation. ${retry}`);
	}
	if (installed.activeExecutable === install.activeExecutable || installed.activeVersion !== tag) {
		throw new Error(`${failed} the current launcher still points to ${installed.activeVersion}. ${retry}`);
	}
	const version = spawnLaunchedProcessSync(processLaunch(installed.activeExecutable, { env }), ["--version"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 10_000,
		env,
	});
	const reported = version.status === 0 ? version.stdout.trim() : undefined;
	if (reported !== tag) {
		throw new Error(
			`${failed} the active binary ${reported ? `reports ${reported}` : "did not report a version"}. ${retry}`,
		);
	}
}

/** Verify a release before giving its installer access to the live installation. */
export async function updateBinaryInstall(options: BinaryUpdateOptions = {}): Promise<BinaryUpdateResult> {
	if (isOfflineModeEnabled()) throw new Error("Cannot update the release install in offline mode.");
	const install = await findBinaryInstall(options.executable);
	if (!install || !isReleaseTag(install.version)) {
		throw new Error(
			`This ${APP_NAME} binary is not running from an installer-managed release. Reinstall with the official release installer, or set ${ENV_SELF_UPDATE_COMMAND} or selfUpdateCommand to use your own update command.`,
		);
	}
	if (install.executable !== install.activeExecutable) {
		throw new Error(`This is not the active ${APP_NAME} binary. Restart ${APP_NAME} and rerun the update.`);
	}
	const releases = options.releases ?? RELEASES;
	const version = await resolveBinaryRelease(options);
	const comparison = compare(version, install.version);
	if (
		!options.force &&
		process.env.ATOMIC_FORCE_INSTALL !== "1" &&
		(requestedVersion(options) ? comparison === 0 : comparison <= 0)
	) {
		return { status: "current", version: install.version };
	}
	const asset = releaseAsset();
	const oldest = asset.endsWith("-musl.tar.gz") ? FIRST_MUSL_ARCHIVE_RELEASE : FIRST_ARCHIVE_RELEASE;
	if (compare(version, oldest) < 0) {
		throw new Error(`Release ${version} is too old. The oldest supported archive for this platform is ${oldest}.`);
	}
	await checkWritable(install);
	const base = process.env.ATOMIC_RELEASE_BASE_URL || `${releases}/download/${version}`;
	const dir = await mkdtemp(join(tmpdir(), "atomic-release-update-"));
	try {
		const archive = join(dir, asset);
		const manifest = join(dir, "SHA256SUMS");
		await download(`${base}/SHA256SUMS`, "SHA256SUMS", manifest);
		await download(`${base}/${asset}`, asset, archive);
		await verifyArchive(archive, manifest, asset);
		await installArchive(install, archive, dir, version, options.executable);
		return { status: "updated", previous: install.version, version };
	} finally {
		await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
	}
}
