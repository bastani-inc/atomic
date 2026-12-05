/**
 * `atomic snapshots` CLI command:
 * - `atomic snapshots status [--check] [--json]`
 * - `atomic snapshots on [--storage <url>] [--project]`
 * - `atomic snapshots off [--project]`
 * - `atomic snapshots storage <url> [--project]`
 * - `atomic snapshots save [--chain <key>] [--storage <url>] [--credential-file <path>] [--engine <mode>] [--json]`
 * - `atomic snapshots restore [--chain <key>] [--into <dir>] [--storage <url>] [--credential-file <path>] [--json]`
 * - `atomic snapshots collect [--dry-run] [--grace <seconds>] [--storage <url>] [--json]`
 */

import { APP_NAME } from "../config.js";
import { SettingsManager } from "../core/settings-manager.ts";
import {
	CachedSnapshotObjectStore,
	collectSnapshotStoreGarbage,
	DEFAULT_SNAPSHOT_GRACE_SECONDS,
	formatSnapshotSettingSource,
	isSnapshotConfigError,
	isSnapshotStoreError,
	openSnapshotObjectStore,
	parseSnapshotStorageUrl,
	probeSnapshotStorage,
	SNAPSHOT_CLOUD_STORAGE_DOCS_URL,
	SnapshotConfigError,
	type SnapshotStorageProbeResult,
	storageNotConfiguredError,
	toOpenSnapshotObjectStoreOptions,
} from "../core/snapshot-storage/index.js";
import {
	formatMiB,
	restoreSnapshotInternal,
	type SnapshotOmission,
	saveSnapshotInternal,
	snapshotStatusInternal,
} from "../core/snapshots/index.js";
import { projectTrust } from "../core/storage/storage-status.js";

const HELP = `Usage:
  ${APP_NAME} snapshots status [--check] [--json] [--snapshots | --no-snapshots] [--storage <url>] [--chain <key>]
  ${APP_NAME} snapshots on [--storage <url>] [--project]
  ${APP_NAME} snapshots off [--project]
  ${APP_NAME} snapshots storage <url> [--project]
  ${APP_NAME} snapshots save [--chain <key>] [--new-chain] [--storage <url>] [--credential-file <path>] [--engine <mode>] [--json]
  ${APP_NAME} snapshots restore [--chain <key>] [--into <dir>] [--storage <url>] [--credential-file <path>] [--json]
  ${APP_NAME} snapshots collect [--dry-run] [--grace <seconds>] [--storage <url>] [--json]

Commands:
  status   Show whether workspace snapshots are on or off, which layer chose each setting,
           the configured snapshot storage URL, effective chain, local engine/filesystem probe,
           cap provenance, and local cache info.
           Pass --check to run a read/write probe against one fixed key under the storage prefix
           (requires only read and write permissions; performs no list or delete).
  on       Turn workspace snapshots on in global settings (or project settings with --project).
           Refuses if no snapshot storage URL is configured (pass --storage <url> or set it first).
  off      Turn workspace snapshots off in global settings (or project settings with --project).
  storage  Validate and save snapshots.storage (az://, abfss://, https://<acct>.blob.core.windows.net/...,
           s3://, gs://, or file://) without storing any credentials.
  save     Capture and durably upload a blockdiff snapshot of the current Git worktree.
           Exits 0 and prints "saved <snapshotId>" only after every object, manifest, and
           fenced chain head are durably stored and verified.
  restore  Restore the latest snapshot on a chain into the current Git worktree (or --into <dir>).
           Verifies every base commit, base blob SHA-256, and reconstructed file SHA-256, and never
           overwrites unsaved local changes.
  collect  Run mark-and-sweep garbage collection on snapshot storage, deleting unreferenced data
           objects older than --grace seconds (default ${DEFAULT_SNAPSHOT_GRACE_SECONDS}). Pass --dry-run to preview.
`;

export interface SnapshotsCommandContext {
	readonly cwd: string;
	readonly agentDir: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly stdout?: (line: string) => void;
	readonly stderr?: (line: string) => void;
}

function parseFlagValue(args: readonly string[], index: number, flag: string): string {
	const value = args[index + 1];
	if (value === undefined || value.startsWith("-")) {
		throw new Error(`${flag} requires a value`);
	}
	return value;
}

function printOmittedSummary(omitted: readonly SnapshotOmission[], out: (line: string) => void): void {
	if (omitted.length === 0) return;
	for (const item of omitted) {
		const sizeText = item.bytes !== undefined ? ` (${formatMiB(item.bytes)})` : "";
		const target = item.path ? `${item.path}${sizeText}` : item.reason;
		out(`  - ${target}: ${item.message ?? item.reason}`);
	}
	const hasFileCap = omitted.some((item) => item.reason === "over-file-cap");
	const hasSnapCap = omitted.some((item) => item.reason === "over-snapshot-cap");
	if (hasFileCap || hasSnapCap) {
		const settings = [
			...(hasFileCap ? ["snapshots.maxFileBytes"] : []),
			...(hasSnapCap ? ["snapshots.maxSnapshotBytes"] : []),
		].join(" / ");
		out(
			`  To include these files, raise ${settings}; to silence them, add patterns to snapshots.exclude or .gitignore.`,
		);
	}
}

export async function runSnapshotsCommand(args: readonly string[], context: SnapshotsCommandContext): Promise<number> {
	const out = context.stdout ?? ((line: string) => console.log(line));
	const errOut = context.stderr ?? ((line: string) => console.error(line));
	const subcommand = args[0];

	if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
		out(HELP.trimEnd());
		return 0;
	}

	const trusted = projectTrust(context.cwd, context.agentDir);
	const settings = await SettingsManager.createAsync(context.cwd, context.agentDir, { projectTrusted: trusted });

	if (subcommand === "status") {
		let check = false;
		let asJson = false;
		let cliEnabled: boolean | undefined;
		let cliStorage: string | undefined;
		let cliChain: string | undefined;
		let cliCredFile: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--check") check = true;
			else if (arg === "--json") asJson = true;
			else if (arg === "--snapshots") cliEnabled = true;
			else if (arg === "--no-snapshots") cliEnabled = false;
			else if (arg === "--storage" || arg === "--snapshots-storage") {
				cliStorage = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--chain" || arg === "--snapshots-chain") {
				cliChain = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file" || arg === "--snapshots-credential-file") {
				cliCredFile = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				errOut(`Unknown option for "${APP_NAME} snapshots status": ${arg}`);
				return 2;
			}
		}

		try {
			const cliLayer = {
				...(cliEnabled !== undefined ? { enabled: cliEnabled } : {}),
				...(cliStorage !== undefined ? { storage: cliStorage } : {}),
				...(cliChain !== undefined ? { chain: cliChain } : {}),
				...(cliCredFile !== undefined ? { credentialFile: cliCredFile } : {}),
			};
			const config = settings.getSnapshotStorageConfig(
				{
					env: context.env,
					cwd: context.cwd,
					agentDir: context.agentDir,
					cli: cliLayer,
				},
				{ requireStorageWhenEnabled: false },
			);

			const missingStorageError =
				config.enabled && config.storage === undefined
					? storageNotConfiguredError(config.enabledSource === "default" ? "settings" : config.enabledSource)
					: undefined;

			let probe: SnapshotStorageProbeResult | undefined;
			let cacheStats:
				| { readonly dir: string; readonly files: number; readonly bytes: number; readonly maxBytes: number }
				| undefined;

			if (config.storage !== undefined && check) {
				const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, context.env));
				try {
					probe = await probeSnapshotStorage(store);
					if (store instanceof CachedSnapshotObjectStore) {
						const stats = await store.cacheStats();
						cacheStats = {
							dir: stats.dir,
							files: stats.files,
							bytes: stats.bytes,
							maxBytes: stats.maxBytes,
						};
					}
				} finally {
					await store.close();
				}
			}

			const sourcePaths = { agentDir: context.agentDir, cwd: context.cwd };
			const checkMissingStorage = check && config.storage === undefined;

			const liveStatus = await snapshotStatusInternal({
				cwd: context.cwd,
				agentDir: context.agentDir,
				env: context.env,
				cli: cliLayer,
			});

			const payload = {
				enabled: config.enabled,
				source: config.enabledSource,
				storage: config.storage ?? null,
				storageType: config.storageType ?? null,
				storageSource: config.storageSource,
				chain: liveStatus.chain ?? null,
				chainSource: liveStatus.chainSource ?? config.chainSource,
				engine: config.engine,
				engineSource: config.engineSource,
				...(liveStatus.availableEngine !== undefined ? { availableEngine: liveStatus.availableEngine } : {}),
				...(liveStatus.fsType !== undefined ? { fsType: liveStatus.fsType } : {}),
				includeUntracked: config.includeUntracked,
				includeIgnored: config.includeIgnored,
				maxFileBytes: config.maxFileBytes,
				maxFileBytesSource: config.maxFileBytesSource,
				maxSnapshotBytes: config.maxSnapshotBytes,
				maxSnapshotBytesSource: config.maxSnapshotBytesSource,
				...(liveStatus.last !== undefined ? { last: liveStatus.last } : {}),
				credential:
					config.credentialSummary ??
					(config.credentialFile !== undefined ? { type: "file", source: "file" as const } : null),
				cache: cacheStats ?? (config.cacheDir ? { dir: config.cacheDir, maxBytes: config.cacheMaxBytes } : null),
				...(probe !== undefined ? { check: probe } : {}),
				...(missingStorageError !== undefined
					? { error: { code: missingStorageError.code, message: missingStorageError.message } }
					: checkMissingStorage
						? {
								error: {
									code: "no-storage",
									message: `Cannot run --check: no snapshot storage is set. Set snapshots.storage or pass --storage <url>. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
								},
							}
						: {}),
			};

			if (asJson) {
				out(JSON.stringify(payload, null, 2));
			} else {
				out(
					`Snapshots: ${config.enabled ? "on" : "off"} (${formatSnapshotSettingSource(config.enabledSource, sourcePaths)})`,
				);
				out(
					`Snapshot storage: ${config.storage ?? "not configured"}${config.storage ? ` (${config.storageType}, from ${formatSnapshotSettingSource(config.storageSource, sourcePaths)})` : ""}`,
				);
				const engineSuffix = liveStatus.availableEngine
					? liveStatus.availableEngine === "metadata-only"
						? `, on ${liveStatus.fsType ?? "filesystem"}: metadata-only when reflinked from base, otherwise content`
						: `, on ${liveStatus.fsType ?? "filesystem"}: ${liveStatus.availableEngine}`
					: "";
				out(
					`Engine: ${config.engine} (${formatSnapshotSettingSource(config.engineSource, sourcePaths)}${engineSuffix})`,
				);
				out(
					`Caps: maxFileBytes ${formatMiB(config.maxFileBytes)} from ${formatSnapshotSettingSource(config.maxFileBytesSource, sourcePaths)}, ` +
						`maxSnapshotBytes ${formatMiB(config.maxSnapshotBytes)} from ${formatSnapshotSettingSource(config.maxSnapshotBytesSource, sourcePaths)}`,
				);
				if (liveStatus.last) {
					const omittedCount = liveStatus.last.omitted?.length ?? 0;
					const enginePart = liveStatus.last.engine ? `, engine ${liveStatus.last.engine}` : "";
					out(
						`Last snapshot: ${liveStatus.last.snapshotId} (generation ${liveStatus.last.generation}${enginePart}, saved ${liveStatus.last.savedAt}${omittedCount > 0 ? `, partial: ${omittedCount} omitted` : ""})`,
					);
					if (liveStatus.last.omitted && liveStatus.last.omitted.length > 0) {
						out(`Omitted from last snapshot (${liveStatus.last.omitted.length}):`);
						printOmittedSummary(liveStatus.last.omitted, out);
					}
				}
				if (config.chain) {
					out(`Chain: ${config.chain} (${formatSnapshotSettingSource(config.chainSource, sourcePaths)})`);
				} else if (liveStatus.chain) {
					out(
						`Chain: ${liveStatus.chain} (this worktree's saved chain; restore elsewhere with --chain ${liveStatus.chain})`,
					);
				} else {
					out("Chain: none yet (minted automatically on first save, or pass --chain / ATOMIC_SNAPSHOTS_CHAIN)");
				}
				if (config.credentialFile) {
					out(
						`Credential file: ${config.credentialFile} (${formatSnapshotSettingSource(config.credentialFileSource, sourcePaths)})`,
					);
				}
				if (config.cacheDir) {
					out(
						`Read-through cache: ${config.cacheDir} (limit ${Math.round(config.cacheMaxBytes / (1024 * 1024))} MiB)`,
					);
				}
				if (missingStorageError !== undefined) {
					errOut(`Error: ${missingStorageError.message}`);
				} else if (checkMissingStorage) {
					errOut(
						`Error: Cannot run --check: no snapshot storage is set (no-storage). Pass --storage <url> or set snapshots.storage. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
					);
				}
				if (probe !== undefined) {
					out(`Check: ${probe.ok ? "ok" : "failed"} (${probe.latencyMs} ms) — ${probe.message}`);
				}
			}

			if (missingStorageError !== undefined || checkMissingStorage) return 1;
			if (probe !== undefined && !probe.ok) return 1;
			return 0;
		} catch (error) {
			if (asJson) {
				out(
					JSON.stringify(
						{
							error: {
								code: isSnapshotConfigError(error) || isSnapshotStoreError(error) ? error.code : "error",
								message: error instanceof Error ? error.message : String(error),
							},
						},
						null,
						2,
					),
				);
			} else {
				errOut(error instanceof Error ? error.message : String(error));
			}
			return 1;
		}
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
				errOut(`Unknown option for "${APP_NAME} snapshots on": ${arg}`);
				return 2;
			}
		}

		try {
			if (storageUrl !== undefined) {
				parseSnapshotStorageUrl(storageUrl, "cli", "--storage");
			}
			const effective = settings.getSnapshotStorageConfig(
				{
					env: context.env,
					cwd: context.cwd,
					agentDir: context.agentDir,
					cli: {
						enabled: true,
						...(storageUrl !== undefined ? { storage: storageUrl } : {}),
					},
				},
				{ requireStorageWhenEnabled: false },
			);
			if (!effective.storage) {
				throw new SnapshotConfigError({
					code: "no-storage",
					source: "cli",
					field: "snapshots.storage",
					summary: "Snapshots weren't turned on: no snapshot storage is set",
					hint: `Run \`${APP_NAME} snapshots on --storage <url>\` (az://, s3://, gs://, or file:///absolute/path), or set snapshots.storage in settings.json or ATOMIC_SNAPSHOTS_STORAGE. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
				});
			}
			settings.setSnapshotStorageSettings(
				{
					enabled: true,
					...(storageUrl !== undefined ? { storage: storageUrl } : {}),
				},
				scope,
			);
			await settings.flush();
			out(
				`Snapshots enabled in ${scope} settings using snapshot storage ${effective.storage} (${effective.storageType}).`,
			);
			return 0;
		} catch (error) {
			errOut(error instanceof Error ? error.message : String(error));
			return 1;
		}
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
				errOut(`Unknown option for "${APP_NAME} snapshots off": ${arg}`);
				return 2;
			}
		}
		try {
			settings.setSnapshotStorageSettings({ enabled: false }, scope);
			await settings.flush();
			out(`Snapshots disabled in ${scope} settings.`);
			return 0;
		} catch (error) {
			errOut(error instanceof Error ? error.message : String(error));
			return 1;
		}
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
				errOut(`Unknown option for "${APP_NAME} snapshots storage": ${arg}`);
				return 2;
			} else if (urlArg === undefined) {
				urlArg = arg;
			} else {
				errOut(`Unexpected extra argument for "${APP_NAME} snapshots storage": ${arg}`);
				return 2;
			}
		}
		if (urlArg === undefined) {
			errOut(`Usage: ${APP_NAME} snapshots storage <url> [--project]`);
			return 2;
		}
		try {
			const parsed = parseSnapshotStorageUrl(urlArg, "cli", "snapshots.storage");
			settings.setSnapshotStorageSettings({ storage: parsed.canonicalUrl }, scope);
			await settings.flush();
			out(`Saved snapshot storage ${parsed.canonicalUrl} (${parsed.storageType}) in ${scope} settings.`);
			return 0;
		} catch (error) {
			errOut(error instanceof Error ? error.message : String(error));
			return 1;
		}
	}

	if (subcommand === "save") {
		let asJson = false;
		let newChain = false;
		let chainOverride: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let engineOverride: "auto" | "metadata-only" | "clone-base" | "content" | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--new-chain") newChain = true;
			else if (arg === "--chain" || arg === "--snapshots-chain" || arg === "--session") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--storage" || arg === "--snapshots-storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file" || arg === "--snapshots-credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--engine" || arg === "--snapshots-engine") {
				engineOverride = parseFlagValue(args, i, arg) as "auto" | "metadata-only" | "clone-base" | "content";
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				errOut(`Unknown option for "${APP_NAME} snapshots save": ${arg}`);
				return 2;
			}
		}

		const report = await saveSnapshotInternal({
			cwd: context.cwd,
			newChain,
			reason: "manual",
			agentDir: context.agentDir,
			env: context.env,
			cli: {
				...(chainOverride !== undefined ? { chain: chainOverride } : {}),
				...(storageOverride !== undefined ? { storage: storageOverride } : {}),
				...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
				...(engineOverride !== undefined ? { engine: engineOverride } : {}),
			},
		});
		if (asJson) {
			out(JSON.stringify(report, null, 2));
			return report.saved ? 0 : 1;
		}
		if (report.saved) {
			if (report.omitted.length > 0) {
				out(
					`saved ${report.snapshotId} on chain ${report.chain} (partial: ${report.omitted.length} omitted; restore elsewhere with: ${APP_NAME} snapshots restore --chain ${report.chain})`,
				);
				printOmittedSummary(report.omitted, out);
			} else {
				out(
					`saved ${report.snapshotId} on chain ${report.chain} (restore elsewhere with: ${APP_NAME} snapshots restore --chain ${report.chain})`,
				);
			}
			return 0;
		}
		if (report.error) {
			errOut(`Error (${report.error.code}): ${report.error.message}`);
		} else if (report.omitted.length > 0) {
			const first = report.omitted[0]!;
			errOut(
				`Snapshot not saved: ${report.omitted.length} omitted item(s), first: ${first.reason}${first.path ? ` (${first.path})` : ""}`,
			);
		} else {
			errOut("Snapshot not saved.");
		}
		return 1;
	}

	if (subcommand === "restore") {
		let asJson = false;
		let chainOverride: string | undefined;
		let intoDir: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--chain" || arg === "--snapshots-chain") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--into") {
				intoDir = parseFlagValue(args, i, arg);
				i += 1;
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
				errOut(`Unknown option for "${APP_NAME} snapshots restore": ${arg}`);
				return 2;
			}
		}

		const report = await restoreSnapshotInternal({
			cwd: context.cwd,
			into: intoDir,
			agentDir: context.agentDir,
			env: context.env,
			cli: {
				...(chainOverride !== undefined ? { chain: chainOverride } : {}),
				...(storageOverride !== undefined ? { storage: storageOverride } : {}),
				...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
			},
		});
		if (asJson) {
			out(JSON.stringify(report, null, 2));
			return report.status === "conversation-only" ? 1 : 0;
		}
		switch (report.status) {
			case "restored":
				if (report.omitted.length > 0) {
					out(
						`restored ${report.snapshotId} (${report.files} file(s), ${report.bytes} bytes in ${report.ms} ms; ${report.omitted.length} omitted when saved)`,
					);
					printOmittedSummary(report.omitted, out);
				} else {
					out(`restored ${report.snapshotId} (${report.files} file(s), ${report.bytes} bytes in ${report.ms} ms)`);
				}
				return 0;
			case "current":
				out(`current ${report.snapshotId} (generation ${report.generation})`);
				return 0;
			case "none":
				out(`no snapshots found${report.chain ? ` for chain ${report.chain}` : ""}`);
				return 0;
			case "kept":
				out(`kept local work (remote ${report.snapshotId} not applied): ${report.message}`);
				return 0;
			case "conversation-only":
				errOut(`Error (${report.error?.code ?? report.why}): ${report.message}`);
				return 1;
		}
	}

	if (subcommand === "collect") {
		let dryRun = false;
		let asJson = false;
		let graceSeconds = DEFAULT_SNAPSHOT_GRACE_SECONDS;
		let storageOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--dry-run") dryRun = true;
			else if (arg === "--json") asJson = true;
			else if (arg === "--grace") {
				const raw = parseFlagValue(args, i, arg);
				i += 1;
				if (!/^\d+$/u.test(raw)) {
					errOut(`Invalid --grace value "${raw}": expected a non-negative integer number of seconds.`);
					return 2;
				}
				graceSeconds = Number(raw);
			} else if (arg === "--storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				errOut(`Unknown option for "${APP_NAME} snapshots collect": ${arg}`);
				return 2;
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
					},
				},
				{ requireStorageWhenEnabled: false },
			);
			if (!config.storage) {
				throw storageNotConfiguredError("cli");
			}
			const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, context.env));
			try {
				const result = await collectSnapshotStoreGarbage(store, { graceSeconds, dryRun });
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
			if (asJson) {
				out(
					JSON.stringify(
						{
							error: {
								code: isSnapshotConfigError(error) || isSnapshotStoreError(error) ? error.code : "error",
								message: error instanceof Error ? error.message : String(error),
							},
						},
						null,
						2,
					),
				);
			} else {
				errOut(error instanceof Error ? error.message : String(error));
			}
			return 1;
		}
	}

	errOut(`Unknown snapshots subcommand "${subcommand}". Run \`${APP_NAME} snapshots --help\` for usage.`);
	return 2;
}
