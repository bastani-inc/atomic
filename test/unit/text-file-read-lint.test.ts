/**
 * The Biome plugin scripts/biome/text-file-read.grit refuses `readFileSync(path, "utf8")` in shipped package code: Node
 * 24.21 to 24.23 can abort the process when that call's UTF-8 fast path reads short (nodejs/node#66341). A read that
 * cannot come back short says why in a suppression comment, which is the check's allowlist.
 *
 * Biome runs here with a copy of the repository's own configuration (biome.json, the packages' nested biome.json files
 * and scripts/biome), over files laid out where the packages keep the code they ship, so the test covers which files the
 * configuration lints as well as the plugin's pattern.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, test } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const BIOME = createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome");
const BIOME_TIMEOUT_MS = 60_000;

interface Finding {
	readonly file: string;
	readonly line: number;
	readonly category: string;
	readonly message: string;
}

let root: string;
let findings: Finding[];

/** A read the check refuses wherever it is product code. */
const REFUSED = 'import { readFileSync } from "node:fs";\nexport const text = readFileSync("a.json", "utf8");\n';

/** Where the packages keep code they ship, as their package.json `files` name it: each is checked. */
const SHIPPED = [
	"packages/coding-agent/src/probe.ts",
	"packages/ai/src/probe.ts",
	"packages/subagents/src/probe.ts",
	"packages/intercom/probe.ts",
	"packages/intercom/broker/probe.ts",
	"packages/intercom/ui/probe.ts",
	"packages/web-access/probe.ts",
	"packages/web-access/curator-page-assets/probe.ts",
	"packages/mcp/probe.ts",
	"packages/storage-postgres/probe.js",
	"packages/subagents/skills/feedback/scripts/probe.mjs",
];

/** Tests, examples, a package's own build scripts, and the repository's code outside packages: not checked. */
const NOT_SHIPPED = [
	"packages/coding-agent/test/probe.ts",
	"packages/coding-agent/src/probe.test.ts",
	"packages/coding-agent/examples/probe.ts",
	"packages/ai/scripts/probe.ts",
	"test/unit/probe.ts",
	"scripts/probe.ts",
];

const sources: Record<string, string> = {
	"packages/coding-agent/src/reads.ts": [
		'import * as fs from "node:fs";',
		'import { readFileSync } from "node:fs";',
		'export const a = readFileSync("settings.json", "utf8");',
		"export const b = fs.readFileSync('settings.json', 'utf-8');",
		'export const c = readFileSync("settings.json", { encoding: "utf8", flag: "r" });',
		"export const d = readFileSync(",
		'	"settings.json",',
		'	"utf8",',
		");",
		'export const e = readFileSync("settings.json", { "encoding": "utf8" });',
		'export const f = readFileSync("settings.json").toString("utf8");',
		'export const g = readFileSync("settings.json", "latin1");',
		'export const h = readFileSync("settings.json", "UTF-8");',
		'export const i = readFileSync("settings.json", { flag: "r", nested: { encoding: "utf8" } });',
		"export const j = readFileSync(0);",
		"// biome-ignore lint/plugin/text-file-read: the fixture's stand-in for a reason this read cannot come back short",
		'export const k = readFileSync("/proc/self/stat", "utf8");',
		"",
	].join("\n"),
	"packages/coding-agent/src/stale-allowance.ts": [
		'import { readFileSync } from "node:fs";',
		"// biome-ignore lint/plugin/text-file-read: this read was changed to bytes, so this line allows nothing",
		'export const a = readFileSync("settings.json").toString("utf8");',
		"",
	].join("\n"),
	...Object.fromEntries([...SHIPPED, ...NOT_SHIPPED].map((file) => [file, REFUSED])),
};

/** The repository's Biome configuration: the root file, each package's nested file and the plugins they name. */
function copyConfiguration(target: string): void {
	cpSync(join(REPO_ROOT, "biome.json"), join(target, "biome.json"));
	cpSync(join(REPO_ROOT, "scripts", "biome"), join(target, "scripts", "biome"), { recursive: true });
	for (const name of readdirSync(join(REPO_ROOT, "packages"))) {
		const nested = join(REPO_ROOT, "packages", name, "biome.json");
		if (!existsSync(nested)) continue;
		mkdirSync(join(target, "packages", name), { recursive: true });
		cpSync(nested, join(target, "packages", name, "biome.json"));
	}
}

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "atomic-text-file-read-"));
	copyConfiguration(root);
	for (const [file, text] of Object.entries(sources)) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), text);
	}
	const run = spawnSync(process.execPath, [BIOME, "lint", "--reporter=json", "--max-diagnostics=none", "."], {
		cwd: root,
		encoding: "utf8",
		timeout: BIOME_TIMEOUT_MS,
	});
	const report = JSON.parse(run.stdout) as {
		diagnostics: { category: string; message: string; location: { path: string; start: { line: number } } }[];
	};
	findings = report.diagnostics.map((diagnostic) => ({
		file: diagnostic.location.path.replaceAll("\\", "/"),
		line: diagnostic.location.start.line,
		category: diagnostic.category,
		message: diagnostic.message,
	}));
}, BIOME_TIMEOUT_MS);

afterAll(() => {
	if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

function linesIn(file: string, category: string): number[] {
	return findings
		.filter((finding) => finding.file.endsWith(file) && finding.category === category)
		.map((finding) => finding.line)
		.sort((left, right) => left - right);
}

test("a readFileSync that decodes UTF-8 on Node's fast path is refused in each way it is written", () => {
	// Two arguments in either quotes, an options object with the key bare or quoted, a call through fs, one over lines.
	assert.deepEqual(linesIn("packages/coding-agent/src/reads.ts", "plugin"), [3, 4, 5, 6, 10]);
});

test("the bytes form, another encoding, a nested encoding, or an allowance with its reason is not refused", () => {
	// Lines 11 to 17: toString("utf8"); "latin1" and "UTF-8", which Node decodes off its fast path; an encoding in an
	// object nested in the options; a file descriptor; and an allowed /proc read.
	assert.deepEqual(
		linesIn("packages/coding-agent/src/reads.ts", "plugin").filter((line) => line > 10),
		[],
	);
	assert.deepEqual(linesIn("packages/coding-agent/src/reads.ts", "suppressions/unused"), []);
});

test("an allowance whose read no longer needs it is reported, so the allowlist cannot go stale", () => {
	assert.deepEqual(linesIn("packages/coding-agent/src/stale-allowance.ts", "suppressions/unused"), [2]);
});

test("the repository's configuration checks every place a package keeps the code it ships", () => {
	for (const file of SHIPPED) assert.deepEqual(linesIn(file, "plugin"), [2], file);
});

test("tests, examples, a package's build scripts and the repository's own code outside packages are not checked", () => {
	for (const file of NOT_SHIPPED) assert.deepEqual(linesIn(file, "plugin"), [], file);
});

test("the message names the helper coding-agent has, and the bytes form with the call's other options elsewhere", () => {
	const message = (file: string) =>
		findings.find((finding) => finding.file.endsWith(file) && finding.category === "plugin")?.message ?? "";
	assert.match(message("packages/coding-agent/src/reads.ts"), /readTextFileSync from src\/utils\/read-text-file\.ts/);
	assert.match(
		message("packages/intercom/broker/probe.ts"),
		/readFileSync\(path\)\.toString\('utf8'\), keeping any other/,
	);
	assert.match(message("packages/intercom/broker/probe.ts"), /biome-ignore lint\/plugin\/text-file-read: <reason>/);
});
