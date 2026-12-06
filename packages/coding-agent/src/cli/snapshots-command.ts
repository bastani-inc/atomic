/**
 * `atomic snapshots` CLI command for disk-image worktree snapshots. Run `atomic snapshots --help` for every
 * subcommand and option. Usage mistakes print one line and exit 2; failures print one line and exit 1.
 */

import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { APP_NAME } from "../config.js";
import { SettingsManager } from "../core/settings-manager.ts";
import {
	CachedSnapshotObjectStore,
	collectSnapshotStoreGarbage,
	DEFAULT_SNAPSHOT_GRACE_SECONDS,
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
	changeFolderCommand,
	commandInFolder,
	ensureSnapshotBase,
	type ForkSnapshotReport,
	forkSnapshot,
	forkSnapshotInternal,
	formatBytesHuman,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshotGenerations,
	lowDiskSpaceNotice,
	prepareSnapshotBase,
	quoteShellWord,
	type RemoveSnapshotChainReport,
	readChainMarker,
	removeSnapshotChain,
	resolveWorktreeStateDir,
	restoreSnapshotInternal,
	rollbackSnapshot,
	SnapshotError,
	saveSnapshotInternal,
	snapshotHeadInternal,
	snapshotStatusInternal,
	writtenWhileDetachedNotice,
} from "../core/snapshots/index.js";
import { checkSnapshotMounting, type SnapshotMountCheck } from "../core/snapshots/mount-check.js";
import {
	type SnapshotBaseProgress,
	type SnapshotErrorCode,
	type SnapshotStatusReport,
	UNUSABLE_STORAGE_ERROR_CODES,
} from "../core/snapshots/types.js";
import { projectTrust } from "../core/storage/storage-status.js";

const HELP = `Usage:
  ${APP_NAME} snapshots status [--check] [--json] [--worktree <dir>] [--snapshots | --no-snapshots] [--storage <url>] [--base-storage <url>] [--chain <chain-id>] [--credential-file <path>] [--base-credential-file <path>] [--mount-helper <path>]
  ${APP_NAME} snapshots on [--storage <url>] [--project]
  ${APP_NAME} snapshots off [--project]
  ${APP_NAME} snapshots storage <url> [--project]
  ${APP_NAME} snapshots base create [--repo <url|path>] [--ref <ref>] [--source-image <path>] [--size <bytes>] [--env-hash <hash>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--json]
  ${APP_NAME} snapshots base ensure <baseId> [--verify-base] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--json]
  ${APP_NAME} snapshots base seed <file|baseId> [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--json]
  ${APP_NAME} snapshots base verify [--all] [--json]
  ${APP_NAME} snapshots init --base <baseId> [--worktree <dir>] [--chain <chain-id>] [--image <path>] [--force] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--json]
  ${APP_NAME} snapshots save [--worktree <dir>] [--snapshots | --no-snapshots] [--chain <chain-id>] [--new-chain] [--force] [--base <baseId>] [--image <path>] [--base-image <path>] [--mount-helper <path>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--engine <mode>] [--json]
  ${APP_NAME} snapshots restore [--snapshots | --no-snapshots] [--chain <chain-id>] [--generation <n> | --snapshot <id>] [--force] [--expect <json|str>] [--mount-helper <path>] [--from-chain <chain-id> --new-chain] [--into <dir>] [--image <path>] [--verify-base] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--json]
  ${APP_NAME} snapshots head [--worktree <dir>] [--snapshots | --no-snapshots] [--chain <chain-id>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--json]
  ${APP_NAME} snapshots list [--worktree <dir>] [--chain <chain-id>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--json]
  ${APP_NAME} snapshots rollback (--generation <n> | --snapshot <id>) [--worktree <dir>] [--snapshots | --no-snapshots] [--chain <chain-id>] [--force] [--expect <json|str>] [--mount-helper <path>] [--into <dir>] [--image <path>] [--verify-base] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--json]
  ${APP_NAME} snapshots fork (--from-chain <chain-id> [--generation <n> | --snapshot <id>] | --new-chain) [--worktree <dir>] [--chain <new-chain-id>] [--from-storage <url>] [--from-credential-file <path>] [--mount-helper <path>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--into <dir>] [--image <path>] [--verify-base] [--json]
  ${APP_NAME} snapshots remove --chain <chain-id> [--dry-run] [--yes] [--force] [--no-active-writers] [--worktree <dir>] [--storage <url>] [--credential-file <path>] [--json]
  ${APP_NAME} snapshots collect [--dry-run] [--grace <seconds>] [--no-active-writers] [--storage <url>] [--credential-file <path>] [--json]

Commands:
  status   Show whether worktree snapshots are turned on and whether they are being saved, the storage URL, the
           chain, image format, engine and file system, size limits, compression, turn-end support, a warning when
           this worktree is behind the stored head, notices for removed pre-0.11 settings, and the last snapshot.
           Pass --check to write and read one fixed key under the storage prefix, and to make, mount and detach a
           small test disk image in the image folder (exit 1 if either fails).
  on       Turn worktree snapshots on in global settings (or project settings with --project), then check the
           storage and that a test disk image mounts here, and warn about what fails.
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
           On macOS and Windows a save detaches the image and refuses while programs use the worktree;
           pass --force to detach anyway (those programs lose their open files and fail their writes).
           On Linux without quick copies (ext4, XFS without reflink) a save detaches the image and mounts it
           again; while your shell or another program is inside the worktree it pauses the worktree instead,
           for at most 10 seconds, to copy its image.
  restore  Download the verified base + chunks, apply onto a reflink clone of the base, and mount.
           Pass --generation <n> or --snapshot <id> to name the head explicitly; an older generation is refused,
           and the chain isn't changed: fork it (fork --from-chain <chain-id> --generation <n> --into <dir>) to look
           at it, or roll back to it (rollback --generation <n>) to move the chain back.
           Pass --force to replace a local image that has unsaved changes.
  head     Show whether this worktree matches the stored chain head, with the head's metadata (including attestation).
  list     List every retained generation on a chain (plus store head summary and attestation).
  rollback Publish a new generation equal to an earlier generation (after mount succeeds) under the usual fence.
  fork     Start a new chain (generation 1) from a stored generation (--from-chain) or this worktree (--new-chain).
  remove   Remove a chain from snapshot storage: its head and the manifests of its generations. Then
           \`${APP_NAME} snapshots collect\` deletes the stored objects no other chain uses. Pass --dry-run to see the
           head, the generations and about how many bytes collect would free. It can't be undone: on a terminal it
           asks first; elsewhere it needs --yes. It refuses the chain this worktree saves to unless you pass --force;
           that worktree's next save then starts the chain afresh. When it can't tell whether this worktree saves to
           the chain in this storage, it refuses too and says what to run. --no-active-writers: you assert that nothing
           saves to this storage, for storage that can't refuse deleting a head a save just changed.
  collect  Run mark-and-sweep garbage collection on snapshot storage, deleting unreferenced data
           objects older than --grace seconds (default ${DEFAULT_SNAPSHOT_GRACE_SECONDS}, at least ${MIN_SAFE_SNAPSHOT_GRACE_SECONDS}). Pass --dry-run to preview.
           --no-active-writers: you assert that no save runs against this storage while collect runs; it allows
           a shorter --grace and stores that can't refuse a stale delete.
           It exits 3 when it deleted nothing because saves might be running (run it again with
           --no-active-writers when nothing saves to this storage).

Options:
  --worktree <dir>      The worktree folder (default: the current directory). Use it to save or inspect a worktree
                        without making it your shell's current directory. Relative paths in other options, such
                        as --credential-file, still name files in the current directory.
  --storage <url>       Snapshot storage for this command (default: snapshots.storage).
  --base-storage <url>  Separate snapshot storage for shared prepared bases (default: --storage).
  --credential-file <path>  A credential file a host writes for --storage (instead of your own sign-in).
  --base-credential-file <path>  Credential file for --base-storage.
  --from-storage <url>  (fork) Read the source chain from other storage.
  --from-credential-file <path>  (fork) Credential file for --from-storage; it needs --from-storage.
  --mount-helper <path> Program that mounts and unmounts worktree images (default: snapshots.mountHelper).
  --engine <mode>       (save) How the diff finds changed blocks: auto, metadata-only, or content.
  --snapshots, --no-snapshots  Turn snapshots on or off for this command only, as they do for an \`${APP_NAME}\`
                        session. Only the commands that refuse while snapshots are off take them: status, save,
                        restore, rollback and head.
  --json                Print one JSON document on stdout, errors included: {"error": {"code", "message"}}.
                        A usage mistake has code "usage".
  --snapshots-<name>    --storage, --base-storage, --chain, --credential-file, --base-credential-file,
                        --mount-helper and --engine also take the --snapshots-<name> spelling of \`${APP_NAME}\` runs.

Exit codes:
  0  Done, a dry run included.
  1  Failed, or you answered no when remove asked to confirm.
  2  Usage mistake, including remove without --yes where there is no terminal to confirm on.
  3  collect deleted nothing because saves might be running.
`;

export interface SnapshotsCommandContext {
	readonly cwd: string;
	readonly agentDir: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly stdout?: (line: string) => void;
	readonly stderr?: (line: string) => void;
	/**
	 * Asks a yes-or-no question for a command that can't be undone. Default: asks on the terminal when stdin and stdout
	 * are both terminals; otherwise there is nobody to ask and the command needs --yes.
	 */
	readonly confirm?: (question: string) => Promise<boolean>;
}

/**
 * Asks `question` with a `[y/N]` hint and reads one answer: `y` or `yes` (any case) is yes; anything else, an empty
 * line, Ctrl+D or Ctrl+C is no.
 */
export async function confirmOnTerminal(
	question: string,
	streams: { readonly input: NodeJS.ReadableStream; readonly output: NodeJS.WritableStream } = {
		input: process.stdin,
		output: process.stdout,
	},
): Promise<boolean> {
	const rl = createInterface({ input: streams.input, output: streams.output });
	// Input that ends before a line is answered (Ctrl+D, a closed pipe) is a no, not a question left waiting.
	const ended = new Promise<string>((resolve) => rl.once("close", () => resolve("")));
	try {
		return /^y(es)?$/iu.test((await Promise.race([rl.question(`${question} [y/N] `), ended])).trim());
	} catch {
		// Ctrl+D or Ctrl+C at the question is a no.
		return false;
	} finally {
		rl.close();
	}
}

/** What `atomic snapshots remove` shows before it removes anything, or after a dry run. */
function describeChainRemoval(report: RemoveSnapshotChainReport): string[] {
	const lines = [
		report.head
			? `Chain ${report.chain} in ${report.storage}: head generation ${report.head.generation} (snapshot ${report.head.snapshotId}, saved ${report.head.updatedAt}), ${report.generations.length} generation(s) kept (${report.generations[0]?.generation ?? report.head.generation}–${report.head.generation}).`
			: `Chain ${report.chain} in ${report.storage} has no head; an earlier removal left ${report.manifestKeys.length} of its manifest(s).`,
		`Removing it deletes ${report.head ? "its head and " : ""}its ${report.manifestKeys.length} manifest(s). \`${APP_NAME} snapshots collect\` then deletes about ${formatBytesHuman(report.reclaimableBytes)} of stored objects that no other chain or prepared base uses.`,
	];
	if (report.worktreeChain === "yes") {
		lines.push(
			`This worktree saves to this chain: removing it needs --force, and the worktree's next save then starts the chain afresh at generation 1.`,
		);
	} else if (report.worktreeChain === "unknown") {
		lines.push(
			`This worktree's marker names this chain, but Atomic can't tell whether it saves to it in this storage: removing it needs --force and leaves the marker as it is. If the worktree's next save then stops with head-missing, run \`${APP_NAME} snapshots save --new-chain\` in it.`,
		);
	}
	return lines;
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

function errorPayload(error: unknown): { readonly code: string; readonly message: string } {
	return {
		code:
			isSnapshotError(error) || isSnapshotConfigError(error) || isSnapshotStoreError(error) ? error.code : "error",
		message: error instanceof Error ? error.message : String(error),
	};
}

function isUnusableStorageCode(code: string | undefined): code is SnapshotErrorCode {
	return code !== undefined && UNUSABLE_STORAGE_ERROR_CODES.has(code);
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
	"quickCopy",
	"quickCopyNote",
	"behind",
	"removedSettings",
	"credential",
	"last",
	"imageInOtherFolder",
	"notMounted",
] as const satisfies readonly (keyof SnapshotStatusReport)[];

/** The `Mount check:` line of `status --check` and `on`. */
function mountCheckLine(mountCheck: SnapshotMountCheck): string {
	if (mountCheck.ok === null) return `Mount check: ${mountCheck.message}`;
	return `Mount check: ${mountCheck.ok ? "ok" : "failed"} (${mountCheck.ms} ms) — ${mountCheck.message}`;
}

function statusJson(
	status: SnapshotStatusReport,
	extra: Readonly<Record<"worktree" | "cache" | "check" | "checkError" | "mountCheck", unknown>>,
): Record<string, unknown> {
	const json: Record<string, unknown> = {};
	for (const key of STATUS_JSON_KEYS) json[key] = status[key] ?? null;
	return { ...json, ...extra };
}

/** Subcommands that act on one worktree and take `--worktree <dir>` in place of the current directory. */
const WORKTREE_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"status",
	"save",
	"head",
	"init",
	"list",
	"rollback",
	"fork",
]);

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

/** Whether `folder` is where a file system is mounted (its device differs from its parent's). */
async function isMountPoint(folder: string): Promise<boolean> {
	try {
		const [self, parent] = await Promise.all([stat(folder), stat(dirname(folder))]);
		return self.dev !== parent.dev;
	} catch {
		return false;
	}
}

/** `args` without `flag` and the value after it. */
function withoutFlag(args: readonly string[], flag: string): readonly string[] {
	const at = args.indexOf(flag);
	return at < 0 ? args : [...args.slice(0, at), ...args.slice(at + 2)];
}

/**
 * The refusal for a command that must detach the worktree image while the shell that ran it is inside the worktree,
 * which keeps the image busy. It gives the command to run from the parent folder instead.
 */
function shellInsideWorktreeError(
	subcommand: string,
	args: readonly string[],
	dirFlag: string,
	worktree: string,
	ranIn: string,
) {
	return new SnapshotError({
		code: "busy",
		message: `Your shell is inside the worktree ${worktree}, so its image can't be detached for this. Run it from outside instead: \`${commandFromOutside(subcommand, args, dirFlag, worktree, ranIn)}\`.`,
		retryable: false,
	});
}

/** Options whose value is a file or folder path, which a command run from another folder must give in full. */
const PATH_VALUED_OPTIONS: ReadonlySet<string> = new Set([
	"--image",
	"--base-image",
	"--into",
	"--credential-file",
	"--snapshots-credential-file",
	"--base-credential-file",
	"--snapshots-base-credential-file",
	"--from-credential-file",
	"--mount-helper",
	"--snapshots-mount-helper",
]);

/**
 * The command that runs `subcommand` with `args` on `worktree` from the folder that holds it. Path values the person
 * typed relative to `ranIn`, the folder the command ran in, are given in full, because they'd mean another file there.
 */
function commandFromOutside(
	subcommand: string,
	args: readonly string[],
	dirFlag: string,
	worktree: string,
	ranIn: string,
): string {
	const rest = args
		.slice(1)
		.map((arg, i, all) => (i > 0 && PATH_VALUED_OPTIONS.has(all[i - 1]!) ? resolve(ranIn, arg) : arg))
		.map((arg) => quoteShellWord(arg))
		.join(" ");
	const command = `${APP_NAME} snapshots ${subcommand}${rest ? ` ${rest}` : ""} ${dirFlag} ${quoteShellWord(worktree)}`;
	return commandInFolder(dirname(worktree), command);
}

/**
 * A folder as the engine writes it into a suggested command (`quoteShellWord`): a POSIX double-quoted word, a
 * PowerShell single-quoted word, or a bare word.
 */
const ENGINE_QUOTED_WORD = String.raw`(?:"(?:[^"\\]|\\.)*"|'(?:[^'\u2018-\u201b]|['\u2018-\u201b]{2})*'|[^\s\x60'"]+)`;

/**
 * A refusal to detach the worktree for `fork --new-chain`, in fork's words: the engine's busy text suggests saving,
 * and `save --force`, which fork doesn't take. It gives the fork command to run from outside the worktree instead,
 * and says so first when the shell running fork is inside it.
 */
function forkBusyError(error: SnapshotError, args: readonly string[], worktree: string, ranIn: string): SnapshotError {
	const shellInside = mountCoversShell(worktree);
	// With the shell inside, the sentence added below gives the command; otherwise this one does.
	const forkFromOutside =
		shellInside === undefined
			? `run \`${commandFromOutside("fork", args, "--worktree", worktree, ranIn)}\``
			: "fork it from outside the worktree";
	const message = error.message
		.replace(/ ?To detach anyway, run `atomic snapshots save --force`: [^.]*\./u, "")
		.replace(/; to detach anyway, run `atomic snapshots save --force` \([^)]*\)/u, "")
		.replace(
			new RegExp(
				String.raw`run \x60atomic snapshots save --worktree ${ENGINE_QUOTED_WORD}\x60 from outside the worktree`,
				"u",
			),
			() => forkFromOutside,
		)
		.replace("then save again.", "then run the fork again.");
	return new SnapshotError({
		code: "busy",
		message:
			shellInside === undefined
				? message
				: `${message} Your shell is inside the worktree; to fork it from outside instead, run \`${commandFromOutside("fork", args, "--worktree", shellInside, ranIn)}\`.`,
		retryable: error.retryable,
		cause: error,
	});
}

/**
 * A fork that published its new chain but couldn't put that chain's files in the folder it was given (a full disk, for
 * example): the error line to print, which says what happened and how to finish, or nothing when the files are there.
 */
function forkFilesNotPlaced(
	forked: ForkSnapshotReport,
	folder: string,
	text: (message: string) => string,
): string | undefined {
	const restored = forked.restored;
	if (restored?.status !== "conversation-only") return undefined;
	return (
		`Error (${restored.error?.code ?? restored.why}): Forked chain ${forked.forkedFrom.chain} generation ${forked.forkedFrom.generation} ` +
		`to the new chain ${forked.chain} (${forked.snapshotId}), but its files couldn't be put in ${folder}: ${text(restored.message)} ` +
		`Fix that, then run \`${APP_NAME} snapshots restore --chain ${forked.chain} --into ${quoteShellWord(folder)}\`.`
	);
}

function untrustedProjectMessage(): string {
	return (
		"This project is not trusted, so Atomic won't change its .atomic/settings.json. Open Atomic in this folder " +
		"and choose to trust the project, or leave out --project to change your global settings."
	);
}

/** The stderr line `base create` prints as each step of preparing a base starts. */
function baseProgressLine(step: SnapshotBaseProgress, repo: string | undefined, ref: string | undefined): string {
	switch (step.phase) {
		case "copying-image":
			return "Copying the source image...";
		case "creating-image":
			return `Creating a ${formatBytesHuman(step.bytes ?? 0)} disk image...`;
		case "checking-out":
			return `Checking out ${repo ?? "the repository"}${ref !== undefined ? ` at ${ref}` : ""}...`;
		case "running-setup":
			return "Running setup in the image...";
		case "reusing":
			return `Base ${step.baseId} already holds this; reusing it...`;
		case "hashing":
			return "Hashing the image (it reads the whole image, so a large one takes a while)...";
		case "packing":
			return "Packing the image for upload...";
		case "uploading":
			return `Uploading ${formatBytesHuman(step.bytes ?? 0)}...`;
		case "caching":
			return "Caching the base on this machine...";
	}
}

/** A duration for people: milliseconds under a second, then seconds with one decimal ("10.2 s"). */
function formatDuration(ms: number): string {
	return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function parseExpectArg(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
	}
}

/**
 * Lets a snapshots command piped into a reader such as head end quietly: once the reader closes the pipe, output that can no longer be
 * delivered is dropped instead of crashing with an unhandled `write EPIPE`. Any other stream error is thrown as before.
 */
export function endQuietlyWhenReaderCloses(stream: NodeJS.WritableStream & { destroy(): void }): void {
	stream.on("error", (error: NodeJS.ErrnoException) => {
		if (error.code !== "EPIPE") throw error;
		stream.destroy();
	});
}

/**
 * Engine messages serve the SDK too: they offer `--force (force: true)` and suggest a bare
 * `atomic snapshots restore --force`. On the command line, name only the flag, and only for a command that takes it,
 * and suggest the command that was run, with `--force`.
 */
function commandLineText(message: string, typedArgs: readonly string[]): string {
	const subcommand = typedArgs[0] ?? "";
	let text =
		subcommand === "save" || subcommand === "restore" || subcommand === "rollback"
			? message.replace(/ \(force: true(?: in the SDK)?\)/gu, "")
			: message
					.replace(/,? or pass --force \(force: true(?: in the SDK)?\) to [^.]*\./gu, ".")
					.replace(/ ?Pass --force \(force: true\) to [^.]*\./gu, "");
	if (subcommand === "restore" || subcommand === "rollback") {
		const forced = typedArgs.includes("--force") ? typedArgs : [...typedArgs, "--force"];
		const rerun = [
			`${APP_NAME} snapshots`,
			...forced.filter((arg) => arg !== "--json").map((arg) => quoteShellWord(arg)),
		];
		// A callback keeps `$` sequences in the suggested command literal.
		const suggested = `\`${rerun.join(" ")}\``;
		text = text.replace(
			new RegExp(String.raw`\x60atomic snapshots restore --force(?: --into ${ENGINE_QUOTED_WORD})?\x60`, "gu"),
			() => suggested,
		);
	}
	return text;
}

export async function runSnapshotsCommand(args: readonly string[], context: SnapshotsCommandContext): Promise<number> {
	const out = context.stdout ?? ((line: string) => console.log(line));
	const errOut = context.stderr ?? ((line: string) => console.error(line));
	try {
		let commandArgs = args;
		let cwd = context.cwd;
		const worktreeAt = args.indexOf("--worktree");
		if (worktreeAt > 0 && WORKTREE_SUBCOMMANDS.has(args[0] ?? "")) {
			cwd = resolve(context.cwd, parseFlagValue(args, worktreeAt, "--worktree"));
			// A relative path the person typed names a file in the folder the command ran in, not in the worktree.
			commandArgs = [...args.slice(0, worktreeAt), ...args.slice(worktreeAt + 2)].map((arg, i, all) =>
				i > 0 && PATH_VALUED_OPTIONS.has(all[i - 1]!) && !arg.startsWith("-") ? resolve(context.cwd, arg) : arg,
			);
		}
		return await runSnapshotsSubcommand(commandArgs, { ...context, cwd }, args, context.cwd);
	} catch (error) {
		if (error instanceof SnapshotsUsageError) {
			const message = `${error.message}. Run "${APP_NAME} snapshots --help" for usage.`;
			if (args.includes("--json")) out(JSON.stringify({ error: { code: "usage", message } }, null, 2));
			else errOut(`Error: ${message}`);
			return 2;
		}
		const payload = errorPayload(error);
		const message = commandLineText(payload.message, args);
		if (args.includes("--json")) out(JSON.stringify({ error: { ...payload, message } }, null, 2));
		else errOut(`Error: ${message}`);
		return 1;
	}
}

async function runSnapshotsSubcommand(
	args: readonly string[],
	context: SnapshotsCommandContext,
	typedArgs: readonly string[],
	/** The folder the command ran in, which relative paths the person typed are relative to. */
	ranIn: string,
): Promise<number> {
	const out = context.stdout ?? ((line: string) => console.log(line));
	const errOut = context.stderr ?? ((line: string) => console.error(line));
	const subcommand = args[0];
	const cliText = (message: string): string => commandLineText(message, typedArgs);
	/** JSON output, with every `message` in command-line words. */
	const cliJson = (value: unknown): string =>
		JSON.stringify(
			value,
			(key, field: unknown) => (key === "message" && typeof field === "string" ? cliText(field) : field),
			2,
		);
	const reportFailure = (error: unknown, asJson: boolean): number => {
		const payload = errorPayload(error);
		if (asJson) out(cliJson({ error: payload }));
		else errOut(`Error: ${cliText(payload.message)}`);
		return 1;
	};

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

		const mountCheck =
			check && liveStatus.imageDir !== undefined
				? await checkSnapshotMounting({
						imageDir: liveStatus.imageDir,
						...(liveStatus.mountHelper ? { mountHelper: liveStatus.mountHelper } : {}),
					})
				: undefined;

		// A check that finds the storage unusable (missing container, refused credentials) means nothing is saved.
		const checkCode = checkError?.code ?? (probe?.ok === false ? probe.errorCode : undefined);
		const shown: SnapshotStatusReport = isUnusableStorageCode(checkCode)
			? {
					...liveStatus,
					active: false,
					configError: { code: checkCode, message: checkError?.message ?? probe?.message ?? "" },
				}
			: liveStatus;

		if (asJson) {
			out(
				JSON.stringify(
					statusJson(shown, {
						worktree: isWorktree,
						cache:
							cacheStats ??
							(config?.cacheDir !== undefined ? { dir: config.cacheDir, maxBytes: config.cacheMaxBytes } : null),
						check: probe ?? null,
						checkError: checkError ?? null,
						mountCheck: mountCheck ?? null,
					}),
					null,
					2,
				),
			);
		} else {
			if (shown.on && !shown.active) {
				const storageState =
					shown.configError?.code === "no-storage" || shown.configError === undefined
						? "not configured"
						: shown.configError.code === "access-denied"
							? "not writable"
							: `invalid (${shown.configError.code})`;
				out(`Requested: on (${requestLabel}) · Storage: ${storageState} · Snapshots: off, nothing is being saved`);
			} else if (shown.active && check && checkCode !== undefined) {
				// The settings are usable, but this check couldn't reach or use the storage: nothing saves until it can.
				const storageState = checkCode === "unreachable" ? "unreachable" : `failing (${checkCode})`;
				out(
					`Requested: on (${requestLabel}) · Storage: ${storageState} · Snapshots: not saving until the storage answers`,
				);
			} else if (!shown.on && shown.removedSettings?.some((removed) => removed.key === "snapshots.enabled")) {
				out("Requested: off (snapshots.enabled from Atomic 0.10 is ignored) · Snapshots: off");
			} else {
				out(`Snapshots: ${shown.active ? "on" : "off"} (${requestLabel})`);
			}
			if (shown.storage !== undefined) {
				out(
					`Snapshot storage: ${shown.storage} (${shown.storageType}, from ${formatSnapshotSettingSource(shown.storageSource ?? "default", sourcePaths)})`,
				);
			} else if (!shown.on) {
				out("Snapshot storage: not configured");
			}
			if (shown.configError !== undefined) out(shown.configError.message);
			if (shown.baseStorage !== undefined) {
				out(
					`Base storage: ${shown.baseStorage} (${shown.baseStorageType}, from ${formatSnapshotSettingSource(shown.baseStorageSource ?? "default", sourcePaths)})`,
				);
			}
			const engineSuffix = shown.availableEngine
				? `, on ${shown.fsType ?? "file system"}: ${shown.availableEngine}`
				: "";
			out(
				`Image format: ${shown.imageFormat} | Engine: ${shown.engine} (${formatSnapshotSettingSource(shown.engineSource ?? "default", sourcePaths)}${engineSuffix})${shown.compression ? ` | Compression: ${shown.compression}` : ""}`,
			);
			if (shown.imageSizeBytes !== undefined && shown.maxDiffBytes !== undefined) {
				out(
					`Limits: imageSizeBytes ${formatBytesHuman(shown.imageSizeBytes)} (${formatSnapshotSettingSource(shown.imageSizeBytesSource ?? "default", sourcePaths)}), ` +
						`maxDiffBytes ${formatBytesHuman(shown.maxDiffBytes)} (${formatSnapshotSettingSource(shown.maxDiffBytesSource ?? "default", sourcePaths)})`,
				);
			}
			// Turn-end saves are a property of a worktree; a plain folder gets the line that says how to make one.
			if (shown.on && isWorktree) {
				out(
					shown.turnEndSupported
						? "Turn-end snapshots: on (after each turn that writes files, and after a reply that runs no tool unless an earlier turn of that reply saved)"
						: `Turn-end snapshots: ${shown.turnEndNote?.replace(/^Turn-end snapshots are /u, "") ?? "off"}`,
				);
			}
			if (shown.on && shown.quickCopyNote !== undefined) out(shown.quickCopyNote);
			if (shown.mountHelper) out(`Mount helper: ${shown.mountHelper}`);
			if (shown.behind) {
				out(
					`Warning: this worktree is behind the store head (local generation ${shown.behind.localGeneration}, store head generation ${shown.behind.headGeneration} updated ${shown.behind.headUpdatedAt}). Run \`${APP_NAME} snapshots restore\` to pull the newer head, or \`${APP_NAME} snapshots fork --new-chain\` to keep local work separately.`,
				);
			}
			for (const removed of shown.removedSettings ?? []) {
				out(`Removed setting (${removed.key}, ${removed.source}): ${removed.message}`);
			}
			if (shown.last) {
				const enginePart = shown.last.engine ? `, engine ${shown.last.engine}` : "";
				const basePart = shown.last.baseId ? `, base ${shown.last.baseId}` : "";
				out(
					`Last snapshot: ${shown.last.snapshotId} (generation ${shown.last.generation}${enginePart}${basePart}, saved ${shown.last.savedAt})`,
				);
			}
			if (shown.chain && shown.chainSource !== undefined && shown.chainSource !== "default") {
				out(`Chain: ${shown.chain} (${formatSnapshotSettingSource(shown.chainSource, sourcePaths)})`);
			} else if (shown.chain) {
				out(`Chain: ${shown.chain} (this worktree's saved chain; restore elsewhere with --chain ${shown.chain})`);
			} else if (isWorktree) {
				out("Chain: none yet (made on the first save, or pass --chain <chain-id> / ATOMIC_SNAPSHOTS_CHAIN)");
			}
			if (shown.notMounted !== undefined) {
				out(`This folder: ${shown.notMounted.message}`);
			}
			if (!isWorktree && shown.imageInOtherFolder !== undefined) {
				out(`This folder: ${shown.imageInOtherFolder.message}`);
			} else if (!isWorktree) {
				out(
					`This folder: not a snapshot worktree, so nothing here is saved. To make one, prepare a base with \`${APP_NAME} snapshots base create --repo <url>\`, then run \`${APP_NAME} snapshots init --base <baseId> --worktree <empty-folder>\` and \`cd\` into that folder.`,
				);
			}
			if (shown.credential !== undefined) {
				out(`Credential: ${shown.credential.type} (from ${shown.credential.source})`);
			}
			const cacheLine =
				cacheStats ??
				(config?.cacheDir !== undefined ? { dir: config.cacheDir, maxBytes: config.cacheMaxBytes } : undefined);
			if (cacheLine !== undefined) {
				out(`Read-through cache: ${cacheLine.dir} (limit ${Math.round(cacheLine.maxBytes / (1024 * 1024))} MiB)`);
			}
			if (shown.active && !check) {
				out(
					`Run \`${APP_NAME} snapshots status --check\` to test that Atomic can reach and write to this storage and mount worktree images here.`,
				);
			}
			if (probe !== undefined)
				out(`Storage check: ${probe.ok ? "ok" : "failed"} (${probe.latencyMs} ms) — ${probe.message}`);
			if (checkError !== undefined) errOut(`Check failed: ${checkError.message}`);
			if (mountCheck !== undefined) out(mountCheckLine(mountCheck));
			if (check) {
				const storageOk = checkError === undefined && probe?.ok === true;
				out(
					!storageOk || mountCheck?.ok === false
						? "Check: failed"
						: mountCheck?.ok === true
							? "Check: ok"
							: "Check: storage ok; mounting not checked",
				);
			}
		}

		if (check && (checkError !== undefined || !probe?.ok || mountCheck?.ok === false || (shown.on && !shown.active)))
			return 1;
		return 0;
	}

	if (subcommand === "on") {
		let storageUrl: string | undefined;
		let scope: "global" | "project" = "global";
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--storage" || arg === "--snapshots-storage") {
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
		const mountCheck = await checkSnapshotMounting({
			imageDir: effective.imageDir,
			...(effective.mountHelper ? { mountHelper: effective.mountHelper } : {}),
		});
		if (mountCheck.ok === false) {
			errOut(
				`Warning: ${mountCheck.message} Until then, Atomic can't make, restore or save worktrees. Check again with \`${APP_NAME} snapshots status --check\`.`,
			);
		} else {
			out(mountCheckLine(mountCheck));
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
					if (!/^\d+$/u.test(raw) || Number(raw) < 1 || !Number.isSafeInteger(Number(raw))) {
						throw new SnapshotsUsageError(
							`Invalid --size value "${raw}": expected a positive whole number of bytes`,
						);
					}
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
					...(asJson
						? {}
						: { onProgress: (step: SnapshotBaseProgress) => errOut(baseProgressLine(step, repoUrl, ref)) }),
					snapshots: {
						...(storageOverride ? { storage: storageOverride } : {}),
						...(credFileOverride ? { credentialFile: credFileOverride } : {}),
						...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
						...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
					},
				});
				if (asJson) {
					out(JSON.stringify({ base: res.base, localBasePath: res.localBasePath, reused: res.reused }, null, 2));
				} else {
					const commit = res.base.head !== undefined ? ` from commit ${res.base.head.slice(0, 12)}` : "";
					out(
						`${res.reused ? `reused base ${res.base.baseId}, prepared before${commit}` : `created base ${res.base.baseId}`} (${res.base.imageFormat}, ${formatBytesHuman(res.base.compactBytes)} stored, cached at ${res.localBasePath})`,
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
			} else if (result.cached === 0) {
				out(`No base images are cached in ${config.baseCacheDir}.`);
			} else {
				const notDue = result.cached - result.checked;
				out(
					`Checked ${result.checked} of ${result.cached} cached base image(s) in ${config.baseCacheDir}: ${result.valid} intact, ${result.evicted} removed because they no longer matched their recorded hash (they are downloaded again when needed).` +
						(notDue > 0
							? ` ${notDue} ${notDue === 1 ? "was" : "were"} checked in the last 24 hours and ${notDue === 1 ? "isn't" : "aren't"} due yet; run \`${APP_NAME} snapshots base verify --all\` to check ${notDue === 1 ? "it" : "them"} now.`
							: ""),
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
				else if (arg === "--verify-base" && action === "ensure") verifyBase = true;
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
		let force = false;
		let baseId: string | undefined;
		let chainOverride: string | undefined;
		let imagePath: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--force") force = true;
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
				`Error: Atomic would mount the worktree image over ${shellInside}, the folder your shell is in. Your shell would keep showing the empty folder underneath, and edits made there would never be saved. Run it from another folder instead: \`${commandInFolder(dirname(context.cwd), `${APP_NAME} snapshots init --base ${quoteShellWord(baseId)} --worktree ${quoteShellWord(context.cwd)}`)}\`, then \`${changeFolderCommand(context.cwd)}\`.`,
			);
			return 1;
		}
		try {
			const res = await initSnapshotWorktree({
				cwd: context.cwd,
				baseId,
				chain: chainOverride,
				imagePath,
				...(force ? { force: true } : {}),
				agentDir: context.agentDir,
				env: context.env,
				snapshots: {
					...(storageOverride ? { storage: storageOverride } : {}),
					...(credFileOverride ? { credentialFile: credFileOverride } : {}),
					...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
					...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
				},
			});
			if (asJson) out(cliJson(res));
			else out(`initialized worktree on chain ${res.chain} from base ${res.base.baseId} at ${res.mountPoint}`);
			return 0;
		} catch (error) {
			return reportFailure(error, asJson);
		}
	}

	if (subcommand === "save") {
		let asJson = false;
		let newChain = false;
		let force = false;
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
		let onOverride: boolean | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--snapshots") onOverride = true;
			else if (arg === "--no-snapshots") onOverride = false;
			else if (arg === "--new-chain") newChain = true;
			else if (arg === "--force") force = true;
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
				const raw = parseFlagValue(args, i, arg);
				i += 1;
				if (raw !== "auto" && raw !== "metadata-only" && raw !== "content") {
					throw new SnapshotsUsageError(`Invalid ${arg} value "${raw}": expected auto, metadata-only, or content`);
				}
				engineOverride = raw;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots save": ${arg}`);
			}
		}

		if (force) {
			errOut(
				"--force detaches the worktree even if programs are using it; those programs lose their open files and fail their writes.",
			);
		}
		const saveOptions = {
			cwd: context.cwd,
			newChain,
			...(force ? { force: true } : {}),
			baseId,
			imagePath,
			baseImagePath,
			agentDir: context.agentDir,
			env: context.env,
			cli: {
				...(onOverride !== undefined ? { on: onOverride } : {}),
				...(chainOverride !== undefined ? { chain: chainOverride } : {}),
				...(storageOverride !== undefined ? { storage: storageOverride } : {}),
				...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
				...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
				...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
				...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
				...(engineOverride !== undefined ? { engine: engineOverride } : {}),
			},
		};
		let report = await saveSnapshotInternal({ ...saveOptions, reason: "manual" });
		if (!report.saved && report.error.code === "no-quick-copy") {
			// Without a quick copy the worktree can't stay mounted while it saves: detach it, save, and mount it again,
			// as a save on macOS or Windows does. When the shell running this or another program keeps the worktree
			// busy, the save pauses it briefly to copy its image instead, as the save at the end of a session does.
			report = await saveSnapshotInternal({ ...saveOptions, reason: "release", keepMounted: true });
			const shellInside = mountCoversShell(context.cwd);
			if (!report.saved && report.error.code === "busy" && shellInside !== undefined) {
				report = {
					...report,
					error: new SnapshotError({
						code: "busy",
						message: `${report.error.message} Your shell is inside the worktree; to save it from outside instead, run \`${commandFromOutside("save", args, "--worktree", shellInside, ranIn)}\`.`,
						retryable: report.error.retryable,
						cause: report.error,
					}),
				};
			}
		}
		if (asJson) {
			out(cliJson(report));
			return report.saved ? 0 : 1;
		}
		if (report.saved && report.unchanged) {
			out(
				`Nothing changed since generation ${report.generation} on chain ${report.chain}; nothing uploaded. Restore elsewhere with: ${APP_NAME} snapshots restore --chain ${report.chain} --into <empty-folder>`,
			);
			return 0;
		}
		if (report.saved) {
			// The engine's own fallback reason is for --json and bug reports; people get what it means.
			const engineNote = report.fallbackReason
				? ` (${report.engine}: this file system can't report which blocks changed, so Atomic compared them all)`
				: ` (${report.engine})`;
			out(
				`saved ${report.snapshotId} on chain ${report.chain} generation ${report.generation}${engineNote}, ${formatBytesHuman(report.uploadedBytes)} uploaded; restore elsewhere with: ${APP_NAME} snapshots restore --chain ${report.chain} --into <empty-folder>`,
			);
			if (report.forcedWhileInUse?.length) {
				errOut(
					`--force detached the worktree while these programs used it; they lost their open files: ${report.forcedWhileInUse.join(", ")}.`,
				);
			}
			if (report.lowDiskSpace) errOut(`Warning: ${lowDiskSpaceNotice(report.lowDiskSpace)}`);
			if (report.writtenWhileDetached) errOut(`Warning: ${writtenWhileDetachedNotice(report.writtenWhileDetached)}`);
			return 0;
		}
		errOut(`Error (${report.error.code}): ${cliText(report.error.message)}`);
		return 1;
	}

	if (subcommand === "head") {
		let asJson = false;
		let onOverride: boolean | undefined;
		let chainOverride: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--snapshots") onOverride = true;
			else if (arg === "--no-snapshots") onOverride = false;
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
				...(onOverride !== undefined ? { on: onOverride } : {}),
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
			out(cliJson(report));
		} else if (report.saved && report.snapshotId === null) {
			out(
				`head: nothing saved yet (chain ${report.chain}), and nothing to save: this worktree still holds base ${report.baseId ?? "its base"} as \`${APP_NAME} snapshots init\` set it up.`,
			);
		} else if (report.saved) {
			out(
				`head: saved (chain ${report.chain}, generation ${report.generation}, snapshot ${report.snapshotId ?? "none"})`,
			);
		} else if (report.snapshotId === null && report.head === undefined && report.error === undefined) {
			out(
				`head: unsaved (chain ${report.chain}, nothing saved yet): files changed since \`${APP_NAME} snapshots init\` set this worktree up from base ${report.baseId ?? "its base"}. Run \`${APP_NAME} snapshots save\` to save them as generation 1.`,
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
				out(cliJson(listed));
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
		let onOverride: boolean | undefined;
		let verifyBase = false;
		let force = false;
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
			else if (arg === "--snapshots") onOverride = true;
			else if (arg === "--no-snapshots") onOverride = false;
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
				expectValue = parseExpectArg(parseFlagValue(args, i, arg));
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
		const rollbackTarget = resolve(intoDir ?? context.cwd);
		if (mountCoversShell(rollbackTarget) !== undefined && (await isMountPoint(rollbackTarget))) {
			return reportFailure(
				shellInsideWorktreeError(
					"rollback",
					intoDir === undefined ? args : withoutFlag(args, "--into"),
					intoDir === undefined ? "--worktree" : "--into",
					rollbackTarget,
					ranIn,
				),
				asJson,
			);
		}
		try {
			const report = await rollbackSnapshot({
				cwd: context.cwd,
				chain: chainOverride,
				to: generationNum ?? snapshotId!,
				into: intoDir,
				imagePath,
				expect: expectValue,
				verifyBase,
				force,
				agentDir: context.agentDir,
				env: context.env,
				snapshots: {
					...(onOverride !== undefined ? { on: onOverride } : {}),
					...(storageOverride !== undefined ? { storage: storageOverride } : {}),
					...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
					...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
					...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
					...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
				},
			});
			if (asJson) {
				out(cliJson(report));
				return report.status === "conversation-only" ? 1 : 0;
			}
			if (report.status === "restored") {
				out(
					`rolled back chain ${report.chain} -> generation ${report.generation} (${report.snapshotId} in ${formatDuration(report.ms)})`,
				);
				return 0;
			}
			errOut(
				report.status === "conversation-only"
					? `Error (${report.error?.code ?? report.why}): ${cliText(report.message)}`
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
		const fork = (detachToSave: boolean) =>
			forkSnapshotInternal({
				...(detachToSave ? { detachToSave: true } : {}),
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
		try {
			let forked: Awaited<ReturnType<typeof fork>>;
			try {
				forked = await fork(false);
			} catch (error) {
				// Without a quick copy the worktree can't stay mounted while its files are saved: detach it, save, and
				// mount it again, as `save` does.
				if (!newChainFlag || !isSnapshotError(error) || error.code !== "no-quick-copy") throw error;
				forked = await fork(true);
			}
			const notPlaced = forkFilesNotPlaced(forked, resolve(context.cwd, intoDir ?? "."), cliText);
			if (asJson) {
				out(cliJson(forked));
				if (notPlaced !== undefined) return 1;
			} else if (notPlaced !== undefined) {
				errOut(notPlaced);
				return 1;
			} else if (newChainFlag) {
				const from = forked.forkedFrom;
				const edits =
					from.generation > 0
						? `, edits since generation ${from.generation} of chain ${from.chain} included,`
						: "";
				out(
					`Saved this worktree's current files${edits} as generation 1 of the new chain ${forked.chain} (${forked.snapshotId} in ${formatDuration(forked.ms)}). ` +
						`This worktree now saves to ${forked.chain}; restore it elsewhere with: ${APP_NAME} snapshots restore --chain ${forked.chain} --into <empty-folder>`,
				);
			} else {
				out(
					`forked ${forked.forkedFrom.chain} gen ${forked.forkedFrom.generation} -> new chain ${forked.chain} (${forked.snapshotId} in ${formatDuration(forked.ms)})`,
				);
			}
			return 0;
		} catch (error) {
			if (newChainFlag && isSnapshotError(error) && error.code === "busy") {
				return reportFailure(forkBusyError(error, args, intoDir ?? context.cwd, ranIn), asJson);
			}
			return reportFailure(error, asJson);
		}
	}

	if (subcommand === "restore") {
		let asJson = false;
		let onOverride: boolean | undefined;
		let verifyBase = false;
		let force = false;
		let newChainFlag = false;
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
			else if (arg === "--snapshots") onOverride = true;
			else if (arg === "--no-snapshots") onOverride = false;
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
				expectValue = parseExpectArg(parseFlagValue(args, i, arg));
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
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots restore": ${arg}`);
			}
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
				const notPlaced = forkFilesNotPlaced(forked, resolve(context.cwd, intoDir ?? "."), cliText);
				if (asJson) out(cliJson(forked));
				else if (notPlaced !== undefined) errOut(notPlaced);
				else
					out(
						`forked ${forked.forkedFrom.chain} gen ${forked.forkedFrom.generation} -> new chain ${forked.chain} (${forked.snapshotId})`,
					);
				return notPlaced === undefined ? 0 : 1;
			} catch (error) {
				return reportFailure(error, asJson);
			}
		}

		const restoreTarget = resolve(intoDir ?? context.cwd);
		if (mountCoversShell(restoreTarget) !== undefined && (await isMountPoint(restoreTarget))) {
			return reportFailure(
				shellInsideWorktreeError("restore", withoutFlag(args, "--into"), "--into", restoreTarget, ranIn),
				asJson,
			);
		}
		const report = await restoreSnapshotInternal({
			cwd: context.cwd,
			generation: generationNum,
			snapshotId,
			refuseOlderGeneration: true,
			into: intoDir,
			imagePath,
			expect: expectValue,
			verifyBase,
			force,
			agentDir: context.agentDir,
			env: context.env,
			cli: {
				...(onOverride !== undefined ? { on: onOverride } : {}),
				...(chainOverride !== undefined ? { chain: chainOverride } : {}),
				...(storageOverride !== undefined ? { storage: storageOverride } : {}),
				...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
				...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
				...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
				...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
			},
		});
		if (asJson) {
			out(cliJson(report));
			return report.status === "conversation-only" ? 1 : 0;
		}
		switch (report.status) {
			case "restored": {
				const skippedNote =
					report.skippedUnacknowledged !== undefined
						? `, skipping the unacknowledged head generation ${report.skippedUnacknowledged}`
						: "";
				const copied = report.usedReflink
					? "Atomic made a quick copy of the base image"
					: "Atomic copied the whole base image (this file system has no quick copy)";
				out(
					`Restored ${report.snapshotId} (chain ${report.chain}, generation ${report.generation}${skippedNote}, base ${report.baseId}) in ${formatDuration(report.ms)}: ${copied} and applied ${formatBytesHuman(report.bytes)} of changes.`,
				);
				const covered = mountCoversShell(intoDir ?? context.cwd);
				if (covered !== undefined) {
					out(
						`Run \`${changeFolderCommand(covered)}\` before you edit: your shell is still in the folder the restored image now covers.`,
					);
				}
				return 0;
			}
			case "current": {
				if (report.mountedAgain === undefined) {
					out(`current ${report.snapshotId} (generation ${report.generation}, base ${report.baseId})`);
					return 0;
				}
				const folder = resolve(intoDir ?? context.cwd);
				out(
					report.mountedAgain.unsavedChanges
						? `Mounted ${folder} again; its unsaved changes are kept (changes since generation ${report.generation} of chain ${report.chain}, base ${report.baseId}).`
						: `Mounted ${folder} again (generation ${report.generation} of chain ${report.chain}, base ${report.baseId}, as saved).`,
				);
				const covered = mountCoversShell(folder);
				if (covered !== undefined) {
					out(
						`Run \`${changeFolderCommand(covered)}\` before you edit: your shell is still in the folder the mounted image now covers.`,
					);
				}
				return 0;
			}
			case "none":
				out(`no snapshots found${report.chain ? ` for chain ${report.chain}` : ""}`);
				return 0;
			case "conversation-only":
				errOut(`Error (${report.error?.code ?? report.why}): ${cliText(report.message)}`);
				return 1;
		}
	}

	if (subcommand === "remove") {
		let asJson = false;
		let dryRun = false;
		let yes = false;
		let force = false;
		let noActiveWriters = false;
		let chain: string | undefined;
		let worktreeDir: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--dry-run") dryRun = true;
			else if (arg === "--yes") yes = true;
			else if (arg === "--force") force = true;
			else if (arg === "--no-active-writers") noActiveWriters = true;
			else if (arg === "--chain") {
				chain = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--worktree") {
				worktreeDir = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots remove": ${arg}`);
			}
		}
		if (chain === undefined) {
			throw new SnapshotsUsageError(
				`"${APP_NAME} snapshots remove" needs --chain <chain-id>; \`${APP_NAME} snapshots list\` shows this worktree's chain`,
			);
		}
		const confirm =
			context.confirm ??
			(process.stdin.isTTY && process.stdout.isTTY && !asJson ? (q: string) => confirmOnTerminal(q) : undefined);
		if (!dryRun && !yes && confirm === undefined) {
			throw new SnapshotsUsageError(
				`"${APP_NAME} snapshots remove" can't be undone and there is no terminal to confirm it on: run it with --dry-run to see what it removes, then with --yes`,
			);
		}
		// Suggested commands keep the storage, credential file and worktree this run used.
		const targetArgs = [
			...(worktreeDir !== undefined ? ["--worktree", quoteShellWord(worktreeDir)] : []),
			...(storageOverride !== undefined ? ["--storage", quoteShellWord(storageOverride)] : []),
			...(credFileOverride !== undefined ? ["--credential-file", quoteShellWord(credFileOverride)] : []),
		].join(" ");
		const withTarget = (command: string) => (targetArgs === "" ? command : `${command} ${targetArgs}`);
		const printChainRemoval = (report: RemoveSnapshotChainReport) => {
			if (asJson) {
				out(cliJson(report));
				return;
			}
			out(
				`Removed chain ${report.chain} from ${report.storage}: ${report.head ? `its head (generation ${report.head.generation}) and ` : ""}${report.manifestKeys.length} manifest(s).${report.worktreeChain === "yes" && report.head ? " This worktree's next save starts the chain afresh at generation 1." : ""}${report.worktreeChain === "unknown" ? ` This worktree's marker was left as it is: if its next save stops with head-missing, run \`${APP_NAME} snapshots save --new-chain\` in it.` : ""}`,
			);
			out(
				`To delete its stored objects, run: ${APP_NAME} snapshots collect --storage ${quoteShellWord(report.storage)}${credFileOverride !== undefined ? ` --credential-file ${quoteShellWord(credFileOverride)}` : ""}`,
			);
		};
		const request = {
			chain,
			cwd: worktreeDir !== undefined ? resolve(context.cwd, worktreeDir) : context.cwd,
			force,
			noActiveWriters,
			agentDir: context.agentDir,
			env: context.env,
			snapshots: {
				...(storageOverride !== undefined ? { storage: storageOverride } : {}),
				...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
			},
		};
		try {
			if (!dryRun && !yes && confirm !== undefined) {
				const preview = await removeSnapshotChain({ ...request, dryRun: true });
				for (const line of describeChainRemoval(preview)) out(line);
				if (!(await confirm(`Remove chain ${chain}?`))) {
					out("Nothing was removed.");
					return 1;
				}
				// Remove exactly what was shown: a save that moved the head meanwhile makes the removal refuse.
				const report = await removeSnapshotChain({ ...request, expectHead: preview.head ?? null });
				printChainRemoval(report);
				return 0;
			}
			const report = await removeSnapshotChain({ ...request, dryRun });
			if (asJson) {
				out(cliJson(report));
			} else if (report.dryRun) {
				for (const line of describeChainRemoval(report)) out(line);
				out(
					`Nothing was removed. To remove it, run: ${withTarget(`${APP_NAME} snapshots remove --chain ${quoteShellWord(chain)}`)}${report.worktreeChain === "no" ? "" : " --force"} --yes`,
				);
			} else {
				printChainRemoval(report);
			}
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
							`${result.liveObjects} live, ${result.candidateObjects.length} eligible for deletion (${result.bytesReclaimed} bytes) with grace ${graceSeconds}s.` +
							(noActiveWriters ? "" : " A real run checks whether this storage needs --no-active-writers."),
					);
				} else {
					out(
						`Collected ${result.deleted.length} unreferenced object(s) (${result.bytesReclaimed} bytes) from ${store.url} ` +
							`(${result.liveObjects} live retained, ${result.skippedPrecondition.length} kept because a save was using them, ${result.failed.length} failed).`,
					);
				}
				return result.failed.length > 0 ? 1 : 0;
			} finally {
				await store.close();
			}
		} catch (error) {
			if (!noActiveWriters && isSnapshotStoreError(error) && error.operation === "collectGarbage") {
				const command = [
					`${APP_NAME} snapshots collect`,
					...args.slice(1).map((arg) => quoteShellWord(arg)),
					"--no-active-writers",
				].join(" ");
				if (error.code === "conditional-delete-unsupported") {
					// Refused safely: a scheduled job can tell this from a failure by its exit status.
					const message =
						`Nothing was deleted. ${error.storageUrl} can't refuse a delete that happens while a save reuses the same object, ` +
						`so collect won't delete while saves might run (${error.code}). ` +
						`When no machine is saving snapshots to this storage, run \`${command}\`.`;
					out(asJson ? JSON.stringify({ error: { code: error.code, message } }, null, 2) : message);
					return 3;
				}
				if (error.code === "invalid-setting" && graceSeconds < MIN_SAFE_SNAPSHOT_GRACE_SECONDS) {
					const message =
						`--grace ${graceSeconds} is shorter than ${MIN_SAFE_SNAPSHOT_GRACE_SECONDS} seconds, the shortest grace that is safe while saves might run (${error.code}). ` +
						`Nothing was deleted. Use --grace ${MIN_SAFE_SNAPSHOT_GRACE_SECONDS} or longer, or, when no machine is saving snapshots to this storage, run \`${command}\`.`;
					if (asJson) out(JSON.stringify({ error: { code: error.code, message } }, null, 2));
					else errOut(`Error: ${message}`);
					return 1;
				}
			}
			return reportFailure(error, asJson);
		}
	}

	throw new SnapshotsUsageError(`Unknown snapshots subcommand "${subcommand}"`);
}
