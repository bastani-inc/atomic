import { TeamProfileConfigError } from "./errors.js";

/**
 * What refuses libSQL now that its support is removed (0.10.11).
 *
 * This is a module no earlier release has. A process of an earlier release that an in-place update caught keeps the
 * copies of `selection.js`, `team.js` and the rest it loaded, and can load this build's modules later: a named import
 * of a name those copies lack would fail to link, so the modules that refuse libSQL take it from here.
 */

/** The removed libSQL adapter package, which a settings file, variable or SDK selection may still name. */
export const REMOVED_LIBSQL_ADAPTER = "@bastani/atomic-storage-libsql";
/** The variables of the removed `ATOMIC_PROFILE=ci` team profile, which selected a libSQL database. */
export const REMOVED_TEAM_VARIABLES: readonly string[] = [
	"ATOMIC_PROFILE",
	"ATOMIC_TEAM_URL",
	"ATOMIC_TEAM_TOKEN",
	"ATOMIC_TEAM_TOKEN_FILE",
	"ATOMIC_TEAM_PREFIX",
];
/** Where the docs say how to move sessions off libSQL. */
export const LIBSQL_MIGRATION_DOCS_URL = "https://docs.bastani.ai/storage#moving-off-libsql";
/** What every refusal of a libSQL selection, URL or team variable says after its own first sentence. */
export const LIBSQL_REMOVED_HINT = `libSQL support (Turso, sqld and libSQL file: databases) was removed in Atomic 0.10.11. To keep your sessions, export them with Atomic 0.10.11-alpha.2, which reads every libSQL database (npx -y @bastani/atomic@0.10.11-alpha.2 storage export <dir> --storage-file <old-storage.json>), then import them into SQLite or PostgreSQL with this release (atomic storage import <dir>). See ${LIBSQL_MIGRATION_DOCS_URL}`;

/** Whether a database URL is one only the removed libSQL adapter opened. */
export function isLibsqlUrl(url: string): boolean {
	return /^(libsql|https?|wss?):\/\//.test(url) || url.startsWith("file:");
}

/**
 * Refuse the variables of the removed `ATOMIC_PROFILE=ci` team profile, all named at once, so a CI job that still sets
 * them fails before any store opens instead of silently using another one.
 */
export function rejectRemovedTeamProfile(env: NodeJS.ProcessEnv = process.env): void {
	const set = REMOVED_TEAM_VARIABLES.filter((name) => (env[name] ?? "").length > 0);
	if (set.length === 0) return;
	throw new TeamProfileConfigError("libsql-removed", {
		source: "env",
		field: set.join(", "),
		hint: `${set.join(", ")} ${set.length === 1 ? "is" : "are"} set, but the ATOMIC_PROFILE=ci team profile they select was removed with libSQL support. Unset ${set.length === 1 ? "it" : "them"} and select a PostgreSQL database instead: run atomic storage join postgres://… or set ATOMIC_STORAGE. ${LIBSQL_REMOVED_HINT}`,
	});
}
