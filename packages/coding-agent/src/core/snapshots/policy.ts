/**
 * Path policy, secret deny list, `.git/config` credential stripping, cross-OS filename
 * checks, and cap-provenance message formatting for blockdiff worktree snapshots.
 */

import { formatSnapshotSettingSource, type SnapshotSettingLayer } from "../snapshot-storage/index.js";

/** Default secret deny rules: excluded paths are never captured and never reported as `omitted`. */
const DEFAULT_SECRET_BASENAMES = new Set([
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

const DEFAULT_SECRET_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx"];

const DEFAULT_SECRET_PATH_PATTERNS: readonly RegExp[] = [
	/(?:^|\/)\.env(?:\.[^/]+)?$/u,
	/(?:^|\/)\.aws\/credentials$/u,
	/(?:^|\/)\.ssh\/id_[^/]+$/u,
	/(?:^|\/)\.docker\/config\.json$/u,
	/(?:^|\/)\.kube\/config$/u,
	/(?:^|\/)service[-_]?account[^/]*\.json$/iu,
];

const WINDOWS_RESERVED_BASENAMES = new Set([
	"con",
	"prn",
	"aux",
	"nul",
	"com1",
	"com2",
	"com3",
	"com4",
	"com5",
	"com6",
	"com7",
	"com8",
	"com9",
	"lpt1",
	"lpt2",
	"lpt3",
	"lpt4",
	"lpt5",
	"lpt6",
	"lpt7",
	"lpt8",
	"lpt9",
]);

const WINDOWS_INVALID_CHARS = /[<>:"|?*\x00-\x1f]/u;

export function toPosixRelPath(relPath: string): string {
	return relPath.replaceAll("\\", "/").replace(/^\.\//u, "");
}

/** Validates that a repo-relative path cannot escape the repository root or enter `.git`. */
export function isSafeRepoRelPath(relPath: string): boolean {
	if (relPath.length === 0 || relPath.startsWith("/") || relPath.endsWith("/") || relPath.includes("\0")) {
		return false;
	}
	if (relPath.includes("\\")) return false;
	const segments = relPath.split("/");
	if (segments[0] === ".git") return false;
	for (const seg of segments) {
		if (seg.length === 0 || seg === "." || seg === "..") return false;
	}
	return true;
}

/** Converts a simple glob (`*`, `**`, `?`) into a RegExp over POSIX relative paths. */
export function compileGlob(pattern: string): RegExp {
	const normalized = toPosixRelPath(pattern.trim()).replace(/\/+$/u, "");
	let re = "^";
	let i = 0;
	while (i < normalized.length) {
		const ch = normalized[i]!;
		if (ch === "*" && normalized[i + 1] === "*") {
			if (normalized[i + 2] === "/") {
				re += "(?:.*/)?";
				i += 3;
			} else {
				re += ".*";
				i += 2;
			}
			continue;
		}
		if (ch === "*") {
			re += "[^/]*";
			i += 1;
			continue;
		}
		if (ch === "?") {
			re += "[^/]";
			i += 1;
			continue;
		}
		if ("\\^$.|+()[]{}".includes(ch)) {
			re += `\\${ch}`;
		} else {
			re += ch;
		}
		i += 1;
	}
	re += "(?:/.*)?$";
	return new RegExp(re, "u");
}

export interface CompiledSnapshotPathPolicy {
	isExcluded(relPath: string): boolean;
}

export function compileSnapshotPathPolicy(excludePatterns: readonly string[]): CompiledSnapshotPathPolicy {
	const compiledExcludes = excludePatterns
		.map((p) => p.trim())
		.filter((p) => p.length > 0)
		.map(compileGlob);

	return {
		isExcluded(rawRelPath: string): boolean {
			const relPath = toPosixRelPath(rawRelPath);
			if (!isSafeRepoRelPath(relPath)) return true;
			const slash = relPath.lastIndexOf("/");
			const base = slash >= 0 ? relPath.slice(slash + 1) : relPath;
			const lowerBase = base.toLowerCase();

			// Keep template files such as `.env.example` / `.env.sample` / `.env.template`.
			const isEnvExample = /^\.env\.(?:example|sample|template|dist)$/u.test(lowerBase);
			if (!isEnvExample) {
				if (DEFAULT_SECRET_BASENAMES.has(lowerBase)) return true;
				for (const suffix of DEFAULT_SECRET_SUFFIXES) {
					if (lowerBase.endsWith(suffix)) return true;
				}
				for (const pattern of DEFAULT_SECRET_PATH_PATTERNS) {
					if (pattern.test(relPath)) return true;
				}
			}

			for (const re of compiledExcludes) {
				if (re.test(relPath)) return true;
			}
			return false;
		},
	};
}

/**
 * Strips credentials (`user:pass@`, query tokens) from a Git remote URL so no host-injected
 * token or basic-auth secret ever enters a snapshot manifest or session pointer.
 */
export function sanitizeRemoteUrl(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	if (!trimmed) return trimmed;
	try {
		const parsed = new URL(trimmed);
		parsed.username = "";
		parsed.password = "";
		for (const key of [...parsed.searchParams.keys()]) {
			const lower = key.toLowerCase();
			if (
				lower.includes("token") ||
				lower.includes("sig") ||
				lower.includes("secret") ||
				lower.includes("key") ||
				lower.includes("auth") ||
				lower.includes("password")
			) {
				parsed.searchParams.delete(key);
			}
		}
		return parsed.toString().replace(/\/$/u, "");
	} catch {
		// SCP-like syntax such as `git@github.com:org/repo.git` or `user:pass@host:repo.git`
		const colonAt = trimmed.match(/^([^/:@]+):([^/@]+)@(.+)$/u);
		if (colonAt) {
			return `${colonAt[1]}@${colonAt[3]}`;
		}
		return trimmed;
	}
}

/** Returns a reason string if `relPath` cannot be materialized on Windows, or undefined if valid. */
export function windowsPathIncompatibility(relPath: string): string | undefined {
	for (const seg of relPath.split("/")) {
		if (WINDOWS_INVALID_CHARS.test(seg)) {
			return "windows-invalid-name";
		}
		if (seg.endsWith(".") || seg.endsWith(" ")) {
			return "windows-trailing-dot-or-space";
		}
		const dot = seg.indexOf(".");
		const stem = (dot >= 0 ? seg.slice(0, dot) : seg).toLowerCase();
		if (WINDOWS_RESERVED_BASENAMES.has(stem)) {
			return "windows-reserved-name";
		}
	}
	return undefined;
}

/** Detects paths that collide on case-insensitive filesystems (Windows / macOS). */
export function findCaseInsensitiveCollisions(paths: readonly string[]): Set<string> {
	const byLower = new Map<string, string[]>();
	for (const p of paths) {
		const key = p.toLowerCase();
		const list = byLower.get(key);
		if (list) list.push(p);
		else byLower.set(key, [p]);
	}
	const colliding = new Set<string>();
	for (const group of byLower.values()) {
		if (group.length > 1) {
			for (const p of group) colliding.add(p);
		}
	}
	return colliding;
}

export function formatMiB(bytes: number): string {
	if (bytes >= 1024 * 1024) {
		const mib = bytes / (1024 * 1024);
		return Number.isInteger(mib) ? `${mib} MiB` : `${mib.toFixed(1)} MiB`;
	}
	if (bytes >= 1024) {
		return `${(bytes / 1024).toFixed(1)} KiB`;
	}
	return `${bytes} B`;
}

/** Formats a concise <= 64-char omission reason that names the cap and the layer that set it. */
export function formatCapOmissionReason(
	field: "maxFileBytes" | "maxSnapshotBytes",
	capBytes: number,
	source: SnapshotSettingLayer,
): string {
	const layerLabel = formatSnapshotSettingSource(source)
		.replace(/\s*\([^)]*\)/gu, "")
		.trim();
	const raw = `${field} ${formatMiB(capBytes)} from ${layerLabel}`;
	return raw.length <= 64 ? raw : raw.slice(0, 64);
}

/** Formats a plain human-readable omission message naming the cap, its layer, and how to adjust or exclude it. */
export function formatCapOmissionMessage(
	field: "maxFileBytes" | "maxSnapshotBytes",
	fileBytes: number,
	capBytes: number,
	source: SnapshotSettingLayer,
): string {
	const setting = `snapshots.${field}`;
	return `File is ${formatMiB(fileBytes)}, over ${setting} (${formatMiB(capBytes)}, ${source}). Raise ${setting} or exclude it via snapshots.exclude.`;
}
