import { createHash } from "crypto";
import { type BigIntStats, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, type Stats, writeFileSync } from "fs";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "os";
import { basename, dirname, isAbsolute, join, resolve } from "path";

/**
 * The shared storage selection (`ATOMIC_STORAGE` JSON) the launching Atomic process hands its broker: its
 * `--storage`/`--storage-file` or its own `ATOMIC_STORAGE`. It outranks the agent directory's settings.
 */
export const BROKER_STORAGE_ENV = "ATOMIC_STORAGE";

/**
 * Windows: exact named pipe derived by the launching process from its raw `ATOMIC_CODING_AGENT_DIR` /
 * `PI_CODING_AGENT_DIR` before absolutizing the path for the detached broker (which runs in a safe cwd outside
 * the installation directory). Lets the broker bind the exact byte-identical legacy pipe name that the parent and
 * earlier-release sessions connect to while resolving its own files (`broker.pid`, `broker.log`, stores) against the
 * absolutized agent directory.
 */
export const BROKER_SOCKET_PATH_ENV = "ATOMIC_INTERCOM_BROKER_SOCKET_PATH";

function getHomeDir(): string {
  if (process.platform === "win32") {
    if (process.env.USERPROFILE) return process.env.USERPROFILE;
    if (process.env.HOMEDRIVE && process.env.HOMEPATH) return `${process.env.HOMEDRIVE}${process.env.HOMEPATH}`;
    if (process.env.HOME) return process.env.HOME;
    return homedir();
  }
  return process.env.HOME || process.env.USERPROFILE || homedir();
}

function expandTildePath(path: string): string {
  if (path === "~") return getHomeDir();
  if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) {
    return join(getHomeDir(), path.slice(2));
  }
  return path;
}

function envValue(env: NodeJS.ProcessEnv, canonicalKey: string): string | undefined {
  if (process.platform !== "win32") return env[canonicalKey];
  const upper = canonicalKey.toUpperCase();
  const keys = Object.keys(env).filter((key) => key.toUpperCase() === upper);
  const lastKey = keys.at(-1);
  return lastKey === undefined ? env[canonicalKey] : env[lastKey];
}

/** The agent directory selected by `env`, keeping its exact raw spelling for pipe-name compatibility across versions. */
export function getAgentDirFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const atomicAgentDir = envValue(env, "ATOMIC_CODING_AGENT_DIR");
  if (atomicAgentDir) return expandTildePath(atomicAgentDir);
  const piAgentDir = envValue(env, "PI_CODING_AGENT_DIR");
  if (piAgentDir) return expandTildePath(piAgentDir);
  return join(getHomeDir(), ".atomic", "agent");
}

/** The agent directory the environment selects now. */
export function getAgentDir(): string {
  return getAgentDirFromEnv(process.env);
}

function sanitizePipeSegment(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase() || "default";
}

export function getIntercomDirPath(agentDir: string = getAgentDir()): string {
  return join(agentDir, "intercom");
}

export function getBrokerPidPath(agentDir: string = getAgentDir()): string {
  return join(getIntercomDirPath(agentDir), "broker.pid");
}

export function getBrokerRetiringPath(agentDir: string = getAgentDir()): string {
  return join(getIntercomDirPath(agentDir), "broker.retiring");
}

export function getBrokerSpawnLockPath(agentDir: string = getAgentDir()): string {
  return join(getIntercomDirPath(agentDir), "broker.spawn.lock");
}

export function getBrokerSocketReplacementLockPath(agentDir: string = getAgentDir()): string {
  return join(getIntercomDirPath(agentDir), "broker.sock.replace.lock");
}

/** Durable accepted-operation authority shared by replacement broker processes. */
export function getBrokerDeliveredMessagesPath(agentDir: string = getAgentDir()): string {
  return join(getIntercomDirPath(agentDir), "delivered-messages.sqlite");
}

/** #4751: asks that wait for away sessions, and the replies held for away askers; owner-only. */
export function getBrokerAwayAsksPath(agentDir: string = getAgentDir()): string {
  return join(getIntercomDirPath(agentDir), "away-asks.sqlite");
}

/** #5999: messages queued for subagents that ended, kept across broker restarts; owner-only. */
export function getBrokerEndedChildQueuePath(agentDir: string = getAgentDir()): string {
  return join(getIntercomDirPath(agentDir), "ended-child-queue.sqlite");
}

/** Owner-only HMAC key paired with durable accepted-operation authority. */
export function getBrokerDeliveredMessagesKeyPath(agentDir: string = getAgentDir()): string {
  return join(getIntercomDirPath(agentDir), "delivered-messages.key");
}

/**
 * Startup/diagnostic log for the detached broker process. The parent opens this file
 * and hands the descriptor to the child as stderr, so a broker that dies before it can
 * accept connections leaves a readable reason behind for whichever process inspects it.
 */
export function getBrokerLogPath(agentDir: string = getAgentDir()): string {
  return join(getIntercomDirPath(agentDir), "broker.log");
}

/**
 * Where a broker announces its real pid as its first act, for a parent that cannot watch the process it spawned (the
 * Windows launcher hides it); see `start-announcement.ts`. Written once at start-up and removed once the broker listens,
 * never after the broker ends.
 */
export function getBrokerStartAnnouncementPath(agentDir: string = getAgentDir()): string {
  return join(getIntercomDirPath(agentDir), "broker.starting");
}

export function getBrokerWatchdogLogPath(agentDir: string = getAgentDir()): string {
  return join(getIntercomDirPath(agentDir), "broker-watchdog.log");
}

/**
 * The longest Unix socket path, in bytes, a listener can bind: `sun_path` holds 108 bytes on Linux and 104 on macOS and
 * the BSDs, one of them the terminating NUL. Node 22 silently truncates a longer path and Node 24 refuses it (#5040).
 */
export function maxUnixSocketPathBytes(platform: NodeJS.Platform): number {
  return platform === "linux" ? 107 : 103;
}

/** A Windows pipe name is at most 256 characters. */
const MAX_PIPE_NAME_LENGTH = 256;
const WINDOWS_PIPE_PREFIX = "\\\\.\\pipe\\pi-intercom-";

function isValidWindowsPipeSuffix(suffix: string): boolean {
  if (suffix.length === 0) return false;
  for (let i = 0; i < suffix.length; i += 1) {
    const code = suffix.charCodeAt(i);
    const isLower = code >= 97 && code <= 122;
    const isDigit = code >= 48 && code <= 57;
    const isHyphen = code === 45;
    if (!isLower && !isDigit && !isHyphen) return false;
  }
  return true;
}

/**
 * Validated Windows named-pipe override passed by the spawner via {@link BROKER_SOCKET_PATH_ENV} when the caller's
 * raw `ATOMIC_CODING_AGENT_DIR`/`PI_CODING_AGENT_DIR` was relative or drive-relative rooted. Returns `undefined` off
 * Windows, when unset, or when malformed.
 */
export function brokerSocketPathOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (process.platform !== "win32") return undefined;
  const raw = envValue(env, BROKER_SOCKET_PATH_ENV);
  if (raw === undefined || raw.length > MAX_PIPE_NAME_LENGTH || !raw.startsWith(WINDOWS_PIPE_PREFIX)) {
    return undefined;
  }
  return isValidWindowsPipeSuffix(raw.slice(WINDOWS_PIPE_PREFIX.length)) ? raw : undefined;
}

/**
 * Reads the validated {@link BROKER_SOCKET_PATH_ENV} override and removes every case-insensitive copy of it from `env`
 * so child processes spawned by the broker (such as host commands) never inherit it.
 */
export function consumeBrokerSocketPathOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = brokerSocketPathOverride(env);
  const target = BROKER_SOCKET_PATH_ENV.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === target) delete env[key];
  }
  return override;
}

/** Every spelling of one agent directory, such as a trailing separator or a `..` segment, gets the same digest. */
function agentDirDigest(agentDir: string): string {
  return createHash("sha256").update(resolve(agentDir)).digest("hex").slice(0, 16);
}

/**
 * Where the broker records the socket path it chose when the one in the agent directory is too long (#5040). The
 * agent directory is what every process using it shares; their runtime and temp directories can differ.
 */
export function getBrokerSocketPathRecordPath(agentDir: string = getAgentDir()): string {
  return join(getIntercomDirPath(agentDir), "broker.sock.path");
}

function inspectPrivateDirectoryStats(
  stats: Stats | BigIntStats,
  uid: number | undefined,
): string | undefined {
  if (!stats.isDirectory()) return "it is not a directory (or is a symbolic link)";
  if (stats.uid !== uid) return `it is owned by uid ${stats.uid}, not ${uid}`;
  if ((Number(stats.mode) & 0o077) !== 0) {
    return `its mode ${(Number(stats.mode) & 0o777).toString(8)} lets other users in (expected 700)`;
  }
  return undefined;
}

function inspectSocketParentStats(stats: Stats | BigIntStats, uid: number | undefined): string | undefined {
  if (!stats.isDirectory()) return "it is not a directory";
  if (stats.uid !== 0 && stats.uid !== uid) return `it is owned by uid ${stats.uid}, not root or ${uid}`;
  const mode = Number(stats.mode);
  if ((mode & 0o022) !== 0 && (mode & 0o1000) === 0) {
    return `its mode ${(mode & 0o7777).toString(8)} lets other users replace what is in it (expected the sticky bit)`;
  }
  return undefined;
}

function socketPathAncestors(directory: string): string[] {
  const ancestors: string[] = [];
  let current = directory;
  for (;;) {
    ancestors.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return ancestors.reverse();
}

function socketParentChainProblem(parent: string, uid: number | undefined): string | undefined {
  for (const current of socketPathAncestors(parent)) {
    const label = current === parent ? `its folder ${current}` : `its ancestor ${current}`;
    let stats: Stats;
    try {
      stats = lstatSync(current);
    } catch {
      return `${label} cannot be read`;
    }
    const problem = inspectSocketParentStats(stats, uid);
    if (problem !== undefined) return `${label}: ${problem}`;
  }
  return undefined;
}

async function socketParentChainProblemAsync(parent: string, uid: number | undefined): Promise<string | undefined> {
  for (const current of socketPathAncestors(parent)) {
    const label = current === parent ? `its folder ${current}` : `its ancestor ${current}`;
    let stats: Stats;
    try {
      stats = await lstat(current);
    } catch {
      return `${label} cannot be read`;
    }
    const problem = inspectSocketParentStats(stats, uid);
    if (problem !== undefined) return `${label}: ${problem}`;
  }
  return undefined;
}

function privateDirectoryProblem(directory: string, uid: number | undefined): string | undefined {
  const parentProblem = socketParentChainProblem(dirname(directory), uid);
  if (parentProblem !== undefined) return parentProblem;
  let stats: Stats;
  try {
    stats = lstatSync(directory);
  } catch {
    return "it does not exist";
  }
  return inspectPrivateDirectoryStats(stats, uid);
}

async function privateDirectoryProblemAsync(directory: string, uid: number | undefined): Promise<string | undefined> {
  const parentProblem = await socketParentChainProblemAsync(dirname(directory), uid);
  if (parentProblem !== undefined) return parentProblem;
  let stats: Stats;
  try {
    stats = await lstat(directory);
  } catch {
    return "it does not exist";
  }
  return inspectPrivateDirectoryStats(stats, uid);
}

interface SocketBaseCandidate {
  readonly base: string;
  readonly skipIfParentUnusable: boolean;
}

interface ResolvedSocketBase {
  readonly resolved: string;
  readonly existingAncestor: string;
  readonly missing: readonly string[];
}

function absoluteDirectory(value: string | undefined): string | undefined {
  return typeof value === "string" && isAbsolute(value) ? value : undefined;
}

function isSkippableCustomTempMkdirError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EROFS" || code === "ENOENT";
}

function privateSocketBaseCandidates(): SocketBaseCandidate[] {
  const candidates: SocketBaseCandidate[] = [];
  const seen = new Set<string>();
  const add = (base: string, skipIfParentUnusable: boolean) => {
    const normalized = resolve(base);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    candidates.push({ base: normalized, skipIfParentUnusable });
  };
  const xdg = absoluteDirectory(process.env.XDG_RUNTIME_DIR);
  if (xdg !== undefined) {
    add(xdg, false);
  } else {
    const temp = absoluteDirectory(tmpdir());
    if (temp !== undefined && resolve(temp) !== "/tmp") {
      add(temp, true);
    }
  }
  add("/tmp", false);
  return candidates;
}

function resolveSocketBase(
  candidate: SocketBaseCandidate,
  uid: number | undefined,
): ResolvedSocketBase | undefined {
  try {
    const resolved = realpathSync(candidate.base);
    return { resolved, existingAncestor: resolved, missing: [] };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (candidate.skipIfParentUnusable) return undefined;
    if (code !== "ENOENT") {
      throw socketDirectoryCreateError(join(candidate.base, `atomic-intercom-${uid}`), uid, error);
    }
  }
  const missing: string[] = [];
  let current = candidate.base;
  for (;;) {
    missing.unshift(basename(current));
    const parent = dirname(current);
    if (parent === current) {
      return { resolved: candidate.base, existingAncestor: current, missing };
    }
    current = parent;
    try {
      const realAncestor = realpathSync(current);
      return { resolved: join(realAncestor, ...missing), existingAncestor: realAncestor, missing };
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        throw socketDirectoryCreateError(join(candidate.base, `atomic-intercom-${uid}`), uid, error);
      }
    }
  }
}

async function resolveSocketBaseAsync(
  candidate: SocketBaseCandidate,
  uid: number | undefined,
): Promise<ResolvedSocketBase | undefined> {
  try {
    const resolved = await realpath(candidate.base);
    return { resolved, existingAncestor: resolved, missing: [] };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (candidate.skipIfParentUnusable) return undefined;
    if (code !== "ENOENT") {
      throw socketDirectoryCreateError(join(candidate.base, `atomic-intercom-${uid}`), uid, error);
    }
  }
  const missing: string[] = [];
  let current = candidate.base;
  for (;;) {
    missing.unshift(basename(current));
    const parent = dirname(current);
    if (parent === current) {
      return { resolved: candidate.base, existingAncestor: current, missing };
    }
    current = parent;
    try {
      const realAncestor = await realpath(current);
      return { resolved: join(realAncestor, ...missing), existingAncestor: realAncestor, missing };
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        throw socketDirectoryCreateError(join(candidate.base, `atomic-intercom-${uid}`), uid, error);
      }
    }
  }
}

function createMissingIntermediates(
  resolvedBase: ResolvedSocketBase,
  leafDir: string,
  uid: number | undefined,
): void {
  let current = resolvedBase.existingAncestor;
  for (const segment of resolvedBase.missing) {
    current = join(current, segment);
    try {
      mkdirSync(current, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") {
        throw socketDirectoryCreateError(current, uid, error);
      }
    }
    const label = current === resolvedBase.resolved ? `its folder ${current}` : `its ancestor ${current}`;
    let stats: Stats;
    try {
      stats = lstatSync(current);
    } catch {
      throw socketDirectoryRefusalError(leafDir, `${label} cannot be read`);
    }
    const problem = inspectSocketParentStats(stats, uid);
    if (problem !== undefined) {
      throw socketDirectoryRefusalError(leafDir, `${label}: ${problem}`);
    }
  }
}

async function createMissingIntermediatesAsync(
  resolvedBase: ResolvedSocketBase,
  leafDir: string,
  uid: number | undefined,
): Promise<void> {
  let current = resolvedBase.existingAncestor;
  for (const segment of resolvedBase.missing) {
    current = join(current, segment);
    try {
      await mkdir(current, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") {
        throw socketDirectoryCreateError(current, uid, error);
      }
    }
    const label = current === resolvedBase.resolved ? `its folder ${current}` : `its ancestor ${current}`;
    let stats: Stats;
    try {
      stats = await lstat(current);
    } catch {
      throw socketDirectoryRefusalError(leafDir, `${label} cannot be read`);
    }
    const problem = inspectSocketParentStats(stats, uid);
    if (problem !== undefined) {
      throw socketDirectoryRefusalError(leafDir, `${label}: ${problem}`);
    }
  }
}

function socketDirectoryCreateError(directory: string, uid: number | undefined, error: unknown): Error {
  return new Error(
    `Intercom cannot make the broker socket directory ${directory} (uid ${uid}): ${(error as Error).message}. Set XDG_RUNTIME_DIR to a writable, owner-only (0700) directory or shorten ATOMIC_CODING_AGENT_DIR.`,
  );
}

function socketDirectoryRefusalError(directory: string, problem: string): Error {
  return new Error(
    `Intercom refuses the broker socket directory ${directory}: ${problem}. Fix its permissions (chmod 0700 on the socket directory, or chmod +t on a shared folder) or set XDG_RUNTIME_DIR to an owner-only (0700) directory.`,
  );
}

function prepareSocketCandidate(
  candidate: SocketBaseCandidate,
  platform: NodeJS.Platform,
  name: string,
  triedPaths: string[],
): string | undefined {
  const uid = process.getuid?.();
  const resolvedBase = resolveSocketBase(candidate, uid);
  if (resolvedBase === undefined) return undefined;
  const leafDir = join(resolvedBase.resolved, `atomic-intercom-${uid}`);
  const socketPath = join(leafDir, name);
  triedPaths.push(socketPath);
  if (!fitsUnixSocketPath(socketPath, platform)) return undefined;

  const ancestorProblem = socketParentChainProblem(resolvedBase.existingAncestor, uid);
  if (ancestorProblem !== undefined) {
    if (candidate.skipIfParentUnusable) return undefined;
    throw socketDirectoryRefusalError(leafDir, ancestorProblem);
  }

  createMissingIntermediates(resolvedBase, leafDir, uid);

  try {
    mkdirSync(leafDir, { mode: 0o700 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "EEXIST") {
      if (candidate.skipIfParentUnusable && isSkippableCustomTempMkdirError(error)) return undefined;
      throw socketDirectoryCreateError(leafDir, uid, error);
    }
  }

  const problem = privateDirectoryProblem(leafDir, uid);
  if (problem !== undefined) {
    throw socketDirectoryRefusalError(leafDir, problem);
  }
  return socketPath;
}

async function prepareSocketCandidateAsync(
  candidate: SocketBaseCandidate,
  platform: NodeJS.Platform,
  name: string,
  triedPaths: string[],
): Promise<string | undefined> {
  const uid = process.getuid?.();
  const resolvedBase = await resolveSocketBaseAsync(candidate, uid);
  if (resolvedBase === undefined) return undefined;
  const leafDir = join(resolvedBase.resolved, `atomic-intercom-${uid}`);
  const socketPath = join(leafDir, name);
  triedPaths.push(socketPath);
  if (!fitsUnixSocketPath(socketPath, platform)) return undefined;

  const ancestorProblem = await socketParentChainProblemAsync(resolvedBase.existingAncestor, uid);
  if (ancestorProblem !== undefined) {
    if (candidate.skipIfParentUnusable) return undefined;
    throw socketDirectoryRefusalError(leafDir, ancestorProblem);
  }

  await createMissingIntermediatesAsync(resolvedBase, leafDir, uid);

  try {
    await mkdir(leafDir, { mode: 0o700 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "EEXIST") {
      if (candidate.skipIfParentUnusable && isSkippableCustomTempMkdirError(error)) return undefined;
      throw socketDirectoryCreateError(leafDir, uid, error);
    }
  }

  const problem = await privateDirectoryProblemAsync(leafDir, uid);
  if (problem !== undefined) {
    throw socketDirectoryRefusalError(leafDir, problem);
  }
  return socketPath;
}

function inDirectorySocketPath(agentDir: string): string {
  return join(getIntercomDirPath(agentDir), "broker.sock");
}

function absoluteSocketPath(socketPath: string): string {
  return isAbsolute(socketPath) ? socketPath : resolve(socketPath);
}

function fitsUnixSocketPath(socketPath: string, platform: NodeJS.Platform): boolean {
  return Buffer.byteLength(socketPath) <= maxUnixSocketPathBytes(platform);
}

export function directBrokerSocketPath(
  platform: NodeJS.Platform = process.platform,
  agentDir: string = getAgentDir(),
): string | undefined {
  if (platform === "win32") {
    const pipe = `${WINDOWS_PIPE_PREFIX}${sanitizePipeSegment(agentDir)}`;
    return pipe.length <= MAX_PIPE_NAME_LENGTH ? pipe : `${WINDOWS_PIPE_PREFIX}${agentDirDigest(agentDir)}`;
  }
  const socketPath = inDirectorySocketPath(agentDir);
  return fitsUnixSocketPath(absoluteSocketPath(socketPath), platform) ? socketPath : undefined;
}

function isWellFormedRecordedSocketPath(
  recorded: string,
  agentDir: string,
  uid: number | undefined,
  platform: NodeJS.Platform,
): boolean {
  const directory = dirname(recorded);
  return (
    resolve(recorded) === recorded &&
    fitsUnixSocketPath(recorded, platform) &&
    basename(recorded) === `${agentDirDigest(agentDir)}.sock` &&
    basename(directory) === `atomic-intercom-${uid}`
  );
}

function recordedSocketPath(agentDir: string, platform: NodeJS.Platform): string | undefined {
  let recorded: string;
  try {
    recorded = readFileSync(getBrokerSocketPathRecordPath(agentDir)).toString("utf8").trim();
  } catch {
    return undefined;
  }
  const uid = process.getuid?.();
  if (!isWellFormedRecordedSocketPath(recorded, agentDir, uid, platform)) return undefined;
  if (privateDirectoryProblem(dirname(recorded), uid) !== undefined) return undefined;
  try {
    const stats = lstatSync(recorded);
    return stats.isSocket() && stats.uid === uid ? recorded : undefined;
  } catch {
    return undefined;
  }
}

async function recordedSocketPathAsync(agentDir: string, platform: NodeJS.Platform): Promise<string | undefined> {
  let recorded: string;
  try {
    recorded = (await readFile(getBrokerSocketPathRecordPath(agentDir), "utf-8")).trim();
  } catch {
    return undefined;
  }
  const uid = process.getuid?.();
  if (!isWellFormedRecordedSocketPath(recorded, agentDir, uid, platform)) return undefined;
  if ((await privateDirectoryProblemAsync(dirname(recorded), uid)) !== undefined) return undefined;
  try {
    const stats = await lstat(recorded);
    return stats.isSocket() && stats.uid === uid ? recorded : undefined;
  } catch {
    return undefined;
  }
}

function socketPathLengthError(platform: NodeJS.Platform, agentDir: string, triedPaths: readonly string[]): Error {
  const paths = [...new Set([absoluteSocketPath(inDirectorySocketPath(agentDir)), ...triedPaths])].join(", ");
  const sources = `uid ${process.getuid?.()}, XDG_RUNTIME_DIR=${process.env.XDG_RUNTIME_DIR ?? "(unset)"}, temp directory ${tmpdir()}`;
  return new Error(
    `Intercom broker socket paths ${paths} are all longer than the ${maxUnixSocketPathBytes(platform)} bytes a Unix socket path allows (${sources}). Set ATOMIC_CODING_AGENT_DIR or XDG_RUNTIME_DIR to a shorter directory.`,
  );
}

export function chooseBrokerSocketPath(
  platform: NodeJS.Platform = process.platform,
  agentDir: string = getAgentDir(),
): string {
  const direct = directBrokerSocketPath(platform, agentDir);
  if (direct !== undefined) return direct;
  const name = `${agentDirDigest(agentDir)}.sock`;
  const triedPaths: string[] = [];
  for (const candidate of privateSocketBaseCandidates()) {
    const chosen = prepareSocketCandidate(candidate, platform, name, triedPaths);
    if (chosen !== undefined) return chosen;
  }
  throw socketPathLengthError(platform, agentDir, triedPaths);
}

export async function chooseBrokerSocketPathAsync(
  platform: NodeJS.Platform = process.platform,
  agentDir: string = getAgentDir(),
): Promise<string> {
  const direct = directBrokerSocketPath(platform, agentDir);
  if (direct !== undefined) return direct;
  const name = `${agentDirDigest(agentDir)}.sock`;
  const triedPaths: string[] = [];
  for (const candidate of privateSocketBaseCandidates()) {
    const chosen = await prepareSocketCandidateAsync(candidate, platform, name, triedPaths);
    if (chosen !== undefined) return chosen;
  }
  throw socketPathLengthError(platform, agentDir, triedPaths);
}

export function getBrokerSocketPath(
  platform: NodeJS.Platform = process.platform,
  agentDir: string = getAgentDir(),
): string {
  const direct = directBrokerSocketPath(platform, agentDir);
  if (direct !== undefined) return direct;
  const recorded = recordedSocketPath(agentDir, platform);
  if (recorded !== undefined) return recorded;
  return chooseBrokerSocketPath(platform, agentDir);
}

export async function getBrokerSocketPathAsync(
  platform: NodeJS.Platform = process.platform,
  agentDir: string = getAgentDir(),
): Promise<string> {
  const direct = directBrokerSocketPath(platform, agentDir);
  if (direct !== undefined) return direct;
  const recorded = await recordedSocketPathAsync(agentDir, platform);
  if (recorded !== undefined) return recorded;
  return chooseBrokerSocketPathAsync(platform, agentDir);
}

/** Records the socket path a starting broker chose, when it is not the one in the agent directory; atomically. */
export function recordBrokerSocketPath(socketPath: string, agentDir: string = getAgentDir()): void {
  if (socketPath === inDirectorySocketPath(agentDir) || process.platform === "win32") return;
  const recordPath = getBrokerSocketPathRecordPath(agentDir);
  const temporary = `${recordPath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${socketPath}\n`, { mode: 0o600 });
  renameSync(temporary, recordPath);
}
