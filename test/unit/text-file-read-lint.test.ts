/**
 * The Biome plugin scripts/biome/text-file-read.grit refuses `readFileSync(path, "utf8")` in product code: Node 24.21 to
 * 24.23 abort the process when that call reads a file another process is rewriting in place (nodejs/node#66341). A read
 * that may keep the fast path says why in a suppression comment, which is the check's allowlist.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, test } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const PLUGIN = join(REPO_ROOT, "scripts", "biome", "text-file-read.grit");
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

/** The read the check refuses in product code, in a file that is not product code. */
const OUTSIDE_PRODUCT = 'import { readFileSync } from "node:fs";\nreadFileSync("a.json", "utf8");\n';

const sources: Record<string, string> = {
	"packages/coding-agent/src/reads.ts": [
		'import * as fs from "node:fs";',
		'import { readFileSync } from "node:fs";',
		'export const a = readFileSync("settings.json", "utf8");',
		"export const b = fs.readFileSync('settings.json', 'utf-8');",
		'export const c = readFileSync("settings.json", { encoding: "utf8", flag: "r" });',
		"export const d = readFileSync(",
		'	"settings.json",',
		'	"UTF-8",',
		");",
		'export const e = readFileSync("settings.json").toString("utf8");',
		'export const f = readFileSync("settings.json", "latin1");',
		"export const g = readFileSync(0);",
		"// biome-ignore lint/plugin/text-file-read: /proc/self/stat is made by the kernel at each read",
		'export const h = readFileSync("/proc/self/stat", "utf8");',
		"",
	].join("\n"),
	"packages/intercom/broker/reads.ts": [
		'import { readFileSync } from "node:fs";',
		'export const a = readFileSync("broker.json", "utf8");',
		"",
	].join("\n"),
	"packages/coding-agent/src/stale-allowance.ts": [
		'import { readFileSync } from "node:fs";',
		"// biome-ignore lint/plugin/text-file-read: this read was changed to bytes, so this line allows nothing",
		'export const a = readFileSync("settings.json").toString("utf8");',
		"",
	].join("\n"),
	"packages/coding-agent/test/reads.ts": OUTSIDE_PRODUCT,
	"packages/coding-agent/src/reads.test.ts": OUTSIDE_PRODUCT,
	"packages/ai/scripts/generate.ts": OUTSIDE_PRODUCT,
	"packages/coding-agent/examples/read.ts": OUTSIDE_PRODUCT,
	"test/unit/reads.ts": OUTSIDE_PRODUCT,
	"scripts/build.ts": OUTSIDE_PRODUCT,
};

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "atomic-text-file-read-"));
	for (const [file, text] of Object.entries(sources)) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), text);
	}
	writeFileSync(
		join(root, "biome.json"),
		JSON.stringify({
			root: true,
			plugins: [PLUGIN],
			linter: { enabled: true, rules: { preset: "none" } },
			formatter: { enabled: false },
			assist: { enabled: false },
			files: { includes: ["**/*.ts"] },
		}),
	);
	const run = spawnSync(process.execPath, [BIOME, "lint", "--reporter=json", `--config-path=${root}`, root], {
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

test("a UTF-8 readFileSync in product code is refused in each way it is written", () => {
	// Two arguments, single or double quotes, any case, an options object, a call through fs, and one over several lines.
	assert.deepEqual(linesIn("packages/coding-agent/src/reads.ts", "plugin"), [3, 4, 5, 6]);
	assert.deepEqual(linesIn("packages/intercom/broker/reads.ts", "plugin"), [2]);
});

test("a read of the bytes, another encoding, or a read whose suppression gives its reason is allowed", () => {
	// Lines 10 to 14 of reads.ts: toString("utf8"), "latin1", a file descriptor, and an allowed /proc read.
	assert.deepEqual(
		linesIn("packages/coding-agent/src/reads.ts", "plugin").filter((line) => line >= 10),
		[],
	);
	assert.deepEqual(linesIn("packages/coding-agent/src/reads.ts", "suppressions/unused"), []);
});

test("an allowance whose read no longer needs it is reported, so the allowlist cannot go stale", () => {
	assert.deepEqual(linesIn("packages/coding-agent/src/stale-allowance.ts", "suppressions/unused"), [2]);
});

test("tests, scripts, examples and the repository's own code outside packages are not product code", () => {
	for (const file of [
		"packages/coding-agent/test/reads.ts",
		"packages/coding-agent/src/reads.test.ts",
		"packages/ai/scripts/generate.ts",
		"packages/coding-agent/examples/read.ts",
		"test/unit/reads.ts",
		"scripts/build.ts",
	])
		assert.deepEqual(linesIn(file, "plugin"), [], file);
});

test("the message names the helper coding-agent has, and the bytes form elsewhere", () => {
	const codingAgent = findings.find((finding) => finding.file.endsWith("packages/coding-agent/src/reads.ts"));
	const intercom = findings.find((finding) => finding.file.endsWith("packages/intercom/broker/reads.ts"));
	assert.match(codingAgent?.message ?? "", /readTextFileSync from src\/utils\/read-text-file\.ts/);
	assert.match(intercom?.message ?? "", /readFileSync\(path\)\.toString\('utf8'\)/);
	assert.match(intercom?.message ?? "", /biome-ignore lint\/plugin\/text-file-read: <reason>/);
});
