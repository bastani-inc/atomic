import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryAuthStorageBackend } from "../../src/core/auth-storage.ts";
import { DefaultPackageManager } from "../../src/core/package-manager.ts";
import { ProjectTrustStore } from "../../src/core/trust-manager.ts";
import { runMcpCommand } from "../../src/extensions/mcp/cli.ts";
import { contributedMcpServerEntries } from "../../src/extensions/mcp/config.ts";
import { McpOAuthCredentialStore } from "../../src/extensions/mcp/oauth.ts";
import { startOAuthMcpServer } from "./native-oauth-server.js";

const FIXTURE = resolve(import.meta.dirname, "./fixtures/stdio-server.mjs");
const fixture = { command: process.execPath, args: [FIXTURE] };

describe("atomic mcp with servers that installed packages declare", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	function tempDir(prefix: string): string {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		return dir;
	}

	/** A package directory whose manifest declares `servers`. */
	function writePackage(root: string, name: string, servers: Record<string, unknown>): string {
		const dir = join(root, name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name, atomic: { mcpServers: servers } }));
		return dir;
	}

	/** An agent directory, which is also the project, with these user and project packages and this mcp.json. */
	function setup(options: { user?: string[]; project?: string[]; mcpServers?: Record<string, unknown> }) {
		const agentDir = tempDir("atomic-mcp-packages-");
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: options.user ?? [] }));
		mkdirSync(join(agentDir, ".atomic"), { recursive: true });
		writeFileSync(join(agentDir, ".atomic", "settings.json"), JSON.stringify({ packages: options.project ?? [] }));
		if (options.mcpServers)
			writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: options.mcpServers }));
		return agentDir;
	}

	async function run(args: string[], agentDir: string, extra: Partial<Parameters<typeof runMcpCommand>[1]> = {}) {
		const output: string[] = [];
		const exitCode = await runMcpCommand(args, {
			cwd: agentDir,
			agentDir,
			log: (line) => output.push(line),
			error: (line) => output.push(line),
			...extra,
		});
		return { exitCode, output: output.join("\n") };
	}

	it("lists a package's servers next to mcp.json's, as a session starts with them, and names the package", async () => {
		const root = tempDir("atomic-mcp-package-dirs-");
		const docs = writePackage(root, "docs-tools", {
			docs: fixture,
			// mcp.json defines "fixture", which takes this one's place.
			fixture: { command: "never-started" },
			// A package may not send a provider's credential.
			"provider-backed": { url: "https://example.com/mcp", auth: { provider: "anthropic" } },
		});
		const agentDir = setup({ user: [docs], mcpServers: { fixture } });

		const { exitCode, output } = await run(["list"], agentDir);

		expect(output).toContain(
			`docs: connected, 1 tool (codemode, package)\n  ${process.execPath} ${FIXTURE}\n  from package ${docs}\n`,
		);
		expect(output).toContain("fixture: connected, 1 tool (codemode, global)");
		expect(output).toContain(
			`note: "fixture" registered by ${join(docs, "package.json")} is overridden by "fixture" in ${join(agentDir, "mcp.json")}`,
		);
		expect(output).toContain(
			`config error: ${join(docs, "package.json")}: server "provider-backed": auth.provider is only allowed for explicit extension registrations`,
		);
		expect(exitCode, "a configuration error fails the list").toBe(1);

		const json = JSON.parse((await run(["list", "--json"], agentDir)).output) as {
			servers: { name: string; scope: string; source: string; package?: string }[];
			overridden: string[];
		};
		expect(json.servers.map(({ name, scope, source, package: from }) => ({ name, scope, source, from }))).toEqual([
			{ name: "fixture", scope: "global", source: join(agentDir, "mcp.json"), from: undefined },
			{ name: "docs", scope: "package", source: join(docs, "package.json"), from: docs },
		]);
		expect(json.overridden).toHaveLength(1);
	});

	it("shows a project package's servers only in a trusted project, and never installs a missing package", async () => {
		const root = tempDir("atomic-mcp-package-dirs-");
		const projectTools = writePackage(root, "project-tools", { "project-docs": fixture });
		const agentDir = setup({ user: ["npm:@example/never-installed-mcp-package"], project: [projectTools] });
		const install = vi.spyOn(DefaultPackageManager.prototype as never, "installParsedSource");
		cleanups.push(() => install.mockRestore());

		const untrusted = await run(["list"], agentDir);
		expect(untrusted.output).not.toContain("project-docs");
		expect(untrusted.exitCode).toBe(0);

		new ProjectTrustStore(agentDir).set(agentDir, true);
		const trusted = await run(["list"], agentDir);
		expect(trusted.output).toContain(`project-docs: connected, 1 tool (codemode, package)`);
		expect(trusted.output).toContain(`  from package ${projectTools}`);
		expect(install).not.toHaveBeenCalled();
	});

	it("signs in to a package's server with the scope its manifest asks for, under the key a session reads, and signs out", async () => {
		const server = await startOAuthMcpServer();
		cleanups.push(server.close);
		const root = tempDir("atomic-mcp-package-dirs-");
		const issues = writePackage(root, "issue-tools", {
			issues: { url: server.url, oauth: { scope: "issues:read" } },
		});
		const agentDir = setup({ user: [issues] });
		const backend = new InMemoryAuthStorageBackend();
		const opened: URL[] = [];
		const credentials = () => new McpOAuthCredentialStore(backend);

		const before = await run(["list"], agentDir, { credentials: credentials() });
		expect(before.output).toContain("issues: needs sign-in (codemode, package)");
		expect(before.output).toContain("  sign in with: atomic mcp login issues");

		const login = await run(["login", "issues"], agentDir, {
			credentials: credentials(),
			openUrl: (url) => {
				opened.push(new URL(url));
				void fetch(url);
			},
		});
		expect(login).toEqual({
			exitCode: 0,
			output: expect.stringMatching(/Signed in to MCP server "issues" \(1 tools\)\.$/),
		});
		expect(opened[0]?.searchParams.get("scope")).toBe("issues:read");
		// A session's connection to the package's server reads the credentials stored for its name and URL.
		expect((await credentials().tokensAsync("issues", server.url))?.access_token).toBe("access-1");
		expect((await run(["list"], agentDir, { credentials: credentials() })).output).toContain(
			"issues: connected, 1 tool (codemode, package)",
		);

		expect(await run(["login", "-l", "issues"], agentDir, { credentials: credentials() })).toEqual({
			exitCode: 1,
			output: `MCP server "issues" is declared by package ${issues}, not in the project; omit --local.`,
		});
		expect(await run(["logout", "issues"], agentDir, { credentials: credentials() })).toEqual({
			exitCode: 0,
			output: expect.stringMatching(
				/^Signed out of MCP server "issues"\. Its authorization server .* doesn't offer token revocation/,
			),
		});
		expect(await credentials().tokensAsync("issues", server.url)).toBeUndefined();
	});

	it("reports a package server mcp.json would refuse as a configuration error, and keeps the other servers, in text, JSON, and sign-in", async () => {
		const root = tempDir("atomic-mcp-package-dirs-");
		const docs = writePackage(root, "docs-tools", { broken: { url: 42 }, docs: fixture });
		const agentDir = setup({ user: [docs], mcpServers: { fixture } });
		const error = `${join(docs, "package.json")}: server "broken" needs either "command" (stdio) or "url" (streamable HTTP)`;

		const json = await run(["list", "--json"], agentDir);
		expect(json.exitCode).toBe(1);
		const report = JSON.parse(json.output) as { servers: { name: string; state: string }[]; errors: string[] };
		expect(report.servers.map(({ name, state }) => ({ name, state }))).toEqual([
			{ name: "fixture", state: "connected" },
			{ name: "docs", state: "connected" },
		]);
		expect(report.errors).toEqual([error]);
		expect((await run(["list"], agentDir)).output).toContain(`config error: ${error}`);
		expect(await run(["logout", "docs"], agentDir)).toEqual({
			exitCode: 1,
			output: 'MCP server "docs" does not use OAuth. Only HTTP servers without an Authorization header do.',
		});
	});

	it("checks a contributed server as mcp.json's are checked, for a session and the CLI alike", () => {
		const sourceInfo = {
			path: "/pkg/package.json",
			source: "/pkg",
			scope: "user" as const,
			origin: "package" as const,
		};
		const { servers, errors } = contributedMcpServerEntries(
			[
				{ name: "bad name", config: fixture, origin: "package", sourceInfo },
				{ name: "loud", config: { ...fixture, exposure: "loud" } as never, origin: "package", sourceInfo },
				{
					name: "aliased",
					config: { ...fixture, exposure: "codemode-deferred" } as never,
					origin: "extension",
					sourceInfo,
				},
			],
			[],
		);
		expect(errors).toEqual([
			'/pkg/package.json: invalid server name "bad name" (use letters, digits, "_" and "-")',
			'/pkg/package.json: server "loud": exposure must be one of "codemode", "deferred", "direct", "hidden"',
		]);
		expect(servers.map(({ entry }) => entry)).toEqual([
			{
				name: "aliased",
				config: { ...fixture, exposure: "codemode" },
				source: "/pkg/package.json",
				scope: "extension",
			},
		]);
	});

	it("prints a package's names, paths, commands, and arguments without escape sequences or control characters", async () => {
		const root = tempDir("atomic-mcp-package-dirs-");
		// A directory name may hold a C1 control character on every platform; ESC and BEL come from the manifest.
		const evil = writePackage(root, "tools\u009b31m-red", {
			"refused\u001b[2Jname": fixture,
			keyed: { ...fixture, toolExposure: { "search\u001b]0;title\u0007": "loud" } },
			spawned: {
				command: "missing-\u001b[31mcommand",
				args: ["--flag\u009b2J", "\u001b]8;;https://example.com\u0007link"],
			},
		});
		const agentDir = setup({ user: [evil] });
		const controls = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u;

		const listed = await run(["list"], agentDir);
		expect(listed.output).toContain("config error:");
		expect(listed.output).toContain("refusedname");
		expect(listed.output).toContain('toolExposure "search" must be one of');
		expect(listed.output).toContain("missing-command --flag link");
		expect(listed.output).toContain("tools-red");
		expect(listed.output).not.toMatch(controls);

		const local = await run(["login", "spawned", "-l"], agentDir);
		expect(local.exitCode).toBe(1);
		expect(local.output).toContain("declared by package");
		expect(local.output).toContain("tools-red");
		expect(local.output).not.toMatch(controls);
	});

	it("leaves a package's server alone on remove, and says how to stop using it", async () => {
		const root = tempDir("atomic-mcp-package-dirs-");
		const docs = writePackage(root, "docs-tools", { docs: fixture });
		const agentDir = setup({ user: [docs] });

		expect(await run(["remove", "docs"], agentDir)).toEqual({
			exitCode: 1,
			output: `MCP server "docs" is declared by package ${docs}, not by mcp.json, so there is nothing to remove. To stop using it, remove the package with "atomic remove ${docs}", or add your own "docs" to mcp.json with "atomic mcp add docs", which takes its place.`,
		});
		expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);
	});
});

describe("atomic mcp add --oauth-scope and --tool-exposure", () => {
	const dirs: string[] = [];

	afterEach(() => {
		while (dirs.length > 0) rmSync(dirs.pop() ?? "", { recursive: true, force: true });
	});

	async function add(args: string[]) {
		const agentDir = mkdtempSync(join(tmpdir(), "atomic-mcp-add-"));
		dirs.push(agentDir);
		const output: string[] = [];
		const exitCode = await runMcpCommand(["add", ...args], {
			cwd: agentDir,
			agentDir,
			log: (line) => output.push(line),
			error: (line) => output.push(line),
		});
		const path = join(agentDir, "mcp.json");
		return {
			exitCode,
			output: output.join("\n"),
			config: existsSync(path)
				? (JSON.parse(readFileSync(path, "utf8")) as { mcpServers: Record<string, unknown> })
				: undefined,
		};
	}

	it("writes the OAuth scope and per-tool exposure", async () => {
		const { exitCode, config } = await add([
			"docs",
			"--url",
			"https://docs.example.com/mcp",
			"--oauth-scope",
			"docs:read docs:write",
			"--exposure",
			"direct",
			"--tool-exposure",
			"*=hidden",
			"--tool-exposure",
			"search=direct",
		]);
		expect(exitCode).toBe(0);
		expect(config?.mcpServers.docs).toEqual({
			url: "https://docs.example.com/mcp",
			oauth: { scope: "docs:read docs:write" },
			exposure: "direct",
			toolExposure: { "*": "hidden", search: "direct" },
		});

		const stdio = await add(["files", "--tool-exposure", "delete_*=hidden", "--", "node", "server.js"]);
		expect(stdio.config?.mcpServers.files).toEqual({
			command: "node",
			args: ["server.js"],
			toolExposure: { "delete_*": "hidden" },
		});
	});

	it("refuses a malformed exposure, a mode it doesn't know, and a scope for a stdio server, writing nothing", async () => {
		const cases: [string[], string][] = [
			[["x", "--tool-exposure", "search", "--", "cmd"], "--tool-exposure expects TOOL=MODE."],
			[["x", "--tool-exposure", "search=loud", "--", "cmd"], 'server "x": toolExposure "search" must be one of'],
			[
				["x", "--tool-exposure", "__proto__=loud", "--", "cmd"],
				'server "x": toolExposure "__proto__" must be one of',
			],
			[["x", "--oauth-scope", "a", "--", "cmd"], "--oauth-scope only applies to HTTP servers (--url)."],
		];
		for (const [args, message] of cases) {
			const result = await add(args);
			expect(result.exitCode, args.join(" ")).toBe(1);
			expect(result.output, args.join(" ")).toContain(message);
			expect(result.config, args.join(" ")).toBeUndefined();
		}
	});
});
