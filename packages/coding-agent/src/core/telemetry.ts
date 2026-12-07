import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { ENV_TELEMETRY, getEnvValue, VERSION_ADOPTION_ENDPOINT } from "../config.js";
import { getPiUserAgent } from "../utils/pi-user-agent.js";
import { isDevVersion } from "../utils/version-check.ts";
import { isOfflineModeEnabled } from "./package-manager-env.ts";
import { renameReplacingAsync } from "./rename-retry.ts";
import type { SettingsManager } from "./settings-manager.ts";
import { settingsInternals } from "./settings-manager-internals.ts";
import { globalSettingsDirectoryOf } from "./settings-storage.ts";

const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60 * 60 * 1000;
const DEFAULT_SERVER_ERROR_BACKOFF_MS = 15 * 60 * 1000;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;
const ADOPTION_PING_TIMEOUT_MS = 5_000;
const MAX_BACKOFF_FILE_BYTES = 1024;
const MAX_TRACKED_AGENT_DIRS = 256;
const MAX_TRACKED_VERSIONS_PER_INSTALL = 64;
const MAX_BACKOFF_FAILURES = 16;
const BACKOFF_FILE_NAME = "version-adoption-backoff.json";

interface BackoffRecord {
	readonly recordedAtMs: number;
	readonly backoffUntilMs: number;
	readonly failures: number;
}

interface ManagerTelemetryState {
	readonly attemptedVersions: Set<string>;
	backoff?: BackoffRecord;
}

const managerStates = new WeakMap<object, ManagerTelemetryState>();
const agentDirAttemptedVersions = new Map<string, Set<string>>();

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

export function isInstallTelemetryEnabled(
	settingsManager: SettingsManager,
	telemetryEnv: string | undefined = getEnvValue(ENV_TELEMETRY),
): boolean {
	return telemetryEnv !== undefined ? isTruthyEnvFlag(telemetryEnv) : settingsManager.getEnableInstallTelemetry();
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
	if (attempted.size >= MAX_TRACKED_VERSIONS_PER_INSTALL) {
		const oldest = attempted.values().next().value;
		if (oldest !== undefined) attempted.delete(oldest);
	}
	attempted.add(version);
}

function fileSettingsAgentDir(settingsManager: SettingsManager): string | undefined {
	return globalSettingsDirectoryOf(settingsInternals(settingsManager).storage);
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

function isBackoffActive(record: BackoffRecord | undefined, nowMs: number): boolean {
	if (!record) return false;
	if (!Number.isFinite(record.recordedAtMs) || !Number.isFinite(record.backoffUntilMs)) return false;
	if (nowMs < record.recordedAtMs) return false;
	if (nowMs >= record.backoffUntilMs) return false;
	return record.backoffUntilMs - nowMs <= MAX_BACKOFF_MS;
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

function posixDirectoryFlag(): number {
	return process.platform !== "win32" && typeof fsConstants.O_DIRECTORY === "number" ? fsConstants.O_DIRECTORY : 0;
}

async function verifyRealDirectory(dirPath: string): Promise<boolean> {
	const dirFlag = posixDirectoryFlag();
	const noFollow = posixNoFollowFlag();
	if (dirFlag === 0 || noFollow === 0) {
		try {
			const stat = await lstat(dirPath);
			return stat.isDirectory() && !stat.isSymbolicLink();
		} catch {
			return false;
		}
	}
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(dirPath, fsConstants.O_RDONLY | dirFlag | noFollow);
		return true;
	} catch {
		return false;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function readPersistedBackoff(agentDir: string): Promise<BackoffRecord | undefined> {
	const cacheDir = join(agentDir, "cache");
	if (!(await verifyRealDirectory(cacheDir))) return undefined;
	const filePath = join(cacheDir, BACKOFF_FILE_NAME);
	const noFollow = posixNoFollowFlag();
	if (noFollow === 0) {
		try {
			const linkStat = await lstat(filePath);
			if (!linkStat.isFile() || linkStat.isSymbolicLink()) return undefined;
		} catch {
			return undefined;
		}
	}
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(filePath, fsConstants.O_RDONLY | noFollow | posixNonBlockFlag());
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_BACKOFF_FILE_BYTES) return undefined;
		const buffer = Buffer.alloc(MAX_BACKOFF_FILE_BYTES + 1);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		if (bytesRead <= 0 || bytesRead > MAX_BACKOFF_FILE_BYTES) return undefined;
		const parsed: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
		return isValidBackoffRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function writePersistedBackoff(agentDir: string, record: BackoffRecord): Promise<void> {
	const cacheDir = join(agentDir, "cache");
	const targetPath = join(cacheDir, BACKOFF_FILE_NAME);
	const tempPath = join(cacheDir, `${BACKOFF_FILE_NAME}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	let createdTemp = false;
	try {
		await mkdir(cacheDir, { recursive: true, mode: 0o700 });
		if (!(await verifyRealDirectory(cacheDir))) return;
		handle = await open(
			tempPath,
			fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | posixNoFollowFlag(),
			0o600,
		);
		createdTemp = true;
		await handle.writeFile(JSON.stringify(record), "utf8");
		await handle.close();
		handle = undefined;
		await renameReplacingAsync(tempPath, targetPath);
		createdTemp = false;
	} catch {
		await handle?.close().catch(() => undefined);
		if (createdTemp) {
			await unlink(tempPath).catch(() => undefined);
		}
	}
}

async function clearPersistedBackoff(agentDir: string): Promise<void> {
	const cacheDir = join(agentDir, "cache");
	if (!(await verifyRealDirectory(cacheDir))) return;
	const filePath = join(cacheDir, BACKOFF_FILE_NAME);
	try {
		const linkStat = await lstat(filePath);
		if (!linkStat.isFile() || linkStat.isSymbolicLink()) return;
		await unlink(filePath);
	} catch {
		return;
	}
}

function dispatchAdoptionFetch(
	version: string,
	state: ManagerTelemetryState,
	agentDir: string | undefined,
	priorFailures: number,
): void {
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
				state.backoff = record;
				if (agentDir !== undefined) {
					await writePersistedBackoff(agentDir, record);
				}
				return;
			}
			if (status >= 200 && status < 300) {
				state.backoff = undefined;
				if (agentDir !== undefined) {
					await clearPersistedBackoff(agentDir);
				}
			}
		})
		.catch(() => undefined);
}

async function dispatchFileBackedAdoptionPing(
	version: string,
	state: ManagerTelemetryState,
	agentDir: string,
): Promise<void> {
	const persisted = await readPersistedBackoff(agentDir);
	const now = Date.now();
	if (persisted && isBackoffActive(persisted, now)) {
		state.backoff = persisted;
		return;
	}
	if (isBackoffActive(state.backoff, now)) {
		return;
	}
	const priorFailures = Math.max(
		carryForwardFailureCount(persisted, now),
		carryForwardFailureCount(state.backoff, now),
	);
	if (priorFailures === 0) {
		state.backoff = undefined;
	}
	dispatchAdoptionFetch(version, state, agentDir, priorFailures);
}

export function sendVersionAdoptionPing(settingsManager: SettingsManager, version: string): void {
	if (isOfflineModeEnabled()) {
		return;
	}

	if (!isInstallTelemetryEnabled(settingsManager)) {
		return;
	}

	const normalizedVersion = version.trim();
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

	const now = Date.now();
	if (isBackoffActive(state.backoff, now)) {
		return;
	}

	recordAttemptedVersion(attemptedVersions, normalizedVersion);

	if (agentDir === undefined) {
		const priorFailures = carryForwardFailureCount(state.backoff, now);
		if (priorFailures === 0) {
			state.backoff = undefined;
		}
		dispatchAdoptionFetch(normalizedVersion, state, undefined, priorFailures);
		return;
	}

	void dispatchFileBackedAdoptionPing(normalizedVersion, state, agentDir);
}
