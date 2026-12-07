import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, rmSync, type Stats, statSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleepAsync } from "node:timers/promises";
import { formatDurationText } from "@bastani/atomic-ai/utils/durations/text";
import lockfile from "proper-lockfile";
import { CONFIG_DIR_NAMES } from "../config.js";
import { parseJsonFileContent } from "../utils/json.ts";
import { pathExists } from "../utils/path-exists.ts";
import { canonicalizePath, canonicalizePathAsync, getHomeDir, pathsEqual, resolvePath } from "../utils/paths.ts";
import { readTextFileSync } from "../utils/read-text-file.ts";
import { realPathAsync, realPathSync } from "../utils/real-path.ts";
import { releaseLock, releaseLockSync } from "./lock-release.ts";
import { inLockTurn, type LockWait, waitForLock, waitForLockSync } from "./lock-wait.ts";
import { RENAME_RETRY_BUDGET_MS, renameReplacing, renameReplacingAsync } from "./rename-retry.ts";

export type ProjectTrustDecision = boolean | null;

export interface ProjectTrustStoreEntry {
	path: string;
	decision: boolean;
}

export interface ProjectTrustUpdate {
	path: string;
	decision: ProjectTrustDecision;
}

export interface ProjectTrustOption {
	label: string;
	trusted: boolean;
	updates: ProjectTrustUpdate[];
	savedPath?: string;
}

type TrustFile = Record<string, boolean | null | undefined>;
export const TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES = [
	"settings.json",
	"extensions",
	"skills",
	"prompts",
	"themes",
	// Legacy recipe paths can appear in the system prompt. Listing them still requires project trust.
	"workflows",
	"agents",
	"mcp.json",
	"blueprint.yaml",
	"SYSTEM.md",
	"APPEND_SYSTEM.md",
] as const;

function normalizeCwd(cwd: string): string {
	return canonicalizePath(resolvePath(cwd));
}

function normalizeCwdAsync(cwd: string): Promise<string> {
	return canonicalizePathAsync(resolvePath(cwd));
}

/** Trust file keys naming `path`. Usually one; several on Windows when saved with different casing. */
function findTrustFileKeys(data: TrustFile, path: string): string[] {
	return Object.keys(data).filter((key) => pathsEqual(key, path));
}

function findNearestTrustEntry(data: TrustFile, cwd: string): ProjectTrustStoreEntry | null {
	return findNearestTrustEntryFrom(data, normalizeCwd(cwd));
}

async function findNearestTrustEntryAsync(data: TrustFile, cwd: string): Promise<ProjectTrustStoreEntry | null> {
	return findNearestTrustEntryFrom(data, await normalizeCwdAsync(cwd));
}

function findNearestTrustEntryFrom(data: TrustFile, normalizedCwd: string): ProjectTrustStoreEntry | null {
	let currentDir = normalizedCwd;
	while (true) {
		for (const key of findTrustFileKeys(data, currentDir)) {
			const value = data[key];
			if (value === true || value === false) {
				return { path: key, decision: value };
			}
		}

		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) {
			return null;
		}
		currentDir = parentDir;
	}
}

export function getProjectTrustPath(cwd: string): string {
	return normalizeCwd(cwd);
}

export function getProjectTrustPathAsync(cwd: string): Promise<string> {
	return normalizeCwdAsync(cwd);
}

export function getProjectTrustParentPath(cwd: string): string | undefined {
	return trustParentPath(getProjectTrustPath(cwd));
}

function trustParentPath(trustPath: string): string | undefined {
	const parentDir = dirname(trustPath);
	return parentDir === trustPath ? undefined : parentDir;
}

export const PROJECT_TRUST_SESSION_DISTRUST_LABEL = "Do not trust (this session only)";
export const PROJECT_TRUST_DISTRUST_LABEL = "Do not trust";

export function getProjectTrustOptions(cwd: string, options?: { includeSessionOnly?: boolean }): ProjectTrustOption[] {
	return projectTrustOptionsFor(getProjectTrustPath(cwd), options);
}

export async function getProjectTrustOptionsAsync(
	cwd: string,
	options?: { includeSessionOnly?: boolean },
): Promise<ProjectTrustOption[]> {
	return projectTrustOptionsFor(await getProjectTrustPathAsync(cwd), options);
}

export function projectTrustOptionsFor(
	trustPath: string,
	options?: { includeSessionOnly?: boolean },
): ProjectTrustOption[] {
	const trustOptions: ProjectTrustOption[] = [
		{ label: "Trust", trusted: true, updates: [{ path: trustPath, decision: true }], savedPath: trustPath },
	];
	const parentPath = trustParentPath(trustPath);
	if (parentPath !== undefined) {
		trustOptions.push({
			label: `Trust parent folder (${parentPath})`,
			trusted: true,
			updates: [
				{ path: parentPath, decision: true },
				{ path: trustPath, decision: null },
			],
			savedPath: parentPath,
		});
	}
	if (options?.includeSessionOnly) {
		trustOptions.push({ label: "Trust (this session only)", trusted: true, updates: [] });
	}
	trustOptions.push({
		label: PROJECT_TRUST_DISTRUST_LABEL,
		trusted: false,
		updates: [{ path: trustPath, decision: false }],
		savedPath: trustPath,
	});
	if (options?.includeSessionOnly) {
		trustOptions.push({ label: PROJECT_TRUST_SESSION_DISTRUST_LABEL, trusted: false, updates: [] });
	}
	return trustOptions;
}

/** How long a save waits for one other process to release the trust store lock. */
export const TRUST_LOCK_WAIT_MS = 5_000;
const TRUST_LOCK_POLL_MIN_MS = 10;
const TRUST_LOCK_POLL_MAX_MS = 50;
/** How old a trust store lock must be before it is judged left by a killed process: proper-lockfile's default. */
const TRUST_LOCK_STALE_MS = 10_000;
/**
 * How long a read without the lock waits for a save in progress that left trust.json missing or refused: as long as the
 * save's rename keeps trying. On Windows, a rename over a file another process has open deletes the file the name held
 * and fails, so the name is missing until a later attempt succeeds (#4952).
 */
export const TRUST_READ_SAVE_WAIT_MS = RENAME_RETRY_BUDGET_MS;
const TRUST_READ_SAVE_POLL_MS = 10;
const readSleeper = new Int32Array(new SharedArrayBuffer(4));

/** A trust.json that exists but is not a valid trust store. */
class CorruptTrustFileError extends Error {}

/** The trust store files whose corruption this process has already reported, so each is reported once. */
const reportedCorruptTrustFiles = new Set<string>();

function reportCorruptTrustFile(path: string, error: Error): void {
	if (reportedCorruptTrustFiles.has(path)) return;
	reportedCorruptTrustFiles.add(path);
	process.emitWarning(`${error.message}; it is treated as empty until a trust decision is saved`, {
		code: "ATOMIC_TRUST_STORE_CORRUPT",
	});
}

/**
 * Reads trust.json for a save, under the lock, so no other save is replacing it: a missing file is empty. Writers
 * replace it whole with a rename, so a read sees a complete file. A file that is not a valid trust store throws
 * {@link CorruptTrustFileError}.
 */
function readTrustFileStrict(path: string): TrustFile {
	let content: string;
	try {
		content = readTextFileSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	return parseTrustFile(path, content);
}

async function readTrustFileStrictAsync(path: string): Promise<TrustFile> {
	let content: string;
	try {
		content = await readFile(path, "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	return parseTrustFile(path, content);
}

function parseTrustFile(path: string, content: string): TrustFile {
	let parsed: unknown;
	try {
		parsed = parseJsonFileContent(content);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new CorruptTrustFileError(`Failed to read trust store ${path}: ${message}`);
	}

	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new CorruptTrustFileError(`Invalid trust store ${path}: expected an object`);
	}

	const data: TrustFile = {};
	for (const [key, value] of Object.entries(parsed)) {
		if (value !== true && value !== false && value !== null) {
			throw new CorruptTrustFileError(
				`Invalid trust store ${path}: value for ${JSON.stringify(key)} must be true, false, or null`,
			);
		}
		data[key] = value;
	}
	reportedCorruptTrustFiles.delete(path);
	return data;
}

/**
 * Whether reading trust.json failed as it can while another process saves it on Windows: missing (the rename deleted
 * the file the name held and has not put the new one there yet), or refused (that file is still being deleted).
 */
function isSaveGap(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || (process.platform === "win32" && (code === "EPERM" || code === "EACCES"));
}

/**
 * Whether a save holds the trust store lock now: its lock folder (not a file or a link of that name) exists and is not
 * stale. Its age is by the wall clock, as the folder's time is.
 */
function saveInProgress(path: string): boolean {
	try {
		return isFreshLock(lstatSync(`${path}.lock`));
	} catch {
		return false;
	}
}

async function saveInProgressAsync(path: string): Promise<boolean> {
	try {
		return isFreshLock(await lstat(`${path}.lock`));
	} catch {
		return false;
	}
}

function isFreshLock(lock: Stats): boolean {
	return lock.isDirectory() && Date.now() - lock.mtimeMs < TRUST_LOCK_STALE_MS;
}

/** How long a read waits before it reads again: a poll, or what is left of its wait if that is less. */
function readPollMs(deadline: number): number {
	return Math.max(0, Math.min(TRUST_READ_SAVE_POLL_MS, deadline - performance.now()));
}

/**
 * Reads trust.json without the lock. A read that finds it missing, or refused on Windows, while a save holds the lock
 * waits for that save, up to {@link TRUST_READ_SAVE_WAIT_MS} by the monotonic clock, and reads again. When it stops
 * waiting (no save in progress, or the time is up) it reads once more, as a save may have just ended; a store missing
 * then is empty.
 */
function readTrustFileUnlocked(path: string): TrustFile {
	const deadline = performance.now() + TRUST_READ_SAVE_WAIT_MS;
	for (let lastRead = false; ; ) {
		let content: string;
		try {
			content = readTextFileSync(path);
		} catch (error) {
			if (!isSaveGap(error)) throw error;
			if (lastRead) return missingOrThrow(error);
			if (saveInProgress(path) && performance.now() < deadline)
				Atomics.wait(readSleeper, 0, 0, readPollMs(deadline));
			// The save may have ended between this read and the check: read once more before taking it as missing.
			else lastRead = true;
			continue;
		}
		return parseTrustFile(path, content);
	}
}

async function readTrustFileUnlockedAsync(path: string): Promise<TrustFile> {
	const deadline = performance.now() + TRUST_READ_SAVE_WAIT_MS;
	for (let lastRead = false; ; ) {
		let content: string;
		try {
			content = await readFile(path, "utf-8");
		} catch (error) {
			if (!isSaveGap(error)) throw error;
			if (lastRead) return missingOrThrow(error);
			if ((await saveInProgressAsync(path)) && performance.now() < deadline) await sleepAsync(readPollMs(deadline));
			else lastRead = true;
			continue;
		}
		return parseTrustFile(path, content);
	}
}

/** A store missing when a read stops waiting is empty; a read still refused fails as before. */
function missingOrThrow(error: unknown): TrustFile {
	if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
	throw error;
}

/** Reads trust.json for a caller that only reads: any failure is reported once and read as an empty store. */
function readTrustFileForRead(path: string): TrustFile {
	try {
		return readTrustFileUnlocked(path);
	} catch (error) {
		reportCorruptTrustFile(path, error instanceof Error ? error : new Error(String(error)));
		return {};
	}
}

async function readTrustFileForReadAsync(path: string): Promise<TrustFile> {
	try {
		return await readTrustFileUnlockedAsync(path);
	} catch (error) {
		reportCorruptTrustFile(path, error instanceof Error ? error : new Error(String(error)));
		return {};
	}
}

/**
 * Reads trust.json under the writer lock before a save. A corrupt store is reported and replaced; a file that cannot
 * be read at all fails the save rather than overwriting decisions that may still be there.
 */
function readTrustFileForWrite(path: string): TrustFile {
	try {
		return readTrustFileStrict(path);
	} catch (error) {
		if (!(error instanceof CorruptTrustFileError)) throw error;
		reportCorruptTrustFile(path, error);
		return {};
	}
}

async function readTrustFileForWriteAsync(path: string): Promise<TrustFile> {
	try {
		return await readTrustFileStrictAsync(path);
	} catch (error) {
		if (!(error instanceof CorruptTrustFileError)) throw error;
		reportCorruptTrustFile(path, error);
		return {};
	}
}

function serializeTrustFile(data: TrustFile): string {
	const sorted: TrustFile = {};
	for (const key of Object.keys(data).sort()) {
		const value = data[key];
		if (value === true || value === false || value === null) {
			sorted[key] = value;
		}
	}
	return `${JSON.stringify(sorted, null, 2)}\n`;
}

/** Replaces trust.json whole: a sibling temporary file renamed over it, so a crash leaves the old or the new file. */
function writeTrustFile(path: string, data: TrustFile): void {
	// Replace the file a symbolic link names, not the link.
	const target = existsSync(path) ? realPathSync(path) : path;
	const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, serializeTrustFile(data));
		renameReplacing(temporary, target);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

async function writeTrustFileAsync(path: string, data: TrustFile): Promise<void> {
	const target = (await pathExists(path)) ? await realPathAsync(path) : path;
	const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, serializeTrustFile(data));
		await renameReplacingAsync(temporary, target);
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
}

/**
 * Takes the trust store writer lock, waiting while other processes hold it. Contention never fails a save: it fails
 * only when one process keeps the lock for {@link TRUST_LOCK_WAIT_MS}, or after two minutes of
 * saves by others. A lock its holder stopped refreshing is stale and taken over, as for auth.json.
 */
function acquireTrustLockSync(path: string): () => void {
	const trustDir = dirname(path);
	mkdirSync(trustDir, { recursive: true });
	const lockPath = `${path}.lock`;
	return waitForLockSync(
		(fs) => lockfile.lockSync(trustDir, { realpath: false, lockfilePath: lockPath, stale: TRUST_LOCK_STALE_MS, fs }),
		trustLockWait(path),
	);
}

async function acquireTrustLock(path: string): Promise<() => Promise<void>> {
	const trustDir = dirname(path);
	await mkdir(trustDir, { recursive: true });
	const lockPath = `${path}.lock`;
	return waitForLock(
		(fs) =>
			lockfile.lock(trustDir, {
				realpath: false,
				lockfilePath: lockPath,
				stale: TRUST_LOCK_STALE_MS,
				retries: 0,
				fs,
			}),
		trustLockWait(path),
	);
}

function trustLockWait(path: string): Omit<LockWait, "takeOver"> {
	return {
		lockPath: `${path}.lock`,
		staleMs: TRUST_LOCK_STALE_MS,
		holderWaitMs: TRUST_LOCK_WAIT_MS,
		pollMinMs: TRUST_LOCK_POLL_MIN_MS,
		pollMaxMs: TRUST_LOCK_POLL_MAX_MS,
		retryable: (error) => {
			const code = (error as NodeJS.ErrnoException).code;
			// Windows reports a lock directory another process is creating or removing as EPERM, as for auth.json.
			return code === "ELOCKED" || (code === "EPERM" && process.platform === "win32");
		},
		stuck: (error) =>
			new Error(
				`Could not save the trust decision: ${path} is locked by another process (waited ${TRUST_LOCK_WAIT_MS / 1000} s)`,
				{ cause: error },
			),
		contended: (error, waitedMs) =>
			new Error(
				`Could not save the trust decision: other processes kept saving to ${path} for ${formatDurationText(waitedMs)}`,
				{ cause: error },
			),
	};
}

function withTrustFileLock<T>(path: string, fn: () => T): T {
	const release = acquireTrustLockSync(path);
	try {
		return fn();
	} finally {
		releaseLockSync(release, `${path}.lock`);
	}
}

function withTrustFileLockAsync<T>(path: string, fn: () => Promise<T>): Promise<T> {
	return inLockTurn(path, async () => {
		const release = await acquireTrustLock(path);
		try {
			return await fn();
		} finally {
			await releaseLock(release, `${path}.lock`);
		}
	});
}

export function hasProjectConfigDir(cwd: string): boolean {
	const projectCwd = canonicalizePath(resolvePath(cwd));
	return CONFIG_DIR_NAMES.some((configDirName) => existsSync(join(projectCwd, configDirName)));
}
function hasTrustRequiringConfigResources(cwd: string): boolean {
	const projectCwd = canonicalizePath(resolvePath(cwd));
	return CONFIG_DIR_NAMES.some((configDirName) => {
		const configDir = join(projectCwd, configDirName);
		return TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES.some((entry) => existsSync(join(configDir, entry)));
	});
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Subagent definitions and their settings overrides are read from the nearest
 * ancestor of cwd that has a project config dir or a `.agents` dir, not only
 * from cwd. Returns true when that project root has agent definitions or a
 * settings file. The home directory holds the user's own config dirs, so it is
 * never treated as a project root.
 */
function hasNearestProjectRootAgentResources(cwd: string): boolean {
	const homeDir = canonicalizePath(resolvePath(getHomeDir()));
	let currentDir = canonicalizePath(resolvePath(cwd));
	while (true) {
		const configDirs = CONFIG_DIR_NAMES.map((configDirName) => join(currentDir, configDirName));
		const legacyAgentsDir = join(currentDir, ".agents");
		if (configDirs.some(isDirectory) || isDirectory(legacyAgentsDir)) {
			if (pathsEqual(currentDir, homeDir)) return false;
			return (
				isDirectory(legacyAgentsDir) ||
				configDirs.some(
					(configDir) => existsSync(join(configDir, "agents")) || existsSync(join(configDir, "settings.json")),
				)
			);
		}
		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) return false;
		currentDir = parentDir;
	}
}

/**
 * Returns true when cwd has project-local resources that must be gated by
 * project trust: trust-requiring entries under cwd/.atomic or cwd/.pi, or
 * .agents/skills in cwd or one of its ancestors. Returns false for inert
 * state-only config directories. The user-global ~/.agents/skills directory is
 * always treated as a trusted user resource and ignored, even when cwd is $HOME.
 */
export function hasTrustRequiringProjectResources(cwd: string): boolean {
	if (hasTrustRequiringConfigResources(cwd) || hasNearestProjectRootAgentResources(cwd)) {
		return true;
	}

	const userGlobalSkillsDir = canonicalizePath(resolvePath(join(getHomeDir(), ".agents", "skills")));
	let currentDir = canonicalizePath(resolvePath(cwd));
	while (true) {
		const skillsDir = canonicalizePath(resolvePath(join(currentDir, ".agents", "skills")));
		if (!pathsEqual(skillsDir, userGlobalSkillsDir) && existsSync(skillsDir)) {
			return true;
		}

		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) {
			return false;
		}
		currentDir = parentDir;
	}
}

export function hasProjectTrustInputs(cwd: string): boolean {
	let currentDir = canonicalizePath(resolvePath(cwd));
	if (hasTrustRequiringConfigResources(currentDir) || hasNearestProjectRootAgentResources(currentDir)) {
		return true;
	}
	const userGlobalSkillsDir = canonicalizePath(resolvePath(join(getHomeDir(), ".agents", "skills")));
	const contextFileNames = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

	while (true) {
		for (const contextFileName of contextFileNames) {
			if (existsSync(join(currentDir, contextFileName))) {
				return true;
			}
		}

		const skillsDir = canonicalizePath(resolvePath(join(currentDir, ".agents", "skills")));
		if (!pathsEqual(skillsDir, userGlobalSkillsDir) && existsSync(skillsDir)) {
			return true;
		}

		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) {
			return false;
		}
		currentDir = parentDir;
	}
}

export async function hasProjectConfigDirAsync(cwd: string): Promise<boolean> {
	const projectCwd = await canonicalizePathAsync(resolvePath(cwd));
	return someAsync(CONFIG_DIR_NAMES, (configDirName) => pathExists(join(projectCwd, configDirName)));
}

export async function hasTrustRequiringProjectResourcesAsync(cwd: string): Promise<boolean> {
	if ((await hasTrustRequiringConfigResourcesAsync(cwd)) || (await hasNearestProjectRootAgentResourcesAsync(cwd))) {
		return true;
	}

	const userGlobalSkillsDir = await canonicalizePathAsync(resolvePath(join(getHomeDir(), ".agents", "skills")));
	let currentDir = await canonicalizePathAsync(resolvePath(cwd));
	while (true) {
		const skillsDir = await canonicalizePathAsync(resolvePath(join(currentDir, ".agents", "skills")));
		if (!pathsEqual(skillsDir, userGlobalSkillsDir) && (await pathExists(skillsDir))) {
			return true;
		}

		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) {
			return false;
		}
		currentDir = parentDir;
	}
}

function collectAncestorDirs(startDir: string): string[] {
	const dirs: string[] = [];
	let currentDir = startDir;
	while (true) {
		dirs.push(currentDir);
		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) return dirs;
		currentDir = parentDir;
	}
}

export async function hasProjectTrustInputsAsync(cwd: string): Promise<boolean> {
	const [canonicalCwd, homeDir, userGlobalSkillsDir] = await Promise.all([
		canonicalizePathAsync(resolvePath(cwd)),
		canonicalizePathAsync(resolvePath(getHomeDir())),
		canonicalizePathAsync(resolvePath(join(getHomeDir(), ".agents", "skills"))),
	]);
	const ancestors = collectAncestorDirs(canonicalCwd);
	const contextFileNames = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

	const [hasConfigResources, hasRootAgentResources, ancestorContextAndSkills] = await Promise.all([
		hasTrustRequiringConfigResourcesCanonicalAsync(canonicalCwd),
		hasNearestProjectRootAgentResourcesCanonicalAsync(ancestors, homeDir),
		Promise.all(
			ancestors.map(async (dir) => {
				const contextChecks = contextFileNames.map((name) => pathExists(join(dir, name)));
				const rawSkillsDir = join(dir, ".agents", "skills");
				const skillsCheck = (async () => {
					const skillsDir = await canonicalizePathAsync(resolvePath(rawSkillsDir));
					return !pathsEqual(skillsDir, userGlobalSkillsDir) && (await pathExists(skillsDir));
				})();
				const results = await Promise.all([...contextChecks, skillsCheck]);
				return results.some(Boolean);
			}),
		),
	]);
	return hasConfigResources || hasRootAgentResources || ancestorContextAndSkills.some(Boolean);
}

async function hasTrustRequiringConfigResourcesCanonicalAsync(projectCwd: string): Promise<boolean> {
	const results = await Promise.all(
		CONFIG_DIR_NAMES.map(async (configDirName) => {
			const configDir = join(projectCwd, configDirName);
			if (!(await isDirectoryAsync(configDir))) return false;
			const checks = await Promise.all(
				TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES.map((entry) => pathExists(join(configDir, entry))),
			);
			return checks.some(Boolean);
		}),
	);
	return results.some(Boolean);
}

async function hasTrustRequiringConfigResourcesAsync(cwd: string): Promise<boolean> {
	return hasTrustRequiringConfigResourcesCanonicalAsync(await canonicalizePathAsync(resolvePath(cwd)));
}

async function isDirectoryAsync(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

async function hasNearestProjectRootAgentResourcesCanonicalAsync(
	ancestors: readonly string[],
	homeDir: string,
): Promise<boolean> {
	const ancestorMarkers = await Promise.all(
		ancestors.map(async (dir) => {
			const configDirs = CONFIG_DIR_NAMES.map((configDirName) => join(dir, configDirName));
			const legacyAgentsDir = join(dir, ".agents");
			const [configDirExists, hasLegacyAgentsDir] = await Promise.all([
				Promise.all(configDirs.map(isDirectoryAsync)),
				isDirectoryAsync(legacyAgentsDir),
			]);
			return { dir, configDirs, configDirExists, hasLegacyAgentsDir };
		}),
	);
	const nearest = ancestorMarkers.find((entry) => entry.hasLegacyAgentsDir || entry.configDirExists.some(Boolean));
	if (!nearest || pathsEqual(nearest.dir, homeDir)) return false;
	if (nearest.hasLegacyAgentsDir) return true;
	const checks = await Promise.all(
		nearest.configDirs
			.filter((_, index) => nearest.configDirExists[index])
			.map(async (configDir) => {
				const [hasAgents, hasSettings] = await Promise.all([
					pathExists(join(configDir, "agents")),
					pathExists(join(configDir, "settings.json")),
				]);
				return hasAgents || hasSettings;
			}),
	);
	return checks.some(Boolean);
}

async function hasNearestProjectRootAgentResourcesAsync(cwd: string): Promise<boolean> {
	const [canonicalCwd, homeDir] = await Promise.all([
		canonicalizePathAsync(resolvePath(cwd)),
		canonicalizePathAsync(resolvePath(getHomeDir())),
	]);
	return hasNearestProjectRootAgentResourcesCanonicalAsync(collectAncestorDirs(canonicalCwd), homeDir);
}

async function someAsync<T>(items: readonly T[], test: (item: T) => Promise<boolean>): Promise<boolean> {
	for (const item of items) {
		if (await test(item)) return true;
	}
	return false;
}

export class ProjectTrustStore {
	private trustPath: string;

	constructor(agentDir: string) {
		this.trustPath = join(resolvePath(agentDir), "trust.json");
	}

	get(cwd: string): ProjectTrustDecision {
		return this.getEntry(cwd)?.decision ?? null;
	}

	getEntry(cwd: string): ProjectTrustStoreEntry | null {
		return findNearestTrustEntry(readTrustFileForRead(this.trustPath), cwd);
	}

	async getAsync(cwd: string): Promise<ProjectTrustDecision> {
		return (await this.getEntryAsync(cwd))?.decision ?? null;
	}

	async getEntryAsync(cwd: string): Promise<ProjectTrustStoreEntry | null> {
		return findNearestTrustEntryAsync(await readTrustFileForReadAsync(this.trustPath), cwd);
	}

	set(cwd: string, decision: ProjectTrustDecision): void {
		this.setMany([{ path: cwd, decision }]);
	}

	async setAsync(cwd: string, decision: ProjectTrustDecision): Promise<void> {
		await this.setManyAsync([{ path: cwd, decision }]);
	}

	setMany(decisions: ProjectTrustUpdate[]): void {
		const normalized = decisions.map(({ path, decision }) => ({ path: normalizeCwd(path), decision }));
		withTrustFileLock(this.trustPath, () => {
			writeTrustFile(this.trustPath, applyTrustUpdates(readTrustFileForWrite(this.trustPath), normalized));
		});
	}

	async setManyAsync(decisions: ProjectTrustUpdate[]): Promise<void> {
		const normalized = await Promise.all(
			decisions.map(async ({ path, decision }) => ({ path: await normalizeCwdAsync(path), decision })),
		);
		await withTrustFileLockAsync(this.trustPath, async () => {
			const data = await readTrustFileForWriteAsync(this.trustPath);
			await writeTrustFileAsync(this.trustPath, applyTrustUpdates(data, normalized));
		});
	}
}

function applyTrustUpdates(data: TrustFile, decisions: ProjectTrustUpdate[]): TrustFile {
	for (const { path: key, decision } of decisions) {
		for (const existingKey of findTrustFileKeys(data, key)) {
			delete data[existingKey];
		}
		if (decision !== null) {
			data[key] = decision;
		}
	}
	return data;
}
