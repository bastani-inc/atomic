import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import type { AgentSession } from "../src/core/agent-session.js";
import { noteAtomicCredentialVariable } from "../src/core/atomic-credential-variables.ts";
import { InMemoryAuthStorageBackend } from "../src/core/auth-storage.ts";
import { applyShellEnvironmentPolicy, withoutAtomicCredentials } from "../src/core/shell-environment-policy.ts";
import { adapterOpenContext } from "../src/core/storage/provider.ts";
import { createMcpExtension } from "../src/extensions/mcp/index.ts";
import { McpOAuthCredentialStore } from "../src/extensions/mcp/oauth.ts";
import { createDefaultTransport, McpServerConnection } from "../src/extensions/mcp/runtime.ts";
import { createTestUiContext } from "./mcp-client/native-test-ui.js";
import { createHarness, type Harness } from "./suite/harness.js";

describe("shell environment policy, as Codex builds it", () => {
	const inherited = {
		PATH: "/usr/bin",
		HOME: "/home/me",
		TmpDir: "/tmp/custom",
		OPENAI_API_KEY: "sk-1",
		GH_TOKEN: "gh-1",
		my_secret: "s-1",
		MONKEY: "banana",
		EDITOR: "vim",
		AWS_REGION: "us-east-1",
		AWS_PROFILE: "dev",
	};

	test("without a policy a command keeps every variable", () => {
		assert.deepEqual(applyShellEnvironmentPolicy(inherited, undefined, "linux"), inherited);
		assert.deepEqual(applyShellEnvironmentPolicy(inherited, {}, "linux"), inherited);
	});

	test('inherit "core" keeps the platform\'s core variables, ignoring case, and "none" keeps nothing', () => {
		assert.deepEqual(applyShellEnvironmentPolicy(inherited, { inherit: "core" }, "linux"), {
			PATH: "/usr/bin",
			HOME: "/home/me",
			TmpDir: "/tmp/custom",
		});
		assert.deepEqual(
			applyShellEnvironmentPolicy(
				{ Path: "C:\\Windows", SystemRoot: "C:\\Windows", AppData: "C:\\a", OPENAI_API_KEY: "sk-1" },
				{ inherit: "core" },
				"win32",
			),
			{ Path: "C:\\Windows", SystemRoot: "C:\\Windows", AppData: "C:\\a", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
		);
		assert.deepEqual(applyShellEnvironmentPolicy(inherited, { inherit: "none" }, "linux"), {});
	});

	test("turning the default excludes on drops every name with KEY, SECRET or TOKEN, ignoring case", () => {
		assert.deepEqual(applyShellEnvironmentPolicy(inherited, { ignoreDefaultExcludes: false }, "linux"), {
			PATH: "/usr/bin",
			HOME: "/home/me",
			TmpDir: "/tmp/custom",
			EDITOR: "vim",
			AWS_REGION: "us-east-1",
			AWS_PROFILE: "dev",
		});
	});

	test("exclude drops by pattern, set comes after it, and includeOnly keeps only its matches", () => {
		assert.deepEqual(
			applyShellEnvironmentPolicy(
				inherited,
				{
					exclude: ["aws_*", "?DITOR"],
					set: { AWS_REGION: "eu-west-1", CI: "1" },
					includeOnly: ["PATH", "AWS_*", "c?"],
				},
				"linux",
			),
			{ PATH: "/usr/bin", AWS_REGION: "eu-west-1", CI: "1" },
		);
	});

	test("set replaces a variable of another case on Windows only", () => {
		assert.deepEqual(applyShellEnvironmentPolicy({ GH_HOST: "stale" }, { set: { gh_host: "trusted" } }, "win32"), {
			gh_host: "trusted",
			PATHEXT: ".COM;.EXE;.BAT;.CMD",
		});
		assert.deepEqual(applyShellEnvironmentPolicy({ GH_HOST: "stale" }, { set: { gh_host: "trusted" } }, "linux"), {
			GH_HOST: "stale",
			gh_host: "trusted",
		});
	});

	test("Atomic's own credentials never pass, inherited or set, and a storage secret variable joins them once read", () => {
		const env = {
			PATH: "/usr/bin",
			ATOMIC_INTERCOM_BROKER_ANNOUNCE_TOKEN: "b-1",
			atomic_snapshots_encryption_key: "k",
		};
		assert.deepEqual(
			applyShellEnvironmentPolicy(
				env,
				{ set: { ANTHROPIC_IDENTITY_TOKEN_FILE: "/t", SHELL_ENV_TEST_DB_PASSWORD: "p" } },
				"linux",
			),
			{ PATH: "/usr/bin", SHELL_ENV_TEST_DB_PASSWORD: "p" },
		);
		noteAtomicCredentialVariable("SHELL_ENV_TEST_DB_PASSWORD");
		assert.deepEqual(withoutAtomicCredentials({ PATH: "/usr/bin", SHELL_ENV_TEST_DB_PASSWORD: "p" }, "linux"), {
			PATH: "/usr/bin",
		});
	});
});

describe("credentials Atomic is configured to read from the environment", () => {
	test("an MCP server's OAuth client secret variable never reaches commands, named however the user likes", () => {
		const connection = new McpServerConnection({
			entry: {
				name: "oauth-server",
				source: "test",
				config: {
					url: "http://127.0.0.1:9/mcp",
					oauth: { clientId: "atomic", clientSecret: `$\{SHELL_POLICY_MCP_CLIENT_CRED}` },
				},
			},
			cwd: process.cwd(),
			createTransport: createDefaultTransport,
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			onTools: () => {},
		});

		assert.deepEqual(withoutAtomicCredentials({ PATH: "/usr/bin", SHELL_POLICY_MCP_CLIENT_CRED: "c" }, "linux"), {
			PATH: "/usr/bin",
		});
		void connection.close();
	});

	test("an MCP client secret variable is kept out as soon as mcp.json loads, before any server starts", async () => {
		const extension = createMcpExtension({
			loadConfig: () => ({
				servers: [
					{
						name: "not-started",
						source: "test",
						config: {
							url: "http://127.0.0.1:9/mcp",
							enabled: false,
							oauth: { clientId: "atomic", clientSecret: `$\{SHELL_POLICY_EARLY_MCP_CRED}` },
						},
					},
				],
				errors: [],
			}),
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			createTransport: () => {
				throw new Error("no server starts in this test");
			},
		});
		const started = await createHarness({ initialActiveToolNames: [], extensionFactories: [extension] });
		try {
			await started.session.bindExtensions({ uiContext: createTestUiContext({ notify: () => {} }) });

			assert.deepEqual(withoutAtomicCredentials({ PATH: "/usr/bin", SHELL_POLICY_EARLY_MCP_CRED: "c" }, "linux"), {
				PATH: "/usr/bin",
			});
		} finally {
			await started.session.dispose();
			started.cleanup();
		}
	});

	test("a storage secret variable stays out of commands before the adapter first reads it", () => {
		adapterOpenContext(
			{ kind: "adapter", module: "example-adapter", secrets: { password: { env: "SHELL_POLICY_LIVE_DB_CRED" } } },
			{ agentDir: tmpdir(), domain: "sessions" },
		);

		assert.deepEqual(withoutAtomicCredentials({ PATH: "/usr/bin", SHELL_POLICY_LIVE_DB_CRED: "p" }, "linux"), {
			PATH: "/usr/bin",
		});
	});
});

let sandbox: string;
let harness: Harness | undefined;
let saved: Record<string, string | undefined>;
const PLANTED = {
	SHELL_POLICY_TEST_TOKEN: "planted-token",
	SHELL_POLICY_TEST_PLAIN: "planted-plain",
	ATOMIC_INTERCOM_BROKER_ANNOUNCE_TOKEN: "planted-broker",
};

function bashTool(session: AgentSession) {
	const registered = session.agent.state.tools.find((item) => item.name === "bash");
	assert.ok(registered, "bash must be registered on the session");
	return registered;
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
}

const PROBE = [
	'printf "%s|%s|%s|%s|%s\\n"',
	...[
		"SHELL_POLICY_TEST_TOKEN-unset",
		"SHELL_POLICY_TEST_PLAIN-unset",
		"ATOMIC_INTERCOM_BROKER_ANNOUNCE_TOKEN-unset",
		"FROM_MODEL_SECRET-unset",
		"ATOMIC_SESSION_ID:+session",
	].map((expansion) => `"$\{${expansion}}"`),
].join(" ");

describe.runIf(process.platform === "win32")("a session's PowerShell commands under shellEnvironmentPolicy", () => {
	beforeEach(() => {
		sandbox = realpathSync(mkdtempSync(join(tmpdir(), "shell-environment-policy-")));
		saved = {};
		for (const [name, value] of Object.entries(PLANTED)) {
			saved[name] = process.env[name];
			process.env[name] = value;
		}
	});

	afterEach(async () => {
		await harness?.session.dispose();
		harness?.cleanup();
		harness = undefined;
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(sandbox, { recursive: true, force: true });
	});

	test("! in PowerShell drops names with TOKEN and Atomic's own credentials", async () => {
		harness = await createHarness({
			cwd: sandbox,
			settings: { loadShellStartupFiles: false, shellEnvironmentPolicy: { ignoreDefaultExcludes: false } },
		});

		const result = await harness.session.executeBash(
			"Write-Output ('{0}|{1}|{2}|{3}' -f [string]$env:SHELL_POLICY_TEST_TOKEN, $env:SHELL_POLICY_TEST_PLAIN, [string]$env:ATOMIC_INTERCOM_BROKER_ANNOUNCE_TOKEN, [bool]$env:PATHEXT)",
		);

		assert.equal(result.output.trim(), "|planted-plain||True");
	});
});

describe.runIf(process.platform !== "win32")("a session's commands under shellEnvironmentPolicy", () => {
	beforeEach(() => {
		sandbox = realpathSync(mkdtempSync(join(tmpdir(), "shell-environment-policy-")));
		saved = {};
		for (const [name, value] of Object.entries(PLANTED)) {
			saved[name] = process.env[name];
			process.env[name] = value;
		}
	});

	afterEach(async () => {
		await harness?.session.dispose();
		harness?.cleanup();
		harness = undefined;
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(sandbox, { recursive: true, force: true });
	});

	test("by default a command keeps Atomic's environment but never Atomic's own credentials", async () => {
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: false } });

		const fromTool = await bashTool(harness.session).execute("probe", {
			command: PROBE,
			env: { FROM_MODEL_SECRET: "m-1" },
		});
		const fromUser = await harness.session.executeBash(PROBE);

		assert.equal(text(fromTool), "planted-token|planted-plain|unset|m-1|session\n");
		assert.equal(fromUser.output, "planted-token|planted-plain|unset|unset|session\n");
	});

	for (const pty of [false, true]) {
		test(`with the default excludes on, names with TOKEN or SECRET stay out, the model's env included${pty ? " (PTY)" : ""}`, async () => {
			harness = await createHarness({
				cwd: sandbox,
				settings: { loadShellStartupFiles: false, shellEnvironmentPolicy: { ignoreDefaultExcludes: false } },
			});

			const result = await bashTool(harness.session).execute("probe", {
				command: PROBE,
				env: { FROM_MODEL_SECRET: "m-1" },
				...(pty ? { pty: true } : {}),
			});

			assert.equal(text(result).replaceAll("\r\n", "\n"), "unset|planted-plain|unset|unset|session\n");
		});
	}

	test.runIf(process.platform === "linux")(
		"a variable the policy drops never reaches the shell that launches a command, so the loader never sees it",
		async () => {
			const savedDebug = process.env.LD_DEBUG;
			harness = await createHarness({
				cwd: sandbox,
				settings: { loadShellStartupFiles: false, shellEnvironmentPolicy: { exclude: ["LD_DEBUG"] } },
			});
			try {
				// glibc's loader prints to stderr for every program a process with LD_DEBUG starts.
				process.env.LD_DEBUG = "libs";
				const result = await bashTool(harness.session).execute("probe", { command: `echo "$\{LD_DEBUG-unset}"` });

				assert.equal(text(result), "unset\n");
			} finally {
				if (savedDebug === undefined) delete process.env.LD_DEBUG;
				else process.env.LD_DEBUG = savedDebug;
			}
		},
	);

	test("includeOnly keeps only its matches, and Atomic's session variables still come after it", async () => {
		harness = await createHarness({
			cwd: sandbox,
			settings: {
				loadShellStartupFiles: false,
				shellEnvironmentPolicy: {
					includeOnly: ["PATH", "SHELL_POLICY_TEST_*"],
					set: { SHELL_POLICY_TEST_SET: "s" },
				},
			},
		});

		const result = await harness.session.executeBash(
			`${PROBE}; printf "%s|%s\\n" "\${HOME-unset}" "$SHELL_POLICY_TEST_SET"`,
		);

		assert.equal(result.output, "planted-token|planted-plain|unset|unset|session\nunset|s\n");
	});
});
