import { randomBytes } from "node:crypto";
import { type BigIntStats, constants as fsConstants } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ENV_TELEMETRY, getEnvValue, VERSION_ADOPTION_ENDPOINT } from "../config.js";
import { parseJsonFileContent } from "../utils/json.ts";
import { createModuleRequire } from "../utils/module-require.js";
import { getPiUserAgent } from "../utils/pi-user-agent.ts";
import { isDevVersion } from "../utils/version-check.ts";
import { isOfflineModeEnabled } from "./package-manager-env.ts";
import { renameReplacingAsync } from "./rename-retry.ts";
import type { SettingsManager } from "./settings-manager.ts";
import { settingsInternals } from "./settings-manager-internals.ts";
import { globalSettingsDirectoryOf } from "./settings-storage.ts";
import type { Settings } from "./settings-types.ts";
import { type BoundDirectory, bindDirectory, isSameDirectory } from "./snapshot-storage/bound-directory.js";
import { assertPrivateStateFolder, ensurePrivateStateFolder, isPrivateRegularFile } from "./snapshots/private-state.js";

const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60 * 60 * 1000;
const DEFAULT_SERVER_ERROR_BACKOFF_MS = 15 * 60 * 1000;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;
const ADOPTION_PING_TIMEOUT_MS = 5_000;
const MAX_STATE_FILE_BYTES = 4096;
const MAX_SETTINGS_READ_BYTES = 1024 * 1024;
const MAX_REPORTED_VERSIONS = 64;
const MAX_VERSION_LENGTH = 64;
const MAX_RAW_VERSION_LENGTH = 256;
const DIGIT_CHARS = "0123456789";
const SEMVER_IDENT_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-";
const MAX_TRACKED_AGENT_DIRS = 256;
const MAX_BACKOFF_FAILURES = 16;
const STATE_LOCK_WAIT_MS = 2_000;
const STATE_FILE_NAME = "version-adoption-state.json";
const STATE_LOCK_NAME = "version-adoption-state.lock";

interface BackoffRecord {
	readonly recordedAtMs: number;
	readonly backoffUntilMs: number;
	readonly failures: number;
}

interface PersistedTelemetryState {
	readonly reportedVersions: readonly string[];
	readonly backoff?: BackoffRecord;
}

interface ManagerTelemetryState {
	readonly attemptedVersions: Set<string>;
	backoff?: BackoffRecord;
}

interface DirIdentity {
	readonly path: string;
	readonly dev: bigint;
	readonly ino: bigint;
	readonly birthtimeNs: bigint;
}

interface TrustedCacheDirectory {
	readonly path: string;
	readonly agentDirPath: string;
	readonly bound: BoundDirectory;
	readonly agentIdentity: DirIdentity;
	readonly cacheBirthtimeNs: bigint;
	isStillBound(): Promise<boolean>;
	release(): Promise<void>;
}

interface NativeAdvisoryLock {
	release(): void;
}

interface NativeAdvisoryLocker {
	tryAdvisoryLockAsync(path: string, waitMs: number): Promise<NativeAdvisoryLock | null>;
}

type PersistedStateReadResult =
	| { readonly status: "ok"; readonly state: PersistedTelemetryState }
	| { readonly status: "missing" }
	| { readonly status: "corrupt-regular" }
	| { readonly status: "untrusted" };

const managerStates = new WeakMap<object, ManagerTelemetryState>();
const agentDirAttemptedVersions = new Map<string, Set<string>>();
const agentDirQueues = new Map<string, Promise<void>>();
let nativeLocker: NativeAdvisoryLocker | null | undefined;

function getNativeLocker(): NativeAdvisoryLocker | null {
	if (nativeLocker !== undefined) return nativeLocker;
	try {
		const binding = createModuleRequire(import.meta.url)("@bastani/atomic-natives") as Partial<NativeAdvisoryLocker>;
		nativeLocker =
			typeof binding.tryAdvisoryLockAsync === "function"
				? { tryAdvisoryLockAsync: (path, waitMs) => binding.tryAdvisoryLockAsync!(path, waitMs) }
				: null;
	} catch {
		nativeLocker = null;
	}
	return nativeLocker;
}

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

export function isInstallTelemetryEnabled(
	settingsManager: SettingsManager,
	telemetryEnv: string | undefined = getEnvValue(ENV_TELEMETRY),
	settingValue: boolean = settingsManager.getEnableInstallTelemetry(),
): boolean {
	return telemetryEnv !== undefined ? isTruthyEnvFlag(telemetryEnv) : settingValue;
}

function getManagerState(settingsManager: object): ManagerTelemetryState {
	let state = managerStates.get(settingsManager);
	if (!state) {
		state = { attemptedVersions: new Set<string>() };
		managerStates.set(settingsManager, state);
	}
	return state;
}

function getAttemptedVersions(settingsManager: object, agentDir: string | undefined): Set<string> {
	if (agentDir === undefined) return getManagerState(settingsManager).attemptedVersions;
	let attempted = agentDirAttemptedVersions.get(agentDir);
	if (!attempted) {
		if (agentDirAttemptedVersions.size >= MAX_TRACKED_AGENT_DIRS) {
			const oldestKey = agentDirAttemptedVersions.keys().next().value;
			if (oldestKey !== undefined) agentDirAttemptedVersions.delete(oldestKey);
		}
		attempted = new Set<string>();
		agentDirAttemptedVersions.set(agentDir, attempted);
	}
	return attempted;
}

function recordAttemptedVersion(attempted: Set<string>, version: string): void {
	if (attempted.size >= MAX_REPORTED_VERSIONS) {
		const oldest = attempted.values().next().value;
		if (oldest !== undefined) attempted.delete(oldest);
	}
	attempted.add(version);
}

function appendReportedVersion(existing: readonly string[], version: string): string[] {
	const next = existing.filter((entry) => entry !== version);
	next.push(version);
	if (next.length > MAX_REPORTED_VERSIONS) {
		return next.slice(next.length - MAX_REPORTED_VERSIONS);
	}
	return next;
}

function fileSettingsAgentDir(settingsManager: SettingsManager): string | undefined {
	return globalSettingsDirectoryOf(settingsInternals(settingsManager).storage);
}

function withAgentDirQueue<T>(agentDir: string, task: () => Promise<T>): Promise<T> {
	const previous = agentDirQueues.get(agentDir) ?? Promise.resolve();
	const run = previous.then(task, task);
	const tail = run.then(
		() => undefined,
		() => undefined,
	);
	agentDirQueues.set(agentDir, tail);
	void tail.finally(() => {
		if (agentDirQueues.get(agentDir) === tail) {
			agentDirQueues.delete(agentDir);
		}
	});
	return run;
}

function sameFileIdentity(left: { dev: bigint; ino: bigint }, right: { dev: bigint; ino: bigint }): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}

function isSameBackoff(left: BackoffRecord | undefined, right: BackoffRecord | undefined): boolean {
	if (left === undefined || right === undefined) return left === right;
	return (
		left.recordedAtMs === right.recordedAtMs &&
		left.backoffUntilMs === right.backoffUntilMs &&
		left.failures === right.failures
	);
}

function isValidBackoffRecord(value: unknown): value is BackoffRecord {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	return (
		typeof candidate.recordedAtMs === "number" &&
		Number.isFinite(candidate.recordedAtMs) &&
		typeof candidate.backoffUntilMs === "number" &&
		Number.isFinite(candidate.backoffUntilMs) &&
		typeof candidate.failures === "number" &&
		Number.isInteger(candidate.failures) &&
		candidate.failures >= 1 &&
		candidate.failures <= MAX_BACKOFF_FAILURES &&
		candidate.backoffUntilMs > candidate.recordedAtMs &&
		candidate.backoffUntilMs - candidate.recordedAtMs <= MAX_BACKOFF_MS
	);
}

function parsePersistedState(value: unknown): PersistedTelemetryState | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const candidate = value as Record<string, unknown>;
	if (candidate.reportedVersions !== undefined) {
		if (!Array.isArray(candidate.reportedVersions)) return undefined;
		const seen = new Set<string>();
		const reportedVersions: string[] = [];
		for (const item of candidate.reportedVersions) {
			if (typeof item !== "string") return undefined;
			const trimmed = item.trim();
			if (!trimmed || trimmed.length > MAX_VERSION_LENGTH) return undefined;
			if (!seen.has(trimmed)) {
				seen.add(trimmed);
				reportedVersions.push(trimmed);
			}
		}
		if (reportedVersions.length > MAX_REPORTED_VERSIONS) return undefined;
		if (candidate.backoff !== undefined && !isValidBackoffRecord(candidate.backoff)) return undefined;
		return candidate.backoff !== undefined ? { reportedVersions, backoff: candidate.backoff } : { reportedVersions };
	}
	if (isValidBackoffRecord(candidate)) {
		return { reportedVersions: [], backoff: candidate };
	}
	return undefined;
}

function isBackoffActive(record: BackoffRecord | undefined, nowMs: number): boolean {
	if (!record) return false;
	if (!Number.isFinite(record.recordedAtMs) || !Number.isFinite(record.backoffUntilMs)) return false;
	if (nowMs < record.recordedAtMs) return false;
	if (nowMs >= record.backoffUntilMs) return false;
	return record.backoffUntilMs - nowMs <= MAX_BACKOFF_MS;
}

function shouldKeepBackoffAfterSuccess(
	current: BackoffRecord | undefined,
	observed: BackoffRecord | undefined,
	admittedAtMs: number,
	settledAtMs: number,
): boolean {
	if (!current) return false;
	if (observed !== undefined && isSameBackoff(current, observed)) return false;
	return isBackoffActive(current, settledAtMs) || current.recordedAtMs > admittedAtMs;
}

function mergeBackoffRecords(
	current: BackoffRecord | undefined,
	incoming: BackoffRecord,
	nowMs: number,
): BackoffRecord {
	if (!current || !isBackoffActive(current, nowMs)) return incoming;
	if (current.backoffUntilMs > incoming.backoffUntilMs) {
		return {
			recordedAtMs: current.recordedAtMs,
			backoffUntilMs: current.backoffUntilMs,
			failures: Math.min(Math.max(current.failures, incoming.failures), MAX_BACKOFF_FAILURES),
		};
	}
	return {
		recordedAtMs: incoming.recordedAtMs,
		backoffUntilMs: incoming.backoffUntilMs,
		failures: Math.min(Math.max(current.failures, incoming.failures), MAX_BACKOFF_FAILURES),
	};
}

function carryForwardFailureCount(record: BackoffRecord | undefined, nowMs: number): number {
	if (!record) return 0;
	if (nowMs < record.recordedAtMs) return 0;
	if (nowMs - record.backoffUntilMs > MAX_BACKOFF_MS) return 0;
	return Math.min(Math.max(0, record.failures), MAX_BACKOFF_FAILURES);
}

function parseRetryAfterMs(headerValue: string | null | undefined, nowMs: number): number | undefined {
	if (!headerValue) return undefined;
	const trimmed = headerValue.trim();
	if (!trimmed) return undefined;
	if (/^\d+$/.test(trimmed)) {
		const seconds = Number(trimmed);
		if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
		return Math.min(Math.max(seconds * 1_000, MIN_RETRY_AFTER_MS), MAX_BACKOFF_MS);
	}
	if (!/[A-Za-z]/.test(trimmed)) return undefined;
	const parsedDateMs = Date.parse(trimmed);
	if (!Number.isFinite(parsedDateMs) || parsedDateMs <= nowMs) return undefined;
	return Math.min(Math.max(parsedDateMs - nowMs, MIN_RETRY_AFTER_MS), MAX_BACKOFF_MS);
}

function computeBackoffDelayMs(
	status: number,
	retryAfterHeader: string | null | undefined,
	failures: number,
	nowMs: number,
): number {
	const fromHeader = parseRetryAfterMs(retryAfterHeader, nowMs);
	if (fromHeader !== undefined) return fromHeader;
	const base = status === 429 ? DEFAULT_RATE_LIMIT_BACKOFF_MS : DEFAULT_SERVER_ERROR_BACKOFF_MS;
	const shift = Math.min(Math.max(0, failures - 1), 10);
	return Math.min(base * 2 ** shift, MAX_BACKOFF_MS);
}

function posixNoFollowFlag(): number {
	return process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
}

function posixNonBlockFlag(): number {
	return process.platform !== "win32" && typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
}

function errnoCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? String((error as NodeJS.ErrnoException).code)
		: undefined;
}

async function openTrustedCacheDirectory(agentDir: string): Promise<TrustedCacheDirectory | undefined> {
	const resolvedAgentDir = resolve(agentDir);
	const cacheDir = join(resolvedAgentDir, "cache");
	try {
		await ensurePrivateStateFolder(cacheDir);
		if (!(await assertPrivateStateFolder(resolvedAgentDir))) return undefined;
	} catch {
		return undefined;
	}

	let agentStat: BigIntStats;
	let bound: BoundDirectory | undefined;
	try {
		agentStat = await lstat(resolvedAgentDir, { bigint: true });
		if (agentStat.isSymbolicLink() || !agentStat.isDirectory()) return undefined;
		bound = await bindDirectory(cacheDir);
	} catch {
		return undefined;
	}
	if (!bound) return undefined;

	let cacheStat: BigIntStats;
	try {
		cacheStat = await lstat(bound.path, { bigint: true });
		if (!isSameDirectory(bound, cacheStat)) {
			await bound.release();
			return undefined;
		}
		if (!(await assertPrivateStateFolder(bound.path))) {
			await bound.release();
			return undefined;
		}
	} catch {
		await bound.release();
		return undefined;
	}

	const pinnedAgent: DirIdentity = {
		path: resolvedAgentDir,
		dev: agentStat.dev,
		ino: agentStat.ino,
		birthtimeNs: agentStat.birthtimeNs,
	};
	const cacheBirthtimeNs = cacheStat.birthtimeNs;
	const activeBound = bound;

	return {
		path: activeBound.path,
		agentDirPath: resolvedAgentDir,
		bound: activeBound,
		agentIdentity: pinnedAgent,
		cacheBirthtimeNs,
		async isStillBound(): Promise<boolean> {
			try {
				const [agentNow, cacheNow] = await Promise.all([
					lstat(pinnedAgent.path, { bigint: true }),
					lstat(activeBound.path, { bigint: true }),
				]);
				if (
					agentNow.isSymbolicLink() ||
					!agentNow.isDirectory() ||
					!sameFileIdentity(pinnedAgent, agentNow) ||
					agentNow.birthtimeNs !== pinnedAgent.birthtimeNs
				) {
					return false;
				}
				return isSameDirectory(activeBound, cacheNow) && cacheNow.birthtimeNs === cacheBirthtimeNs;
			} catch {
				return false;
			}
		},
		release(): Promise<void> {
			return activeBound.release();
		},
	};
}

async function withBoundStateLock<T>(trusted: TrustedCacheDirectory, task: () => Promise<T>): Promise<T | undefined> {
	const locker = getNativeLocker();
	let lock: NativeAdvisoryLock | null = null;
	if (locker) {
		const lockPath = join(trusted.path, STATE_LOCK_NAME);
		try {
			const existing = await lstat(lockPath, { bigint: true });
			if (existing.isSymbolicLink() || !existing.isFile() || !(await isPrivateRegularFile(lockPath, existing))) {
				return undefined;
			}
		} catch (error) {
			if (errnoCode(error) !== "ENOENT") return undefined;
		}
		if (!(await trusted.isStillBound())) return undefined;
		try {
			lock = await locker.tryAdvisoryLockAsync(lockPath, STATE_LOCK_WAIT_MS);
		} catch {
			return undefined;
		}
		if (!lock) return undefined;
	}
	try {
		if (!(await trusted.isStillBound())) return undefined;
		return await task();
	} finally {
		try {
			lock?.release();
		} catch {}
	}
}

async function readBoundRegularFile(
	trusted: TrustedCacheDirectory,
	filePath: string,
	maxBytes: number,
): Promise<
	| { readonly status: "ok"; readonly text: string }
	| { readonly status: "missing" }
	| { readonly status: "oversized-regular" }
	| { readonly status: "untrusted" }
> {
	const noFollow = posixNoFollowFlag();
	if (noFollow === 0) {
		try {
			const preStat = await lstat(filePath, { bigint: true });
			if (preStat.isSymbolicLink() || !preStat.isFile()) return { status: "untrusted" };
		} catch (error) {
			return errnoCode(error) === "ENOENT" ? { status: "missing" } : { status: "untrusted" };
		}
	}
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(filePath, fsConstants.O_RDONLY | noFollow | posixNonBlockFlag());
	} catch (error) {
		return errnoCode(error) === "ENOENT" ? { status: "missing" } : { status: "untrusted" };
	}
	try {
		const [handleStat, pathStat, stillBound] = await Promise.all([
			handle.stat({ bigint: true }),
			lstat(filePath, { bigint: true }),
			trusted.isStillBound(),
		]);
		if (
			!stillBound ||
			pathStat.isSymbolicLink() ||
			!pathStat.isFile() ||
			!handleStat.isFile() ||
			!sameFileIdentity(pathStat, handleStat)
		) {
			return { status: "untrusted" };
		}
		if (!(await isPrivateRegularFile(filePath, handleStat))) {
			return { status: "untrusted" };
		}
		const [postAclStat, stillBoundAfterAcl] = await Promise.all([
			lstat(filePath, { bigint: true }),
			trusted.isStillBound(),
		]);
		if (
			!stillBoundAfterAcl ||
			postAclStat.isSymbolicLink() ||
			!postAclStat.isFile() ||
			!sameFileIdentity(postAclStat, handleStat)
		) {
			return { status: "untrusted" };
		}
		if (handleStat.size <= 0n || handleStat.size > BigInt(maxBytes)) {
			return { status: "oversized-regular" };
		}
		const buffer = Buffer.alloc(maxBytes + 1);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		const [afterStat, stillBoundAfter] = await Promise.all([
			lstat(filePath, { bigint: true }),
			trusted.isStillBound(),
		]);
		if (
			!stillBoundAfter ||
			afterStat.isSymbolicLink() ||
			!afterStat.isFile() ||
			!sameFileIdentity(afterStat, handleStat)
		) {
			return { status: "untrusted" };
		}
		if (bytesRead <= 0 || bytesRead > maxBytes) {
			return { status: "oversized-regular" };
		}
		return { status: "ok", text: buffer.subarray(0, bytesRead).toString("utf8") };
	} catch {
		return { status: "untrusted" };
	} finally {
		await handle.close().catch(() => undefined);
	}
}

async function readPersistedState(trusted: TrustedCacheDirectory): Promise<PersistedStateReadResult> {
	const filePath = join(trusted.path, STATE_FILE_NAME);
	const raw = await readBoundRegularFile(trusted, filePath, MAX_STATE_FILE_BYTES);
	if (raw.status === "missing") return { status: "missing" };
	if (raw.status === "untrusted") return { status: "untrusted" };
	if (raw.status === "oversized-regular") return { status: "corrupt-regular" };
	try {
		const parsed: unknown = JSON.parse(raw.text);
		const state = parsePersistedState(parsed);
		return state ? { status: "ok", state } : { status: "corrupt-regular" };
	} catch {
		return { status: "corrupt-regular" };
	}
}

async function writePersistedState(trusted: TrustedCacheDirectory, state: PersistedTelemetryState): Promise<boolean> {
	const targetPath = join(trusted.path, STATE_FILE_NAME);
	try {
		const targetStat = await lstat(targetPath, { bigint: true });
		if (
			targetStat.isSymbolicLink() ||
			!targetStat.isFile() ||
			!(await isPrivateRegularFile(targetPath, targetStat))
		) {
			return false;
		}
	} catch (error) {
		if (errnoCode(error) !== "ENOENT") return false;
	}
	if (!(await trusted.isStillBound())) return false;

	const tempPath = join(trusted.path, `${STATE_FILE_NAME}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	let tempIdentity: { dev: bigint; ino: bigint } | undefined;
	try {
		handle = await open(
			tempPath,
			fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | posixNoFollowFlag(),
			0o600,
		);
		const [handleStat, pathStat, stillBound] = await Promise.all([
			handle.stat({ bigint: true }),
			lstat(tempPath, { bigint: true }),
			trusted.isStillBound(),
		]);
		if (
			!stillBound ||
			pathStat.isSymbolicLink() ||
			!pathStat.isFile() ||
			!handleStat.isFile() ||
			!sameFileIdentity(pathStat, handleStat)
		) {
			return false;
		}
		tempIdentity = { dev: handleStat.dev, ino: handleStat.ino };
		if (process.platform !== "win32") {
			await handle.chmod(0o600);
		}
		const finalHandleStat = await handle.stat({ bigint: true });
		if (!(await isPrivateRegularFile(tempPath, finalHandleStat))) {
			return false;
		}
		const payload = JSON.stringify(state);
		if (Buffer.byteLength(payload, "utf8") > MAX_STATE_FILE_BYTES) {
			return false;
		}
		await handle.writeFile(payload, "utf8");
		await handle.close();
		handle = undefined;

		const [tempAfter, stillBoundBeforeRename] = await Promise.all([
			lstat(tempPath, { bigint: true }),
			trusted.isStillBound(),
		]);
		if (
			!stillBoundBeforeRename ||
			tempAfter.isSymbolicLink() ||
			!tempAfter.isFile() ||
			!sameFileIdentity(tempAfter, tempIdentity)
		) {
			return false;
		}
		try {
			const targetBeforeRename = await lstat(targetPath, { bigint: true });
			if (
				targetBeforeRename.isSymbolicLink() ||
				!targetBeforeRename.isFile() ||
				!(await isPrivateRegularFile(targetPath, targetBeforeRename))
			) {
				return false;
			}
		} catch (error) {
			if (errnoCode(error) !== "ENOENT") return false;
		}

		await renameReplacingAsync(tempPath, targetPath);
		tempIdentity = undefined;
		return true;
	} catch {
		return false;
	} finally {
		await handle?.close().catch(() => undefined);
		if (tempIdentity !== undefined && (await trusted.isStillBound())) {
			try {
				const currentTemp = await lstat(tempPath, { bigint: true });
				if (!currentTemp.isSymbolicLink() && currentTemp.isFile() && sameFileIdentity(currentTemp, tempIdentity)) {
					await unlink(tempPath).catch(() => undefined);
				}
			} catch {}
		}
	}
}

/** Whether the global settings file on disk, with the manager's runtime overrides, still allows install telemetry. */
async function readTrustedSettingsConsent(
	trusted: TrustedCacheDirectory,
	settingsManager: SettingsManager,
): Promise<boolean> {
	const settingsPath = join(trusted.agentDirPath, "settings.json");
	const raw = await readBoundRegularFile(trusted, settingsPath, MAX_SETTINGS_READ_BYTES);
	if (raw.status === "missing") return settingsInternals(settingsManager).installTelemetryWithGlobalFile({});
	if (raw.status !== "ok") return false;
	try {
		const parsed = parseJsonFileContent(raw.text);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
		return settingsInternals(settingsManager).installTelemetryWithGlobalFile(parsed as Settings);
	} catch {
		return false;
	}
}

async function resolveFileBackedConsent(
	trusted: TrustedCacheDirectory,
	settingsManager: SettingsManager,
): Promise<{ readonly allowed: boolean; readonly settingAllowed: boolean; readonly diskVerified: boolean }> {
	if (isOfflineModeEnabled()) return { allowed: false, settingAllowed: false, diskVerified: false };
	const envTelemetry = getEnvValue(ENV_TELEMETRY);
	if (envTelemetry !== undefined) {
		return {
			allowed: isTruthyEnvFlag(envTelemetry),
			settingAllowed: settingsManager.getEnableInstallTelemetry(),
			diskVerified: false,
		};
	}
	if (!settingsManager.getEnableInstallTelemetry()) {
		return { allowed: false, settingAllowed: false, diskVerified: false };
	}
	if (!(await readTrustedSettingsConsent(trusted, settingsManager))) {
		return { allowed: false, settingAllowed: false, diskVerified: false };
	}
	if (isOfflineModeEnabled()) {
		return { allowed: false, settingAllowed: false, diskVerified: false };
	}
	const latestEnv = getEnvValue(ENV_TELEMETRY);
	if (latestEnv !== undefined) {
		return {
			allowed: isTruthyEnvFlag(latestEnv),
			settingAllowed: settingsManager.getEnableInstallTelemetry(),
			diskVerified: true,
		};
	}
	const settingAllowed = settingsManager.getEnableInstallTelemetry();
	return { allowed: settingAllowed, settingAllowed, diskVerified: true };
}

async function updatePersistedBackoff(
	agentDir: string,
	version: string,
	update: (existing: PersistedTelemetryState) => PersistedTelemetryState,
): Promise<void> {
	await withAgentDirQueue(agentDir, async () => {
		const trusted = await openTrustedCacheDirectory(agentDir);
		if (!trusted) return;
		try {
			await withBoundStateLock(trusted, async () => {
				const readResult = await readPersistedState(trusted);
				if (readResult.status === "untrusted") return;
				const current: PersistedTelemetryState =
					readResult.status === "ok" ? readResult.state : { reportedVersions: appendReportedVersion([], version) };
				const next = update(current);
				await writePersistedState(trusted, next);
			});
		} finally {
			await trusted.release();
		}
	});
}

function dispatchAdoptionFetch(
	settingsManager: SettingsManager,
	version: string,
	state: ManagerTelemetryState,
	agentDir: string | undefined,
	priorFailures: number,
	settingAllowed: boolean,
	admittedAtMs: number,
	observedBackoff: BackoffRecord | undefined,
	diskVerified: boolean,
): void {
	if (isOfflineModeEnabled()) return;
	const envTelemetry = getEnvValue(ENV_TELEMETRY);
	if (envTelemetry !== undefined) {
		if (!isTruthyEnvFlag(envTelemetry)) return;
	} else if (!diskVerified || !settingAllowed || !settingsManager.getEnableInstallTelemetry()) {
		return;
	}

	void fetch(`${VERSION_ADOPTION_ENDPOINT}?version=${encodeURIComponent(version)}`, {
		headers: {
			"User-Agent": getPiUserAgent(version),
		},
		signal: AbortSignal.timeout(ADOPTION_PING_TIMEOUT_MS),
	})
		.then(async (response) => {
			try {
				await response?.body?.cancel?.();
			} catch {}
			const status = response?.status;
			if (typeof status !== "number") return;
			const settledAt = Date.now();
			if (status === 429 || status >= 500) {
				const nextFailures = Math.min(priorFailures + 1, MAX_BACKOFF_FAILURES);
				const delayMs = computeBackoffDelayMs(
					status,
					response.headers?.get?.("retry-after") ?? null,
					nextFailures,
					settledAt,
				);
				const record: BackoffRecord = {
					recordedAtMs: settledAt,
					backoffUntilMs: settledAt + delayMs,
					failures: nextFailures,
				};
				state.backoff = mergeBackoffRecords(state.backoff, record, settledAt);
				if (agentDir !== undefined) {
					await updatePersistedBackoff(agentDir, version, (current) => ({
						reportedVersions: appendReportedVersion(current.reportedVersions, version),
						backoff: mergeBackoffRecords(current.backoff, record, settledAt),
					}));
				}
				return;
			}
			if (status >= 200 && status < 300) {
				if (!shouldKeepBackoffAfterSuccess(state.backoff, observedBackoff, admittedAtMs, settledAt)) {
					state.backoff = undefined;
				}
				if (agentDir !== undefined) {
					await updatePersistedBackoff(agentDir, version, (current) =>
						shouldKeepBackoffAfterSuccess(current.backoff, observedBackoff, admittedAtMs, settledAt)
							? {
									reportedVersions: appendReportedVersion(current.reportedVersions, version),
									backoff: current.backoff,
								}
							: {
									reportedVersions: appendReportedVersion(current.reportedVersions, version),
								},
					);
				}
			}
		})
		.catch(() => undefined);
}

async function dispatchFileBackedAdoptionPing(
	settingsManager: SettingsManager,
	version: string,
	state: ManagerTelemetryState,
	agentDir: string,
): Promise<void> {
	await withAgentDirQueue(agentDir, async () => {
		const trusted = await openTrustedCacheDirectory(agentDir);
		if (!trusted) return;
		try {
			await withBoundStateLock(trusted, async () => {
				const initialConsent = await resolveFileBackedConsent(trusted, settingsManager);
				if (!initialConsent.allowed) return;

				const readResult = await readPersistedState(trusted);
				if (readResult.status === "untrusted") return;
				const current: PersistedTelemetryState =
					readResult.status === "ok" ? readResult.state : { reportedVersions: [] };

				if (current.reportedVersions.includes(version)) {
					return;
				}

				const admittedAtMs = Date.now();
				if (current.backoff && isBackoffActive(current.backoff, admittedAtMs)) {
					state.backoff = current.backoff;
					return;
				}
				if (isBackoffActive(state.backoff, admittedAtMs)) {
					return;
				}

				const observedBackoff = current.backoff ?? state.backoff;
				const priorFailures = Math.max(
					carryForwardFailureCount(current.backoff, admittedAtMs),
					carryForwardFailureCount(state.backoff, admittedAtMs),
				);
				if (priorFailures === 0) {
					state.backoff = undefined;
				}

				const nextState: PersistedTelemetryState =
					current.backoff !== undefined
						? {
								reportedVersions: appendReportedVersion(current.reportedVersions, version),
								backoff: current.backoff,
							}
						: {
								reportedVersions: appendReportedVersion(current.reportedVersions, version),
							};
				const persisted = await writePersistedState(trusted, nextState);
				if (!persisted) return;

				// Final consent check and synchronous fetch start inside the same continuation before
				// awaiting lock/directory release so no awaited step separates consent from the request.
				const finalConsent = await resolveFileBackedConsent(trusted, settingsManager);
				if (!finalConsent.allowed) return;

				dispatchAdoptionFetch(
					settingsManager,
					version,
					state,
					agentDir,
					priorFailures,
					finalConsent.settingAllowed,
					admittedAtMs,
					observedBackoff,
					finalConsent.diskVerified,
				);
			});
		} finally {
			await trusted.release();
		}
	});
}

function canonicalizeNumericSegment(input: string, start: number, end: number): string | undefined {
	if (start >= end) return undefined;
	if (end - start > 1 && input.charAt(start) === "0") return undefined;
	let out = "";
	for (let i = start; i < end; i += 1) {
		const idx = DIGIT_CHARS.indexOf(input.charAt(i));
		if (idx < 0) return undefined;
		out += DIGIT_CHARS.charAt(idx);
	}
	return out;
}

function canonicalizeDotIdentifiers(
	input: string,
	start: number,
	end: number,
	rejectLeadingZeroNumeric: boolean,
): string | undefined {
	if (start >= end) return undefined;
	let out = "";
	let segStart = start;
	for (let i = start; i <= end; i += 1) {
		if (i < end && input.charAt(i) !== ".") continue;
		if (i === segStart) return undefined;
		let allDigits = true;
		let segment = "";
		for (let j = segStart; j < i; j += 1) {
			const idx = SEMVER_IDENT_CHARS.indexOf(input.charAt(j));
			if (idx < 0) return undefined;
			if (idx >= 10) allDigits = false;
			segment += SEMVER_IDENT_CHARS.charAt(idx);
		}
		if (rejectLeadingZeroNumeric && allDigits && i - segStart > 1 && segment.charAt(0) === "0") {
			return undefined;
		}
		if (out.length > 0) out += ".";
		out += segment;
		segStart = i + 1;
	}
	return out;
}

function parseAdoptionVersion(raw: string): string | undefined {
	if (typeof raw !== "string" || raw.length > MAX_RAW_VERSION_LENGTH) return undefined;
	for (let i = 0; i < raw.length; i += 1) {
		const code = raw.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return undefined;
	}
	let start = 0;
	let end = raw.length;
	while (start < end && raw.charAt(start) === " ") start += 1;
	while (end > start && raw.charAt(end - 1) === " ") end -= 1;
	const length = end - start;
	if (length === 0 || length > MAX_VERSION_LENGTH) return undefined;

	let plusIdx = -1;
	for (let i = start; i < end; i += 1) {
		if (raw.charAt(i) === "+") {
			plusIdx = i;
			break;
		}
	}
	const beforePlusEnd = plusIdx >= 0 ? plusIdx : end;

	let dashIdx = -1;
	for (let i = start; i < beforePlusEnd; i += 1) {
		if (raw.charAt(i) === "-") {
			dashIdx = i;
			break;
		}
	}
	const coreEnd = dashIdx >= 0 ? dashIdx : beforePlusEnd;

	let dot1 = -1;
	let dot2 = -1;
	for (let i = start; i < coreEnd; i += 1) {
		if (raw.charAt(i) === ".") {
			if (dot1 < 0) dot1 = i;
			else if (dot2 < 0) dot2 = i;
			else return undefined;
		}
	}
	if (dot1 < 0 || dot2 < 0) return undefined;

	const major = canonicalizeNumericSegment(raw, start, dot1);
	const minor = canonicalizeNumericSegment(raw, dot1 + 1, dot2);
	const patch = canonicalizeNumericSegment(raw, dot2 + 1, coreEnd);
	if (!major || !minor || !patch) return undefined;

	let canonical = `${major}.${minor}.${patch}`;
	if (dashIdx >= 0) {
		const prerelease = canonicalizeDotIdentifiers(raw, dashIdx + 1, beforePlusEnd, true);
		if (!prerelease) return undefined;
		canonical += `-${prerelease}`;
	}
	if (plusIdx >= 0) {
		const build = canonicalizeDotIdentifiers(raw, plusIdx + 1, end, false);
		if (!build) return undefined;
		canonical += `+${build}`;
	}
	return canonical;
}

export function sendVersionAdoptionPing(settingsManager: SettingsManager, version: string): void {
	if (isOfflineModeEnabled()) {
		return;
	}

	if (!isInstallTelemetryEnabled(settingsManager)) {
		return;
	}

	const normalizedVersion = parseAdoptionVersion(version);
	if (!normalizedVersion || isDevVersion(normalizedVersion)) {
		return;
	}

	if (settingsManager.getGlobalSettingsLoadError?.()) {
		return;
	}

	const agentDir = fileSettingsAgentDir(settingsManager);
	const state = getManagerState(settingsManager);
	const attemptedVersions = getAttemptedVersions(settingsManager, agentDir);
	if (attemptedVersions.has(normalizedVersion)) {
		return;
	}

	const admittedAtMs = Date.now();
	if (isBackoffActive(state.backoff, admittedAtMs)) {
		return;
	}

	recordAttemptedVersion(attemptedVersions, normalizedVersion);

	if (agentDir === undefined) {
		const observedBackoff = state.backoff;
		const priorFailures = carryForwardFailureCount(state.backoff, admittedAtMs);
		if (priorFailures === 0) {
			state.backoff = undefined;
		}
		dispatchAdoptionFetch(
			settingsManager,
			normalizedVersion,
			state,
			undefined,
			priorFailures,
			settingsManager.getEnableInstallTelemetry(),
			admittedAtMs,
			observedBackoff,
			true,
		);
		return;
	}

	void dispatchFileBackedAdoptionPing(settingsManager, normalizedVersion, state, agentDir);
}
