/**
 * The cache contract for runners: the package stores a repository's lockfiles name, any extra store
 * paths its `resume.cache` setting declares, plus Atomic's extension transpile cache, each
 * with an `actions/cache`-style key, a restore prefix and the paths to save. Atomic never uploads or downloads caches;
 * a runner's cache action does, and only a trusted job saves.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, parse, posix, relative, resolve, sep } from "node:path";
import { getAgentDir, getExtensionTranspileCacheDir, getProjectBlueprintPath, VERSION } from "../../../config.js";
import { SettingsManager } from "../../settings-manager.ts";
import { computeEnvironmentHash, sha256Hex } from "../env-hash.ts";
import { canonicalizeWorktreePath } from "../paths.ts";
import { detectPackageManagerStores } from "./cache-stores.ts";
import { blueprintPlatformOf, parseBlueprint } from "./schema.ts";

/** Bumped when the key derivation changes, so no runner restores an entry keyed the old way. */
const KEY_VERSION = "v1";

export type BlueprintCacheName = "stores" | "atomic";

export interface BlueprintCacheKeyEntry {
	readonly name: BlueprintCacheName;
	/** The exact key to save under and restore first, such as `atomic-stores-v1-linux-x64-<hex16>`. */
	readonly key: string;
	/** The prefix to restore the newest older entry by, such as `atomic-stores-v1-linux-x64-`. */
	readonly restorePrefix: string;
	/** Absolute paths, detected stores first, then `resume.cache` paths in declaration order. */
	readonly paths: readonly string[];
}

export interface BlueprintCacheKeys {
	/** `stores` appears when it keeps a path; `atomic` always. */
	readonly entries: readonly BlueprintCacheKeyEntry[];
	/** Why a path, a `resume.cache` entry or an entry was left out. */
	readonly warnings: readonly string[];
}

export interface BlueprintCacheKeyOptions {
	/** The platform the keys and the detected store locations name. Default: this process's. */
	readonly platform?: NodeJS.Platform;
	/** The architecture the keys name. Default: this process's. */
	readonly arch?: string;
	/** What `~` expands to and where default store locations are. Default: the user's home directory. */
	readonly home?: string;
	/** The environment whose variables move package-manager stores, such as `CARGO_HOME`. Default: this process's. */
	readonly env?: Readonly<Record<string, string | undefined>>;
	/** The agent directory whose settings and transpile cache are used. Default: the one in effect. */
	readonly agentDir?: string;
}

/** One path of a `resume.cache` entry, as written. Paths are resolved and checked when the cache keys are computed. */
interface CacheSetting {
	readonly path: string;
	/** Root-relative files whose content keys the path; undefined keys it by the environment hash inputs. */
	readonly keyFiles: readonly string[] | undefined;
}

/** One path of the `stores` entry and what keys it. */
interface CacheMember {
	readonly path: string;
	/** What the key digests besides the key files: how the path was declared or detected. */
	readonly declaration: readonly (string | null | readonly string[])[];
	readonly keyFiles: readonly string[] | undefined;
}

/**
 * Credential locations under the home directory. A path that is one of them, inside one, or contains one is omitted,
 * so `~/.cargo/registry` is kept and `~/.cargo` is not.
 */
const HOME_CREDENTIAL_PATHS: readonly string[] = [
	".aws",
	".azure",
	".cargo/credentials",
	".cargo/credentials.toml",
	".config/gcloud",
	".config/gh",
	".docker/config.json",
	".gem/credentials",
	".git-credentials",
	".gnupg",
	".gradle/gradle.properties",
	".kube",
	".m2/settings.xml",
	".netrc",
	".npmrc",
	".pypirc",
	".ssh",
	".terraform.d/credentials.tfrc.json",
	".yarnrc.yml",
];

const SECRET_BASENAMES = new Set([
	".env",
	".env.local",
	".env.development",
	".env.development.local",
	".env.production",
	".env.production.local",
	".env.test",
	".env.test.local",
	".git-credentials",
	".netrc",
	"_netrc",
	".npmrc",
	".pypirc",
	".dockercfg",
	"id_rsa",
	"id_ed25519",
	"id_ecdsa",
	"id_dsa",
	"credentials.json",
	"application_default_credentials.json",
]);

const SECRET_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx"];

const SECRET_PATH_PATTERNS: readonly RegExp[] = [
	/(?:^|\/)\.env(?:\.[^/]+)?$/u,
	/(?:^|\/)\.aws\/credentials$/u,
	/(?:^|\/)\.ssh\/id_[^/]+$/u,
	/(?:^|\/)\.docker\/config\.json$/u,
	/(?:^|\/)\.kube\/config$/u,
	/(?:^|\/)service[-_]?account[^/]*\.json$/iu,
];

function isDefaultSecretPath(relPath: string): boolean {
	const normalized = relPath.replaceAll("\\", "/").replace(/^\.\//u, "");
	const lower = normalized.toLowerCase();
	const lastSlash = lower.lastIndexOf("/");
	const base = lastSlash >= 0 ? lower.slice(lastSlash + 1) : lower;
	if (SECRET_BASENAMES.has(base)) return true;
	for (const suffix of SECRET_SUFFIXES) {
		if (base.endsWith(suffix)) return true;
	}
	for (const pattern of SECRET_PATH_PATTERNS) {
		if (pattern.test(normalized)) return true;
	}
	return false;
}

/**
 * The cache keys and paths of the repository at `root` (its top level). A pure function of the inputs: the lockfiles
 * at the root and the package-manager stores they name, the `resume.cache` setting, the root blueprint's content, the
 * files that key each entry, the Atomic version, `platform` and `arch`. Paths that could carry secrets or store paths
 * inside the worktree are omitted with a warning; an invalid `resume.cache` entry only warns.
 */
export async function blueprintCacheKeys(
	root: string,
	options: BlueprintCacheKeyOptions = {},
): Promise<BlueprintCacheKeys> {
	const os = blueprintPlatformOf(options.platform ?? process.platform);
	const arch = options.arch ?? process.arch;
	const home = resolve(options.home ?? homedir());
	const agentDir = resolve(options.agentDir ?? getAgentDir());
	const warnings: string[] = [];
	const blueprint = await blueprintDigest(root, warnings);
	const detected = await detectPackageManagerStores(root, { os, home, env: options.env ?? process.env });
	const settings = settingsCache(root, agentDir, warnings);

	const stores: CacheMember[] = [];
	const addStore = (declared: string, member: Omit<CacheMember, "path">) => {
		const refusal = refuseStore(declared, root, home, agentDir);
		const path = storePath(declared, home);
		if (refusal !== undefined) warnings.push(`cache path '${declared}' is omitted: ${refusal}`);
		else stores.push({ ...member, path });
	};
	for (const { manager, keyFiles, paths } of detected) {
		for (const path of paths) addStore(path, { declaration: ["detected", manager], keyFiles });
	}
	for (const setting of settings) {
		const member = {
			declaration: [setting.path, "store", setting.keyFiles ?? null] as const,
			keyFiles: setting.keyFiles,
		};
		addStore(setting.path, member);
	}

	const entries: BlueprintCacheKeyEntry[] = [];
	const inputs = new InputDigests(root);
	const prefix = (name: BlueprintCacheName) => `atomic-${name}-${KEY_VERSION}-${os}-${arch}-`;
	if (stores.length > 0) {
		const restorePrefix = prefix("stores");
		const key = `${restorePrefix}${await membersDigest(blueprint, stores, inputs)}`;
		const paths = [...new Set(stores.map((member) => member.path))];
		entries.push({ name: "stores", key, restorePrefix, paths });
	}
	const transpileCache = getExtensionTranspileCacheDir(agentDir);
	entries.push({
		name: "atomic",
		key: `${prefix("atomic")}${hex16(`atomic\n${VERSION}\n${basename(transpileCache)}`)}`,
		restorePrefix: prefix("atomic"),
		paths: [transpileCache],
	});
	return { entries, warnings };
}

/**
 * A digest of the root blueprint's content, `absent` when there is none. A blueprint that still has the `cache:` key
 * Atomic once read earns the parser's hint to move it to `resume.cache`.
 */
async function blueprintDigest(root: string, warnings: string[]): Promise<string> {
	const path = getProjectBlueprintPath(root);
	let source: string;
	try {
		source = await readFile(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return "absent";
		throw error;
	}
	try {
		for (const warning of parseBlueprint(source, { path, scope: "repository" }).warnings) {
			if (warning.code === "cache-ignored") warnings.push(warning.message);
		}
	} catch {
		// An invalid blueprint fails its build, which reports it; its content still keys the entries.
	}
	return sha256Hex(source);
}

/** The `resume.cache` setting, project over global, with each file that could not be read named in `warnings`. */
function settingsCache(root: string, agentDir: string, warnings: string[]): readonly CacheSetting[] {
	const settings = SettingsManager.create(root, agentDir);
	for (const { path, error, invalidKey } of settings.drainErrors()) {
		if (path === undefined) continue;
		if (invalidKey === undefined)
			warnings.push(`${path} could not be read, so its resume.cache is ignored: ${error.message}`);
		else if (invalidKey === "resume") warnings.push(`${path}: ${error.message}`);
	}
	return readCacheSetting(settings.getSettings().resume?.cache, warnings);
}

/** A path whose text a cache path or key file may not contain: control characters such as a newline. */
const CONTROL_CHARACTER = /\p{Cc}/u;
/**
 * Characters a cache action reads as a glob or an exclusion (`!`), which could match paths the credential checks never
 * saw, such as `~/.ss[h]`. A cache path is a plain path.
 */
const GLOB_CHARACTER = /[*?[\]{}]|^\s*!/u;

const KEY_FILES_RULE = "'keyFiles' must be a list of files relative to the repository root, without '..'";

/**
 * Reads `resume.cache` leniently: an invalid entry or path, or a value that is not a list, is left out with a warning
 * and never fails the command, so a cache never depends on it.
 */
function readCacheSetting(value: unknown, warnings: string[]): CacheSetting[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) {
		warnings.push("resume.cache must be a list of { paths, keyFiles } entries; ignored");
		return [];
	}
	const settings: CacheSetting[] = [];
	for (const [index, item] of value.entries()) {
		const name = `resume.cache[${index}]`;
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			warnings.push(`${name}: an entry must be a { paths, keyFiles } object; entry ignored`);
			continue;
		}
		const { paths, kind, keyFiles } = item as { paths?: unknown; kind?: unknown; keyFiles?: unknown };
		if (kind === "build") {
			warnings.push(
				`${name}: 'kind: "build"' was removed in 0.11.0; worktree snapshots keep build output now (see "atomic snapshots"), so only 'store' entries remain; entry ignored`,
			);
			continue;
		}
		if (kind !== undefined && kind !== null && kind !== "store") {
			warnings.push(`${name}: 'kind' must be 'store'; entry ignored`);
			continue;
		}
		if (!Array.isArray(paths)) {
			warnings.push(`${name}: 'paths' must be a list of paths; entry ignored`);
			continue;
		}
		let files: string[] | undefined;
		if (keyFiles !== undefined && keyFiles !== null) {
			if (!Array.isArray(keyFiles) || keyFiles.length === 0 || !keyFiles.every(isRelativeFile)) {
				warnings.push(`${name}: ${KEY_FILES_RULE}; entry ignored`);
				continue;
			}
			files = keyFiles.map((file) => file.replaceAll("\\", "/"));
		}
		for (const [position, path] of paths.entries()) {
			if (typeof path !== "string" || path.trim() === "" || CONTROL_CHARACTER.test(path)) {
				warnings.push(`${name}.paths[${position}]: a path must be a non-empty single-line string; ignored`);
			} else if (GLOB_CHARACTER.test(path)) {
				warnings.push(
					`${name}.paths[${position}]: '${path}' must be a plain path, without glob characters or a leading '!'; ignored`,
				);
			} else {
				settings.push({ path: path.trim(), keyFiles: files });
			}
		}
	}
	return settings;
}

function isRelativeFile(value: unknown): value is string {
	if (typeof value !== "string" || value === "" || CONTROL_CHARACTER.test(value)) return false;
	const normalized = value.replaceAll("\\", "/");
	return !posix.isAbsolute(normalized) && !/^[A-Za-z]:/.test(value) && !normalized.split("/").includes("..");
}

export type BlueprintCacheKeyFormat = "text" | "json" | "github-output";

/**
 * `keys` printed as `format`. `github-output` writes `<name>-key`, `<name>-restore-prefix` and `<name>-paths` lines
 * for `$GITHUB_OUTPUT`, several paths in a heredoc whose delimiter is derived from them. Warnings are not included.
 */
export function formatBlueprintCacheKeys(keys: BlueprintCacheKeys, format: BlueprintCacheKeyFormat): string {
	if (format === "json") return `${JSON.stringify(keys, null, 2)}\n`;
	const lines: string[] = [];
	for (const entry of keys.entries) {
		if (format === "text") {
			lines.push(entry.name, `  key:            ${entry.key}`, `  restore prefix: ${entry.restorePrefix}`);
			for (const [index, path] of entry.paths.entries())
				lines.push(`  ${index === 0 ? "paths:" : "      "}          ${path}`);
			continue;
		}
		lines.push(`${entry.name}-key=${entry.key}`, `${entry.name}-restore-prefix=${entry.restorePrefix}`);
		if (entry.paths.length === 1) {
			lines.push(`${entry.name}-paths=${entry.paths[0]}`);
		} else {
			const delimiter = `ATOMIC_${hex16(entry.paths.join("\n"))}`;
			lines.push(`${entry.name}-paths<<${delimiter}`, ...entry.paths, delimiter);
		}
	}
	return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

function hex16(text: string): string {
	return sha256Hex(text).slice(0, 16);
}

/** The digests that key entries, read once each. */
class InputDigests {
	#environment: Promise<string> | undefined;
	readonly root: string;
	constructor(root: string) {
		this.root = root;
	}

	/** The paths and contents of `files` (absent files named as such). */
	async files(files: readonly string[]): Promise<string> {
		const hash = createHash("sha256");
		for (const file of files) {
			try {
				hash.update(`${file}\0${sha256Hex(await readFile(join(this.root, file)))}\n`);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EISDIR") throw error;
				hash.update(`${file}\0absent\n`);
			}
		}
		return `files:${hash.digest("hex")}`;
	}

	/** A setting's key files, else the environment hash, which covers every lockfile and toolchain file. */
	async of(member: CacheMember): Promise<string> {
		if (member.keyFiles !== undefined) return this.files(member.keyFiles);
		this.#environment ??= computeEnvironmentHash(this.root);
		return `env:${await this.#environment}`;
	}
}

/** A digest of the root blueprint, the members as declared or detected, and each member's key inputs. */
async function membersDigest(
	blueprint: string,
	members: readonly CacheMember[],
	inputs: InputDigests,
): Promise<string> {
	const lines = [`atomic-cache-${KEY_VERSION}`, `blueprint:${blueprint}`];
	for (const member of members) lines.push(JSON.stringify(member.declaration), await inputs.of(member));
	return hex16(lines.join("\n"));
}

function expandsHome(path: string): boolean {
	return path === "~" || path.startsWith("~/") || path.startsWith("~\\");
}

function storePath(path: string, home: string): string {
	return expandsHome(path) ? resolve(home, path.slice(2)) : resolve(path);
}

/** `child` is `parent` or below it. */
function within(parent: string, child: string): boolean {
	const path = relative(parent, child);
	return path === "" || !escapes(path);
}

/** `path`, relative, leaves its base: `..` or `../…`, not a child named like `..keys`; or it is absolute (another drive). */
function escapes(path: string): boolean {
	return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
}

/**
 * `path` as the credential checks compare it: every symbolic link in its existing part resolved, then lower-cased, so
 * `~/.SSH` on a case-insensitive filesystem and a link to `~/.ssh` both compare equal to `~/.ssh`.
 */
function comparable(path: string): string {
	return canonicalizeWorktreePath(path).toLowerCase();
}

/** Why the store path `declared` is refused, if it is. */
function refuseStore(declared: string, root: string, home: string, agentDir: string): string | undefined {
	if (CONTROL_CHARACTER.test(declared) || GLOB_CHARACTER.test(declared)) {
		return "a cache path must be a plain single-line path, without glob characters or a leading '!'";
	}
	if (!expandsHome(declared) && !isAbsolute(declared)) {
		return "a store path must be outside the worktree (absolute or under ~)";
	}
	const path = storePath(declared, home);
	if (within(path, root) || within(root, path)) return "a store path must be outside the worktree";
	const credentials = [...HOME_CREDENTIAL_PATHS.map((entry) => join(home, entry)), join(agentDir, "auth.json")];
	let candidates: string[];
	let locations: string[];
	try {
		candidates = [path.toLowerCase(), comparable(path)];
		locations = credentials.flatMap((credential) => [credential.toLowerCase(), comparable(credential)]);
	} catch {
		return "it cannot be resolved to check it for credentials";
	}
	const denied = candidates.some((candidate) => {
		const fromFilesystemRoot = candidate.slice(parse(candidate).root.length).split(sep).join("/");
		return fromFilesystemRoot !== "" && isDefaultSecretPath(fromFilesystemRoot);
	});
	if (
		denied ||
		candidates.some((candidate) =>
			locations.some((credential) => within(credential, candidate) || within(candidate, credential)),
		)
	) {
		return "it is, holds or is inside a location that keeps credentials";
	}
	return undefined;
}
