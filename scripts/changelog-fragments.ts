#!/usr/bin/env bun
/**
 * Changelog fragments: one file per change instead of an edit to `## [Unreleased]`.
 *
 * Most pull requests used to append to the same `## [Unreleased]` lines of a package's `CHANGELOG.md`, so every merge
 * made the next pull request conflict. A change now adds `packages/<package>/changelog.d/<name>.md` holding the same
 * text it would have put under `## [Unreleased]`:
 *
 *   ### Fixed
 *
 *   - `atomic foo` no longer ... ([#1234](https://github.com/bastani-inc/atomic/pull/1234))
 *
 * Before a release is prepared, `collect` moves every fragment into its package's `## [Unreleased]` section and deletes
 * it, in one ordinary pull request, so the release pull request stays changelog-only.
 *
 * Usage:
 *   bun run scripts/changelog-fragments.ts check
 *   bun run scripts/changelog-fragments.ts collect
 *   bun run scripts/changelog-fragments.ts remind --base <ref>
 *
 * `check` fails on a fragment that `collect` couldn't place. `remind` prints a CI warning, and never fails, when the
 * change from `<ref>` touches a package's `src/` without adding a fragment or editing a changelog.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Subsections in the order AGENTS.md lists them; `Security` follows them. */
export const SECTIONS: readonly string[] = ["Breaking Changes", "Added", "Changed", "Fixed", "Removed", "Security"];
export const FRAGMENT_DIRECTORY = "changelog.d";
const UNRELEASED = "## [Unreleased]";

export interface Fragment {
	/** Repository-relative path, for messages. */
	readonly path: string;
	/** Subsection title to its entries, each entry one or more lines starting with `- `. */
	readonly sections: ReadonlyMap<string, readonly string[]>;
}

export class FragmentError extends Error {}

/** Parses a fragment; throws FragmentError naming the file and line for anything `collect` couldn't place. */
export function parseFragment(text: string, path: string): Fragment {
	const sections = new Map<string, string[]>();
	let current: string[] | undefined;
	let entry = -1;
	const lines = text.replace(/\r\n/gu, "\n").split("\n");
	const loneCarriageReturn = lines.findIndex((line) => line.includes("\r"));
	if (loneCarriageReturn >= 0) {
		throw new FragmentError(`${path}:${loneCarriageReturn + 1}: a carriage return that doesn't end a line.`);
	}
	lines.forEach((line, index) => {
		const where = `${path}:${index + 1}`;
		if (line.startsWith("### ")) {
			const title = line.slice(4).trim();
			if (!SECTIONS.includes(title)) {
				throw new FragmentError(
					`${where}: "### ${title}" isn't a changelog section. Use one of: ${SECTIONS.join(", ")}.`,
				);
			}
			if (sections.has(title))
				throw new FragmentError(`${where}: "### ${title}" appears twice; put its entries under one heading.`);
			current = [];
			sections.set(title, current);
			entry = -1;
			return;
		}
		if (line.startsWith("#")) {
			throw new FragmentError(
				`${where}: a fragment holds only "### <Section>" headings and "- " entries, not "${line}".`,
			);
		}
		if (line.trim() === "") {
			entry = -1;
			return;
		}
		if (!current) throw new FragmentError(`${where}: text before the first "### <Section>" heading.`);
		if (line.startsWith("- ")) {
			current.push(line);
			entry = current.length - 1;
			return;
		}
		if (entry < 0) throw new FragmentError(`${where}: a line that isn't part of a "- " entry.`);
		current[entry] += `\n${line}`;
	});
	if (sections.size === 0) throw new FragmentError(`${path}: no "### <Section>" heading with entries.`);
	for (const [title, entries] of sections) {
		if (entries.length === 0) throw new FragmentError(`${path}: "### ${title}" has no "- " entries.`);
	}
	return { path, sections };
}

/** Each package's fragment files, sorted by name, as repository-relative paths. */
export function findFragments(root: string): Map<string, string[]> {
	const found = new Map<string, string[]>();
	const packages = join(root, "packages");
	for (const name of readdirSync(packages).sort()) {
		const directory = join(packages, name, FRAGMENT_DIRECTORY);
		if (!existsSync(directory)) continue;
		const files = readdirSync(directory)
			.filter((file) => file.endsWith(".md") && !file.startsWith("."))
			.sort()
			.map((file) => `packages/${name}/${FRAGMENT_DIRECTORY}/${file}`);
		if (files.length > 0) found.set(name, files);
	}
	return found;
}

/**
 * Adds the fragments' entries to the end of the matching subsections of `## [Unreleased]`, creating a missing subsection
 * in SECTIONS order. Text outside `## [Unreleased]` is returned unchanged.
 */
export function addToUnreleased(changelog: string, fragments: readonly Fragment[]): string {
	// A Windows checkout can have CRLF line ends: keep the file's own. A file that mixes them is refused, because
	// splitting it on either one could join a released heading to the line before it.
	const crlf = (changelog.match(/\r\n/gu) ?? []).length;
	const lf = (changelog.match(/\n/gu) ?? []).length;
	if (crlf > 0 && crlf !== lf) {
		throw new FragmentError("the changelog mixes CRLF and LF line ends; give it one kind before collecting.");
	}
	if (/\r(?!\n)/u.test(changelog))
		throw new FragmentError("the changelog has a carriage return that doesn't end a line.");
	const eol = crlf > 0 ? "\r\n" : "\n";
	const lines = changelog.split(eol);
	const start = lines.indexOf(UNRELEASED);
	if (start < 0) throw new FragmentError(`the changelog has no "${UNRELEASED}" heading.`);
	let end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
	if (end < 0) end = lines.length;

	const body = lines.slice(start + 1, end);
	const blocks = new Map<string, string[]>();
	const order: string[] = [];
	let current: string[] | undefined;
	for (const line of body) {
		if (line.startsWith("### ")) {
			const title = line.slice(4).trim();
			current = blocks.get(title) ?? [];
			if (!blocks.has(title)) {
				blocks.set(title, current);
				order.push(title);
			}
			continue;
		}
		if (!current) {
			if (line.trim() !== "") throw new FragmentError(`text under "${UNRELEASED}" before its first "###" heading.`);
			continue;
		}
		if (line.trim() === "") continue;
		// One element per entry: a "- " line and the lines that continue it.
		if (line.startsWith("- ") || current.length === 0) current.push(line);
		else current[current.length - 1] += `${eol}${line}`;
	}
	for (const fragment of fragments) {
		for (const [title, entries] of fragment.sections) {
			if (!blocks.has(title)) {
				blocks.set(title, []);
				order.push(title);
			}
			const block = blocks.get(title) ?? [];
			for (const entry of entries.map((text) => text.split("\n").join(eol))) {
				// A collect interrupted after writing a changelog and before deleting its fragments runs again: an
				// entry already there isn't added a second time, so the retry converges.
				if (!block.includes(entry)) block.push(entry);
			}
		}
	}
	const rank = (title: string) => {
		const at = SECTIONS.indexOf(title);
		return at < 0 ? SECTIONS.length : at;
	};
	const sorted = [...order].sort((a, b) => rank(a) - rank(b) || order.indexOf(a) - order.indexOf(b));
	const rendered = [UNRELEASED, ""];
	for (const title of sorted) rendered.push(`### ${title}`, "", ...(blocks.get(title) ?? []), "");
	return [...lines.slice(0, start), ...rendered, ...lines.slice(end)].join(eol);
}

/**
 * Parses every fragment and works out each package's changelog with them collected, without writing anything; returns
 * them by package, or the problems found (a fragment, or a changelog `collect` couldn't add them to).
 */
export function checkFragments(root: string): {
	fragments: Map<string, Fragment[]>;
	collected: Map<string, string>;
	problems: string[];
} {
	const fragments = new Map<string, Fragment[]>();
	const collected = new Map<string, string>();
	const problems: string[] = [];
	for (const [name, paths] of findFragments(root)) {
		if (!existsSync(join(root, "packages", name, "CHANGELOG.md"))) {
			problems.push(`packages/${name}/${FRAGMENT_DIRECTORY}: packages/${name} has no CHANGELOG.md to collect into.`);
			continue;
		}
		const parsed: Fragment[] = [];
		for (const path of paths) {
			try {
				parsed.push(parseFragment(readFileSync(join(root, path), "utf8"), path));
			} catch (error) {
				if (!(error instanceof FragmentError)) throw error;
				problems.push(error.message);
			}
		}
		if (parsed.length === paths.length) {
			try {
				collected.set(
					name,
					addToUnreleased(readFileSync(join(root, "packages", name, "CHANGELOG.md"), "utf8"), parsed),
				);
			} catch (error) {
				if (!(error instanceof FragmentError)) throw error;
				problems.push(`packages/${name}/CHANGELOG.md: ${error.message}`);
			}
		}
		fragments.set(name, parsed);
	}
	return { fragments, collected, problems };
}

/**
 * Moves every fragment into its package's `## [Unreleased]` and deletes it; returns the moved paths. Every changelog is
 * worked out before anything is written, so a fragment or changelog `check` refuses leaves every file as it was.
 */
/** The file calls collect makes to replace a changelog; a caller can pass its own to see how a failed one is handled. */
export interface CollectFiles {
	readonly writeFile: (path: string, text: string) => void;
	readonly rename: (from: string, to: string) => void;
}

const nodeFiles: CollectFiles = { writeFile: (path, text) => writeFileSync(path, text), rename: renameSync };

export function collectFragments(root: string, files: CollectFiles = nodeFiles): string[] {
	const { fragments, collected, problems } = checkFragments(root);
	if (problems.length > 0) throw new FragmentError(problems.join("\n"));
	const moved: string[] = [];
	// One package at a time: its changelog is replaced whole (written beside it, then renamed over it), then its
	// fragments are deleted. A failure leaves earlier packages finished and later ones untouched, and running collect
	// again finishes the rest without adding an entry twice.
	for (const [name, text] of collected) {
		const changelogPath = join(root, "packages", name, "CHANGELOG.md");
		const staged = `${changelogPath}.collect-${process.pid}`;
		try {
			files.writeFile(staged, text);
			files.rename(staged, changelogPath);
		} finally {
			rmSync(staged, { force: true });
		}
		for (const fragment of fragments.get(name) ?? []) {
			rmSync(join(root, fragment.path));
			moved.push(fragment.path);
		}
	}
	return moved;
}

/** The packages whose `src/` the changed paths touch without a fragment or changelog edit of that package. */
export function packagesMissingFragments(changedPaths: readonly string[]): string[] {
	const touched = new Set<string>();
	const noted = new Set<string>();
	for (const path of changedPaths) {
		const match = /^packages\/([^/]+)\/(.+)$/u.exec(path);
		if (!match) continue;
		const [, name, rest] = match;
		if (rest.startsWith("src/")) touched.add(name);
		if (rest === "CHANGELOG.md" || rest.startsWith(`${FRAGMENT_DIRECTORY}/`)) noted.add(name);
	}
	return [...touched].filter((name) => !noted.has(name)).sort();
}

function main(args: readonly string[]): number {
	const root = resolve(import.meta.dirname, "..");
	const [command, ...rest] = args;
	if (command === "check") {
		const { fragments, problems } = checkFragments(root);
		for (const problem of problems) console.error(problem);
		const count = [...fragments.values()].reduce((total, list) => total + list.length, 0);
		if (problems.length === 0) console.log(`${count} changelog fragment(s) can be collected.`);
		return problems.length === 0 ? 0 : 1;
	}
	if (command === "collect") {
		const moved = collectFragments(root);
		console.log(moved.length === 0 ? "No changelog fragments to collect." : `Collected ${moved.length} fragment(s):`);
		for (const path of moved) console.log(`  ${path}`);
		return 0;
	}
	if (command === "remind" && rest[0] === "--base" && rest[1]) {
		const changed = execFileSync("git", ["diff", "--name-only", rest[1], "HEAD"], { cwd: root, encoding: "utf8" })
			.split("\n")
			.filter(Boolean);
		for (const name of packagesMissingFragments(changed)) {
			console.log(
				`::warning title=Changelog::This change touches packages/${name}/src without a changelog entry. If people who use that package can notice the change, add packages/${name}/${FRAGMENT_DIRECTORY}/<name>.md (see AGENTS.md, Changelog).`,
			);
		}
		return 0;
	}
	console.error("Usage: bun run scripts/changelog-fragments.ts check | collect | remind --base <ref>");
	return 2;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
