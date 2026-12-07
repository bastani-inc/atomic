import { lstatSync, mkdtempSync, renameSync, rmSync, type Stats, writeFileSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { SessionTrustDecisions, StartupExtensionCheck } from "../core/project-trust-state.ts";
import { readTextFileSync } from "./read-text-file.ts";

/**
 * Private startup channel for the isolated interactive engine.
 *
 * The engine child needs four control values (engine role, host PID, guardian
 * path, and optionally an API key) before its runtime exists. They used to
 * travel as environment variables, which cannot be taken back: under Bun a
 * child spawned without an explicit `env` inherits the runtime's launch-time
 * environment map, so deleting the variables from `process.env` afterwards does
 * not stop arbitrary extension or hook code from leaking them — including the
 * API key — into its own subprocesses.
 *
 * The engine is therefore launched with an environment that never contained the
 * values, and the values travel in a 0600 file whose path is passed as a private
 * CLI argument. The child reads it once, freezes the snapshot, and unlinks it.
 * The filename carries no secret material.
 *
 * Cleanup is ownership-scoped. The path is untrusted child input — anyone can
 * pass the private flag — so a reader may unlink only that exact file. Only the
 * writer, which holds an {@link InteractiveEngineBootstrapHandle} for the
 * directory it created, may remove that directory recursively.
 */
export const INTERACTIVE_ENGINE_BOOTSTRAP_FLAG = "--internal-engine-bootstrap";
export const INTERACTIVE_ENGINE_BOOTSTRAP_VERSION = 1;
/**
 * The only argument of an engine child an interactive host starts before it knows the engine's arguments: the child
 * loads the application, then reads them from its first stdin line (see engine-prewarm.ts).
 */
export const INTERACTIVE_ENGINE_PREWARM_FLAG = "--internal-engine-prewarm";
/**
 * After the prewarm flag: the host runs `--no-session`, so the prewarmed engine opens no session database and starts no
 * thread for one. Read only at process entry; the engine's own arguments arrive later.
 */
export const INTERACTIVE_ENGINE_PREWARM_NO_DATABASE = `${INTERACTIVE_ENGINE_PREWARM_FLAG}-no-database`;

const BOOTSTRAP_DIRECTORY_PREFIX = "atomic-engine-bootstrap-";
const BOOTSTRAP_FILE = "bootstrap.json";

export interface InteractiveEngineBootstrap {
	version: number;
	hostPid: number;
	guardFile: string;
	apiKey?: string;
	/** Trust decisions the host session already made; never saved to trust.json. */
	trustDecisions?: SessionTrustDecisions;
	/** The host accepts a pending withdrawal, distinct from a settled trust decision. */
	projectResourceWithdrawals?: true;
	/** What the host's startup found when it checked whether an extension could decide its folder's trust. */
	startupExtensionCheck?: StartupExtensionCheck;
	/** The host draws the queued messages the main session is delivering, from changes on the engine's event lines. */
	queuedDeliveries?: true;
	/**
	 * The session the host started, as a new session or a fork, for this engine to open: the engine's new session, not
	 * one it resumes. Only the first engine of that session is given it.
	 */
	startedSessionId?: string;
	/** Host-approved working directory override when continuing a session whose stored cwd is missing. */
	sessionCwdOverride?: string;
	/** This engine replaced one that stopped unexpectedly; suppress startup resume prompts for stopped children. */
	restarted?: true;
}

/**
 * Proof that this process created a bootstrap record. A bare path — in
 * particular one taken from argv — is never sufficient for recursive removal.
 */
export interface InteractiveEngineBootstrapHandle {
	readonly path: string;
	readonly directory: string;
}

/**
 * Publish a bootstrap record atomically so a reader never sees a partial file.
 *
 * On any failure the exact temporary file and the directory this call created
 * are removed before the original error propagates, so a `0600` file holding a
 * credential is never left behind.
 */
export function writeInteractiveEngineBootstrap(
	record: Omit<InteractiveEngineBootstrap, "version">,
): InteractiveEngineBootstrapHandle {
	const directory = mkdtempSync(join(tmpdir(), BOOTSTRAP_DIRECTORY_PREFIX));
	const path = join(directory, BOOTSTRAP_FILE);
	const tempPath = `${path}.tmp`;
	const payload: InteractiveEngineBootstrap = { version: INTERACTIVE_ENGINE_BOOTSTRAP_VERSION, ...record };
	try {
		writeFileSync(tempPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
		renameSync(tempPath, path);
	} catch (error) {
		rmSync(tempPath, { force: true });
		rmSync(directory, { recursive: true, force: true });
		throw error;
	}
	return { path, directory };
}

/** Remove a bootstrap record and the directory whose creation this handle proves. */
export function removeOwnedInteractiveEngineBootstrap(handle: InteractiveEngineBootstrapHandle | undefined): void {
	if (!handle) return;
	rmSync(handle.directory, { recursive: true, force: true });
}

export async function writeInteractiveEngineBootstrapAsync(
	record: Omit<InteractiveEngineBootstrap, "version">,
): Promise<InteractiveEngineBootstrapHandle> {
	const directory = await mkdtemp(join(tmpdir(), BOOTSTRAP_DIRECTORY_PREFIX));
	const path = join(directory, BOOTSTRAP_FILE);
	const tempPath = `${path}.tmp`;
	const payload: InteractiveEngineBootstrap = { version: INTERACTIVE_ENGINE_BOOTSTRAP_VERSION, ...record };
	try {
		await writeFile(tempPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
		await rename(tempPath, path);
	} catch (error) {
		await rm(tempPath, { force: true }).catch(() => {});
		await rm(directory, { recursive: true, force: true }).catch(() => {});
		throw error;
	}
	return { path, directory };
}

export async function removeOwnedInteractiveEngineBootstrapAsync(
	handle: InteractiveEngineBootstrapHandle | undefined,
): Promise<void> {
	if (!handle) return;
	await rm(handle.directory, { recursive: true, force: true }).catch(() => {});
}

/**
 * Split the private bootstrap argument out of an argv slice.
 *
 * Returns the remaining arguments so normal CLI parsing never sees the flag.
 */
export function takeInteractiveEngineBootstrapArg(args: readonly string[]): {
	args: string[];
	path: string | undefined;
} {
	const at = args.length - 2;
	return at >= 0 && args[at] === INTERACTIVE_ENGINE_BOOTSTRAP_FLAG
		? { args: args.slice(0, at), path: args[at + 1] }
		: { args: [...args], path: undefined };
}

/** True when this argv belongs to an isolated interactive engine child. */
export function hasInteractiveEngineBootstrapArg(args: readonly string[]): boolean {
	return takeInteractiveEngineBootstrapArg(args).path !== undefined;
}

function ownedPrivately(stat: Stats): boolean {
	if (process.platform === "win32") return true;
	return stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
}

function isHostBootstrapFile(path: string): boolean {
	const directory = dirname(path);
	if (
		basename(path) !== BOOTSTRAP_FILE ||
		dirname(directory) !== resolve(tmpdir()) ||
		!basename(directory).startsWith(BOOTSTRAP_DIRECTORY_PREFIX)
	) {
		return false;
	}
	try {
		const directoryStat = lstatSync(directory);
		const fileStat = lstatSync(path);
		return (
			directoryStat.isDirectory() &&
			ownedPrivately(directoryStat) &&
			fileStat.isFile() &&
			(process.platform === "win32" || fileStat.uid === process.getuid?.())
		);
	} catch {
		return false;
	}
}

/**
 * Read and consume a bootstrap record.
 *
 * Only a `bootstrap.json` in a host's private bootstrap directory is read; any
 * other path is neither read nor unlinked. That file is always unlinked,
 * including on malformed content, so a stale API key never outlives the
 * handshake. The path came from argv, so nothing around it is touched: no
 * parent directory, no sibling.
 */
export function readInteractiveEngineBootstrap(argvPath: string): InteractiveEngineBootstrap | undefined {
	const path = resolve(argvPath);
	if (!isHostBootstrapFile(path)) return undefined;
	let raw: string;
	try {
		raw = readTextFileSync(path);
	} catch {
		return undefined;
	} finally {
		rmSync(path, { force: true });
	}
	try {
		const parsed = JSON.parse(raw) as Partial<InteractiveEngineBootstrap>;
		if (parsed.version !== INTERACTIVE_ENGINE_BOOTSTRAP_VERSION) return undefined;
		if (typeof parsed.hostPid !== "number" || typeof parsed.guardFile !== "string") return undefined;
		const trustDecisions = readTrustDecisions(parsed.trustDecisions);
		const startupExtensionCheck = readStartupExtensionCheck(parsed.startupExtensionCheck);
		return {
			version: parsed.version,
			hostPid: parsed.hostPid,
			guardFile: parsed.guardFile,
			...(typeof parsed.apiKey === "string" ? { apiKey: parsed.apiKey } : {}),
			...(trustDecisions ? { trustDecisions } : {}),
			...(parsed.projectResourceWithdrawals === true ? { projectResourceWithdrawals: true } : {}),
			...(startupExtensionCheck ? { startupExtensionCheck } : {}),
			...(parsed.queuedDeliveries === true ? { queuedDeliveries: true } : {}),
			...(typeof parsed.startedSessionId === "string" ? { startedSessionId: parsed.startedSessionId } : {}),
			...(typeof parsed.sessionCwdOverride === "string" ? { sessionCwdOverride: parsed.sessionCwdOverride } : {}),
			...(parsed.restarted === true ? { restarted: true } : {}),
		};
	} catch {
		return undefined;
	}
}

/** The host's startup extension check of a bootstrap record, or undefined when it is missing or malformed. */
function readStartupExtensionCheck(value: unknown): StartupExtensionCheck | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const { cwd, extensionsCanDecide } = value as Record<string, unknown>;
	return typeof cwd === "string" && typeof extensionsCanDecide === "boolean"
		? { cwd, extensionsCanDecide }
		: undefined;
}

/** The trust decisions of a bootstrap record: only true or false values by path; anything else is left out. */
function readTrustDecisions(value: unknown): SessionTrustDecisions | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const decisions = {
		projects: readDecisions(record.projects),
		extensionSources: readDecisions(record.extensionSources),
	};
	return Object.keys(decisions.projects).length + Object.keys(decisions.extensionSources).length > 0
		? decisions
		: undefined;
}

function readDecisions(value: unknown): Record<string, boolean> {
	const decisions: Record<string, boolean> = {};
	if (typeof value !== "object" || value === null || Array.isArray(value)) return decisions;
	for (const [path, trusted] of Object.entries(value)) {
		if (typeof trusted === "boolean") decisions[path] = trusted;
	}
	return decisions;
}
