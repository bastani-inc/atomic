import assert from "node:assert/strict";
import { utimes } from "node:fs/promises";
import { join } from "node:path";
import { test, vi } from "vitest";
import { createHarness } from "../../packages/coding-agent/test/suite/harness.js";
import { createTestExtensionsResult, createTestResourceLoader } from "../../packages/coding-agent/test/utilities.js";
import {
	__setGlobalNpmRootExecForTest,
	clearSkillCache,
	discoverAvailableSkills,
	resolveSkills,
} from "../../packages/subagents/src/agents/skills.js";
import registerSubagentExtension from "../../packages/subagents/src/extension/index.js";
import { writeFileEnsuringDir } from "../helpers/runtime.js";

test("/reload refreshes subagent skill bodies and discovery even when the file mtime is unchanged", async () => {
	const load = () => createTestExtensionsResult([registerSubagentExtension]);
	let extensions = await load();
	const resourceLoader = createTestResourceLoader();
	resourceLoader.getExtensions = () => extensions;
	resourceLoader.reload = async () => {
		extensions = await load();
	};
	const { session, tempDir, cleanup } = await createHarness({ resourceLoader });
	vi.stubEnv("HOME", tempDir);
	vi.stubEnv("USERPROFILE", tempDir);
	__setGlobalNpmRootExecForTest(async () => ({ stdout: "" }));
	try {
		await session.bindExtensions({});
		const path = join(tempDir, ".atomic", "skills", "example", "SKILL.md");
		const writeSkill = async (version: string) => {
			await writeFileEnsuringDir(
				path,
				`---\nname: example\ndescription: ${version} description\n---\n${version} body\n`,
			);
			const timestamp = new Date("2025-01-01T00:00:00Z");
			await utimes(path, timestamp, timestamp);
		};
		const readSkill = async () => {
			const { resolved } = await resolveSkills(["example"], tempDir);
			const skills = await discoverAvailableSkills(tempDir);
			return {
				body: resolved[0]?.content,
				description: skills.find((skill) => skill.name === "example")?.description,
			};
		};
		await writeSkill("old");
		assert.deepEqual(await readSkill(), { body: "old body", description: "old description" });
		await writeSkill("new");
		await session.reload();
		assert.deepEqual(await readSkill(), { body: "new body", description: "new description" });
	} finally {
		__setGlobalNpmRootExecForTest();
		clearSkillCache();
		vi.unstubAllEnvs();
		await cleanup();
	}
});
