/**
 * `atomic snapshots` CLI command for Devin-model disk-image worktree snapshots:
 * - `atomic snapshots status [--check] [--json] [--chain <key>]`
 * - `atomic snapshots on [--storage <url>] [--project]`
 * - `atomic snapshots off [--project]`
 * - `atomic snapshots storage <url> [--project]`
 * - `atomic snapshots base create|ensure|seed ...`
 * - `atomic snapshots init --base <baseId> [--chain <key>] [--storage <url>] [--json]`
 * - `atomic snapshots save [--chain <key>] [--new-chain] [--base <baseId>] [--image <path>] [--base-image <path>] [--storage <url>] [--credential-file <path>] [--engine <mode>] [--json]`
 * - `atomic snapshots restore [--chain <key>] [--into <dir>] [--image <path>] [--verify-base] [--storage <url>] [--credential-file <path>] [--json]`
 * - `atomic snapshots collect [--dry-run] [--grace <seconds>] [--storage <url>] [--json]`
 */

import { existsSync } from "node:fs";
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
	parseAllowedSettingsSources,
	parseSnapshotStorageUrl,
	probeSnapshotStorage,
	SNAPSHOT_CLOUD_STORAGE_DOCS_URL,
	type SnapshotStorageProbeResult,
	storageNotConfiguredError,
	toOpenSnapshotObjectStoreOptions,
} from "../core/snapshot-storage/index.js";
import {
	ensureSnapshotBase,
	forkSnapshot,
	formatBytesHuman,
	initSnapshotWorktree,
	listSnapshotGenerations,
	prepareSnapshotBase,
	restoreSnapshotInternal,
	rollbackSnapshot,
	saveSnapshotInternal,
	snapshotStateInternal,
	snapshotStatusInternal,
} from "../core/snapshots/index.js";
import { projectTrust } from "../core/storage/storage-status.js";

const HELP = `Usage:
  ${APP_NAME} snapshots status [--check] [--json] [--snapshots | --no-snapshots] [--storage <url>] [--chain <key>]
  ${APP_NAME} snapshots on [--storage <url>] [--project]
  ${APP_NAME} snapshots off [--project]
  ${APP_NAME} snapshots storage <url> [--project]
  ${APP_NAME} snapshots base create [--repo <url|path>] [--ref <ref>] [--source-image <path>] [--size <bytes>] [--env-hash <hash>] [--storage <url>] [--json]
  ${APP_NAME} snapshots base ensure <baseId> [--verify-base] [--storage <url>] [--json]
  ${APP_NAME} snapshots base seed <file|baseId> [--storage <url>] [--json]
  ${APP_NAME} snapshots init --base <baseId> [--chain <key>] [--image <path>] [--storage <url>] [--json]
  ${APP_NAME} snapshots save [--chain <key>] [--new-chain] [--base <baseId>] [--image <path>] [--base-image <path>] [--mount-helper <path>] [--storage <url>] [--credential-file <path>] [--engine <mode>] [--json]
  ${APP_NAME} snapshots restore [--chain <key>] [--generation <n>] [--expect <json|str>] [--mount-helper <path>] [--from-chain <src> --new-chain] [--into <dir>] [--image <path>] [--verify-base] [--storage <url>] [--credential-file <path>] [--json]
  ${APP_NAME} snapshots state [--chain <key>] [--storage <url>] [--credential-file <path>] [--json]
  ${APP_NAME} snapshots list [--chain <key>] [--storage <url>] [--credential-file <path>] [--json]
  ${APP_NAME} snapshots rollback (--generation <n> | --snapshot <id>) [--chain <key>] [--expect <json|str>] [--mount-helper <path>] [--into <dir>] [--storage <url>] [--credential-file <path>] [--json]
  ${APP_NAME} snapshots fork (--from-chain <src> [--generation <n>] | --new-chain) [--chain <target>] [--from-storage <url>] [--from-credential-file <path>] [--mount-helper <path>] [--storage <url>] [--credential-file <path>] [--into <dir>] [--json]
  ${APP_NAME} snapshots collect [--dry-run] [--grace <seconds>] [--storage <url>] [--json]

Commands:
  status   Show whether workspace snapshots are on or off, storage URL, effective chain, image
           format, engine/filesystem probe, size caps, compression, turn-end support, behind-head
           warnings, removed pre-0.11 setting notices, and last snapshot.
           Pass --check to run a read/write probe against one fixed key under the storage prefix.
  on       Turn workspace snapshots on in global settings (or project settings with --project).
  off      Turn workspace snapshots off in global settings (or project settings with --project).
  storage  Validate and save snapshots.storage (az://, abfss://, https://<acct>.blob.core.windows.net/...,
           s3://, gs://, or file://) without storing any credentials.
  base     Create, ensure (download + verify into baseCacheDir), or seed a prepared disk-image base.
  init     Clone a prepared base image into this worktree directory and mount it ready for snapshots.
  save     Quiesce the worktree image, compute chunked .bdiff against its base, upload durably, and
           advance the fenced chain head. Pass --new-chain to recover when a head is missing.
  restore  Download the verified base + chunks, apply onto a reflink clone of the base, and mount.
           Pass --generation <n> to restore a specific generation, or --from-chain <src> --new-chain to fork.
  state    Inspect whether this worktree matches the store head and return head metadata (including attestation).
  list     List every retained generation on a chain (plus store head summary and attestation).
  rollback Publish a new generation equal to an earlier generation (after mount succeeds) under the usual fence.
  fork     Start a new chain (generation 1) from a stored generation (--from-chain) or this worktree (--new-chain).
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

function parseExpectArg(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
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

	const allowedSources = parseAllowedSettingsSources(context.env ?? process.env);
	const readDiskSettings =
		allowedSources === undefined || allowedSources.has("global") || allowedSources.has("project");
	let settings: SettingsManager;
	if (readDiskSettings) {
		const trusted =
			allowedSources === undefined || allowedSources.has("project")
				? projectTrust(context.cwd, context.agentDir)
				: false;
		settings = await SettingsManager.createAsync(context.cwd, context.agentDir, { projectTrusted: trusted });
	} else {
		settings = SettingsManager.inMemory();
	}

	if (subcommand === "status") {
		let check = false;
		let asJson = false;
		let cliEnabled: boolean | undefined;
		let cliStorage: string | undefined;
		let cliChain: string | undefined;
		let cliCredFile: string | undefined;
		let cliMountHelper: string | undefined;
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
			} else if (arg === "--mount-helper" || arg === "--snapshots-mount-helper") {
				cliMountHelper = parseFlagValue(args, i, arg);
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
				...(cliMountHelper !== undefined ? { mountHelper: cliMountHelper } : {}),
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
				imageFormat: liveStatus.imageFormat,
				imageSizeBytes: config.imageSizeBytes,
				imageSizeBytesSource: config.imageSizeBytesSource,
				maxDiffBytes: config.maxDiffBytes,
				maxDiffBytesSource: config.maxDiffBytesSource,
				compression: config.compression,
				compressionSource: config.compressionSource,
				baseCacheDir: config.baseCacheDir,
				imageDir: config.imageDir,
				...(config.mountHelper ? { mountHelper: config.mountHelper } : {}),
				turnEndSupported: liveStatus.turnEndSupported,
				...(liveStatus.turnEndNote ? { turnEndNote: liveStatus.turnEndNote } : {}),
				...(liveStatus.behind !== undefined ? { behind: liveStatus.behind } : {}),
				...(liveStatus.removedSettings && liveStatus.removedSettings.length > 0
					? { removedSettings: liveStatus.removedSettings }
					: {}),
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
					? `, on ${liveStatus.fsType ?? "filesystem"}: ${liveStatus.availableEngine}`
					: "";
				out(
					`Image format: ${liveStatus.imageFormat} | Engine: ${config.engine} (${formatSnapshotSettingSource(config.engineSource, sourcePaths)}${engineSuffix}) | Compression: ${config.compression}`,
				);
				out(
					`Limits: imageSizeBytes ${formatBytesHuman(config.imageSizeBytes)} (${formatSnapshotSettingSource(config.imageSizeBytesSource, sourcePaths)}), ` +
						`maxDiffBytes ${formatBytesHuman(config.maxDiffBytes)} (${formatSnapshotSettingSource(config.maxDiffBytesSource, sourcePaths)})`,
				);
				if (liveStatus.turnEndNote) {
					out(`Turn-end capture: skipped (${liveStatus.turnEndNote})`);
				}
				if (config.mountHelper) {
					out(`Mount helper: ${config.mountHelper}`);
				}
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
			let canonicalStorage: string | undefined;
			if (storageUrl !== undefined) {
				canonicalStorage = parseSnapshotStorageUrl(storageUrl, "cli", "snapshots.storage").canonicalUrl;
			} else {
				const resolved = settings.getSnapshotStorageConfig(
					{ env: context.env, cwd: context.cwd, agentDir: context.agentDir },
					{ requireStorageWhenEnabled: false },
				);
				if (!resolved.storage) {
					errOut(
						`Snapshots weren't turned on: no snapshot storage is configured (no-storage). Run \`${APP_NAME} snapshots on --storage <url>\` or \`${APP_NAME} snapshots storage <url>\` first. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
					);
					return 1;
				}
			}

			settings.setSnapshotStorageSettings(
				{
					enabled: true,
					...(canonicalStorage !== undefined ? { storage: canonicalStorage } : {}),
				},
				scope,
			);
			await settings.flush();
			const effective = settings.getSnapshotStorageConfig(
				{ env: context.env, cwd: context.cwd, agentDir: context.agentDir },
				{ requireStorageWhenEnabled: true },
			);
			out(`Snapshots turned on in ${scope} settings (storage: ${effective.storage}).`);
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
		settings.setSnapshotStorageSettings({ enabled: false }, scope);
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
				errOut(`Unknown option for "${APP_NAME} snapshots storage": ${arg}`);
				return 2;
			} else if (urlArg === undefined) {
				urlArg = arg;
			} else {
				errOut(`Unexpected argument for "${APP_NAME} snapshots storage": ${arg}`);
				return 2;
			}
		}
		if (!urlArg) {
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
				} else {
					errOut(`Unknown option for "${APP_NAME} snapshots base create": ${arg}`);
					return 2;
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
				if (asJson) {
					out(JSON.stringify({ error }, null, 2));
				} else {
					errOut(error instanceof Error ? error.message : String(error));
				}
				return 1;
			}
		}

		if (action === "ensure" || action === "seed") {
			const target = args[2];
			if (!target || target.startsWith("-")) {
				errOut(
					`Usage: ${APP_NAME} snapshots base ${action} <${action === "ensure" ? "baseId" : "file|baseId"}> [--storage <url>] [--json]`,
				);
				return 2;
			}
			let asJson = false;
			let verifyBase = false;
			let storageOverride: string | undefined;
			let credFileOverride: string | undefined;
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
				} else {
					errOut(`Unknown option for "${APP_NAME} snapshots base ${action}": ${arg}`);
					return 2;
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
				if (asJson) out(JSON.stringify({ error }, null, 2));
				else errOut(error instanceof Error ? error.message : String(error));
				return 1;
			}
		}

		errOut(`Unknown "${APP_NAME} snapshots base" action "${action}". Expected create, ensure, or seed.`);
		return 2;
	}

	if (subcommand === "init") {
		let asJson = false;
		let baseId: string | undefined;
		let chainOverride: string | undefined;
		let imagePath: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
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
			} else {
				errOut(`Unknown option for "${APP_NAME} snapshots init": ${arg}`);
				return 2;
			}
		}
		if (!baseId) {
			errOut(`Usage: ${APP_NAME} snapshots init --base <baseId> [--chain <key>] [--storage <url>] [--json]`);
			return 2;
		}
		try {
			const res = await initSnapshotWorktree({
				cwd: context.cwd,
				baseId,
				chain: chainOverride,
				imagePath,
				agentDir: context.agentDir,
				env: context.env,
				snapshots: {
					...(storageOverride ? { storage: storageOverride } : {}),
					...(credFileOverride ? { credentialFile: credFileOverride } : {}),
				},
			});
			if (asJson) out(JSON.stringify(res, null, 2));
			else out(`initialized worktree on chain ${res.chain} from base ${res.base.baseId} at ${res.mountPoint}`);
			return 0;
		} catch (error) {
			if (asJson) out(JSON.stringify({ error }, null, 2));
			else errOut(error instanceof Error ? error.message : String(error));
			return 1;
		}
	}

	if (subcommand === "save") {
		let asJson = false;
		let newChain = false;
		let chainOverride: string | undefined;
		let baseId: string | undefined;
		let imagePath: string | undefined;
		let baseImagePath: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let mountHelperOverride: string | undefined;
		let engineOverride: "auto" | "metadata-only" | "clone-base" | "content" | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--new-chain") newChain = true;
			else if (arg === "--chain" || arg === "--snapshots-chain" || arg === "--session") {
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
			} else if (arg === "--mount-helper" || arg === "--snapshots-mount-helper") {
				mountHelperOverride = parseFlagValue(args, i, arg);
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
			baseId,
			imagePath,
			baseImagePath,
			reason: "manual",
			agentDir: context.agentDir,
			env: context.env,
			cli: {
				...(chainOverride !== undefined ? { chain: chainOverride } : {}),
				...(storageOverride !== undefined ? { storage: storageOverride } : {}),
				...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
				...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
				...(engineOverride !== undefined ? { engine: engineOverride } : {}),
			},
		});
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

	if (subcommand === "state") {
		let asJson = false;
		let chainOverride: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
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
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				errOut(`Unknown option for "${APP_NAME} snapshots state": ${arg}`);
				return 2;
			}
		}
		const report = await snapshotStateInternal({
			cwd: context.cwd,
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
		} else if (report.saved) {
			out(
				`state: saved (chain ${report.chain}, generation ${report.generation}, snapshot ${report.snapshotId ?? "none"})`,
			);
		} else {
			out(
				`state: unsaved (chain ${report.chain}${report.head ? `, store head gen ${report.head.generation}` : ""}${report.error ? `, error: ${report.error.message}` : ""})`,
			);
		}
		return report.saved ? 0 : 1;
	}

	if (subcommand === "list") {
		let asJson = false;
		let chainOverride: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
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
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				errOut(`Unknown option for "${APP_NAME} snapshots list": ${arg}`);
				return 2;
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
			if (asJson) out(JSON.stringify({ error }, null, 2));
			else errOut(error instanceof Error ? error.message : String(error));
			return 1;
		}
	}

	if (subcommand === "rollback") {
		let asJson = false;
		let verifyBase = false;
		let chainOverride: string | undefined;
		let generationNum: number | undefined;
		let snapshotId: string | undefined;
		let intoDir: string | undefined;
		let imagePath: string | undefined;
		let expectValue: unknown;
		let mountHelperOverride: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--verify-base") verifyBase = true;
			else if (arg === "--chain" || arg === "--snapshots-chain") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--generation" || arg === "--to") {
				const raw = parseFlagValue(args, i, arg);
				i += 1;
				if (/^\d+$/u.test(raw)) generationNum = Number(raw);
				else snapshotId = raw;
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
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				errOut(`Unknown option for "${APP_NAME} snapshots rollback": ${arg}`);
				return 2;
			}
		}
		if (generationNum === undefined && snapshotId === undefined) {
			errOut(`Usage: ${APP_NAME} snapshots rollback (--generation <n> | --snapshot <id>) [--chain <key>] [--json]`);
			return 2;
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
				agentDir: context.agentDir,
				env: context.env,
				snapshots: {
					...(storageOverride !== undefined ? { storage: storageOverride } : {}),
					...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
					...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
				},
			});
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
			if (asJson) out(JSON.stringify({ error }, null, 2));
			else errOut(error instanceof Error ? error.message : String(error));
			return 1;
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
				const raw = parseFlagValue(args, i, arg);
				i += 1;
				if (!/^\d+$/u.test(raw)) {
					errOut(`Invalid --generation value "${raw}": expected a positive integer.`);
					return 2;
				}
				generationNum = Number(raw);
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
				errOut(`Unknown option for "${APP_NAME} snapshots fork": ${arg}`);
				return 2;
			}
		}
		if (!fromChain && !newChainFlag) {
			errOut(
				`Usage: ${APP_NAME} snapshots fork (--from-chain <src> [--generation <n>] | --new-chain) [--chain <target>] [--json]`,
			);
			return 2;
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
			if (asJson) out(JSON.stringify({ error }, null, 2));
			else errOut(error instanceof Error ? error.message : String(error));
			return 1;
		}
	}

	if (subcommand === "restore") {
		let asJson = false;
		let verifyBase = false;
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
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--verify-base") verifyBase = true;
			else if (arg === "--new-chain") newChainFlag = true;
			else if (arg === "--from-chain") {
				fromChain = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--generation") {
				const raw = parseFlagValue(args, i, arg);
				i += 1;
				if (!/^\d+$/u.test(raw)) {
					errOut(`Invalid --generation value "${raw}": expected a positive integer.`);
					return 2;
				}
				generationNum = Number(raw);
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
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				errOut(`Unknown option for "${APP_NAME} snapshots restore": ${arg}`);
				return 2;
			}
		}

		// Support `atomic snapshots restore --from-chain X [--generation N] --new-chain` fork form!
		if (fromChain || newChainFlag) {
			if (!fromChain) {
				errOut(`--new-chain on restore requires --from-chain <src>.`);
				return 2;
			}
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
				if (asJson) out(JSON.stringify({ error }, null, 2));
				else errOut(error instanceof Error ? error.message : String(error));
				return 1;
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
			agentDir: context.agentDir,
			env: context.env,
			cli: {
				...(chainOverride !== undefined ? { chain: chainOverride } : {}),
				...(storageOverride !== undefined ? { storage: storageOverride } : {}),
				...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
				...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
			},
		});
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

	if (subcommand === "collect") {
		let dryRun = false;
		let force = false;
		let asJson = false;
		let graceSeconds = DEFAULT_SNAPSHOT_GRACE_SECONDS;
		let storageOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--dry-run") dryRun = true;
			else if (arg === "--force") force = true;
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
				const result = await collectSnapshotStoreGarbage(store, { graceSeconds, dryRun, force });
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
