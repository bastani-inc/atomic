import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import { buildSkillCatalog } from "../../packages/coding-agent/src/core/skill-catalog.js";
import type { Skill } from "../../packages/coding-agent/src/core/skills.js";
import { createSyntheticSourceInfo } from "../../packages/coding-agent/src/core/source-info.js";
import { skillUri } from "../../packages/coding-agent/src/core/tools/skill-protocol.js";
import { skillsWarning } from "../../packages/subagents/src/agents/agent-management-helpers.js";
import {
	buildSkillInjection,
	clearSkillCache,
	resolveSkills,
	resolveSkillsFromCatalog,
} from "../../packages/subagents/src/agents/skills.js";
import { moduleDir } from "../helpers/runtime.js";

const repoRoot = resolve(moduleDir(import.meta.url), "../..");
const builtinSubagentsSkillsRoot = join(repoRoot, "packages", "subagents", "skills");
const builtinSubagentSkillPath = join(builtinSubagentsSkillsRoot, "subagent", "SKILL.md");

let previousAtomicAgentDir: string | undefined;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let isolatedAgentDir: string;
const cleanupPaths = new Set<string>();

beforeEach(() => {
	previousAtomicAgentDir = process.env.ATOMIC_CODING_AGENT_DIR;
	previousHome = process.env.HOME;
	previousUserProfile = process.env.USERPROFILE;
	isolatedAgentDir = mkdtempSync(join(tmpdir(), "atomic-subagents-skills-agent-"));
	cleanupPaths.add(isolatedAgentDir);
	process.env.ATOMIC_CODING_AGENT_DIR = isolatedAgentDir;
	process.env.HOME = isolatedAgentDir;
	process.env.USERPROFILE = isolatedAgentDir;
	clearSkillCache();
});

afterEach(() => {
	if (previousAtomicAgentDir === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
	else process.env.ATOMIC_CODING_AGENT_DIR = previousAtomicAgentDir;
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
	if (previousUserProfile === undefined) delete process.env.USERPROFILE;
	else process.env.USERPROFILE = previousUserProfile;
	for (const cleanupPath of cleanupPaths) {
		rmSync(cleanupPath, { recursive: true, force: true });
	}
	cleanupPaths.clear();
	clearSkillCache();
});

describe("subagent skill resolution", () => {
	test("resolves builtin tdd and agent-browser skills from the repo root", async () => {
		const result = await resolveSkills(["tdd", "agent-browser"], repoRoot);

		const resolvedByName = new Map(result.resolved.map((skill) => [skill.name, skill]));

		assert.deepEqual(result.missing, []);
		assert.deepEqual([...resolvedByName.keys()].sort(), ["agent-browser", "tdd"]);
		assert.equal(resolvedByName.get("tdd")?.source, "builtin");
		assert.equal(resolvedByName.get("tdd")?.path, join(builtinSubagentsSkillsRoot, "tdd", "SKILL.md"));
		assert.equal(resolvedByName.get("agent-browser")?.source, "builtin");
		assert.equal(
			resolvedByName.get("agent-browser")?.path,
			join(builtinSubagentsSkillsRoot, "agent-browser", "SKILL.md"),
		);
	});

	test("resolves builtin herdr beside tmux and preserves its upstream safety contract", async () => {
		const result = await resolveSkills(["herdr", "tmux"], repoRoot);
		assert.deepEqual(result.missing, []);
		const herdr = result.resolved.find((skill) => skill.name === "herdr");
		assert.equal(herdr?.source, "builtin");
		assert.equal(herdr?.path, join(builtinSubagentsSkillsRoot, "herdr", "SKILL.md"));
		assert.match(herdr?.content ?? "", /If the check fails.*stop/);
		assert.match(herdr?.content ?? "", /HERDR_ENV/);
		assert.match(herdr?.content ?? "", /Do not run bare `herdr` for discovery/);
		assert.match(buildSkillInjection(result.resolved), /<skill name="herdr" location="skill:\/\/herdr">/);
	});

	test("resolves the builtin rex skill, which defers to the installed CLI's guide and closes only its own panes", async () => {
		const result = await resolveSkills(["rex"], repoRoot);
		assert.deepEqual(result.missing, []);
		const rex = result.resolved.find((skill) => skill.name === "rex");
		assert.equal(rex?.source, "builtin");
		assert.equal(rex?.path, join(builtinSubagentsSkillsRoot, "rex", "SKILL.md"));
		const content = rex?.content ?? "";
		assert.match(content, /rex skill show/);
		assert.match(content, /do not run `rex skill setup` for Atomic/);
		assert.match(content, /--focus=false/);
		assert.match(content, /Never send input to `\$REX_BLOCK`/);
		assert.match(content, /Close only blocks you created/);
		assert.match(content, /Never terminate Rex processes, restart the Rex server/);
		assert.match(buildSkillInjection(result.resolved), /<skill name="rex" location="skill:\/\/rex">/);
	});

	test("builds skill injection for builtin skills without YAML frontmatter", async () => {
		const result = await resolveSkills(["tdd", "agent-browser"], repoRoot);
		const injection = buildSkillInjection(result.resolved);

		assert.equal(result.missing.length, 0);
		assert.match(
			injection,
			/<skill name="tdd" location="skill:\/\/tdd">\nReferences are relative to skill:\/\/tdd\/\./,
		);
		assert.ok(!injection.includes(repoRoot), "the injection names no absolute skill path");
		assert.match(injection, /<skill name="agent-browser" location="skill:\/\/agent-browser">/);
		assert.doesNotMatch(injection, /\n---\nname: tdd/);
		assert.doesNotMatch(injection, /\n---\nname: agent-browser/);
	});

	test("gives an injected skill the same skill:// address the host resolves", () => {
		const name = "acme:deploy now@scope/pkg";
		const injection = buildSkillInjection([{ name, path: "/x/SKILL.md", content: "body", source: "user" }]);
		assert.ok(injection.startsWith(`<skill name="${name}" location="${skillUri(name)}">\n`));
		assert.equal(skillUri(name), "skill://acme%3Adeploy%20now@scope%2Fpkg");
	});

	test("prefers a project tdd skill over the builtin tdd skill", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-subagents-skills-project-"));
		cleanupPaths.add(cwd);
		const projectTddDir = join(cwd, ".agents", "skills", "tdd");
		const projectTddPath = join(projectTddDir, "SKILL.md");
		mkdirSync(projectTddDir, { recursive: true });
		writeFileSync(
			projectTddPath,
			"---\nname: tdd\ndescription: Project override\n---\n\n# Project TDD\n\nUse the project-specific process.\n",
			"utf-8",
		);

		const result = await resolveSkills(["tdd"], cwd);

		assert.deepEqual(result.missing, []);
		assert.equal(result.resolved[0]?.path, projectTddPath);
		assert.equal(result.resolved[0]?.source, "project");
		assert.match(result.resolved[0]?.content ?? "", /# Project TDD/);
	});

	test("resolves qualified selectors through the live loader catalog without bare-name fallback", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-subagents-skills-catalog-"));
		cleanupPaths.add(cwd);
		const userPath = join(cwd, "user", "SKILL.md");
		const builtinPath = join(cwd, "builtin", "SKILL.md");
		mkdirSync(join(userPath, ".."), { recursive: true });
		mkdirSync(join(builtinPath, ".."), { recursive: true });
		writeFileSync(userPath, "---\nname: tdd\ndescription: User TDD\n---\n\nUser body\n", "utf-8");
		writeFileSync(builtinPath, "---\nname: tdd\ndescription: Builtin TDD\n---\n\nBuiltin body\n", "utf-8");
		const makeSkill = (filePath: string, bundled: boolean): Skill => ({
			name: "tdd",
			description: bundled ? "Builtin TDD" : "User TDD",
			filePath,
			baseDir: join(filePath, ".."),
			disableModelInvocation: false,
			sourceInfo: createSyntheticSourceInfo(filePath, {
				source: bundled ? "/packages/subagents" : "local",
				scope: bundled ? "temporary" : "user",
				configurationOrigin: bundled ? "bundled" : "atomic",
			}),
		});
		const user = makeSkill(userPath, false);
		const builtin = makeSkill(builtinPath, true);
		const catalog = buildSkillCatalog([user, builtin], [user]);

		const exact = await resolveSkillsFromCatalog(["tdd@builtin"], catalog, cwd);
		const unknown = await resolveSkillsFromCatalog(["tdd@missing"], catalog, cwd);

		assert.deepEqual(exact.missing, []);
		assert.equal(exact.resolved[0]?.name, "tdd@builtin");
		assert.equal(exact.resolved[0]?.path, builtinPath);
		assert.match(exact.resolved[0]?.content ?? "", /Builtin body/);
		assert.deepEqual(unknown.resolved, []);
		assert.deepEqual(unknown.missing, ["tdd@missing"]);
		assert.equal(await skillsWarning(cwd, ["tdd@builtin"], catalog), undefined);
		assert.equal(await skillsWarning(cwd, ["tdd@missing"], catalog), "Warning: skills not found: tdd@missing.");
	});

	test("does not resolve the builtin subagent orchestration skill for child injection", async () => {
		const result = await resolveSkills(["subagent"], repoRoot);

		assert.deepEqual(result.resolved, []);
		assert.deepEqual(result.missing, ["subagent"]);
	});

	test("does not inject qualified subagent orchestration selectors through the catalog", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-subagents-skills-orchestration-"));
		cleanupPaths.add(cwd);
		const userPath = join(cwd, "user", "SKILL.md");
		const builtinPath = join(cwd, "builtin", "SKILL.md");
		mkdirSync(join(userPath, ".."), { recursive: true });
		mkdirSync(join(builtinPath, ".."), { recursive: true });
		writeFileSync(userPath, "---\nname: subagent\ndescription: User subagent\n---\n\nUser orchestration\n", "utf-8");
		writeFileSync(
			builtinPath,
			"---\nname: subagent\ndescription: Builtin subagent\n---\n\nBuiltin orchestration\n",
			"utf-8",
		);
		const makeSkill = (filePath: string, bundled: boolean): Skill => ({
			name: "subagent",
			description: bundled ? "Builtin subagent" : "User subagent",
			filePath,
			baseDir: join(filePath, ".."),
			disableModelInvocation: false,
			sourceInfo: createSyntheticSourceInfo(filePath, {
				source: bundled ? "/packages/subagents" : "local",
				scope: bundled ? "temporary" : "user",
				configurationOrigin: bundled ? "bundled" : "atomic",
			}),
		});
		const catalog = buildSkillCatalog(
			[makeSkill(userPath, false), makeSkill(builtinPath, true)],
			[makeSkill(userPath, false)],
		);

		const qualified = await resolveSkillsFromCatalog(["subagent@builtin"], catalog, cwd);
		const filesystemQualified = await resolveSkills(["subagent@builtin"], cwd);

		assert.deepEqual(qualified.resolved, []);
		assert.deepEqual(qualified.missing, ["subagent@builtin"]);
		assert.equal(catalog.resolve("subagent@builtin").ok, true);
		assert.deepEqual(filesystemQualified.resolved, []);
		assert.deepEqual(filesystemQualified.missing, ["subagent@builtin"]);
		assert.equal(
			await skillsWarning(cwd, ["subagent@builtin"], catalog),
			"Warning: skills not found: subagent@builtin.",
		);
	});

	test("documents debugger capabilities and points to current model configuration", () => {
		const guidance = readFileSync(builtinSubagentSkillPath, "utf8");

		const debuggerRow = guidance.split("\n").find((line) => line.startsWith("| `debugger`"));
		assert.ok(debuggerRow, "missing debugger guidance row");
		const builtinGuidance = guidance.split("## Builtin agents")[1]?.split("## Prompt specialist subagents")[0];
		assert.ok(builtinGuidance, "missing builtin agent guidance");
		assert.doesNotMatch(builtinGuidance, /Default model|\| Thinking \||Astra|Fable|gpt-6-astra/);
		assert.match(builtinGuidance, /subagent\(\{ action: "get", agent: "debugger" \}\)/);
		assert.match(builtinGuidance, /defaults to `model: "auto"`, with no pinned fallback chain/);
		for (const capability of ["intercom", "todo"]) {
			assert.match(debuggerRow, new RegExp(`\\b${capability}\\b`));
		}
		assert.doesNotMatch(debuggerRow, /`browser`/);
		assert.match(guidance, /`tdd`, `agent-browser`, `agent-desktop`, `herdr`, `rex`, and `tmux` skills/);
		assert.match(guidance, /including codemode and MCP/);
		assert.match(
			guidance,
			/Call `intercom\(\{ action: "supervisor", reason: "need_decision", message \}\)` directly/,
		);
		assert.doesNotMatch(guidance, /contact_supervisor/);
		assert.match(guidance, /Parent tool restrictions and disabled Intercom still apply/);
		assert.doesNotMatch(guidance, /None of the builtin specialists carry the `intercom` tool/);
		assert.doesNotMatch(guidance, /Builtin specialists do not have `intercom`/);
	});
});
