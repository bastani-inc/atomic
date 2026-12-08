import { existsSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import chalk from "chalk";
import type { Args } from "./cli/args.ts";
import { createStartupProgress, type StartupProgress, type StartupProgressTerminal } from "./cli/startup-progress.ts";
import { getAgentDir } from "./config.js";
import {
	RESUME_CATALOG_TIMEOUT_MS,
	resumeLookupError,
	resumeNotFoundError,
	withResumeLookupDeadline,
} from "./core/resume/not-found.ts";
import { checkResumeStoragePreconditions, type ResumePreflightIo } from "./core/resume/preflight.ts";
import {
	type PrepareSessionResumeOptions,
	parentHistoryNotices,
	prepareSessionResume,
	type ResumeNotice,
	sessionResumeOptions,
} from "./core/resume/session-resume.ts";
import { acquireLiveSessionClaim } from "./core/session-claims.js";
import {
	formatMissingSessionCwdPrompt,
	getMissingSessionCwdOptions,
	type MissingSessionCwdChoice,
	type SessionCwdIssue,
} from "./core/session-cwd.ts";
import { withHistoryLoadObserver } from "./core/session-history-progress.js";
import { ownedSessionManagerStores } from "./core/session-lifecycle-work.ts";
import { historyLoadingMessage, type SessionLoadPhase } from "./core/session-load-events.js";
import { assertValidSessionId, SessionManager } from "./core/session-manager.ts";
import { classifiedWorkflowMetadata } from "./core/session-manager-classification.ts";

import { createSessionId } from "./core/session-manager-validation.ts";
import { acquireSessionOpenMarker, assertSessionNotOpenElsewhere } from "./core/session-open-markers.js";
import {
	resolveSessionStore,
	type SessionStorageOptions,
	selectSessionStorageWithSettings,
	selectSessionStorageWithSettingsAsync,
} from "./core/session-storage.js";
import { bindSessionStoreLater, sessionStoreBinding, sessionStoreFailureText } from "./core/session-store-binding.ts";
import type { DefaultProjectTrust, SettingsManager } from "./core/settings-manager.ts";
import { type StorageSelection, storageSelectionKey } from "./core/storage/provider.js";
import { MemorySessionStore } from "./core/storage/session/memory-session-store.js";
import { describeSessionParentRepairs } from "./core/storage/session/parent-links.js";
import {
	openSessionManagerKeepingReadHold,
	releaseSessionManagerReadHold,
} from "./core/storage/session/session-open-fence.js";
import { findMostRecentResumable } from "./core/storage/session/session-summary.js";
import type { SessionRecordHeader, SessionStore } from "./core/storage/session/types.js";
import { timeStep } from "./core/timings.ts";
import type { ProjectTrustStore } from "./core/trust-manager.ts";
import type { AppMode } from "./main-app-mode.ts";
import { keepStartupDialogDraft, withEarlyInputHeldForStartupDialog } from "./main-early-input.ts";
import { initTheme, stopThemeWatcher } from "./modes/interactive/theme/global-theme.ts";
import { isSessionIdPrefix, resolveSessionIdTargetAcrossScopes } from "./session-id-target.js";
import { isInteractiveEngineChild } from "./utils/interactive-engine-env.ts";
import { createSessionCwdMatcherAsync, resolvePath } from "./utils/paths.ts";
import { terminalDisplayText } from "./utils/terminal-text.ts";

type ResolvedSession =
	| { type: "local" | "global"; id: string; cwd: string }
	| { type: "error"; message: string }
	| { type: "not_found"; arg: string };

/** The `--resume` picker's delete: the id is checked, and a session open in another process refused (#4971), before the store is touched (#4326). */
export async function deleteSessionFromPicker(store: SessionStore, id: string): Promise<void> {
	assertValidSessionId(id);
	await assertSessionNotOpenElsewhere(id, { store });
	await store.delete(id);
}

async function findLocalSessionByExactId(sessionId: string, cwd: string, store: SessionStore) {
	const header = await store.readHeader(sessionId);
	return header &&
		!classifiedWorkflowMetadata(header) &&
		(await createSessionCwdMatcherAsync(resolvePath(cwd))(resolvePath(header.cwd)))
		? { id: header.id, cwd: header.cwd }
		: undefined;
}

/** A session's header as the store's probe read it, so the lookup that follows does not read it again. */
interface ProbedHeader {
	readonly sessionId: string;
	readonly header: SessionRecordHeader | undefined;
}

async function findSessionByExactId(
	sessionId: string,
	cwd: string,
	store: SessionStore,
	probed?: ProbedHeader,
): Promise<ResolvedSession | undefined> {
	const header =
		probed?.sessionId === sessionId ? probed.header : await store.readHeader(sessionId).catch(() => undefined);
	if (!header) return undefined;
	const inProject = await createSessionCwdMatcherAsync(resolvePath(cwd))(resolvePath(header.cwd));
	return { type: inProject ? "local" : "global", id: header.id, cwd: header.cwd };
}

async function sessionsWithIdPrefix(
	idPrefix: string,
	store: SessionStore,
): Promise<{ readonly id: string; readonly cwd: string; readonly internal: boolean }[]> {
	const sessions: { readonly id: string; readonly cwd: string; readonly internal: boolean }[] = [];
	for await (const summary of store.list({ idPrefix, includeInternal: true, withoutSearchText: true })) {
		sessions.push({ id: summary.id, cwd: summary.cwd, internal: summary.internal });
	}
	return sessions;
}

async function resolveSessionId(
	sessionArg: string,
	cwd: string,
	store: SessionStore,
	probed?: ProbedHeader,
): Promise<ResolvedSession> {
	const exact = await findSessionByExactId(sessionArg, cwd, store, probed);
	if (exact) return exact;
	const candidates = isSessionIdPrefix(sessionArg) ? await sessionsWithIdPrefix(sessionArg, store) : [];
	const inProject = createSessionCwdMatcherAsync(resolvePath(cwd));
	const localSessions: { readonly id: string; readonly cwd: string; readonly internal: boolean }[] = [];
	for (const session of candidates) {
		if (await inProject(resolvePath(session.cwd))) localSessions.push(session);
	}
	let resolution = await resolveSessionIdTargetAcrossScopes(sessionArg, localSessions, async () => candidates);
	// Session ids are time-ordered, so the internal sessions of subagents a session launched around the same time share
	// its prefix: a prefix those make ambiguous resolves among the listed sessions alone.
	if (resolution.kind === "ambiguous" && candidates.some((session) => !session.internal)) {
		const listedOnly = await resolveSessionIdTargetAcrossScopes(
			sessionArg,
			localSessions.filter((session) => !session.internal),
			async () => candidates.filter((session) => !session.internal),
		);
		if (listedOnly.kind === "exact" || listedOnly.kind === "unique_prefix") resolution = listedOnly;
	}
	if (resolution.kind === "exact" || resolution.kind === "unique_prefix") {
		return {
			type: resolution.scope,
			id: resolution.session.id,
			cwd: resolution.session.cwd,
		};
	}
	if (resolution.kind === "ambiguous" || resolution.kind === "malformed") {
		return { type: "error", message: resolution.message };
	}
	return { type: "not_found", arg: sessionArg };
}

export async function confirmStartupQuestion(
	message: string,
	io: {
		input: {
			resume?(): void;
			pause?(): void;
			on(event: "data", listener: (chunk: Buffer | string) => void): void;
			off?(event: "data", listener: (chunk: Buffer | string) => void): void;
			removeListener(event: "data", listener: (chunk: Buffer | string) => void): void;
		};
		output: {
			write(chunk: string): void;
		};
	} = {
		input: process.stdin,
		output: process.stdout,
	},
): Promise<boolean> {
	return withEarlyInputHeldForStartupDialog(
		({ hasUnfinishedInput }) =>
			new Promise((resolve) => {
				const decoder = new StringDecoder("utf8");
				let requiresExplicitAnswer = hasUnfinishedInput;
				let buffer = "";
				let skipLeadingLf = false;
				const ask = (prefix: string) => {
					io.output.write(`${prefix}${message} [y/N] `);
				};
				const cleanup = () => {
					if (io.input.off) io.input.off("data", onData);
					else io.input.removeListener("data", onData);
					io.input.pause?.();
				};
				const onData = (chunk: Buffer | string) => {
					let text = typeof chunk === "string" ? chunk : decoder.write(chunk);
					if (text.length === 0) return;
					if (skipLeadingLf) {
						skipLeadingLf = false;
						if (text.startsWith("\n")) text = text.slice(1);
						if (text.length === 0) return;
					}
					buffer += text;
					while (true) {
						const match = /\r\n|\r|\n/.exec(buffer);
						if (!match || match.index === undefined) break;
						const answer = buffer.slice(0, match.index);
						const terminator = match[0];
						buffer = buffer.slice(match.index + terminator.length);
						if (terminator === "\r" && buffer.length === 0) {
							skipLeadingLf = true;
						}
						const normalized = answer.trim().toLowerCase();
						if (
							normalized === "y" ||
							normalized === "yes" ||
							(normalized === "" && !requiresExplicitAnswer) ||
							normalized === "n" ||
							normalized === "no"
						) {
							let end = buffer.length;
							while (end > 0) {
								const code = buffer.charCodeAt(end - 1);
								if (code !== 10 && code !== 13) break;
								end -= 1;
							}
							const suffix = buffer.slice(0, end).replace(/\r\n?/g, "\n");
							buffer = "";
							keepStartupDialogDraft(suffix);
							cleanup();
							resolve(normalized === "y" || normalized === "yes");
							return;
						}
						requiresExplicitAnswer = true;
						keepStartupDialogDraft(answer);
						ask("Answer y or n; your text is kept as a draft.\n");
					}
				};
				ask("");
				io.input.on("data", onData);
				io.input.resume?.();
			}),
	);
}

export class SessionSelectorConflictError extends Error {
	readonly code = "SessionSelectorConflict";
	readonly conflictingFlags: readonly string[];

	constructor(conflictingFlags: readonly string[]) {
		super(
			`--import cannot be combined with ${conflictingFlags.join(", ")}. Use --import alone, optionally with --no-session or --session-dir.`,
		);
		this.name = "SessionSelectorConflictError";
		this.conflictingFlags = conflictingFlags;
	}
}

export function validateImportFlags(parsed: Args): void {
	if (parsed.import === undefined) return;
	const conflictingFlags = [
		parsed.session !== undefined ? "--session" : undefined,
		parsed.fork !== undefined ? "--fork" : undefined,
		parsed.sessionId !== undefined ? "--session-id" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
	].filter((flag): flag is string => flag !== undefined);
	if (conflictingFlags.length > 0) throw new SessionSelectorConflictError(conflictingFlags);
}

export function validateForkFlags(parsed: Args): void {
	if (parsed.fork === undefined) return;

	const conflictingFlags = [
		parsed.session !== undefined ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
		parsed.noSession ? "--no-session" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --fork cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}
}

export function validateSessionIdFlags(parsed: Args): void {
	if (parsed.sessionId === undefined) return;

	const conflictingFlags = [
		parsed.session !== undefined ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --session-id cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}

	try {
		assertValidSessionId(parsed.sessionId);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

type ReserveCliSession = (sessionId: string, store: SessionStore) => Promise<void>;

type SessionOpeningProgress = Omit<StartupProgress, "phase"> & {
	phase: SessionLoadPhase;
	readonly beforeExit?: (failure?: string) => Promise<void>;
};

async function exitOpeningSession(progress: SessionOpeningProgress | undefined, failure?: string): Promise<never> {
	if (progress?.beforeExit) await progress.beforeExit(failure);
	process.exit(failure === undefined ? 0 : 1);
}

async function forkSessionOrExit(
	sourceId: string,
	cwd: string,
	store: SessionStore,
	sessionId = createSessionId(),
	progress?: SessionOpeningProgress,
	reserve?: ReserveCliSession,
): Promise<SessionManager> {
	await reserve?.(sessionId, store);
	try {
		const source = await timeStep("session read", "resume", () => SessionManager.open(store, sourceId));
		return await timeStep("fork", "resume", () => source.forkTo(cwd, store, { id: sessionId }));
	} catch (error) {
		progress?.pause();
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		return exitOpeningSession(progress, message);
	}
}

/**
 * Opens a saved session for this process to run. With `keepReadHoldFor`, the agent directory of the session's
 * admission in this process, the read's open mark stays for that admission, which then takes it over without a round
 * trip (see `openSessionKeepingReadHold`).
 */
function openSessionToRun(store: SessionStore, sessionId: string, keepReadHoldFor: string | undefined) {
	return keepReadHoldFor === undefined
		? SessionManager.open(store, sessionId, undefined, { history: "tail" })
		: openSessionManagerKeepingReadHold<SessionManager, typeof SessionManager>(
				SessionManager,
				store,
				sessionId,
				keepReadHoldFor,
				{ history: "tail" },
			);
}

async function openSessionOrExit(
	sessionId: string,
	store: SessionStore,
	progress?: SessionOpeningProgress,
	reserve?: ReserveCliSession,
	keepReadHoldFor?: string,
): Promise<SessionManager> {
	await reserve?.(sessionId, store);
	try {
		return await timeStep("session read", "resume", () => openSessionToRun(store, sessionId, keepReadHoldFor));
	} catch (error) {
		progress?.pause();
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		return exitOpeningSession(progress, message);
	}
}

const initialStorageKeys = new WeakMap<SessionManager, string>();
const provisionalSessions = new WeakSet<SessionManager>();

async function createProvisionalSession(
	store: SessionStore,
	cwd: string,
	id = createSessionId(),
	reserve?: ReserveCliSession,
): Promise<SessionManager> {
	await reserve?.(id, store);
	const manager = await SessionManager.create(store, cwd, { id });
	provisionalSessions.add(manager);
	return manager;
}

/** The store `refreshSessionStorage` would move a session to with these settings, and the key it records for it. */
async function plannedSessionStorage(
	manager: SessionManager,
	parsed: Args,
	settingsManager: SettingsManager,
	sessionStore?: SessionStore | StorageSelection,
) {
	// An opened conversation belongs to the store that supplied it, even when its
	// project's newly trusted settings select a different store for new sessions.
	if (!provisionalSessions.has(manager) || manager.getEntries().length > 0) return undefined;
	const options = {
		sessionStore,
		settings: settingsManager.getSettings(),
		noSession: parsed.noSession,
		sessionDir: parsed.sessionDir,
		sessionStorePath: parsed.sessionStorePath,
		sessionPrefix: parsed.sessionPrefix,
	};
	const selection = await selectSessionStorageWithSettingsAsync(manager.getCwd(), options);
	if ("load" in selection) return undefined;
	const key = storageSelectionKey(selection, getAgentDir());
	const initialKey = initialStorageKeys.get(manager);
	if (initialKey === undefined || key === initialKey) return undefined;
	return { options, key };
}

/** Whether `refreshSessionStorage` would move the session to another store with these settings. Changes nothing. */
export async function sessionStorageWouldMove(
	manager: SessionManager,
	parsed: Args,
	settingsManager: SettingsManager,
	sessionStore?: SessionStore | StorageSelection,
): Promise<boolean> {
	return (await plannedSessionStorage(manager, parsed, settingsManager, sessionStore)) !== undefined;
}

/** Finalize a CLI-owned provisional store after trusted settings become available. */
export async function refreshSessionStorage(
	manager: SessionManager,
	parsed: Args,
	settingsManager: SettingsManager,
	sessionStore?: SessionStore | StorageSelection,
): Promise<SessionStore | undefined> {
	if ((await plannedSessionStorage(manager, parsed, settingsManager, sessionStore)) === undefined) return undefined;
	// A session still on its way to the store its startup selected does not wait for that store: the move there waits
	// while the project's own store takes the session, and ends once it did.
	const binding = sessionStoreBinding(manager);
	const releaseMoves = binding?.holdMoves();
	try {
		const planned = await plannedSessionStorage(manager, parsed, settingsManager, sessionStore);
		if (planned === undefined) return undefined;
		const { options, key } = planned;
		const next = await resolveSessionStore(manager.getCwd(), options);
		let previous: SessionStore | undefined;
		try {
			// The store the session leaves is the one the move itself replaced, after any startup move that ran first.
			previous = await manager.rebindStore(next, true);
		} catch (error) {
			await next.close();
			throw error;
		}
		await binding?.retire();
		initialStorageKeys.set(manager, key);
		ownedSessionManagerStores.set(manager, next);
		await previous?.close();
		return next;
	} finally {
		releaseMoves?.();
	}
}

export async function createSessionManager(
	parsed: Args,
	cwd: string,
	sessionDir: string | undefined,
	settingsManager: SettingsManager,
	sessionStore?: SessionStore | StorageSelection,
	probe?: {
		selection: Extract<StorageSelection, { kind: "adapter" }>;
		agentDir: string;
		timeoutMs: number;
	},
	progress?: SessionOpeningProgress,
	reserve?: ReserveCliSession,
	storeOpensLater = false,
	keepReadHoldFor?: string,
): Promise<SessionManager> {
	validateImportFlags(parsed);
	const storageOptions = {
		sessionStore,
		settings: settingsManager.getSettings(),
		noSession: parsed.noSession,
		sessionDir: parsed.sessionDir ?? sessionDir,
		sessionStorePath: parsed.sessionStorePath,
		sessionPrefix: parsed.sessionPrefix,
	};
	const selection =
		probe || !storeOpensLater ? undefined : await selectSessionStorageWithSettingsAsync(cwd, storageOptions);
	if (selection !== undefined && !("load" in selection) && selection.kind === "adapter" && startsNewSession(parsed)) {
		return createSessionManagerOpeningStoreLater(cwd, storageOptions, selection, reserve);
	}
	let probed: ProbedHeader | undefined;
	const store = await timeStep("store", "resume", async () => {
		if (!probe) return resolveSessionStore(cwd, storageOptions);
		const opened = await openProbedSessionStorage(
			cwd,
			probe.selection,
			probe.agentDir,
			parsed.session,
			probe.timeoutMs,
		);
		probed = opened.probed;
		return opened.store;
	});
	let manager: SessionManager | undefined;
	try {
		manager = await createSessionManagerWithStore(
			parsed,
			cwd,
			settingsManager,
			store,
			progress,
			reserve,
			probed,
			keepReadHoldFor,
		);
		if (store !== sessionStore) ownedSessionManagerStores.set(manager, store);
		const selected = await selectSessionStorageWithSettingsAsync(cwd, storageOptions);
		if (!("load" in selected)) initialStorageKeys.set(manager, storageSelectionKey(selected, getAgentDir()));
		return manager;
	} catch (error) {
		// The session's open mark goes before its store closes: a closed store cannot remove it.
		if (manager !== undefined) await releaseSessionManagerReadHold(manager);
		if (store !== sessionStore) await closeFailedStore(store, error);
		throw error;
	}
}

/** Whether the flags start a new session, which needs nothing from the store to begin. */
function startsNewSession(parsed: Args): boolean {
	return (
		parsed.import === undefined &&
		!parsed.noSession &&
		parsed.fork === undefined &&
		parsed.session === undefined &&
		!parsed.resume &&
		!parsed.continue &&
		parsed.sessionId === undefined
	);
}

/**
 * A new session on a storage adapter, such as PostgreSQL, starts on an in-memory store at once, while the adapter's
 * store opens in the background; the session then moves there with all its entries, in order. Startup never waits on
 * the store's connection or its table checks. A failed open leaves the session in memory, unsaved, until
 * something that needs the store opens it again.
 */
async function createSessionManagerOpeningStoreLater(
	cwd: string,
	storageOptions: SessionStorageOptions,
	selection: Extract<StorageSelection, { kind: "adapter" }>,
	reserve: ReserveCliSession | undefined,
): Promise<SessionManager> {
	// No released-history files: nothing of this session is kept outside the store its settings select.
	const provisional: SessionStore = new MemorySessionStore(createSessionCwdMatcherAsync);
	let manager: SessionManager;
	try {
		manager = await createProvisionalSession(provisional, cwd, undefined, reserve);
	} catch (error) {
		await closeStoreAfter(provisional, error);
		throw error;
	}
	const binding = bindSessionStoreLater(manager, {
		open: () => resolveSessionStore(cwd, storageOptions),
		holdOpen: (store, sessionId) => acquireSessionOpenMarker(sessionId, { store, agentDir: getAgentDir() }),
		onUnsaved: (error) => console.error(chalk.yellow(terminalDisplayText(sessionNotSavedMessage(error)))),
	});
	const closeProvisional = provisional.close.bind(provisional);
	let closing: Promise<void> | undefined;
	provisional.close = () => {
		closing ??= (async () => {
			try {
				await binding.close();
			} finally {
				await closeProvisional();
			}
		})();
		return closing;
	};
	ownedSessionManagerStores.set(manager, provisional);
	initialStorageKeys.set(manager, storageSelectionKey(selection, getAgentDir()));
	return manager;
}

/** What an exit says when the session's store never opened, with the store's own error and its fix. */
export function sessionNotSavedMessage(error: unknown): string {
	return `This session was not saved: ${sessionStoreFailureText(error)}`;
}

async function createSessionManagerWithStore(
	parsed: Args,
	cwd: string,
	settingsManager: SettingsManager,
	store: SessionStore,
	progress?: SessionOpeningProgress,
	reserve?: ReserveCliSession,
	probed?: ProbedHeader,
	keepReadHoldFor?: string,
): Promise<SessionManager> {
	if (parsed.import !== undefined) {
		const manager = await SessionManager.importFromJsonl(
			resolvePath(parsed.import, cwd),
			cwd,
			store,
			(id) => reserve?.(id, store) ?? Promise.resolve(),
		);
		const summary = describeSessionParentRepairs(manager.getImportRepairs());
		if (summary !== undefined && !isInteractiveEngineChild()) console.error(summary);
		return manager;
	}
	if (parsed.noSession) return createProvisionalSession(store, cwd, parsed.sessionId, reserve);

	if (parsed.fork !== undefined) {
		if (parsed.sessionId !== undefined) {
			await reserve?.(parsed.sessionId, store);
			const existingTarget = await findLocalSessionByExactId(parsed.sessionId, cwd, store);
			if (existingTarget) {
				progress?.pause();
				const message = `Session already exists with id '${parsed.sessionId}'`;
				console.error(chalk.red(message));
				return exitOpeningSession(progress, message);
			}
		}

		const resolved = await resolveSessionId(parsed.fork, cwd, store);

		switch (resolved.type) {
			case "local":
			case "global":
				return forkSessionOrExit(resolved.id, cwd, store, parsed.sessionId, progress, reserve);
			case "error":
			case "not_found": {
				const message =
					resolved.type === "error"
						? resolved.message
						: resumeNotFoundError(resolved.arg, store.descriptor).message;
				progress?.pause();
				console.error(chalk.red(`Error: ${message}`));
				return exitOpeningSession(progress, message);
			}
		}
	}

	if (parsed.session !== undefined) {
		const resolved = await resolveSessionId(parsed.session, cwd, store, probed);

		switch (resolved.type) {
			case "local":
				return openSessionOrExit(resolved.id, store, progress, reserve, keepReadHoldFor);

			case "global": {
				const opened = await openSessionOrExit(resolved.id, store, progress, reserve, keepReadHoldFor);
				if (!existsSync(resolved.cwd)) {
					return opened;
				}
				// The opened session does not run here, whatever the answer: its open mark goes before the question.
				await releaseSessionManagerReadHold(opened);
				progress?.pause();
				console.log(chalk.yellow(`Session found in different project: ${resolved.cwd}`));
				const shouldFork = await confirmStartupQuestion("Fork this session into current directory?");
				if (!shouldFork) {
					console.log(chalk.dim("Aborted."));
					return exitOpeningSession(progress);
				}
				progress?.phase("Forking saved session");
				return forkSessionOrExit(resolved.id, cwd, store, undefined, progress, reserve);
			}
			case "error":
			case "not_found": {
				const message =
					resolved.type === "error"
						? resolved.message
						: resumeNotFoundError(resolved.arg, store.descriptor).message;
				progress?.pause();
				console.error(chalk.red(`Error: ${message}`));
				return exitOpeningSession(progress, message);
			}
		}
	}

	if (parsed.resume) {
		progress?.pause();
		initTheme(settingsManager.getTheme(), true);
		try {
			const { selectSession } = await import("./cli/session-picker.js");
			const selected = await selectSession(
				(onProgress) => SessionManager.list(cwd, store, onProgress),
				(onProgress) => SessionManager.listAll(store, onProgress),
				settingsManager,
				store.descriptor.adapter === "jsonl" ? undefined : (id) => deleteSessionFromPicker(store, id),
			);
			if (selected === null) {
				console.log(chalk.dim("No session selected"));
				return exitOpeningSession(progress);
			}
			progress?.phase("Reading saved history");
			return openSessionOrExit(selected.id, store, progress, reserve, keepReadHoldFor);
		} finally {
			stopThemeWatcher();
		}
	}

	if (parsed.continue) {
		const recent = await timeStep("find recent", "resume", () =>
			findMostRecentResumable(store, { cwd: resolvePath(cwd) }),
		);
		if (recent === undefined) return createProvisionalSession(store, cwd, undefined, reserve);
		await reserve?.(recent.id, store);
		return timeStep("session read", "resume", () => openSessionToRun(store, recent.id, keepReadHoldFor));
	}

	if (parsed.sessionId !== undefined) {
		const existingSession = await findLocalSessionByExactId(parsed.sessionId, cwd, store);
		if (existingSession) {
			return openSessionOrExit(existingSession.id, store, progress, reserve, keepReadHoldFor);
		}
		progress?.pause();
		console.error(chalk.yellow(`No session found with id '${parsed.sessionId}'; creating a new session.`));
	}

	return createProvisionalSession(store, cwd, parsed.sessionId, reserve);
}

async function promptStartupSelector(
	title: string,
	options: readonly string[],
	settingsManager: SettingsManager,
): Promise<string | undefined> {
	const { showStartupSelector } = await import("./cli/startup-ui.ts");
	return showStartupSelector(
		settingsManager,
		title,
		options.map((option) => ({ label: option, value: option })),
	);
}

export async function promptForMissingSessionCwd(
	issue: SessionCwdIssue,
	settingsManager: SettingsManager,
): Promise<MissingSessionCwdChoice | undefined> {
	const options = getMissingSessionCwdOptions(issue);
	const label = await promptStartupSelector(
		formatMissingSessionCwdPrompt(issue),
		options.map((option) => option.label),
		settingsManager,
	);
	return options.find((option) => option.label === label)?.value;
}

/**
 * Opens a session whose stored cwd is missing in the current cwd, as `choice` asks. `continue` runs it there without
 * storing the choice. `fork` copies it into the current cwd as a new session in the store it came from, like `--session
 * <id>` does for a session of another project, and leaves the original untouched. Cancelling exits the process.
 */
export async function openSessionInCurrentCwdOrExit(
	sessionManager: SessionManager,
	issue: SessionCwdIssue,
	choice: MissingSessionCwdChoice | undefined,
	progress?: StartupProgress,
	reserve?: ReserveCliSession,
): Promise<SessionManager> {
	switch (choice) {
		case "continue":
			// The session is read again for its new cwd, under a mark of its own: the first read's mark goes first.
			await releaseSessionManagerReadHold(sessionManager);
			return sessionManager.openSessionById(sessionManager.getSessionId(), issue.fallbackCwd, undefined, {
				history: "tail",
			});
		case "fork":
			// The original session does not run here: its open mark goes before the fork.
			await releaseSessionManagerReadHold(sessionManager);
			return forkIntoCurrentCwd(sessionManager, issue.fallbackCwd, progress, reserve);
		case undefined:
			await releaseSessionManagerReadHold(sessionManager);
			process.exit(0);
	}
}

async function forkIntoCurrentCwd(
	sessionManager: SessionManager,
	cwd: string,
	progress?: StartupProgress,
	reserve?: ReserveCliSession,
): Promise<SessionManager> {
	const forked = await forkSessionOrExit(
		sessionManager.getSessionId(),
		cwd,
		sessionManager.getSessionStore(),
		undefined,
		progress,
		reserve,
	);
	const store = ownedSessionManagerStores.get(sessionManager);
	if (store !== undefined) ownedSessionManagerStores.set(forked, store);
	return forked;
}

/** The storage selection a CLI resume reads sessions from, or undefined when an SDK store instance was given. */
export function cliSessionStorageSelection(
	parsed: Args,
	cwd: string,
	settingsManager: SettingsManager,
	sessionStore?: SessionStore | StorageSelection,
): StorageSelection | undefined {
	const selection = selectSessionStorageWithSettings(cwd, {
		sessionStore,
		settings: settingsManager.getSettings(),
		noSession: parsed.noSession,
		sessionDir: parsed.sessionDir,
		sessionStorePath: parsed.sessionStorePath,
		sessionPrefix: parsed.sessionPrefix,
	});
	return "load" in selection ? undefined : selection;
}

/** An id no session has, for probing storage when the resume names none. */
const PROBE_SESSION_ID = "00000000-0000-7000-8000-000000000000";

/** Stores whose read connection a resume opened before the session's read: see {@link openReaderEarly}. */
const readersOpenedEarly = new WeakSet<SessionStore>();

/**
 * Starts opening `store`'s read connection, for a read of a saved session that comes soon, so that on a network
 * database its handshake runs beside the lookup and claim before that read.
 */
function openReaderEarly(store: SessionStore): void {
	if ((store as { openReaderEarly?: () => boolean }).openReaderEarly?.() === true) readersOpenedEarly.add(store);
}

/**
 * Closes the store of an open that failed. A store whose read connection the resume opened early closes in the
 * background, so the failure, such as a session that another process holds, does not wait for a connection that the
 * resume did not use.
 */
async function closeFailedStore(store: SessionStore, failure: unknown): Promise<void> {
	// The failure goes on to the caller; a close that fails in the background has nobody to tell.
	if (readersOpenedEarly.has(store)) void closeStoreAfter(store, failure).catch(() => {});
	else await closeStoreAfter(store, failure);
}

/**
 * Open the store and prove it answers before the real lookup, using that same store for the rest of the session. The
 * probe reads the header of the session the resume names, which the lookup then takes from it.
 */
async function openProbedSessionStorage(
	cwd: string,
	selection: Extract<StorageSelection, { kind: "adapter" }>,
	agentDir: string,
	sessionId: string | undefined,
	timeoutMs: number,
): Promise<{ readonly store: SessionStore; readonly probed?: ProbedHeader }> {
	const probing = (async () => {
		const store = await resolveSessionStore(cwd, { agentDir, sessionStore: selection });
		try {
			openReaderEarly(store);
			const header = await store.readHeader(sessionId ?? PROBE_SESSION_ID);
			return { store, ...(sessionId === undefined ? {} : { probed: { sessionId, header } }) };
		} catch (error) {
			await closeFailedStore(store, error);
			throw error;
		}
	})();
	try {
		return await withResumeLookupDeadline(
			probing,
			{ subject: "session", id: sessionId ?? null, storage: selection.module },
			timeoutMs,
		);
	} catch (error) {
		// If the probe finishes after the deadline, nobody will take ownership of its store.
		void probing.then(
			({ store }) => closeStoreAfter(store, error),
			() => undefined,
		);
		throw error;
	}
}

export interface OpenCliSessionOptions {
	readonly agentDir: string;
	/** How long the lookup waits for shared storage to answer. Default {@link RESUME_CATALOG_TIMEOUT_MS}. */
	readonly catalogTimeoutMs?: number;
	readonly sessionStorage?: SessionStore | StorageSelection;
	/** Whether the project at a restored worktree is trusted, which building its blueprints requires. */
	readonly trusted: (worktree: string) => boolean | Promise<boolean>;
	readonly io?: ResumePreflightIo;
	/** `"skip"` in the interactive engine child, whose host already built the blueprints of this resume. */
	readonly blueprints?: "build" | "skip";
	/**
	 * Whether a user interface shows the session (default true). Without one, a resume that restores a worktree opens
	 * the session while its blueprint build runs, unless `resume.waitForBlueprint` is set.
	 */
	readonly interactive?: boolean;
	/** Shows the slow steps of opening and preparing the session; told `done()` once the session is ready. */
	readonly progress?: SessionOpeningProgress;
	/** Restored worktrees whose blueprint build waits for the session's own trust decision (#5693). */
	readonly trustDecidedLater?: PrepareSessionResumeOptions["trustDecidedLater"];
	/** Entries from which a history is announced before it loads. Default {@link EAGER_HISTORY_ENTRIES}. */
	readonly eagerHistoryEntries?: number;
	/** The isolated engine can open a session already claimed by the host that is starting it. */
	readonly hostClaimPid?: number;
	/**
	 * Whether a new session on a storage adapter may start on an in-memory store while the adapter's store opens in the
	 * background: true for an interactive terminal, whose session moves there once the TUI is up.
	 */
	readonly storeOpensLater?: boolean;
	/**
	 * Whether this process admits the resumed session itself (`createAgentSession` with the same agent directory): the
	 * read's open mark then stays for that admission, which takes it over without a round trip.
	 */
	readonly keepReadHold?: boolean;
}

export interface OpenedCliSession {
	readonly sessionManager: SessionManager;
	readonly notices: readonly ResumeNotice[];
	/** Hold until an AgentSession takes over, or release if startup fails. */
	readonly releaseClaim: () => Promise<void>;
	readonly reserveClaim: ReserveCliSession;
}

/**
 * Opens the session the CLI flags select and, for a resume, prepares its checkout on this machine. A resume first
 * checks storage preconditions; a lookup that cannot reach storage fails as {@link ResumeCatalogUnavailableError}.
 * Persisted sessions are claimed before writing or restoring their checkouts. When another process holds the claim,
 * startup fails as {@link SessionAlreadyOpenError}, having changed nothing (#5135). On failure or cancellation the
 * claim is released and any store opened here is closed.
 */
export async function openCliSession(
	parsed: Args,
	cwd: string,
	settingsManager: SettingsManager,
	options: OpenCliSessionOptions,
): Promise<OpenedCliSession | "cancelled"> {
	const resuming = parsed.session !== undefined || parsed.resume === true || parsed.continue === true;
	const selection = resuming
		? cliSessionStorageSelection(parsed, cwd, settingsManager, options.sessionStorage)
		: undefined;
	const progress = options.progress;
	if (parsed.resume) progress?.phase("Finding saved sessions");
	else if (parsed.fork !== undefined) progress?.phase("Forking saved session");
	else if (parsed.import !== undefined) progress?.phase("Importing saved session");
	else if (resuming || parsed.sessionId !== undefined) progress?.phase("Reading session history");
	else if (progress?.beforeExit) progress.phase("Starting session");
	if (selection !== undefined) {
		await checkResumeStoragePreconditions(
			"cli",
			[{ domain: "sessions", selection }],
			options.agentDir,
			options.io,
		).catch((error: unknown) => {
			progress?.done();
			throw error;
		});
	}
	const probe =
		selection?.kind === "adapter"
			? { selection, agentDir: options.agentDir, timeoutMs: options.catalogTimeoutMs ?? RESUME_CATALOG_TIMEOUT_MS }
			: undefined;
	let reservedId: string | undefined;
	let releaseClaim: (() => Promise<void>) | undefined;
	const reserveClaim: ReserveCliSession = async (sessionId, store) => {
		if (store instanceof MemorySessionStore || reservedId === sessionId) return;
		const release = await timeStep("claim", "resume", () =>
			acquireLiveSessionClaim(sessionId, {
				agentDir: options.agentDir,
				hostPid: options.hostClaimPid,
			}),
		);
		await releaseClaim?.();
		releaseClaim = release;
		reservedId = sessionId;
	};
	const open = () =>
		createSessionManager(
			parsed,
			cwd,
			undefined,
			settingsManager,
			options.sessionStorage,
			probe,
			progress,
			reserveClaim,
			options.storeOpensLater === true,
			options.keepReadHold === true ? options.agentDir : undefined,
		);
	const sessionManager = await (progress !== undefined &&
	(resuming || parsed.fork !== undefined || parsed.sessionId !== undefined || parsed.import !== undefined)
		? withHistoryLoadObserver((entries) => {
				if (progress.beforeExit || entries >= (options.eagerHistoryEntries ?? EAGER_HISTORY_ENTRIES)) {
					progress.phase(historyLoadingMessage(entries), entries);
				}
			}, open)
		: open()
	).catch(async (error: unknown) => {
		progress?.done();
		await releaseClaim?.();
		throw resuming ? resumeLookupError(error, "session", parsed.session ?? null) : error;
	});
	const owned = options.sessionStorage === undefined || !("load" in options.sessionStorage);
	const release = async (failure?: unknown) => {
		// The session's open mark goes before its store closes: a closed store cannot remove it.
		await releaseSessionManagerReadHold(sessionManager);
		await releaseClaim?.();
		if (owned) await closeStoreAfter(sessionManager.getSessionStore(), failure);
	};
	const prepared = await timeStep("prepare", "resume", () =>
		prepareSessionResume(sessionManager, {
			...sessionResumeOptions("cli", cwd, options.agentDir, settingsManager, options.trusted, options.interactive),
			io: options.io,
			trustDecidedLater: options.trustDecidedLater,
			blueprints: resuming || parsed.fork !== undefined ? options.blueprints : "skip",
			onProgress: options.progress?.phase,
		}),
	)
		.catch(async (error: unknown) => {
			await release(error);
			throw error;
		})
		.finally(() => options.progress?.done());
	if (prepared.status === "cancelled") {
		await release();
		return "cancelled";
	}
	// A session that the preparation replaced does not run: its open mark goes now.
	if (prepared.sessionManager !== sessionManager) await releaseSessionManagerReadHold(sessionManager);
	return {
		sessionManager: prepared.sessionManager,
		notices: [...prepared.notices, ...parentHistoryNotices(prepared.sessionManager)],
		reserveClaim,
		// The caller releases the claim once the session runs, or when its start fails: a mark the session's start did
		// not take over goes first, before anything closes the store.
		releaseClaim: async () => {
			await releaseSessionManagerReadHold(prepared.sessionManager);
			await releaseClaim?.();
		},
	};
}

/** The progress of opening a session that an interactive host shows on its terminal before the TUI paints (#4660). */
export function createResumeProgress(
	appMode: AppMode,
	interactiveEngineChild: boolean,
	stderr: StartupProgressTerminal,
	themeSetting?: string,
): StartupProgress | undefined {
	return appMode === "interactive" && !interactiveEngineChild && stderr.isTTY === true
		? createStartupProgress(stderr, themeSetting)
		: undefined;
}

/** A history this long is worth showing its entry count while it loads. */
export const EAGER_HISTORY_ENTRIES = 100_000;

/**
 * The resume notices print-like modes report with the startup diagnostics. Interactive mode shows them in the TUI
 * instead, and the isolated interactive engine leaves them to the host that prepared the same resume and shows them,
 * so they are not reported twice (#4660).
 */
export function startupResumeDiagnostics(
	appMode: AppMode,
	notices: readonly ResumeNotice[],
	interactiveEngineChild = false,
): readonly ResumeNotice[] {
	return appMode === "interactive" || interactiveEngineChild ? [] : notices;
}

/**
 * Closes `store` once the work that opened it ended. After `failure`, a close failure is kept as the failure's
 * `cleanupCause` instead of replacing it; without one, it is thrown.
 */
export async function closeStoreAfter(store: Pick<SessionStore, "close">, failure?: unknown): Promise<void> {
	try {
		await store.close();
	} catch (cleanup) {
		if (failure === undefined) throw cleanup;
		if (failure instanceof Error)
			Object.defineProperty(failure, "cleanupCause", { value: cleanup, enumerable: false });
	}
}

/**
 * Whether the CLI trusts the project at a restored worktree, which building its blueprints requires: the
 * `--approve`/`--deny` override, else the saved decision for that path, else the default trust setting.
 */
export function cliResumeTrust(
	override: boolean | undefined,
	trustStore: Pick<ProjectTrustStore, "get">,
	defaultTrust: DefaultProjectTrust,
): (worktree: string) => boolean {
	return (worktree) => override ?? trustStore.get(worktree) ?? defaultTrust === "always";
}
