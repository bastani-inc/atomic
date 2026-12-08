#!/usr/bin/env bun

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPathInside } from "../src/utils/path-inside.ts";
import { headingSlug } from "./check-docs-facts.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(here, "../../..");
const defaultDocsDir = path.join(defaultRepoRoot, "packages/coding-agent/docs");

const markdownExtensions = new Set([".md", ".mdx"]);
const externalTargetPattern = /^[a-z][a-z0-9+.-]*:/i;
const markdownPageExtensionPattern = /\.(md|mdx)$/i;

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type DocsRedirect = {
	source?: string;
	destination?: string;
};

type DocsConfig = {
	navigation?: JsonValue;
	redirects?: DocsRedirect[];
};

export type FindingKind =
	| "bad-extension"
	| "missing-target"
	| "missing-nav-page"
	| "orphan-doc-page"
	| "missing-redirect-target"
	| "missing-redirect-anchor";

export type Finding = {
	kind: FindingKind;
	file: string;
	line: number;
	target: string;
	suggestion: string;
};

function pushFinding(
	findings: Finding[],
	kind: FindingKind,
	file: string,
	line: number,
	target: string,
	suggestion: string,
): void {
	findings.push({ kind, file, line, target, suggestion });
}

function rel(repoRoot: string, file: string): string {
	return path.relative(repoRoot, file).split(path.sep).join("/");
}

function toPosix(file: string): string {
	return file.split(path.sep).join("/");
}

function walk(dir: string): string[] {
	const entries = readdirSync(dir, { withFileTypes: true });
	const files: string[] = [];
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...walk(full));
		} else if (entry.isFile()) {
			files.push(full);
		}
	}
	return files;
}

function markdownFiles(docsDir: string): string[] {
	return walk(docsDir)
		.filter((file) => markdownExtensions.has(path.extname(file)))
		.sort();
}

function slugForFile(docsDir: string, file: string): string {
	const relative = path.relative(docsDir, file);
	return toPosix(relative).replace(markdownPageExtensionPattern, "");
}

function isHiddenSlug(slug: string): boolean {
	return slug.split("/").some((segment) => segment.startsWith("."));
}

function collectDocsJsonPages(value: JsonValue | undefined, pages: string[] = []): string[] {
	if (value === undefined || value === null) return pages;

	if (typeof value === "string") {
		pages.push(value.replace(/^\//, ""));
		return pages;
	}

	if (Array.isArray(value)) {
		for (const item of value) collectDocsJsonPages(item, pages);
		return pages;
	}

	if (typeof value === "object") {
		// Mintlify nests pages under `tabs`, `groups`, `anchors`, or `pages` at any depth.
		for (const key of ["tabs", "anchors", "groups", "pages"] as const) {
			if (value[key] !== undefined) collectDocsJsonPages(value[key], pages);
		}
	}
	return pages;
}

function extractHtmlElementIds(line: string): string[] {
	const ids: string[] = [];
	const openTagPattern = /<(?:div|a|span)(?=\s)/gi;
	let match: RegExpExecArray | null;
	while ((match = openTagPattern.exec(line))) {
		let index = match.index + match[0].length;
		const tagIds: string[] = [];
		let closed = false;
		while (index < line.length) {
			while (index < line.length && /\s/.test(line[index]!)) index++;
			if (index >= line.length) break;
			if (line[index] === ">") {
				openTagPattern.lastIndex = index + 1;
				closed = true;
				break;
			}
			if (line[index] === "/" && line[index + 1] === ">") {
				openTagPattern.lastIndex = index + 2;
				closed = true;
				break;
			}

			const nameStart = index;
			while (index < line.length && !/[\s=/>]/.test(line[index]!)) index++;
			const attrName = line.slice(nameStart, index).toLowerCase();
			if (!attrName) {
				index++;
				continue;
			}

			while (index < line.length && /\s/.test(line[index]!)) index++;
			let attrValue: string | undefined;
			if (line[index] === "=") {
				index++;
				while (index < line.length && /\s/.test(line[index]!)) index++;
				const quote = line[index];
				if (quote === '"' || quote === "'") {
					index++;
					const valueStart = index;
					while (index < line.length && line[index] !== quote) index++;
					attrValue = line.slice(valueStart, index);
					if (line[index] === quote) index++;
				} else {
					const valueStart = index;
					while (index < line.length && !/[\s>]/.test(line[index]!) && !(line[index] === "/" && line[index + 1] === ">")) {
						index++;
					}
					attrValue = line.slice(valueStart, index);
				}
			}

			if (attrName === "id" && attrValue) tagIds.push(attrValue);
		}
		if (closed) ids.push(...tagIds);
	}
	return ids;
}

function anchorsInFile(file: string): Set<string> {
	const ids = new Set<string>();
	const lines = readFileSync(file, "utf8").split(/\r?\n/);
	let openFence: { marker: string; length: number } | undefined;

	for (const line of lines) {
		const fence = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence) {
			const seq = fence[1]!;
			const marker = seq[0]!;
			const rest = fence[2] ?? "";
			if (openFence === undefined) {
				if (marker === "`" && rest.includes("`")) {
					// Backtick info strings cannot contain backticks in CommonMark.
				} else {
					openFence = { marker, length: seq.length };
					continue;
				}
			} else if (openFence.marker === marker && seq.length >= openFence.length && rest.trim() === "") {
				openFence = undefined;
				continue;
			}
		}
		if (openFence !== undefined) continue;

		const heading = /^#{1,6}\s+(.*?)\s*(?:\{#([\w-]+)\})?\s*$/.exec(line);
		if (heading) {
			ids.add(headingSlug(heading[1]!));
			ids.add(headingSlug(heading[1]!, false));
			if (heading[2]) ids.add(heading[2]);
		}
		for (const id of extractHtmlElementIds(stripInlineCode(line))) {
			ids.add(id);
		}
	}

	return ids;
}

function lineForDestination(docsJsonText: string, destination: string): number {
	const needle = JSON.stringify(destination);
	const lines = docsJsonText.split(/\r?\n/);
	let fallbackLine: number | undefined;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		if (!line.includes(needle)) continue;
		if (line.includes('"destination"')) return index + 1;
		fallbackLine ??= index + 1;
	}
	return fallbackLine ?? 1;
}

function splitTarget(rawTarget: string): { target: string; pathPart: string; suffix: string } | null {
	let target = rawTarget.trim();
	if (!target || target.startsWith("#")) return null;

	if (target.startsWith("<")) {
		const close = target.indexOf(">");
		if (close === -1) return null;
		target = target.slice(1, close);
	} else {
		target = target.split(/\s+/)[0] ?? "";
	}

	if (!target || target.startsWith("#") || externalTargetPattern.test(target) || target.startsWith("//")) {
		return null;
	}

	const suffixIndex = target.search(/[?#]/);
	const pathPart = suffixIndex === -1 ? target : target.slice(0, suffixIndex);
	const suffix = suffixIndex === -1 ? "" : target.slice(suffixIndex);
	if (!pathPart) return null;
	return { target, pathPart, suffix };
}

function docsSlugForTarget(docsDir: string, sourceFile: string, pathPart: string): string | null {
	const sourceDir = toPosix(path.relative(docsDir, path.dirname(sourceFile)));
	const targetPath = pathPart.startsWith("/") ? pathPart.slice(1) : path.posix.join(sourceDir, pathPart);
	const normalized = path.posix.normalize(targetPath);

	if (normalized === "." || !isPathInside(docsDir, path.resolve(docsDir, normalized))) return null;
	return normalized.replace(markdownPageExtensionPattern, "");
}

function localPathForTarget(docsDir: string, sourceFile: string, pathPart: string): string | null {
	if (pathPart.startsWith("/")) return path.join(docsDir, pathPart.slice(1));
	const full = path.resolve(path.dirname(sourceFile), pathPart);
	if (isPathInside(docsDir, full)) return full;
	return null;
}

function suggestionForMissing(
	docsDir: string,
	sourceFile: string,
	pathPart: string,
	suffix: string,
	knownSlugs: Set<string>,
): string {
	const slug = docsSlugForTarget(docsDir, sourceFile, pathPart);
	if (slug) {
		if (knownSlugs.has(slug)) return `/${slug}${suffix}`;
	}

	const basename = path.posix.basename(pathPart).replace(markdownPageExtensionPattern, "");
	if (knownSlugs.has(basename)) return `/${basename}${suffix}`;

	return "create the target file or update the link";
}

function stripInlineCode(line: string): string {
	let output = "";
	let i = 0;
	let openTicks = 0;
	while (i < line.length) {
		if (line[i] === "`") {
			const start = i;
			while (i < line.length && line[i] === "`") i++;
			const runLen = i - start;
			output += " ".repeat(runLen);
			if (openTicks === 0) {
				openTicks = runLen;
			} else if (runLen === openTicks) {
				openTicks = 0;
			}
			continue;
		}
		output += openTicks > 0 ? " " : line[i];
		i++;
	}
	return output;
}

function validateMarkdownLink(
	docsDir: string,
	repoRoot: string,
	file: string,
	lineNumber: number,
	rawTarget: string,
	knownSlugs: Set<string>,
	findings: Finding[],
): void {
	const parsed = splitTarget(rawTarget);
	if (!parsed) return;

	const { target, pathPart, suffix } = parsed;
	const extension = path.posix.extname(pathPart).toLowerCase();
	const isAbsoluteDocsPath = pathPart.startsWith("/");
	const hasMarkdownPageExtension = markdownExtensions.has(extension);
	const docsSlug = docsSlugForTarget(docsDir, file, pathPart);
	const localPath = localPathForTarget(docsDir, file, pathPart);

	function addFinding(kind: FindingKind, suggestion: string): void {
		pushFinding(findings, kind, rel(repoRoot, file), lineNumber, target, suggestion);
	}

	if (hasMarkdownPageExtension && docsSlug && knownSlugs.has(docsSlug)) {
		addFinding("bad-extension", `/${docsSlug}${suffix}`);
		return;
	}

	if (isAbsoluteDocsPath && !extension) {
		const route = path.posix.normalize(pathPart.slice(1));
		if (!knownSlugs.has(route)) {
			addFinding("missing-target", "add a docs page to docs.json or update the route");
		}
		return;
	}

	if (isAbsoluteDocsPath && extension) {
		if (localPath && !existsSync(localPath)) {
			addFinding("missing-target", suggestionForMissing(docsDir, file, pathPart, suffix, knownSlugs));
		}
		return;
	}

	if (!isAbsoluteDocsPath) {
		if (localPath && extension && !existsSync(localPath)) {
			addFinding("missing-target", suggestionForMissing(docsDir, file, pathPart, suffix, knownSlugs));
		} else if (localPath && !extension && docsSlug && !knownSlugs.has(docsSlug) && !existsSync(localPath)) {
			addFinding("missing-target", "create the target file or use an existing docs route");
		}
	}
}

function validateFile(
	docsDir: string,
	repoRoot: string,
	file: string,
	knownSlugs: Set<string>,
	findings: Finding[],
): void {
	const linkPattern = /!?\[[^\]\n]*\]\(([^)\n]+)\)/g;
	const lines = readFileSync(file, "utf8").split(/\r?\n/);
	let inFence = false;

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const fence = line.match(/^\s*(```+|~~~+)/);
		if (fence) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;

		const lineWithoutInlineCode = stripInlineCode(line);
		linkPattern.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = linkPattern.exec(lineWithoutInlineCode))) {
			validateMarkdownLink(docsDir, repoRoot, file, index + 1, match[1] ?? "", knownSlugs, findings);
		}
	}
}

function validateRedirects(
	repoRoot: string,
	docsJsonPath: string,
	docsJsonText: string,
	redirects: readonly DocsRedirect[] | undefined,
	filesBySlug: ReadonlyMap<string, string>,
	findings: Finding[],
): void {
	if (!redirects) return;
	const anchorCache = new Map<string, Set<string>>();

	for (const redirect of redirects) {
		const destination = redirect.destination?.trim();
		if (!destination || externalTargetPattern.test(destination) || destination.startsWith("//")) continue;

		const hashIndex = destination.indexOf("#");
		const beforeHash = hashIndex === -1 ? destination : destination.slice(0, hashIndex);
		const fragment = hashIndex === -1 ? "" : destination.slice(hashIndex + 1);
		const queryIndex = beforeHash.indexOf("?");
		const rawPath = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
		if (rawPath.includes(":") || rawPath.includes("*")) continue;

		const trimmed = rawPath.replace(/^\/+/, "").replace(/\/+$/, "");
		if (markdownPageExtensionPattern.test(trimmed)) {
			pushFinding(
				findings,
				"bad-extension",
				rel(repoRoot, docsJsonPath),
				lineForDestination(docsJsonText, destination),
				destination,
				`remove the .md/.mdx extension from the redirect destination in docs.json`,
			);
			continue;
		}
		if (trimmed.split("/").includes("..")) {
			pushFinding(
				findings,
				"missing-redirect-target",
				rel(repoRoot, docsJsonPath),
				lineForDestination(docsJsonText, destination),
				destination,
				`update redirect destination in docs.json to an existing docs page without ".." segments`,
			);
			continue;
		}
		const normalized = path.posix.normalize(trimmed);
		const candidateSlug = normalized === "" || normalized === "." ? "index" : normalized;

		const resolvedSlug =
			!isHiddenSlug(candidateSlug) && filesBySlug.has(candidateSlug)
				? candidateSlug
				: !isHiddenSlug(`${candidateSlug}/index`) && filesBySlug.has(`${candidateSlug}/index`)
					? `${candidateSlug}/index`
					: undefined;
		const targetFile = resolvedSlug ? filesBySlug.get(resolvedSlug) : undefined;
		if (!resolvedSlug || !targetFile) {
			pushFinding(
				findings,
				"missing-redirect-target",
				rel(repoRoot, docsJsonPath),
				lineForDestination(docsJsonText, destination),
				destination,
				`update redirect destination in docs.json to an existing docs page`,
			);
			continue;
		}

		if (!fragment) continue;
		let anchors = anchorCache.get(resolvedSlug);
		if (!anchors) {
			anchors = anchorsInFile(targetFile);
			anchorCache.set(resolvedSlug, anchors);
		}
		if (!anchors.has(fragment)) {
			pushFinding(
				findings,
				"missing-redirect-anchor",
				rel(repoRoot, docsJsonPath),
				lineForDestination(docsJsonText, destination),
				destination,
				`update redirect anchor #${fragment} or add {#${fragment}} to the target heading on /${resolvedSlug}`,
			);
		}
	}
}

export function validateDocsLinks(
	docsDir: string = defaultDocsDir,
	repoRoot: string = defaultRepoRoot,
): {
	readonly files: readonly string[];
	readonly knownSlugs: ReadonlySet<string>;
	readonly findings: readonly Finding[];
} {
	const docsJsonPath = path.join(docsDir, "docs.json");
	const files = markdownFiles(docsDir);
	const filesBySlug = new Map<string, string>();
	for (const file of files) {
		filesBySlug.set(slugForFile(docsDir, file), file);
	}
	const knownSlugs = new Set(filesBySlug.keys());
	const findings: Finding[] = [];

	const docsJsonText = readFileSync(docsJsonPath, "utf8");
	const docsConfig = JSON.parse(docsJsonText) as DocsConfig;
	const navPages = collectDocsJsonPages(docsConfig.navigation);
	const navSet = new Set<string>();
	for (const page of navPages) {
		if (!page || page.startsWith("http://") || page.startsWith("https://")) continue;
		navSet.add(page);
		if (!knownSlugs.has(page)) {
			pushFinding(
				findings,
				"missing-nav-page",
				rel(repoRoot, docsJsonPath),
				1,
				page,
				`create packages/coding-agent/docs/${page}.md or remove it from docs.json`,
			);
		}
	}

	for (const [slug, file] of filesBySlug) {
		if (isHiddenSlug(slug)) continue;
		if (!navSet.has(slug)) {
			pushFinding(
				findings,
				"orphan-doc-page",
				rel(repoRoot, file),
				1,
				slug,
				`add "${slug}" to navigation in docs.json or remove the unused file`,
			);
		}
	}

	validateRedirects(repoRoot, docsJsonPath, docsJsonText, docsConfig.redirects, filesBySlug, findings);

	for (const file of files) validateFile(docsDir, repoRoot, file, knownSlugs, findings);

	return { files, knownSlugs, findings };
}

function main(): number {
	const { files, knownSlugs, findings } = validateDocsLinks();

	if (findings.length > 0) {
		console.error(`Docs link validation failed with ${findings.length} finding${findings.length === 1 ? "" : "s"}:`);
		for (const finding of findings) {
			console.error(`${finding.file}:${finding.line} ${finding.kind}: ${finding.target}`);
			console.error(`  suggestion: ${finding.suggestion}`);
		}
		return 1;
	}

	console.log(`Docs link validation passed (${files.length} Markdown/MDX files, ${knownSlugs.size} docs pages).`);
	return 0;
}

if (import.meta.main) process.exit(main());
