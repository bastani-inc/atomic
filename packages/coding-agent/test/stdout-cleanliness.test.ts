import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR, VERSION } from "../src/config.ts";
import { removeTempDirs, runCliProcess } from "./cli-test-helpers.ts";

const tempDirs: string[] = [];

afterEach(() => {
	removeTempDirs(tempDirs);
});

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-stdout-clean-"));
	tempDirs.push(dir);
	return dir;
}

async function runCliInProject(
	args: string[],
	options: { agentDir: string; projectDir: string },
): Promise<{ stdout: string; stderr: string; code: number | null }> {
	const env = { ...process.env };
	delete env.ATOMIC_INTERACTIVE_ENGINE_CHILD;
	delete env.ATOMIC_INTERACTIVE_ENGINE_HOST_PID;
	delete env.ATOMIC_INTERACTIVE_ENGINE_GUARD_FILE;
	delete env.ATOMIC_INTERACTIVE_ENGINE_API_KEY;
	return await runCliProcess(args, {
		cwd: options.projectDir,
		env: { ...env, [ENV_AGENT_DIR]: options.agentDir },
	});
}

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
	const tempRoot = createTempDir();
	const agentDir = join(tempRoot, "agent");
	const projectDir = join(tempRoot, "project");
	const projectConfigDir = join(projectDir, ".pi");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projectConfigDir, { recursive: true });

	const fakeNpmPath = join(tempRoot, "fake-npm.mjs");
	writeFileSync(
		fakeNpmPath,
		[
			'console.log("changed 1 package in 471ms");',
			'console.log("found 0 vulnerabilities");',
			"process.exit(0);",
		].join("\n"),
		"utf-8",
	);

	const packageSettings = JSON.stringify(
		{
			packages: ["npm:fake-package"],
			npmCommand: [process.execPath, fakeNpmPath],
		},
		null,
		2,
	);

	writeFileSync(join(agentDir, "settings.json"), packageSettings, "utf-8");
	writeFileSync(join(projectConfigDir, "settings.json"), packageSettings, "utf-8");

	return runCliInProject(args, { agentDir, projectDir });
}

describe("stdout cleanliness in non-interactive modes", () => {
	it("keeps plain --version on stdout for scripts", async () => {
		const result = await runCli(["--version"]);

		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe(VERSION);
		expect(result.stderr).toBe("");
	});

	it("keeps plain --help on stdout without project startup chatter", async () => {
		const result = await runCli(["--help"]);

		expect(result.code).toBe(0);
		expect(result.stdout).toContain("Usage:");
		expect(result.stdout).not.toContain("changed 1 package in 471ms");
		expect(result.stdout).not.toContain("found 0 vulnerabilities");
		expect(result.stderr).toContain("changed 1 package in 471ms");
		expect(result.stderr).toContain("found 0 vulnerabilities");
	});

	it("honors defaultProjectTrust=always before startup project migrations", async () => {
		const tempRoot = createTempDir();
		const agentDir = join(tempRoot, "agent");
		const projectDir = join(tempRoot, "project");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ defaultProjectTrust: "always" }, null, 2),
			"utf-8",
		);
		// A trusted project's settings that still name Azure by its old provider id are rewritten on startup.
		const projectSettings = join(projectDir, ".atomic", "settings.json");
		mkdirSync(join(projectDir, ".atomic"), { recursive: true });
		writeFileSync(projectSettings, JSON.stringify({ defaultProvider: "azure-openai-responses" }), "utf-8");

		const result = await runCliInProject(["--help"], { agentDir, projectDir });

		expect(result.code).toBe(0);
		expect(JSON.parse(readFileSync(projectSettings, "utf-8"))).toEqual({ defaultProvider: "azure" });
	});

	it("keeps stdout empty for --mode json --help while routing startup chatter to stderr", async () => {
		const result = await runCli(["--approve", "--mode", "json", "--help"]);

		expect(result.code).toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("changed 1 package in 471ms");
		expect(result.stderr).toContain("found 0 vulnerabilities");
		expect(result.stderr).toContain("Usage:");
	});

	it("keeps stdout empty for -p --help while routing startup chatter to stderr", async () => {
		const result = await runCli(["--approve", "-p", "--help"]);

		expect(result.code).toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("changed 1 package in 471ms");
		expect(result.stderr).toContain("found 0 vulnerabilities");
		expect(result.stderr).toContain("Usage:");
	});
});
