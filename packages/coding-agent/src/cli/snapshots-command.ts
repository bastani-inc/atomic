/**
 * `atomic snapshots` CLI command for disk-image worktree snapshots. Run `atomic snapshots --help` for every
 * subcommand and option. Usage mistakes print one line and exit 2; failures print one line and exit 1.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { APP_NAME } from "../config.js";
import { SettingsManager } from "../core/settings-manager.ts";
import {
	CachedSnapshotObjectStore,
	collectSnapshotStoreGarbage,
	DEFAULT_SNAPSHOT_GRACE_SECONDS,
	ENV_SNAPSHOTS_MOUNT_HELPER,
	formatSnapshotSettingSource,
	isSnapshotConfigError,
	isSnapshotStoreError,
	MIN_SAFE_SNAPSHOT_GRACE_SECONDS,
	openSnapshotObjectStore,
	parseAllowedSettingsSources,
	parseSnapshotStorageUrl,
	probeSnapshotStorage,
	type SnapshotStorageProbeResult,
	snapshotStorageError,
	toOpenSnapshotObjectStoreOptions,
} from "../core/snapshot-storage/index.js";
import { verifyLocalBaseCache } from "../core/snapshots/base-image.js";
import {
	ensureSnapshotBase,
	forkSnapshot,
	formatBytesHuman,
	initSnapshotWorktreeInternal,
	isSnapshotError,
	listSnapshotGenerations,
	platformImageFormat,
	prepareSnapshotBase,
	readChainMarker,
	resolveMountController,
	resolveWorktreeStateDir,
	restoreSnapshotInternal,
	SnapshotError,
	saveSnapshotInternal,
	snapshotHeadInternal,
	snapshotStatusInternal,
	toSnapshotError,
} from "../core/snapshots/index.js";
import type { SnapshotSaveEvent, SnapshotSaveReport, SnapshotStatusReport } from "../core/snapshots/types.js";
import { projectTrust } from "../core/storage/storage-status.js";

const HELP = `Usage:
  ${APP_NAME} snapshots status [--check] [--json] [--worktree <dir>] [--snapshots | --no-snapshots] [--storage <url>] [--base-storage <url>] [--chain <chain-id>]
  ${APP_NAME} snapshots on [--storage <url>] [--project]
  ${APP_NAME} snapshots off [--project]
  ${APP_NAME} snapshots storage <url> [--project]
  ${APP_NAME} snapshots base create [--repo <url|path>] [--ref <ref>] [--source-image <path>] [--size <bytes>] [--env-hash <hash>] [--storage <url>] [--base-storage <url>] [--json]
  ${APP_NAME} snapshots base ensure <baseId> [--verify-base] [--storage <url>] [--base-storage <url>] [--json]
  ${APP_NAME} snapshots base seed <file|baseId> [--storage <url>] [--base-storage <url>] [--json]
  ${APP_NAME} snapshots base verify [--all] [--json]
  ${APP_NAME} snapshots init --base <baseId> [--worktree <dir>] [--chain <chain-id>] [--image <path>] [--mount-helper <path>] [--expect <file|json>] [--expect-generation 0] [--head-must-be 0] [--storage <url>] [--base-storage <url>] [--json]
  ${APP_NAME} snapshots save [--worktree <dir>] [--chain <chain-id>] [--new-chain] [--base <baseId>] [--image <path>] [--base-image <path>] [--mount-helper <path>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--engine <mode>] [--scan-secrets-file <path>] [--json | --json-events]
  ${APP_NAME} snapshots restore [--chain <chain-id>] [--generation <n>] [--force] [--expect <file|json>] [--expect-generation <n>] [--head-must-be <n> [--skip-unacknowledged]] [--mount-helper <path>] [--from-chain <chain-id> --new-chain] [--into <dir>] [--image <path>] [--verify-base] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--json]
  ${APP_NAME} snapshots head [--worktree <dir>] [--chain <chain-id>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--json]
  ${APP_NAME} snapshots list [--worktree <dir>] [--chain <chain-id>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--json]
  ${APP_NAME} snapshots rollback (--generation <n> | --snapshot <id>) [--worktree <dir>] [--chain <chain-id>] [--force] [--expect <file|json>] [--expect-generation <n>] [--head-must-be <n>] [--mount-helper <path>] [--into <dir>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--json]
  ${APP_NAME} snapshots fork (--from-chain <chain-id> [--generation <n>] | --new-chain) [--chain <new-chain-id>] [--from-storage <url>] [--from-credential-file <path>] [--mount-helper <path>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--into <dir>] [--json]
  ${APP_NAME} snapshots detach --image <path> [--mount-helper <socket>] [--json]
  ${APP_NAME} snapshots collect [--dry-run] [--grace <seconds>] [--no-active-writers] [--storage <url>] [--credential-file <path>] [--json]

Commands:
  status   Show whether worktree snapshots are turned on and whether they are being saved, the storage URL, the
           chain, image format, engine and file system, size limits, compression, turn-end support, a warning when
           this worktree is behind the stored head, notices for removed pre-0.11 settings, and the last snapshot.
           Pass --check to write and read one fixed key under the storage prefix.
  on       Turn worktree snapshots on in global settings (or project settings with --project).
  off      Turn worktree snapshots off in global settings (or project settings with --project).
  storage  Validate and save snapshots.storage (az://, abfss://, https://<acct>.blob.core.windows.net/...,
           s3://, gs://, or file://) without storing any credentials.
  base     Create, ensure (download + verify into baseCacheDir), or seed a prepared disk-image base.
           \`base verify\` re-hashes the cached bases that are due (all of them with --all) and removes any
           that no longer match.
  init     Clone a prepared base image into an empty worktree folder and mount it ready for snapshots. Run it
           from outside that folder (--worktree <dir>), then cd into it.
  save     Quiesce the worktree image, compute chunked .bdiff against its base, upload durably, and
           advance the fenced chain head. Pass --new-chain to recover when a head is missing.
  restore  Download the verified base + chunks, apply onto a reflink clone of the base, and mount.
           Pass --generation <n> to restore a specific generation, or --from-chain <chain-id> --new-chain to fork.
           Pass --force to replace a local image that has unsaved changes.
  head     Show whether this worktree matches the stored chain head, with the head's metadata (including attestation).
  list     List every retained generation on a chain (plus store head summary and attestation).
  rollback Publish a new generation equal to an earlier generation (after mount succeeds) under the usual fence.
  fork     Start a new chain (generation 1) from a stored generation (--from-chain) or this worktree (--new-chain).
  detach   Ask the mount helper to detach one image, for example to clean up after a host run that was killed.
           It needs --mount-helper (or ATOMIC_SNAPSHOTS_MOUNT_HELPER).
  collect  Run mark-and-sweep garbage collection on snapshot storage, deleting unreferenced data
           objects older than --grace seconds (default ${DEFAULT_SNAPSHOT_GRACE_SECONDS}, at least ${MIN_SAFE_SNAPSHOT_GRACE_SECONDS}). Pass --dry-run to preview.
           --no-active-writers: you assert that no save runs against this storage while collect runs; it allows
           a shorter --grace and stores that can't refuse a stale delete.

Options:
  --worktree <dir>      The worktree folder (default: the current directory). Use it to save or inspect a worktree
                        without making it your shell's current directory.
  --base-storage <url>  Separate snapshot storage for shared prepared bases (default: --storage).
  --base-credential-file <path>  Credential file for --base-storage.
  --from-storage <url>  (fork) Read the source chain from other storage.
  --from-credential-file <path>  (fork) Credential file for --from-storage; it needs --from-storage.
  --expect <file|json>  (init, restore, rollback) The record the mount helper checks before it attaches: a file
                        holding it, or the value itself. With a mount helper it must be JSON.
  --expect-generation <n>  (init, restore, rollback) The generation that record names; any other generation refuses
                        before anything is mounted. init accepts only 0.
  --head-must-be <n>    (init, restore, rollback) Refuse unless the stored chain head is generation <n> (0 = no head),
                        before anything is mounted or written. init accepts only 0.
  --skip-unacknowledged  (restore, with --head-must-be) Restore an older --generation over that newer head: its
                        files become the next generation. Without it, restore refuses rather than replace the head.
  --scan-secrets-file <path>  (save) A file listing values that must never be uploaded: JSON {"values": ["..."]},
                        mode 0600, owned by you. Before uploading, save reads every changed part of the image and
                        refuses with secret-in-diff if a listed value appears; it never prints a value.
  --json-events         (save) Print JSON lines: one {"type":"event","event":"checkpoint-captured",...} as soon as the
                        copy being saved exists, then one {"type":"result",...} with the report.

SIGTERM or SIGINT stops a running command cleanly: it releases any checkpoint it holds, reports code "aborted", and
exits 143 (SIGTERM) or 130 (SIGINT). A second signal stops it at once.
`;

export interface SnapshotsCommandContext {
	readonly cwd: string;
	readonly agentDir: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly stdout?: (line: string) => void;
	readonly stderr?: (line: string) => void;
	/** Where SIGTERM and SIGINT arrive (default: this process). Either one stops the running command cleanly. */
	readonly signals?: SnapshotsCommandSignals;
}

/** The part of `process` the command listens on for SIGTERM and SIGINT. */
export interface SnapshotsCommandSignals {
	on(event: StopSignal, listener: (signal: StopSignal) => void): unknown;
	off(event: StopSignal, listener: (signal: StopSignal) => void): unknown;
}

type StopSignal = "SIGTERM" | "SIGINT";

/** The exit code a shell reports for a command stopped by this signal. */
const STOP_EXIT_CODE: Readonly<Record<StopSignal, number>> = { SIGINT: 130, SIGTERM: 143 };

type SubcommandContext = SnapshotsCommandContext & { readonly signal: AbortSignal };

function stoppedError(signal: StopSignal): SnapshotError {
	return new SnapshotError({
		code: "aborted",
		message:
			`Stopped by ${signal} before it finished. Any checkpoint it held was released and nothing was reported as done; ` +
			`if it got as far as updating the chain head, \`${APP_NAME} snapshots head\` shows it.`,
		retryable: true,
	});
}

/** A mistake in how a subcommand was called: reported in one line with a pointer to `--help`, exit code 2. */
class SnapshotsUsageError extends Error {}

function parseFlagValue(args: readonly string[], index: number, flag: string): string {
	const value = args[index + 1];
	if (value === undefined || value.startsWith("-")) {
		throw new SnapshotsUsageError(`${flag} requires a value`);
	}
	return value;
}

/** Reads the positive generation number that follows `flag`. */
function parseGenerationValue(args: readonly string[], index: number, flag: string): number {
	const raw = args[index + 1];
	if (raw === undefined) throw new SnapshotsUsageError(`${flag} requires a value`);
	if (!/^\d+$/u.test(raw) || Number(raw) < 1) {
		throw new SnapshotsUsageError(`Invalid ${flag} value "${raw}": expected a positive integer`);
	}
	return Number(raw);
}

function errorPayload(error: unknown): Record<string, unknown> & { readonly code: string; readonly message: string } {
	if (isSnapshotError(error)) {
		const { name: _name, ...fields } = error.toJSON();
		return fields;
	}
	return {
		code: isSnapshotConfigError(error) || isSnapshotStoreError(error) ? error.code : "error",
		message: error instanceof Error ? error.message : String(error),
	};
}

/** Every key `atomic snapshots status --json` prints, so a missing value is an explicit `null`, never a missing key. */
const STATUS_JSON_KEYS = [
	"on",
	"active",
	"source",
	"configError",
	"storage",
	"storageType",
	"storageSource",
	"baseStorage",
	"baseStorageType",
	"baseStorageSource",
	"chain",
	"chainSource",
	"engine",
	"engineSource",
	"availableEngine",
	"fsType",
	"imageFormat",
	"imageSizeBytes",
	"imageSizeBytesSource",
	"maxDiffBytes",
	"maxDiffBytesSource",
	"chunkSizeBytes",
	"chunkSizeBytesSource",
	"compression",
	"compressionSource",
	"keepGenerations",
	"keepGenerationsSource",
	"baseCacheDir",
	"imageDir",
	"mountHelper",
	"turnEndSupported",
	"turnEndNote",
	"behind",
	"removedSettings",
	"credential",
	"last",
] as const satisfies readonly (keyof SnapshotStatusReport)[];

function statusJson(
	status: SnapshotStatusReport,
	extra: Readonly<Record<"worktree" | "cache" | "check" | "checkError", unknown>>,
): Record<string, unknown> {
	const json: Record<string, unknown> = {};
	for (const key of STATUS_JSON_KEYS) json[key] = status[key] ?? null;
	return { ...json, ...extra };
}

/** Subcommands that act on one worktree and take `--worktree <dir>` in place of the current directory. */
const WORKTREE_SUBCOMMANDS: ReadonlySet<string> = new Set(["status", "save", "head", "init", "list", "rollback"]);

/**
 * The folder a mount at `mountPoint` would cover while this process (and the shell that started it) is inside it, on
 * systems where a shell keeps its old folder after something is mounted over it.
 */
function mountCoversShell(mountPoint: string): string | undefined {
	if (process.platform === "win32") return undefined;
	const target = resolve(mountPoint);
	const shellCwd = resolve(process.cwd());
	return shellCwd === target || shellCwd.startsWith(`${target}${sep}`) ? target : undefined;
}

function untrustedProjectMessage(): string {
	return (
		"This project is not trusted, so Atomic won't change its .atomic/settings.json. Open Atomic in this folder " +
		"and choose to trust the project, or leave out --project to change your global settings."
	);
}

/** `--expect`: the path of a file holding the expected record, or the record itself (JSON, else plain text). */
function parseExpectArg(raw: string, cwd: string): unknown {
	const path = resolve(cwd, raw);
	const text = existsSync(path) && statSync(path).isFile() ? readFileSync(path, "utf8") : raw;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

/** Reads the whole number of 0 or more that follows `flag`. */
function parseCountValue(args: readonly string[], index: number, flag: string): number {
	const raw = args[index + 1];
	if (raw === undefined) throw new SnapshotsUsageError(`${flag} requires a value`);
	if (!/^\d+$/u.test(raw)) throw new SnapshotsUsageError(`Invalid ${flag} value "${raw}": expected a whole number`);
	return Number(raw);
}

export async function runSnapshotsCommand(args: readonly string[], context: SnapshotsCommandContext): Promise<number> {
	const out = context.stdout ?? ((line: string) => console.log(line));
	const errOut = context.stderr ?? ((line: string) => console.error(line));
	const signals: SnapshotsCommandSignals = context.signals ?? process;
	const stop = new AbortController();
	let stoppedBy: StopSignal | undefined;
	const onStopSignal = (signal: StopSignal): void => {
		if (stoppedBy !== undefined) {
			// A second signal while the first one's cleanup runs: stop at once.
			if (signals === process) {
				process.off(signal, onStopSignal);
				process.kill(process.pid, signal);
			}
			return;
		}
		stoppedBy = signal;
		stop.abort(stoppedError(signal));
	};
	signals.on("SIGTERM", onStopSignal);
	signals.on("SIGINT", onStopSignal);
	try {
		let commandArgs = args;
		let cwd = context.cwd;
		const worktreeAt = args.indexOf("--worktree");
		if (worktreeAt > 0 && WORKTREE_SUBCOMMANDS.has(args[0] ?? "")) {
			cwd = resolve(context.cwd, parseFlagValue(args, worktreeAt, "--worktree"));
			commandArgs = [...args.slice(0, worktreeAt), ...args.slice(worktreeAt + 2)];
		}
		const code = await runSnapshotsSubcommand(commandArgs, { ...context, cwd, signal: stop.signal });
		return stoppedBy !== undefined ? STOP_EXIT_CODE[stoppedBy] : code;
	} catch (error) {
		if (error instanceof SnapshotsUsageError) {
			errOut(`Error: ${error.message}. Run "${APP_NAME} snapshots --help" for usage.`);
			return 2;
		}
		const failure = stoppedBy !== undefined ? stoppedError(stoppedBy) : error;
		if (args.includes("--json-events")) out(JSON.stringify({ type: "result", error: errorPayload(failure) }));
		else if (args.includes("--json")) out(JSON.stringify({ error: errorPayload(failure) }, null, 2));
		else errOut(`Error: ${errorPayload(failure).message}`);
		return stoppedBy !== undefined ? STOP_EXIT_CODE[stoppedBy] : 1;
	} finally {
		signals.off("SIGTERM", onStopSignal);
		signals.off("SIGINT", onStopSignal);
	}
}

async function runSnapshotsSubcommand(args: readonly string[], context: SubcommandContext): Promise<number> {
	const out = context.stdout ?? ((line: string) => console.log(line));
	const errOut = context.stderr ?? ((line: string) => console.error(line));
	const subcommand = args[0];
	const reportFailure = (error: unknown, asJson: boolean): number => {
		if (asJson) out(JSON.stringify({ error: errorPayload(error) }, null, 2));
		else errOut(`Error: ${errorPayload(error).message}`);
		return 1;
	};
	/** A run stopped by SIGTERM or SIGINT never reports success, even when its last step finished. */
	const reportIfStopped = (asJson: boolean): number | undefined =>
		context.signal.aborted ? reportFailure(toSnapshotError(context.signal.reason), asJson) : undefined;

	if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
		out(HELP.trimEnd());
		return 0;
	}

	const allowedSources = parseAllowedSettingsSources(context.env ?? process.env);
	const readDiskSettings =
		allowedSources === undefined || allowedSources.has("global") || allowedSources.has("project");
	let settings: SettingsManager;
	let projectTrusted = false;
	if (readDiskSettings) {
		projectTrusted =
			allowedSources === undefined || allowedSources.has("project")
				? projectTrust(context.cwd, context.agentDir)
				: false;
		settings = await SettingsManager.createAsync(context.cwd, context.agentDir, { projectTrusted });
	} else {
		settings = SettingsManager.inMemory();
	}
	/** Why project settings can't be written here, or `undefined` when they can. */
	const projectWriteRefusal = (): string | undefined =>
		allowedSources !== undefined && !allowedSources.has("project")
			? "ATOMIC_SNAPSHOTS_SETTINGS_SOURCES leaves out project settings, so Atomic won't change .atomic/settings.json here. Leave out --project to change your global settings."
			: projectTrusted
				? undefined
				: untrustedProjectMessage();

	if (subcommand === "status") {
		let check = false;
		let asJson = false;
		const cliLayer: {
			on?: boolean;
			storage?: string;
			baseStorage?: string;
			chain?: string;
			credentialFile?: string;
			baseCredentialFile?: string;
			mountHelper?: string;
		} = {};
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--check") check = true;
			else if (arg === "--json") asJson = true;
			else if (arg === "--snapshots") cliLayer.on = true;
			else if (arg === "--no-snapshots") cliLayer.on = false;
			else if (arg === "--storage" || arg === "--snapshots-storage") {
				cliLayer.storage = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage" || arg === "--snapshots-base-storage") {
				cliLayer.baseStorage = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--chain" || arg === "--snapshots-chain") {
				cliLayer.chain = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file" || arg === "--snapshots-credential-file") {
				cliLayer.credentialFile = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file" || arg === "--snapshots-base-credential-file") {
				cliLayer.baseCredentialFile = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--mount-helper" || arg === "--snapshots-mount-helper") {
				cliLayer.mountHelper = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots status": ${arg}`);
			}
		}

		const sourcePaths = { agentDir: context.agentDir, cwd: context.cwd };
		const liveStatus = await snapshotStatusInternal({
			cwd: context.cwd,
			agentDir: context.agentDir,
			env: context.env,
			cli: cliLayer,
		});
		const requestLabel = formatSnapshotSettingSource(liveStatus.source, sourcePaths);

		let config: ReturnType<SettingsManager["getSnapshotStorageConfig"]> | undefined;
		try {
			config = settings.getSnapshotStorageConfig(
				{ env: context.env, cwd: context.cwd, agentDir: context.agentDir, cli: cliLayer },
				{ requireStorageWhenEnabled: false },
			);
		} catch {
			// liveStatus.configError already says why the settings do not resolve.
		}
		let isWorktree = false;
		if (liveStatus.imageDir !== undefined) {
			const { stateDir } = await resolveWorktreeStateDir(liveStatus.imageDir, context.cwd);
			isWorktree = (await readChainMarker(stateDir)) !== undefined;
		}

		let probe: SnapshotStorageProbeResult | undefined;
		let cacheStats:
			| { readonly dir: string; readonly files: number; readonly bytes: number; readonly maxBytes: number }
			| undefined;
		let checkError: { readonly code: string; readonly message: string } | undefined;
		if (check) {
			try {
				if (config === undefined)
					throw new Error(liveStatus.configError?.message ?? "Snapshot settings do not resolve");
				const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, context.env));
				try {
					probe = await probeSnapshotStorage(store);
					if (store instanceof CachedSnapshotObjectStore) {
						const stats = await store.cacheStats();
						cacheStats = { dir: stats.dir, files: stats.files, bytes: stats.bytes, maxBytes: stats.maxBytes };
					}
				} finally {
					await store.close();
				}
			} catch (error) {
				checkError = errorPayload(error);
			}
		}

		if (asJson) {
			out(
				JSON.stringify(
					statusJson(liveStatus, {
						worktree: isWorktree,
						cache:
							cacheStats ??
							(config?.cacheDir !== undefined ? { dir: config.cacheDir, maxBytes: config.cacheMaxBytes } : null),
						check: probe ?? null,
						checkError: checkError ?? null,
					}),
					null,
					2,
				),
			);
		} else {
			if (liveStatus.on && !liveStatus.active) {
				const storageState =
					liveStatus.configError?.code === "no-storage" || liveStatus.configError === undefined
						? "not configured"
						: liveStatus.configError.code === "access-denied"
							? "not writable"
							: `invalid (${liveStatus.configError.code})`;
				out(`Requested: on (${requestLabel}) · Storage: ${storageState} · Snapshots: off, nothing is being saved`);
			} else if (
				!liveStatus.on &&
				liveStatus.removedSettings?.some((removed) => removed.key === "snapshots.enabled")
			) {
				out("Requested: off (snapshots.enabled from Atomic 0.10 is ignored) · Snapshots: off");
			} else {
				out(`Snapshots: ${liveStatus.active ? "on" : "off"} (${requestLabel})`);
			}
			if (liveStatus.storage !== undefined) {
				out(
					`Snapshot storage: ${liveStatus.storage} (${liveStatus.storageType}, from ${formatSnapshotSettingSource(liveStatus.storageSource ?? "default", sourcePaths)})`,
				);
			} else if (!liveStatus.on) {
				out("Snapshot storage: not configured");
			}
			if (liveStatus.configError !== undefined) out(liveStatus.configError.message);
			if (liveStatus.baseStorage !== undefined) {
				out(
					`Base storage: ${liveStatus.baseStorage} (${liveStatus.baseStorageType}, from ${formatSnapshotSettingSource(liveStatus.baseStorageSource ?? "default", sourcePaths)})`,
				);
			}
			const engineSuffix = liveStatus.availableEngine
				? `, on ${liveStatus.fsType ?? "file system"}: ${liveStatus.availableEngine}`
				: "";
			out(
				`Image format: ${liveStatus.imageFormat} | Engine: ${liveStatus.engine} (${formatSnapshotSettingSource(liveStatus.engineSource ?? "default", sourcePaths)}${engineSuffix})${liveStatus.compression ? ` | Compression: ${liveStatus.compression}` : ""}`,
			);
			if (liveStatus.imageSizeBytes !== undefined && liveStatus.maxDiffBytes !== undefined) {
				out(
					`Limits: imageSizeBytes ${formatBytesHuman(liveStatus.imageSizeBytes)} (${formatSnapshotSettingSource(liveStatus.imageSizeBytesSource ?? "default", sourcePaths)}), ` +
						`maxDiffBytes ${formatBytesHuman(liveStatus.maxDiffBytes)} (${formatSnapshotSettingSource(liveStatus.maxDiffBytesSource ?? "default", sourcePaths)})`,
				);
			}
			if (liveStatus.on && liveStatus.turnEndNote) out(liveStatus.turnEndNote);
			if (liveStatus.mountHelper) out(`Mount helper: ${liveStatus.mountHelper}`);
			if (liveStatus.behind) {
				out(
					`Warning: this worktree is behind the store head (local generation ${liveStatus.behind.localGeneration}, store head generation ${liveStatus.behind.headGeneration} updated ${liveStatus.behind.headUpdatedAt}). Run \`${APP_NAME} snapshots restore\` to pull the newer head, or \`${APP_NAME} snapshots fork --new-chain\` to keep local work separately.`,
				);
			}
			for (const removed of liveStatus.removedSettings ?? []) {
				out(`Removed setting (${removed.key}, ${removed.source}): ${removed.message}`);
			}
			if (liveStatus.last) {
				const enginePart = liveStatus.last.engine ? `, engine ${liveStatus.last.engine}` : "";
				const basePart = liveStatus.last.baseId ? `, base ${liveStatus.last.baseId}` : "";
				out(
					`Last snapshot: ${liveStatus.last.snapshotId} (generation ${liveStatus.last.generation}${enginePart}${basePart}, saved ${liveStatus.last.savedAt})`,
				);
			}
			if (liveStatus.chain && liveStatus.chainSource !== undefined && liveStatus.chainSource !== "default") {
				out(`Chain: ${liveStatus.chain} (${formatSnapshotSettingSource(liveStatus.chainSource, sourcePaths)})`);
			} else if (liveStatus.chain) {
				out(
					`Chain: ${liveStatus.chain} (this worktree's saved chain; restore elsewhere with --chain ${liveStatus.chain})`,
				);
			} else if (isWorktree) {
				out("Chain: none yet (made on the first save, or pass --chain <chain-id> / ATOMIC_SNAPSHOTS_CHAIN)");
			}
			if (liveStatus.active && !isWorktree) {
				out(
					`This folder: not a snapshot worktree, so nothing here is saved. To make one, prepare a base with \`${APP_NAME} snapshots base create --repo <url>\`, then run \`${APP_NAME} snapshots init --base <baseId>\` in an empty folder.`,
				);
			}
			if (liveStatus.credential !== undefined) {
				out(`Credential: ${liveStatus.credential.type} (from ${liveStatus.credential.source})`);
			}
			const cacheLine =
				cacheStats ??
				(config?.cacheDir !== undefined ? { dir: config.cacheDir, maxBytes: config.cacheMaxBytes } : undefined);
			if (cacheLine !== undefined) {
				out(`Read-through cache: ${cacheLine.dir} (limit ${Math.round(cacheLine.maxBytes / (1024 * 1024))} MiB)`);
			}
			if (liveStatus.active && !check) {
				out(
					`Run \`${APP_NAME} snapshots status --check\` to test that Atomic can reach and write to this storage.`,
				);
			}
			if (probe !== undefined)
				out(`Check: ${probe.ok ? "ok" : "failed"} (${probe.latencyMs} ms) — ${probe.message}`);
			if (checkError !== undefined) errOut(`Check failed: ${checkError.message}`);
		}

		if (check && (checkError !== undefined || !probe?.ok || (liveStatus.on && !liveStatus.active))) return 1;
		return 0;
	}

	if (subcommand === "on") {
		let storageUrl: string | undefined;
		let scope: "global" | "project" = "global";
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--storage") {
				storageUrl = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--project") {
				scope = "project";
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots on": ${arg}`);
			}
		}
		const refusal = scope === "project" ? projectWriteRefusal() : undefined;
		if (refusal !== undefined) {
			errOut(`Error: ${refusal}`);
			return 1;
		}

		let canonicalStorage: string | undefined;
		if (storageUrl !== undefined) {
			canonicalStorage = parseSnapshotStorageUrl(storageUrl, "cli", "snapshots.storage").canonicalUrl;
		} else {
			const resolved = settings.getSnapshotStorageConfig(
				{ env: context.env, cwd: context.cwd, agentDir: context.agentDir },
				{ requireStorageWhenEnabled: false },
			);
			if (!resolved.storage) {
				errOut(`Snapshots weren't turned on. ${snapshotStorageError({ ...resolved, on: false }).message}`);
				return 1;
			}
		}

		settings.setSnapshotStorageSettings(
			{
				on: true,
				...(canonicalStorage !== undefined ? { storage: canonicalStorage } : {}),
			},
			scope,
		);
		await settings.flush();
		const effective = settings.getSnapshotStorageConfig(
			{ env: context.env, cwd: context.cwd, agentDir: context.agentDir },
			{ requireStorageWhenEnabled: false },
		);
		out(`Snapshots turned on in ${scope} settings (storage: ${effective.storage}).`);
		if (effective.active) {
			let problem: string | undefined;
			try {
				const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(effective, context.env));
				try {
					const probe = await probeSnapshotStorage(store);
					if (!probe.ok) problem = probe.message;
				} finally {
					await store.close();
				}
			} catch (error) {
				problem = errorPayload(error).message;
			}
			if (problem !== undefined) {
				errOut(
					`Warning: Atomic can't use this storage yet, so nothing is saved until it can: ${problem} Check again with \`${APP_NAME} snapshots status --check\`.`,
				);
			}
		}
		if (!effective.active) {
			out(
				`Requested: on (${formatSnapshotSettingSource(effective.onSource, { agentDir: context.agentDir, cwd: context.cwd })}) · Snapshots: off, nothing is being saved`,
			);
		}
		return 0;
	}

	if (subcommand === "off") {
		let scope: "global" | "project" = "global";
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--project") scope = "project";
			else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots off": ${arg}`);
			}
		}
		const refusal = scope === "project" ? projectWriteRefusal() : undefined;
		if (refusal !== undefined) {
			errOut(`Error: ${refusal}`);
			return 1;
		}
		settings.setSnapshotStorageSettings({ on: false }, scope);
		await settings.flush();
		out(`Snapshots turned off in ${scope} settings.`);
		return 0;
	}

	if (subcommand === "storage") {
		let urlArg: string | undefined;
		let scope: "global" | "project" = "global";
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--project") scope = "project";
			else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else if (arg.startsWith("-")) {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots storage": ${arg}`);
			} else if (urlArg === undefined) {
				urlArg = arg;
			} else {
				throw new SnapshotsUsageError(`Unexpected argument for "${APP_NAME} snapshots storage": ${arg}`);
			}
		}
		if (!urlArg) throw new SnapshotsUsageError(`"${APP_NAME} snapshots storage" needs a storage URL`);
		const refusal = scope === "project" ? projectWriteRefusal() : undefined;
		if (refusal !== undefined) {
			errOut(`Error: ${refusal}`);
			return 1;
		}
		try {
			const parsed = parseSnapshotStorageUrl(urlArg, "cli", "snapshots.storage");
			settings.setSnapshotStorageSettings({ storage: parsed.canonicalUrl }, scope);
			await settings.flush();
			out(`Saved snapshot storage ${parsed.canonicalUrl} (${parsed.storageType}) in ${scope} settings.`);
			return 0;
		} catch (error) {
			return reportFailure(error, false);
		}
	}

	if (subcommand === "base") {
		const action = args[1];
		if (!action || action === "--help" || action === "-h") {
			out(HELP.trimEnd());
			return 0;
		}

		if (action === "create") {
			let asJson = false;
			let repoUrl: string | undefined;
			let ref: string | undefined;
			let sourceImagePath: string | undefined;
			let sizeBytes: number | undefined;
			let envHash: string | undefined;
			let storageOverride: string | undefined;
			let credFileOverride: string | undefined;
			let baseStorageOverride: string | undefined;
			let baseCredFileOverride: string | undefined;
			for (let i = 2; i < args.length; i++) {
				const arg = args[i]!;
				if (arg === "--json") asJson = true;
				else if (arg === "--repo") {
					repoUrl = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--ref") {
					ref = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--source-image") {
					sourceImagePath = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--size") {
					const raw = parseFlagValue(args, i, arg);
					i += 1;
					sizeBytes = Number(raw);
				} else if (arg === "--env-hash") {
					envHash = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--storage" || arg === "--snapshots-storage") {
					storageOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--credential-file" || arg === "--snapshots-credential-file") {
					credFileOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--base-storage" || arg === "--snapshots-base-storage") {
					baseStorageOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--base-credential-file" || arg === "--snapshots-base-credential-file") {
					baseCredFileOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--help" || arg === "-h") {
					out(HELP.trimEnd());
					return 0;
				} else {
					throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots base create": ${arg}`);
				}
			}
			try {
				const res = await prepareSnapshotBase({
					repoUrl,
					ref,
					sourceImagePath,
					imageSizeBytes: sizeBytes,
					envHash,
					agentDir: context.agentDir,
					env: context.env,
					snapshots: {
						...(storageOverride ? { storage: storageOverride } : {}),
						...(credFileOverride ? { credentialFile: credFileOverride } : {}),
						...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
						...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
					},
				});
				if (asJson) {
					out(JSON.stringify({ base: res.base, localBasePath: res.localBasePath }, null, 2));
				} else {
					out(
						`created base ${res.base.baseId} (${res.base.imageFormat}, ${formatBytesHuman(res.base.compactBytes)} stored, cached at ${res.localBasePath})`,
					);
				}
				return 0;
			} catch (error) {
				return reportFailure(error, asJson);
			}
		}

		if (action === "verify") {
			let asJson = false;
			let all = false;
			for (let i = 2; i < args.length; i++) {
				const arg = args[i]!;
				if (arg === "--json") asJson = true;
				else if (arg === "--all") all = true;
				else if (arg === "--help" || arg === "-h") {
					out(HELP.trimEnd());
					return 0;
				} else {
					throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots base verify": ${arg}`);
				}
			}
			const config = settings.getSnapshotStorageConfig(
				{ env: context.env, cwd: context.cwd, agentDir: context.agentDir },
				{ requireStorageWhenEnabled: false },
			);
			const result = await verifyLocalBaseCache(config.baseCacheDir, { all });
			if (asJson) {
				out(JSON.stringify({ baseCacheDir: config.baseCacheDir, ...result }, null, 2));
			} else {
				out(
					`Checked ${result.checked} cached base image(s) in ${config.baseCacheDir}: ${result.valid} intact, ${result.evicted} removed because they no longer matched their recorded hash (they are downloaded again when needed).`,
				);
			}
			return 0;
		}

		if (action === "ensure" || action === "seed") {
			const target = args[2];
			if (target === "--help" || target === "-h") {
				out(HELP.trimEnd());
				return 0;
			}
			if (!target || target.startsWith("-")) {
				throw new SnapshotsUsageError(
					`"${APP_NAME} snapshots base ${action}" needs a ${action === "ensure" ? "base ID" : "base image file or base ID"}`,
				);
			}
			let asJson = false;
			let verifyBase = false;
			let storageOverride: string | undefined;
			let credFileOverride: string | undefined;
			let baseStorageOverride: string | undefined;
			let baseCredFileOverride: string | undefined;
			for (let i = 3; i < args.length; i++) {
				const arg = args[i]!;
				if (arg === "--json") asJson = true;
				else if (arg === "--verify-base") verifyBase = true;
				else if (arg === "--storage" || arg === "--snapshots-storage") {
					storageOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--credential-file" || arg === "--snapshots-credential-file") {
					credFileOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--base-storage" || arg === "--snapshots-base-storage") {
					baseStorageOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--base-credential-file" || arg === "--snapshots-base-credential-file") {
					baseCredFileOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--help" || arg === "-h") {
					out(HELP.trimEnd());
					return 0;
				} else {
					throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots base ${action}": ${arg}`);
				}
			}
			try {
				if (action === "seed" && existsSync(target)) {
					const seeded = await prepareSnapshotBase({
						sourceImagePath: target,
						agentDir: context.agentDir,
						env: context.env,
						snapshots: {
							...(storageOverride ? { storage: storageOverride } : {}),
							...(credFileOverride ? { credentialFile: credFileOverride } : {}),
							...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
							...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
						},
					});
					if (asJson) out(JSON.stringify({ base: seeded.base, localBasePath: seeded.localBasePath }, null, 2));
					else out(`seeded base ${seeded.base.baseId} at ${seeded.localBasePath}`);
					return 0;
				}
				const ensured = await ensureSnapshotBase({
					baseId: target,
					verifyBase,
					agentDir: context.agentDir,
					env: context.env,
					snapshots: {
						...(storageOverride ? { storage: storageOverride } : {}),
						...(credFileOverride ? { credentialFile: credFileOverride } : {}),
						...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
						...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
					},
				});
				if (asJson) {
					out(
						JSON.stringify(
							{ base: ensured.base, localBasePath: ensured.localBasePath, cacheHit: ensured.cacheHit },
							null,
							2,
						),
					);
				} else {
					out(
						`ensured base ${ensured.base.baseId} (${ensured.cacheHit ? "cache hit" : "downloaded"}) at ${ensured.localBasePath}`,
					);
				}
				return 0;
			} catch (error) {
				return reportFailure(error, asJson);
			}
		}

		throw new SnapshotsUsageError(
			`Unknown "${APP_NAME} snapshots base" action "${action}"; expected create, ensure, seed, or verify`,
		);
	}

	if (subcommand === "init") {
		let asJson = false;
		let baseId: string | undefined;
		let chainOverride: string | undefined;
		let imagePath: string | undefined;
		let expectValue: unknown;
		let expectGeneration: number | undefined;
		let headMustBe: number | undefined;
		let mountHelperOverride: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--base") {
				baseId = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--chain" || arg === "--snapshots-chain") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--image") {
				imagePath = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--storage" || arg === "--snapshots-storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file" || arg === "--snapshots-credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage" || arg === "--snapshots-base-storage") {
				baseStorageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file" || arg === "--snapshots-base-credential-file") {
				baseCredFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--expect") {
				expectValue = parseExpectArg(parseFlagValue(args, i, arg), context.cwd);
				i += 1;
			} else if (arg === "--expect-generation" || arg === "--head-must-be") {
				const value = parseCountValue(args, i, arg);
				if (value !== 0) {
					throw new SnapshotsUsageError(
						`${arg} on init must be 0: a new worktree starts at generation 0, before its chain has a head`,
					);
				}
				if (arg === "--expect-generation") expectGeneration = value;
				else headMustBe = value;
				i += 1;
			} else if (arg === "--mount-helper" || arg === "--snapshots-mount-helper") {
				mountHelperOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots init": ${arg}`);
			}
		}
		if (!baseId) throw new SnapshotsUsageError(`"${APP_NAME} snapshots init" needs --base <baseId>`);
		const shellInside = mountCoversShell(context.cwd);
		if (shellInside !== undefined) {
			errOut(
				`Error: Atomic would mount the worktree image over ${shellInside}, the folder your shell is in. Your shell would keep showing the empty folder underneath, and edits made there would never be saved. Run it from another folder instead: \`cd .. && ${APP_NAME} snapshots init --base ${baseId} --worktree ${context.cwd}\`, then \`cd ${context.cwd}\`.`,
			);
			return 1;
		}
		try {
			const res = await initSnapshotWorktreeInternal({
				cwd: context.cwd,
				baseId,
				imagePath,
				agentDir: context.agentDir,
				env: context.env,
				signal: context.signal,
				...(expectValue !== undefined ? { expect: expectValue } : {}),
				...(expectGeneration !== undefined ? { expectGeneration } : {}),
				...(headMustBe !== undefined ? { headMustBe } : {}),
				cli: {
					...(chainOverride !== undefined ? { chain: chainOverride } : {}),
					...(storageOverride ? { storage: storageOverride } : {}),
					...(credFileOverride ? { credentialFile: credFileOverride } : {}),
					...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
					...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
					...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
				},
			});
			const stopped = reportIfStopped(asJson);
			if (stopped !== undefined) return stopped;
			if (asJson) out(JSON.stringify(res, null, 2));
			else out(`initialized worktree on chain ${res.chain} from base ${res.base.baseId} at ${res.mountPoint}`);
			return 0;
		} catch (error) {
			return reportFailure(error, asJson);
		}
	}

	if (subcommand === "save") {
		let asJson = false;
		let jsonEvents = false;
		let scanSecretsFile: string | undefined;
		let newChain = false;
		let chainOverride: string | undefined;
		let baseId: string | undefined;
		let imagePath: string | undefined;
		let baseImagePath: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		let mountHelperOverride: string | undefined;
		let engineOverride: "auto" | "metadata-only" | "content" | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--json-events") jsonEvents = true;
			else if (arg === "--scan-secrets-file") {
				scanSecretsFile = resolve(context.cwd, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--new-chain") newChain = true;
			else if (arg === "--chain" || arg === "--snapshots-chain") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base") {
				baseId = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--image") {
				imagePath = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-image") {
				baseImagePath = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--storage" || arg === "--snapshots-storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file" || arg === "--snapshots-credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage" || arg === "--snapshots-base-storage") {
				baseStorageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file" || arg === "--snapshots-base-credential-file") {
				baseCredFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--mount-helper" || arg === "--snapshots-mount-helper") {
				mountHelperOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--engine" || arg === "--snapshots-engine") {
				engineOverride = parseFlagValue(args, i, arg) as "auto" | "metadata-only" | "content";
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots save": ${arg}`);
			}
		}

		const saved = await saveSnapshotInternal({
			cwd: context.cwd,
			newChain,
			baseId,
			imagePath,
			baseImagePath,
			reason: "manual",
			agentDir: context.agentDir,
			env: context.env,
			signal: context.signal,
			...(scanSecretsFile !== undefined ? { scanSecretsFile } : {}),
			...(jsonEvents
				? {
						onEvent: (event: SnapshotSaveEvent) =>
							out(
								JSON.stringify({
									type: "event",
									event: event.type,
									generation: event.generation,
									...(event.attestation !== undefined ? { attestation: event.attestation } : {}),
								}),
							),
					}
				: {}),
			cli: {
				...(chainOverride !== undefined ? { chain: chainOverride } : {}),
				...(storageOverride !== undefined ? { storage: storageOverride } : {}),
				...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
				...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
				...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
				...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
				...(engineOverride !== undefined ? { engine: engineOverride } : {}),
			},
		});
		// A stopped save never reports success: a head update that already committed stays, and `head` shows it.
		const report: SnapshotSaveReport =
			context.signal.aborted && !(saved.saved === false && saved.error.code === "aborted")
				? { saved: false, omitted: [], error: toSnapshotError(context.signal.reason), ms: saved.ms }
				: saved;
		if (jsonEvents) {
			out(JSON.stringify({ type: "result", ...(JSON.parse(JSON.stringify(report)) as object) }));
			return report.saved ? 0 : 1;
		}
		if (asJson) {
			out(JSON.stringify(report, null, 2));
			return report.saved ? 0 : 1;
		}
		if (report.saved) {
			const engineNote = report.fallbackReason
				? ` (${report.engine}; ${report.fallbackReason})`
				: ` (${report.engine})`;
			out(
				`saved ${report.snapshotId} on chain ${report.chain} generation ${report.generation}${engineNote}, ${formatBytesHuman(report.uploadedBytes)} uploaded; restore elsewhere with: ${APP_NAME} snapshots restore --chain ${report.chain}`,
			);
			return 0;
		}
		errOut(`Error (${report.error.code}): ${report.error.message}`);
		return 1;
	}

	if (subcommand === "head") {
		let asJson = false;
		let chainOverride: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--chain" || arg === "--snapshots-chain") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--storage" || arg === "--snapshots-storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file" || arg === "--snapshots-credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage" || arg === "--snapshots-base-storage") {
				baseStorageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file" || arg === "--snapshots-base-credential-file") {
				baseCredFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots head": ${arg}`);
			}
		}
		const report = await snapshotHeadInternal({
			cwd: context.cwd,
			agentDir: context.agentDir,
			env: context.env,
			cli: {
				...(chainOverride !== undefined ? { chain: chainOverride } : {}),
				...(storageOverride !== undefined ? { storage: storageOverride } : {}),
				...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
				...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
				...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
			},
		});
		if (!report.saved && !report.chain) {
			out(asJson ? "null" : "No snapshot chain for this worktree yet.");
			return 0;
		}
		if (asJson) {
			out(JSON.stringify(report, null, 2));
		} else if (report.saved) {
			out(
				`head: saved (chain ${report.chain}, generation ${report.generation}, snapshot ${report.snapshotId ?? "none"})`,
			);
		} else {
			out(
				`head: unsaved (chain ${report.chain}${report.head ? `, store head gen ${report.head.generation}` : ""}${report.error ? `, error: ${report.error.message}` : ""})`,
			);
		}
		return report.saved ? 0 : 1;
	}

	if (subcommand === "list") {
		let asJson = false;
		let chainOverride: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--chain" || arg === "--snapshots-chain") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--storage" || arg === "--snapshots-storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file" || arg === "--snapshots-credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage" || arg === "--snapshots-base-storage") {
				baseStorageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file" || arg === "--snapshots-base-credential-file") {
				baseCredFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots list": ${arg}`);
			}
		}
		try {
			const listed = await listSnapshotGenerations({
				cwd: context.cwd,
				chain: chainOverride,
				agentDir: context.agentDir,
				env: context.env,
				snapshots: {
					...(storageOverride !== undefined ? { storage: storageOverride } : {}),
					...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
					...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
					...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
				},
			});
			if (asJson) {
				out(JSON.stringify(listed, null, 2));
			} else if (listed.generations.length === 0) {
				out(`no generations found on chain ${listed.chain}`);
			} else {
				for (const g of listed.generations) {
					const suffix =
						g.rolledBackFromGeneration !== undefined
							? ` (rolled back from gen ${g.rolledBackFromGeneration})`
							: g.forkedFrom !== undefined
								? ` (forked from ${g.forkedFrom.chain} gen ${g.forkedFrom.generation})`
								: "";
					out(
						`gen ${g.generation}\t${g.snapshotId}\t${g.createdAt}\t${formatBytesHuman(g.dataBytes)}\t${g.baseId}${suffix}`,
					);
				}
			}
			return 0;
		} catch (error) {
			return reportFailure(error, asJson);
		}
	}

	if (subcommand === "rollback") {
		let asJson = false;
		let verifyBase = false;
		let force = false;
		let headMustBe: number | undefined;
		let expectGeneration: number | undefined;
		let chainOverride: string | undefined;
		let generationNum: number | undefined;
		let snapshotId: string | undefined;
		let intoDir: string | undefined;
		let imagePath: string | undefined;
		let expectValue: unknown;
		let mountHelperOverride: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--verify-base") verifyBase = true;
			else if (arg === "--force") force = true;
			else if (arg === "--chain" || arg === "--snapshots-chain") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--generation") {
				generationNum = parseGenerationValue(args, i, arg);
				i += 1;
			} else if (arg === "--snapshot") {
				snapshotId = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--into") {
				intoDir = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--image") {
				imagePath = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--expect") {
				expectValue = parseExpectArg(parseFlagValue(args, i, arg), context.cwd);
				i += 1;
			} else if (arg === "--mount-helper" || arg === "--snapshots-mount-helper") {
				mountHelperOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--storage" || arg === "--snapshots-storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file" || arg === "--snapshots-credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage" || arg === "--snapshots-base-storage") {
				baseStorageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file" || arg === "--snapshots-base-credential-file") {
				baseCredFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--head-must-be") {
				headMustBe = parseCountValue(args, i, arg);
				i += 1;
			} else if (arg === "--expect-generation") {
				expectGeneration = parseCountValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots rollback": ${arg}`);
			}
		}
		if (generationNum === undefined && snapshotId === undefined) {
			throw new SnapshotsUsageError(`"${APP_NAME} snapshots rollback" needs --generation <n> or --snapshot <id>`);
		}
		try {
			const report = await restoreSnapshotInternal({
				cwd: context.cwd,
				...(generationNum !== undefined ? { generation: generationNum } : { snapshotId }),
				into: intoDir,
				imagePath,
				expect: expectValue,
				verifyBase,
				force,
				rollback: true,
				agentDir: context.agentDir,
				env: context.env,
				signal: context.signal,
				...(headMustBe !== undefined ? { headMustBe } : {}),
				...(expectGeneration !== undefined ? { expectGeneration } : {}),
				cli: {
					...(chainOverride !== undefined ? { chain: chainOverride } : {}),
					...(storageOverride !== undefined ? { storage: storageOverride } : {}),
					...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
					...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
					...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
					...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
				},
			});
			const stopped = reportIfStopped(asJson);
			if (stopped !== undefined) return stopped;
			if (asJson) {
				out(JSON.stringify(report, null, 2));
				return report.status === "conversation-only" ? 1 : 0;
			}
			if (report.status === "restored") {
				out(
					`rolled back chain ${report.chain} -> generation ${report.generation} (${report.snapshotId} in ${report.ms} ms)`,
				);
				return 0;
			}
			errOut(
				report.status === "conversation-only"
					? `Error (${report.error?.code ?? report.why}): ${report.message}`
					: `Rollback status: ${report.status}`,
			);
			return 1;
		} catch (error) {
			return reportFailure(error, asJson);
		}
	}

	if (subcommand === "fork") {
		let asJson = false;
		let verifyBase = false;
		let newChainFlag = false;
		let fromChain: string | undefined;
		let generationNum: number | undefined;
		let snapshotId: string | undefined;
		let targetChain: string | undefined;
		let fromStorage: string | undefined;
		let fromCredFile: string | undefined;
		let mountHelperOverride: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		let intoDir: string | undefined;
		let imagePath: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--verify-base") verifyBase = true;
			else if (arg === "--new-chain") newChainFlag = true;
			else if (arg === "--from-chain") {
				fromChain = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--generation") {
				generationNum = parseGenerationValue(args, i, arg);
				i += 1;
			} else if (arg === "--snapshot") {
				snapshotId = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--chain" || arg === "--snapshots-chain") {
				targetChain = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--from-storage") {
				fromStorage = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--from-credential-file") {
				fromCredFile = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--mount-helper" || arg === "--snapshots-mount-helper") {
				mountHelperOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--storage" || arg === "--snapshots-storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file" || arg === "--snapshots-credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage" || arg === "--snapshots-base-storage") {
				baseStorageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file" || arg === "--snapshots-base-credential-file") {
				baseCredFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--into") {
				intoDir = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--image") {
				imagePath = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots fork": ${arg}`);
			}
		}
		if (!fromChain && !newChainFlag) {
			throw new SnapshotsUsageError(`"${APP_NAME} snapshots fork" needs --from-chain <chain-id> or --new-chain`);
		}
		if (fromCredFile !== undefined && fromStorage === undefined) {
			throw new SnapshotsUsageError("--from-credential-file needs --from-storage <url>");
		}
		try {
			const forked = await forkSnapshot({
				...(fromChain ? { fromChain } : {}),
				...(newChainFlag ? { newChain: true, cwd: intoDir ?? context.cwd } : {}),
				generation: generationNum,
				snapshotId,
				chain: targetChain,
				...(intoDir !== undefined ? { cwd: intoDir, into: intoDir } : {}),
				imagePath,
				verifyBase,
				agentDir: context.agentDir,
				env: context.env,
				...(fromStorage !== undefined || fromCredFile !== undefined
					? {
							fromSnapshots: {
								...(fromStorage !== undefined ? { storage: fromStorage } : {}),
								...(fromCredFile !== undefined ? { credentialFile: fromCredFile } : {}),
							},
						}
					: {}),
				snapshots: {
					...(storageOverride !== undefined ? { storage: storageOverride } : {}),
					...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
					...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
					...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
					...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
				},
			});
			if (asJson) {
				out(JSON.stringify(forked, null, 2));
			} else {
				out(
					`forked ${forked.forkedFrom.chain} gen ${forked.forkedFrom.generation} -> new chain ${forked.chain} (${forked.snapshotId} in ${forked.ms} ms)`,
				);
			}
			return 0;
		} catch (error) {
			return reportFailure(error, asJson);
		}
	}

	if (subcommand === "restore") {
		let asJson = false;
		let verifyBase = false;
		let force = false;
		let newChainFlag = false;
		let headMustBe: number | undefined;
		let skipUnacknowledged = false;
		let expectGeneration: number | undefined;
		let fromChain: string | undefined;
		let generationNum: number | undefined;
		let snapshotId: string | undefined;
		let chainOverride: string | undefined;
		let intoDir: string | undefined;
		let imagePath: string | undefined;
		let expectValue: unknown;
		let mountHelperOverride: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--verify-base") verifyBase = true;
			else if (arg === "--force") force = true;
			else if (arg === "--new-chain") newChainFlag = true;
			else if (arg === "--from-chain") {
				fromChain = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--generation") {
				generationNum = parseGenerationValue(args, i, arg);
				i += 1;
			} else if (arg === "--snapshot") {
				snapshotId = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--chain" || arg === "--snapshots-chain") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--into") {
				intoDir = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--image") {
				imagePath = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--expect") {
				expectValue = parseExpectArg(parseFlagValue(args, i, arg), context.cwd);
				i += 1;
			} else if (arg === "--mount-helper" || arg === "--snapshots-mount-helper") {
				mountHelperOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--storage" || arg === "--snapshots-storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file" || arg === "--snapshots-credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage" || arg === "--snapshots-base-storage") {
				baseStorageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file" || arg === "--snapshots-base-credential-file") {
				baseCredFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--head-must-be") {
				headMustBe = parseCountValue(args, i, arg);
				i += 1;
			} else if (arg === "--skip-unacknowledged") skipUnacknowledged = true;
			else if (arg === "--expect-generation") {
				expectGeneration = parseCountValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots restore": ${arg}`);
			}
		}
		if (skipUnacknowledged && headMustBe === undefined) {
			throw new SnapshotsUsageError(
				"--skip-unacknowledged needs --head-must-be <n>: name the unacknowledged head you expect, so no other head is replaced",
			);
		}

		// Support `atomic snapshots restore --from-chain X [--generation N] --new-chain` fork form!
		if (fromChain || newChainFlag) {
			if (!fromChain) throw new SnapshotsUsageError("--new-chain on restore needs --from-chain <chain-id>");
			try {
				const forked = await forkSnapshot({
					fromChain,
					generation: generationNum,
					snapshotId,
					chain: chainOverride,
					cwd: context.cwd,
					into: intoDir,
					imagePath,
					expect: expectValue,
					verifyBase,
					agentDir: context.agentDir,
					env: context.env,
					snapshots: {
						...(storageOverride !== undefined ? { storage: storageOverride } : {}),
						...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
						...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
						...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
						...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
					},
				});
				if (asJson) out(JSON.stringify(forked, null, 2));
				else
					out(
						`forked ${forked.forkedFrom.chain} gen ${forked.forkedFrom.generation} -> new chain ${forked.chain} (${forked.snapshotId})`,
					);
				return 0;
			} catch (error) {
				return reportFailure(error, asJson);
			}
		}

		const report = await restoreSnapshotInternal({
			cwd: context.cwd,
			generation: generationNum,
			snapshotId,
			into: intoDir,
			imagePath,
			expect: expectValue,
			verifyBase,
			force,
			agentDir: context.agentDir,
			env: context.env,
			signal: context.signal,
			...(headMustBe !== undefined ? { headMustBe } : {}),
			...(skipUnacknowledged ? { skipUnacknowledged } : {}),
			...(expectGeneration !== undefined ? { expectGeneration } : {}),
			cli: {
				...(chainOverride !== undefined ? { chain: chainOverride } : {}),
				...(storageOverride !== undefined ? { storage: storageOverride } : {}),
				...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
				...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
				...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
				...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
			},
		});
		const stopped = reportIfStopped(asJson);
		if (stopped !== undefined) return stopped;
		if (asJson) {
			out(JSON.stringify(report, null, 2));
			return report.status === "conversation-only" ? 1 : 0;
		}
		switch (report.status) {
			case "restored": {
				const skippedNote =
					report.skippedUnacknowledged !== undefined
						? `, skipped unacknowledged head gen ${report.skippedUnacknowledged} -> gen ${report.generation}`
						: `, gen ${report.generation}`;
				out(
					`restored ${report.snapshotId} (base ${report.baseId}${skippedNote}, ${formatBytesHuman(report.bytes)} diff, ${report.usedReflink ? "reflink" : "copy"} in ${report.ms} ms)`,
				);
				const covered = mountCoversShell(intoDir ?? context.cwd);
				if (covered !== undefined) {
					out(
						`Run \`cd "${covered}"\` before you edit: your shell is still in the folder the restored image now covers.`,
					);
				}
				return 0;
			}
			case "current":
				out(`current ${report.snapshotId} (generation ${report.generation}, base ${report.baseId})`);
				return 0;
			case "none":
				out(`no snapshots found${report.chain ? ` for chain ${report.chain}` : ""}`);
				return 0;
			case "conversation-only":
				errOut(`Error (${report.error?.code ?? report.why}): ${report.message}`);
				return 1;
		}
	}

	if (subcommand === "detach") {
		let asJson = false;
		let imagePath: string | undefined;
		let mountHelperOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--image") {
				imagePath = resolve(context.cwd, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--mount-helper" || arg === "--snapshots-mount-helper") {
				mountHelperOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots detach": ${arg}`);
			}
		}
		if (!imagePath) throw new SnapshotsUsageError(`"${APP_NAME} snapshots detach" needs --image <path>`);
		const mountHelper = mountHelperOverride ?? (context.env ?? process.env)[ENV_SNAPSHOTS_MOUNT_HELPER]?.trim();
		if (!mountHelper) {
			throw new SnapshotsUsageError(
				`"${APP_NAME} snapshots detach" asks a mount helper to detach the image: pass --mount-helper <socket> or set ${ENV_SNAPSHOTS_MOUNT_HELPER}`,
			);
		}
		try {
			const controller = resolveMountController({ mountHelper });
			await controller.unmount({ imagePath, mountPoint: "", format: platformImageFormat(), signal: context.signal });
			const stopped = reportIfStopped(asJson);
			if (stopped !== undefined) return stopped;
			if (asJson) out(JSON.stringify({ detached: true, imagePath }, null, 2));
			else out(`detached ${imagePath}`);
			return 0;
		} catch (error) {
			return reportFailure(error, asJson);
		}
	}

	if (subcommand === "collect") {
		let dryRun = false;
		let noActiveWriters = false;
		let asJson = false;
		let graceSeconds = DEFAULT_SNAPSHOT_GRACE_SECONDS;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--dry-run") dryRun = true;
			else if (arg === "--no-active-writers") noActiveWriters = true;
			else if (arg === "--json") asJson = true;
			else if (arg === "--grace") {
				const raw = args[i + 1];
				if (raw === undefined) throw new SnapshotsUsageError(`${arg} requires a value`);
				i += 1;
				if (!/^\d+$/u.test(raw)) {
					throw new SnapshotsUsageError(
						`Invalid --grace value "${raw}": expected a non-negative integer number of seconds`,
					);
				}
				graceSeconds = Number(raw);
			} else if (arg === "--storage" || arg === "--snapshots-storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file" || arg === "--snapshots-credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots collect": ${arg}`);
			}
		}

		try {
			const config = settings.getSnapshotStorageConfig(
				{
					env: context.env,
					cwd: context.cwd,
					agentDir: context.agentDir,
					cli: {
						...(storageOverride !== undefined ? { storage: storageOverride } : {}),
						...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
					},
				},
				{ requireStorageWhenEnabled: false },
			);
			const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, context.env));
			try {
				const result = await collectSnapshotStoreGarbage(store, { graceSeconds, dryRun, noActiveWriters });
				if (asJson) {
					out(JSON.stringify(result, null, 2));
				} else if (result.status === "skipped") {
					out(`Snapshot collection skipped (${result.skipReason ?? "busy"}) on ${store.url}.`);
				} else if (result.dryRun) {
					out(
						`Dry run on ${store.url}: scanned ${result.manifestsScanned} manifest(s) and ${result.dataObjectsScanned} data object(s); ` +
							`${result.liveObjects} live, ${result.candidateObjects.length} eligible for deletion (${result.bytesReclaimed} bytes) with grace ${graceSeconds}s.`,
					);
				} else {
					out(
						`Collected ${result.deleted.length} unreferenced object(s) (${result.bytesReclaimed} bytes) from ${store.url} ` +
							`(${result.liveObjects} live retained, ${result.skippedPrecondition.length} spared by concurrent write, ${result.failed.length} failed).`,
					);
				}
				return result.failed.length > 0 ? 1 : 0;
			} finally {
				await store.close();
			}
		} catch (error) {
			return reportFailure(error, asJson);
		}
	}

	throw new SnapshotsUsageError(`Unknown snapshots subcommand "${subcommand}"`);
}
