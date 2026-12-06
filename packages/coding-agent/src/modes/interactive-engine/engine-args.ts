import type { Args } from "../../cli/args.ts";
import type { SessionManager } from "../../core/session-manager.ts";
import { ENGINE_SESSION_STORAGE_FLAG, getEngineSessionStorage } from "../../core/session-storage.js";
import { resolvePath } from "../../utils/paths.ts";

export interface InteractiveEngineResourcePaths {
	extensions?: readonly string[];
	promptTemplates?: readonly string[];
	skills?: readonly string[];
	themes?: readonly string[];
}

function appendValue(args: string[], flag: string, value: boolean | number | string | undefined): void {
	if (value === undefined || value === false) return;
	args.push(flag);
	if (value !== true) args.push(String(value));
}

function appendValues(args: string[], flag: string, values: readonly string[] | undefined): void {
	for (const value of values ?? []) args.push(flag, value);
}

export function buildInteractiveEngineArgs(
	parsed: Args,
	sessionManager: SessionManager,
	resources: InteractiveEngineResourcePaths,
): string[] {
	const args: string[] = [];
	const storage = getEngineSessionStorage(sessionManager.getSessionStore());
	if (storage) args.push(ENGINE_SESSION_STORAGE_FLAG, JSON.stringify(storage));
	if (parsed.noSession || !sessionManager.isPersisted()) {
		args.push("--no-session");
		if (parsed.import !== undefined) args.push("--import", resolvePath(parsed.import));
	} else args.push("--session", sessionManager.getSessionId());
	appendValue(
		args,
		"--session-dir",
		sessionManager.getSessionStore().descriptor.adapter === "jsonl" ? sessionManager.getSessionDir() : undefined,
	);
	if (parsed.storage) {
		const { flag, value } = parsed.storage;
		args.push(flag, flag === "--storage-file" ? resolvePath(value) : value);
	}
	if (parsed.snapshotsEnabled !== undefined) args.push(parsed.snapshotsEnabled ? "--snapshots" : "--no-snapshots");
	appendValue(args, "--snapshots-storage", parsed.snapshotsStorage);
	appendValue(
		args,
		"--snapshots-credential-file",
		parsed.snapshotsCredentialFile === undefined ? undefined : resolvePath(parsed.snapshotsCredentialFile),
	);
	appendValue(args, "--snapshots-base-storage", parsed.snapshotsBaseStorage);
	appendValue(
		args,
		"--snapshots-base-credential-file",
		parsed.snapshotsBaseCredentialFile === undefined ? undefined : resolvePath(parsed.snapshotsBaseCredentialFile),
	);
	appendValue(args, "--snapshots-chain", parsed.snapshotsChain);
	appendValue(args, "--snapshots-engine", parsed.snapshotsEngine);
	appendValue(args, "--provider", parsed.provider);
	appendValue(args, "--model", parsed.model);
	appendValue(args, "--thinking", parsed.thinking);
	appendValue(args, "--system-prompt", parsed.systemPrompt);
	appendValues(args, "--append-system-prompt", parsed.appendSystemPrompt);
	if (parsed.models) appendValue(args, "--models", parsed.models.join(","));
	if (parsed.fallbackModels) args.push("--fallback-models", parsed.fallbackModels.join(","));
	appendValue(args, "--no-fallback", parsed.noFallback);
	if (parsed.tools) appendValue(args, "--tools", parsed.tools.join(","));
	if (parsed.excludeTools) appendValue(args, "--exclude-tools", parsed.excludeTools.join(","));
	appendValue(args, "--no-tools", parsed.noTools);
	appendValue(args, "--no-builtin-tools", parsed.noBuiltinTools);
	appendValues(args, "--extension", resources.extensions);
	appendValue(args, "--no-extensions", parsed.noExtensions);
	appendValue(args, "--no-builtin-extensions", parsed.noBuiltinExtensions);
	appendValue(args, "--no-mcp", parsed.noMcp);
	appendValues(args, "--skill", resources.skills);
	appendValue(args, "--no-skills", parsed.noSkills);
	appendValues(args, "--prompt-template", resources.promptTemplates);
	appendValue(args, "--no-prompt-templates", parsed.noPromptTemplates);
	appendValues(args, "--theme", resources.themes);
	appendValue(args, "--no-themes", parsed.noThemes);
	appendValue(args, "--no-context-files", parsed.noContextFiles);
	appendValue(args, "--offline", parsed.offline);
	appendValue(args, "--debug", parsed.debug);
	appendValue(args, "--verbose", parsed.verbose);
	if (parsed.projectTrustOverride !== undefined) {
		args.push(parsed.projectTrustOverride ? "--approve" : "--no-approve");
	}
	for (const [name, value] of parsed.unknownFlags) args.push(value === true ? `--${name}` : `--${name}=${value}`);
	return args;
}
