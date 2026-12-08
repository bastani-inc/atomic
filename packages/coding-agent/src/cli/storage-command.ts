/**
 * `atomic storage status` shows which storage each domain (sessions, Intercom) selects, where the selection comes
 * from, whether its adapter loads and its database answers, and what the running Intercom broker uses. `atomic storage
 * join` points this machine's global `storage` setting at a shared PostgreSQL database. `atomic
 * storage export` and `atomic storage import` move sessions between their storage and JSONL files (#4716, #4720).
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { APP_NAME } from "../config.js";
import { getBuiltinPackageLocations } from "../core/builtin-packages.ts";
import type { IntercomBrokerControl } from "../core/intercom-broker-control.js";
import { resolveSessionStore, selectSessionStorageWithSettings } from "../core/session-storage.js";
import { exportSessions } from "../core/session-transfer.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import { type AdapterSelection, openAdapterSelectionDatabase } from "../core/storage/adapter-open.js";
import type { SqliteDatabase, SqliteRow } from "../core/storage/database.js";
import { dialectOf } from "../core/storage/dialect.js";
import { isTeamProfileConfigError, isTeamProfileError, StorageError } from "../core/storage/errors.js";
import {
	movePostgresStorageToSchema,
	POSTGRES_ATOMIC_SCHEMA,
	strayPostgresStorageTables,
} from "../core/storage/postgres-schema.js";
import { type PostgresTableTuningResult, tunePostgresStorageTables } from "../core/storage/postgres-table-tuning.js";
import { processStorageEnvironment } from "../core/storage/process-selection.js";
import { StorageProvider, type StorageSelection } from "../core/storage/provider.js";
import {
	type CheckedSharedDatabase,
	checkSharedDatabaseArguments,
	POSTGRES_ADAPTER_PACKAGE,
	type PostgresAuth,
	STORAGE_TOKEN_FILE,
	type StorageSettingsSelection,
	selectStorage,
} from "../core/storage/selection.js";
import { describeSessionParentRepairs } from "../core/storage/session/parent-links.js";
import type { SessionSearchIndexSummary, SessionStore } from "../core/storage/session/types.js";
import { SESSION_FORMAT_VERSION } from "../core/storage/session/types.js";
import type {
	DiskNeed,
	PlannedRewrite,
	PostgresCleanup,
	RewriteDuration,
	SqliteCleanup,
	StorageCleanupStep,
	StorageCleanupStepReport,
} from "../core/storage/storage-cleanup.js";
import {
	collectStorageStatus,
	type DomainStatus,
	describeStorageError,
	describeStorageSelection,
	effectiveSharedSelection,
	projectTrust,
	type StorageStatus,
} from "../core/storage/storage-status.js";
import type { StoreFolderRefusal } from "../core/storage/store-folder.js";
import { joinSharedDatabase, selectTeamProfile, type TeamProfile, type TeamProfileName } from "../core/storage/team.js";
import {
	isStorageImportIncompleteError,
	isStorageTransferError,
	type TransferredIds,
} from "../core/storage/transfer-files.js";
import { importStorage, sessionsTransferDirectory } from "../core/storage-transfer.ts";
import { createGitEnvironment } from "../utils/git-env.ts";
import { readTextFileSync } from "../utils/read-text-file.ts";

/** Removed with libSQL support; see `core/storage/libsql-removed.ts` for why it is still exported. */
export { LIBSQL_ADAPTER_PACKAGE } from "../core/storage/libsql-removed.js";
export { STORAGE_TOKEN_FILE };

const INDEX_BUILD_TIMEOUT_MS = 6 * 60 * 60 * 1000;
/** How long one statement of `storage cleanup` may run on PostgreSQL: a VACUUM of a large table takes a while. */
const CLEANUP_STATEMENT_TIMEOUT_MS = 6 * 60 * 60 * 1000;

const JOIN_USAGE = `${APP_NAME} storage join <url> [--token-file <path> | --password-file <path> | --auth azure|aws|gcp]
                            [--prefix <prefix>]`;

const INDEX_USAGE = `${APP_NAME} storage index [status] [--json] [--storage <json> | --storage-file <path>]`;

const MIGRATE_USAGE = `${APP_NAME} storage migrate [--db <url> [--password-file <path> | --token-file <path> | --auth azure|aws|gcp]]
                            [--prefix <prefix>]`;

const HELP = `Usage:
  ${APP_NAME} storage status [--json]
  ${JOIN_USAGE}
  ${MIGRATE_USAGE}
  ${APP_NAME} storage export <dir> [--sessions] [--limit <n>] [--since <time>]
                              [--storage <json> | --storage-file <path>]
  ${APP_NAME} storage import <dir> [--sessions] [--storage <json> | --storage-file <path>]
  ${INDEX_USAGE}
  ${APP_NAME} storage cleanup [-n | --dry-run] [--trim-tool-output <days> [--yes]] [--json]
                              [--storage <json> | --storage-file <path>]

Commands:
  status   Show the storage layout in effect (individual, team, ci, or custom), the Intercom group
           of sessions in this folder, and, for sessions and Intercom, the selected storage and where the
           selection comes from (environment variable, project or global settings, or default),
           whether its adapter loads, whether its database answers a SELECT 1, and what the running
           Intercom broker uses. For sessions on SQLite or PostgreSQL it also shows how much of the
           history the search index covers, for example "search index: 348 of 71,201 sessions
           complete, ... (10.8%); background indexing running". Exits 1 when a selection is invalid,
           an adapter cannot load, or a database does not answer. Nothing is created or changed.
  join     Use a shared PostgreSQL database (postgres:// or postgresql://) on this machine through
           ${POSTGRES_ADAPTER_PACKAGE}. Checks the credential
           and the connection (SELECT 1, within 15 seconds), then writes only the global \`storage\`
           setting; nothing is written when a check fails. A token or --password-file is stored in
           the agent directory (mode 600); --token-file is referenced where it is, and read again
           for every new connection. Settings hold a file reference, never a password or token.
           Reports environment variables and settings that override it. Creates no tables; Atomic
           creates them on first use.
  migrate  Create or upgrade Atomic's tables in a shared database (the one this machine's shared
           \`storage\` selection names, or --db): sessions and Intercom. Run it as the database's owner
           role after joining and after each Atomic upgrade, so processes that connect with a runtime
           role (DML privileges only) run no DDL. On PostgreSQL the tables live in schema atomic;
           tables an earlier release created in public are moved there, and processes of that release
           still using public are refused. Running it again on a current schema changes nothing.
  export   Write sessions to <dir>/sessions/<sessionId>.jsonl (session format version
           ${SESSION_FORMAT_VERSION}, the format \`${APP_NAME} --import\` reads), one file per session.
           Each file is replaced whole, one that already holds the same bytes is not rewritten, and
           no file is deleted. Sessions kept in a shared PostgreSQL database are
           refused: every machine joined to it reads them already. Name the database with
           --storage or --storage-file to export from it anyway.
  import   Restore the sessions in <dir>/sessions into this directory's storage, or the one
           --storage or --storage-file names; other files are ignored. Every file is checked
           first, so a malformed or unsupported file changes nothing. Importing again adds
           nothing; a newer export of a session adds its later entries. If the import fails
           after writing part of it, it names what was and was not written; run it again to finish.
  index    Index every session the history search index does not cover yet, the sessions modified
           most recently first, then print how much of the history it covers. A search of an indexed
           session reads only the entries that can match. Interactive Atomic sessions index what they
           save as they save it and catch up older sessions in the background, so this only finishes
           that work now; sessions run with -p, RPC or the SDK are indexed by that catch-up or by this.
           It indexes each session up to the last entry it held when the command started, then exits;
           entries saved while it runs are indexed by interactive sessions, or by the next run.
           Sessions stay usable meanwhile; Ctrl+C stops it, keeping what it indexed, and the next run
           goes on from there. Progress goes to stderr, at most every 10 s.
           index status: show how much of the history the index covers and whether a running Atomic
           session is indexing the rest. JSONL and in-memory storage keep no index.
  cleanup  Return the free space inside the session store to the disk, for example after Atomic
           removed snapshot data from older versions, and print how much it freed. Sessions stay as
           they were. On SQLite, the first cleanup of an older store rewrites it once (VACUUM) and
           sets it up so that every later cleanup runs while sessions keep the store open. The
           rewrite needs every other Atomic session and command that uses the store closed, and free
           disk for two copies of the data, one in SQLite's temporary directory; it says how long it
           may take before it starts, and Atomic can't open the store until it finishes. Stopped
           early, the store stays as it was. On PostgreSQL it runs VACUUM (ANALYZE) on Atomic's
           tables, which lets other sessions keep working; it never runs VACUUM FULL. Run it with
           --dry-run first to see what it would do. Exits 0 when done, 1 when it could not finish
           (the disk filled up, a reader outside Atomic still holds the old pages, or other sessions
           kept the store busy), 2 on invalid arguments, and 3 when it refused with nothing changed.
           It frees the session store only; \`${APP_NAME} snapshots cleanup\` frees snapshot storage.

Options:
  --json                status, index: print the result as JSON; cleanup: print the report as one JSON object
  --db <url>            migrate: target a PostgreSQL database URL explicitly instead of the configured shared store
  --token-file <path>   A password or token file another process keeps fresh (a Vault agent, a
                        workload-identity sidecar); its path is saved and it is read for every new connection
  --password-file <path>
                        File holding the database password; it is copied to the agent directory (mode 600)
  --auth azure|aws|gcp  Use the platform's identity (Microsoft Entra ID, AWS IAM, Google Cloud IAM)
                        instead of a password
                        A URL takes exactly one of --password-file, --token-file and --auth, and never a
                        password in the URL
  --prefix <prefix>     Table prefix, to share one database between projects or teams
  --sessions            export, import: sessions, which is all they move
  --limit <n>           export: at most n sessions, most recently modified first
  --since <time>        export: only sessions modified at or after <time>, a date such as
                        2026-11-01 or a date and time such as 2026-11-01T09:30:00Z
  -n, --dry-run         cleanup: say what it would do and how much it would free; change nothing
  --trim-tool-output <days>
                        cleanup: also shorten tool results older than <days> days to their first and last
                        part; skips sessions in use and anything a live fork reads; can't be undone.
                        SQLite and PostgreSQL stores. Asks first on a terminal; elsewhere it needs --yes.
  --yes                 cleanup --trim-tool-output: trim without asking
  --storage <json>      export, import, index, cleanup: use this storage instead of the one selected
                        here, given in the form of the \`storage\` setting, for example
                        {"path":"/path/to/journal.sqlite"} or an adapter with its options and secrets.
                        A shared database named this way is exported from and imported into: use it to
                        move sessions between stores
  --storage-file <path> export, import, index, cleanup: as --storage, from a JSON file, for example the \`storage\`
                        value of another machine's settings

Examples:
  ${APP_NAME} storage status
  ${APP_NAME} storage cleanup --dry-run
  ${APP_NAME} storage export ./backup --since 2026-11-01

Exit codes:
  0    The command succeeded (including dry runs).
  1    The command failed (invalid storage setting, adapter or DB failure, or unfinished cleanup).
  2    An option or argument was invalid or missing.
  3    cleanup refused with nothing changed (store in use, low disk, or unsafe folder).
  130  index was stopped with Ctrl+C after saving completed work.`;

const HELP_HINT = `Use "${APP_NAME} storage --help" for usage.`;

type MigrationDatabase = CheckedSharedDatabase & { readonly prefix?: string };

export type StorageCommand =
	| { readonly kind: "help" }
	| { readonly kind: "status"; readonly json: boolean }
	| {
			readonly kind: "join";
			readonly url: string;
			readonly tokenFile?: string;
			/** Postgres only. */
			readonly passwordFile?: string;
			/** Postgres only. */
			readonly auth?: PostgresAuth;
			readonly prefix?: string;
	  }
	| {
			readonly kind: "migrate";
			/** `--db` and its credential; this machine's shared selection without it. */
			readonly database?: MigrationDatabase;
	  }
	| ({
			readonly kind: "export";
			readonly directory: string;
			readonly limit?: number;
			/** `--since`, in milliseconds since the epoch. */
			readonly since?: number;
	  } & NamedStorage)
	| ({ readonly kind: "import"; readonly directory: string } & NamedStorage)
	| ({ readonly kind: "index"; readonly action: "build" | "status"; readonly json: boolean } & NamedStorage)
	| ({
			readonly kind: "cleanup";
			readonly dryRun: boolean;
			readonly json: boolean;
			/** `--trim-tool-output <days>`: also trim tool results older than this many days. */
			readonly trimToolOutputDays?: number;
			/** `--yes`: trim without asking. */
			readonly yes: boolean;
	  } & NamedStorage);

/** The storage an export reads or an import writes, named with `--storage` or `--storage-file` instead of selected. */
export interface NamedStorage {
	/** `--storage`: a selection in the settings form. */
	readonly storage?: StorageSettingsSelection;
	/** `--storage-file`: a file holding one. */
	readonly storageFile?: string;
}

export class StorageCommandError extends Error {}

/** Parse the arguments after `storage`. */
export function parseStorageCommand(args: readonly string[]): StorageCommand {
	const [command, ...rest] = args;
	if (command === undefined || command === "help" || args.includes("--help") || args.includes("-h")) {
		return { kind: "help" };
	}
	const positional: string[] = [];
	const values = new Map<string, string>();
	let json = false;
	let dryRun = false;
	let yes = false;
	let trimToolOutputDays: number | undefined;
	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index]!;
		if (command === "cleanup" && arg === "--yes") {
			yes = true;
			continue;
		}
		if (command === "cleanup" && arg === "--trim-tool-output") {
			const value = rest[++index];
			if (value === undefined || !/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)))
				throw new StorageCommandError(
					`--trim-tool-output needs a whole number of days, 1 or more, such as "--trim-tool-output 90".`,
				);
			trimToolOutputDays = Number(value);
			continue;
		}
		if ((command === "status" || command === "index" || command === "cleanup") && arg === "--json") {
			json = true;
			continue;
		}
		if ((command === "export" || command === "import") && arg === "--sessions") continue;
		if (command === "cleanup" && (arg === "--dry-run" || arg === "-n")) {
			dryRun = true;
			continue;
		}
		if (
			((command === "join" || command === "migrate") &&
				(arg === "--token-file" || arg === "--password-file" || arg === "--auth" || arg === "--prefix")) ||
			(command === "migrate" && arg === "--db") ||
			(command === "export" && (arg === "--limit" || arg === "--since")) ||
			((command === "export" || command === "import" || command === "index" || command === "cleanup") &&
				(arg === "--storage" || arg === "--storage-file"))
		) {
			const value = rest[++index];
			if (value === undefined) throw new StorageCommandError(`${arg} needs a value.`);
			values.set(arg, value);
			continue;
		}
		if (arg.startsWith("-"))
			throw new StorageCommandError(`Unknown option ${arg} for "storage ${command}".\n${HELP_HINT}`);
		positional.push(arg);
	}
	if (command === "status") {
		if (positional.length > 0) throw new StorageCommandError(`Usage: ${APP_NAME} storage status [--json]`);
		return { kind: "status", json };
	}
	if (command === "join") {
		const [url, ...extra] = positional;
		if (url === undefined || extra.length > 0) throw new StorageCommandError(`Usage: ${JOIN_USAGE}`);
		const checked = checkSharedDatabaseArguments({
			url,
			tokenFile: values.get("--token-file"),
			passwordFile: values.get("--password-file"),
			auth: values.get("--auth"),
		});
		const prefix = values.get("--prefix");
		return { kind: "join", ...checked, ...(prefix === undefined ? {} : { prefix }) };
	}
	if (command === "migrate") {
		if (positional.length > 0) throw new StorageCommandError(`Usage: ${MIGRATE_USAGE}`);
		const url = values.get("--db");
		if (url === undefined) {
			for (const option of ["--token-file", "--password-file", "--auth", "--prefix"])
				if (values.has(option))
					throw new StorageCommandError(`${option} qualifies --db; pass the database URL with --db too.`);
			return { kind: "migrate" };
		}
		const checked = checkSharedDatabaseArguments({
			url,
			tokenFile: values.get("--token-file"),
			passwordFile: values.get("--password-file"),
			auth: values.get("--auth"),
		});
		const prefix = values.get("--prefix");
		return {
			kind: "migrate",
			database: {
				url,
				...(checked.tokenFile === undefined ? {} : { tokenFile: checked.tokenFile }),
				...(checked.passwordFile === undefined ? {} : { passwordFile: checked.passwordFile }),
				...(checked.auth === undefined ? {} : { auth: checked.auth }),
				...(prefix === undefined ? {} : { prefix }),
			},
		};
	}
	const named = namedStorage(values);
	if (command === "export") {
		const [directory, ...extra] = positional;
		if (directory === undefined || extra.length > 0)
			throw new StorageCommandError(
				`Usage: ${APP_NAME} storage export <dir> [--sessions] [--limit <n>] [--since <time>]`,
			);
		const limitText = values.get("--limit");
		const limit = limitText === undefined ? undefined : Number(limitText);
		if (limit !== undefined && (!/^[0-9]+$/.test(limitText!) || !Number.isSafeInteger(limit) || limit < 1))
			throw new StorageCommandError(`--limit needs a positive whole number, not "${limitText}".`);
		const sinceText = values.get("--since");
		const since = sinceText === undefined ? undefined : Date.parse(sinceText);
		if (since !== undefined && Number.isNaN(since))
			throw new StorageCommandError(
				`--since needs a date such as 2026-11-01 or a date and time such as 2026-11-01T09:30:00Z, not "${sinceText}".`,
			);
		return {
			kind: "export",
			directory,
			...(limit === undefined ? {} : { limit }),
			...(since === undefined ? {} : { since }),
			...named,
		};
	}
	if (command === "import") {
		const [directory, ...extra] = positional;
		if (directory === undefined || extra.length > 0)
			throw new StorageCommandError(`Usage: ${APP_NAME} storage import <dir> [--sessions]`);
		return { kind: "import", directory, ...named };
	}
	if (command === "index") {
		const [action = "build", ...extra] = positional;
		if ((action !== "build" && action !== "status") || extra.length > 0)
			throw new StorageCommandError(`Usage: ${INDEX_USAGE}`);
		return { kind: "index", action, json, ...named };
	}
	if (command === "cleanup") {
		if (positional.length > 0)
			throw new StorageCommandError(
				`Usage: ${APP_NAME} storage cleanup [-n | --dry-run] [--trim-tool-output <days> [--yes]] [--json] [--storage <json> | --storage-file <path>]`,
			);
		if (yes && trimToolOutputDays === undefined)
			throw new StorageCommandError("--yes applies only to --trim-tool-output, which asks before it trims.");
		return {
			kind: "cleanup",
			dryRun,
			json,
			yes,
			...(trimToolOutputDays === undefined ? {} : { trimToolOutputDays }),
			...named,
		};
	}
	throw new StorageCommandError(`Unknown storage command "${command}".\n${HELP_HINT}`);
}

function namedStorage(values: ReadonlyMap<string, string>): NamedStorage {
	const text = values.get("--storage");
	const storageFile = values.get("--storage-file");
	if (text !== undefined && storageFile !== undefined)
		throw new StorageCommandError("Pass only one of --storage and --storage-file.");
	if (storageFile !== undefined) return { storageFile };
	if (text === undefined) return {};
	return { storage: storageSelectionJson(text, "--storage") };
}

/** A selection in the settings form, from JSON text; `field` names where it came from. */
function storageSelectionJson(text: string, field: string): StorageSettingsSelection {
	let value: StorageSettingsSelection | null;
	try {
		value = JSON.parse(text) as StorageSettingsSelection | null;
	} catch {
		value = null;
	}
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw new StorageCommandError(
			`${field} needs a JSON object in the form of the \`storage\` setting, for example {"path":"/path/to/journal.sqlite"}.`,
		);
	return value;
}

/** The selection `--storage` or `--storage-file` names, checked like a settings selection; undefined for neither. */
function namedSelection(command: NamedStorage, cwd: string): StorageSelection | undefined {
	let value = command.storage;
	const field = command.storageFile === undefined ? "--storage" : "--storage-file";
	if (command.storageFile !== undefined) {
		const path = resolve(cwd, command.storageFile);
		let text: string;
		try {
			text = readTextFileSync(path);
		} catch (error) {
			throw new StorageCommandError(`--storage-file ${path} cannot be read: ${errorText(error as Error)}.`);
		}
		value = storageSelectionJson(text, `--storage-file ${path}`);
	}
	if (value === undefined) return undefined;
	const selection = selectStorage(value, "cli", field, "");
	if (selection.kind !== "sqlite") return selection;
	if (selection.path === ":memory:") return { kind: "memory" };
	if (selection.path === "")
		throw new StorageCommandError(`${field} names no storage: give a "path" or an "adapter" with its options.`);
	return { ...selection, path: resolve(cwd, selection.path) };
}

export interface StorageCommandOptions {
	readonly cwd: string;
	readonly agentDir: string;
	readonly log?: (line: string) => void;
	readonly error?: (line: string) => void;
	/** Defaults to the bundled Intercom package's broker control. */
	readonly loadControl?: () => Promise<IntercomBrokerControl>;
	/** `migrate`: defaults to the bundled Intercom package's broker state opener. */
	readonly loadBrokerState?: () => Promise<BrokerStateModule>;
	/**
	 * `cleanup --trim-tool-output`: asks a yes-or-no question before trimming, which can't be undone. Default: asks on
	 * the terminal when stdin and stdout are both terminals; otherwise there is nobody to ask and it needs --yes.
	 */
	readonly confirm?: (question: string) => Promise<boolean>;
}

const errorText = describeStorageError;

/** The bundled Intercom package's broker control, or why it could not load. */
export async function loadBrokerControl(options: {
	readonly loadControl?: () => Promise<IntercomBrokerControl>;
}): Promise<IntercomBrokerControl | Error> {
	try {
		if (options.loadControl) return await options.loadControl();
		const { loadIntercomBrokerControl } = await import("../core/intercom-broker-control.js");
		return await loadIntercomBrokerControl();
	} catch (error) {
		return error instanceof Error ? error : new Error(String(error));
	}
}

/** Whether a domain's selection is invalid, its adapter cannot load, or its database did not answer. */
export function failed(domain: DomainStatus): boolean {
	return (
		domain.error !== undefined ||
		domain.probe?.adapter?.loaded === false ||
		domain.probe?.connection.status === "failed"
	);
}

const DOMAIN_LABELS: Record<DomainStatus["domain"], string> = {
	sessions: "Sessions",
	intercom: "Intercom",
};

/** The status as the lines `atomic storage status` prints. */
export function formatStorageStatus(status: StorageStatus): string[] {
	const lines = [
		`Agent directory: ${status.agentDir}`,
		`Project: ${status.cwd}${status.projectTrusted ? "" : " (not trusted)"}`,
	];
	for (const domain of status.domains) {
		lines.push("", `${DOMAIN_LABELS[domain.domain]}: ${domain.selection}`);
		lines.push(`  source:      ${domain.source}`);
		if (domain.overridden.length > 0) lines.push(`  overrides:   ${domain.overridden.join(", ")}`);
		if (domain.error !== undefined) lines.push(`  error:       ${domain.error}`);
		const probe = domain.probe;
		if (probe?.sameAs !== undefined) {
			lines.push(`  connection:  same as ${DOMAIN_LABELS[probe.sameAs].toLowerCase()}`);
		} else if (probe !== undefined) {
			if (probe.adapter !== undefined) {
				lines.push(
					`  adapter:     ${probe.adapter.loaded ? "loaded" : "failed to load"}${probe.adapter.detail === undefined ? "" : ` (${probe.adapter.detail})`}`,
				);
			}
			if (probe.library !== undefined) lines.push(`  library:     ${probe.library}`);
			lines.push(`  connection:  ${probe.connection.status} (${probe.connection.detail})`);
		}
		const index = domain.searchIndex;
		if (index !== undefined) {
			lines.push(
				`  search index: ${countFormat.format(index.completeSessions)} of ${countFormat.format(index.sessions)} sessions complete, ${countFormat.format(index.indexedEntries)} of ${countFormat.format(index.entries)} entries indexed (${index.percent}%); background indexing ${index.backgroundIndexing}`,
			);
		}
		if (domain.multiNode !== undefined) lines.push(`  multi-node:  ${domain.multiNode}`);
		if (domain.liveBrokers !== undefined) {
			lines.push(
				`  brokers:     ${domain.liveBrokers.length} live in the database${domain.liveBrokers.length === 0 ? "" : ` (${[...new Set(domain.liveBrokers)].join(", ")})`}`,
			);
		}
	}
	const broker = status.broker;
	if (broker !== undefined) {
		lines.push("");
		if (broker.state === "stopped") {
			lines.push(
				"Intercom broker: not running (the next session that uses Intercom starts one with the selection above)",
			);
		} else if (broker.state === "unknown") {
			lines.push(`Intercom broker: unknown (${broker.error ?? "no answer"})`);
		} else if (broker.state === "legacy") {
			lines.push(
				`Intercom broker: running${broker.pid === undefined ? "" : ` (pid ${broker.pid})`}, started by an older Atomic that does not report its storage; run \`${APP_NAME} intercom restart\``,
			);
		} else {
			lines.push(
				`Intercom broker: running (pid ${broker.pid}, ${broker.sessions} session${broker.sessions === 1 ? "" : "s"} connected)`,
			);
			lines.push(
				broker.matchesCurrent
					? "  storage:     matches the selection above"
					: `  storage:     differs from the selection above${broker.source === "env" ? " (a session started it with ATOMIC_STORAGE or --storage)" : ""}; run \`${APP_NAME} intercom restart\` to use the current one`,
			);
			if (broker.multiNodeLine !== undefined) lines.push(`  multi-node:  ${broker.multiNodeLine}`);
		}
	}
	if (status.notes.length > 0) lines.push("", "Notes:", ...status.notes.map((note) => `  - ${note}`));
	return lines;
}

/** What each storage layout means, after its name on the `Profile:` line of `atomic storage status`. */
const PROFILE_DESCRIPTIONS: Readonly<Record<TeamProfileName, string>> = {
	individual: "sessions on this machine; Intercom on this machine only",
	team: "sessions on this machine; Intercom on the shared database",
	ci: "sessions and Intercom on the shared database",
	custom: "matches no preset; see the selections below",
};

async function status(json: boolean, options: StorageCommandOptions, log: (line: string) => void): Promise<number> {
	let profile: TeamProfile | undefined;
	let profileError: string | undefined;
	try {
		profile = selectTeamProfile({ agentDir: options.agentDir, cwd: options.cwd });
	} catch (caught) {
		if (!(caught instanceof StorageError)) throw caught;
		profileError = caught.message;
	}
	const control = await loadBrokerControl(options);
	const collected = await collectStorageStatus({
		cwd: options.cwd,
		agentDir: options.agentDir,
		probe: true,
		...(control instanceof Error ? {} : { control }),
	});
	const result: StorageStatus =
		control instanceof Error ? { ...collected, broker: { state: "unknown", error: errorText(control) } } : collected;
	const projectGroup =
		control instanceof Error
			? undefined
			: control.projectHomeGroup(options.cwd, options.agentDir, processStorageEnvironment(), createGitEnvironment());
	if (json) {
		log(
			JSON.stringify(
				{
					profile: profile ?? null,
					...(profileError === undefined ? {} : { profileError }),
					...(projectGroup === undefined ? {} : { projectGroup }),
					...result,
				},
				null,
				2,
			),
		);
	} else {
		log(
			profile === undefined
				? `Profile: unknown (${profileError})`
				: `Profile: ${profile.profile} (${PROFILE_DESCRIPTIONS[profile.profile]})`,
		);
		if (projectGroup !== undefined) {
			log(
				`Intercom group: sessions in ${options.cwd} join "${projectGroup}" unless ATOMIC_INTERCOM_GROUP or the Intercom config sets a group; sessions that are already running keep theirs until they restart.`,
			);
		}
		log("");
		for (const line of formatStorageStatus(result)) log(line);
	}
	return profile === undefined || result.domains.some(failed) ? 1 : 0;
}

async function joinStorage(
	command: Extract<StorageCommand, { kind: "join" }>,
	options: StorageCommandOptions,
	log: (...lines: string[]) => void,
): Promise<number> {
	const { agentDir, cwd } = options;
	const joined = await joinSharedDatabase({ ...command, agentDir, cwd }, "cli");
	log(`Connected to ${command.url}.`);
	if (joined.tokenPath !== undefined) {
		log(
			joined.token === "reused"
				? `Kept the password in ${joined.tokenPath}; it already holds this password.`
				: `Stored the password in ${joined.tokenPath} (mode 600).`,
		);
	}
	if (joined.referencedFile !== undefined)
		log(`The password stays in ${joined.referencedFile} and is read again for every new connection.`);
	if (command.auth !== undefined) log(`The adapter obtains a ${command.auth} credential for every new connection.`);
	log(`Set \`storage\` in ${join(agentDir, "settings.json")}; other settings are unchanged.`);
	if (joined.replaced !== undefined) log(`It replaces the previous selection: ${joined.replaced}.`);

	const control = await loadBrokerControl(options);
	let collected: StorageStatus;
	try {
		collected = await collectStorageStatus({
			cwd,
			agentDir,
			probe: false,
			...(control instanceof Error ? {} : { control }),
		});
	} catch (error) {
		// Settings and the token are already committed; optional diagnostics cannot undo that success.
		log(`Storage was saved, but could not report overrides: ${errorText(error as Error)}.`);
		log(`Run \`${APP_NAME} storage status\` after fixing the reported settings error.`);
		return 0;
	}
	const overridden = collected.domains.filter(
		(domain) => domain.source !== "global settings: storage" && domain.source !== "default",
	);
	if (overridden.length > 0) {
		log("", "These take precedence over the new selection here:");
		for (const domain of overridden) log(`  - ${DOMAIN_LABELS[domain.domain]}: ${domain.source}`);
	}
	for (const note of collected.notes) log(`Note: ${note}`);
	const broker = collected.broker;
	if (broker?.state === "running" && !broker.matchesCurrent) {
		log(
			`The running Intercom broker (pid ${broker.pid}) still uses its previous selection. Run \`${APP_NAME} intercom restart\` so it uses the new one.`,
		);
	} else if (broker?.state === "legacy") {
		log(
			`An Intercom broker from an older ${APP_NAME} is running. Run \`${APP_NAME} intercom restart\` to replace it.`,
		);
	}
	log(`Run \`${APP_NAME} storage status\` to check each domain.`);
	return 0;
}

/** Run `atomic storage <args>` and return the exit code. */
export async function runStorageCommand(args: readonly string[], options: StorageCommandOptions): Promise<number> {
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	try {
		let command: StorageCommand;
		try {
			command = parseStorageCommand(args);
		} catch (caught) {
			if (!(caught instanceof StorageCommandError)) throw caught;
			// A usage mistake: an unknown command or option, or a missing or malformed argument. A storage setting the
			// arguments name that is not valid, such as a URL with a password in it, fails as other errors do.
			error(caught.message);
			return 2;
		}
		if (command.kind === "help") {
			log(HELP);
			return 0;
		}
		if (command.kind === "status") return await status(command.json, options, log);
		if (command.kind === "migrate") return await migrate(command, options, log);
		if (command.kind === "export") return await exportSessionFiles(command, options, log);
		if (command.kind === "import") return await importSessionFiles(command, options, log, error);
		if (command.kind === "index") return await indexHistory(command, options, log, error);
		if (command.kind === "cleanup") return await cleanUpSessionStorage(command, options, log, error);
		return await joinStorage(command, options, (...lines) => {
			for (const line of lines) log(line);
		});
	} catch (caught) {
		error(
			caught instanceof StorageCommandError ||
				isStorageTransferError(caught) ||
				isTeamProfileError(caught) ||
				isTeamProfileConfigError(caught)
				? caught.message
				: `Error: ${errorText(caught as Error)}`,
		);
		// Invalid arguments to `storage cleanup` have their own exit code, as its other outcomes do.
		return args[0] === "cleanup" && caught instanceof StorageCommandError ? STORAGE_CLEANUP_EXIT_CODES.usage : 1;
	}
}

/** Intercom's broker state opener, as the bundled Intercom package's `broker/open-broker-state` module exports it. */
interface BrokerStateModule {
	openIntercomBrokerState(source: {
		readonly prefix?: string;
		readonly openDatabase: () => Promise<SqliteDatabase>;
	}): Promise<{ readonly state: { close(): Promise<void> }; readonly bus: { close(): Promise<void> } }>;
	/** Ensures lazily-initialized local Intercom schemas (the ended-child queue) also exist on a shared database (#6560). */
	ensureLazyIntercomSchemas(source: {
		readonly prefix?: string;
		readonly openDatabase: () => Promise<SqliteDatabase>;
	}): Promise<void>;
}

/** Loads the bundled Intercom package's broker state opener, as extensions see the host's modules. */
async function loadBrokerStateModule(): Promise<BrokerStateModule> {
	const intercom = getBuiltinPackageLocations().find(({ distDirName }) => distDirName === "intercom");
	if (intercom === undefined) throw new Error("The bundled Intercom package was not found.");
	const modulePath = ["broker/open-broker-state.ts", "broker/open-broker-state.js"]
		.map((path) => join(intercom.packageDir, path))
		.find((path) => existsSync(path));
	if (modulePath === undefined) throw new Error("The bundled Intercom package has no broker state module.");
	const [{ createHostModuleJiti }, { getVirtualModules }] = await Promise.all([
		import("../core/extensions/loader-virtual-modules.js"),
		import("../core/extensions/loader-host-modules.js"),
	]);
	const loader = await createHostModuleJiti(pathToFileURL(modulePath).href, await getVirtualModules());
	return loader.import<BrokerStateModule>(modulePath);
}

/** Select an explicit migration target without reading credentials into settings or command output. */
function migrateDatabaseSelection(database: MigrationDatabase, cwd: string): StorageSettingsSelection {
	const credentialFile = database.passwordFile ?? database.tokenFile;
	return {
		adapter: POSTGRES_ADAPTER_PACKAGE,
		options: { url: database.url, ...(database.auth === undefined ? {} : { auth: database.auth }) },
		...(credentialFile === undefined ? {} : { secrets: { password: { file: resolve(cwd, credentialFile) } } }),
		...(database.prefix === undefined ? {} : { prefix: database.prefix }),
	};
}

/**
 * `atomic storage migrate` (#5218): sets up or upgrades every store's tables in the shared database, as its owner role.
 * On PostgreSQL, tables an earlier release created in `public` move to schema `atomic` first.
 */
async function migrate(
	command: Extract<StorageCommand, { kind: "migrate" }>,
	options: StorageCommandOptions,
	log: (line: string) => void,
): Promise<number> {
	const { agentDir, cwd } = options;
	const settings = command.database === undefined ? undefined : migrateDatabaseSelection(command.database, cwd);
	const selection =
		settings === undefined ? effectiveSharedSelection(cwd, agentDir) : selectStorage(settings, "cli", "--db", "");
	if (selection === undefined) {
		log(
			`No shared storage is selected here (the \`storage\` setting, --storage or ATOMIC_STORAGE), so there is nothing to migrate; name a database with --db.`,
		);
		return 0;
	}
	if (selection.kind !== "adapter") {
		log(
			`Shared storage here is ${describeStorageSelection(selection)}, which sets itself up on first use; there is nothing to migrate.`,
		);
		return 0;
	}
	const open = (domain: "sessions" | "intercom") => openAdapterSelectionDatabase(selection, { agentDir, domain });
	const opened = await open("sessions");
	try {
		const explicitSchema = (selection.options as { schema?: unknown }).schema !== undefined;
		if (dialectOf(opened).name === "postgres" && !explicitSchema) {
			const row = await opened.get<SqliteRow & { schema: string | null }>("SELECT current_schema() AS schema");
			if (row?.schema === "public") {
				const moved = await movePostgresStorageToSchema(opened);
				log(
					moved.skipped
						? `Another \`${APP_NAME} storage migrate\` moved the tables to schema ${POSTGRES_ATOMIC_SCHEMA} first.`
						: `Moved ${moved.tables.length} table${moved.tables.length === 1 ? "" : "s"} and ${moved.functions.length} trigger function${moved.functions.length === 1 ? "" : "s"} from schema public to schema ${POSTGRES_ATOMIC_SCHEMA}; processes of an earlier Atomic still using public are refused until they are upgraded.`,
				);
			}
		}
	} finally {
		await opened.close();
	}
	const building = await openAdapterSelectionDatabase(
		{ ...selection, options: { ...selection.options, statementTimeoutMs: INDEX_BUILD_TIMEOUT_MS } },
		{ agentDir, domain: "sessions" },
	);
	try {
		const { buildHotSessionLinksIndex } = await import("../core/storage/session/entry-links.js");
		if ((await buildHotSessionLinksIndex(building, selection.prefix)) === "built")
			log("Rebuilt the session entry-links index without stopping writes to it.");
	} finally {
		await building.close();
	}
	// Opening the sessions also switches them to shared-history forks once no older Atomic runs a session there (#6560),
	// judging those sessions' markers as a running session does.
	await import("../core/session-open-markers.js");
	const sessions = await new StorageProvider().openSessionStore(selection, { agentDir, domain: "sessions" });
	try {
		// The fork staging table, which a runtime role without DDL cannot create when its first bounded clone needs it
		// (#5594), the chat records' table, which it cannot create at the first chat record, and the function that appends
		// to a session in one round trip on PostgreSQL (#6599).
		const { SqlSessionStore } = await import("../core/storage/session/sql-session-store.js");
		if (sessions instanceof SqlSessionStore) {
			await sessions.prepareForkStaging();
			await sessions.prepareChatRecords();
			await sessions.prepareAppendFunction();
			// The indexes of the sessions table that `history://sessions` reads a page at a time from.
			await sessions.prepareSessionPages();
		}
		const { usageObservationStore } = await import("../core/storage/session/usage-observations.js");
		await usageObservationStore(sessions)?.initialize();
	} finally {
		await sessions.close();
	}
	const intercom = await (options.loadBrokerState ?? loadBrokerStateModule)();
	const intercomSource = {
		...(selection.prefix === undefined ? {} : { prefix: selection.prefix }),
		openDatabase: () => open("intercom"),
	};
	const broker = await intercom.openIntercomBrokerState(intercomSource);
	await broker.bus.close();
	await broker.state.close();
	// Idempotent check for ended-child queue tables (still created lazily on local stores, now pre-created on shared
	// databases by `openIntercomBrokerState`, #6560).
	await intercom.ensureLazyIntercomSchemas(intercomSource);
	// Tables created in public after the move hold state the moved ones do not (#5218).
	const checked = await open("sessions");
	const postgres = dialectOf(checked).name === "postgres";
	let strays: string[];
	let withoutTrigrams: boolean;
	let tuning: PostgresTableTuningResult;
	try {
		strays = await strayPostgresStorageTables(checked);
		withoutTrigrams = postgres && !(await hasPostgresExtension(checked, "pg_trgm"));
		// Autovacuum settings for the busy tables, and lz4 compression for the large values, once every table exists.
		tuning = await tunePostgresStorageTables(checked, selection.prefix);
	} finally {
		await checked.close();
	}
	if (strays.length > 0) {
		log(
			`Found ${strays.length} of Atomic's table${strays.length === 1 ? "" : "s"} in schema public that a process created after the move to schema ${POSTGRES_ATOMIC_SCHEMA}: ${strays.join(", ")}. A process of an earlier Atomic, or one started before the move, still uses public, and what it wrote there is not in schema ${POSTGRES_ATOMIC_SCHEMA}. Stop or upgrade it, then drop those tables, or copy what you need into schema ${POSTGRES_ATOMIC_SCHEMA} first.`,
		);
		return 1;
	}
	log(`Atomic's tables in ${describeStorageSelection(selection)} are set up for this version: sessions and Intercom.`);
	if (tuning.tuned.length > 0)
		log(
			`Tuned autovacuum or compression settings on ${tuning.tuned.length} table${tuning.tuned.length === 1 ? "" : "s"}: ${tuning.tuned.join(", ")}.`,
		);
	if (postgres && !tuning.lz4)
		log(
			"This PostgreSQL server was built without lz4, so large values keep its default compression, which is slower.",
		);
	if (tuning.busy.length > 0)
		log(
			`Left ${tuning.busy.join(", ")} unchanged because another process held ${tuning.busy.length === 1 ? "it" : "them"} too long; run \`${APP_NAME} storage migrate\` again later to tune ${tuning.busy.length === 1 ? "it" : "them"}.`,
		);
	if (withoutTrigrams)
		log(
			`Searches of session history will read each session a page at a time: the pg_trgm extension, which their index uses, is not installed in this database and this role could not install it. On Azure Database for PostgreSQL and Azure HorizonDB, add pg_trgm to the server parameter azure.extensions; elsewhere, grant this role CREATE on the database or have an administrator run CREATE EXTENSION pg_trgm in it. Then run \`${APP_NAME} storage migrate\` again.`,
		);
	return 0;
}

/** Whether the PostgreSQL extension `name` is installed in `database`'s current database. */
async function hasPostgresExtension(database: SqliteDatabase, name: string): Promise<boolean> {
	return (
		(await database.get("SELECT 1 AS present FROM pg_catalog.pg_extension WHERE extname = ?", name)) !== undefined
	);
}

/** What an export or import of one kind reads or writes, or why that kind is refused here. */
type Transfer<T> = { readonly target: T } | { readonly refused: string };

/** `bytes` as Homebrew's cleanup reports sizes: in B, KB, MB or GB, with one decimal when it is not zero. */
export function readableBytes(bytes: number): string {
	const units: readonly [number, string][] = [
		[1024 ** 3, "GB"],
		[1024 ** 2, "MB"],
		[1024, "KB"],
	];
	for (const [size, unit] of units) {
		if (Math.abs(bytes) < size) continue;
		const scaled = Math.round((bytes / size) * 10) / 10;
		return `${Number.isInteger(scaled) ? scaled.toFixed(0) : scaled.toFixed(1)} ${unit}`;
	}
	return `${Math.round(bytes)} B`;
}

/** What a one-time rewrite says before it starts. */
export function rewriteStartMessage(path: string, rewrite: PlannedRewrite): string {
	return `This is a one-time step: ${APP_NAME} rewrites ${path} (${readableBytes(rewrite.liveBytes)} of data) without its ${readableBytes(rewrite.freeBytes)} of free space, and sets it up so that later cleanups run while sessions keep it open. It may take ${durationRange(rewrite.duration)}; ${APP_NAME} can't open the store until it finishes. Stopped early, the store stays as it was.`;
}

/** What a running rewrite says each minute. */
export function rewriteProgressMessage(path: string, minutes: number, duration: RewriteDuration): string {
	return `Still rewriting ${path}: ${plural(minutes, "minute")} so far (estimated: ${durationRange(duration)}).`;
}

/** What online steps say about their progress. */
export function onlineProgressMessage(freedPages: number, totalPages: number): string {
	return `Returned ${Math.floor((freedPages / Math.max(1, totalPages)) * 100)}% of the free space so far.`;
}

/** The range a rewrite may take, from a fast disk to a slow one: "under a minute", "about 3 minutes", "4 to 12 minutes". */
export function durationRange({ fastestSeconds, slowestSeconds }: RewriteDuration): string {
	if (slowestSeconds < 60) return "under a minute";
	const [unit, name] = slowestSeconds >= 90 * 60 ? [3600, "hour"] : [60, "minute"];
	const low = Math.max(1, Math.ceil(fastestSeconds / unit));
	const high = Math.max(low, Math.ceil(slowestSeconds / unit));
	return low === high ? `about ${plural(high, name)}` : `${low} to ${high} ${name}s, depending on the disk`;
}

/** Exit codes of `storage cleanup`: done (or nothing to do), failed, invalid arguments, refused with nothing changed. */
export const STORAGE_CLEANUP_EXIT_CODES = Object.freeze({ done: 0, failed: 1, usage: 2, refused: 3 });

/** How often a running rewrite says it is still running, and how often online steps report their progress. */
const REWRITE_HEARTBEAT_MS = 60_000;
const ONLINE_PROGRESS_MS = 5_000;

/** Who has the store open, by process: one session can run as more than one process, such as its window and its engine. */
function describeProcesses(processes: readonly number[]): string {
	if (processes.length === 0) return `another ${APP_NAME} process has it open`;
	if (processes.length === 1) return `another ${APP_NAME} process has it open (pid ${processes[0]})`;
	return `${processes.length} other ${APP_NAME} processes have it open (pids ${processes.join(", ")}); one session can run as more than one process`;
}

function describeShortfall(need: DiskNeed): string {
	const where =
		need.role === "temporary"
			? `${need.directory}, the temporary directory SQLite builds the new file in`
			: need.role === "both"
				? `${need.directory}, which holds both the store and SQLite's temporary directory`
				: need.directory;
	return `it needs ${readableBytes(need.needBytes)} free in ${where}, which has ${readableBytes(need.freeBytes)}`;
}

function shortfallAdvice(shortfall: readonly DiskNeed[]): string {
	return shortfall.some((need) => need.role !== "store")
		? "Free some space there, or set SQLITE_TMPDIR to a directory on a disk with more room, then run the same command again."
		: "Free some space there, then run the same command again.";
}

function stepLines(steps: readonly StorageCleanupStepReport[], dryRun: boolean): string[] {
	return steps.map((step) =>
		step.key === "trimmedToolOutput"
			? trimLine(step, dryRun)
			: `${dryRun ? "Would remove" : "Removed"} ${step.count.toLocaleString("en-US")} ${step.label}${step.bytes === undefined ? "" : ` (about ${readableBytes(step.bytes)})`}.`,
	);
}

/** What `--trim-tool-output` trimmed, or would trim, as the cleanup's report says it. */
function trimLine(step: StorageCleanupStepReport, dryRun: boolean): string {
	const count = (value: number, one: string, many: string) =>
		`${value.toLocaleString("en-US")} ${value === 1 ? one : many}`;
	const sessions = step.sessions ?? 0;
	const inUse = step.inUse ?? 0;
	const trimmed =
		step.count === 0
			? `${dryRun ? "Would trim" : "Trimmed"} no ${step.label}: none is long enough to trim.`
			: `${dryRun ? "Would trim" : "Trimmed"} ${count(step.count, "tool result", "tool results")}${step.label.replace(/^tool results/, "")} in ${count(sessions, "session", "sessions")} to their first and last part (about ${readableBytes(step.bytes ?? 0)}).`;
	return inUse === 0
		? trimmed
		: `${trimmed} ${dryRun ? "It would skip" : "Skipped"} ${count(inUse, "session", "sessions")} in use.`;
}

/** The JSON `--trim-tool-output` adds to the cleanup's report: see the `storage cleanup` docs. */
function trimmedToolOutputJson(
	steps: readonly StorageCleanupStepReport[],
): { readonly trimmedToolOutput: Readonly<Record<string, number>> } | Record<string, never> {
	const step = steps.find((each) => each.key === "trimmedToolOutput");
	if (step === undefined) return {};
	return {
		trimmedToolOutput: {
			sessions: step.sessions ?? 0,
			results: step.count,
			bytesFreed: step.bytes ?? 0,
			sessionsInUse: step.inUse ?? 0,
		},
	};
}

/** `value` as one POSIX shell word: single-quoted, each single quote written as '\''. */
function posixWord(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Why another account could change the store through `refusal.folder`, and the fix, as the refusal says them. */
export function describeUnsafeFolder(refusal: StoreFolderRefusal): { readonly text: string; readonly fix: string } {
	const { folder } = refusal;
	const mode = (refusal.mode ?? 0).toString(8).padStart(4, "0");
	const elsewhere = "or keep the store in a folder of your own, such as one under your home folder";
	const named =
		refusal.kind === "file"
			? `the store file ${folder}`
			: `the ${refusal.kind ?? "folder"} ${folder} on the way to it`;
	switch (refusal.problem) {
		case "owned-by-another":
			return {
				text: `the folder ${folder} on the way to it belongs to another account (uid ${refusal.owner}), which could replace the store while it is cleaned up`,
				fix: `Keep the store in a folder of your own, such as one under your home folder, or have that folder's owner hand it to you or to root.`,
			};
		case "others-can-write":
			return {
				text: `other accounts can write the folder ${folder} on the way to it (mode ${mode}), so they could replace the store while it is cleaned up`,
				fix: `Fix it with: chmod go-w ${posixWord(folder)}, ${elsewhere}.`,
			};
		case "group-can-write":
			return {
				text: `the folder ${folder} on the way to it is group-writable (mode ${mode}; a shell with umask 002, the Ubuntu default, creates folders like this), so the other members of its group could replace the store while it is cleaned up`,
				fix: `Fix it with: chmod g-w ${posixWord(folder)}, ${elsewhere}.`,
			};
		case "acl-grant":
			return {
				text: `the access control list of ${named} ${refusal.reason}, so another account could ${refusal.kind === "file" ? "remove or replace it" : "replace the store"} while it is cleaned up`,
				fix: `Fix it with: chmod ${refusal.kind === "link" ? "-h " : ""}-N ${posixWord(folder)}, ${elsewhere}.`,
			};
		case "file-owned-by-another":
			return {
				text: `the store file ${folder} belongs to another account (uid ${refusal.owner}), which could replace it while it is cleaned up`,
				fix: `Have its owner hand it to you or to root, or keep the store in a folder of your own, such as one under your home folder.`,
			};
		case "link-owned-by-another":
			return {
				text: `the link ${folder} on the way to it belongs to another account (uid ${refusal.owner}), which could point it elsewhere`,
				fix: `Name the store by its own path, or by a link of your own.`,
			};
		case "cannot-check":
			return {
				text: `${named} can't be checked (${refusal.reason}), so another account might be able to replace the store`,
				fix: `Make sure you can read ${refusal.kind === undefined ? "that folder" : "it"}, ${elsewhere}.`,
			};
	}
}

/** Homebrew's last line of a cleanup. */
function freedLine(bytes: number, dryRun: boolean): string {
	return `This operation ${dryRun ? "would free" : "has freed"} approximately ${readableBytes(bytes)} of disk space.`;
}

/** Where `storage cleanup` writes: its report to stdout, as lines or one JSON object, and diagnostics to stderr. */
interface CleanupOutput {
	readonly dryRun: boolean;
	/** A line of the human report; nothing with `--json`. */
	report(line: string): void;
	/** Progress and refusals, on stderr in both forms. */
	diagnostic(line: string): void;
	/** Ends the command: the JSON report with `--json`, and the exit code. */
	finish(code: number, json: Record<string, unknown>): number;
}

function cleanupOutput(
	command: Extract<StorageCommand, { kind: "cleanup" }>,
	log: (line: string) => void,
	error: (line: string) => void,
): CleanupOutput {
	return {
		dryRun: command.dryRun,
		report: (line) => {
			if (!command.json) log(line);
		},
		diagnostic: error,
		finish: (code, json) => {
			if (command.json) log(JSON.stringify({ ...json, dryRun: command.dryRun, exitCode: code }));
			return code;
		},
	};
}

/** `storage cleanup`: returns the free space inside the selected session store to the disk. */
async function cleanUpSessionStorage(
	command: Extract<StorageCommand, { kind: "cleanup" }>,
	options: StorageCommandOptions,
	log: (line: string) => void,
	error: (line: string) => void,
): Promise<number> {
	const output = cleanupOutput(command, log, error);
	let selection: SessionStore | StorageSelection | undefined = namedSelection(command, options.cwd);
	if (selection === undefined) {
		const settings = SettingsManager.create(options.cwd, options.agentDir, {
			projectTrusted: projectTrust(options.cwd, options.agentDir),
		}).getSettings();
		selection = selectSessionStorageWithSettings(options.cwd, { agentDir: options.agentDir, settings });
	}
	const trimDays = command.trimToolOutputDays;
	const sqlite = !("load" in selection) && selection.kind === "sqlite" && selection.path !== ":memory:";
	const postgres =
		!("load" in selection) && selection.kind === "adapter" && selection.module === POSTGRES_ADAPTER_PACKAGE;
	if (trimDays !== undefined && !sqlite && !postgres) {
		output.diagnostic(
			`--trim-tool-output works on a SQLite or PostgreSQL session store; sessions here use ${"load" in selection ? "a session store a program supplies" : describeStorageSelection(selection)}. Nothing changed.`,
		);
		return output.finish(STORAGE_CLEANUP_EXIT_CODES.refused, { kind: "refused" });
	}
	if ("load" in selection) {
		output.report(
			"Sessions here use a session store a program supplies; there is nothing for Atomic to clean up in it.",
		);
		return output.finish(STORAGE_CLEANUP_EXIT_CODES.done, { storage: "program", kind: "nothing" });
	}
	const storage = describeStorageSelection(selection);
	if (selection.kind === "adapter" && selection.module === POSTGRES_ADAPTER_PACKAGE)
		return await cleanUpPostgresSessions(selection, command, options, output);
	if (selection.kind !== "sqlite" || selection.path === ":memory:") {
		output.report(`Sessions here use ${storage}, which keeps no free space to return; there is nothing to clean up.`);
		return output.finish(STORAGE_CLEANUP_EXIT_CODES.done, { storage, kind: "nothing" });
	}
	const path = resolve(options.cwd, selection.path);
	const { cleanUpSqliteStore, STORAGE_CLEANUP_STEPS } = await import("../core/storage/storage-cleanup.js");
	const resolved = await resolveTrimSteps(
		command,
		options,
		output,
		STORAGE_CLEANUP_STEPS,
		async (step) =>
			(
				await cleanUpSqliteStore(path, {
					dryRun: true,
					steps: [step],
					...(selection.prefix === undefined ? {} : { prefix: selection.prefix }),
				})
			).steps,
	);
	if (resolved.kind === "exit") return resolved.code;
	const { steps } = resolved;
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let lastProgress = Date.now();
	let result: Awaited<ReturnType<typeof cleanUpSqliteStore>>;
	try {
		result = await cleanUpSqliteStore(path, {
			dryRun: command.dryRun,
			...(steps === undefined ? {} : { steps }),
			...(selection.prefix === undefined ? {} : { prefix: selection.prefix }),
			onRewrite: (rewrite) => {
				output.diagnostic(rewriteStartMessage(path, rewrite));
				const started = Date.now();
				heartbeat = setInterval(() => {
					const minutes = Math.round((Date.now() - started) / 60_000);
					output.diagnostic(rewriteProgressMessage(path, minutes, rewrite.duration));
				}, REWRITE_HEARTBEAT_MS);
				heartbeat.unref?.();
			},
			onProgress: ({ freedPages, totalPages }) => {
				if (Date.now() - lastProgress < ONLINE_PROGRESS_MS) return;
				lastProgress = Date.now();
				output.diagnostic(onlineProgressMessage(freedPages, totalPages));
			},
		});
	} finally {
		if (heartbeat !== undefined) clearInterval(heartbeat);
	}
	const described = describeSqliteCleanup(result, path, storage, command.dryRun);
	for (const line of described.report) output.report(line);
	for (const line of described.diagnostics) output.diagnostic(line);
	return output.finish(described.exitCode, described.json);
}

/** What `atomic storage cleanup` says about a cleanup: lines for stdout, lines for stderr, its exit code and its JSON report. */
export interface CleanupReport {
	readonly report: readonly string[];
	readonly diagnostics: readonly string[];
	readonly exitCode: number;
	readonly json: Readonly<Record<string, unknown>>;
}

/** What `atomic storage cleanup` says about `result`, a cleanup or dry run of the SQLite store at `path`. */
export function describeSqliteCleanup(
	result: SqliteCleanup,
	path: string,
	storage: string,
	dryRun: boolean,
): CleanupReport {
	const report = stepLines(result.steps, dryRun);
	const diagnostics: string[] = [];
	const json = { storage, location: path, ...result, ...trimmedToolOutputJson(result.steps) };
	const notCleaned = `${path} was not cleaned up, and nothing changed`;
	const refused = (line: string): CleanupReport => ({
		report,
		diagnostics: [line],
		exitCode: STORAGE_CLEANUP_EXIT_CODES.refused,
		json,
	});
	switch (result.kind) {
		case "missing":
			report.push(`There is no session store at ${path} yet; there is nothing to clean up.`);
			return { report, diagnostics, exitCode: STORAGE_CLEANUP_EXIT_CODES.done, json };
		case "planned": {
			// Each refusal a cleanup run now would end with, as that run would report it, and the lines that say so.
			const refusals: Record<string, unknown>[] = [];
			const refusalLines: string[] = [];
			if (result.method === "none") report.push(`${path} has no free space to return to the disk.`);
			else if (result.method === "online")
				report.push(
					`Would return the ${readableBytes(result.freeBytes)} of free space inside ${path} to the disk, in small steps while sessions keep it open.`,
				);
			else {
				report.push(
					`Would rewrite ${path} once (SQLite VACUUM): it keeps ${readableBytes(result.liveBytes)} of data and ${readableBytes(result.freeBytes)} of free space. This one-time step also sets it up so that later cleanups run while sessions keep it open. It may take ${result.duration === undefined ? "a while" : durationRange(result.duration)}, and ${APP_NAME} can't open the store until it finishes.`,
				);
				if (result.processes.length > 0) {
					refusalLines.push(
						`It would be refused now: ${describeProcesses(result.processes)}. Quit those sessions and stop other ${APP_NAME} commands that use the store first.`,
					);
					refusals.push({ kind: "in-use", processes: result.processes });
				}
				if (result.shortfall.length > 0) {
					for (const need of result.shortfall)
						refusalLines.push(`It would be refused now: ${describeShortfall(need)}.`);
					refusals.push({ kind: "disk-short", shortfall: result.shortfall });
				}
			}
			if (result.unsafeFolder !== undefined) {
				const { text, fix } = describeUnsafeFolder(result.unsafeFolder);
				refusalLines.push(`It would be refused now: ${text}. ${fix}`);
				refusals.push({ kind: "unsafe-folder", refusal: result.unsafeFolder });
			}
			// What a cleanup run now would refuse for comes last, with its fix: the space is freed only once it can run.
			report.push(
				refusals.length === 0
					? freedLine(result.freeBytes, true)
					: `Once it can run, this operation would free approximately ${readableBytes(result.freeBytes)} of disk space.`,
				...refusalLines,
			);
			return {
				report,
				diagnostics,
				exitCode: STORAGE_CLEANUP_EXIT_CODES.done,
				json: {
					...json,
					kind: refusals.length === 0 ? "planned" : "would-refuse",
					refusals,
					wouldFreeBytes: result.freeBytes,
				},
			};
		}
		case "in-use":
			return refused(
				`${notCleaned}: ${describeProcesses(result.processes)}. Its first cleanup rewrites the store once and needs it to itself: quit those ${APP_NAME} sessions and stop other ${APP_NAME} commands that use the store, then run the same command again.`,
			);
		case "unknown-use":
			return refused(
				`${notCleaned}: ${APP_NAME} cannot tell on this system whether another process has it open. Its first cleanup rewrites the store once and needs the file locks ${APP_NAME} uses to keep other processes out meanwhile, and this system does not provide them.`,
			);
		case "disk-short":
			return refused(
				`${notCleaned}: ${result.shortfall.map(describeShortfall).join("; ")}. ${shortfallAdvice(result.shortfall)}`,
			);
		case "changed":
			return refused(
				`${notCleaned}: ${path} led to a different file once ${APP_NAME} had locked the store. Run the same command again.`,
			);
		case "unsafe-folder": {
			const { text, fix } = describeUnsafeFolder(result.refusal);
			return refused(`${notCleaned}: ${text}. ${fix}`);
		}
		case "busy":
			return refused(
				`${notCleaned}: another process is writing to it. Run the same command again when no other process uses it.`,
			);
		case "disk-full":
			diagnostics.push(
				`The disk filled up while ${path} was rewritten, so SQLite undid the rewrite and nothing changed. Run \`${APP_NAME} storage cleanup --dry-run\` to see the space it needs, free some, then run the same command again.`,
			);
			return { report, diagnostics, exitCode: STORAGE_CLEANUP_EXIT_CODES.failed, json };
		case "cleaned":
			break;
	}
	const freed = Math.max(0, result.beforeBytes - result.afterBytes);
	if (result.method === "rewrite")
		report.push(
			`Rewrote ${path} without its free space; later cleanups of this store run while sessions keep it open.`,
		);
	else if (result.method === "online" && result.remainingBytes > 0)
		report.push(`Returned part of the free space inside ${path} to the disk.`);
	else if (result.method === "online") report.push(`Returned the free space inside ${path} to the disk.`);
	else report.push(`${path} had no free space to return to the disk.`);
	if (result.rowOrderReset)
		report.push(
			`SQLite renumbered rows while rewriting the store, so the cleanup of snapshot data from older versions and the session entry-links index start their progress over; they do so in the background.`,
		);
	report.push(freedLine(freed, false));
	const cleaned = { ...json, freedBytes: freed };
	if (result.remainingBytes > 0) {
		diagnostics.push(
			result.stopped === "aborted"
				? `The cleanup stopped early, so ${readableBytes(result.remainingBytes)} of free space is still inside ${path}. Run the same command again to return it.`
				: `Other sessions kept ${path} busy, so the cleanup stopped after waiting 10 seconds for a turn, and ${readableBytes(result.remainingBytes)} of free space is still inside it. Run the same command again when the store is less busy.`,
		);
		return { report, diagnostics, exitCode: STORAGE_CLEANUP_EXIT_CODES.failed, json: cleaned };
	}
	if (result.pendingBytes === 0)
		return { report, diagnostics, exitCode: STORAGE_CLEANUP_EXIT_CODES.done, json: cleaned };
	if (result.method === "rewrite") {
		diagnostics.push(
			`Another process is still reading ${path}, so its write-ahead log ${path}-wal keeps ${readableBytes(result.pendingBytes)} of old pages. They return to the disk when that reader has finished and the last connection to the store closes, or when you run the same command again after the reader has finished.`,
		);
		return { report, diagnostics, exitCode: STORAGE_CLEANUP_EXIT_CODES.failed, json: cleaned };
	}
	report.push(
		`Another ${readableBytes(result.pendingBytes)} returns to the disk at the store's next checkpoint, once no session still reads the old pages.`,
	);
	return { report, diagnostics, exitCode: STORAGE_CLEANUP_EXIT_CODES.done, json: cleaned };
}

/** The confirmation prompt for `--trim-tool-output`, or undefined where there is no terminal to ask on. */
function trimConfirmation(
	command: Extract<StorageCommand, { kind: "cleanup" }>,
	options: StorageCommandOptions,
): ((question: string) => Promise<boolean>) | undefined {
	return (
		options.confirm ??
		(process.stdin.isTTY && process.stdout.isTTY && !command.json
			? async (question: string) => (await import("./snapshots-command.js")).confirmOnTerminal(question)
			: undefined)
	);
}

/**
 * Resolves the cleanup steps for `--trim-tool-output`, running the pinned preview and terminal confirmation when needed
 * before returning the steps to execute or an early exit code.
 */
async function resolveTrimSteps(
	command: Extract<StorageCommand, { kind: "cleanup" }>,
	options: StorageCommandOptions,
	output: CleanupOutput,
	baseSteps: readonly StorageCleanupStep[],
	preview: (step: StorageCleanupStep) => Promise<readonly StorageCleanupStepReport[]>,
): Promise<
	| { readonly kind: "run"; readonly steps?: readonly StorageCleanupStep[] }
	| { readonly kind: "exit"; readonly code: number }
> {
	const trimDays = command.trimToolOutputDays;
	if (trimDays === undefined) return { kind: "run" };
	const { toolOutputTrimStep } = await import("../core/storage/session/tool-output-trim-step.js");
	type TrimSelection = import("../core/storage/session/tool-output-trim-step.js").TrimSelection;
	const now = Date.now();
	if (command.dryRun || command.yes)
		return { kind: "run", steps: [...baseSteps, toolOutputTrimStep(trimDays, { now })] };
	const confirm = trimConfirmation(command, options);
	if (confirm === undefined) {
		output.diagnostic(
			`"${APP_NAME} storage cleanup --trim-tool-output" can't be undone and there is no terminal to confirm it on: run it with --dry-run to see what it trims, then with --yes. Nothing changed.`,
		);
		return { kind: "exit", code: output.finish(STORAGE_CLEANUP_EXIT_CODES.usage, { kind: "usage" }) };
	}
	// What the question covers: the trim then reaches no entry the preview didn't count.
	const previewed: TrimSelection = new Map();
	const [report] = await preview(toolOutputTrimStep(trimDays, { now, counted: previewed }));
	if (report === undefined || report.count === 0) {
		output.report(`No tool result older than ${trimDays} ${trimDays === 1 ? "day" : "days"} is long enough to trim.`);
		return { kind: "run" };
	}
	output.report(trimLine(report, true));
	if (
		!(await confirm(
			`Trim ${report.count.toLocaleString("en-US")} tool ${report.count === 1 ? "result" : "results"}? This can't be undone.`,
		))
	) {
		output.diagnostic("Nothing changed.");
		return { kind: "exit", code: output.finish(STORAGE_CLEANUP_EXIT_CODES.failed, { kind: "declined" }) };
	}
	return { kind: "run", steps: [...baseSteps, toolOutputTrimStep(trimDays, { now, only: previewed })] };
}

/** `storage cleanup` on PostgreSQL: optional tool-output trim, then plain VACUUM of Atomic's tables, never VACUUM FULL. */
async function cleanUpPostgresSessions(
	selection: AdapterSelection,
	command: Extract<StorageCommand, { kind: "cleanup" }>,
	options: StorageCommandOptions,
	output: CleanupOutput,
): Promise<number> {
	const { dryRun } = output;
	// Refuse missing confirmation before connecting to the server, matching SQLite's usage-error boundary.
	if (
		command.trimToolOutputDays !== undefined &&
		!dryRun &&
		!command.yes &&
		trimConfirmation(command, options) === undefined
	) {
		output.diagnostic(
			`"${APP_NAME} storage cleanup --trim-tool-output" can't be undone and there is no terminal to confirm it on: run it with --dry-run to see what it trims, then with --yes. Nothing changed.`,
		);
		return output.finish(STORAGE_CLEANUP_EXIT_CODES.usage, { kind: "usage" });
	}
	const { cleanUpPostgresStore, STORAGE_CLEANUP_STEPS } = await import("../core/storage/storage-cleanup.js");
	// One VACUUM of a large table can run for a long time; the cleanup waits for it.
	const opened = await openAdapterSelectionDatabase(
		dryRun
			? selection
			: { ...selection, options: { ...selection.options, statementTimeoutMs: CLEANUP_STATEMENT_TIMEOUT_MS } },
		{ agentDir: options.agentDir, domain: "sessions" },
	);
	let result: Awaited<ReturnType<typeof cleanUpPostgresStore>>;
	try {
		const resolved = await resolveTrimSteps(
			command,
			options,
			output,
			STORAGE_CLEANUP_STEPS,
			async (step) =>
				(
					await cleanUpPostgresStore(opened, {
						dryRun: true,
						steps: [step],
						...(selection.prefix === undefined ? {} : { prefix: selection.prefix }),
					})
				).steps,
		);
		if (resolved.kind === "exit") return resolved.code;
		result = await cleanUpPostgresStore(opened, {
			dryRun,
			...(resolved.steps === undefined ? {} : { steps: resolved.steps }),
			...(selection.prefix === undefined ? {} : { prefix: selection.prefix }),
		});
	} catch (caught) {
		if (caught instanceof Error && caught.name === "ToolOutputTrimRefusedError") {
			const refused = caught as {
				readonly reason?: string;
				readonly partial?: {
					readonly sessions: number;
					readonly results: number;
					readonly bytesFreed: number;
					readonly sessionsInUse: number;
				};
			};
			if (refused.partial !== undefined && refused.partial.results > 0) {
				const days = command.trimToolOutputDays ?? 0;
				output.report(
					trimLine(
						{
							label: `tool results older than ${days} ${days === 1 ? "day" : "days"}`,
							key: "trimmedToolOutput",
							count: refused.partial.results,
							bytes: refused.partial.bytesFreed,
							sessions: refused.partial.sessions,
							inUse: refused.partial.sessionsInUse,
						},
						false,
					),
				);
				output.diagnostic(caught.message);
				return output.finish(STORAGE_CLEANUP_EXIT_CODES.failed, {
					kind: "stopped",
					...(refused.reason === undefined ? {} : { reason: refused.reason }),
					trimmedToolOutput: refused.partial,
				});
			}
			output.diagnostic(caught.message);
			return output.finish(STORAGE_CLEANUP_EXIT_CODES.refused, {
				kind: "refused",
				...(refused.reason === undefined ? {} : { reason: refused.reason }),
			});
		}
		throw caught;
	} finally {
		await opened.close();
	}
	const described = describePostgresCleanup(result, describeStorageSelection(selection), dryRun);
	for (const line of described.report) output.report(line);
	return output.finish(described.exitCode, described.json);
}

/** What `atomic storage cleanup` says about `result`, a VACUUM or dry run of the PostgreSQL store `storage` describes. */
export function describePostgresCleanup(result: PostgresCleanup, storage: string, dryRun: boolean): CleanupReport {
	const report = stepLines(result.steps, dryRun);
	if (result.tables.length === 0) {
		report.push(`${storage} holds no ${APP_NAME} tables yet; there is nothing to clean up.`);
		return {
			report,
			diagnostics: [],
			exitCode: STORAGE_CLEANUP_EXIT_CODES.done,
			json: { storage, kind: "nothing", ...trimmedToolOutputJson(result.steps) },
		};
	}
	const vacuumed = result.tables.filter((table) => table.mayVacuum);
	const skipped = result.tables.filter((table) => !table.mayVacuum);
	const deadBytes = Math.round(
		vacuumed.reduce(
			(total, table) =>
				total + (table.deadRows === 0 ? 0 : (table.bytes * table.deadRows) / (table.deadRows + table.liveRows)),
			0,
		),
	);
	report.push(
		`${dryRun ? "Would run" : "Ran"} VACUUM (ANALYZE) on ${plural(vacuumed.length, `${APP_NAME} table`)} in ${storage}: ${readableBytes(result.beforeBytes)} in all, with about ${readableBytes(deadBytes)} in deleted rows. Plain VACUUM makes that space reusable while other sessions keep reading and writing; it returns to the disk only the empty pages at the end of a table. ${APP_NAME} never runs VACUUM FULL, which locks each table while it rewrites it: that is the database operator's call.`,
	);
	if (skipped.length > 0)
		report.push(
			`Skipped ${plural(skipped.length, "table")} this role may not VACUUM (its owner, the database's owner and a superuser may, and from PostgreSQL 17 a role with MAINTAIN): ${skipped.map((table) => table.name).join(", ")}.`,
		);
	const freed = Math.max(0, result.beforeBytes - result.afterBytes);
	if (!dryRun) report.push(freedLine(freed, false));
	return {
		report,
		diagnostics: [],
		exitCode: STORAGE_CLEANUP_EXIT_CODES.done,
		json: {
			storage,
			kind: dryRun ? "planned" : "cleaned",
			method: "vacuum",
			...result,
			...trimmedToolOutputJson(result.steps),
			deadBytes,
			...(dryRun ? {} : { freedBytes: freed }),
		},
	};
}

/**
 * The session storage this directory selects, as a session started here would open it: the default database, a JSONL
 * directory, a SQLite file or an adapter. A shared PostgreSQL database is refused, and so is
 * in-memory storage, which keeps nothing. Undefined target for an export when nothing has been stored yet, so an
 * export creates no database.
 */
async function sessionTransfer(
	options: StorageCommandOptions,
	command: "export" | "import",
	named: StorageSelection | undefined,
): Promise<Transfer<SessionStore | undefined>> {
	if (named !== undefined) {
		if (named.kind !== "sqlite" && named.kind !== "adapter")
			return {
				refused: `${APP_NAME} storage ${command} needs stored sessions, but ${describeStorageSelection(named)} keeps nothing.`,
			};
		if (command === "export" && named.kind === "sqlite" && !existsSync(named.path)) return { target: undefined };
		return {
			target: await new StorageProvider().openSessionStore(named, {
				agentDir: options.agentDir,
				domain: "sessions",
			}),
		};
	}
	const settings = SettingsManager.create(options.cwd, options.agentDir, {
		projectTrusted: projectTrust(options.cwd, options.agentDir),
	}).getSettings();
	const storageOptions = { agentDir: options.agentDir, settings };
	const selection = selectSessionStorageWithSettings(options.cwd, storageOptions);
	if (!("load" in selection)) {
		if (selection.kind === "memory" || (selection.kind === "sqlite" && selection.path === ":memory:"))
			return {
				refused: `${APP_NAME} storage ${command} needs stored sessions, but sessions here use ${describeStorageSelection(selection)}, which keeps nothing.`,
			};
		if (selection.kind === "adapter" && selection.module === POSTGRES_ADAPTER_PACKAGE)
			return {
				refused: `${APP_NAME} storage ${command} works with local session storage, but sessions here use ${describeStorageSelection(selection)}. A shared database already holds the sessions of every machine joined to it, so there is nothing to export or import; use its own backups, or name it with --storage or --storage-file to copy sessions out of it or into it.`,
			};
		if (command === "export") {
			const stored =
				selection.kind === "jsonl"
					? existsSync(selection.dir)
					: selection.kind !== "sqlite" ||
						existsSync(resolve(options.cwd, selection.path)) ||
						existsSync(join(options.agentDir, "sessions"));
			if (!stored) return { target: undefined };
		}
	}
	return { target: await resolveSessionStore(options.cwd, storageOptions) };
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

async function exportSessionFiles(
	command: Extract<StorageCommand, { kind: "export" }>,
	options: StorageCommandOptions,
	log: (line: string) => void,
): Promise<number> {
	const directory = resolve(options.cwd, command.directory);
	const named = namedSelection(command, options.cwd);
	const sessions = await sessionTransfer(options, "export", named);
	try {
		if ("refused" in sessions) throw new StorageCommandError(sessions.refused);
		const target = sessionsTransferDirectory(directory);
		const report =
			sessions.target === undefined
				? { written: [], unchanged: [] }
				: await exportSessions(sessions.target, target, {
						...(command.limit === undefined ? {} : { limit: command.limit }),
						...(command.since === undefined ? {} : { since: command.since }),
					});
		const total = report.written.length + report.unchanged.length;
		log(
			`Exported ${plural(total, "session")} to ${target} (${report.written.length} written, ${report.unchanged.length} unchanged).`,
		);
		return 0;
	} finally {
		await sessionStore(sessions)?.close();
	}
}

function describeIds(ids: TransferredIds): string {
	return ids.sessions.length === 0
		? "nothing"
		: `${ids.sessions.length === 1 ? "session" : "sessions"} ${ids.sessions.join(", ")}`;
}

async function importSessionFiles(
	command: Extract<StorageCommand, { kind: "import" }>,
	options: StorageCommandOptions,
	log: (line: string) => void,
	error: (line: string) => void,
): Promise<number> {
	const directory = resolve(options.cwd, command.directory);
	if (!existsSync(directory)) throw new StorageCommandError(`${directory}: no such directory.`);
	const named = namedSelection(command, options.cwd);
	const sessions = await sessionTransfer(options, "import", named);
	try {
		if ("refused" in sessions) throw new StorageCommandError(sessions.refused);
		const target = sessions.target;
		if (target === undefined) throw new Error("Session storage to import into was not opened.");
		let report: Awaited<ReturnType<typeof importStorage>>;
		try {
			report = await importStorage(directory, { sessions: target });
		} catch (caught) {
			if (isStorageImportIncompleteError(caught)) {
				error(caught.message);
				error(`Imported before the failure: ${describeIds(caught.written)}.`);
				error(`Not imported: ${describeIds(caught.notWritten)}.`);
				error("Run the same import again to finish: it imports only what is missing.");
				return 1;
			}
			if (isStorageTransferError(caught)) {
				error(caught.message);
				error("Nothing was imported.");
				return 1;
			}
			throw caught;
		}
		const { added, updated, unchanged, repaired } = report.sessions;
		const repairSummary = describeSessionParentRepairs(repaired ?? []);
		if (repairSummary !== undefined) log(repairSummary);
		log(
			`Imported ${plural(added.length + updated.length + unchanged.length, "session")} from ${sessionsTransferDirectory(directory)} (${added.length} added, ${updated.length} updated, ${unchanged.length} already up to date).`,
		);
		return 0;
	} finally {
		await sessionStore(sessions)?.close();
	}
}

/** The session store `atomic storage index` indexes, or why there is nothing to index. */
async function storeToIndex(
	options: StorageCommandOptions,
	named: StorageSelection | undefined,
): Promise<{ readonly store: SessionStore } | { readonly nothing: string }> {
	if (named !== undefined) {
		if (named.kind !== "sqlite" && named.kind !== "adapter")
			return { nothing: `${describeStorageSelection(named)} keeps no sessions, so there is nothing to index.` };
		if (named.kind === "sqlite" && !existsSync(named.path))
			return { nothing: `${named.path} does not exist yet, so there is nothing to index.` };
		return {
			store: await new StorageProvider().openSessionStore(named, { agentDir: options.agentDir, domain: "sessions" }),
		};
	}
	const settings = SettingsManager.create(options.cwd, options.agentDir, {
		projectTrusted: projectTrust(options.cwd, options.agentDir),
	}).getSettings();
	const storageOptions = { agentDir: options.agentDir, settings };
	const selection = selectSessionStorageWithSettings(options.cwd, storageOptions);
	if (!("load" in selection)) {
		if (
			selection.kind === "memory" ||
			selection.kind === "jsonl" ||
			(selection.kind === "sqlite" && selection.path === ":memory:")
		)
			return {
				nothing: `Sessions here use ${describeStorageSelection(selection)}, which keeps no search index: history searches read every entry.`,
			};
		if (selection.kind === "sqlite" && !existsSync(resolve(options.cwd, selection.path)))
			return { nothing: "No sessions are stored here yet, so there is nothing to index." };
	}
	return { store: await resolveSessionStore(options.cwd, storageOptions) };
}

const countFormat = new Intl.NumberFormat("en-US");

function coveragePercent(summary: SessionSearchIndexSummary): number {
	return summary.entries === 0 ? 100 : Math.floor((summary.indexedEntries / summary.entries) * 1000) / 10;
}

function coverageLine(summary: SessionSearchIndexSummary): string {
	return `Search index: ${countFormat.format(summary.completeSessions)} of ${countFormat.format(summary.sessions)} sessions complete, ${countFormat.format(summary.indexedEntries)} of ${countFormat.format(summary.entries)} entries indexed (${coveragePercent(summary)}%).`;
}

/** The coverage as `--json` prints it. */
function coverageJson(summary: SessionSearchIndexSummary) {
	return {
		sessions: summary.sessions,
		completeSessions: summary.completeSessions,
		entries: summary.entries,
		indexedEntries: summary.indexedEntries,
		percent: coveragePercent(summary),
	};
}

/** How often `atomic storage index` reports its progress. */
const INDEX_PROGRESS_MS = 10_000;

/**
 * `atomic storage index`: indexes every session the history search index does not cover through its last entry, most
 * recently modified first. Ctrl+C stops it after the write in progress; what it wrote stays. `atomic storage index
 * status` shows the coverage and whether a running Atomic session is indexing the rest.
 */
async function indexHistory(
	command: Extract<StorageCommand, { kind: "index" }>,
	options: StorageCommandOptions,
	log: (line: string) => void,
	error: (line: string) => void,
): Promise<number> {
	const opened = await storeToIndex(options, namedSelection(command, options.cwd));
	if ("nothing" in opened) {
		log(command.json ? JSON.stringify({ index: false, reason: opened.nothing }) : opened.nothing);
		return 0;
	}
	const { store } = opened;
	const controller = new AbortController();
	const stop = () => controller.abort(new Error("Stopped"));
	// The threads that read, render and write the index do not keep the process alive by themselves: this does, until
	// the command ends.
	const keepAlive = setInterval(() => {}, 60_000);
	try {
		const index = store.searchIndex;
		if (index?.backlog === undefined || index.summary === undefined) {
			const reason = `${store.descriptor.location} keeps no search index: history searches read every entry.`;
			log(command.json ? JSON.stringify({ index: false, reason }) : reason);
			return 0;
		}
		const [{ historyBackfillState, indexStoreHistory }, { HISTORY_TEXT_FORMAT }] = await Promise.all([
			import("../core/tools/history-indexer.js"),
			import("../core/tools/history-session.js"),
		]);
		if (command.action === "status") {
			const summary = await index.summary(HISTORY_TEXT_FORMAT);
			const backfill = await historyBackfillState(store);
			if (command.json) {
				log(JSON.stringify({ index: true, ...coverageJson(summary), backgroundIndexing: backfill }));
				return 0;
			}
			log(coverageLine(summary));
			if (backfill === "running") log("Background indexing: an Atomic session is indexing the rest now.");
			else if (backfill === "paused")
				log(
					"Background indexing: paused while the Atomic session that does it is busy saving entries; it goes on when that session has a second without saves.",
				);
			else if (summary.completeSessions < summary.sessions)
				log(`Background indexing: not running. Run \`${APP_NAME} storage index\` to index the rest now.`);
			return 0;
		}
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
		let sessions = 0;
		let entries = 0;
		const failed: string[] = [];
		let reported = performance.now();
		// Progress after each write, not each session, so a long session reports as it goes.
		const report = () => {
			if (performance.now() - reported < INDEX_PROGRESS_MS) return;
			reported = performance.now();
			error(`Indexed ${countFormat.format(entries)} entries in ${plural(sessions, "session")} so far.`);
		};
		error("Indexing the sessions modified most recently first. Ctrl+C stops it; the next run goes on from there.");
		const result = await indexStoreHistory(store, {
			signal: controller.signal,
			afterWrite: (written) => {
				entries += written;
				report();
			},
			onSession: (ended) => {
				sessions++;
				if (ended.outcome === "failed") {
					failed.push(ended.sessionId);
					error(
						`Session ${ended.sessionId} could not be indexed: ${errorText(ended.error ?? new Error("unknown error"))}`,
					);
				}
				report();
			},
		});
		const after = await index.summary(HISTORY_TEXT_FORMAT);
		if (command.json)
			log(
				JSON.stringify({
					index: true,
					indexedSessions: result.sessions,
					indexedEntries: result.addedEntries,
					stopped: result.stopped,
					failedSessions: failed,
					coverage: coverageJson(after),
				}),
			);
		else {
			log(
				result.stopped
					? `Stopped after indexing ${countFormat.format(result.addedEntries)} entries in ${plural(result.sessions, "session")}. Run it again to go on.`
					: `Indexed ${countFormat.format(result.addedEntries)} entries in ${plural(result.sessions, "session")}.`,
			);
			log(coverageLine(after));
		}
		if (result.stopped) return 130;
		return failed.length > 0 ? 1 : 0;
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
		try {
			await store.close();
		} finally {
			// Held through the close, so a close that fails still reports its failure and sets the exit code.
			clearInterval(keepAlive);
		}
	}
}

function sessionStore(transfer: Transfer<SessionStore | undefined> | undefined): SessionStore | undefined {
	return transfer !== undefined && "target" in transfer ? transfer.target : undefined;
}
