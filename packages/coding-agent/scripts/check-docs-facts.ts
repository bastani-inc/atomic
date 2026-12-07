#!/usr/bin/env bun
/**
 * Checks that the user docs name only things the code has: settings keys, defaults and values, `atomic` subcommands
 * and flags, environment variables, RPC commands, slash commands, extension events, keybinding IDs, npm scripts, repo
 * paths, and #anchors in links between docs pages. It also checks the other way: every setting and every variable the
 * source reads appears in the docs. It reads files as text and needs no build or network.
 *
 * Commands are read from shell code blocks and inline code that start with `atomic` (after any `NAME=value`
 * assignments), up to a pipe or command list; flags also from the first column of tables headed "Option" or "Flag"
 * on the CLI reference pages, or introduced by a sentence that names an `atomic` command. Not checked: commands run through another program (`npx`, `bunx`,
 * `xargs`), inside `$(…)`, or built from shell variables; flag values; the meaning of prose around them; and, on the
 * docs site, `npm run` without `--workspace`, which is the reader's own project. Variables read only by tests,
 * including Rust code that only test builds compile (items and module files under a `cfg` that needs `test`), don't
 * count as read, and exported constants named like variables (`PI_AI_VERSION`) aren't variables. Contributor guides
 * may also name variables the repository's scripts read, and build outputs docs-facts-generated-paths.json lists.
 *
 * Run it with `bun run scripts/check-docs-facts.ts` from packages/coding-agent (part of `npm run docs:check`); see
 * "Check docs against the code" in CONTRIBUTING.md. A name the code can't show, such as an example variable a reader
 * picks, goes in docs-facts-exceptions.json with the reason.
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

export interface Location {
	/** Repository-relative path with `/` separators. */
	readonly file: string;
	readonly line: number;
}

export interface CodeFacts {
	readonly settings: ReadonlyMap<string, SettingFact>;
	/** Flags Atomic's argument parsers, help text and extension flag registrations name. */
	readonly cliFlags: ReadonlySet<string>;
	readonly subcommands: ReadonlySet<string>;
	/** `<subcommand> <action>` pairs that help text or a parser names, such as `storage status`. */
	readonly subcommandActions: ReadonlySet<string>;
	/** Subcommands whose next word is a package source, not an action (`atomic install SOURCE`). */
	readonly sourceSubcommands: ReadonlySet<string>;
	/** Flags each `atomic snapshots` subcommand parses, when the CLI has that command. */
	readonly snapshotFlags: ReadonlyMap<string, ReadonlySet<string>>;
	readonly worktreeSubcommands: ReadonlySet<string>;
	/** Variables the shipped source reads, each with the first place that reads it. */
	readonly envReads: ReadonlyMap<string, string>;
	/** Variables the shipped source names in any other way, such as setting them for a child process. */
	readonly envNames: ReadonlySet<string>;
	/** Variables the tests read or set; a contributor guide may name them. */
	readonly testEnvVars: ReadonlySet<string>;
	/** Variables the repository's build and maintenance scripts read or set; a contributor guide may name them. */
	readonly scriptEnvVars: ReadonlySet<string>;
	/** Build outputs a doc may name though a fresh checkout lacks them: path pattern (`*` is one folder) -> the command that creates it. */
	readonly generatedPaths: ReadonlyMap<
		string,
		{
			readonly command: string;
			readonly line: number;
			/** The folders in the checkout the pattern names, each `*` replaced by an existing folder, such as `packages/ai/dist`. */
			readonly instances?: readonly string[];
		}
	>;
	/** The root .gitignore's patterns. */
	readonly gitignore: readonly string[];
	/** ATOMIC_ variables read through getEnvValue and its kin, which also read the legacy PI_ name. */
	readonly legacyAliased: ReadonlySet<string>;
	/** ATOMIC_ and PI_ names the source exports as constants, such as `PI_AI_VERSION`: code names, not variables. */
	readonly exportedConstants: ReadonlySet<string>;
	/** Where the code defines a setting (`setting:<key>`), RPC command (`rpc:<name>`) or extension event (`event:<name>`). */
	readonly definedAt: ReadonlyMap<string, Location>;
	readonly rpcCommands: ReadonlySet<string>;
	readonly slashCommands: ReadonlySet<string>;
	readonly extensionEvents: ReadonlySet<string>;
	readonly keybindingIds: ReadonlySet<string>;
	/** Script names by package name. */
	readonly npmScripts: ReadonlyMap<string, ReadonlySet<string>>;
	/** Package names by repository-relative directory, for `--workspace=packages/…`. */
	readonly packageDirs: ReadonlyMap<string, string>;
	readonly rootPackage: string;
	readonly fileExists: (repoRelativePath: string) => boolean;
}

export interface Exceptions {
	/** Names, flags or commands the docs may use, each mapped to the reason the code can't show it. */
	readonly [category: string]: Readonly<Record<string, string>>;
}

export interface Finding {
	readonly file: string;
	readonly line: number;
	readonly check: string;
	readonly message: string;
}

const DOCS_DIR = "packages/coding-agent/docs";
const EXCEPTIONS_FILE = "packages/coding-agent/scripts/docs-facts-exceptions.json";
const GENERATED_PATHS_FILE = "packages/coding-agent/scripts/docs-facts-generated-paths.json";
const REMOVAL_WORDS = /\b(?:unset|removed|no longer|ignored|renamed|retired|deprecated)\b/i;
const EXCEPTION_CATEGORIES = [
	"env",
	"internalEnv",
	"undocumentedSettings",
	"slashCommands",
	"commands",
	"flags",
] as const;
const ENV_NAME = /\b((?:ATOMIC|PI)_[A-Z0-9]+(?:_[A-Z0-9]+)*)\b/g;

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
	let continued: { number: number; text: string } | undefined;
	doc.text.split("\n").forEach((text, index) => {
		// A shell line ending in a backslash continues on the next line; check the whole command at its first line.
		if (fence !== undefined && continued !== undefined) {
			continued = { number: continued.number, text: `${continued.text.replace(/\\$/, "")} ${text.trim()}` };
			if (text.trimEnd().endsWith("\\")) return;
			lines.push({ number: continued.number, text: continued.text, fence: fence.lang });
			continued = undefined;
			return;
		}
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
		if (fence !== undefined && text.trimEnd().endsWith("\\")) {
			continued = { number: index + 1, text: text.trimEnd() };
			return;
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
	/** The prose line just before the table, which says what it lists. */
	readonly intro: string;
	readonly header: string[];
	readonly rows: { readonly line: number; readonly cells: string[] }[];
}

function tablesOf(lines: readonly Line[]): Table[] {
	const tables: Table[] = [];
	let run: Line[] = [];
	let intro = "";
	let lastProse = "";
	const flush = () => {
		if (run.length >= 2 && /^\s*\|?\s*:?-{3,}/.test(run[1]!.text)) {
			tables.push({
				intro,
				header: tableCells(run[0]!.text),
				rows: run.slice(2).map((line) => ({ line: line.number, cells: tableCells(line.text) })),
			});
		}
		run = [];
	};
	for (const line of lines) {
		if (line.fence === undefined && line.text.trimStart().startsWith("|")) {
			if (run.length === 0) intro = lastProse;
			run.push(line);
		} else {
			flush();
			if (line.fence === undefined && line.text.trim() !== "") lastProse = line.text;
		}
	}
	flush();
	return tables;
}

/** The anchor the docs site gives a heading. `collapseSpaces: false` gives the GitHub form, one hyphen per space. */
export function headingSlug(heading: string, collapseSpaces = true): string {
	return heading
		.replace(/`/g, "")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.trim()
		.toLowerCase()
		.replace(/[^\w\s-]/g, "")
		.replace(collapseSpaces ? /\s+/g : /\s/g, "-");
}

/** Splits a shell command into words, keeping quoted text in one word, and stops at a pipe or a command list. */
export function shellWords(command: string): string[] {
	const words: string[] = [];
	let word = "";
	let quote: string | undefined;
	let started = false;
	for (let index = 0; index < command.length; index++) {
		const char = command[index]!;
		if (quote !== undefined) {
			if (char === quote) quote = undefined;
			else word += char === "-" && word === "" ? "\u0000-" : char;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			started = true;
			continue;
		}
		if (/\s/.test(char)) {
			if (started) words.push(word);
			word = "";
			started = false;
			continue;
		}
		if (char === "|" || char === ";" || char === "&") break;
		if (char === "#" && !started) break;
		word += char;
		started = true;
	}
	if (started && word !== "") words.push(word);
	return words;
}

// ---------------------------------------------------------------- checks

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function editDistance(a: string, b: string): number {
	let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		for (let j = 1; j <= b.length; j++) {
			current[j] = Math.min(
				previous[j]! + 1,
				current[j - 1]! + 1,
				previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
		}
		previous = current;
	}
	return previous[b.length]!;
}

/** True when `long` is `short` followed by more words, as `--print-all` is `--print` plus `-all`. */
function extendsByWords(long: string, short: string): boolean {
	return long.length > short.length && long.startsWith(short) && /^[-_. ]/.test(long.slice(short.length));
}

/**
 * " Did you mean `x`?" for the closest known name within a few edits, else for the longest known name that the
 * unknown one shortens or extends by whole words, or "".
 */
function didYouMean(name: string, known: Iterable<string>, format = (value: string) => `\`${value}\``): string {
	let best: string | undefined;
	let bestDistance = Math.max(2, Math.floor(name.length / 4)) + 1;
	let related: string | undefined;
	for (const candidate of known) {
		const distance = editDistance(name, candidate);
		if (distance < bestDistance) {
			best = candidate;
			bestDistance = distance;
		}
		if (
			(extendsByWords(name, candidate) || extendsByWords(candidate, name)) &&
			candidate.length > (related?.length ?? 0)
		) {
			related = candidate;
		}
	}
	const suggestion = best ?? related;
	return suggestion === undefined ? "" : ` Did you mean ${format(suggestion)}?`;
}

function isShellFence(fence: string | undefined): boolean {
	return (
		fence !== undefined && ["", "bash", "sh", "shell", "console", "zsh", "powershell", "pwsh", "text"].includes(fence)
	);
}

/** Leading `NAME=value` assignments, as in `ATOMIC_DEBUG=1 atomic …`, which set the command's environment. */
const ASSIGNMENTS = /^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+)*/;

/** Text of `atomic …` commands on a line: a shell line in a fence, or inline code that starts with `atomic `. */
function atomicCommands(line: Line): string[] {
	const command = (text: string) =>
		text
			.trim()
			.replace(/^\$\s+/, "")
			.replace(ASSIGNMENTS, "");
	if (line.fence !== undefined) {
		if (!isShellFence(line.fence)) return [];
		const text = command(line.text);
		return /^atomic\s/.test(text) ? [text] : [];
	}
	return codeSpans(line.text)
		.map(command)
		.filter((span) => /^atomic\s/.test(span));
}

class Exempt {
	readonly used = new Set<string>();
	constructor(private readonly exceptions: Exceptions) {}

	/** True when an exception covers `name`; records that the exception suppressed a finding. */
	covers(category: string, name: string): boolean {
		if (!Object.hasOwn(this.exceptions[category] ?? {}, name)) return false;
		this.used.add(`${category}\u0000${name}`);
		return true;
	}
}

interface Context {
	readonly facts: CodeFacts;
	readonly exempt: Exempt;
	readonly findings: Finding[];
	/** Findings already reported, so a mistake repeated on one line is reported once. */
	readonly reported: Set<string>;
}

function report(context: Context, file: string, line: number, check: string, message: string): void {
	const key = [file, line, check, message].join("\u0000");
	if (context.reported.has(key)) return;
	context.reported.add(key);
	context.findings.push({ file, line, check, message });
}

function checkAnchors(context: Context, docs: readonly DocFile[]): void {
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
				ids.add(headingSlug(heading[1]!, false));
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
				report(
					context,
					doc.path,
					line.number,
					"anchor",
					`#${fragment} doesn't match a heading or id on ${page}. Link to an existing heading, or add {#${fragment}} to the heading you mean.`,
				);
			}
		}
	}
}

function parseDefaultCell(cell: string): { kind: "unset" } | { kind: "value"; value: unknown } | { kind: "text" } {
	const spans = codeSpans(cell);
	if (spans.length === 0) {
		return /^(?:unset|none|—|-|not set)\b/i.test(cell.trim()) || cell.trim() === ""
			? { kind: "unset" }
			: { kind: "text" };
	}
	try {
		return { kind: "value", value: JSON.parse(spans[0]!) };
	} catch {
		return { kind: "text" };
	}
}

function checkSettings(context: Context, doc: DocFile, lines: readonly Line[]): void {
	const { facts } = context;
	const canonical = doc.path === `${DOCS_DIR}/settings.md`;
	for (const table of tablesOf(lines)) {
		if (!/^settings?$/i.test(table.header[0] ?? "")) continue;
		// A table of settings a release removed lists keys the schema no longer has, on purpose.
		if (REMOVAL_WORDS.test(table.intro)) continue;
		const keyOf = (cell: string) =>
			codeSpans(cell).filter((span) => /^[$A-Za-z][\w.]*$/.test(span) && span !== span.toUpperCase());
		const keys = table.rows.flatMap((row) => keyOf(row.cells[0] ?? ""));
		// Elsewhere, a table of another file's options (intercom.json, mcp.json) names few settings.json keys.
		if (!canonical && keys.filter((key) => facts.settings.has(key)).length * 2 < keys.length) continue;
		const defaultColumn = table.header.findIndex((cell) => /^default/i.test(cell));
		const typeColumn = table.header.findIndex((cell) => /^type$/i.test(cell));
		for (const row of table.rows) {
			for (const key of keyOf(row.cells[0] ?? "")) {
				const fact = facts.settings.get(key);
				if (fact === undefined) {
					const parent = facts.settings.get(key.split(".").slice(0, -1).join("."));
					if (parent?.open) continue;
					report(
						context,
						doc.path,
						row.line,
						"setting",
						`\`${key}\` is not a key in schemas/settings.schema.json. Fix the name, or add the setting to settings-schema.ts and run npm run generate:schemas.${didYouMean(key, facts.settings.keys())}`,
					);
					continue;
				}
				if (defaultColumn >= 0 && row.cells[defaultColumn] !== undefined) {
					const cell = parseDefaultCell(row.cells[defaultColumn]!);
					const code = fact.defaultValue;
					const shown = JSON.stringify(code);
					if (cell.kind === "value" && code !== undefined && JSON.stringify(cell.value) !== shown) {
						report(
							context,
							doc.path,
							row.line,
							"setting default",
							`\`${key}\` is documented with default ${JSON.stringify(cell.value)}, but the code default is ${shown}.`,
						);
					}
					if (cell.kind === "unset" && code !== undefined && (typeof code !== "object" || code === null)) {
						report(
							context,
							doc.path,
							row.line,
							"setting default",
							`\`${key}\` is documented as unset by default, but the code default is ${shown}.`,
						);
					}
				}
				if (typeColumn >= 0 && fact.values.length > 0) {
					const listed = [...new Set([...(row.cells[typeColumn] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]!))];
					const expected = [...fact.values].sort().join(", ");
					if (listed.length > 0 && listed.sort().join(", ") !== expected) {
						report(
							context,
							doc.path,
							row.line,
							"setting values",
							`\`${key}\` lists ${listed.join(", ")}, but the schema accepts ${expected}.`,
						);
					}
				}
			}
		}
	}
}

function checkCommands(context: Context, doc: DocFile, line: Line): void {
	const { facts, exempt } = context;
	const removal = REMOVAL_WORDS.test(line.text);
	for (const command of atomicCommands(line)) {
		const words = shellWords(command);
		const first = words[1];
		const second = words[2];
		if (first !== undefined && /^[a-z][a-z-]*$/.test(first) && !removal) {
			if (!facts.subcommands.has(first)) {
				if (!exempt.covers("commands", first)) {
					report(
						context,
						doc.path,
						line.number,
						"subcommand",
						`\`atomic ${first}\` is not a command the CLI dispatches.${didYouMean(first, facts.subcommands, (value) => `\`atomic ${value}\``)}`,
					);
				}
				continue;
			}
			// `atomic snapshots` actions are checked against its parser blocks below.
			const hasActions =
				!facts.sourceSubcommands.has(first) &&
				!(first === "snapshots" && facts.snapshotFlags.size > 0) &&
				[...facts.subcommandActions].some((pair) => pair.startsWith(`${first} `));
			const action = `${first} ${second}`;
			if (
				second !== undefined &&
				/^[a-z][a-z-]*$/.test(second) &&
				hasActions &&
				!facts.subcommandActions.has(action) &&
				!exempt.covers("commands", action)
			) {
				report(
					context,
					doc.path,
					line.number,
					"subcommand",
					`\`atomic ${action}\` is not an action of \`atomic ${first}\` in its help text or parser.${didYouMean(
						action,
						[...facts.subcommandActions].filter((pair) => pair.startsWith(`${first} `)),
						(value) => `\`atomic ${value}\``,
					)}`,
				);
			}
		}
		let scope: string | undefined;
		// `atomic snapshots`, `atomic snapshots help` and `atomic snapshots base [--help]` print the help text.
		const helpOnly = (word: string | undefined) => word === undefined || word === "help" || word.startsWith("-");
		if (first === "snapshots" && !helpOnly(second) && facts.snapshotFlags.size > 0) {
			// `atomic snapshots base ACTION` and `atomic snapshots host VERB` name their command in the next word.
			scope =
				second === "base" || second === "host"
					? helpOnly(words[3])
						? undefined
						: `${second} ${words[3]}`
					: second;
			if (scope !== undefined && /^[a-z][a-z -]*$/.test(scope) && !facts.snapshotFlags.has(scope) && !removal) {
				report(
					context,
					doc.path,
					line.number,
					"subcommand",
					`\`atomic snapshots ${scope}\` is not a snapshots subcommand.${didYouMean(scope, facts.snapshotFlags.keys(), (value) => `\`atomic snapshots ${value}\``)}`,
				);
			}
		}
		const scoped = scope !== undefined ? facts.snapshotFlags.get(scope) : undefined;
		for (const word of words.slice(1)) {
			if (word === "--") break;
			const flag = /^(--[a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?:=|$)/.exec(word)?.[1];
			if (flag === undefined || flag === "--help") continue;
			if (!facts.cliFlags.has(flag)) {
				if (!exempt.covers("flags", flag)) {
					report(
						context,
						doc.path,
						line.number,
						"flag",
						`\`${flag}\` is not parsed by any atomic command.${didYouMean(flag, facts.cliFlags)}`,
					);
				}
			} else if (
				scoped !== undefined &&
				!scoped.has(flag) &&
				!(flag === "--worktree" && facts.worktreeSubcommands.has(scope!.split(" ")[0]!))
			) {
				report(
					context,
					doc.path,
					line.number,
					"flag",
					`\`atomic snapshots ${scope}\` doesn't accept \`${flag}\`.${didYouMean(flag, scoped)}`,
				);
			}
		}
	}
}

/** Pages whose option tables all list `atomic` flags: the CLI reference and the package README's CLI section. */
const CLI_REFERENCE_PAGES = new Set([`${DOCS_DIR}/reference/cli.md`, "packages/coding-agent/README.md"]);

/**
 * The first column of a table headed "Option" or "Flag" lists `atomic` flags on the CLI reference pages, and elsewhere
 * when the sentence before the table names an `atomic` command; a table of another program's options is left alone.
 */
function checkFlagTables(context: Context, doc: DocFile, lines: readonly Line[]): void {
	const { facts, exempt } = context;
	const cliReference = CLI_REFERENCE_PAGES.has(doc.path);
	for (const table of tablesOf(lines)) {
		if (!/^(?:options?|flags?)$/i.test(table.header[0] ?? "")) continue;
		if (!cliReference && !codeSpans(table.intro).some((span) => /^atomic(?:\s|$)/.test(span))) continue;
		for (const row of table.rows) {
			if (REMOVAL_WORDS.test(row.cells.join(" "))) continue;
			for (const span of codeSpans(row.cells[0] ?? "")) {
				const flag = /^(--[a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?:[=\s]|$)/.exec(span)?.[1];
				if (flag === undefined || facts.cliFlags.has(flag) || exempt.covers("flags", flag)) continue;
				report(
					context,
					doc.path,
					row.line,
					"flag",
					`\`${flag}\` is not parsed by any atomic command.${didYouMean(flag, facts.cliFlags)}`,
				);
			}
		}
	}
}

function checkEnvVars(context: Context, doc: DocFile, line: Line): void {
	if (REMOVAL_WORDS.test(line.text)) return;
	const { facts, exempt } = context;
	const text = line.fence === undefined ? codeSpans(line.text).join(" ") : line.text;
	for (const name of new Set([...text.matchAll(ENV_NAME)].map((match) => match[1]!))) {
		// Only contributor guides may name a variable that only the tests read; a user guide can't rely on one.
		const forContributors = !doc.path.startsWith(`${DOCS_DIR}/`);
		const known =
			facts.envReads.has(name) ||
			facts.envNames.has(name) ||
			facts.exportedConstants.has(name) ||
			(forContributors && (facts.testEnvVars.has(name) || facts.scriptEnvVars.has(name)));
		const alias = name.startsWith("PI_") && facts.legacyAliased.has(`ATOMIC_${name.slice(3)}`);
		if (known || alias || exempt.covers("env", name)) continue;
		report(
			context,
			doc.path,
			line.number,
			"env",
			name.startsWith("PI_") && facts.envReads.has(`ATOMIC_${name.slice(3)}`)
				? `\`${name}\` is not read: the source reads only ATOMIC_${name.slice(3)}, without the legacy PI_ name.`
				: `\`${name}\` is not read or set anywhere in the source.${didYouMean(name, [...facts.envReads.keys(), ...facts.envNames])}`,
		);
	}
}

function checkRpc(context: Context, doc: DocFile, lines: readonly Line[]): void {
	const { facts } = context;
	const documented = new Map<string, number>();
	const internal = new Set<string>();
	let inCommands = false;
	let commandsLine = 1;
	for (const line of lines) {
		if (line.fence !== undefined) continue;
		if (line.text.startsWith("## ")) {
			inCommands = line.text.trim() === "## Commands";
			if (inCommands) commandsLine = line.number;
		} else if (inCommands) {
			// A command reference heading is one lowercase word, such as `#### prompt` or `##### get_state`.
			const heading = /^#{4,5} `?([a-z][a-z_]*)`?\s*$/.exec(line.text);
			if (heading) documented.set(heading[1]!, line.number);
		}
		if (/internal/i.test(line.text) && line.text.includes("RpcCommand")) {
			for (const match of line.text.matchAll(/`([a-z][a-z_]*)\*?`/g)) internal.add(match[1]!);
		}
	}
	for (const [name, line] of documented) {
		if (!facts.rpcCommands.has(name)) {
			report(
				context,
				doc.path,
				line,
				"rpc",
				`\`${name}\` is not in the RpcCommand union (rpc-types.ts).${didYouMean(name, facts.rpcCommands)}`,
			);
		}
	}
	for (const name of facts.rpcCommands) {
		const prefixed = [...internal].some((prefix) => prefix.endsWith("_") && name.startsWith(prefix));
		if (documented.has(name) || internal.has(name) || prefixed) continue;
		const defined = facts.definedAt.get(`rpc:${name}`) ?? { file: doc.path, line: commandsLine };
		report(
			context,
			defined.file,
			defined.line,
			"rpc",
			`\`${name}\` is an RPC command ${doc.path} doesn't document. Add a \`#### ${name}\` heading under "## Commands" there, or name it in the note that lists internal commands.`,
		);
	}
}

function checkSlashCommands(context: Context, doc: DocFile, lines: readonly Line[]): void {
	for (const table of tablesOf(lines)) {
		for (const row of table.rows) {
			for (const span of codeSpans(row.cells[0] ?? "")) {
				const name = /^\/([a-z][a-z0-9-]*)(?:\s|$)/.exec(span)?.[1];
				if (name === undefined || context.facts.slashCommands.has(name)) continue;
				if (context.exempt.covers("slashCommands", name)) continue;
				report(
					context,
					doc.path,
					row.line,
					"slash command",
					`\`/${name}\` is not a built-in, bundled or registered command.${didYouMean(name, context.facts.slashCommands, (value) => `\`/${value}\``)}`,
				);
			}
		}
	}
}

function checkEvents(context: Context, doc: DocFile, lines: readonly Line[]): void {
	const { facts } = context;
	for (const line of lines) {
		if (line.fence !== undefined) continue;
		const heading = /^### (.+?)(?:\s*\{#.*\})?$/.exec(line.text);
		if (!heading) continue;
		for (const name of heading[1]!.match(/[a-z]+(?:_[a-z]+)+/g) ?? []) {
			if (!facts.extensionEvents.has(name)) {
				report(
					context,
					doc.path,
					line.number,
					"event",
					`\`${name}\` is not an ExtensionAPI.on event.${didYouMean(name, facts.extensionEvents)}`,
				);
			}
		}
	}
	for (const name of facts.extensionEvents) {
		if (!doc.text.includes(`\`${name}\``) && !new RegExp(`^#+ .*\\b${escapeRegExp(name)}\\b`, "m").test(doc.text)) {
			const defined = facts.definedAt.get(`event:${name}`) ?? { file: doc.path, line: 1 };
			report(
				context,
				defined.file,
				defined.line,
				"event",
				`Extension event \`${name}\` is not documented on ${doc.path}. Add a heading or a mention for it there.`,
			);
		}
	}
}

function checkKeybindings(context: Context, doc: DocFile, lines: readonly Line[]): void {
	for (const table of tablesOf(lines)) {
		if (!/^keybinding id/i.test(table.header[0] ?? "")) continue;
		for (const row of table.rows) {
			for (const id of codeSpans(row.cells[0] ?? "").filter((span) => /^[a-z]+(?:\.[A-Za-z0-9]+)+$/.test(span))) {
				if (!context.facts.keybindingIds.has(id)) {
					report(
						context,
						doc.path,
						row.line,
						"keybinding",
						`\`${id}\` is not a keybinding ID.${didYouMean(id, context.facts.keybindingIds)}`,
					);
				}
			}
		}
	}
}

function packageOf(file: string): string | undefined {
	const match = /^packages\/([^/]+)\//.exec(file);
	return match ? `packages/${match[1]}` : undefined;
}

function checkScriptsAndPaths(context: Context, doc: DocFile, line: Line): void {
	const { facts } = context;
	if (line.fence === undefined || isShellFence(line.fence)) {
		const text = line.fence === undefined ? codeSpans(line.text).join("\n") : line.text;
		for (const match of text.matchAll(/npm run ([a-z][\w:.-]*\w)(?:\s+--workspace[= ]([@\w/.-]*\w))?/g)) {
			const [, script, workspace] = match as unknown as [string, string, string | undefined];
			// On the docs site, `npm run X` is usually the reader's own project; it is this repo's only with a workspace.
			if (workspace === undefined && doc.path.startsWith(`${DOCS_DIR}/`)) continue;
			const named =
				workspace === undefined ? undefined : (facts.packageDirs.get(workspace.replace(/^\.\//, "")) ?? workspace);
			const names = named !== undefined ? [named] : [facts.rootPackage, ...facts.npmScripts.keys()];
			if (names.some((name) => facts.npmScripts.get(name)?.has(script))) continue;
			report(
				context,
				doc.path,
				line.number,
				"npm script",
				`\`npm run ${script}\` names no script in ${workspace ?? "any package.json"}.${didYouMean(
					script,
					names.flatMap((name) => [...(facts.npmScripts.get(name) ?? [])]),
					(value) => `\`npm run ${value}\``,
				)}`,
			);
		}
	}
	// The docs site's paths are often the reader's own files; links there are checked by validate-docs-links.ts.
	if (line.fence !== undefined || doc.path.startsWith(`${DOCS_DIR}/`)) return;
	const pkg = packageOf(doc.path);
	const dir = path.posix.dirname(doc.path);
	const exists = (target: string) => facts.fileExists(target) || isGeneratedPath(facts, target);
	const missing: string[] = [];
	for (const match of line.text.matchAll(/\]\((?!https?:|mailto:|#|\/)([^)\s#?]+)(?:[#?][^)\s]*)?\)/g)) {
		const target = path.posix.normalize(path.posix.join(dir, match[1]!));
		if (!exists(target)) missing.push(target);
	}
	for (const span of codeSpans(line.text)) {
		if (!/^(?:packages|scripts|test|crates|docs|\.github)\/[\w./-]+$/.test(span) || /[A-Z]{3,}/.test(span)) continue;
		const target = span.replace(/\/$/, "");
		if (!exists(target) && !(pkg && exists(`${pkg}/${target}`))) missing.push(target);
	}
	for (const target of missing) {
		report(context, doc.path, line.number, "path", `\`${target}\` doesn't exist in the repository.`);
	}
}

/** True when `target` is a build output docs-facts-generated-paths.json lists, or a path inside one. */
function isGeneratedPath(facts: CodeFacts, target: string): boolean {
	return [...facts.generatedPaths.keys()].some((pattern) =>
		new RegExp(`^${pattern.split("*").map(escapeRegExp).join("[^/]+")}(?:/.*)?$`).test(target),
	);
}

/** A .gitignore glob as a regular expression: `*` and `?` stay within a folder, `**` spans folders. */
function gitignoreGlob(glob: string): string {
	let out = "";
	for (let at = 0; at < glob.length; at++) {
		if (glob.startsWith("**/", at)) {
			out += "(?:.*/)?";
			at += 2;
		} else if (glob.startsWith("/**", at) && at + 3 === glob.length) {
			out += "(?:/.*)?";
			at += 2;
		} else if (glob.startsWith("**", at)) {
			out += ".*";
			at += 1;
		} else if (glob[at] === "*") out += "[^/]*";
		else if (glob[at] === "?") out += "[^/]";
		else if (glob[at] === "[") {
			const end = glob.indexOf("]", at + 1);
			if (end < 0) out += "\\[";
			else {
				out += `[${glob
					.slice(at + 1, end)
					.replace(/^!/, "^")
					.replace(/\\/g, "\\\\")}]`;
				at = end;
			}
		} else out += escapeRegExp(glob[at]!);
	}
	return out;
}

/**
 * True when the root .gitignore's rules ignore the folder `target`. A folder is ignored when the last rule that matches
 * it ignores it (`!` re-includes), or when a folder above it is ignored, which a later `!` can't undo. A rule with a
 * slash before its end matches from the root; one without matches a name at any depth. Folder-level .gitignore files
 * aren't read.
 */
function gitignores(rules: readonly string[], target: string): boolean {
	const compiled = rules
		.map((raw) => {
			const negated = raw.startsWith("!");
			const rule = (negated ? raw.slice(1) : raw.replace(/^\\/, "")).replace(/\/$/, "");
			const anchored = rule.includes("/");
			const pattern = new RegExp(`${anchored ? "^" : "(?:^|/)"}${gitignoreGlob(rule.replace(/^\//, ""))}$`);
			return { negated, pattern, empty: rule === "" };
		})
		.filter((rule) => !rule.empty);
	const segments = target.split("/");
	for (let depth = 1; depth <= segments.length; depth++) {
		const folder = segments.slice(0, depth).join("/");
		let ignored = false;
		for (const rule of compiled) if (rule.pattern.test(folder)) ignored = !rule.negated;
		if (ignored) return true;
	}
	return false;
}

/** The folders to check for a listed pattern: those in the checkout, those a `!` rule names, and a new one. */
function generatedPathCandidates(facts: CodeFacts, pattern: string, instances: readonly string[]): string[] {
	const matches = new RegExp(`^${pattern.split("*").map(escapeRegExp).join("[^/]+")}$`);
	const negated = facts.gitignore
		.filter((rule) => rule.startsWith("!"))
		.map((rule) => rule.slice(1).replace(/^\//, "").replace(/\/$/, ""))
		.filter((rule) => matches.test(rule));
	return [...new Set([...instances, ...negated, pattern.replaceAll("*", "sample-package")])];
}

/** Each listed build output is a path .gitignore ignores, and the command that creates it exists. */
function checkGeneratedPaths(context: Context): void {
	const { facts } = context;
	for (const [pattern, { command, line, instances = [] }] of facts.generatedPaths) {
		const missed = generatedPathCandidates(facts, pattern, instances).find(
			(folder) => !gitignores(facts.gitignore, folder),
		);
		if (missed !== undefined) {
			report(
				context,
				GENERATED_PATHS_FILE,
				line,
				"generated path",
				missed === pattern
					? `\`${pattern}\` isn't in .gitignore, so it isn't a build output. Add it to .gitignore if a build creates it, or remove it here.`
					: `\`${pattern}\` covers \`${missed}\`, which .gitignore doesn't ignore. Ignore it, narrow the pattern, or remove it here.`,
			);
		}
		const script = /^npm run ([\w:.-]+)(?:\s+--workspace[= ]([@\w/.-]+))?/.exec(command);
		if (script) {
			const workspace = script[2];
			const owner = workspace === undefined ? facts.rootPackage : (facts.packageDirs.get(workspace) ?? workspace);
			const scripts = facts.npmScripts.get(owner) ?? new Set<string>();
			if (!scripts.has(script[1]!)) {
				report(
					context,
					GENERATED_PATHS_FILE,
					line,
					"generated path",
					`\`npm run ${script[1]}\` names no script in ${workspace ?? "package.json"}.${didYouMean(script[1]!, scripts, (value) => `\`npm run ${value}\``)}`,
				);
			}
			continue;
		}
		const file = command.split(/\s+/)[0]!;
		if (!facts.fileExists(file.replace(/^\.\//, ""))) {
			report(context, GENERATED_PATHS_FILE, line, "generated path", `\`${file}\` doesn't exist in the repository.`);
		}
	}
}

/** Every settings.json key the schema lists is on settings.md, unless an exception says why not. */
function checkSettingsCoverage(context: Context, docs: readonly DocFile[]): void {
	const page = docs.find((doc) => doc.path === `${DOCS_DIR}/settings.md`);
	if (page === undefined) return;
	const rows = page.text.split("\n");
	for (const [key, fact] of context.facts.settings) {
		if (key.startsWith("$") || fact.deprecated || (fact.hasChildren && !fact.open)) continue;
		if (/^(?:storage|sessions\.storage)\./.test(key)) continue; // documented with the storage adapters
		if (page.text.includes(`\`${key}\``)) continue;
		// A nested key counts as documented when its parent's row names it, as in "`snapshots.s3` … `region` …".
		const parent = key.slice(0, key.lastIndexOf("."));
		const leaf = key.slice(key.lastIndexOf(".") + 1);
		if (parent && rows.some((row) => row.includes(`\`${parent}\``) && row.includes(`\`${leaf}\``))) continue;
		if (context.exempt.covers("undocumentedSettings", key)) continue;
		const fix = "or add it with the reason to docs-facts-exceptions.json (undocumentedSettings).";
		// The parent's own row is the one whose first cell names it.
		const parentRow = parent
			? rows.findIndex((row) => row.trimStart().startsWith("|") && tableCells(row)[0]!.includes(`\`${parent}\``))
			: -1;
		if (parentRow >= 0) {
			report(
				context,
				page.path,
				parentRow + 1,
				"setting coverage",
				`\`${key}\` is a settings key this page doesn't name. Name \`${leaf}\` in the \`${parent}\` row, ${fix}`,
			);
			continue;
		}
		const defined = context.facts.definedAt.get(`setting:${key}`) ?? { file: page.path, line: 1 };
		report(
			context,
			defined.file,
			defined.line,
			"setting coverage",
			`\`${key}\` is a settings key settings.md doesn't name. Add a row for it to ${page.path}, ${fix}`,
		);
	}
}

/** Every variable the shipped source reads is named in some doc, unless an exception says it's internal. */
function checkEnvCoverage(context: Context, docs: readonly DocFile[]): void {
	const named = new Set(docs.flatMap((doc) => [...doc.text.matchAll(ENV_NAME)].map((match) => match[1]!)));
	for (const [name, where] of context.facts.envReads) {
		// ATOMIC_TEST_* variables are hooks the test suites set in shipped code paths; users never set them.
		if (named.has(name) || name.includes("_TEST_")) continue;
		if (name.startsWith("PI_") && context.facts.envReads.has(`ATOMIC_${name.slice(3)}`)) continue;
		if (context.exempt.covers("internalEnv", name)) continue;
		const colon = where.lastIndexOf(":");
		report(
			context,
			where.slice(0, colon),
			Number(where.slice(colon + 1)),
			"env coverage",
			`\`${name}\` is read here, but no doc names it. Name it in ${DOCS_DIR}/environment-variables.md, or add it with the reason users don't set it to docs-facts-exceptions.json (internalEnv).`,
		);
	}
}

/** Each exception has a known category and a reason, and still hides a finding; otherwise it goes. */
function checkExceptions(context: Context, exceptions: Exceptions, exceptionsText: string): void {
	const lineOf = (needle: string) => {
		const index = exceptionsText.indexOf(needle);
		return index < 0 ? 1 : exceptionsText.slice(0, index).split("\n").length;
	};
	for (const [category, entries] of Object.entries(exceptions)) {
		if (!(EXCEPTION_CATEGORIES as readonly string[]).includes(category)) {
			report(
				context,
				EXCEPTIONS_FILE,
				lineOf(`"${category}"`),
				"exception",
				`Unknown exception category "${category}". Use one of: ${EXCEPTION_CATEGORIES.join(", ")}.`,
			);
			continue;
		}
		for (const [name, reason] of Object.entries(entries)) {
			const at = lineOf(`"${name}"`);
			if (typeof reason !== "string" || reason.trim() === "") {
				report(
					context,
					EXCEPTIONS_FILE,
					at,
					"exception",
					`The ${category} exception for \`${name}\` needs a reason.`,
				);
			}
			if (!context.exempt.used.has(`${category}\u0000${name}`)) {
				report(
					context,
					EXCEPTIONS_FILE,
					at,
					"stale exception",
					`The ${category} exception for \`${name}\` hides no finding any more. Remove it.`,
				);
			}
		}
	}
}

/** Checks every doc against the code facts and returns what doesn't match. */
export function checkDocs(
	facts: CodeFacts,
	docs: readonly DocFile[],
	exceptions: Exceptions = {},
	exceptionsText = "",
): Finding[] {
	const context: Context = { facts, exempt: new Exempt(exceptions), findings: [], reported: new Set() };
	checkAnchors(context, docs);
	checkGeneratedPaths(context);
	checkSettingsCoverage(context, docs);
	checkEnvCoverage(context, docs);
	for (const doc of docs) {
		const lines = linesOf(doc);
		checkSettings(context, doc, lines);
		if (doc.path === `${DOCS_DIR}/rpc/protocol.md`) checkRpc(context, doc, lines);
		if (doc.path === `${DOCS_DIR}/slash-commands.md`) checkSlashCommands(context, doc, lines);
		if (doc.path === `${DOCS_DIR}/extensions/events.md`) checkEvents(context, doc, lines);
		checkKeybindings(context, doc, lines);
		checkFlagTables(context, doc, lines);
		for (const line of lines) {
			checkCommands(context, doc, line);
			checkEnvVars(context, doc, line);
			checkScriptsAndPaths(context, doc, line);
		}
	}
	checkExceptions(context, exceptions, exceptionsText);
	return context.findings;
}

/** One line for a finding: `file:line: [check] message`, or a GitHub Actions error annotation on that line. */
export function formatFinding(finding: Finding, options: { github?: boolean } = {}): string {
	const text = `${finding.file}:${finding.line}: [${finding.check}] ${finding.message}`;
	if (!options.github) return text;
	const data = (value: string) => value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
	const property = (value: string) => data(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
	return `::error file=${property(finding.file)},line=${finding.line},title=${property(`Docs facts (${finding.check})`)}::${data(text)}`;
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
	const readmes = walk(
		repoRoot,
		"packages",
		(file) => file.endsWith("/README.md"),
		new Set([...SKIPPED_DIRS, "docs"]),
	);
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

type CfgPredicate =
	| { readonly kind: "option"; readonly name: string }
	| { readonly kind: "all" | "any" | "not"; readonly items: readonly CfgPredicate[] };

/** Parses a `cfg(…)` predicate such as `all(unix, any(test, feature = "x"))`; undefined when it isn't one. */
function parseCfg(text: string): CfgPredicate | undefined {
	const tokens = text.match(/"(?:\\.|[^"\\])*"|[A-Za-z_]\w*|[(),=]/g) ?? [];
	let at = 0;
	const predicate = (): CfgPredicate | undefined => {
		const name = tokens[at++];
		if (name === undefined || !/^[A-Za-z_]/.test(name)) return undefined;
		if (tokens[at] === "=") {
			at++;
			const value = tokens[at++];
			return value?.startsWith('"') ? { kind: "option", name: `${name}=${value}` } : undefined;
		}
		if (tokens[at] !== "(") return { kind: "option", name };
		if (name !== "all" && name !== "any" && name !== "not") return undefined;
		at++;
		const items: CfgPredicate[] = [];
		while (tokens[at] !== ")") {
			const item = predicate();
			if (item === undefined) return undefined;
			items.push(item);
			if (tokens[at] === ",") at++;
			else if (tokens[at] !== ")") return undefined;
		}
		at++;
		return name === "not" && items.length !== 1 ? undefined : { kind: name, items };
	};
	const parsed = predicate();
	return parsed !== undefined && at === tokens.length ? parsed : undefined;
}

/** True when no build without `test` compiles code under this predicate, whatever its other options are. */
function onlyInTestBuilds(predicate: CfgPredicate): boolean {
	const options = new Set<string>();
	const collect = (node: CfgPredicate): void => {
		if (node.kind === "option") {
			if (node.name !== "test") options.add(node.name);
		} else node.items.forEach(collect);
	};
	collect(predicate);
	const names = [...options];
	// More than 12 other options is no build file's cfg; treat such an item as shipped.
	if (names.length > 12) return false;
	const holds = (node: CfgPredicate, enabled: ReadonlySet<string>): boolean => {
		if (node.kind === "option") return enabled.has(node.name);
		if (node.kind === "not") return !holds(node.items[0]!, enabled);
		if (node.kind === "all") return node.items.every((item) => holds(item, enabled));
		return node.items.some((item) => holds(item, enabled));
	};
	for (let mask = 0; mask < 2 ** names.length; mask++) {
		const enabled = new Set(names.filter((_, index) => (mask >> index) & 1));
		if (holds(predicate, enabled)) return false;
	}
	return true;
}

interface RustToken {
	readonly text: string;
	/** 0-based line. */
	readonly line: number;
	readonly kind: "word" | "literal" | "punct";
}

/** Rust tokens: words (and lifetimes), string and character literals (`text` is a string's contents), punctuation. */
function rustTokens(content: string): RustToken[] {
	const tokens: RustToken[] = [];
	let line = 0;
	let at = 0;
	const moveTo = (to: number) => {
		for (let index = at; index < to; index++) if (content[index] === "\n") line++;
		at = to;
	};
	const match = (pattern: RegExp) => {
		pattern.lastIndex = at;
		return pattern.exec(content);
	};
	while (at < content.length) {
		const char = content[at]!;
		if (/\s/.test(char)) {
			moveTo(at + 1);
		} else if (content.startsWith("//", at)) {
			const end = content.indexOf("\n", at);
			moveTo(end < 0 ? content.length : end);
		} else if (content.startsWith("/*", at)) {
			let depth = 0;
			let index = at;
			do {
				if (content.startsWith("/*", index)) depth++;
				else if (content.startsWith("*/", index)) depth--;
				index += content.startsWith("/*", index) || content.startsWith("*/", index) ? 2 : 1;
			} while (depth > 0 && index < content.length);
			moveTo(index);
		} else {
			const raw = match(/b?r(#*)"/y);
			const quoted = raw ? null : match(/b?"((?:\\[\s\S]|[^\\"])*)"/y);
			const character = raw || quoted ? null : match(/b?'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]+\}|.)|[^\\'\n])'/y);
			const word = raw || quoted || character ? null : match(/'?[A-Za-z_]\w*|[0-9][\w.]*/y);
			if (raw) {
				const close = content.indexOf(`"${raw[1]}`, at + raw[0].length);
				const end = close < 0 ? content.length : close;
				tokens.push({ text: content.slice(at + raw[0].length, end), line, kind: "literal" });
				moveTo(close < 0 ? end : end + 1 + raw[1]!.length);
			} else if (quoted) {
				tokens.push({ text: quoted[1]!, line, kind: "literal" });
				moveTo(at + quoted[0].length);
			} else if (character) {
				tokens.push({ text: character[0], line, kind: "literal" });
				moveTo(at + character[0].length);
			} else if (word) {
				tokens.push({ text: word[0], line, kind: "word" });
				moveTo(at + word[0].length);
			} else {
				tokens.push({ text: char, line, kind: "punct" });
				moveTo(at + 1);
			}
		}
	}
	return tokens;
}

const isPunct = (token: RustToken | undefined, text: string) => token?.kind === "punct" && token.text === text;

/** The index just past the `]` that closes the attribute whose `#` is at `start`. */
function rustAttributeEnd(tokens: readonly RustToken[], start: number): number {
	let depth = 0;
	for (let index = start + 1; index < tokens.length; index++) {
		const token = tokens[index]!;
		if (token.kind !== "punct") continue;
		if ("[({".includes(token.text)) depth++;
		else if ("])}".includes(token.text) && --depth === 0) return index + 1;
	}
	return tokens.length;
}

/**
 * What ends the code an attribute applies to, from its first token: `let`, `const`, `static`, `use`, `type` and
 * `extern crate` end at their `;`; other items at their closing `}` or a `;`; anything else (a struct field, match
 * arm, argument or expression) at its `,` or `;`, or the `}` of its last block.
 */
function rustCodeKind(tokens: readonly RustToken[], start: number): "terminated" | "item" | "part" {
	let index = start;
	const word = () => (tokens[index]?.kind === "word" ? tokens[index]!.text : "");
	if (word() === "pub" && isPunct(tokens[++index], "(")) {
		while (index < tokens.length && !isPunct(tokens[index], ")")) index++;
		index++;
	}
	let qualified = false;
	for (;;) {
		const keyword = word();
		if (keyword === "unsafe" || keyword === "async" || keyword === "default" || keyword === "extern") {
			qualified = true;
			index++;
			if (keyword === "extern" && tokens[index]?.kind === "literal") index++;
		} else if (keyword === "const" && ["fn", "unsafe", "async", "extern"].includes(tokens[index + 1]?.text ?? "")) {
			index++;
		} else break;
	}
	const keyword = word();
	if (["let", "const", "static", "use", "type", "crate"].includes(keyword)) return "terminated";
	if (["fn", "mod", "impl", "struct", "enum", "union", "trait", "macro_rules"].includes(keyword)) return "item";
	return qualified && isPunct(tokens[index], "{") ? "item" : "part";
}

/** The index of the last token of the code an attribute applies to, from the token after that attribute. */
function rustCodeEnd(tokens: readonly RustToken[], afterAttribute: number): number {
	let start = afterAttribute;
	// Other outer attributes, such as #[allow(dead_code)], come before the code itself.
	while (isPunct(tokens[start], "#") && isPunct(tokens[start + 1], "[")) start = rustAttributeEnd(tokens, start);
	const kind = rustCodeKind(tokens, start);
	let depth = 0;
	for (let index = start; index < tokens.length; index++) {
		const token = tokens[index]!;
		if (token.kind !== "punct") continue;
		if ("{([".includes(token.text)) {
			depth++;
		} else if ("})]".includes(token.text)) {
			// A bracket that closes around the code ends it just before.
			if (--depth < 0) return Math.max(start, index - 1);
			if (depth === 0 && token.text === "}" && kind !== "terminated") {
				const next = tokens[index + 1];
				if (kind === "item" || !(next?.text === "else" || isPunct(next, ".") || isPunct(next, "?"))) return index;
			}
		} else if (depth === 0 && (token.text === ";" || (token.text === "," && kind === "part"))) {
			return index;
		}
	}
	return tokens.length - 1;
}

/** The text of tokens, with string literals quoted again, for parseCfg. */
function rustText(tokens: readonly RustToken[]): string {
	return tokens
		.map((token) => (token.kind === "literal" && !token.text.startsWith("'") ? `"${token.text}"` : token.text))
		.join(" ");
}

/**
 * The 0-based lines of code only test builds compile: items, statements, fields and arms under an outer `#[cfg(…)]`
 * that needs `test`, and the block (or file) that holds an inner `#![cfg(…)]` that needs it.
 */
function rustTestLines(tokens: readonly RustToken[]): Set<number> {
	const test = new Set<number>();
	const mark = (from: number, to: number) => {
		for (let line = from; line <= to; line++) test.add(line);
	};
	const opens: number[] = [];
	const closes = new Map<number, number>();
	const stack: number[] = [];
	tokens.forEach((token, index) => {
		if (isPunct(token, "{")) stack.push(index);
		else if (isPunct(token, "}") && stack.length > 0) closes.set(stack.pop()!, index);
	});
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index]!;
		if (isPunct(token, "{")) opens.push(index);
		else if (isPunct(token, "}")) opens.pop();
		if (!isPunct(token, "#")) continue;
		const inner = isPunct(tokens[index + 1], "!");
		const open = inner ? index + 2 : index + 1;
		if (!isPunct(tokens[open], "[")) continue;
		const end = rustAttributeEnd(tokens, index);
		const predicate =
			tokens[open + 1]?.text === "cfg" && isPunct(tokens[open + 2], "(")
				? parseCfg(rustText(tokens.slice(open + 3, end - 2)))
				: undefined;
		if (predicate !== undefined && onlyInTestBuilds(predicate)) {
			if (!inner) mark(token.line, tokens[rustCodeEnd(tokens, end)]?.line ?? token.line);
			else if (opens.length === 0) mark(0, tokens.at(-1)?.line ?? 0);
			else mark(tokens[opens.at(-1)!]!.line, tokens[closes.get(opens.at(-1)!) ?? tokens.length - 1]!.line);
		}
		index = end - 1;
	}
	return test;
}

interface RustModuleDeclaration {
	readonly name: string;
	/** The inline modules (`mod a { … }`) around the declaration, outermost first. */
	readonly inline: readonly string[];
	readonly path?: string;
	/** 0-based line of the `mod` keyword. */
	readonly line: number;
}

/** Every `mod NAME;` declaration of a file, with its inline modules and its `#[path = "…"]`. */
function rustModuleDeclarations(tokens: readonly RustToken[]): RustModuleDeclaration[] {
	const declarations: RustModuleDeclaration[] = [];
	const inline: { name: string; depth: number }[] = [];
	let depth = 0;
	let pathAttribute: string | undefined;
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index]!;
		if (isPunct(token, "#") && isPunct(tokens[index + 1], "[")) {
			const end = rustAttributeEnd(tokens, index);
			if (tokens[index + 2]?.text === "path" && isPunct(tokens[index + 3], "="))
				pathAttribute = tokens[index + 4]?.text;
			index = end - 1;
		} else if (token.kind === "word" && token.text === "mod" && tokens[index + 1]?.kind === "word") {
			const name = tokens[index + 1]!.text;
			if (isPunct(tokens[index + 2], ";")) {
				const names = inline.map((module) => module.name);
				declarations.push({
					name,
					inline: names,
					line: token.line,
					...(pathAttribute ? { path: pathAttribute } : {}),
				});
			} else if (isPunct(tokens[index + 2], "{")) {
				inline.push({ name, depth });
			}
		} else if (token.kind === "punct") {
			if ("{([".includes(token.text)) depth++;
			else if ("})]".includes(token.text) && --depth === inline.at(-1)?.depth && token.text === "}") inline.pop();
			if (";{}".includes(token.text)) pathAttribute = undefined;
		}
	}
	return declarations;
}

interface RustFile {
	readonly content: string;
	readonly testLines: ReadonlySet<number>;
	readonly modules: readonly RustModuleDeclaration[];
}

/**
 * Rust files only test builds compile: reached from a crate root only through a test-only `mod` declaration or a
 * file reached that way. A file no crate root reaches counts as shipped. Module paths follow Rust's rules: `mod x;`
 * in `a/b.rs` loads `a/b/x.rs` or `a/b/x/mod.rs`; in a crate root, a `mod.rs` or a file loaded through `#[path]`, it
 * loads `x.rs` or `x/mod.rs` beside the file.
 */
function rustTestOnlyFiles(files: ReadonlyMap<string, RustFile>, crateRoots: ReadonlySet<string>): Set<string> {
	const roots = [...files.keys()].filter((file) => crateRoots.has(file));
	const reached = new Set<string>();
	const shipped = new Set<string>();
	const seen = new Set<string>();
	const queue = roots.map((file) => ({ file, dir: path.posix.dirname(file), isShipped: true }));
	while (queue.length > 0) {
		const { file, dir, isShipped } = queue.shift()!;
		const key = `${file}\u0000${dir}\u0000${isShipped}`;
		if (seen.has(key)) continue;
		seen.add(key);
		reached.add(file);
		if (isShipped) shipped.add(file);
		const rust = files.get(file)!;
		for (const declaration of rust.modules) {
			const base = path.posix.join(dir, ...declaration.inline);
			const target =
				declaration.path === undefined
					? [`${base}/${declaration.name}.rs`, `${base}/${declaration.name}/mod.rs`].find((candidate) =>
							files.has(candidate),
						)
					: path.posix.normalize(
							path.posix.join(
								declaration.inline.length === 0 ? path.posix.dirname(file) : base,
								declaration.path,
							),
						);
			if (target === undefined || !files.has(target)) continue;
			const ownDir =
				declaration.path !== undefined || target.endsWith("/mod.rs")
					? path.posix.dirname(target)
					: target.slice(0, -".rs".length);
			queue.push({ file: target, dir: ownDir, isShipped: isShipped && !rust.testLines.has(declaration.line) });
		}
	}
	return new Set([...reached].filter((file) => !shipped.has(file)));
}

/** The shipped and test-only parts of each Rust file, blanking the other part's lines so line numbers stay. */
function splitRustFiles(
	contents: ReadonlyMap<string, string>,
	crateRoots: ReadonlySet<string>,
): Map<string, { shipped: string; tests: string }> {
	const files = new Map<string, RustFile>();
	for (const [file, content] of contents) {
		const tokens = rustTokens(content);
		files.set(file, { content, testLines: rustTestLines(tokens), modules: rustModuleDeclarations(tokens) });
	}
	const testOnly = rustTestOnlyFiles(files, crateRoots);
	return new Map(
		[...files].map(([file, rust]) => {
			if (testOnly.has(file)) return [file, { shipped: "", tests: rust.content }];
			const lines = rust.content.split("\n");
			return [
				file,
				{
					shipped: lines.map((line, index) => (rust.testLines.has(index) ? "" : line)).join("\n"),
					tests: lines.map((line, index) => (rust.testLines.has(index) ? line : "")).join("\n"),
				},
			];
		}),
	);
}

/** The line of each settings key in the generated, two-space-indented settings schema, such as `retry.maxRetries`. */
function schemaKeyLines(schemaText: string): Map<string, number> {
	const lines = new Map<string, number>();
	const stack: { key: string; indent: number }[] = [];
	schemaText.split("\n").forEach((text, index) => {
		const match = /^(\s*)"([^"]+)":/.exec(text);
		if (!match) return;
		const indent = match[1]!.length;
		while (stack.length > 0 && stack.at(-1)!.indent >= indent) stack.pop();
		stack.push({ key: match[2]!, indent });
		// A settings key is a key under "properties", in a chain of "properties" from the root.
		if (stack[0]!.key !== "properties" || stack.at(-2)?.key !== "properties") return;
		const name = stack.filter((_, at) => at > 0 && stack[at - 1]!.key === "properties").map((entry) => entry.key);
		if (!lines.has(name.join("."))) lines.set(name.join("."), index + 1);
	});
	return lines;
}

/** The 1-based line of a character offset in a text. */
function lineAt(text: string, offset: number): number {
	return text.slice(0, offset).split("\n").length;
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
	readonly deprecated?: boolean;
	readonly $defs?: Readonly<Record<string, JsonSchema>>;
}

function settingsFacts(schemaText: string): Map<string, SettingFact> {
	const schema = JSON.parse(schemaText) as JsonSchema;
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
			} else if (
				variant.type === "object" ||
				variant.type === "array" ||
				variant.additionalProperties !== undefined
			) {
				open = true;
			}
		}
		if (name) {
			settings.set(name, {
				defaultValue: defaults.has(name) ? defaults.get(name) : resolved.default,
				values: [...new Set(literals(resolved))],
				open,
				hasChildren,
				deprecated: resolved.deprecated === true,
			});
		}
	};
	visit(schema, "");
	return settings;
}

/** The files that parse `atomic` arguments or print its help; Git or tool arguments elsewhere don't count as flags. */
const CLI_FILE =
	/^packages\/coding-agent\/src\/(?:cli\/|cli\.ts$|bun\/cli\.ts$|main[\w-]*\.ts$|package-manager-cli[\w-]*\.ts$|config-command-parser\.ts$|core\/package-manager-command\.ts$|extensions\/mcp\/cli[\w.-]*\.ts$)/;

/** Flags a parser compares an argument with, or that help text lists. */
function parserFlags(line: string): string[] {
	const flags: string[] = [];
	const quoted = /["'`](--[a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?:=)?["'`]/g;
	for (const match of line.matchAll(quoted)) {
		const before = line.slice(0, match.index);
		// A comparison, a switch case, a lookup, or a map of flags; not a list of arguments for another program.
		if (/(?:===|!==|\bcase|startsWith\(|endsWith\(|\.has\(|includes\(|indexOf\(|\bget\(|\[)\s*$/.test(before)) {
			flags.push(match[1]!);
		} else if (
			/^\s*["'`]--/.test(line.slice(match.index)) &&
			/^\s*:/.test(line.slice(match.index! + match[0].length))
		) {
			flags.push(match[1]!);
		} else if (/,\s*$/.test(before) && /\bparse\w*\(|\bflag\w*\(|\bvalue\w*\(/i.test(before)) {
			flags.push(match[1]!);
		}
	}
	// Help text: an option line ("  --flag <value>  Description") or a usage line ("[--flag]", "| --flag").
	if (/^\s*(?:-[A-Za-z]{1,3},\s*)?--[a-z]/.test(line) || /\$\{APP_NAME\}|Usage|\[--|\| --/.test(line)) {
		for (const match of line.matchAll(/(?:^|[\s[|(,])(--[a-z][a-z0-9]*(?:-[a-z0-9]+)*)/g)) flags.push(match[1]!);
	}
	return flags;
}

interface EnvScan {
	readonly reads: Map<string, string>;
	readonly names: Set<string>;
	readonly aliased: Set<string>;
}

/** Finds variables a file reads (process.env.X, env["X"], getEnvValue("X"), $env:X, ${X}), sets, or names. */
function scanEnv(file: string, content: string, constants: ReadonlyMap<string, string>, scan: EnvScan): void {
	const shell = /\.(?:sh|ps1)$/.test(file);
	const rust = file.endsWith(".rs");
	const resolve = (token: string): string | undefined => {
		const literal = /^["'`]((?:ATOMIC|PI)_[A-Z0-9_]+)["'`]$/.exec(token)?.[1];
		if (literal) return literal;
		const template = /^`\$\{(?:ENV_PREFIX|APP_PREFIX|APP_NAME\.toUpperCase\(\))\}_([A-Z0-9_]+)`$/.exec(token)?.[1];
		if (template) return `ATOMIC_${template}`;
		return constants.get(token);
	};
	content.split("\n").forEach((raw, index) => {
		const line = stripComment(raw);
		if (!line) return;
		const where = `${file}:${index + 1}`;
		const read = (name: string | undefined, aliased = false) => {
			if (name === undefined) return;
			if (!scan.reads.has(name)) scan.reads.set(name, where);
			if (aliased && name.startsWith("ATOMIC_")) scan.aliased.add(name);
		};
		for (const match of line.matchAll(ENV_NAME)) {
			const name = match[1]!;
			const at = match.index!;
			const before = line.slice(Math.max(0, at - 16), at);
			const after = line.slice(at + name.length);
			// A warning or error code such as { code: "ATOMIC_SESSION_TORN_LINE" } is not a variable.
			if (/code:\s*["'`]$/.test(before)) continue;
			if (/["'`]$/.test(before) || /(?:[eE]nv\.|\$env:|\$\{?)$/.test(before)) scan.names.add(name);
			const assigned = /^\s*=(?!=)/.test(after);
			const deleted = /\bdelete\s+[\w.]*$/.test(before);
			if (/[eE]nv\.$/.test(before) && !assigned && !deleted) read(name);
			if (/[eE]nv\[["'`]$/.test(before) && !/^["'`]\]\s*=(?!=)/.test(after) && !deleted) read(name);
			if (/\$env:$/.test(before) && !/^\s*=(?!=)/.test(after)) read(name);
			if (shell && /\$\{?$/.test(before)) read(name);
			if (rust && /["]$/.test(before) && /^"/.test(after)) read(name);
		}
		// getEnvValue and its kin also read the legacy PI_ name; helpers that take the environment first don't.
		for (const match of line.matchAll(/\b(?:getEnvValue|hasEnvValue|getEnvNames)\(\s*([\w$]+|["'`][^"'`]*["'`])/g)) {
			read(resolve(match[1]!), true);
		}
		for (const match of line.matchAll(
			/\b(?:envValue\w*|nonEmptyEnv|readEnv\w*)\(\s*[\w.]+\s*,\s*([\w$]+|["'`][^"'`]*["'`])/g,
		)) {
			read(resolve(match[1]!));
		}
		for (const match of line.matchAll(/(?:process\.env|\benv)\[\s*([A-Z][A-Z0-9_]*)\s*\](?!\s*=(?!=))/g)) {
			if (!/\bdelete\s+$/.test(line.slice(0, match.index))) read(constants.get(match[1]!));
		}
		for (const match of line.matchAll(/(?:getAtomicEnvValue|getTuiEnvValue)\(\s*["'`]([A-Z0-9_]+)["'`]/g)) {
			read(`ATOMIC_${match[1]}`, true);
		}
		for (const match of line.matchAll(/readSubagentEnv\(\s*["'`]([A-Z0-9_]+)["'`]/g)) {
			read(`ATOMIC_SUBAGENT_${match[1]}`, true);
		}
		for (const match of line.matchAll(
			/\$\{(?:ENV_PREFIX|APP_PREFIX|APP_NAME\.toUpperCase\(\))\}_([A-Z0-9_]*[A-Z0-9])(?![\w$])/g,
		)) {
			scan.names.add(`ATOMIC_${match[1]}`);
		}
	});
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
	// Benchmarks, like integration tests and examples, are never shipped.
	const rust = walk(repoRoot, "crates", (file) => file.endsWith(".rs"), new Set([...SKIPPED_DIRS, "benches"]));
	// A crate's roots: its library, binaries and build script, where Cargo.toml puts them or by Cargo's defaults.
	const crateRoots = new Set<string>();
	for (const manifest of walk(repoRoot, "crates", (file) => file.endsWith("/Cargo.toml"))) {
		const dir = path.posix.dirname(manifest);
		for (const match of text(manifest).matchAll(/^\s*(?:path|build)\s*=\s*"([^"]+)"/gm)) {
			crateRoots.add(path.posix.normalize(path.posix.join(dir, match[1]!)));
		}
		for (const file of rust) {
			const inCrate = file.startsWith(`${dir}/`) ? file.slice(dir.length + 1) : "";
			if (/^(?:src\/lib\.rs|src\/main\.rs|build\.rs|src\/bin\/[^/]+\.rs|src\/bin\/[^/]+\/main\.rs)$/.test(inCrate)) {
				crateRoots.add(file);
			}
		}
	}
	const installers = ["install.sh", "install.ps1"].filter((file) => existsSync(path.join(repoRoot, file)));
	const tests = [
		...walk(
			repoRoot,
			"packages",
			(file) => /\.test\.[mc]?[tj]s$/.test(file),
			new Set(["node_modules", "dist", ".git"]),
		),
		...walk(repoRoot, "test", (file) => /\.[mc]?[tj]s$/.test(file), new Set(["node_modules", "dist", ".git"])),
	];
	const rustParts = splitRustFiles(new Map(rust.map((file) => [file, text(file)])), crateRoots);
	const contents = new Map([
		...[...sources, ...installers].map((file): [string, string] => [file, text(file)]),
		...[...rustParts].map(([file, parts]): [string, string] => [file, parts.shipped]),
	]);

	// Constants that hold a variable's name, such as DEBUG_SETTING_ENV = "ATOMIC_DEBUG_SETTING".
	const constants = new Map<string, string>();
	const exportedConstants = new Set<string>();
	for (const content of contents.values()) {
		for (const match of content.matchAll(/\bexport\s+const\s+((?:ATOMIC|PI)_[A-Z0-9]+(?:_[A-Z0-9]+)*)\b/g)) {
			exportedConstants.add(match[1]!);
		}
		for (const match of content.matchAll(
			/\b(?:const|let)\s+([A-Za-z_]\w*)\s*=\s*["'`]((?:ATOMIC|PI)_[A-Z0-9_]+)["'`]/g,
		)) {
			constants.set(match[1]!, match[2]!);
		}
		const template =
			/\b(?:const|let)\s+([A-Za-z_]\w*)\s*=\s*`\$\{(?:ENV_PREFIX|APP_PREFIX|APP_NAME\.toUpperCase\(\))\}_([A-Z0-9_]*[A-Z0-9])`/g;
		for (const match of content.matchAll(template)) constants.set(match[1]!, `ATOMIC_${match[2]}`);
	}

	const cliFlags = new Set<string>();
	const slashCommands = new Set<string>();
	const subcommandActions = new Set<string>();
	const env: EnvScan = { reads: new Map(), names: new Set(), aliased: new Set() };
	for (const [file, content] of contents) {
		scanEnv(file, content, constants, env);
		for (const raw of content.split("\n")) {
			const line = stripComment(raw);
			if (!line) continue;
			if (CLI_FILE.test(file)) for (const flag of parserFlags(line)) cliFlags.add(flag);
			for (const match of line.matchAll(/registerFlag\(\s*["']([a-z][\w-]*)["']/g)) cliFlags.add(`--${match[1]}`);
			for (const match of line.matchAll(/registerCommand\(\s*["']([a-z][\w:-]*)["']/g)) slashCommands.add(match[1]!);
			for (const match of line.matchAll(/\bbare\(\s*["']([a-z][\w-]*)["']/g)) slashCommands.add(match[1]!);
			if (line.includes("UNLISTED_COMMANDS")) {
				for (const match of line.matchAll(/["']([a-z][\w-]*)["']/g)) slashCommands.add(match[1]!);
			}
			for (const match of line.matchAll(/(?:\$\{APP_NAME\}|\batomic) ([a-z][a-z-]*) ([a-z][a-z-]*)/g)) {
				subcommandActions.add(`${match[1]} ${match[2]}`);
			}
		}
	}
	const scriptEnvVars = new Set<string>();
	const scripts = [
		...walk(repoRoot, "scripts", (file) => /\.(?:ts|mts|js|mjs|sh|ps1)$/.test(file)),
		...walk(repoRoot, "packages", (file) => /^packages\/[^/]+\/scripts\/.+\.(?:ts|mts|js|mjs|sh|ps1)$/.test(file)),
	];
	for (const file of scripts) {
		const scan: EnvScan = { reads: new Map(), names: new Set(), aliased: new Set() };
		scanEnv(file, text(file), constants, scan);
		for (const name of [...scan.reads.keys(), ...scan.names]) scriptEnvVars.add(name);
	}
	const generatedText = text(GENERATED_PATHS_FILE);
	const generatedPaths = new Map<string, { command: string; line: number; instances: string[] }>();
	for (const [pattern, command] of Object.entries(JSON.parse(generatedText || "{}") as Record<string, string>)) {
		// Each `*` stands for a folder that exists, so `packages/*/dist` names every package's dist.
		let instances = [""];
		for (const segment of pattern.split("/")) {
			instances = instances.flatMap((prefix) => {
				if (segment !== "*") return [prefix ? `${prefix}/${segment}` : segment];
				const full = path.join(repoRoot, prefix);
				if (!existsSync(full)) return [];
				return readdirSync(full, { withFileTypes: true })
					.filter((entry) => entry.isDirectory())
					.map((entry) => (prefix ? `${prefix}/${entry.name}` : entry.name));
			});
		}
		generatedPaths.set(pattern, {
			command,
			line: lineAt(generatedText, generatedText.indexOf(`"${pattern}"`)),
			instances: pattern.includes("*") ? instances.sort() : [],
		});
	}
	const gitignore = text(".gitignore")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#"));
	const testEnvVars = new Set<string>();
	const testContents = [
		...tests.map((file): [string, string] => [file, text(file)]),
		...[...rustParts].map(([file, parts]): [string, string] => [file, parts.tests]),
	];
	for (const [file, content] of testContents) {
		const scan: EnvScan = { reads: new Map(), names: new Set(), aliased: new Set() };
		scanEnv(file, content, constants, scan);
		for (const name of [...scan.reads.keys(), ...scan.names]) testEnvVars.add(name);
	}

	const subcommands = new Set<string>();
	const sourceSubcommands = new Set<string>();
	for (const file of [
		"packages/coding-agent/src/main.ts",
		"packages/coding-agent/src/cli.ts",
		"packages/coding-agent/src/package-manager-cli-parser.ts",
		"packages/coding-agent/src/package-manager-cli.ts",
		"packages/coding-agent/src/config-command-parser.ts",
	]) {
		for (const line of text(file).split("\n")) {
			const dispatch = /(?:args\[0\]|command|subcommand|rawCommand|first|name)\s*===\s*["']([a-z][a-z-]*)["']/g;
			for (const match of line.matchAll(dispatch)) subcommands.add(match[1]!);
			for (const match of line.matchAll(/case\s+["']([a-z][a-z-]*)["']\s*:/g)) subcommands.add(match[1]!);
			if (/COMMAND_NAMES/.test(line) && line.includes("new Set")) {
				for (const match of line.matchAll(/["']([a-z][a-z-]*)["']/g)) {
					subcommands.add(match[1]!);
					if (/PACKAGE_COMMAND_NAMES/.test(line)) sourceSubcommands.add(match[1]!);
				}
			}
		}
	}

	const snapshotFlags = new Map<string, Set<string>>();
	const snapshotsCli = text("packages/coding-agent/src/cli/snapshots-command.ts");
	const worktreeList = /WORKTREE_SUBCOMMANDS[^=]*=\s*new Set\(\[([^\]]*)\]/.exec(snapshotsCli);
	const blocks = [...snapshotsCli.matchAll(/if \(subcommand === "([a-z-]+)"\)/g)];
	// Flags a parser names through a constant of the file, such as `EXPECT_BASE_FLAGS[arg]`.
	const flagConstants = [...snapshotsCli.matchAll(/^const ([A-Z][A-Z0-9_]*) = \{\n([\s\S]*?)\n\} as const;/gm)].map(
		(constant) => ({ name: constant[1]!, flags: [...constant[2]!.matchAll(/"(--[a-z0-9-]+)":/g)].map((m) => m[1]!) }),
	);
	blocks.forEach((block, index) => {
		const body = snapshotsCli.slice(block.index, blocks[index + 1]?.index ?? snapshotsCli.length);
		const add = (name: string, part: string) => {
			const flags = snapshotFlags.get(name) ?? new Set<string>();
			for (const match of part.matchAll(/"(--[a-z0-9-]+)"/g)) flags.add(match[1]!);
			for (const constant of flagConstants) {
				if (part.includes(`${constant.name}[`)) for (const flag of constant.flags) flags.add(flag);
			}
			snapshotFlags.set(name, flags);
		};
		if (block[1] !== "base") {
			add(block[1]!, body);
			return;
		}
		const actions = [...body.matchAll(/if \(action === "[a-z]+"(?: \|\| action === "[a-z]+")*\)/g)];
		actions.forEach((action, at) => {
			const part = body.slice(action.index, actions[at + 1]?.index ?? body.length);
			for (const name of action[0].match(/"([a-z]+)"/g) ?? []) add(`base ${name.slice(1, -1)}`, part);
		});
	});
	// `atomic snapshots host VERB` runs the command HOST_VERBS maps it to, with that command's flags, and takes
	// `--worktree` where that command does.
	const worktreeCommands = new Set([...(worktreeList?.[1] ?? "").matchAll(/"([a-z-]+)"/g)].map((m) => m[1]!));
	const hostVerbs = /const HOST_VERBS\b[\s\S]*?Object\.entries\(\{([\s\S]*?)\}\)/.exec(snapshotsCli)?.[1] ?? "";
	for (const verb of hostVerbs.matchAll(/([a-z]+): \[([^\]]*)\]/g)) {
		const command = [...verb[2]!.matchAll(/"([a-z-]+)"/g)].map((word) => word[1]).join(" ");
		const flags = snapshotFlags.get(command);
		if (flags === undefined) continue;
		snapshotFlags.set(`host ${verb[1]}`, new Set([...flags, ...(worktreeCommands.has(command) ? ["--worktree"] : [])]));
	}

	const definedAt = new Map<string, Location>();
	// The RpcCommand union and the unions it names, such as AgentViewRpcCommand.
	const rpcFiles = walk(repoRoot, "packages/coding-agent/src/modes/rpc", (file) => file.endsWith(".ts")).map(
		(file): [string, string] => [file, text(file)],
	);
	const rpcCommands = new Set<string>();
	const pending = ["RpcCommand"];
	const seen = new Set<string>();
	while (pending.length > 0) {
		const name = pending.pop()!;
		if (seen.has(name)) continue;
		seen.add(name);
		const union = new RegExp(`^export type ${escapeRegExp(name)} =([\\s\\S]*?)\\n(?=[^\\t |\\n])`, "m");
		for (const [file, content] of rpcFiles) {
			const found = union.exec(content);
			if (!found) continue;
			const start = found.index + found[0].length - found[1]!.length;
			for (const match of found[1]!.matchAll(/type: "([a-z_]+)"/g)) {
				rpcCommands.add(match[1]!);
				if (!definedAt.has(`rpc:${match[1]}`)) {
					definedAt.set(`rpc:${match[1]}`, { file, line: lineAt(content, start + match.index!) });
				}
			}
			for (const match of found[1]!.matchAll(/^\s*\|\s*([A-Z]\w*Command)\s*$/gm)) pending.push(match[1]!);
			break;
		}
	}

	for (const match of text("packages/tui/src/builtin-command-names.ts").matchAll(/"([a-z][a-z-]*)"/g)) {
		slashCommands.add(match[1]!);
	}
	const apiTypes = "packages/coding-agent/src/core/extensions/api-types.ts";
	const apiTypesText = text(apiTypes);
	const extensionEvents = new Set<string>();
	for (const match of apiTypesText.matchAll(/event: "([a-z_]+)"/g)) {
		extensionEvents.add(match[1]!);
		if (!definedAt.has(`event:${match[1]}`)) {
			definedAt.set(`event:${match[1]}`, { file: apiTypes, line: lineAt(apiTypesText, match.index!) });
		}
	}
	const schemaFile = "packages/coding-agent/schemas/settings.schema.json";
	const schemaText = text(schemaFile);
	for (const [key, line] of schemaKeyLines(schemaText)) definedAt.set(`setting:${key}`, { file: schemaFile, line });
	const keybindingIds = new Set(
		[
			...text("packages/tui/src/keybindings.ts").matchAll(/"((?:tui|app)\.[\w.]+)":\s*\{/g),
			...text("packages/coding-agent/src/core/keybindings.ts").matchAll(/"((?:tui|app)\.[\w.]+)":\s*\{/g),
		].map((match) => match[1]!),
	);

	const npmScripts = new Map<string, Set<string>>();
	const packageDirs = new Map<string, string>();
	const manifests = [
		"package.json",
		...walk(repoRoot, "packages", (file) => /^packages\/[^/]+\/package\.json$/.test(file)),
	];
	let rootPackage = "";
	for (const file of manifests) {
		const manifest = JSON.parse(text(file)) as { name?: string; scripts?: Record<string, string> };
		const name = manifest.name ?? file;
		if (file === "package.json") rootPackage = name;
		else packageDirs.set(path.posix.dirname(file), name);
		npmScripts.set(name, new Set(Object.keys(manifest.scripts ?? {})));
	}

	return {
		settings: settingsFacts(schemaText || "{}"),
		cliFlags,
		subcommands,
		subcommandActions,
		sourceSubcommands,
		snapshotFlags,
		worktreeSubcommands: new Set([...(worktreeList?.[1] ?? "").matchAll(/"([a-z-]+)"/g)].map((m) => m[1]!)),
		envReads: env.reads,
		envNames: env.names,
		testEnvVars,
		scriptEnvVars,
		generatedPaths,
		gitignore,
		legacyAliased: env.aliased,
		exportedConstants,
		definedAt,
		rpcCommands,
		slashCommands,
		extensionEvents,
		keybindingIds,
		npmScripts,
		packageDirs,
		rootPackage,
		fileExists: (file) => existsSync(path.join(repoRoot, file)),
	};
}

function main(): void {
	const here = path.dirname(fileURLToPath(import.meta.url));
	const repoRoot = path.resolve(here, "../../..");
	const exceptionsText = readFileSync(path.join(repoRoot, EXCEPTIONS_FILE), "utf8");
	const docs = loadDocs(repoRoot);
	const findings = checkDocs(
		collectCodeFacts(repoRoot),
		docs,
		JSON.parse(exceptionsText) as Exceptions,
		exceptionsText,
	);
	if (findings.length === 0) {
		console.log(`Docs facts check passed (${docs.length} files).`);
		return;
	}
	const github = process.env.GITHUB_ACTIONS === "true";
	// GitHub Actions reads annotations from standard output.
	for (const finding of findings) (github ? console.log : console.error)(formatFinding(finding, { github }));
	console.error(
		`\nDocs facts check found ${findings.length} problem(s). Fix the doc, or the code it describes. If the code can't show a name (for example, a variable name a reader chooses), add it with the reason to ${EXCEPTIONS_FILE}. See "Check docs against the code" in CONTRIBUTING.md.`,
	);
	process.exitCode = 1;
}

if (import.meta.main) main();
