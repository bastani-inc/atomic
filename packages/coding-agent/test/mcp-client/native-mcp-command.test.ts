import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelRuntime } from "../../src/core/model-runtime.js";
import { ProjectTrustStore } from "../../src/core/trust-manager.ts";
import { runMcpCommand } from "../../src/extensions/mcp/cli.ts";
import { startOAuthMcpServer } from "./native-oauth-server.js";

const FIXTURE = resolve(import.meta.dirname, "./fixtures/stdio-server.mjs");

describe("pi mcp", () => {
	const dirs: string[] = [];

	afterEach(() => {
		while (dirs.length > 0) rmSync(dirs.pop() ?? "", { recursive: true, force: true });
	});

	async function run(
		args: string[],
		servers: Record<string, unknown> | undefined,
		dir?: string,
		providerToken?: (provider: string) => Promise<string | undefined>,
	) {
		const agentDir = dir ?? mkdtempSync(join(tmpdir(), "pi-mcp-command-"));
		if (!dir) dirs.push(agentDir);
		if (servers) writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: servers }));
		const output: string[] = [];
		const exitCode = await runMcpCommand(args, {
			cwd: agentDir,
			agentDir,
			providerToken,
			log: (line) => output.push(line),
			error: (line) => output.push(line),
		});
		return { exitCode, output: output.join("\n"), agentDir };
	}

	const readConfig = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

	const servers = {
		fixture: { command: process.execPath, args: [FIXTURE] },
		broken: { command: "pi-test-missing-mcp-server" },
		parked: { command: process.execPath, args: [FIXTURE], enabled: false },
		bad: { args: ["no command"] },
	};

	it("lists servers with their state, tools, and errors, and fails while anything is wrong", async () => {
		const { exitCode, output } = await run(["list"], servers);
		expect(exitCode).toBe(1);
		expect(output).toContain("fixture: connected, 1 tool (codemode, global)\n");
		expect(output).toContain("  tools: echo");
		// A program found nowhere fails to start on every platform; Windows no longer hands it to cmd.exe to look for.
		expect(output).toContain(
			"broken: failed (codemode, global)\n  pi-test-missing-mcp-server\n  spawn pi-test-missing-mcp-server ENOENT",
		);
		expect(output).toContain("parked: disabled (codemode, global)");
		expect(output).toContain("config error: ");
		expect(output).toContain('server "bad" needs either "command"');

		const ok = await run(["list"], { fixture: servers.fixture });
		expect(ok.exitCode).toBe(0);
	});

	it("prints JSON for scripts", async () => {
		const { exitCode, output } = await run(["list", "--json"], { fixture: servers.fixture, parked: servers.parked });
		expect(exitCode).toBe(0);
		const parsed = JSON.parse(output) as { servers: { name: string; state: string; tools: string[] }[] };
		expect(parsed.servers.map(({ name, state, tools }) => ({ name, state, tools }))).toEqual([
			{ name: "fixture", state: "connected", tools: ["echo"] },
			{ name: "parked", state: "disabled", tools: [] },
		]);
	});

	it("exits 2 for an unknown command, and lists examples and exit codes in --help", async () => {
		const unknown = await run(["frobnicate"], servers);
		expect(unknown.exitCode).toBe(2);
		expect(unknown.output).toContain('Unknown mcp command "frobnicate".');

		const help = await run(["--help"], undefined);
		expect(help.exitCode).toBe(0);
		expect(help.output).toContain("Examples:");
		expect(help.output).toContain("  atomic mcp login docs");
		expect(help.output).toContain("  2  The command, an option, or an argument was invalid or missing.");
	});

	it("checks --timeout before looking up the server, and exits 2 for --local that doesn't match the server", async () => {
		for (const name of ["missing", "fixture"]) {
			const result = await run(["login", name, "--timeout", "nope"], servers);
			expect(result.exitCode, name).toBe(2);
			expect(result.output, name).toBe("--timeout must be a positive number of seconds.");
		}
		const zero = await run(["login", "fixture", "--timeout", "0"], servers);
		expect(zero).toMatchObject({ exitCode: 2, output: "--timeout must be a positive number of seconds." });
		const globalWithLocal = await run(["remove", "fixture", "--local"], servers);
		expect(globalWithLocal.exitCode).toBe(2);
		expect(globalWithLocal.output).toContain("omit --local");
	});

	it("rejects unknown servers and servers without OAuth for login and logout", async () => {
		expect(await run(["login", "nope"], servers)).toMatchObject({
			exitCode: 1,
			output: 'No MCP server named "nope". Configured: fixture, broken, parked.',
		});
		expect(await run(["logout", "fixture"], servers)).toMatchObject({
			exitCode: 1,
			output: 'MCP server "fixture" does not use OAuth. Only HTTP servers without an Authorization header do.',
		});
		expect((await run(["frobnicate"], servers)).exitCode).toBe(2);
	});

	it("suggests a configured server for a mistyped name", async () => {
		expect((await run(["login", "fixtures"], servers)).output).toBe(
			'No MCP server named "fixtures". Did you mean "fixture"? Configured: fixture, broken, parked.',
		);
	});

	it("sends the token of the provider named by auth.provider (pi 4d72d05b)", async () => {
		const server = await startOAuthMcpServer();
		try {
			const radius = { radius: { url: server.url, auth: { provider: "radius" } } };
			const token = server.issueAccessToken();
			const requested: string[] = [];
			const signedIn = await run(["list"], radius, undefined, async (provider) => {
				requested.push(provider);
				return token;
			});
			assert.equal(signedIn.exitCode, 0);
			assert.ok(signedIn.output.includes("radius: connected, 1 tool"));
			assert.ok(requested.includes("radius"));

			// Without the provider's credentials the hint names the provider's /login, not `atomic mcp login`.
			const signedOut = await run(["list"], radius, undefined, async () => undefined);
			assert.equal(signedOut.exitCode, 1);
			assert.ok(signedOut.output.includes("radius: needs sign-in (codemode, global)"));
			assert.ok(signedOut.output.includes("  sign in with: /login radius in atomic"));

			for (const command of ["login", "logout"]) {
				const result = await run([command, "radius"], radius);
				assert.equal(result.exitCode, 1);
				assert.equal(
					result.output,
					`MCP server "radius" uses the credentials of provider "radius". Run "atomic auth ${command} radius".`,
				);
			}
		} finally {
			await server.close();
		}
	});

	it("reads the provider token from the agent directory's credentials when none is injected", async () => {
		const server = await startOAuthMcpServer();
		try {
			const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-command-"));
			dirs.push(agentDir);
			writeFileSync(
				join(agentDir, "auth.json"),
				JSON.stringify({ anthropic: { type: "api_key", key: server.issueAccessToken() } }),
			);
			const issues = { issues: { url: server.url, auth: { provider: "anthropic" } } };

			const result = await run(["list"], issues, agentDir);

			assert.equal(result.exitCode, 0);
			assert.ok(result.output.includes("issues: connected, 1 tool"));
		} finally {
			await server.close();
		}
	});

	it("creates the model runtime once, on the first provider token request, for the agent directory", async () => {
		const server = await startOAuthMcpServer();
		const create = vi.spyOn(ModelRuntime, "create");
		try {
			const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-command-"));
			dirs.push(agentDir);
			const provider = { url: server.url, auth: { provider: "anthropic" } };

			await run(["list"], { fixture: { command: process.execPath, args: [FIXTURE] } }, agentDir);
			assert.equal(create.mock.calls.length, 0);

			await run(["list"], { first: provider, second: provider }, agentDir);
			assert.equal(create.mock.calls.length, 1);
			assert.deepEqual(create.mock.calls[0], [
				{
					authPath: join(agentDir, "auth.json"),
					modelsPath: join(agentDir, "models.json"),
					refreshOnCreate: false,
				},
			]);
		} finally {
			create.mockRestore();
			await server.close();
		}
	});

	it("logs why the provider credentials could not be read and then needs sign-in", async () => {
		const server = await startOAuthMcpServer();
		const create = ModelRuntime.create.bind(ModelRuntime);
		const spy = vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
			const runtime = await create(options);
			vi.spyOn(runtime, "getAuth").mockImplementation(async () => {
				throw new Error("refresh failed");
			});
			return runtime;
		});
		try {
			const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-command-"));
			dirs.push(agentDir);

			const result = await run(["list"], { issues: { url: server.url, auth: { provider: "anthropic" } } }, agentDir);

			assert.equal(result.exitCode, 1);
			assert.ok(result.output.includes("  sign in with: /login anthropic in atomic"));
			assert.ok(
				readFileSync(join(agentDir, "mcp.log"), "utf8").includes(
					"[anthropic] warning Could not read the anthropic credentials: refresh failed",
				),
			);
		} finally {
			spy.mockRestore();
			await server.close();
		}
	});

	it("needs sign-in without a warning when the provider has no stored credentials", async () => {
		const server = await startOAuthMcpServer();
		try {
			const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-command-"));
			dirs.push(agentDir);

			const result = await run(["list"], { issues: { url: server.url, auth: { provider: "anthropic" } } }, agentDir);

			assert.equal(result.exitCode, 1);
			assert.ok(result.output.includes("issues: needs sign-in (codemode, global)"));
			assert.ok(result.output.includes("  sign in with: /login anthropic in atomic"));
			const logPath = join(agentDir, "mcp.log");
			assert.ok(!(existsSync(logPath) ? readFileSync(logPath, "utf8") : "").includes("Could not read"));
		} finally {
			await server.close();
		}
	});

	it("points a server that uses OAuth to mcp login when it needs sign-in", async () => {
		const server = await startOAuthMcpServer();
		try {
			const result = await run(["list"], { issues: { url: server.url } });

			assert.equal(result.exitCode, 1);
			assert.ok(result.output.includes("issues: needs sign-in (codemode, global)"));
			assert.ok(result.output.includes("  sign in with: atomic mcp login issues"));
		} finally {
			await server.close();
		}
	});

	it("reports options as typed, and exits 2 for an unknown option", async () => {
		expect((await run(["list", "-l"], servers)).output).toContain("Unknown option -l.");
		for (const [option, args] of [
			["--bogus", ["login", "fixture", "--bogus"]],
			["--bogus", ["logout", "fixture", "--bogus"]],
			["--bogus", ["remove", "fixture", "--bogus"]],
			["--constructor", ["remove", "fixture", "--constructor", "value"]],
			["--toString", ["list", "--toString", "value"]],
		] as const) {
			const result = await run([...args], servers);
			expect(result.exitCode, args.join(" ")).toBe(2);
			expect(result.output, args.join(" ")).toContain(`Unknown option ${option}.`);
			expect(readConfig(join(result.agentDir, "mcp.json")), args.join(" ")).toEqual({ mcpServers: servers });
		}
	});

	it("restricts login and logout to project servers with --local", async () => {
		const { agentDir } = await run(["add", "-l", "local", "--", "node", "server.js"], servers);
		new ProjectTrustStore(agentDir).set(agentDir, true);

		expect(await run(["logout", "-l", "local"], undefined, agentDir)).toMatchObject({
			exitCode: 1,
			output: 'MCP server "local" does not use OAuth. Only HTTP servers without an Authorization header do.',
		});
		expect(await run(["login", "-l", "fixture"], undefined, agentDir)).toMatchObject({
			exitCode: 2,
			output: `MCP server "fixture" is defined in ${join(agentDir, "mcp.json")}, not in the project; omit --local.`,
		});
	});

	it("adds stdio servers and passes options after the command through", async () => {
		const added = await run(
			["add", "--env", "A=1", "--env", "B=x=y", "files", "--", "npx", "-y", "server", "--root", "."],
			undefined,
		);
		expect(added.exitCode).toBe(0);
		expect(added.output).toContain('Added global MCP server "files"');
		expect(readConfig(join(added.agentDir, "mcp.json"))).toEqual({
			mcpServers: {
				files: { command: "npx", args: ["-y", "server", "--root", "."], env: { A: "1", B: "x=y" } },
			},
		});

		// Without `--`, options after the command belong to the command too.
		const replaced = await run(["add", "files", "node", "server.js", "--port", "1"], undefined, added.agentDir);
		expect(replaced.output).toContain('Replaced global MCP server "files"');
		expect(readConfig(join(added.agentDir, "mcp.json"))).toEqual({
			mcpServers: { files: { command: "node", args: ["server.js", "--port", "1"] } },
		});
	});

	it("adds HTTP servers and keeps other content of the file", async () => {
		const { exitCode, output, agentDir } = await run(
			[
				"add",
				"docs",
				"--url",
				"https://example.com/mcp",
				"--bearer-token-env-var",
				"DOCS_TOKEN",
				"--header",
				"X-Team=core",
				"--exposure",
				"direct",
				"--description",
				"Product docs",
			],
			{ fixture: servers.fixture },
		);
		expect(exitCode).toBe(0);
		expect(output).not.toContain("mcp login");
		expect(readConfig(join(agentDir, "mcp.json"))).toEqual({
			mcpServers: {
				fixture: servers.fixture,
				docs: {
					url: "https://example.com/mcp",
					// biome-ignore lint/suspicious/noTemplateCurlyInString: literal config value reference
					headers: { "X-Team": "core", Authorization: "Bearer ${DOCS_TOKEN}" },
					exposure: "direct",
					description: "Product docs",
				},
			},
		});

		const oauth = await run(
			[
				"add",
				"sentry",
				"--url",
				"https://mcp.sentry.dev/mcp",
				"--oauth-client-id",
				"pi",
				"--oauth-client-name",
				"Claude Code",
			],
			undefined,
			agentDir,
		);
		expect(oauth.output).toContain("If it requires sign-in: atomic mcp login sentry");
		expect(readConfig(join(agentDir, "mcp.json")).mcpServers).toMatchObject({
			sentry: { url: "https://mcp.sentry.dev/mcp", oauth: { clientId: "pi", clientName: "Claude Code" } },
		});
	});

	it("rejects invalid add invocations without writing", async () => {
		const cases = [
			["add", "x"],
			["add", "x", "--url", "https://example.com", "--", "cmd"],
			["add", "bad name", "--", "cmd"],
			["add", "x", "--url", "ftp://example.com"],
			["add", "x", "--env", "A=1", "--url", "https://example.com"],
			["add", "x", "--header", "A=1", "--", "cmd"],
			["add", "x", "--env", "NOVALUE", "--", "cmd"],
			["add", "x", "--exposure", "loud", "--", "cmd"],
		];
		for (const args of cases) {
			const result = await run(args, undefined);
			expect(result.exitCode, args.join(" ")).toBe(2);
			expect(existsSync(join(result.agentDir, "mcp.json"))).toBe(false);
		}
	});

	it("adds and removes project servers", async () => {
		const added = await run(["add", "-l", "local", "--", "node", "server.js"], undefined);
		expect(added.output).toContain("The project is not trusted");
		const projectConfig = join(added.agentDir, ".atomic", "mcp.json");
		expect(readConfig(projectConfig)).toEqual({ mcpServers: { local: { command: "node", args: ["server.js"] } } });

		const wrongScope = await run(["remove", "local"], undefined, added.agentDir);
		expect(wrongScope.exitCode).toBe(2);
		expect(wrongScope.output).toContain(`It is defined in ${projectConfig}; use --local.`);

		const removed = await run(["remove", "local", "--local"], undefined, added.agentDir);
		expect(removed.exitCode).toBe(0);
		expect(removed.output).toContain('Removed project MCP server "local"');
		expect(readConfig(projectConfig)).toEqual({ mcpServers: {} });
	});

	it("removes global servers", async () => {
		const { exitCode, agentDir } = await run(["remove", "broken"], servers);
		expect(exitCode).toBe(0);
		expect(Object.keys(readConfig(join(agentDir, "mcp.json")).mcpServers as object)).toEqual([
			"fixture",
			"parked",
			"bad",
		]);
		const missing = await run(["remove", "broken"], undefined, agentDir);
		expect(missing).toMatchObject({ exitCode: 1 });
		expect(missing.output).toContain('No global MCP server named "broken"');
	});
});
