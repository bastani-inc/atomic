#!/usr/bin/env bun
/**
 * Checks that the user docs name only things the code has: settings keys, defaults and values, `atomic` subcommands
 * and flags, environment variables, RPC commands, slash commands, extension events, keybinding IDs, npm scripts, repo
 * paths, and #anchors in links between docs pages. It reads files as text and needs no build or network.
 *
 * Run it with `bun run scripts/check-docs-facts.ts` from packages/coding-agent (part of `npm run docs:check`).
 * A name the code can't show, such as an example variable a reader picks, goes in docs-facts-exceptions.json with
 * the reason.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SETTINGS_DEFAULTS } from "../src/core/settings-defaults.ts";

export interface DocFile {
	/** Repository-relative path with `/` separators. */
	readonly path: string;
	readonly text: string;
}

export interface SettingFact {
	readonly defaultValue: unknown;
	readonly values: readonly string[];
	/** True when the schema accepts keys it doesn't list below this one (records, arrays, free objects). */
	readonly open: boolean;
	/** True when the schema lists keys below this one. */
	readonly hasChildren: boolean;
	readonly deprecated: boolean;
}

export interface CodeFacts {
	readonly settings: ReadonlyMap<string, SettingFact>;
	readonly cliFlags: ReadonlySet<string>;
	readonly subcommands: ReadonlySet<string>;
	/** `<subcommand> <action>` pairs that help text or a parser names, such as `storage status`. */
	readonly subcommandActions: ReadonlySet<string>;
	/** Flags each `atomic snapshots` subcommand parses, when the CLI has that command. */
	readonly snapshotFlags: ReadonlyMap<string, ReadonlySet<string>>;
	readonly worktreeSubcommands: ReadonlySet<string>;
	/** Variables the shipped source reads. */
	readonly envVars: ReadonlySet<string>;
	/** Variables only tests read; a contributor guide may name them. */
	readonly testEnvVars: ReadonlySet<string>;
	readonly rpcCommands: ReadonlySet<string>;
	readonly slashCommands: ReadonlySet<string>;
	readonly extensionEvents: ReadonlySet<string>;
	readonly keybindingIds: ReadonlySet<string>;
	/** Script names by package name; the root package is listed under its own name too. */
	readonly npmScripts: ReadonlyMap<string, ReadonlySet<string>>;
	readonly rootPackage: string;
	readonly fileExists: (repoRelativePath: string) => boolean;
}

export interface Exceptions {
	/** Names, flags or commands the docs may use, each mapped to the reason the code can't show it. */
	readonly [check: string]: Readonly<Record<string, string>>;
}

export interface Finding {
	readonly file: string;
	readonly line: number;
	readonly check: string;
	readonly message: string;
}

const DOCS_DIR = "packages/coding-agent/docs";
const REMOVAL_WORDS = /\b(?:unset|removed|no longer|ignored|renamed|retired|deprecated)\b/i;

// ---------------------------------------------------------------- Markdown

interface Line {
	readonly number: number;
	readonly text: string;
	/** Fence language when the line is inside a fenced code block, otherwise undefined. */
	readonly fence?: string;
}

function linesOf(doc: DocFile): Line[] {
	const lines: Line[] = [];
	let fence: { marker: string; lang: string } | undefined;
	doc.text.split("\n").forEach((text, index) => {
		const open = /^\s*(`{3,}|~{3,})\s*([\w+-]*)/.exec(text);
		if (open) {
			if (fence === undefined) {
				fence = { marker: open[1]![0]!, lang: open[2]!.toLowerCase() };
				return;
			}
			if (open[1]![0] === fence.marker) {
				fence = undefined;
				return;
			}
		}
		lines.push({ number: index + 1, text, ...(fence ? { fence: fence.lang } : {}) });
	});
	return lines;
}

function codeSpans(text: string): string[] {
	return [...text.matchAll(/(`+)(.+?)\1/g)].map((match) => match[2]!.trim());
}

function tableCells(row: string): string[] {
	const body = row.trim().replace(/^\|/, "").replace(/\|$/, "");
	const cells: string[] = [];
	let cell = "";
	let inCode = false;
	for (let index = 0; index < body.length; index++) {
		const char = body[index]!;
		if (char === "\\" && body[index + 1] === "|") {
			cell += "|";
			index++;
			continue;
		}
		if (char === "`") inCode = !inCode;
		if (char === "|" && !inCode) {
			cells.push(cell.trim());
			cell = "";
		} else cell += char;
	}
	cells.push(cell.trim());
	return cells;
}

interface Table {
	readonly header: string[];
	readonly rows: { readonly line: number; readonly cells: string[] }[];
}

function tablesOf(lines: readonly Line[]): Table[] {
	const tables: Table[] = [];
	let run: Line[] = [];
	const flush = () => {
		if (run.length >= 2 && /^\s*\|?\s*:?-{3,}/.test(run[1]!.text)) {
			tables.push({
				header: tableCells(run[0]!.text),
				rows: run.slice(2).map((line) => ({ line: line.number, cells: tableCells(line.text) })),
			});
		}
		run = [];
	};
	for (const line of lines) {
		if (line.fence === undefined && line.text.trimStart().startsWith("|")) run.push(line);
		else flush();
	}
	flush();
	return tables;
}

/** The anchor Mintlify gives a heading. */
export function headingSlug(heading: string): string {
	return heading
		.replace(/`/g, "")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.trim()
		.toLowerCase()
		.replace(/[^\w\s-]/g, "")
		.replace(/\s+/g, "-");
}

// ---------------------------------------------------------------- checks

function isShellFence(fence: string | undefined): boolean {
	return fence !== undefined && ["", "bash", "sh", "shell", "console", "zsh", "powershell", "pwsh", "text"].includes(fence);
}

/** Text of `atomic …` commands on a line: a shell line in a fence, or inline code that starts with `atomic `. */
function atomicCommands(line: Line): string[] {
	if (line.fence !== undefined) {
		if (!isShellFence(line.fence)) return [];
		const command = line.text.trim().replace(/^\$\s+/, "").split(" # ")[0]!;
		return /^atomic\s/.test(command) ? [command] : [];
	}
	return codeSpans(line.text).filter((span) => /^atomic\s/.test(span));
}

function checkAnchors(docs: readonly DocFile[], findings: Finding[]): void {
	const anchors = new Map<string, Set<string>>();
	const routeOf = (file: string) => {
		const route = `/${path.posix.relative(DOCS_DIR, file).replace(/\.mdx?$/, "")}`;
		return route === "/index" ? "/" : route.replace(/\/index$/, "");
	};
	const pages = docs.filter((doc) => doc.path.startsWith(`${DOCS_DIR}/`) && !doc.path.includes("/."));
	for (const doc of pages) {
		const ids = new Set<string>();
		for (const line of linesOf(doc)) {
			if (line.fence !== undefined) continue;
			const heading = /^#{1,6}\s+(.*?)\s*(?:\{#([\w-]+)\})?\s*$/.exec(line.text);
			if (heading) {
				ids.add(headingSlug(heading[1]!));
				if (heading[2]) ids.add(heading[2]);
			}
			for (const match of line.text.matchAll(/<(?:div|a|span)\b[^>]*\bid="([^"]+)"/g)) ids.add(match[1]!);
		}
		anchors.set(routeOf(doc.path), ids);
	}
	for (const doc of pages) {
		const here = routeOf(doc.path);
		for (const line of linesOf(doc)) {
			if (line.fence !== undefined) continue;
			for (const match of line.text.matchAll(/\]\(([^)\s]*#[^)\s]*)\)|href="([^"]*#[^"]*)"/g)) {
				const target = match[1] ?? match[2]!;
				if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
				const [rawPage, fragment] = target.split("#", 2) as [string, string];
				let page = rawPage === "" ? here : rawPage.replace(/\.mdx?$/, "");
				if (!page.startsWith("/")) page = path.posix.normalize(path.posix.join(path.posix.dirname(here), page));
				const ids = anchors.get(page);
				if (ids === undefined || ids.has(fragment)) continue;
				findings.push({
					file: doc.path,
					line: line.number,
					check: "anchor",
					message: `#${fragment} doesn't match a heading or id on ${page}. Link to an existing heading, or add {#${fragment}} to the heading you mean.`,
				});
			}
		}
	}
}

function parseDefaultCell(cell: string): { kind: "unset" } | { kind: "value"; value: unknown } | { kind: "text" } {
	const spans = codeSpans(cell);
	if (spans.length === 0) {
		return /^(?:unset|none|—|-|not set)\b/i.test(cell.trim()) || cell.trim() === "" ? { kind: "unset" } : { kind: "text" };
	}
	try {
		return { kind: "value", value: JSON.parse(spans[0]!) };
	} catch {
		return { kind: "text" };
	}
}

function checkSettings(facts: CodeFacts, doc: DocFile, lines: readonly Line[], findings: Finding[]): void {
	for (const table of tablesOf(lines)) {
		if (!/^settings?$/i.test(table.header[0] ?? "")) continue;
		const keyOf = (cell: string) => codeSpans(cell).filter((span) => /^[$A-Za-z][\w.]*$/.test(span) && span !== span.toUpperCase());
		const keys = table.rows.flatMap((row) => keyOf(row.cells[0] ?? ""));
		// A table of another file's options (intercom.json, mcp.json, web-search.json) names few settings.json keys.
		if (keys.length > 0 && keys.filter((key) => facts.settings.has(key)).length * 2 < keys.length) continue;
		const defaultColumn = table.header.findIndex((cell) => /^default/i.test(cell));
		const typeColumn = table.header.findIndex((cell) => /^type$/i.test(cell));
		for (const row of table.rows) {
			for (const key of keyOf(row.cells[0] ?? "")) {
				const fact = facts.settings.get(key);
				if (fact === undefined) {
					const parent = facts.settings.get(key.split(".").slice(0, -1).join("."));
					if (parent?.open) continue;
					findings.push({
						file: doc.path,
						line: row.line,
						check: "setting",
						message: `\`${key}\` is not a key in schemas/settings.schema.json. Fix the name, or add the setting to settings-schema.ts and run npm run generate:schemas.`,
					});
					continue;
				}
				if (defaultColumn >= 0 && row.cells[defaultColumn] !== undefined) {
					const cell = parseDefaultCell(row.cells[defaultColumn]!);
					const code = fact.defaultValue;
					const codeShown = JSON.stringify(code);
					if (cell.kind === "value" && code !== undefined && JSON.stringify(cell.value) !== codeShown) {
						findings.push({
							file: doc.path,
							line: row.line,
							check: "setting default",
							message: `\`${key}\` is documented with default ${JSON.stringify(cell.value)}, but the code default is ${codeShown}.`,
						});
					}
					if (cell.kind === "unset" && code !== undefined && (typeof code !== "object" || code === null)) {
						findings.push({
							file: doc.path,
							line: row.line,
							check: "setting default",
							message: `\`${key}\` is documented as unset by default, but the code default is ${codeShown}.`,
						});
					}
				}
				if (typeColumn >= 0 && fact.values.length > 0) {
					const listed = [...(row.cells[typeColumn] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
					const expected = [...fact.values].sort().join(", ");
					if (listed.length > 0 && [...new Set(listed)].sort().join(", ") !== expected) {
						findings.push({
							file: doc.path,
							line: row.line,
							check: "setting values",
							message: `\`${key}\` lists ${[...new Set(listed)].sort().join(", ")}, but the schema accepts ${expected}.`,
						});
					}
				}
			}
		}
	}
}

function checkCommands(facts: CodeFacts, exceptions: Exceptions, doc: DocFile, line: Line, findings: Finding[]): void {
	const allowedCommands = exceptions.commands ?? {};
	const allowedFlags = exceptions.flags ?? {};
	for (const command of atomicCommands(line)) {
		const words = /^atomic ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?(?=\s|$)/.exec(command);
		const removal = REMOVAL_WORDS.test(line.text);
		if (words && !removal) {
			const [, top, action] = words as unknown as [string, string, string | undefined];
			if (!facts.subcommands.has(top) && !(top in allowedCommands)) {
				findings.push({
					file: doc.path,
					line: line.number,
					check: "subcommand",
					message: `\`atomic ${top}\` is not a command the CLI dispatches.`,
				});
				continue;
			}
			const hasActions = [...facts.subcommandActions].some((pair) => pair.startsWith(`${top} `));
			if (
				action !== undefined &&
				hasActions &&
				!facts.subcommandActions.has(`${top} ${action}`) &&
				!(`${top} ${action}` in allowedCommands)
			) {
				findings.push({
					file: doc.path,
					line: line.number,
					check: "subcommand",
					message: `\`atomic ${top} ${action}\` is not an action of \`atomic ${top}\` in its help text or parser.`,
				});
			}
		}
		const snapshots = /^atomic snapshots ((?:base )?[a-z-]+)/.exec(command);
		const scoped = snapshots ? facts.snapshotFlags.get(snapshots[1]!) : undefined;
		for (const match of command.matchAll(/(?<![\w-])(--[a-z][a-z0-9]*(?:-[a-z0-9]+)*)/g)) {
			const flag = match[1]!;
			if (flag in allowedFlags || flag === "--help") continue;
			if (!facts.cliFlags.has(flag)) {
				findings.push({
					file: doc.path,
					line: line.number,
					check: "flag",
					message: `\`${flag}\` is not parsed anywhere in the CLI.`,
				});
			} else if (
				snapshots &&
				scoped !== undefined &&
				!scoped.has(flag) &&
				!(flag === "--worktree" && facts.worktreeSubcommands.has(snapshots[1]!.split(" ")[0]!))
			) {
				findings.push({
					file: doc.path,
					line: line.number,
					check: "flag",
					message: `\`atomic snapshots ${snapshots[1]}\` doesn't accept \`${flag}\`.`,
				});
			}
		}
	}
}

function checkEnvVars(facts: CodeFacts, exceptions: Exceptions, doc: DocFile, line: Line, findings: Finding[]): void {
	if (REMOVAL_WORDS.test(line.text)) return;
	const allowed = exceptions.env ?? {};
	const text = line.fence === undefined ? codeSpans(line.text).join(" ") : line.text;
	for (const match of new Set([...text.matchAll(/\b((?:ATOMIC|PI)_[A-Z0-9]+(?:_[A-Z0-9]+)*)\b/g)].map((m) => m[1]!))) {
		if (facts.envVars.has(match) || facts.testEnvVars.has(match) || match in allowed) continue;
		if (match.startsWith("PI_") && facts.envVars.has(`ATOMIC_${match.slice(3)}`)) continue;
		findings.push({
			file: doc.path,
			line: line.number,
			check: "env",
			message: `\`${match}\` is not read anywhere in the source.`,
		});
	}
}

function checkRpc(facts: CodeFacts, doc: DocFile, lines: readonly Line[], findings: Finding[]): void {
	const documented = new Map<string, number>();
	const internal = new Set<string>();
	let inCommands = false;
	for (const line of lines) {
		if (line.fence !== undefined) continue;
		if (line.text.startsWith("## ")) inCommands = line.text.trim() === "## Commands";
		else if (inCommands) {
			const heading = /^#{3,5} `?([a-z][a-z_]*)`?\s*$/.exec(line.text);
			if (heading && (heading[1]!.includes("_") || facts.rpcCommands.has(heading[1]!))) {
				documented.set(heading[1]!, line.number);
			}
		}
		if (/internal/i.test(line.text) && line.text.includes("RpcCommand")) {
			for (const match of line.text.matchAll(/`([a-z][a-z_]*)\*?`/g)) internal.add(match[1]!);
		}
	}
	for (const [name, line] of documented) {
		if (!facts.rpcCommands.has(name)) {
			findings.push({ file: doc.path, line, check: "rpc", message: `\`${name}\` is not in the RpcCommand union.` });
		}
	}
	for (const name of facts.rpcCommands) {
		if (documented.has(name) || internal.has(name) || [...internal].some((p) => p.endsWith("_") && name.startsWith(p))) {
			continue;
		}
		findings.push({
			file: doc.path,
			line: 1,
			check: "rpc",
			message: `RPC command \`${name}\` has no heading under "## Commands" and isn't listed as internal.`,
		});
	}
}

function checkSlashCommands(
	facts: CodeFacts,
	exceptions: Exceptions,
	doc: DocFile,
	lines: readonly Line[],
	findings: Finding[],
): void {
	for (const table of tablesOf(lines)) {
		for (const row of table.rows) {
			for (const span of codeSpans(row.cells[0] ?? "")) {
				const name = /^\/([a-z][a-z0-9-]*)(?:\s|$)/.exec(span)?.[1];
				if (name === undefined || facts.slashCommands.has(name) || name in (exceptions.slashCommands ?? {})) continue;
				findings.push({
					file: doc.path,
					line: row.line,
					check: "slash command",
					message: `\`/${name}\` is not a built-in, bundled or registered command.`,
				});
			}
		}
	}
}

function checkEvents(facts: CodeFacts, doc: DocFile, lines: readonly Line[], findings: Finding[]): void {
	for (const line of lines) {
		if (line.fence !== undefined) continue;
		const heading = /^### (.+?)(?:\s*\{#.*\})?$/.exec(line.text);
		if (!heading) continue;
		for (const name of heading[1]!.match(/[a-z]+(?:_[a-z]+)+/g) ?? []) {
			if (!facts.extensionEvents.has(name)) {
				findings.push({ file: doc.path, line: line.number, check: "event", message: `\`${name}\` is not an ExtensionAPI.on event.` });
			}
		}
	}
	for (const name of facts.extensionEvents) {
		if (!doc.text.includes(`\`${name}\``) && !new RegExp(`^#+ .*\\b${name}\\b`, "m").test(doc.text)) {
			findings.push({ file: doc.path, line: 1, check: "event", message: `Extension event \`${name}\` is not documented here.` });
		}
	}
}

function checkKeybindings(facts: CodeFacts, doc: DocFile, lines: readonly Line[], findings: Finding[]): void {
	for (const table of tablesOf(lines)) {
		if (!/^keybinding id/i.test(table.header[0] ?? "")) continue;
		for (const row of table.rows) {
			for (const id of codeSpans(row.cells[0] ?? "").filter((span) => /^[a-z]+(?:\.[A-Za-z0-9]+)+$/.test(span))) {
				if (!facts.keybindingIds.has(id)) {
					findings.push({ file: doc.path, line: row.line, check: "keybinding", message: `\`${id}\` is not a keybinding ID.` });
				}
			}
		}
	}
}

function packageOf(file: string): string | undefined {
	const match = /^packages\/([^/]+)\//.exec(file);
	return match ? `packages/${match[1]}` : undefined;
}

function checkScriptsAndPaths(facts: CodeFacts, doc: DocFile, line: Line, findings: Finding[]): void {
	const isUserGuide = doc.path.startsWith(`${DOCS_DIR}/`);
	if (line.fence === undefined || isShellFence(line.fence)) {
		const text = line.fence === undefined ? codeSpans(line.text).join("\n") : line.text;
		for (const match of text.matchAll(/npm run ([a-z][\w:.-]*\w)(?:\s+--workspace[= ]([@\w/.-]*\w))?/g)) {
			const [, script, workspace] = match as unknown as [string, string, string | undefined];
			const names = workspace !== undefined ? [workspace] : [facts.rootPackage, ...facts.npmScripts.keys()];
			if (names.some((name) => facts.npmScripts.get(name)?.has(script))) continue;
			findings.push({
				file: doc.path,
				line: line.number,
				check: "npm script",
				message: `\`npm run ${script}\` names no script in ${workspace ?? "any package.json"}.`,
			});
		}
	}
	if (line.fence !== undefined || isUserGuide) return;
	const pkg = packageOf(doc.path);
	const dir = path.posix.dirname(doc.path);
	const candidates: string[] = [];
	for (const match of line.text.matchAll(/\]\((?!https?:|mailto:|#|\/)([^)\s#?]+)(?:[#?][^)\s]*)?\)/g)) {
		candidates.push(path.posix.normalize(path.posix.join(dir, match[1]!)));
	}
	for (const span of codeSpans(line.text)) {
		if (!/^(?:packages|scripts|test|crates|docs|\.github)\/[\w./-]+$/.test(span) || /[A-Z]{3,}/.test(span)) continue;
		const target = span.replace(/\/$/, "");
		const roots = ["", ...(pkg ? [`${pkg}/`] : [])];
		if (!roots.some((root) => facts.fileExists(`${root}${target}`))) candidates.push(target);
	}
	for (const target of candidates) {
		if (facts.fileExists(target) || (pkg && facts.fileExists(`${pkg}/${target}`))) continue;
		findings.push({ file: doc.path, line: line.number, check: "path", message: `\`${target}\` doesn't exist in the repository.` });
	}
}

/** Every settings.json key the schema lists is on settings.md, unless an exception says why not. */
function checkSettingsCoverage(facts: CodeFacts, docs: readonly DocFile[], exceptions: Exceptions, findings: Finding[]): void {
	const page = docs.find((doc) => doc.path === `${DOCS_DIR}/settings.md`);
	if (page === undefined) return;
	const allowed = exceptions.undocumentedSettings ?? {};
	for (const [key, fact] of facts.settings) {
		if (key.startsWith("$") || fact.deprecated || (fact.hasChildren && !fact.open) || key in allowed) continue;
		if (/^(?:storage|sessions\.storage)\./.test(key)) continue; // documented with the storage adapters
		if (page.text.includes(`\`${key}\``)) continue;
		// A nested key counts as documented when its parent's row names it, as in "`snapshots.s3` … `region` …".
		const parent = key.slice(0, key.lastIndexOf("."));
		const leaf = key.slice(key.lastIndexOf(".") + 1);
		if (parent && page.text.split("\n").some((row) => row.includes(`\`${parent}\``) && row.includes(`\`${leaf}\``))) {
			continue;
		}
		findings.push({
			file: page.path,
			line: 1,
			check: "setting coverage",
			message: `Setting \`${key}\` is in the schema but not on this page. Document it, or add it with the reason to docs-facts-exceptions.json (undocumentedSettings).`,
		});
	}
}

/** Every variable the shipped source reads is named in some doc, unless an exception says it's internal. */
function checkEnvCoverage(facts: CodeFacts, docs: readonly DocFile[], exceptions: Exceptions, findings: Finding[]): void {
	const allowed = exceptions.internalEnv ?? {};
	const everything = docs.map((doc) => doc.text).join("\n");
	for (const name of facts.envVars) {
		// ATOMIC_TEST_* variables are hooks the test suites set in shipped code paths; users never set them.
		if (name in allowed || name.includes("_TEST_") || everything.includes(name)) continue;
		if (name.startsWith("PI_") && facts.envVars.has(`ATOMIC_${name.slice(3)}`)) continue;
		findings.push({
			file: `${DOCS_DIR}/environment-variables.md`,
			line: 1,
			check: "env coverage",
			message: `\`${name}\` is read by the source but named in no doc. Document it, or add it to docs-facts-exceptions.json (internalEnv) with the reason users don't set it.`,
		});
	}
}

/** An exception the code or docs no longer need goes, so the list stays short and true. */
function checkStaleExceptions(facts: CodeFacts, docs: readonly DocFile[], exceptions: Exceptions, findings: Finding[]): void {
	const everything = docs.map((doc) => doc.text).join("\n");
	const stillNeeded: Record<string, (name: string) => boolean> = {
		internalEnv: (name) => facts.envVars.has(name) && !everything.includes(name),
		undocumentedSettings: (name) => facts.settings.has(name),
	};
	for (const [check, entries] of Object.entries(exceptions)) {
		for (const name of Object.keys(entries)) {
			const needed = stillNeeded[check] ?? ((value: string) => everything.includes(value));
			if (needed(name)) continue;
			findings.push({
				file: "packages/coding-agent/scripts/docs-facts-exceptions.json",
				line: 1,
				check: "stale exception",
				message: `The ${check} exception for \`${name}\` is no longer needed. Remove it.`,
			});
		}
	}
}

/** Checks every doc against the code facts and returns what doesn't match. */
export function checkDocs(facts: CodeFacts, docs: readonly DocFile[], exceptions: Exceptions = {}): Finding[] {
	const findings: Finding[] = [];
	checkAnchors(docs, findings);
	checkSettingsCoverage(facts, docs, exceptions, findings);
	checkEnvCoverage(facts, docs, exceptions, findings);
	checkStaleExceptions(facts, docs, exceptions, findings);
	for (const doc of docs) {
		const lines = linesOf(doc);
		checkSettings(facts, doc, lines, findings);
		if (doc.path.endsWith("docs/rpc/protocol.md")) checkRpc(facts, doc, lines, findings);
		if (doc.path.endsWith("docs/slash-commands.md")) checkSlashCommands(facts, exceptions, doc, lines, findings);
		if (doc.path.endsWith("docs/extensions/events.md")) checkEvents(facts, doc, lines, findings);
		checkKeybindings(facts, doc, lines, findings);
		for (const line of lines) {
			checkCommands(facts, exceptions, doc, line, findings);
			checkEnvVars(facts, exceptions, doc, line, findings);
			checkScriptsAndPaths(facts, doc, line, findings);
		}
	}
	return findings;
}

// ---------------------------------------------------------------- reading the repository

const SKIPPED_DIRS = new Set([
	"node_modules",
	"dist",
	".git",
	"target",
	"fixtures",
	"examples",
	"test",
	"tests",
	"__tests__",
]);
/** Build and maintenance scripts are not the shipped CLI, so their flags and variables don't count. */
const SOURCE_SKIPPED_DIRS = new Set([...SKIPPED_DIRS, "scripts"]);

function walk(root: string, dir: string, accept: (file: string) => boolean, skip = SKIPPED_DIRS): string[] {
	const files: string[] = [];
	const full = path.join(root, dir);
	if (!existsSync(full)) return files;
	for (const entry of readdirSync(full, { withFileTypes: true })) {
		const relative = path.posix.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (!skip.has(entry.name) && !entry.name.startsWith(".")) files.push(...walk(root, relative, accept, skip));
		} else if (accept(relative)) files.push(relative);
	}
	return files;
}

/** Reads the docs the check covers: the docs site, every README, the contributor guides, and docs/*.md. */
export function loadDocs(repoRoot: string): DocFile[] {
	const read = (file: string): DocFile => ({ path: file, text: readFileSync(path.join(repoRoot, file), "utf8") });
	const site = walk(repoRoot, DOCS_DIR, (file) => /\.mdx?$/.test(file) && !file.endsWith("changelog.mdx"));
	const readmes = walk(repoRoot, "packages", (file) => file.endsWith("/README.md"), new Set([...SKIPPED_DIRS, "docs"]));
	const guides = ["README.md", "CONTRIBUTING.md", "DEV_SETUP.md", "SECURITY.md"].filter((file) =>
		existsSync(path.join(repoRoot, file)),
	);
	const repoDocs = walk(repoRoot, "docs", (file) => file.endsWith(".md"));
	return [...site, ...readmes, ...guides, ...repoDocs].map(read);
}

function stripComment(line: string): string {
	const trimmed = line.trimStart();
	return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*") ? "" : line;
}

function flatten(value: unknown, prefix: string, out: Map<string, unknown>): void {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return;
	for (const [key, child] of Object.entries(value)) {
		const name = prefix ? `${prefix}.${key}` : key;
		out.set(name, child);
		flatten(child, name, out);
	}
}

interface JsonSchema {
	readonly $ref?: string;
	readonly default?: unknown;
	readonly const?: unknown;
	readonly enum?: readonly unknown[];
	readonly anyOf?: readonly JsonSchema[];
	readonly oneOf?: readonly JsonSchema[];
	readonly type?: string | readonly string[];
	readonly properties?: Readonly<Record<string, JsonSchema>>;
	readonly additionalProperties?: unknown;
	readonly $defs?: Readonly<Record<string, JsonSchema>>;
}

function settingsFacts(repoRoot: string): Map<string, SettingFact> {
	const schema = JSON.parse(
		readFileSync(path.join(repoRoot, "packages/coding-agent/schemas/settings.schema.json"), "utf8"),
	) as JsonSchema;
	const defs = schema.$defs ?? {};
	const defaults = new Map<string, unknown>();
	flatten(SETTINGS_DEFAULTS, "", defaults);
	const deref = (node: JsonSchema): JsonSchema => (node.$ref ? (defs[node.$ref.split("/").pop()!] ?? {}) : node);
	const literals = (node: JsonSchema): string[] => {
		const resolved = deref(node);
		return [
			...(typeof resolved.const === "string" ? [resolved.const] : []),
			...(resolved.enum ?? []).filter((value): value is string => typeof value === "string"),
			...[...(resolved.anyOf ?? []), ...(resolved.oneOf ?? [])].flatMap(literals),
		];
	};
	const settings = new Map<string, SettingFact>();
	const visit = (node: JsonSchema, name: string) => {
		const resolved = deref(node);
		const variants = [resolved, ...[...(resolved.anyOf ?? []), ...(resolved.oneOf ?? [])].map(deref)];
		let open = false;
		let hasChildren = false;
		for (const variant of variants) {
			if (variant.properties) {
				hasChildren = true;
				for (const [key, child] of Object.entries(variant.properties)) visit(child, name ? `${name}.${key}` : key);
			} else if (variant.type === "object" || variant.type === "array" || variant.additionalProperties !== undefined) {
				open = true;
			}
		}
		if (name) {
			settings.set(name, {
				defaultValue: defaults.has(name) ? defaults.get(name) : resolved.default,
				values: [...new Set(literals(resolved))],
				open,
				hasChildren,
				deprecated: (resolved as { deprecated?: boolean }).deprecated === true,
			});
		}
	};
	visit(schema, "");
	return settings;
}

/** Reads the facts the docs are checked against from the source tree. */
export function collectCodeFacts(repoRoot: string): CodeFacts {
	const text = (file: string) => {
		const full = path.join(repoRoot, file);
		return existsSync(full) ? readFileSync(full, "utf8") : "";
	};
	const sources = walk(
		repoRoot,
		"packages",
		(file) => /\.(?:ts|mts|js|mjs)$/.test(file) && !/\.(?:test|spec|d)\.[mc]?[tj]s$/.test(file),
		SOURCE_SKIPPED_DIRS,
	);
	const rust = walk(repoRoot, "crates", (file) => file.endsWith(".rs"));
	const installers = ["install.sh", "install.ps1"].filter((file) => existsSync(path.join(repoRoot, file)));
	const tests = [
		...walk(repoRoot, "packages", (file) => /\.(?:test)\.[mc]?[tj]s$/.test(file), new Set(["node_modules", "dist", ".git"])),
		...walk(repoRoot, "test", (file) => /\.[mc]?[tj]s$/.test(file), new Set(["node_modules", "dist", ".git"])),
	];

	const cliFlags = new Set<string>();
	const envVars = new Set<string>();
	const slashCommands = new Set<string>();
	const subcommandActions = new Set<string>();
	for (const file of [...sources, ...rust, ...installers]) {
		for (const raw of text(file).split("\n")) {
			const line = stripComment(raw);
			if (!line) continue;
			for (const match of line.matchAll(/(?<![\w-])(--[a-z][a-z0-9]*(?:-[a-z0-9]+)*)/g)) cliFlags.add(match[1]!);
			for (const match of line.matchAll(/registerFlag\(\s*["']([a-z][\w-]*)["']/g)) cliFlags.add(`--${match[1]}`);
			for (const match of line.matchAll(/\b((?:ATOMIC|PI)_[A-Z0-9]+(?:_[A-Z0-9]+)*)\b/g)) {
				const before = line.slice(Math.max(0, match.index! - 12), match.index);
				// A warning or error code such as { code: "ATOMIC_SESSION_TORN_LINE" } is not a variable.
				if (/code:\s*["'`]$/.test(before)) continue;
				if (/(?:["'`]|[eE]nv\.|[eE]nv\[|\$env:|\$\{?|getenv\(|var\()$/.test(before)) envVars.add(match[1]!);
			}
			for (const match of line.matchAll(/\$\{(?:ENV_PREFIX|APP_PREFIX|APP_NAME\.toUpperCase\(\))\}_([A-Z0-9_]+)/g)) {
				envVars.add(`ATOMIC_${match[1]}`);
			}
			for (const match of line.matchAll(/(?:getAtomicEnvValue|getTuiEnvValue)\(\s*["'`]([A-Z0-9_]+)["'`]/g)) {
				envVars.add(`ATOMIC_${match[1]}`);
				envVars.add(`PI_${match[1]}`);
			}
			for (const match of line.matchAll(/readSubagentEnv\(\s*["'`]([A-Z0-9_]+)["'`]/g)) envVars.add(`ATOMIC_SUBAGENT_${match[1]}`);
			for (const match of line.matchAll(/registerCommand\(\s*["']([a-z][\w:-]*)["']/g)) slashCommands.add(match[1]!);
			for (const match of line.matchAll(/\bbare\(\s*["']([a-z][\w-]*)["']/g)) slashCommands.add(match[1]!);
			if (line.includes("UNLISTED_COMMANDS")) for (const match of line.matchAll(/["']([a-z][\w-]*)["']/g)) slashCommands.add(match[1]!);
			for (const match of line.matchAll(/(?:\$\{APP_NAME\}|\batomic) ([a-z][a-z-]*) ([a-z][a-z-]*)/g)) {
				subcommandActions.add(`${match[1]} ${match[2]}`);
			}
		}
	}
	const testEnvVars = new Set<string>();
	for (const file of tests) {
		for (const match of text(file).matchAll(/\b((?:ATOMIC|PI)_[A-Z0-9]+(?:_[A-Z0-9]+)*)\b/g)) testEnvVars.add(match[1]!);
	}

	const subcommands = new Set<string>();
	for (const file of [
		"packages/coding-agent/src/main.ts",
		"packages/coding-agent/src/cli.ts",
		"packages/coding-agent/src/package-manager-cli-parser.ts",
		"packages/coding-agent/src/package-manager-cli.ts",
		"packages/coding-agent/src/config-command-parser.ts",
	]) {
		for (const line of text(file).split("\n")) {
			for (const match of line.matchAll(/(?:args\[0\]|command|subcommand|rawCommand|first|name)\s*===\s*["']([a-z][a-z-]*)["']/g)) {
				subcommands.add(match[1]!);
			}
			for (const match of line.matchAll(/case\s+["']([a-z][a-z-]*)["']\s*:/g)) subcommands.add(match[1]!);
			if (/COMMAND_NAMES/.test(line) && line.includes("new Set")) {
				for (const match of line.matchAll(/["']([a-z][a-z-]*)["']/g)) subcommands.add(match[1]!);
			}
		}
	}

	const snapshotFlags = new Map<string, Set<string>>();
	const snapshotsCli = text("packages/coding-agent/src/cli/snapshots-command.ts");
	const worktreeList = /WORKTREE_SUBCOMMANDS[^=]*=\s*new Set\(\[([^\]]*)\]/.exec(snapshotsCli);
	const blocks = [...snapshotsCli.matchAll(/if \(subcommand === "([a-z-]+)"\)/g)];
	blocks.forEach((block, index) => {
		const body = snapshotsCli.slice(block.index, blocks[index + 1]?.index ?? snapshotsCli.length);
		const add = (name: string, part: string) => {
			const flags = snapshotFlags.get(name) ?? new Set<string>();
			for (const match of part.matchAll(/"(--[a-z-]+)"/g)) flags.add(match[1]!);
			snapshotFlags.set(name, flags);
		};
		if (block[1] !== "base") return add(block[1]!, body);
		const actions = [...body.matchAll(/if \(action === "[a-z]+"(?: \|\| action === "[a-z]+")*\)/g)];
		actions.forEach((action, at) => {
			const part = body.slice(action.index, actions[at + 1]?.index ?? body.length);
			for (const name of action[0].match(/"([a-z]+)"/g) ?? []) add(`base ${name.slice(1, -1)}`, part);
		});
	});

	const rpcTypes = text("packages/coding-agent/src/modes/rpc/rpc-types.ts");
	const rpcUnion = /^export type RpcCommand =([\s\S]*?)\n(?=[^\t |\n])/m.exec(rpcTypes)?.[1] ?? "";
	const rpcCommands = new Set([...rpcUnion.matchAll(/type: "([a-z_]+)"/g)].map((match) => match[1]!));

	const commandNames = text("packages/tui/src/builtin-command-names.ts");
	for (const match of commandNames.matchAll(/"([a-z][a-z-]*)"/g)) slashCommands.add(match[1]!);

	const extensionEvents = new Set(
		[...text("packages/coding-agent/src/core/extensions/api-types.ts").matchAll(/event: "([a-z_]+)"/g)].map((m) => m[1]!),
	);
	const keybindingIds = new Set(
		[
			...text("packages/tui/src/keybindings.ts").matchAll(/"((?:tui|app)\.[\w.]+)":\s*\{/g),
			...text("packages/coding-agent/src/core/keybindings.ts").matchAll(/"((?:tui|app)\.[\w.]+)":\s*\{/g),
		].map((match) => match[1]!),
	);

	const npmScripts = new Map<string, Set<string>>();
	const manifests = ["package.json", ...walk(repoRoot, "packages", (file) => /^packages\/[^/]+\/package\.json$/.test(file))];
	let rootPackage = "";
	for (const file of manifests) {
		const manifest = JSON.parse(text(file)) as { name?: string; scripts?: Record<string, string> };
		const name = manifest.name ?? file;
		if (file === "package.json") rootPackage = name;
		npmScripts.set(name, new Set(Object.keys(manifest.scripts ?? {})));
	}

	return {
		settings: settingsFacts(repoRoot),
		cliFlags,
		subcommands,
		subcommandActions,
		snapshotFlags,
		worktreeSubcommands: new Set([...(worktreeList?.[1] ?? "").matchAll(/"([a-z-]+)"/g)].map((m) => m[1]!)),
		envVars,
		testEnvVars,
		rpcCommands,
		slashCommands,
		extensionEvents,
		keybindingIds,
		npmScripts,
		rootPackage,
		fileExists: (file) => existsSync(path.join(repoRoot, file)),
	};
}

function main(): void {
	const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
	const exceptionsFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "docs-facts-exceptions.json");
	const exceptions = JSON.parse(readFileSync(exceptionsFile, "utf8")) as Exceptions;
	const docs = loadDocs(repoRoot);
	const findings = checkDocs(collectCodeFacts(repoRoot), docs, exceptions);
	if (findings.length === 0) {
		console.log(`Docs facts check passed (${docs.length} files).`);
		return;
	}
	for (const finding of findings) console.error(`${finding.file}:${finding.line}: [${finding.check}] ${finding.message}`);
	console.error(
		`\nDocs facts check found ${findings.length} problem(s). Fix the doc, or the code it describes. If the code can't show a name (for example, a variable name a reader chooses), add it with the reason to packages/coding-agent/scripts/docs-facts-exceptions.json.`,
	);
	process.exitCode = 1;
}

if (import.meta.main) main();
