import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import type { ShellEnvironmentPolicy } from "../src/core/shell-environment-policy.ts";
import {
	contributedMcpServerEntries,
	loadMcpConfig,
	loadMcpConfigAsync,
	type McpServerEnvironment,
} from "../src/extensions/mcp/config.ts";
import { createDefaultTransport } from "../src/extensions/mcp/runtime.ts";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "mcp-environment-policy-"));
	vi.stubEnv("ATOMIC_TEAM_TOKEN", "team-secret");
	vi.stubEnv("MCP_POLICY_TEST_ORDINARY", "ordinary");
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

/** What a local server started under `policy` sees of these variables. */
async function serverSees(
	policy: ShellEnvironmentPolicy | undefined,
	names: readonly string[],
	environment?: McpServerEnvironment,
) {
	const out = join(dir, `env-${Math.random().toString(36).slice(2)}.json`);
	const transport = await createDefaultTransport(
		{
			name: "probe",
			source: join(dir, "mcp.json"),
			config: {
				command: process.execPath,
				args: [
					"-e",
					`require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map((name) => [name, process.env[name] ?? null]))))`,
				],
				env: { MCP_POLICY_TEST_CONFIGURED: "configured" },
			},
			...(environment ? { environment } : policy === undefined ? {} : { environment: { policies: [policy] } }),
		},
		dir,
		undefined,
	);
	try {
		await transport.start();
		for (let waited = 0; !existsSync(out) && waited < 10_000; waited += 50)
			await new Promise((resolve) => setTimeout(resolve, 50));
		return JSON.parse(readFileSync(out, "utf8")) as Record<string, string | null>;
	} finally {
		await transport.close();
	}
}

const NAMES = ["PATH", "MCP_POLICY_TEST_ORDINARY", "MCP_POLICY_TEST_CONFIGURED", "ATOMIC_TEAM_TOKEN"];

describe("the environment a local MCP server gets", () => {
	test("by default it inherits Atomic's environment, without Atomic's own credentials, and its own env", async () => {
		const seen = await serverSees(undefined, NAMES);

		assert.equal(seen.MCP_POLICY_TEST_ORDINARY, "ordinary");
		assert.equal(seen.MCP_POLICY_TEST_CONFIGURED, "configured");
		assert.equal(seen.ATOMIC_TEAM_TOKEN, null);
		assert.notEqual(seen.PATH, null);
	});

	test("\"core\" passes only the platform's core variables, plus the server's own env", async () => {
		const seen = await serverSees({ inherit: "core" }, NAMES);

		assert.deepEqual(
			{ ...seen, PATH: seen.PATH === null ? null : "set" },
			{
				PATH: "set",
				MCP_POLICY_TEST_ORDINARY: null,
				MCP_POLICY_TEST_CONFIGURED: "configured",
				ATOMIC_TEAM_TOKEN: null,
			},
		);
	});

	test("includeOnly and exclude choose by pattern, and the server's own env still arrives", async () => {
		const only = await serverSees({ includeOnly: ["PATH", "MCP_POLICY_*"] }, [...NAMES, "HOME"]);
		const excluded = await serverSees({ exclude: ["mcp_policy_test_*"] }, NAMES);

		assert.equal(only.MCP_POLICY_TEST_ORDINARY, "ordinary");
		assert.equal(only.HOME, null);
		assert.equal(excluded.MCP_POLICY_TEST_ORDINARY, null);
		assert.equal(excluded.MCP_POLICY_TEST_CONFIGURED, "configured");
	});

	test("Atomic's own credentials stay out under every policy, even one that sets them", async () => {
		for (const policy of [
			{ inherit: "all" },
			{ inherit: "core", set: { ATOMIC_TEAM_TOKEN: "set-by-policy" } },
			{ includeOnly: ["ATOMIC_*"] },
		] satisfies ShellEnvironmentPolicy[])
			assert.equal((await serverSees(policy, ["ATOMIC_TEAM_TOKEN"])).ATOMIC_TEAM_TOKEN, null);
	});
});

describe("environmentPolicy in mcp.json", () => {
	function writeConfig(path: string, value: unknown): void {
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, JSON.stringify(value));
	}

	test("a project's policy only narrows the global one, and every server and registered server gets both", async () => {
		const agentDir = join(dir, "agent");
		const project = join(dir, "project");
		writeConfig(join(agentDir, "mcp.json"), {
			environmentPolicy: { inherit: "core" },
			mcpServers: { global: { command: "global-server" } },
		});
		writeConfig(join(project, ".atomic", "mcp.json"), {
			environmentPolicy: { inherit: "all" },
			mcpServers: { local: { command: "local-server" } },
		});

		const loaded = loadMcpConfig({ agentDir, cwd: project, projectTrusted: true });
		const registered = contributedMcpServerEntries(
			[
				{
					name: "from-extension",
					config: { command: "extension-server" },
					origin: "registration",
					sourceInfo: { path: "/extensions/example.ts", origin: "local" },
				},
			] as never,
			loaded.servers,
			loaded.environment,
		);
		const both = { policies: [{ inherit: "core" }, { inherit: "all" }] };

		assert.deepEqual(loaded.errors, []);
		assert.deepEqual(
			[...loaded.servers, ...registered.servers.map(({ entry }) => entry)].map((entry) => entry.environment),
			[both, both, both],
		);
		const seen = await serverSees(undefined, NAMES, loaded.environment);
		assert.equal(seen.MCP_POLICY_TEST_ORDINARY, null);
		assert.notEqual(seen.PATH, null);
	});

	test("a policy of the wrong shape names its file and key, and keeps local servers from starting", async () => {
		const agentDir = join(dir, "agent");
		const project = join(dir, "project");
		writeConfig(join(agentDir, "mcp.json"), {
			environmentPolicy: { inherit: "core" },
			mcpServers: { global: { command: "global-server" } },
		});
		writeConfig(join(project, ".atomic", "mcp.json"), { environmentPolicy: { inherit: "some" } });

		const loaded = loadMcpConfig({ agentDir, cwd: project, projectTrusted: true });

		assert.equal(loaded.errors.length, 1);
		assert.equal(
			loaded.errors[0],
			`${join(project, ".atomic", "mcp.json")}: environmentPolicy.inherit must be "all", "core" or "none"; local servers don't start until it is fixed`,
		);
		await assert.rejects(
			serverSees(undefined, NAMES, loaded.environment),
			/MCP server "probe" was not started: .*environmentPolicy\.inherit/,
		);
	});

	test("a global policy still applies when the global file's server list is invalid", async () => {
		const agentDir = join(dir, "agent");
		const project = join(dir, "project");
		writeConfig(join(agentDir, "mcp.json"), {
			environmentPolicy: { inherit: "core" },
			mcpServers: ["not", "an object"],
		});
		writeConfig(join(project, ".atomic", "mcp.json"), { mcpServers: { local: { command: "local-server" } } });

		const loaded = loadMcpConfig({ agentDir, cwd: project, projectTrusted: true });

		assert.deepEqual(loaded.errors, [
			`${join(agentDir, "mcp.json")}: expected an object with an "mcpServers" object`,
		]);
		assert.deepEqual(
			loaded.servers.map((entry) => [entry.name, entry.environment]),
			[["local", { policies: [{ inherit: "core" }] }]],
		);
		const seen = await serverSees(undefined, NAMES, loaded.environment);
		assert.equal(seen.MCP_POLICY_TEST_ORDINARY, null);
	});

	test("a file Atomic can't read or parse keeps local servers from starting, since its policy is unknown", async () => {
		const agentDir = join(dir, "agent");
		const project = join(dir, "project");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "mcp.json"), '{ "environmentPolicy": { "inherit": "core" }, ');
		writeConfig(join(project, ".atomic", "mcp.json"), { mcpServers: { local: { command: "local-server" } } });

		const loaded = loadMcpConfig({ agentDir, cwd: project, projectTrusted: true });

		assert.deepEqual(loaded.errors, [
			`${join(agentDir, "mcp.json")}: failed to read or parse MCP configuration; local servers don't start until it is fixed`,
		]);
		assert.deepEqual(
			loaded.servers.map((entry) => [entry.name, entry.environment]),
			[["local", { error: `${join(agentDir, "mcp.json")}: failed to read or parse MCP configuration` }]],
		);
		await assert.rejects(
			serverSees(undefined, NAMES, loaded.environment),
			/MCP server "probe" was not started: .*failed to read or parse MCP configuration/,
		);
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a global file Atomic can't look up keeps local servers from starting, while a missing one doesn't",
		async () => {
			const agentDir = join(dir, "agent");
			const project = join(dir, "project");
			writeConfig(join(agentDir, "mcp.json"), { environmentPolicy: { inherit: "core" } });
			writeConfig(join(project, ".atomic", "mcp.json"), { mcpServers: { local: { command: "local-server" } } });
			const options = { agentDir, cwd: project, projectTrusted: true };
			const missing = { ...options, agentDir: join(dir, "no-agent-dir") };

			chmodSync(agentDir, 0o000);
			let loaded: Awaited<ReturnType<typeof loadMcpConfigAsync>>[];
			try {
				loaded = [loadMcpConfig(options), await loadMcpConfigAsync(options)];
			} finally {
				chmodSync(agentDir, 0o700);
			}

			const error = `${join(agentDir, "mcp.json")}: failed to read or parse MCP configuration`;
			for (const each of loaded) {
				assert.deepEqual(each.errors, [`${error}; local servers don't start until it is fixed`]);
				assert.deepEqual(each.environment, { error });
				assert.deepEqual(
					each.servers.map((entry) => [entry.name, entry.environment]),
					[["local", { error }]],
				);
			}
			for (const each of [loadMcpConfig(missing), await loadMcpConfigAsync(missing)]) {
				assert.deepEqual(each.errors, []);
				assert.equal(each.environment, undefined);
			}
		},
	);
});
