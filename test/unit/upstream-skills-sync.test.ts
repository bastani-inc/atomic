/// <reference path="../../packages/coding-agent/src/utils/highlight-js-lib-index.d.ts" />

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, test } from "vitest";
import { DefaultResourceLoader, getSkillCatalog } from "../../packages/coding-agent/src/core/resource-loader.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import { createSkillRouter } from "../../packages/coding-agent/src/core/tools/skill-protocol.js";
import { parseFrontmatter } from "../../packages/coding-agent/src/utils/frontmatter.js";
import { createGitEnvironment } from "../../packages/coding-agent/src/utils/git-env.js";
import { clearSkillCache, resolveSkills } from "../../packages/subagents/src/agents/skills.js";
import { moduleDir, spawnSyncCollect } from "../helpers/runtime.js";

const root = resolve(moduleDir(import.meta.url), "../..");
const subagentSkills = join(root, "packages/subagents/skills");
const liteparseSkill = join(subagentSkills, "liteparse");
const agentDesktopSkill = join(subagentSkills, "agent-desktop");

// run-llama/llamaparse-agent-skills `main` at 2dcef7c62417bd2ec4671fce4621bb1e8cce48d0
// ships exactly these two files under `skills/liteparse/`, both tracked as 100644; the
// hashes are those of Atomic's adapted copies.
const liteparseTree: ReadonlyArray<readonly [path: string, sha256: string]> = [
	["SKILL.md", "b29e84f059c9b8848feaf8963f8212d8ce4d8d4a54b0ce2be55561b4f8b5cb02"],
	["scripts/search.py", "1083ec9446aec0fe827c1d42d01364201d89eac6ca2b95b4a7aacb3c609865d4"],
];
// Reversing Atomic's documented adaptations must reproduce each canonical upstream
// file byte-for-byte, which proves no undocumented local drift exists.
const liteparseAdaptations: ReadonlyArray<readonly [atomic: string, canonical: string]> = [
	["# LiteParse\n", "# Effective LiteParse\n"],
	["\nscripts/search.py /tmp/doc.txt", "\n./.claude/skills/effective-liteparse/scripts/search.py /tmp/doc.txt"],
];
const liteparseCanonicalSkillSha256 = "c4982f937fe569cd109801e9c6f0bd80219df93835d9a206bae6958c5e3c841c";
// search.py writes UTF-8 to a pipe in Windows' ANSI code page, cuts the file into chunks at
// line ends (a character split between two 64 KiB blocks failed to decode), numbers each
// match by its line in the whole file, and asks bm25s for no more matches than a chunk has
// lines (it raised for a chunk, or a document, with fewer lines than -k).
const liteparseSearchAdaptations: ReadonlyArray<readonly [atomic: string, canonical: string]> = [
	[
		"import asyncio\nimport codecs\nimport io\nimport sys\nfrom typing import TypedDict, cast\n",
		"import asyncio\nfrom typing import TypedDict, cast\n",
	],
	[
		'\ndef _expand(corpus: list[LineRecord], match: LineRecord, n: int, first_line: int) -> str:\n    idx = match["index"]\n',
		'\ndef _expand(corpus: list[LineRecord], match: LineRecord, n: int) -> str:\n    idx = match["index"]\n',
	],
	[
		'    end = min(len(corpus) - 1, idx + n)\n    # Atomic: numbered by the line in the whole file, not in the chunk.\n    return f"Lines {first_line + start} - {first_line + end}\\n\\n\\n" + "\\n".join(\n        [c["content"] for c in corpus[start : end + 1]]\n',
		'    end = min(len(corpus) - 1, idx + n)\n    return f"Lines {start} - {end}\\n\\n\\n" + "\\n".join(\n        [c["content"] for c in corpus[start : end + 1]]\n',
	],
	[
		"def _retrieve(\n    corpus: list[LineRecord], query: str, top_k: int | None, expand: int = 0, first_line: int = 0\n) -> list[tuple[str, float]]:\n",
		"def _retrieve(\n    corpus: list[LineRecord], query: str, top_k: int | None, expand: int = 0\n) -> list[tuple[str, float]]:\n",
	],
	[
		"    query_tokens = bm25s.tokenize(query)\n    # Atomic: bm25s refuses to return more matches than the chunk has lines.\n    docs, scores = retriever.retrieve(query_tokens, k=min(top_k or 10, len(corpus)))\n\n",
		"    query_tokens = bm25s.tokenize(query)\n    docs, scores = retriever.retrieve(query_tokens, k=top_k or 10)\n\n",
	],
	[
		"    for doc, score in zip(docs[0].tolist(), scores[0].tolist()):\n        window = _expand(corpus, doc, expand, first_line) if expand > 0 else [doc]\n        results.append((cast(str, window), score))\n",
		"    for doc, score in zip(docs[0].tolist(), scores[0].tolist()):\n        window = _expand(corpus, doc, expand) if expand > 0 else [doc]\n        results.append((cast(str, window), score))\n",
	],
	[
		"def _chunk_and_retrieve(\n    content: str, query: str, top_k: int | None, expand_n: int, first_line: int\n) -> list[tuple[str, float]]:\n    corpus = _chunk(content)\n    return _retrieve(corpus, query, top_k, expand_n, first_line)\n\n",
		"def _chunk_and_retrieve(\n    content: str, query: str, top_k: int | None, expand_n: int\n) -> list[tuple[str, float]]:\n    corpus = _chunk(content)\n    return _retrieve(corpus, query, top_k, expand_n)\n\n",
	],
	[
		"async def process_chunk(\n    content: str, query: str, top_k: int | None, expand_n: int, first_line: int\n) -> list[tuple[str, float]]:\n",
		"async def process_chunk(\n    content: bytes, query: str, top_k: int | None, expand_n: int\n) -> list[tuple[str, float]]:\n",
	],
	[
		"        _chunk_and_retrieve,\n        content,\n        query,\n",
		'        _chunk_and_retrieve,\n        content.decode("utf-8"),\n        query,\n',
	],
	["        expand_n,\n        first_line,\n    )\n", "        expand_n,\n    )\n"],
	[
		'            # read 64KB chunks\n            # Atomic: a chunk ends at the last line end of its block (the last chunk at the end of the file), so no\n            # character or line is cut in two, and carries the number of its first line in the whole file. A file of\n            # one block is one chunk, as before.\n            first_line = 0\n            pending: list[bytes] = []  # the start of a line not ended yet, from earlier blocks\n            block = await f.read(65536)\n            while block:\n                following = await f.read(65536)\n                cut = block.rfind(b"\\n") + 1 if following else len(block)\n                if cut:\n                    content = b"".join([*pending, block[:cut]]).decode("utf-8")\n                    pending = [block[cut:]]\n                    tasks.append(\n                        tg.create_task(process_chunk(content, query, top_k, expand_n or 5, first_line))\n                    )\n                    first_line += len(content.splitlines())\n                else:\n                    pending.append(block)\n                block = following\n    results = [task.result() for task in tasks]\n',
		"            # read 64KB chunks\n            while chunk := await f.read(65536):\n                tasks.append(\n                    tg.create_task(process_chunk(chunk, query, top_k, expand_n or 5))\n                )\n    results = [task.result() for task in tasks]\n",
	],
	[
		'if __name__ == "__main__":\n    # Atomic: matches are read from a pipe as UTF-8, but on Windows Python before 3.15 writes to a pipe in the ANSI\n    # code page, such as cp1252, which has no separator line and lacks most characters: write UTF-8 unless the stream\n    # already does.\n    for stream in (sys.stdout, sys.stderr):\n        if isinstance(stream, io.TextIOWrapper) and codecs.lookup(stream.encoding).name != "utf-8":\n            stream.reconfigure(encoding="utf-8", errors="backslashreplace")\n    main()\n',
		'if __name__ == "__main__":\n    main()\n',
	],
];
const liteparseCanonicalSearchSha256 = "72d960a0600ebcef1252c558159c5fa6b9e7ee23baad36a07ca878dd42cc9bfd";

// vercel-labs/agent-desktop `skills/agent-desktop` at tag v1.4.1 (commit
// e00ed7ab4b53e5dbbe2a01600783b33ca97fbd29, tree d5da0edf6bb0d213fc79dc4aaf25f1f99dd7b862)
// holds only SKILL.md, the core guide the CLI compiles in and prints with
// `agent-desktop skills get desktop`; the platform guides stay CLI-served through
// `agent-desktop skills get platform`. v1.4.0 dropped the core guide's
// `commands-*` and `workflows` references. Its frontmatter is Atomic-owned and its
// body carries two documented adaptations: the "Install and permissions" section
// before "First run", and the paragraph after the fast path that keeps an app open
// across tool calls. Removing both must reproduce upstream's body byte-for-byte,
// so a future sync reapplies them instead of losing them, and no undocumented
// drift can hide.
const agentDesktopUpstream = {
	repo: "https://github.com/vercel-labs/agent-desktop",
	path: "skills/agent-desktop",
	ref: "refs/tags/v1.4.1",
	treeSha: "d5da0edf6bb0d213fc79dc4aaf25f1f99dd7b862",
} as const;
const agentDesktopSkillBodySha256 = "543373ad7b11fa7a59ba1cd3f87661e06f017c6144a5f24ac1c64ab1d0e63724";
const agentDesktopUpstreamSkillBodySha256 = "bbc6f8d9a5e6db0406cb0852e32c9d6953c716a6964d010057f43d5fd6f3c87a";

// pbakaus/impeccable authoritative `.pi/skills/impeccable` distribution:
// skill-v4.13.20 at 3eeb7001d3 / commit d2467a4db581015a38ace64c73ed188ce4e1fd00 (engine 0.1.55, upstream beta)
// prior skill-v4.13.18 at 0f7da93524 / commit a298c522abcf1b4640b05982050d46b808d155df (engine 0.1.53, upstream beta)
// prior skill-v4.13.13 at ec3bd985e7 / commit 364be355e50c8f0773522b81f3290f3f4d1326ae (engine 0.1.48, upstream beta)
// prior skill-v4.13.9 at 67f00b2d92 / commit 6a527d044d25b547437fac2a982c2e4466cdf9e7 (engine 0.1.44, upstream beta)
// prior skill-v4.13.8 at 865341d8ce / commit 246123e2cff965b81ae1faafcacd793fb3fea470 (engine 0.1.42)
// prior skill-v4.13.6 at 1337b6b631 / commit cfbddd632568e4d04a591ed7d5aec543c71cc32e (engine 0.1.40)
// prior skill-v4.13.4 at 0c5e18eca2 / commit 8dd00d9389a3bdb0db967cfe24298b6a23c60c35 (engine 0.1.38)
// prior skill-v4.13.2 at bbb45d3245 / commit 179c3919db60d1b097268e241c96cd198698a929 (engine 0.1.36)
// prior skill-v4.13.1 at e5ef4aaf7a / commit 1fa36c1d1b478d7bb3bc8ec51c9a5e94ce2e7b61 (engine 0.1.35)
// prior skill-v4.12.1 at defb6fd273 / commit 4192acd317acc338a5e2a931eec6ba483af81698 (engine 0.1.33)
// prior skill-v4.12.0 at fa1bee0b9c / commit e8bb44356318379e054dc61c46b1340060945d4f (engine 0.1.32)
// prior skill-v4.11.1 at 2a8a0ca09eaf4a23daab9e910a7db259b11163cb (engine 0.1.31)
// prior skill-v4.1.1 `.agents` distribution at 5a149f3fdb1b5793f10567233b1dcab98fc305fd
//
// `scripts/bin/<os>-<arch>/` is deliberately absent: the engine binary is
// gitignored, and the launcher downloads and checksum-verifies it on first run.
const impeccableTree = `
SKILL.md
reference/adapt.md
reference/adapt.native.md
reference/android.md
reference/animate.md
reference/audit.md
reference/audit.native.md
reference/bolder.md
reference/clarify.md
reference/colorize.md
reference/component-review.md
reference/craft-floor.md
reference/craft.md
reference/critique-rubric.md
reference/critique.md
reference/degraded/asset-producer.md
reference/degraded/documenter.md
reference/degraded/finish-reviewer.md
reference/degraded/manual-edit-applier.md
reference/degraded/motion-reviewer.md
reference/delight.md
reference/distill.md
reference/doctor.md
reference/document.md
reference/extract.md
reference/generate.md
reference/harden.md
reference/hooks.md
reference/init.md
reference/ios.md
reference/layout.md
reference/live-setup.md
reference/live.md
reference/mode-operate.md
reference/mode-persuade.md
reference/mode-read.md
reference/new-work-comp.md
reference/new-work-world.md
reference/new-work.md
reference/onboard.md
reference/operate.md
reference/optimize.md
reference/overdrive.md
reference/polish.md
reference/quieter.md
reference/region-map.md
reference/routing.md
reference/shape.md
reference/typeset.md
reference/visualize.md
scripts/VERSION
scripts/command-metadata.json
scripts/data/font-index-failures.json
scripts/data/font-index.json
scripts/engine-checksums.txt
scripts/impeccable
scripts/impeccable.cmd
scripts/live-browser-dom.js
scripts/live-browser-ignores.js
scripts/live-browser-session.js
scripts/live-browser.js
scripts/modern-screenshot.umd.js
`
	.trim()
	.split("\n");
const impeccableExecutables = new Set(["scripts/impeccable"]);
// Atomic adds provenance to SKILL.md, removes references to the retired editor
// from the listed guides and live overlay, defaults both launchers to no
// telemetry, update checks or sign-in offers, clears the cmd launcher's
// IMPECCABLE_BIN check result before that check, keeps live IDs on a CSPRNG and helper scripts on
// the serving origin, and applies CodeQL fixes to live-browser.js (same-window
// origin verification on detect postMessage events, sequence-guarded variant
// selection cleanup, canvas save/restore color parsing, and removal of
// overwritten/unused code). Pin these reviewed files separately from the
// upstream bytes so future syncs cannot silently drop a patch or introduce
// other drift.
const impeccableAdaptedPaths = new Set([
	"SKILL.md",
	"reference/animate.md",
	"reference/generate.md",
	"reference/hooks.md",
	"reference/live.md",
	"reference/new-work-comp.md",
	"reference/new-work.md",
	"scripts/impeccable",
	"scripts/impeccable.cmd",
	"scripts/live-browser-dom.js",
	"scripts/live-browser-session.js",
	"scripts/live-browser.js",
]);
const impeccableLauncherOptOuts: ReadonlyArray<readonly [path: string, atomic: string, upstreamSha256: string]> = [
	[
		"scripts/impeccable",
		`# Atomic ships this skill inside its own release and cannot self-update, so the
# engine's daily update check and its anonymous concept-roll ping stay off. Its
# sign-in offers stay off too, even when another install of the engine cached
# the account service's offer in the shared ~/.impeccable. The engine also skips
# its catalog roll request (IMPECCABLE_OFFLINE) and its account preference sync
# (IMPECCABLE_NO_SWITCH_SYNC). Do not refresh shared macOS engines or probe
# other engines on PATH. A value the caller sets wins.
: "\${IMPECCABLE_NO_TELEMETRY:=1}"
: "\${IMPECCABLE_NO_UPDATE_CHECK:=1}"
: "\${IMPECCABLE_NO_SIGN_IN_OFFER:=1}"
: "\${IMPECCABLE_OFFLINE:=1}"
: "\${IMPECCABLE_NO_SWITCH_SYNC:=1}"
: "\${IMPECCABLE_NO_ENGINE_CONSOLIDATION:=1}"
: "\${IMPECCABLE_NO_PATH_PROBE:=1}"
: "\${IMPECCABLE_NO_CODEX_TRUST:=1}"
export IMPECCABLE_NO_TELEMETRY IMPECCABLE_NO_UPDATE_CHECK IMPECCABLE_NO_SIGN_IN_OFFER IMPECCABLE_OFFLINE IMPECCABLE_NO_SWITCH_SYNC
export IMPECCABLE_NO_ENGINE_CONSOLIDATION IMPECCABLE_NO_PATH_PROBE IMPECCABLE_NO_CODEX_TRUST

`,
		"daa210c706c4768caf643e2ddcdc72bfca665f1303cb2996a3bc1144a89fedf5",
	],
	[
		"scripts/impeccable.cmd",
		`rem Atomic ships this skill inside its own release and cannot self-update, so
rem the engine's daily update check and its anonymous concept-roll ping stay off.
rem Its sign-in offers stay off too, even when another install of the engine
rem cached the account service's offer in the shared .impeccable folder.
rem The engine also skips its catalog roll request (IMPECCABLE_OFFLINE) and its
rem account preference sync (IMPECCABLE_NO_SWITCH_SYNC). Do not refresh shared
rem engines or probe other engines on PATH. A value the caller sets wins.
if not defined IMPECCABLE_NO_TELEMETRY set "IMPECCABLE_NO_TELEMETRY=1"
if not defined IMPECCABLE_NO_UPDATE_CHECK set "IMPECCABLE_NO_UPDATE_CHECK=1"
if not defined IMPECCABLE_NO_SIGN_IN_OFFER set "IMPECCABLE_NO_SIGN_IN_OFFER=1"
if not defined IMPECCABLE_OFFLINE set "IMPECCABLE_OFFLINE=1"
if not defined IMPECCABLE_NO_SWITCH_SYNC set "IMPECCABLE_NO_SWITCH_SYNC=1"
if not defined IMPECCABLE_NO_ENGINE_CONSOLIDATION set "IMPECCABLE_NO_ENGINE_CONSOLIDATION=1"
if not defined IMPECCABLE_NO_PATH_PROBE set "IMPECCABLE_NO_PATH_PROBE=1"
if not defined IMPECCABLE_NO_CODEX_TRUST set "IMPECCABLE_NO_CODEX_TRUST=1"
rem Clear the IMPECCABLE_BIN check result below, so a value inherited from the
rem caller's environment cannot run an unchecked or empty IMPECCABLE_BIN.
set "env_bin_ok="
`,
		"e6c3edad330e2dd54909ad57fa66551e1b01f0ad4336d090e85452c2d540b820",
	],
];
const IMPECCABLE_ENGINE_VERSION = "0.1.55";
const impeccableEngineSwitches = [
	"IMPECCABLE_NO_TELEMETRY",
	"IMPECCABLE_NO_UPDATE_CHECK",
	"IMPECCABLE_NO_SIGN_IN_OFFER",
	"IMPECCABLE_OFFLINE",
	"IMPECCABLE_NO_SWITCH_SYNC",
	"IMPECCABLE_NO_ENGINE_CONSOLIDATION",
	"IMPECCABLE_NO_PATH_PROBE",
	"IMPECCABLE_NO_CODEX_TRUST",
];
const IMPECCABLE_ENGINE_ASSETS = [
	"impeccable-darwin-arm64",
	"impeccable-darwin-x64",
	"impeccable-linux-x64",
	"impeccable-linux-arm64",
	"impeccable-windows-x64.exe",
];

function sha256(contents: string | Buffer): string {
	return createHash("sha256").update(contents).digest("hex");
}

function canonicalText(contents: string | Buffer): string {
	const text = typeof contents === "string" ? contents : contents.toString("utf8");
	return text.replace(/\r\n/gu, "\n");
}

function assertLiteParseContent(path: string, expected: string, displayPath: string): void {
	assert.equal(sha256(canonicalText(readFileSync(path))), expected, `LiteParse content drift: ${displayPath}`);
}

/** Splits a SKILL.md into its YAML frontmatter and the body after the closing `---` line. */
function splitFrontmatter(contents: string): { frontmatter: string; body: string } {
	const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(contents);
	assert.ok(match, "SKILL.md must open with a YAML frontmatter block");
	return { frontmatter: match[1], body: match[2] };
}

function assertAcrossCallsPattern(section: string, opener: string): void {
	assert.ok(
		section.includes(`bash:       { "command": "${opener}; sleep infinity", "wait": { "kind": "background" } }`),
		`lost the bash pattern that keeps ${opener} open across tool calls`,
	);
	assert.ok(
		section.includes(
			`powershell: { "command": "${opener}; Start-Sleep -Seconds 86400", "wait": { "kind": "background" } }`,
		),
		`lost the PowerShell pattern that keeps ${opener} open across tool calls`,
	);
	assert.match(section, /stop that task with `kill`/u);
	assert.match(
		section.slice(section.lastIndexOf("```")),
		/`kill` that task ID when you are done|When you are done, `kill` that task\./u,
		`the pattern for ${opener} must say to kill its task when done`,
	);
}

function trackedModes(path: string): string[] {
	const staged = spawnSyncCollect(["git", "ls-files", "--stage", "--", path], {
		cwd: root,
		env: createGitEnvironment(),
	});
	assert.equal(staged.exitCode, 0, staged.stderr.toString());
	return staged.stdout
		.toString()
		.trim()
		.split("\n")
		.map((line) => {
			const [metadata, filePath] = line.split("\t");
			return `${metadata.split(" ")[0]} ${filePath}`;
		});
}

function runFixtureGit(cwd: string, args: readonly string[]): string {
	const result = spawnSyncCollect(["git", ...args], { cwd, env: createGitEnvironment() });
	assert.equal(result.exitCode, 0, result.stderr.toString());
	return result.stdout.toString().trim();
}

// Git hooks export repository-local variables that override cwd and can redirect
// fixture commands into the invoking linked worktree unless they are removed.
function initializeFixtureRepository(cwd: string, env: NodeJS.ProcessEnv = process.env): void {
	const result = spawnSyncCollect(["git", "init", "--quiet"], { cwd, env: createGitEnvironment(undefined, env) });
	assert.equal(result.exitCode, 0, result.stderr.toString());
}

function assertRegularTree(path: string): void {
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		const child = join(path, entry.name);
		assert.equal(lstatSync(child).isSymbolicLink(), false, `unexpected symlink: ${child}`);
		if (entry.isDirectory()) assertRegularTree(child);
	}
}

function collectFiles(path: string, into: string[] = [], base: string = root): string[] {
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		const child = join(path, entry.name);
		if (isLocalEngineBinary(relative(base, child))) continue;
		if (entry.isDirectory()) collectFiles(child, into, base);
		else into.push(relative(base, child).replace(/\\/g, "/"));
	}
	return into;
}

/**
 * A developer who ran the Impeccable launcher may hold a platform binary under
 * the gitignored `scripts/bin/`. It is never tracked or shipped from CI, so
 * inventory checks skip it rather than fail on one machine.
 */
function isLocalEngineBinary(relativePath: string): boolean {
	return /^(?:.*\/impeccable\/)?scripts\/bin(?:\/|$)/u.test(relativePath.replace(/\\/g, "/"));
}

function assertNoScaffolding(base: string): void {
	for (const path of ["LICENSE", "UPSTREAM.md", "UPSTREAM_FILES.json"]) {
		assert.equal(existsSync(join(base, path)), false, `unexpected Atomic scaffolding: ${path}`);
	}
}

function packedPaths(packageDir: string): string[] {
	const result = spawnSyncCollect(["bun", "pm", "pack", "--dry-run"], { cwd: packageDir });
	assert.equal(result.exitCode, 0, result.stderr.toString());
	return result.stdout
		.toString()
		.split("\n")
		.flatMap((line) => {
			const match = /^packed\s+\S+\s+(.+)$/u.exec(line.trim());
			return match ? [match[1]] : [];
		});
}

function assertPacked(packageDir: string, skillPaths: readonly string[]): void {
	const packed = packedPaths(packageDir);
	for (const path of skillPaths) assert.ok(packed.includes(path), `packed archive omitted ${path}`);
}

function assertFiles(base: string, paths: readonly string[]): void {
	for (const path of paths) assert.ok(existsSync(join(base, path)), `missing bundled resource: ${path}`);
}

/**
 * Structural: the test below performs a full builtin-package loader reload,
 * which discovers, transforms and imports every bundled package resource before
 * a single assertion runs. That cost is the work under test, not a slow test
 * nobody fixed, and on a loaded Windows runner it used 87 % of the shared
 * per-test budget. Named and kept at the call site, per the per-test timeout
 * policy in AGENTS.md.
 */
const BUILTIN_LOADER_RELOAD_TIMEOUT_MS = 120_000;

describe("synced upstream skill trees", () => {
	test("discovers the renamed subagent skills and removes the old name", async () => {
		clearSkillCache();
		const result = await resolveSkills(["agent-browser", "agent-desktop", "liteparse", "effective-liteparse"], root);
		assert.deepEqual(result.resolved.map((skill) => skill.name).sort(), [
			"agent-browser",
			"agent-desktop",
			"liteparse",
		]);
		assert.deepEqual(result.missing, ["effective-liteparse"]);
		assert.match(readFileSync(join(subagentSkills, "liteparse/SKILL.md"), "utf8"), /^---\r?\nname: liteparse\r?$/m);
		assert.equal(existsSync(join(subagentSkills, "effective-liteparse")), false);
	});

	test(
		"discovers the general-purpose skills without the workflows package",
		async () => {
			const agentDir = mkdtempSync(join(tmpdir(), "atomic-builtin-skill-discovery-"));
			try {
				const loader = new DefaultResourceLoader({
					cwd: agentDir,
					agentDir,
					settingsManager: SettingsManager.inMemory(),
					builtinPackagePaths: [join(root, "packages/subagents")],
				});
				await loader.reload();
				const names = new Set(loader.getSkills().skills.map((skill) => skill.name));
				for (const name of [
					"bro",
					"create-spec",
					"how",
					"impeccable",
					"no-comments",
					"research-codebase",
					"show-me",
					"skill-creator",
					"teach",
					"technical-documentation",
					"why",
					"workflow",
				]) {
					assert.ok(names.has(name), `missing builtin skill: ${name}`);
				}
				assert.equal(names.has("prompt-engineer"), false, "prompt-engineer skill must be removed");
				assert.equal(names.has("unslop"), false, "unslop skill must be removed");
				// Bundled skills read each other by skill:// (no-comments applies skill://why). Each reference goes through the
				// router a skill:// read uses, against this loader's skill catalog: the whole selector (`<name>@<qualifier>`
				// included) must name exactly one loaded skill, and a path after it must be a file inside that skill.
				const router = createSkillRouter(() => getSkillCatalog(loader));
				const references = new Set<string>();
				for (const file of collectFiles(subagentSkills, [], subagentSkills).filter((path) =>
					path.endsWith(".md"),
				)) {
					for (const match of readFileSync(join(subagentSkills, file), "utf8").matchAll(
						/skill:\/\/[^\s)\]`"'<>]*/gu,
					)) {
						const uri = match[0].replace(/[.,;:]+$/u, "");
						if (uri !== "skill://") references.add(uri);
					}
				}
				assert.ok(references.has("skill://why"), "no-comments must still read the why skill at skill://why");
				for (const uri of references) {
					const target = await router.resolve?.(uri);
					assert.ok(target && existsSync(target), `${uri} must name one bundled skill and a file in it`);
				}
				for (const skill of loader.getSkills().skills) {
					assert.equal(
						skill.disableModelInvocation,
						false,
						`bundled skill ${skill.name} must be invokable by the model`,
					);
				}
			} finally {
				rmSync(agentDir, { recursive: true, force: true });
			}
		},
		BUILTIN_LOADER_RELOAD_TIMEOUT_MS,
	);

	test("bundles meaningful upstream skill content without Atomic scaffolding", () => {
		assertFiles(join(subagentSkills, "agent-browser"), ["SKILL.md"]);
		assertFiles(agentDesktopSkill, ["SKILL.md"]);
		assertFiles(join(subagentSkills, "liteparse"), ["SKILL.md", "scripts/search.py"]);
		assertFiles(join(subagentSkills, "impeccable"), [
			"SKILL.md",
			"reference/live.md",
			"reference/hooks.md",
			"reference/craft-floor.md",
			"reference/critique-rubric.md",
			"reference/doctor.md",
			"reference/new-work.md",
			"reference/new-work-comp.md",
			"reference/new-work-world.md",
			"reference/operate.md",
			"reference/routing.md",
			"reference/visualize.md",
			"reference/degraded/asset-producer.md",
			"reference/degraded/documenter.md",
			"reference/degraded/finish-reviewer.md",
			"reference/degraded/manual-edit-applier.md",
			"reference/degraded/motion-reviewer.md",
			"scripts/VERSION",
			"scripts/command-metadata.json",
			"scripts/impeccable",
			"scripts/impeccable.cmd",
			"scripts/engine-checksums.txt",
			"scripts/data/font-index.json",
			"scripts/live-browser.js",
			"scripts/live-browser-ignores.js",
			"scripts/modern-screenshot.umd.js",
		]);
		assert.match(readFileSync(join(subagentSkills, "impeccable/SKILL.md"), "utf8"), /^version: 4\.13\.20\r?$/m);
		assert.equal(
			readFileSync(join(subagentSkills, "impeccable/scripts/VERSION"), "utf8").trim(),
			IMPECCABLE_ENGINE_VERSION,
			"the launcher's pinned engine version must match the synced skill",
		);
		for (const stale of [
			"agents",
			"reference/brand.md",
			"reference/codex.md",
			"reference/foundations.md",
			"reference/interaction-design.md",
			"reference/product.md",
			"scripts/context.mjs",
			"scripts/hook-before-edit.mjs",
			"scripts/live-poll.mjs",
			"scripts/live/ui-core.mjs",
			"scripts/lib/provider.mjs",
		]) {
			assert.equal(existsSync(join(subagentSkills, "impeccable", stale)), false, `stale upstream file: ${stale}`);
		}
		assertNoScaffolding(join(subagentSkills, "agent-browser"));
		assertNoScaffolding(agentDesktopSkill);
		assertNoScaffolding(join(subagentSkills, "liteparse"));
		assertNoScaffolding(join(subagentSkills, "impeccable"));
		assertPacked(join(root, "packages/subagents"), [
			"skills/agent-browser/SKILL.md",
			"skills/liteparse/scripts/search.py",
			"skills/agent-desktop/SKILL.md",
			"skills/impeccable/scripts/impeccable",
			"skills/impeccable/scripts/impeccable.cmd",
			"skills/impeccable/scripts/VERSION",
			"skills/impeccable/scripts/engine-checksums.txt",
		]);
	});

	test("ships the exact Impeccable 4.13.20 tree with the pi distribution's launcher paths and modes", () => {
		const skillRoot = join(subagentSkills, "impeccable");
		assert.deepEqual(collectFiles(skillRoot, [], skillRoot).sort(), [...impeccableTree]);
		// The `.pi` distribution names the launcher by its pi-native skill path and
		// pins shortcuts under the `/skill:` command prefix; `.agents` would print
		// `.agents/...` paths and `$` shortcuts into every agent transcript.
		const skill = readFileSync(join(skillRoot, "SKILL.md"), "utf8");
		const { frontmatter } = splitFrontmatter(canonicalText(skill));
		for (const [key, value] of [
			["github-repo", "https://github.com/pbakaus/impeccable"],
			["github-path", ".pi/skills/impeccable"],
			["github-ref", "refs/tags/skill-v4.13.20"],
			["github-tree-sha", "3eeb7001d39b0b97113ecfefca49a22d063ea21f"],
		] as const) {
			assert.ok(frontmatter.split("\n").includes(`    ${key}: ${value}`));
		}
		assert.match(skill, /`<skill-base-dir>\/scripts\/impeccable context`/u);
		assert.match(skill, /\.pi\/skills\/impeccable\/scripts\/impeccable <verb>/u);
		assert.match(skill, /creates or removes a standalone shortcut/u);
		assert.doesNotMatch(skill, /\.agents\/skills\/impeccable|\$<command>|\.mjs/u);
		assert.match(readFileSync(join(skillRoot, "reference/routing.md"), "utf8"), /`\/skill:impeccable init`/u);

		// Hash the sorted path and normalized content digest of each file. The
		// unadapted snapshot comes directly from the tagged upstream tree.
		for (const [adapted, expected] of [
			[false, "b881f5849f248d94a441c2a5584da59d9e9849cf1da46bd634b58edf139bbd50"],
			[true, "02addd7c971609fb53ef9cdaf18ffd69aeadea57a1f1d4783f1e314c0886a98e"],
		] as const) {
			const manifest = impeccableTree
				.filter((path) => impeccableAdaptedPaths.has(path) === adapted)
				.map((path) => `${sha256(canonicalText(readFileSync(join(skillRoot, path))))}  ${path}\n`)
				.join("");
			assert.equal(sha256(manifest), expected, `Impeccable ${adapted ? "adapted" : "upstream"} content drift`);
		}

		const packed = packedPaths(join(root, "packages/subagents")).filter((path) => !isLocalEngineBinary(path));
		assert.deepEqual(
			packed.filter((path) => path.startsWith("skills/impeccable/")),
			impeccableTree.map((path) => `skills/impeccable/${path}`),
		);

		const staged = spawnSyncCollect(["git", "ls-files", "--stage", "--", "packages/subagents/skills/impeccable"], {
			cwd: root,
			env: createGitEnvironment(),
		});
		assert.equal(staged.exitCode, 0, staged.stderr.toString());
		const entries = staged.stdout
			.toString()
			.trim()
			.split("\n")
			.map((line) => {
				const [metadata, path] = line.split("\t");
				return `${metadata.split(" ")[0]} ${path}`;
			});
		assert.deepEqual(
			entries,
			impeccableTree.map(
				(path) =>
					`${impeccableExecutables.has(path) ? "100755" : "100644"} packages/subagents/skills/impeccable/${path}`,
			),
		);
		assert.equal(
			entries.some((entry) => entry.includes("/scripts/bin/")),
			false,
			"the per-platform engine binary must never be tracked",
		);
	});

	test("pins the agent-browser v0.45.0 discovery stub and provenance", () => {
		// vercel-labs/agent-browser v0.45.0 at f0a98351ec920bd826b22c98dacf8414f04b9832
		// ships the same stub as v0.44.0. Atomic adds one section that keeps the browser open
		// across tool calls; removing it must reproduce the stub byte-for-byte.
		const skillRoot = join(subagentSkills, "agent-browser");
		assert.deepEqual(collectFiles(skillRoot, [], skillRoot), ["SKILL.md"]);
		const { frontmatter, body } = splitFrontmatter(canonicalText(readFileSync(join(skillRoot, "SKILL.md"))));
		assert.equal(
			sha256(body.replace(/^\n/u, "")),
			"897b8f739ea3aad98b434199c6322f994f115b658fc081c9fad2603f3b735567",
			"agent-browser SKILL.md body drifted",
		);
		const start = body.indexOf("## Keep the browser open across tool calls\n");
		const end = body.indexOf("## Specialized skills\n");
		assert.ok(start >= 0 && end > start, "lost Atomic's agent-browser across-calls section");
		const adaptation = body.slice(start, end);
		assertAcrossCallsPattern(adaptation, "agent-browser open <url>");
		assert.match(adaptation, /On Linux and macOS the daemon already survives between calls/u);
		assert.equal(
			sha256((body.slice(0, start) + body.slice(end)).replace(/^\n/u, "")),
			"d95dc29148b9a1bc6490fe34b8b38e5d4f37af776e63902554cb07133fdc1145",
			"agent-browser SKILL.md body diverges from upstream beyond the documented adaptation",
		);
		assert.match(frontmatter, /^name: agent-browser$/mu);
		assert.match(frontmatter, /^hidden: true$/mu);
		assert.match(frontmatter, /^allowed-tools: Bash\(agent-browser:\*\)$/mu);
		for (const [key, value] of [
			["github-repo", "https://github.com/vercel-labs/agent-browser"],
			["github-path", "skills/agent-browser"],
			["github-ref", "refs/tags/v0.45.0"],
			["github-tree-sha", "d75a393c9a371295c6d6be46c34938e76ef21184"],
		] as const) {
			assert.ok(frontmatter.split("\n").includes(`    ${key}: ${value}`));
		}
		assert.deepEqual(trackedModes("packages/subagents/skills/agent-browser"), [
			"100644 packages/subagents/skills/agent-browser/SKILL.md",
		]);
		assert.deepEqual(
			packedPaths(join(root, "packages/subagents")).filter((path) => path.startsWith("skills/agent-browser/")),
			["skills/agent-browser/SKILL.md"],
		);
	});

	test("ships the pstack teach and bro bodies of cursor/plugins main 35a90942", () => {
		// Body SHA-256 of cursor/plugins pstack/skills/<name>/SKILL.md at that commit, after the frontmatter. The pstack
		// skills record the upstream commit in github-tree-sha. no-comments is an Atomic adaptation and is not pinned here;
		// how and why are pinned in the next test. teach drops the removed `unslop` skill reference and names codemode's
		// image generation, since Atomic has no image-generation tool.
		const pstack: ReadonlyArray<
			readonly [name: string, bodySha256: string, adaptations: ReadonlyArray<readonly [string, string]>]
		> = [
			[
				"teach",
				"e8d8607040e6824f0fcd20c168b416b2f835c0611079d22a281b4447c04dc4b6",
				[
					[
						"Write every response in plain spoken English",
						"Write every response through the **unslop** skill, in plain spoken English",
					],
					[
						'reach for image generation (in Atomic, codemode\'s `models.generateImages()` with a model from `await models.getAvailableOfType("image")`, shown with `image()`; if that list is empty, draw a Mermaid diagram instead)',
						"reach for the image-generation tool",
					],
				],
			],
			["bro", "638186a185a29dbaa188e976ab505c0e0e630d83ebc37b0ec83feba342aecb1f", []],
		];
		for (const [name, bodySha256, adaptations] of pstack) {
			const skillRoot = join(subagentSkills, name);
			const { frontmatter, body } = splitFrontmatter(canonicalText(readFileSync(join(skillRoot, "SKILL.md"))));
			let upstreamBody = body;
			for (const [atomicText, upstreamText] of adaptations) {
				assert.ok(upstreamBody.includes(atomicText), `${name} must keep its documented adaptation`);
				upstreamBody = upstreamBody.replace(atomicText, upstreamText);
			}
			assert.equal(sha256(upstreamBody.replace(/^\n/u, "")), bodySha256, `${name} body drifted from upstream`);
			assert.match(frontmatter, new RegExp(`^name: ${name}$`, "mu"));
			assert.equal(/^disable-model-invocation: true$/mu.test(frontmatter), false, name);
			for (const [key, value] of [
				["github-repo", "https://github.com/cursor/plugins"],
				["github-path", `pstack/skills/${name}`],
				["github-ref", "refs/heads/main"],
				["github-tree-sha", "35a90942a7f02e1ebbc2443643179815f2147954"],
			] as const) {
				assert.ok(frontmatter.split("\n").includes(`    ${key}: ${value}`), `${name} ${key}`);
			}
			assert.deepEqual(collectFiles(skillRoot, [], skillRoot), ["LICENSE.txt", "SKILL.md"]);
		}
		assert.equal(existsSync(join(subagentSkills, "unslop")), false, "unslop skill must be removed");
	});

	test("ships the one-file pstack why and how of cursor/plugins bf0c7cd8, model-loadable, with how's subagent call in Atomic's words", () => {
		// cursor/plugins #1236 collapsed why and how into one file each. Body SHA-256 of pstack/skills/<name>/SKILL.md at
		// bf0c7cd80abdbf7fe47b634978a7d1b4071f71a7, after the frontmatter. Upstream marks both disable-model-invocation;
		// Atomic doesn't, so both stay in the skills list the model chooses from. how runs its one read-only explainer with
		// Atomic's subagent tool instead of Cursor's Task tool, runs codebase-analyzer only when its tools are all on a read-only
		// list (a project agent of that name replaces the bundled one), and explains directly otherwise.
		const atomicExplainer = [
			"Run one read-only explainer in fresh context that explores and explains in one pass:",
			"",
			'1. Check with `subagent({ action: "get", agent: "codebase-analyzer" })` that every tool it lists is on this read-only list: `read`, `search`, `find`, `ls`, `todo`, `intercom`. A project agent of the same name replaces the bundled one.',
			'2. If every listed tool is on the list, run `subagent({ agent: "codebase-analyzer", task, context: "fresh" })` with the user\'s question and the brief below.',
			"3. If it lists another tool or no tools, or no `subagent` tool is available, as inside a subagent, explore and explain yourself without changing anything, following the same brief.",
			"",
			"The brief:",
		].join("\n");
		const cursorExplainer =
			"Spawn one Task subagent with `subagent_type: generalPurpose` and `readonly: true` that explores and explains in one pass. Give it the user's question and this brief:";
		const oneFile: ReadonlyArray<
			readonly [name: string, bodySha256: string, adaptations: ReadonlyArray<readonly [string, string]>]
		> = [
			["why", "6f36587a152bc3afe72573f702808746711f8049ceaec7f0ae0aca6241a24d8b", []],
			[
				"how",
				"7dee13dd810cd33042b3e5afe622e5cc008b98191e84709028f2928c2bb3cfa9",
				[[atomicExplainer, cursorExplainer]],
			],
		];
		for (const [name, bodySha256, adaptations] of oneFile) {
			const skillRoot = join(subagentSkills, name);
			const { frontmatter, body } = splitFrontmatter(canonicalText(readFileSync(join(skillRoot, "SKILL.md"))));
			let upstreamBody = body;
			for (const [atomicText, upstreamText] of adaptations) {
				assert.ok(upstreamBody.includes(atomicText), `${name} must keep its documented adaptation`);
				upstreamBody = upstreamBody.replace(atomicText, upstreamText);
			}
			assert.equal(sha256(upstreamBody.replace(/^\n/u, "")), bodySha256, `${name} body drifted from upstream`);
			assert.match(frontmatter, new RegExp(`^name: ${name}$`, "mu"));
			const parsed = parseFrontmatter<{ "disable-model-invocation"?: unknown }>(
				canonicalText(readFileSync(join(skillRoot, "SKILL.md"))),
			).frontmatter;
			assert.notEqual(parsed["disable-model-invocation"], true, `${name} stays in the model's skills list`);
			for (const [key, value] of [
				["github-repo", "https://github.com/cursor/plugins"],
				["github-path", `pstack/skills/${name}`],
				["github-ref", "refs/heads/main"],
				["github-tree-sha", "bf0c7cd80abdbf7fe47b634978a7d1b4071f71a7"],
			] as const) {
				assert.ok(frontmatter.split("\n").includes(`    ${key}: ${value}`), `${name} ${key}`);
			}
			assert.deepEqual(collectFiles(skillRoot, [], skillRoot), ["LICENSE.txt", "SKILL.md"]);
		}
	});

	test("ships the humanlayer/skills show-me body with only its documented opener adaptation", () => {
		const skillRoot = join(subagentSkills, "show-me");
		const { frontmatter, body } = splitFrontmatter(canonicalText(readFileSync(join(skillRoot, "SKILL.md"))));
		// Upstream opens the artifact with macOS `open`; Atomic uses a portable opener through its bash tool.
		const atomicOpener = [
			"Use Atomic's `bash` tool to run:",
			"",
			"```bash",
			'if [ "$(uname -s)" = "Darwin" ] && command -v open >/dev/null 2>&1; then',
			'  open "path/to/show-me-{description}.html"',
			'elif [ "$(uname -s)" = "Linux" ] && command -v xdg-open >/dev/null 2>&1; then',
			'  xdg-open "path/to/show-me-{description}.html"',
			"else",
			"  printf 'Open this file: %s\\n' \"path/to/show-me-{description}.html\"",
			"fi",
			"```",
		].join("\n");
		const upstreamOpener = ["```", "Bash(open path/to/show-me-{description}.html)", "```"].join("\n");
		assert.ok(body.includes(atomicOpener), "show-me must keep Atomic's portable opener");
		// humanlayer/skills plugins/show-me/skills/show-me/SKILL.md at main 4d69d20f, after the frontmatter.
		assert.equal(
			sha256(body.replace(atomicOpener, upstreamOpener).replace(/^\n/u, "")),
			"56419a7c9342221f9840ea11b63b51ad16c39ce2377cb5646b6093fc060384b2",
			"show-me diverges from upstream beyond its documented opener adaptation",
		);
		assert.equal(/^disable-model-invocation: true$/mu.test(frontmatter), false);
		for (const [key, value] of [
			["github-repo", "https://github.com/humanlayer/skills"],
			["github-path", "plugins/show-me/skills/show-me"],
			["github-ref", "refs/heads/main"],
			["github-tree-sha", "362200ac2fb3c17b765049444e88de73767e6d08"],
		] as const) {
			assert.ok(frontmatter.split("\n").includes(`    ${key}: ${value}`), key);
		}
		assert.deepEqual(collectFiles(skillRoot, [], skillRoot), ["LICENSE.txt", "SKILL.md"]);
	});

	test("credits the tdd skill's MIT sources and carries mattpocock/skills v1.3.2's tautological-test example", () => {
		// The provenance records v1.3.2 as the upstream release reviewed. From it Atomic took only the tautological-test
		// anti-pattern. Declined on purpose, so a later sync should not treat their absence as drift: the reshaping into a
		// reference with pre-agreed seams and the removal of the refactor stage, the deletion of deep-modules.md,
		// interface-design.md and refactoring.md, the GLOSSARY.md convention, calls to the upstream codebase-design and
		// code-review skills, and agents/openai.yaml.
		const skillRoot = join(subagentSkills, "tdd");
		const { frontmatter } = splitFrontmatter(canonicalText(readFileSync(join(skillRoot, "SKILL.md"))));
		assert.match(frontmatter, /^license: MIT\. LICENSE\.txt has complete terms$/mu);
		for (const [key, value] of [
			["github-repo", "https://github.com/mattpocock/skills"],
			["github-path", "skills/engineering/tdd"],
			["github-ref", "refs/tags/v1.3.2"],
			["github-tree-sha", "667dbdd00c09d0e2189e082986e6a4d61a67c2a6"],
		] as const) {
			assert.ok(frontmatter.split("\n").includes(`    ${key}: ${value}`), key);
		}
		// test-audit.md is adapted from OpenClaw's test-audit skill, so both copyright notices ship. The adaptation was last
		// reviewed against openclaw/openclaw `.agents/skills/test-audit` at 1584a62f7b5d732d49c2897353ebd6d0cc3cd0b3
		// (tree 82f5f7ef5f7b1a8e3ded5d84b960060f84078f43).
		const license = canonicalText(readFileSync(join(skillRoot, "LICENSE.txt")));
		assert.match(license, /^Copyright \(c\) 2026 Matt Pocock$/mu);
		assert.match(license, /^Copyright \(c\) 2026 OpenClaw Foundation$/mu);
		assert.equal(license.match(/^Permission is hereby granted, free of charge/gmu)?.length, 2);
		// From the tautological-tests heading to the end of upstream's tests.md at v1.3.2.
		const tests = canonicalText(readFileSync(join(skillRoot, "tests.md")));
		assert.equal(
			sha256(tests.slice(tests.indexOf("**Tautological tests**"))),
			"41fbaa3b2c1ebfaec8b951c27346f7c7281bc253189795cb9e77f80848bdce74",
		);
		assert.match(
			readFileSync(join(skillRoot, "SKILL.md"), "utf8"),
			/^\[ \] Expected values are independent literals, not recomputed from the code\r?$/mu,
		);
	});

	test("keeps review-only test audits read-only in both the tdd prompt and its audit guide", () => {
		for (const file of ["SKILL.md", "test-audit.md"]) {
			const text = canonicalText(readFileSync(join(subagentSkills, "tdd", file)));
			assert.match(text, /For a review-only request, report findings without editing\./u, file);
		}
	});

	test("ships wondelai/skills v1.8.0's technical-documentation unchanged apart from its frontmatter", () => {
		// wondelai/skills v1.8.0 (commit 6621b1f32cca2b9b17d7a18c076bf6e7da83f8a6) and main at
		// 436074a61568d7805e94607bdedec4a73784a6da hold the same `technical-documentation` tree. The SHA-256 values are
		// those of the upstream files; SKILL.md's is of its body after the frontmatter, and of its description line.
		const skillRoot = join(subagentSkills, "technical-documentation");
		const upstreamReferences: ReadonlyArray<readonly [path: string, sha256: string]> = [
			["references/api-reference.md", "1164305e47f6529dd43e76ddb156a5e23f981bb37a037c7039672e1fd8e6f9c1"],
			["references/audit-checklist.md", "37d0811a13cefa72dc679c0e0206be99d81400f056e0ff82e39be749d4dc25e6"],
			["references/document-types.md", "47434f123364451b20477d3c7c27d605b810d2d835192832beccdebff63c3157"],
			["references/procedures-and-code.md", "16f711fcf319a1d7e4c8c4eb80b153c6544d79968c424ba88b408fa0b8cfd88f"],
			["references/release-notes.md", "7d7acd79ff831194c8e5b8264ea482348abde06d21d053f237b71d6c031263ae"],
			["references/structure-and-formatting.md", "fb55457ae495de63682b73418772d6dcdce1010064d9a12426091edf0ac85f20"],
			["references/voice-and-words.md", "e47bf0e1913d280e7a129df4938bde797e727b404f0acc88fa8192d8525a31d7"],
		];
		const files = ["LICENSE.txt", "SKILL.md", ...upstreamReferences.map(([path]) => path)];
		assert.deepEqual(collectFiles(skillRoot, [], skillRoot).sort(), files);
		for (const [path, expected] of upstreamReferences) {
			assert.equal(
				sha256(canonicalText(readFileSync(join(skillRoot, path)))),
				expected,
				`${path} drifted from upstream`,
			);
		}
		const { frontmatter, body } = splitFrontmatter(canonicalText(readFileSync(join(skillRoot, "SKILL.md"))));
		assert.equal(
			sha256(body),
			"2dec20774fbe372181cf1e429e20b348cab794f88e6eb729775cb915ffb4fb59",
			"technical-documentation SKILL.md body drifted from upstream",
		);
		const frontmatterLines = frontmatter.split("\n");
		assert.equal(
			sha256(frontmatterLines.find((line) => line.startsWith("description: ")) ?? ""),
			"881f3a3f8052e5a8b49e34ca3cb4d19e9d8926fcb4bd103d287e195b7a022c9a",
			"technical-documentation keeps upstream's description",
		);
		assert.match(frontmatter, /^name: technical-documentation$/mu);
		assert.match(frontmatter, /^license: MIT\. LICENSE\.txt has complete terms$/mu);
		for (const [key, value] of [
			["author", "wondelai"],
			["github-repo", "https://github.com/wondelai/skills"],
			["github-path", "technical-documentation"],
			["github-ref", "refs/tags/v1.8.0"],
			["github-tree-sha", "805147787c403254d0b78af680494a4d4da283b3"],
		] as const) {
			assert.ok(frontmatterLines.includes(`    ${key}: ${value}`), key);
		}
		assert.doesNotMatch(frontmatter, /^\s*(?:internal|hidden|disable-model-invocation):/mu, "bundled for users");
		// MIT from wondelai/skills, which adapted Google's CC BY 4.0 style guide and courses.
		const license = canonicalText(readFileSync(join(skillRoot, "LICENSE.txt")));
		assert.match(license, /^Copyright \(c\) 2025 Wondel\.ai sp\. z o\.o\.$/mu);
		assert.equal(license.match(/^Permission is hereby granted, free of charge/gmu)?.length, 1);
		assert.match(license, /Google LLC/u);
		assert.match(license, /https:\/\/creativecommons\.org\/licenses\/by\/4\.0\//u);
		assert.match(license, /6621b1f32cca2b9b17d7a18c076bf6e7da83f8a6/u);
		assertRegularTree(skillRoot);
		assert.deepEqual(
			trackedModes("packages/subagents/skills/technical-documentation"),
			files.map((path) => `100644 packages/subagents/skills/technical-documentation/${path}`),
		);
		assert.deepEqual(
			packedPaths(join(root, "packages/subagents"))
				.filter((path) => path.startsWith("skills/technical-documentation/"))
				.sort(),
			files.map((path) => `skills/technical-documentation/${path}`),
		);
		assert.equal(
			existsSync(join(root, ".agents/skills/technical-documentation")),
			false,
			"the repository uses the bundled copy instead of a second dev copy",
		);
	});

	test("ships the pinned tmux helpers with the socket directory rename and the strict wait deadline", () => {
		// main, not the latest calendar release: v2026.12.17's skills/tmux tree (5e0f9052) predates main's 8b3a6f90, which
		// filters prompts with `grep -E` instead of `rg`; the scripts are the same in both. Upstream also runs the helpers
		// from OpenClaw's `{baseDir}` placeholder, which Atomic does not expand, so Atomic keeps the skill-relative paths.
		const skillRoot = join(subagentSkills, "tmux");
		const skill = canonicalText(readFileSync(join(skillRoot, "SKILL.md")));
		const { frontmatter } = splitFrontmatter(skill);
		assert.match(frontmatter, /^license: MIT\. LICENSE\.txt has complete terms$/mu);
		for (const [key, value] of [
			["github-repo", "https://github.com/openclaw/openclaw"],
			["github-path", "skills/tmux"],
			["github-ref", "refs/heads/main"],
			["github-tree-sha", "059cfb1c8be2a56aa557f6004979ac1268378081"],
		] as const) {
			assert.ok(frontmatter.split("\n").includes(`    "${key}": "${value}",`), key);
		}
		const license = canonicalText(readFileSync(join(skillRoot, "LICENSE.txt")));
		assert.match(license, /^Copyright \(c\) 2026 OpenClaw Foundation$/mu);
		assert.equal(license.match(/^Permission is hereby granted, free of charge/gmu)?.length, 1);
		assert.deepEqual(collectFiles(skillRoot, [], skillRoot).sort(), [
			"LICENSE.txt",
			"SKILL.md",
			"scripts/find-sessions.sh",
			"scripts/wait-for-text.sh",
		]);
		assert.deepEqual(trackedModes("packages/subagents/skills/tmux"), [
			"100644 packages/subagents/skills/tmux/LICENSE.txt",
			"100644 packages/subagents/skills/tmux/SKILL.md",
			"100755 packages/subagents/skills/tmux/scripts/find-sessions.sh",
			"100755 packages/subagents/skills/tmux/scripts/wait-for-text.sh",
		]);
		// The session helper matches its upstream once the socket rename is reversed.
		// The wait helper is pinned with Atomic's deadline handling and its sliced wait for worker lines applied.
		const expectedScripts: ReadonlyArray<readonly [path: string, sha256: string]> = [
			["scripts/find-sessions.sh", "5cd5f80305c7a08871d62988e908cd366a22d1c6e4b4857b77a64f52955b59e3"],
			["scripts/wait-for-text.sh", "4eae228c7ecbe17b638e530caeed0f114db788a2bf71a148098bc443324eee04"],
		];
		for (const [path, expected] of expectedScripts) {
			const normalized = canonicalText(readFileSync(join(skillRoot, path)))
				.replaceAll("ATOMIC_TMUX_SOCKET_DIR", "OPENCLAW_TMUX_SOCKET_DIR")
				.replaceAll("atomic-tmux-sockets", "openclaw-tmux-sockets");
			assert.equal(sha256(normalized), expected, `${path} differs from its pinned revision and adaptations`);
		}
		// Upstream's completion-marker example, with Atomic's marker name.
		assert.ok(skill.includes(`marker="ATOMIC_DONE_\${nonce}"`));
	});

	test("tracks the skill-creator scripts with the modes of anthropics/skills tree 3cf9a8db", () => {
		const skillCreatorRoot = "packages/subagents/skills/skill-creator/";
		const executableScripts = new Set(
			[
				"aggregate_benchmark",
				"generate_report",
				"improve_description",
				"package_skill",
				"quick_validate",
				"run_eval",
				"run_loop",
			].map((name) => `scripts/${name}.py`),
		);
		const modes = new Map(
			trackedModes(skillCreatorRoot).map((entry) => {
				const [mode, path] = entry.split(" ");
				return [path.slice(skillCreatorRoot.length), mode] as const;
			}),
		);
		for (const script of executableScripts) {
			assert.ok(modes.has(script), `untracked skill-creator script: ${script}`);
		}
		for (const [path, mode] of modes) {
			assert.equal(mode, executableScripts.has(path) ? "100755" : "100644", `skill-creator mode drift: ${path}`);
		}
	});

	test("ships the exact canonical LiteParse tree with no undocumented drift", () => {
		assert.deepEqual(
			collectFiles(liteparseSkill, [], liteparseSkill).sort(),
			liteparseTree.map(([path]) => path),
		);
		for (const [path, expected] of liteparseTree) {
			assertLiteParseContent(join(liteparseSkill, path), expected, path);
		}
		// Reversing the documented adaptations must reproduce upstream's files exactly.
		for (const [path, adaptations, upstreamSha256] of [
			["SKILL.md", liteparseAdaptations, liteparseCanonicalSkillSha256],
			["scripts/search.py", liteparseSearchAdaptations, liteparseCanonicalSearchSha256],
		] as const) {
			let canonical = canonicalText(readFileSync(join(liteparseSkill, path)));
			for (const [atomic, upstream] of adaptations) {
				assert.ok(canonical.includes(atomic), `lost documented Atomic adaptation: ${JSON.stringify(atomic)}`);
				canonical = canonical.replace(atomic, () => upstream);
			}
			assert.equal(
				sha256(canonical),
				upstreamSha256,
				`LiteParse ${path} diverges from upstream beyond its documented adaptations`,
			);
		}
		assert.doesNotMatch(readFileSync(join(liteparseSkill, "SKILL.md"), "utf8"), /effective-liteparse/u);
	});

	test("pins the agent-desktop v1.4.1 core guide with only its documented adaptations", () => {
		assert.deepEqual(collectFiles(agentDesktopSkill, [], agentDesktopSkill), ["SKILL.md"]);
		const { frontmatter, body } = splitFrontmatter(canonicalText(readFileSync(join(agentDesktopSkill, "SKILL.md"))));
		assert.equal(sha256(body), agentDesktopSkillBodySha256, "agent-desktop SKILL.md body drifted");
		const start = body.indexOf("## Install and permissions\n");
		const end = body.indexOf("## First run\n");
		assert.ok(start >= 0 && end > start, "lost Atomic's agent-desktop install and permissions section");
		const adaptation = body.slice(start, end);
		assert.match(adaptation, /npm install -g agent-desktop/u);
		assert.match(adaptation, /agent-desktop status/u);
		assert.match(adaptation, /ask before running `agent-desktop permissions --guide`/u);
		assert.match(adaptation, /do not run `npx skills add`/u);
		assert.match(adaptation, /`agent-desktop sandbox create` only when the user explicitly asks/u);
		// Atomic's adaptations after the fast path: on Windows, focus the control before `type` or `press`
		// (agent-desktop's Windows keyboard input never moves focus), then the across-calls paragraph.
		const acrossCallsStart = body.indexOf("On Windows, `type` and `press` don't choose which control");
		const acrossCallsEnd = body.indexOf("If an action reports `data.surfaces`");
		assert.ok(
			acrossCallsStart > end && acrossCallsEnd > acrossCallsStart,
			"lost Atomic's agent-desktop across-calls paragraph",
		);
		const acrossCalls = body.slice(acrossCallsStart, acrossCallsEnd);
		assert.match(acrossCalls, /run `focus '<ref>' --headed` on the intended control first, then `type` or `press`/u);
		assert.match(acrossCalls, /where headed mode is already allowed/u);
		assert.match(acrossCalls, /Headless, write the value with `set-value` instead/u);
		assert.ok(
			acrossCalls.indexOf("On Windows, `type`") <
				acrossCalls.indexOf("In Atomic, an app that a bash or PowerShell call launches"),
			"the Windows focus paragraph comes before the across-calls paragraph",
		);
		assertAcrossCallsPattern(acrossCalls, "agent-desktop launch <program>");
		assert.match(acrossCalls, /Apps that `launch` opens on macOS survive/u);
		assert.equal(
			sha256(body.slice(0, start) + body.slice(end, acrossCallsStart) + body.slice(acrossCallsEnd)),
			agentDesktopUpstreamSkillBodySha256,
			"agent-desktop SKILL.md body diverges from upstream beyond the documented adaptations",
		);
		assert.match(body, /agent-desktop skills get platform/u);
		// The core guide's references were retired in v1.4.0; the adaptation must not send agents to them.
		assert.doesNotMatch(body, /commands-(?:observation|interaction|system)/u);
		assert.doesNotMatch(body, /cua-driver|PyAutoGUI|pyautogui/iu);
		assert.match(frontmatter, /^name: agent-desktop$/mu);
		assert.match(frontmatter, /^hidden: true$/mu);
		assert.match(frontmatter, /^allowed-tools: Bash\(agent-desktop:\*\), Bash\(npx agent-desktop:\*\)$/mu);
		const frontmatterLines = frontmatter.split("\n");
		for (const [key, value] of [
			["github-repo", agentDesktopUpstream.repo],
			["github-path", agentDesktopUpstream.path],
			["github-ref", agentDesktopUpstream.ref],
			["github-tree-sha", agentDesktopUpstream.treeSha],
		] as const) {
			assert.ok(frontmatterLines.includes(`    ${key}: ${value}`), `frontmatter metadata.${key} must be ${value}`);
		}
		assert.deepEqual(trackedModes("packages/subagents/skills/agent-desktop"), [
			"100644 packages/subagents/skills/agent-desktop/SKILL.md",
		]);
		assert.deepEqual(
			packedPaths(join(root, "packages/subagents")).filter((path) => path.startsWith("skills/agent-desktop/")),
			["skills/agent-desktop/SKILL.md"],
		);
		assert.equal(existsSync(join(subagentSkills, "cua-driver")), false, "the old cua-driver skill is still bundled");
	});

	test("validates LiteParse content across LF and CRLF checkouts without hiding real drift", () => {
		const fixture = mkdtempSync(join(tmpdir(), "atomic-liteparse-line-endings-"));
		const expected = liteparseTree[0][1];
		const canonicalContents = readFileSync(join(liteparseSkill, "SKILL.md"), "utf8").replace(/\r\n/gu, "\n");
		const lf = join(fixture, "lf-SKILL.md");
		const crlf = join(fixture, "crlf-SKILL.md");
		const changed = join(fixture, "changed-SKILL.md");
		try {
			writeFileSync(lf, canonicalContents);
			writeFileSync(crlf, canonicalContents.replace(/\n/gu, "\r\n"));
			writeFileSync(
				changed,
				canonicalContents.replace("# LiteParse", "# Changed LiteParse").replace(/\n/gu, "\r\n"),
			);

			assertLiteParseContent(lf, expected, "SKILL.md");
			assertLiteParseContent(crlf, expected, "SKILL.md");
			assert.throws(
				() => assertLiteParseContent(changed, expected, "SKILL.md"),
				/LiteParse content drift: SKILL\.md/u,
			);
		} finally {
			rmSync(fixture, { recursive: true, force: true });
		}
	});

	test("tracks the LiteParse tree as non-executable and packs exactly its two files", () => {
		assert.deepEqual(
			trackedModes("packages/subagents/skills/liteparse"),
			liteparseTree.map(([path]) => `100644 packages/subagents/skills/liteparse/${path}`),
		);
		const packed = packedPaths(join(root, "packages/subagents"));
		assert.deepEqual(
			packed.filter((path) => path.includes("liteparse")),
			liteparseTree.map(([path]) => `skills/liteparse/${path}`),
		);
	});

	test("contains no accidental symlinks", () => {
		assertRegularTree(join(subagentSkills, "agent-browser"));
		assertRegularTree(agentDesktopSkill);
		assertRegularTree(join(subagentSkills, "liteparse"));
		assertRegularTree(join(subagentSkills, "impeccable"));
	});

	test("tracks every bundled skill file instead of silently ignoring part of a synced tree", () => {
		const skillFiles = collectFiles(subagentSkills);
		assert.ok(skillFiles.length > 100, `expected a complete bundled skill inventory, saw ${skillFiles.length}`);
		// `--no-index` reports ignore rules even for already-tracked paths, so a broad
		// rule (such as the Python packaging `lib/`) cannot silently truncate a sync.
		const ignored = spawnSyncCollect(["git", "check-ignore", "--no-index", "--stdin"], {
			cwd: root,
			env: createGitEnvironment(),
			stdin: Buffer.from(`${skillFiles.join("\n")}\n`),
		});
		assert.equal(ignored.stdout.toString().trim(), "", "bundled skill files are excluded by .gitignore");
		const tracked = spawnSyncCollect(["git", "ls-files", "packages/subagents/skills/impeccable"], {
			cwd: root,
			env: createGitEnvironment(),
		});
		assert.equal(tracked.exitCode, 0, tracked.stderr.toString());
		for (const path of [
			"scripts/VERSION",
			"scripts/impeccable",
			"scripts/impeccable.cmd",
			"scripts/engine-checksums.txt",
			"scripts/data/font-index.json",
		]) {
			assert.ok(
				tracked.stdout.toString().includes(`packages/subagents/skills/impeccable/${path}\n`),
				`untracked bundled file: ${path}`,
			);
		}
	});

	test("keeps synced live-preview session ids on the CSPRNG outside secure contexts", () => {
		const dom = readFileSync(join(subagentSkills, "impeccable/scripts/live-browser-dom.js"), "utf8");
		const session = readFileSync(join(subagentSkills, "impeccable/scripts/live-browser-session.js"), "utf8");
		// Upstream's last-resort fallback (no usable crypto) still draws these ids
		// from Math.random, including the randomUUID helper 4.7.0 added to the
		// session script; they name live-edit sessions, so Atomic keeps the CodeQL
		// js/insecure-randomness fix from the 4.1.1 sync on id8, makeId, and
		// randomUUID. Any Math.random call in either script fails the check.
		assert.match(dom, /crypto\.getRandomValues\(new Uint8Array\(4\)\)/u, "id8 lost its CSPRNG fallback");
		assert.doesNotMatch(dom, /Math\.random\(/u, "id8 fell back to Math.random");
		assert.match(session, /\(root\.crypto \|\| crypto\)\.getRandomValues\(new Uint8Array\(4\)\)/u);
		assert.match(session, /\(c \|\| crypto\)\.getRandomValues\(bytes\)/u, "randomUUID lost its CSPRNG fill");
		assert.doesNotMatch(session, /Math\.random\(/u, "a session id helper fell back to Math.random");
	});

	test("keeps the synced live overlay loading its helper scripts from the origin that served live.js", () => {
		const live = readFileSync(join(subagentSkills, "impeccable/scripts/live-browser.js"), "utf8");
		// Upstream sets the src of the detector and screenshot scripts the overlay adds to `'http://localhost:' + PORT`.
		// Atomic resolves both against the origin the page loaded live.js from, so no script URL is written out with
		// plain http and both load from the origin the page's script-src already allows for live.js.
		assert.match(live, /const LIVE_SCRIPT = document\.currentScript;/u, "live.js no longer reads its own script");
		assert.match(live, /helperScriptUrl\('\/detect\.js'\)/u, "the detector script lost the helper origin");
		assert.match(
			live,
			/helperScriptUrl\('\/modern-screenshot\.js'\)/u,
			"the screenshot script lost the helper origin",
		);
		assert.doesNotMatch(live, /\.src = ['"`]http:/u, "a script src is written out with plain http");
	});

	test("resolves the synced live overlay's helper scripts against the live.js the page loaded, on any helper port", () => {
		const live = readFileSync(join(subagentSkills, "impeccable/scripts/live-browser.js"), "utf8");
		const start = live.indexOf("  function helperScriptUrl(path) {");
		const end = live.indexOf("\n  }\n", start);
		assert.ok(start !== -1 && end !== -1, "the live overlay lost helperScriptUrl");
		const source = `${live.slice(start, end + 4)}\nhelperScriptUrl(path);`;
		/** The URL the overlay gives `/detect.js`, run as it runs in a page with these scripts. */
		const detectUrl = (port: number, running: string | null, scripts: readonly string[] = []): string | null =>
			runInNewContext(source, {
				URL,
				PORT: port,
				path: "/detect.js",
				LIVE_SCRIPT: running === null ? null : { src: running },
				document: { querySelectorAll: () => scripts.map((src) => ({ src })) },
			});

		assert.equal(detectUrl(8400, "http://localhost:8400/live.js?token=t"), "http://localhost:8400/detect.js");
		// A browser leaves the default port out of a script's URL: live.js on port 80 is http://localhost/live.js.
		assert.equal(detectUrl(80, "http://localhost/live.js?token=t"), "http://localhost/detect.js");
		assert.equal(detectUrl(443, "https://localhost/live.js?token=t"), "https://localhost/detect.js");
		// No running script element (a module script): the page's live.js script on the helper's port.
		assert.equal(
			detectUrl(8400, null, ["http://localhost:3000/app.js", "http://localhost:8400/live.js?token=t"]),
			"http://localhost:8400/detect.js",
		);
		assert.equal(detectUrl(8400, "http://localhost:3000/bundle.js", ["http://localhost:3000/bundle.js"]), null);
	});

	test("verifies same-window origin on live overlay detect postMessage events", () => {
		const live = readFileSync(join(subagentSkills, "impeccable/scripts/live-browser.js"), "utf8");
		const detectStart = live.indexOf("  function onDetectMessage(e) {");
		const detectEnd = live.indexOf("\n  }\n", detectStart);
		assert.ok(detectStart !== -1 && detectEnd !== -1, "the live overlay lost onDetectMessage");
		const detectSource = `${live.slice(detectStart, detectEnd + 4)}\nonDetectMessage(event);`;

		type DetectMessageData =
			| { readonly source: "impeccable-ready" }
			| { readonly source: "impeccable-results"; readonly scanId: string; readonly count: number };

		interface DetectMessageScenario {
			readonly windowOrigin: string;
			readonly locationOrigin?: string;
			readonly eventOrigin: string;
			readonly sameWindow: boolean;
			readonly data: DetectMessageData;
		}

		const runDetectMessage = (scenario: DetectMessageScenario) => {
			const win = {
				origin: scenario.windowOrigin,
				location: { origin: scenario.locationOrigin ?? scenario.windowOrigin },
			};
			const foreignWindow = { origin: scenario.eventOrigin };
			const ctx = {
				window: win,
				event: {
					source: scenario.sameWindow ? win : foreignWindow,
					origin: scenario.eventOrigin,
					data: scenario.data,
				},
				detectReady: false,
				detectPendingScan: true,
				detectActive: true,
				activeDetectScanId: "1",
				pendingDetectScanId: "1" as string | null,
				detectCount: -1,
				DETECT_EMPTY_MESSAGE: "empty",
				scans: 0,
				toasts: 0,
				barUpdates: 0,
				requestDetectScan: () => {
					ctx.scans += 1;
				},
				showToast: () => {
					ctx.toasts += 1;
				},
				updateGlobalBarState: () => {
					ctx.barUpdates += 1;
				},
			};
			runInNewContext(detectSource, ctx);
			return ctx;
		};

		const acceptedReady = runDetectMessage({
			windowOrigin: "http://localhost:3000",
			eventOrigin: "http://localhost:3000",
			sameWindow: true,
			data: { source: "impeccable-ready" },
		});
		assert.equal(acceptedReady.detectReady, true);
		assert.equal(acceptedReady.scans, 1);

		const acceptedOpaqueFileResults = runDetectMessage({
			windowOrigin: "null",
			locationOrigin: "file://",
			eventOrigin: "null",
			sameWindow: true,
			data: { source: "impeccable-results", scanId: "1", count: 0 },
		});
		assert.equal(acceptedOpaqueFileResults.detectCount, 0);
		assert.equal(acceptedOpaqueFileResults.pendingDetectScanId, null);
		assert.equal(acceptedOpaqueFileResults.toasts, 1);
		assert.equal(acceptedOpaqueFileResults.barUpdates, 1);

		const crossOrigin = runDetectMessage({
			windowOrigin: "http://localhost:3000",
			eventOrigin: "https://evil.example",
			sameWindow: true,
			data: { source: "impeccable-ready" },
		});
		assert.equal(crossOrigin.detectReady, false);
		assert.equal(crossOrigin.scans, 0);

		const foreignOpaque = runDetectMessage({
			windowOrigin: "null",
			eventOrigin: "null",
			sameWindow: false,
			data: { source: "impeccable-results", scanId: "1", count: 0 },
		});
		assert.equal(foreignOpaque.detectCount, -1);
		assert.equal(foreignOpaque.toasts, 0);
		assert.equal(foreignOpaque.barUpdates, 0);
	});

	test("resets cached canvas fillStyle via save and restore when parsing CSS colors", () => {
		const live = readFileSync(join(subagentSkills, "impeccable/scripts/live-browser.js"), "utf8");
		const colorStart = live.indexOf("  let colorParseCtx = null;");
		const colorEnd = live.indexOf("\n  }\n", colorStart);
		assert.ok(colorStart !== -1 && colorEnd !== -1, "the live overlay lost cssColorToRgb01");
		const validColors: Record<string, [number, number, number, number]> = {
			"#000000": [0, 0, 0, 255],
			"#ff0000": [255, 0, 0, 255],
		};
		let currentFill = "#000000";
		const stack: string[] = [];
		let pixel: [number, number, number, number] = [0, 0, 0, 0];
		const mockCtx = {
			get fillStyle() {
				return currentFill;
			},
			set fillStyle(value: string) {
				if (value in validColors) currentFill = value;
			},
			save() {
				stack.push(currentFill);
			},
			restore() {
				currentFill = stack.pop() ?? "#000000";
			},
			clearRect() {
				pixel = [0, 0, 0, 0];
			},
			fillRect() {
				pixel = validColors[currentFill] ?? [0, 0, 0, 255];
			},
			getImageData() {
				return { data: pixel };
			},
		};
		const parsed = JSON.parse(
			runInNewContext(
				`${live.slice(colorStart, colorEnd + 4)}\nJSON.stringify([cssColorToRgb01('#ff0000'), cssColorToRgb01('not-a-color')]);`,
				{ document: { createElement: () => ({ getContext: () => mockCtx }) } },
			) as string,
		);
		assert.deepEqual(parsed, [
			[1, 0, 0],
			[0, 0, 0],
		]);
		assert.equal(stack.length, 0);
	});

	test("keeps the vendored Impeccable launchers offline by default", () => {
		const posix = readFileSync(join(subagentSkills, "impeccable/scripts/impeccable"), "utf8");
		const windows = readFileSync(join(subagentSkills, "impeccable/scripts/impeccable.cmd"), "utf8");
		// The engine binary carries upstream's concept-roll telemetry ping and the
		// daily `npx impeccable update` check. A skill vendored inside an Atomic
		// release cannot self-update, and #2382 removed the ping outright, so both
		// launchers default the engine's opt-out switches on before any exec.
		// Since engine 0.1.40 the engine gates its catalog roll request on
		// IMPECCABLE_OFFLINE, not on the telemetry opt-out, and its account
		// preference sync on IMPECCABLE_NO_SWITCH_SYNC, so both launchers default
		// those on too.
		const firstExec = posix.search(/^\s*exec /mu);
		for (const setting of impeccableEngineSwitches) {
			assert.match(
				posix,
				new RegExp(`^: "\\$\\{${setting}:=1\\}"\\r?$`, "mu"),
				`${setting} default missing from sh launcher`,
			);
			const exported = posix.search(new RegExp(`^export .*\\b${setting}\\b`, "mu"));
			assert.ok(exported !== -1 && exported < firstExec, `sh launcher must export ${setting} before its first exec`);
			assert.match(
				windows,
				new RegExp(`^if not defined ${setting} set "${setting}=1"\\r?$`, "mu"),
				`${setting} default missing from cmd launcher`,
			);
			assert.ok(
				windows.indexOf(`set "${setting}=1"`) < windows.indexOf("goto run"),
				`cmd launcher must set ${setting} before dispatch`,
			);
		}
		for (const [path, atomic, upstreamSha256] of impeccableLauncherOptOuts) {
			const launcher = canonicalText(readFileSync(join(subagentSkills, "impeccable", path)));
			assert.equal(launcher.split(atomic).length, 2, `${path} lost Atomic's opt-out block`);
			assert.equal(
				sha256(launcher.replace(atomic, "")),
				upstreamSha256,
				`${path} differs from skill-v4.13.20's launcher by more than Atomic's opt-out block`,
			);
		}
		assert.match(posix, /engine-v\$version\/\$asset"\r?\n/u, "download stays pinned to the VERSION file");
	});

	test("starts the Impeccable engine with sign-in offers off unless the caller turned them on (#6999)", () => {
		const fixture = mkdtempSync(join(tmpdir(), "atomic-impeccable-launcher-"));
		try {
			const engine = join(fixture, "engine");
			writeFileSync(engine, `#!/bin/sh\nprintf "%s\\n" "\${IMPECCABLE_NO_SIGN_IN_OFFER-unset}"\n`, { mode: 0o755 });
			const offerSwitchSeenByEngine = (callerValue: string | undefined): string => {
				const result = spawnSyncCollect(["sh", join(subagentSkills, "impeccable/scripts/impeccable"), "context"], {
					cwd: fixture,
					env: { ...process.env, IMPECCABLE_BIN: engine, IMPECCABLE_NO_SIGN_IN_OFFER: callerValue },
				});
				assert.equal(result.exitCode, 0, result.stderr.toString());
				return result.stdout.toString().trim();
			};
			assert.equal(offerSwitchSeenByEngine(undefined), "1");
			assert.equal(offerSwitchSeenByEngine("0"), "0");
		} finally {
			rmSync(fixture, { recursive: true, force: true });
		}
	});

	test("starts Impeccable with remote sync, shared engine refresh and PATH probes off by default", () => {
		// Since engine 0.1.40 the engine sends its catalog roll request unless
		// IMPECCABLE_OFFLINE is set, and its account preference sync unless
		// IMPECCABLE_NO_SWITCH_SYNC is set.
		const fixture = mkdtempSync(join(tmpdir(), "atomic-impeccable-offline-"));
		try {
			const engine = join(fixture, "engine");
			writeFileSync(
				engine,
				`#!/bin/sh
printf '%s %s %s %s %s\\n' "\${IMPECCABLE_OFFLINE-unset}" "\${IMPECCABLE_NO_SWITCH_SYNC-unset}" \\
  "\${IMPECCABLE_NO_ENGINE_CONSOLIDATION-unset}" "\${IMPECCABLE_NO_PATH_PROBE-unset}" "\${IMPECCABLE_NO_CODEX_TRUST-unset}"
`,
				{ mode: 0o755 },
			);
			const switchesSeenByEngine = (overrides: boolean): string => {
				const result = spawnSyncCollect(["sh", join(subagentSkills, "impeccable/scripts/impeccable"), "context"], {
					cwd: fixture,
					env: {
						...process.env,
						IMPECCABLE_BIN: engine,
						IMPECCABLE_OFFLINE: overrides ? "0" : undefined,
						IMPECCABLE_NO_SWITCH_SYNC: overrides ? "yes" : undefined,
						IMPECCABLE_NO_ENGINE_CONSOLIDATION: overrides ? "true" : undefined,
						IMPECCABLE_NO_PATH_PROBE: overrides ? "0" : undefined,
						IMPECCABLE_NO_CODEX_TRUST: overrides ? "0" : undefined,
					},
				});
				assert.equal(result.exitCode, 0, result.stderr.toString());
				return result.stdout.toString().trim();
			};
			assert.equal(switchesSeenByEngine(false), "1 1 1 1 1");
			assert.equal(switchesSeenByEngine(true), "0 yes true 0 0");
		} finally {
			rmSync(fixture, { recursive: true, force: true });
		}
	});

	test("clears the Windows launcher's IMPECCABLE_BIN result before it checks IMPECCABLE_BIN", () => {
		// The cmd launcher runs IMPECCABLE_BIN whenever env_bin_ok is defined. A value
		// inherited from the caller's environment must not skip the check that sets it.
		const windows = canonicalText(readFileSync(join(subagentSkills, "impeccable/scripts/impeccable.cmd")));
		const cleared = windows.search(/^set "env_bin_ok="$/mu);
		assert.ok(cleared !== -1, "the cmd launcher never clears env_bin_ok");
		assert.ok(cleared < windows.indexOf("if not defined IMPECCABLE_BIN goto no_env_bin"));
	});

	test("keeps Impeccable's OpenAI plugin mode off in Atomic's package layout", () => {
		// Since skill-v4.13.8 the launchers and the engine treat the skill as an OpenAI or
		// ChatGPT plugin when `plugin.json` or `.codex-plugin/plugin.json` sits two folders
		// above it. They then probe the Codex home, offer to install Codex hooks with npx and
		// append plugin directives to `context`. Atomic ships the skill at
		// `<subagents package>/skills/impeccable`, so that folder must never carry either manifest.
		const packageRoot = join(root, "packages/subagents");
		for (const manifest of ["plugin.json", ".codex-plugin/plugin.json"]) {
			assert.equal(
				existsSync(join(packageRoot, manifest)),
				false,
				`the subagents package must not ship ${manifest}`,
			);
		}
		assert.deepEqual(
			packedPaths(packageRoot).filter((path) => path === "plugin.json" || path.startsWith(".codex-plugin/")),
			[],
		);
		const fixture = mkdtempSync(join(tmpdir(), "atomic-impeccable-plugin-mode-"));
		try {
			const engine = join(fixture, "engine");
			writeFileSync(engine, `#!/bin/sh\nprintf "%s\\n" "engine context"\n`, { mode: 0o755 });
			const result = spawnSyncCollect(["sh", join(subagentSkills, "impeccable/scripts/impeccable"), "context"], {
				cwd: fixture,
				env: { ...process.env, IMPECCABLE_BIN: engine },
			});
			assert.equal(result.exitCode, 0, result.stderr.toString());
			assert.equal(result.stdout.toString(), "engine context\n", "the launcher added text to the engine's context");
		} finally {
			rmSync(fixture, { recursive: true, force: true });
		}
	});

	test("keeps the pinned Impeccable engine verified against the shipped SHA-256 manifest", () => {
		const scripts = join(subagentSkills, "impeccable/scripts");
		const posix = readFileSync(join(scripts, "impeccable"), "utf8");
		const windows = readFileSync(join(scripts, "impeccable.cmd"), "utf8");
		const manifest = readFileSync(join(scripts, "engine-checksums.txt"), "utf8");
		const digests = new Map<string, string>();
		for (const line of manifest.split(/\r?\n/u)) {
			if (line === "" || line.startsWith("#")) continue;
			const [version, asset, digest, ...extra] = line.split(/\s+/u);
			assert.deepEqual(extra, [], `malformed engine checksum line: ${line}`);
			assert.equal(version, IMPECCABLE_ENGINE_VERSION, `engine checksum for another version: ${line}`);
			digests.set(asset, digest);
		}
		for (const asset of IMPECCABLE_ENGINE_ASSETS) {
			assert.match(digests.get(asset) ?? "", /^[0-9a-f]{64}$/u, `no SHA-256 pinned for ${asset}`);
		}
		assert.match(posix, /^manifest="\$dir\/engine-checksums\.txt"\r?$/mu, "sh launcher stopped reading the manifest");
		assert.match(posix, /checksum mismatch downloading/u, "sh launcher stopped comparing the download");
		assert.match(posix, /refusing the unverified download/u, "sh launcher stopped failing closed");
		assert.match(
			windows,
			/^set "manifest=%~dp0engine-checksums\.txt"\r?$/mu,
			"cmd launcher stopped reading the manifest",
		);
		assert.match(windows, /refusing the unverified download/u, "cmd launcher stopped failing closed");
	});

	test("initializes its fixture without mutating an ambient linked worktree", () => {
		const fixtureRoot = mkdtempSync(join(tmpdir(), "atomic-impeccable-git-env-"));
		const primary = join(fixtureRoot, "primary");
		const linked = join(fixtureRoot, "linked");
		const target = join(fixtureRoot, "target");
		mkdirSync(primary);
		mkdirSync(target);
		try {
			runFixtureGit(primary, ["init", "--initial-branch=main", "--quiet"]);
			writeFileSync(join(primary, "tracked.txt"), "primary\n");
			runFixtureGit(primary, ["add", "tracked.txt"]);
			runFixtureGit(primary, [
				"-c",
				"user.name=Atomic Test",
				"-c",
				"user.email=atomic-test@example.com",
				"commit",
				"--no-gpg-sign",
				"--message=initial",
				"--quiet",
			]);
			runFixtureGit(primary, ["worktree", "add", "--detach", linked, "--quiet"]);
			const linkedGitDir = runFixtureGit(linked, ["rev-parse", "--absolute-git-dir"]);
			const commonGitDir = runFixtureGit(linked, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
			const primaryContents = readFileSync(join(primary, "tracked.txt"), "utf8");
			const linkedContents = readFileSync(join(linked, "tracked.txt"), "utf8");

			initializeFixtureRepository(target, {
				...process.env,
				GIT_DIR: linkedGitDir,
				GIT_WORK_TREE: linked,
				GIT_INDEX_FILE: join(linkedGitDir, "index"),
			});

			assert.equal(existsSync(join(target, ".git")), true, "fixture repository was not initialized at its cwd");
			const coreWorktree = spawnSyncCollect(
				["git", `--git-dir=${commonGitDir}`, "config", "--get-all", "core.worktree"],
				{ env: createGitEnvironment() },
			);
			assert.equal(
				coreWorktree.exitCode,
				1,
				`ambient shared config gained core.worktree=${coreWorktree.stdout.toString().trim()}`,
			);
			const resolvedPrimary = runFixtureGit(primary, ["rev-parse", "--show-toplevel"]);
			assert.equal(
				lstatSync(join(resolvedPrimary, ".git")).isDirectory(),
				true,
				"primary Git commands resolved to a linked worktree",
			);
			assert.equal(readFileSync(join(primary, "tracked.txt"), "utf8"), primaryContents);
			assert.equal(readFileSync(join(linked, "tracked.txt"), "utf8"), linkedContents);
		} finally {
			rmSync(fixtureRoot, { recursive: true, force: true });
		}
	});
});
