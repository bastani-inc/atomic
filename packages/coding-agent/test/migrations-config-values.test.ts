import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import {
	migrateAuthToAuthJson,
	migrateAuthToAuthJsonAsync,
	runMigrations,
	runMigrationsAsync,
} from "../src/migrations.ts";

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = join(tmpdir(), `atomic-migrations-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	tempDirs.push(dir);
	return dir;
}

function withAgentDir<T>(agentDir: string, fn: () => T): T {
	const previous = process.env[ENV_AGENT_DIR];
	process.env[ENV_AGENT_DIR] = agentDir;
	try {
		return fn();
	} finally {
		if (previous === undefined) {
			delete process.env[ENV_AGENT_DIR];
		} else {
			process.env[ENV_AGENT_DIR] = previous;
		}
	}
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("project-trust gated migrations", () => {
	it("skips project-local migrations while project trust is false", () => {
		const root = createTempDir();
		const agentDir = join(root, "agent");
		const projectDir = join(root, "project");
		const projectConfigDir = join(projectDir, ".atomic");
		mkdirSync(join(projectConfigDir, "commands"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		withAgentDir(agentDir, () => runMigrations(projectDir, { projectTrusted: false }));

		expect(existsSync(join(projectConfigDir, "commands"))).toBe(true);
		expect(existsSync(join(projectConfigDir, "prompts"))).toBe(false);
	});

	it("runs project-local migrations when project trust is allowed", () => {
		const root = createTempDir();
		const agentDir = join(root, "agent");
		const projectDir = join(root, "project");
		const projectConfigDir = join(projectDir, ".atomic");
		mkdirSync(join(projectConfigDir, "commands"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		withAgentDir(agentDir, () => runMigrations(projectDir, { projectTrusted: true }));

		expect(existsSync(join(projectConfigDir, "prompts"))).toBe(true);
	});

	it("runs migrations asynchronously via runMigrationsAsync", async () => {
		const root = createTempDir();
		const agentDir = join(root, "agent");
		const projectDir = join(root, "project");
		const projectConfigDir = join(projectDir, ".atomic");
		mkdirSync(join(projectConfigDir, "commands"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		await withAgentDir(agentDir, () => runMigrationsAsync(projectDir, { projectTrusted: false }));
		expect(existsSync(join(projectConfigDir, "commands"))).toBe(true);
		expect(existsSync(join(projectConfigDir, "prompts"))).toBe(false);

		await withAgentDir(agentDir, () => runMigrationsAsync(projectDir, { projectTrusted: true }));
		expect(existsSync(join(projectConfigDir, "prompts"))).toBe(true);
	});
});

describe("auth.json migration", () => {
	it("migrates legacy oauth.json and settings.json apiKeys atomically and cleans up legacy files", () => {
		const agentDir = createTempDir();
		writeFileSync(join(agentDir, "oauth.json"), JSON.stringify({ anthropic: { access: "tok" } }));
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ theme: "dark", apiKeys: { openai: "sk-test", anthropic: "ignored-duplicate" } }),
		);

		const providers = withAgentDir(agentDir, () => migrateAuthToAuthJson());

		expect(providers).toEqual(["anthropic", "openai"]);
		expect(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf-8"))).toEqual({
			anthropic: { type: "oauth", access: "tok" },
			openai: { type: "api_key", key: "sk-test" },
		});
		expect(existsSync(join(agentDir, "oauth.json"))).toBe(false);
		expect(existsSync(join(agentDir, "oauth.json.migrated"))).toBe(true);
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"))).toEqual({ theme: "dark" });
	});

	it("leaves oauth.json and settings.json untouched when auth.json already exists (sync and async)", async () => {
		for (const run of [
			(dir: string) => Promise.resolve(withAgentDir(dir, () => migrateAuthToAuthJson())),
			(dir: string) => withAgentDir(dir, () => migrateAuthToAuthJsonAsync()),
		]) {
			const agentDir = createTempDir();
			writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ existing: { type: "api_key", key: "keep" } }));
			writeFileSync(join(agentDir, "oauth.json"), JSON.stringify({ anthropic: { access: "tok" } }));
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ apiKeys: { openai: "sk-test" } }));

			const providers = await run(agentDir);

			expect(providers).toEqual([]);
			expect(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf-8"))).toEqual({
				existing: { type: "api_key", key: "keep" },
			});
			expect(existsSync(join(agentDir, "oauth.json"))).toBe(true);
			expect(existsSync(join(agentDir, "oauth.json.migrated"))).toBe(false);
			expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"))).toEqual({
				apiKeys: { openai: "sk-test" },
			});
		}
	});
});
