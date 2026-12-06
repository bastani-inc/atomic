import { join, resolve } from "node:path";
import { getAgentDir } from "../../config.js";
import type { SessionManager } from "../session-manager.ts";
import type { SettingsManager } from "../settings-manager.ts";
import { timeStep } from "../timings.ts";
import { ProjectTrustStore } from "../trust-manager.ts";
import type { BlueprintBuildConfig } from "./blueprint/build.ts";
import { enclosingRepositoryRoot, recordBlueprintContext, setUpResumedBlueprints } from "./blueprint/resume.ts";
import type { ResumeEntryPoint } from "./errors.ts";
import type { ResumePreflightIo } from "./preflight.ts";

export interface ResumeNotice {
	readonly type: "info" | "warning";
	readonly message: string;
}

/** A fork into a different store does not publish an address or credentials for its source. */
export function parentHistoryNotices(manager: Pick<SessionManager, "getHeader">): ResumeNotice[] {
	return manager.getHeader()?.parentInOtherStore
		? [{ type: "info", message: "Parent history is in its original store or is no longer available." }]
		: [];
}

export interface PrepareSessionResumeOptions {
	readonly entryPoint: ResumeEntryPoint;
	readonly launchCwd: string;
	readonly blueprint: Omit<BlueprintBuildConfig, "storeDir">;
	readonly storeDir?: string;
	readonly io?: ResumePreflightIo;
	readonly sessionDirectory?: string;
	readonly signal?: AbortSignal;
	readonly blueprints?: "build" | "skip";
	readonly onNotices?: (notices: readonly ResumeNotice[]) => void;
	readonly onProgress?: (message: string) => void;
	readonly waitForBlueprint?: "prompt" | "tools";
	readonly trustDecidedLater?: {
		readonly applies: (root: string) => Promise<boolean>;
		readonly decided: Promise<void>;
	};
}

export type PreparedSessionResume =
	| { readonly status: "cancelled" }
	| {
			readonly status: "ready";
			readonly sessionManager: SessionManager;
			readonly notices: readonly ResumeNotice[];
			readonly blueprintNotices: readonly ResumeNotice[];
			readonly blueprintContext: string | undefined;
	  };

/**
 * Prepares a resumed session on this host: describes blueprints in place without restoring legacy git worktree
 * snapshots (blockdiff snapshots restore in place via `core/snapshots/restore.ts`, and pre-0.11.0 git-format
 * snapshots are left untouched here for lazy deletion after the first prompt).
 */
export async function prepareSessionResume(
	sessionManager: SessionManager,
	options: PrepareSessionResumeOptions,
): Promise<PreparedSessionResume> {
	options.signal?.throwIfAborted();
	const storeDir = resolve(options.storeDir ?? resumeStoreDir(options.blueprint.agentDir));
	const blueprintContext = await timeStep("blueprints", "resume", () =>
		describeBlueprintsInPlace(sessionManager, storeDir, options),
	);
	return { status: "ready", sessionManager, notices: [], blueprintNotices: [], blueprintContext };
}

/**
 * Where a woken session continues: describes blueprints in place and returns the opened session.
 */
export async function continueSessionWhereItWorked(
	opened: SessionManager,
	options: PrepareSessionResumeOptions,
	_reopen?: (cwd: string) => Promise<SessionManager>,
): Promise<SessionManager> {
	options.signal?.throwIfAborted();
	const storeDir = resolve(options.storeDir ?? resumeStoreDir(options.blueprint.agentDir));
	await describeBlueprintsInPlace(opened, storeDir, options);
	return opened;
}

async function describeBlueprintsInPlace(
	sessionManager: SessionManager,
	storeDir: string,
	options: PrepareSessionResumeOptions,
): Promise<string | undefined> {
	if (options.blueprints === "skip") return undefined;
	const root = await enclosingRepositoryRoot(resolve(sessionManager.getCwd()));
	const blueprints = await setUpResumedBlueprints({
		restored: [],
		inPlace: root === undefined ? [] : [{ root, remotes: [] }],
		config: { ...options.blueprint, storeDir },
		signal: options.signal,
	});
	await recordBlueprintContext(sessionManager, blueprints.context);
	return blueprints.context;
}

/**
 * Whether a worktree is trusted to run its blueprints outside the CLI: the decision saved in `agentDir` for
 * that path, else the default trust setting.
 */
export function savedProjectTrust(
	agentDir: string,
	settings: Pick<SettingsManager, "getDefaultProjectTrust">,
): (worktree: string) => boolean {
	const trustStore = new ProjectTrustStore(agentDir);
	return (worktree) => trustStore.get(worktree) ?? settings.getDefaultProjectTrust() === "always";
}

export function savedProjectTrustAsync(
	agentDir: string,
	settings: Pick<SettingsManager, "getDefaultProjectTrust">,
): (worktree: string) => Promise<boolean> {
	const trustStore = new ProjectTrustStore(agentDir);
	return async (worktree) => (await trustStore.getAsync(worktree)) ?? settings.getDefaultProjectTrust() === "always";
}

/** Where the blueprint build ledger and logs live for `agentDir`. */
export function resumeStoreDir(agentDir: string = getAgentDir()): string {
	return join(agentDir, "worktree-snapshots");
}

export function sessionResumeOptions(
	entryPoint: ResumeEntryPoint,
	launchCwd: string,
	agentDir: string,
	settingsManager: Pick<SettingsManager, "getResumeWaitForBlueprint">,
	trusted: (worktree: string) => boolean | Promise<boolean>,
	interactive = true,
): PrepareSessionResumeOptions {
	return {
		entryPoint,
		launchCwd,
		blueprint: { agentDir, trusted },
		storeDir: resumeStoreDir(agentDir),
		waitForBlueprint: settingsManager.getResumeWaitForBlueprint(interactive),
	};
}
