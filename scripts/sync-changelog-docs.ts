#!/usr/bin/env bun
/**
 * Renders packages/coding-agent/CHANGELOG.md into the docs site's changelog page,
 * packages/coding-agent/docs/changelog.mdx. Each release shows its summary: the prose
 * between its version heading and its first `###`.
 *
 *   bun run scripts/sync-changelog-docs.ts           rewrite changelog.mdx
 *   bun run scripts/sync-changelog-docs.ts --check   fail when changelog.mdx is stale
 *
 * The release PR carries the regenerated page alongside its source notes.
 */
import {
	type BigIntStats,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join, posix, relative, sep } from "node:path";
import {
	type ChangelogEntry,
	compareVersions,
	getChangelogHighlights,
	parseChangelogContent,
} from "../packages/coding-agent/src/utils/changelog.js";

const REPO_URL = "https://github.com/bastani-inc/atomic";
const PACKAGE_DIR = "packages/coding-agent";
export const DOCS_DIR = `${PACKAGE_DIR}/docs`;
export const CHANGELOG_SOURCE_PATH = `${PACKAGE_DIR}/CHANGELOG.md`;
export const CHANGELOG_PAGE_PATH = `${DOCS_DIR}/changelog.mdx`;
const MONTHS = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];

const HEADER = `---
title: "Changelog"
description: "What's new in Atomic"
---

{/*
  Generated from packages/coding-agent/CHANGELOG.md by scripts/sync-changelog-docs.ts. Don't edit it by hand.
  Every stable release is listed, newest first. Prereleases are listed only for versions newer than the
  newest stable release, so 1.2.0-alpha.N entries show until 1.2.0 ships and then drop out.
  The publish-release skill regenerates this page as part of preparing the release PR.
*/}
`;

/**
 * Atomic's own releases, newest first. The file continues below them with the upstream Pi
 * history the fork inherited, which starts where the version stream jumps back up.
 */
function atomicReleases(entries: readonly ChangelogEntry[]): ChangelogEntry[] {
	const own: ChangelogEntry[] = [];
	for (const entry of entries) {
		const previous = own.at(-1);
		if (previous && compareVersions(entry, previous) >= 0) break;
		own.push(entry);
	}
	return own;
}

/** Stable releases, plus prereleases of versions newer than the newest stable release. */
function shownReleases(entries: readonly ChangelogEntry[]): ChangelogEntry[] {
	const newestStable = entries.find((entry) => entry.prerelease === null);
	return entries.filter(
		(entry) =>
			entry.prerelease === null ||
			newestStable === undefined ||
			compareVersions({ ...entry, prerelease: null }, newestStable) > 0,
	);
}

/** Releases before 0.8.24 were tagged with a leading `v`. */
function releaseTag(entry: ChangelogEntry): string {
	const unprefixed = { major: 0, minor: 8, patch: 24, prerelease: null };
	return compareVersions({ ...entry, prerelease: null }, unprefixed) < 0 ? `v${entry.version}` : entry.version;
}

function releaseDate(entry: ChangelogEntry): string {
	const match = entry.content.match(/^## \S+ - (\d{4})-(\d{2})-(\d{2})/u);
	if (!match) throw new Error(`The ${entry.version} heading has no YYYY-MM-DD date.`);
	return `${MONTHS[Number(match[2]) - 1]} ${Number(match[3])}, ${match[1]}`;
}

/** A docs page becomes a site route when the site still has it; any other repository path links to GitHub at the release tag. */
function linkTarget(target: string, tag: string, docPages: ReadonlySet<string>): string {
	if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/iu.test(target)) return target;
	const suffixAt = target.search(/[?#]/u);
	const path = suffixAt === -1 ? target : target.slice(0, suffixAt);
	const suffix = suffixAt === -1 ? "" : target.slice(suffixAt);
	const repoPath = posix.normalize(posix.join(PACKAGE_DIR, path));
	if (repoPath.startsWith("../")) return target;
	const page = repoPath.startsWith(`${DOCS_DIR}/`) ? repoPath.slice(DOCS_DIR.length + 1).replace(/\.mdx?$/u, "") : "";
	if (page && docPages.has(page)) return `/${page}${suffix}`;
	return `${REPO_URL}/blob/${tag}/${repoPath}${suffix}`;
}

/**
 * Escapes what MDX would read as JSX or an expression (`<`, `>`, `{`, `}`), except inside code
 * spans and link targets. HTML entities pass through: MDX decodes them as GitHub does.
 */
function toMdx(markdown: string, tag: string, docPages: ReadonlySet<string>): string {
	let output = "";
	let index = 0;
	while (index < markdown.length) {
		const char = markdown[index];
		if (char === "`") {
			const fence = markdown.slice(index).match(/^`+/u)![0];
			const close = markdown.slice(index + fence.length).search(new RegExp(`(?<!\`)${fence}(?!\`)`, "u"));
			const end = close === -1 ? index + fence.length : index + fence.length * 2 + close;
			output += markdown.slice(index, end);
			index = end;
		} else if (markdown.startsWith("](", index) && markdown.includes(")", index)) {
			const close = markdown.indexOf(")", index);
			const [target, ...title] = markdown.slice(index + 2, close).split(" ");
			output += `](${[linkTarget(target, tag, docPages), ...title].join(" ")})`;
			index = close + 1;
		} else {
			output += { "<": "&lt;", ">": "&gt;", "{": "\\{", "}": "\\}" }[char] ?? char;
			index += 1;
		}
	}
	return output;
}

function renderRelease(entry: ChangelogEntry, docPages: ReadonlySet<string>): string {
	const tag = releaseTag(entry);
	const summary = getChangelogHighlights(entry);
	const body = summary
		? toMdx(summary, tag, docPages)
		: `See the [${entry.version} release notes on GitHub](${REPO_URL}/releases/tag/${tag}) for what changed.`;
	return `<Update label="${releaseDate(entry)}" description="${entry.version}">\n\n${body}\n\n</Update>\n`;
}

/** The changelog page for `entries` (CHANGELOG.md order); `docPages` are the site's page slugs, such as `storage`. */
export function renderChangelogPage(entries: readonly ChangelogEntry[], docPages: ReadonlySet<string>): string {
	const blocks = shownReleases(atomicReleases(entries)).map((entry) => renderRelease(entry, docPages));
	return `${HEADER}\n${blocks.join("\n")}`;
}

/** Render from the source and regular docs files of a checkout, index, or committed tree. */
export function renderChangelogForPaths(markdown: string, paths: readonly string[]): string {
	const docPages = new Set(
		paths
			.filter((path) => path.startsWith(`${DOCS_DIR}/`) && /\.mdx?$/u.test(path))
			.map((path) => path.slice(DOCS_DIR.length + 1).replace(/\.mdx?$/u, "")),
	);
	return renderChangelogPage(parseChangelogContent(markdown.replaceAll("\r\n", "\n")), docPages);
}

function renderChangelogFromCheckout(repoRoot: string): string {
	const docs = readdirSync(join(repoRoot, DOCS_DIR), { recursive: true, withFileTypes: true });
	const paths = docs
		.filter((file) => file.isFile())
		.map((file) => relative(repoRoot, join(file.parentPath, file.name)).split(sep).join("/"));
	return renderChangelogForPaths(readFileSync(join(repoRoot, CHANGELOG_SOURCE_PATH), "utf8"), paths);
}

function needsPostOpenSymlinkCheck(): boolean {
	return process.platform === "win32" || !constants.O_NOFOLLOW;
}

function openNoFollowFlags(): number {
	const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
	return constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0);
}

function isSameRegularFileEntrySync(path: string, fdStat: BigIntStats): boolean {
	const linkStat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	return (
		linkStat !== undefined &&
		!linkStat.isSymbolicLink() &&
		linkStat.isFile() &&
		linkStat.dev === fdStat.dev &&
		linkStat.ino === fdStat.ino
	);
}

export function hasGeneratedChangelogPage(repoRoot: string): boolean {
	const pagePath = join(repoRoot, CHANGELOG_PAGE_PATH);
	let fd: number;
	try {
		fd = openSync(pagePath, openNoFollowFlags());
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "EMLINK" || code === "EISDIR") {
			return false;
		}
		if (needsPostOpenSymlinkCheck() && (code === "EPERM" || code === "EACCES")) {
			const linkStat = lstatSync(pagePath, { throwIfNoEntry: false });
			if (linkStat !== undefined && !linkStat.isFile()) return false;
		}
		throw error;
	}
	try {
		const fdStat = fstatSync(fd, { bigint: true });
		if (!fdStat.isFile() || (needsPostOpenSymlinkCheck() && !isSameRegularFileEntrySync(pagePath, fdStat))) {
			return false;
		}
		return readFileSync(fd).equals(Buffer.from(renderChangelogFromCheckout(repoRoot)));
	} finally {
		closeSync(fd);
	}
}

function main(args: readonly string[]): number {
	const repoRoot = join(import.meta.dirname, "..");
	if (args.includes("--check")) {
		if (hasGeneratedChangelogPage(repoRoot)) {
			console.log("changelog.mdx matches CHANGELOG.md.");
			return 0;
		}
		console.error(
			`changelog.mdx is missing or stale. Run \`bun run scripts/sync-changelog-docs.ts\` and commit ${CHANGELOG_PAGE_PATH}.`,
		);
		return 1;
	}
	writeFileSync(join(repoRoot, CHANGELOG_PAGE_PATH), renderChangelogFromCheckout(repoRoot));
	console.log(`Wrote ${CHANGELOG_PAGE_PATH}.`);
	return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
