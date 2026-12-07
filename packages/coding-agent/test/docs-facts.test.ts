import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
	type CodeFacts,
	checkDocs,
	collectCodeFacts,
	type DocFile,
	type Exceptions,
	type Finding,
	formatFinding,
	headingSlug,
	type SettingFact,
	shellWords,
} from "../scripts/check-docs-facts.ts";

const DOCS = "packages/coding-agent/docs";

function facts(overrides: Partial<CodeFacts> = {}): CodeFacts {
	return {
		settings: new Map<string, SettingFact>(),
		cliFlags: new Set(),
		subcommands: new Set(),
		subcommandActions: new Set(),
		sourceSubcommands: new Set(),
		snapshotFlags: new Map(),
		worktreeSubcommands: new Set(),
		envReads: new Map(),
		envNames: new Set(),
		testEnvVars: new Set(),
		scriptEnvVars: new Set(),
		generatedPaths: new Map(),
		gitignore: [],
		legacyAliased: new Set(),
		exportedConstants: new Set(),
		definedAt: new Map(),
		rpcCommands: new Set(),
		slashCommands: new Set(),
		extensionEvents: new Set(),
		keybindingIds: new Set(),
		npmScripts: new Map([["root", new Set<string>()]]),
		packageDirs: new Map(),
		rootPackage: "root",
		fileExists: () => true,
		...overrides,
	};
}

function setting(defaultValue: unknown, values: string[] = [], extra: Partial<SettingFact> = {}): SettingFact {
	return { defaultValue, values, open: false, hasChildren: false, deprecated: false, ...extra };
}

function only(findings: readonly Finding[], kind: string): string[] {
	return findings.filter((finding) => finding.check === kind).map((finding) => `${finding.line}: ${finding.message}`);
}

function at(findings: readonly Finding[], kind: string): string[] {
	return findings.filter((finding) => finding.check === kind).map((finding) => `${finding.file}:${finding.line}`);
}

describe("docs facts check", () => {
	describe("anchors", () => {
		const target: DocFile = {
			path: `${DOCS}/settings.md`,
			text: '# Settings\n\n## What\'s next\n\n## Retry settings {#retry}\n\n## a / b\n\n<div id="legacy-anchor"></div>\n',
		};

		it("accepts a heading slug in either form, a {#id} and an id attribute", () => {
			const page: DocFile = {
				path: `${DOCS}/guide.md`,
				text: "See [next](/settings#whats-next), [retry](/settings#retry), [ab](/settings#a--b), and [old](/settings#legacy-anchor).\n",
			};
			assert.deepEqual(only(checkDocs(facts(), [target, page]), "anchor"), []);
		});

		it("reports a fragment that matches no heading on the target page", () => {
			const page: DocFile = { path: `${DOCS}/guide.md`, text: "Intro.\n\nSee [retry](/settings#retries).\n" };
			assert.deepEqual(only(checkDocs(facts(), [target, page]), "anchor"), [
				"3: #retries doesn't match a heading or id on /settings. Link to an existing heading, or add {#retries} to the heading you mean.",
			]);
		});

		it("slugs headings the way the docs site does", () => {
			assert.equal(headingSlug("What's `next`?"), "whats-next");
			assert.equal(headingSlug("Use [Atomic](/index) with Git"), "use-atomic-with-git");
		});
	});

	describe("settings tables", () => {
		const codeFacts = facts({
			settings: new Map([
				["retry.maxRetries", setting(3)],
				["transport", setting("auto", ["auto", "sse", "websocket"])],
				["theme", setting(undefined)],
			]),
		});
		const table = (rows: string) => `| Setting | Type | Default | Description |\n| --- | --- | --- | --- |\n${rows}`;

		it("accepts keys, defaults and values that match the schema", () => {
			const doc: DocFile = {
				path: `${DOCS}/settings.md`,
				text: table(
					'| `retry.maxRetries` | number | `3` | Retries |\n| `transport` | `"auto" \\| "sse" \\| "websocket"` | `"auto"` | Transport |\n| `theme` | string | Auto-detected | Theme |\n',
				),
			};
			const findings = checkDocs(codeFacts, [doc]);
			assert.deepEqual(
				[...only(findings, "setting"), ...only(findings, "setting default"), ...only(findings, "setting values")],
				[],
			);
		});

		it("reports an unknown key, a wrong default and a wrong list of values", () => {
			const doc: DocFile = {
				path: `${DOCS}/settings.md`,
				text: table(
					'| `retry.maxRetries` | number | `5` | Wrong default |\n| `transport` | `"auto" \\| "sse"` | `"auto"` | Missing a value |\n',
				),
			};
			const findings = checkDocs(codeFacts, [doc]);
			assert.deepEqual(only(findings, "setting default"), [
				"3: `retry.maxRetries` is documented with default 5, but the code default is 3.",
			]);
			assert.deepEqual(only(findings, "setting values"), [
				"4: `transport` lists auto, sse, but the schema accepts auto, sse, websocket.",
			]);
		});

		it("checks every table on settings.md, even one whose only key is a typo", () => {
			const doc: DocFile = {
				path: `${DOCS}/settings.md`,
				text: table("| `retry.maxRetry` | number | `3` | Typo |\n"),
			};
			assert.equal(only(checkDocs(codeFacts, [doc]), "setting").length, 1);
		});

		it("skips a table of settings a release removed", () => {
			const doc: DocFile = {
				path: `${DOCS}/settings.md`,
				text: "The following table lists the settings removed in 0.11:\n\n| Setting | Replacement |\n| --- | --- |\n| `snapshots.fullEvery` | None |\n",
			};
			assert.deepEqual(only(checkDocs(codeFacts, [doc]), "setting"), []);
		});

		it("skips a table of another file's options on other pages", () => {
			const doc: DocFile = {
				path: `${DOCS}/intercom/reference.md`,
				text: table(
					"| `confirmSend` | boolean | `false` | Intercom option |\n| `group` | string | None | Intercom option |\n",
				),
			};
			assert.deepEqual(only(checkDocs(codeFacts, [doc]), "setting"), []);
		});

		it("requires every schema key on settings.md, counting keys a parent row names, and points at the parent row or the schema", () => {
			const coverage = facts({
				settings: new Map([
					["s3", setting(undefined, [], { hasChildren: true })],
					["s3.region", setting(undefined)],
					["s3.endpoint", setting(undefined)],
					["retention", setting(7)],
				]),
				definedAt: new Map([["setting:retention", { file: "schemas/settings.schema.json", line: 40 }]]),
			});
			const doc: DocFile = {
				path: `${DOCS}/settings.md`,
				text: "# Settings\n\n| `proxy` | string | None | Also used by `s3` |\n| `s3` | object | None | Options: `region`. |\n",
			};
			const findings = checkDocs(coverage, [doc]);
			assert.deepEqual(only(findings, "setting coverage"), [
				"4: `s3.endpoint` is a settings key this page doesn't name. Name `endpoint` in the `s3` row, or add it with the reason to docs-facts-exceptions.json (undocumentedSettings).",
				"40: `retention` is a settings key settings.md doesn't name. Add a row for it to packages/coding-agent/docs/settings.md, or add it with the reason to docs-facts-exceptions.json (undocumentedSettings).",
			]);
			assert.deepEqual(at(findings, "setting coverage"), [
				`${DOCS}/settings.md:4`,
				"schemas/settings.schema.json:40",
			]);
		});
	});

	describe("atomic commands and flags", () => {
		const codeFacts = facts({
			subcommands: new Set(["storage", "snapshots", "install"]),
			subcommandActions: new Set(["storage status", "snapshots save", "install npm"]),
			sourceSubcommands: new Set(["install"]),
			cliFlags: new Set(["--json", "--worktree", "--force", "--print"]),
			snapshotFlags: new Map([["save", new Set(["--json"])]]),
			worktreeSubcommands: new Set(["save"]),
		});

		it("accepts a dispatched command, its action, its flags, and a package source after install", () => {
			const doc: DocFile = {
				path: `${DOCS}/storage.md`,
				text: '```bash\natomic storage status --json\natomic snapshots save --worktree DIR --json\natomic install myextension\natomic --print "explain --not-a-flag" | jq --raw-output\n```\n',
			};
			const findings = checkDocs(codeFacts, [doc]);
			assert.deepEqual([...only(findings, "subcommand"), ...only(findings, "flag")], []);
		});

		it("reports an unknown command, action, flag, snapshots subcommand, or a flag the subcommand doesn't take", () => {
			const doc: DocFile = {
				path: `${DOCS}/storage.md`,
				text: "Run `atomic storage stats`, `atomic stash`, `atomic storage status --verbose`, `atomic snapshots save --force`, and `atomic snapshots base garbage --json`.\n",
			};
			const findings = checkDocs(codeFacts, [doc]);
			assert.deepEqual(only(findings, "subcommand"), [
				"1: `atomic storage stats` is not an action of `atomic storage` in its help text or parser. Did you mean `atomic storage status`?",
				"1: `atomic stash` is not a command the CLI dispatches.",
				"1: `atomic snapshots base garbage` is not a snapshots subcommand.",
			]);
			assert.deepEqual(only(findings, "flag"), [
				"1: `--verbose` is not parsed by any atomic command.",
				"1: `atomic snapshots save` doesn't accept `--force`.",
			]);
		});

		it("checks `atomic snapshots host VERB` against the flags of the command that verb runs", () => {
			const hostFacts = facts({
				subcommands: new Set(["snapshots"]),
				cliFlags: new Set(["--json", "--force", "--turn"]),
				snapshotFlags: new Map([
					["save", new Set(["--json"])],
					["host save", new Set(["--json", "--turn"])],
				]),
			});
			const doc: DocFile = {
				path: `${DOCS}/storage.md`,
				text: "Run `atomic snapshots host save --turn T --json`, `atomic snapshots host --help`, `atomic snapshots host save --force`, and `atomic snapshots host garbage`.\n",
			};
			const findings = checkDocs(hostFacts, [doc]);
			assert.deepEqual(only(findings, "subcommand"), [
				"1: `atomic snapshots host garbage` is not a snapshots subcommand.",
			]);
			assert.deepEqual(only(findings, "flag"), ["1: `atomic snapshots host save` doesn't accept `--force`."]);
		});

		it("reports a mistake repeated on one line once", () => {
			const doc: DocFile = {
				path: `${DOCS}/storage.md`,
				text: "Run `atomic storage status --verbos` or `atomic storage status --json --verbos`.\n",
			};
			assert.deepEqual(only(checkDocs(codeFacts, [doc]), "flag"), [
				"1: `--verbos` is not parsed by any atomic command.",
			]);
		});

		it("suggests a known name that the unknown one shortens or extends when none is a few edits away", () => {
			const doc: DocFile = {
				path: `${DOCS}/storage.md`,
				text: "Run `atomic --print-all` or `atomic --wo`.\n",
			};
			assert.deepEqual(only(checkDocs(codeFacts, [doc]), "flag"), [
				"1: `--print-all` is not parsed by any atomic command. Did you mean `--print`?",
				"1: `--wo` is not parsed by any atomic command.",
			]);
		});

		it("checks the flags of Option and Flag tables on the CLI reference pages and of tables introduced as atomic's", () => {
			const toolFacts = facts({ cliFlags: new Set(["--json", "--no-tools"]) });
			const reference: DocFile = {
				path: `${DOCS}/reference/cli.md`,
				text: [
					"## Tool options",
					"",
					"| Option | Description |",
					"| --- | --- |",
					"| `--json`, `-j` | JSON output |",
					"| `--no-toolz`, `-nt` | Disable every tool |",
					"| `--old-flag` | Removed in 0.11 |",
				].join("\n"),
			};
			const guide: DocFile = {
				path: `${DOCS}/guides/health.md`,
				text: [
					"Run `atomic storage export` with these options:",
					"",
					"| Option | Effect |",
					"| --- | --- |",
					"| `--jsonn` | Typo |",
					"",
					"Use `curl` to request a health check:",
					"",
					"| Option | Effect |",
					"| --- | --- |",
					"| `--retry-all-errors` | Retry on any error |",
					"",
					"| Option or variable | Description |",
					"| --- | --- |",
					"| `--ref <ref>` | An installer flag |",
				].join("\n"),
			};
			const readme: DocFile = {
				path: "packages/coding-agent/README.md",
				text: "The following flags filter tools:\n\n| Option | Effect |\n| --- | --- |\n| `--no-toolz` | Typo |\n",
			};
			assert.deepEqual(
				checkDocs(toolFacts, [reference, guide, readme])
					.filter((finding) => finding.check === "flag")
					.map((finding) => `${finding.file}:${finding.line}: ${finding.message}`),
				[
					`${DOCS}/reference/cli.md:6: \`--no-toolz\` is not parsed by any atomic command. Did you mean \`--no-tools\`?`,
					`${DOCS}/guides/health.md:5: \`--jsonn\` is not parsed by any atomic command. Did you mean \`--json\`?`,
					"packages/coding-agent/README.md:5: `--no-toolz` is not parsed by any atomic command. Did you mean `--no-tools`?",
				],
			);
		});

		it("checks a flag on the continuation line of a shell command", () => {
			const doc: DocFile = {
				path: `${DOCS}/storage.md`,
				text: "```bash\natomic snapshots save \\\n  --json \\\n  --frce\n```\n",
			};
			assert.deepEqual(only(checkDocs(codeFacts, [doc]), "flag"), [
				"2: `--frce` is not parsed by any atomic command. Did you mean `--force`?",
			]);
		});

		it("splits words like a shell, keeping quoted text whole and stopping at a pipe", () => {
			assert.deepEqual(shellWords('atomic -p "a --b" --json | jq --c'), ["atomic", "-p", "a --b", "--json"]);
			assert.deepEqual(shellWords("atomic --bad-flag|cat"), ["atomic", "--bad-flag"]);
		});

		it("checks a command after environment assignments, and accepts the snapshots help forms", () => {
			const doc: DocFile = {
				path: `${DOCS}/storage.md`,
				text: "```bash\nATOMIC_DEBUG=1 atomic snapshots save --repo x\natomic snapshots help\natomic snapshots base\natomic snapshots base --help\natomic snapshots\n```\n",
			};
			const findings = checkDocs(codeFacts, [doc]);
			assert.deepEqual(
				[...only(findings, "subcommand"), ...only(findings, "flag")],
				["2: `--repo` is not parsed by any atomic command."],
			);
		});

		it("skips commands in lines about removed features, and names listed as exceptions", () => {
			const doc: DocFile = {
				path: `${DOCS}/storage.md`,
				text: "`atomic storage adopt` was removed.\n\nRun `atomic storage self`.\n",
			};
			const findings = checkDocs(codeFacts, [doc], { commands: { "storage self": "An alias the parser accepts." } });
			assert.deepEqual([...only(findings, "subcommand"), ...only(findings, "stale exception")], []);
		});
	});

	describe("environment variables", () => {
		const codeFacts = facts({
			envReads: new Map([
				["ATOMIC_DEBUG", "src/debug.ts:1"],
				["ATOMIC_CRASH_AT", "src/broker.ts:1"],
			]),
			envNames: new Set(["ATOMIC_CHILD_MARKER"]),
			testEnvVars: new Set(["ATOMIC_TEST_HOOK"]),
			legacyAliased: new Set(["ATOMIC_DEBUG"]),
		});

		it("accepts read and set variables, PI_ names read through getEnvValue, test-only names, and exceptions", () => {
			const doc: DocFile = {
				path: "CONTRIBUTING.md",
				text: "Set `ATOMIC_DEBUG` or `PI_DEBUG`; Atomic sets `ATOMIC_CHILD_MARKER`; tests use `ATOMIC_TEST_HOOK`.\n\nUnset `ATOMIC_OLD_THING`; it was removed.\n\nPick `ATOMIC_DB_PASSWORD`.\n",
			};
			const findings = checkDocs(codeFacts, [doc], {
				env: { ATOMIC_DB_PASSWORD: "An example name the reader chooses." },
			});
			assert.deepEqual([...only(findings, "env"), ...only(findings, "stale exception")], []);
		});

		it("accepts an exported constant whose name looks like a variable", () => {
			const doc: DocFile = {
				path: `${DOCS}/libraries/ai.md`,
				text: "The root entry exports `PI_AI_VERSION` and `ATOMIC_ATTRIBUTION`.\n",
			};
			const constants = facts({ exportedConstants: new Set(["PI_AI_VERSION", "ATOMIC_ATTRIBUTION"]) });
			assert.deepEqual(only(checkDocs(constants, [doc]), "env"), []);
		});

		it("reports a variable the source never names, a PI_ name it doesn't read, and a test-only name in a user guide", () => {
			const doc: DocFile = {
				path: `${DOCS}/environment-variables.md`,
				text: "`ATOMIC_DEBUGG` and `PI_CRASH_AT` and `ATOMIC_CRASH_AT`\n\nTests set `ATOMIC_TEST_HOOK`.\n",
			};
			assert.deepEqual(only(checkDocs(codeFacts, [doc]), "env"), [
				"1: `ATOMIC_DEBUGG` is not read or set anywhere in the source. Did you mean `ATOMIC_DEBUG`?",
				"1: `PI_CRASH_AT` is not read: the source reads only ATOMIC_CRASH_AT, without the legacy PI_ name.",
				"3: `ATOMIC_TEST_HOOK` is not read or set anywhere in the source.",
			]);
		});

		it("requires every read variable, by exact name, in some doc unless it's an internal exception, and points at the read", () => {
			const coverage = facts({
				envReads: new Map([
					["ATOMIC_EXAMPLE", "src/a.ts:3"],
					["ATOMIC_CHILD", "src/b.ts:4"],
					["ATOMIC_TEST_X", "src/c.ts:5"],
				]),
			});
			const doc: DocFile = { path: `${DOCS}/environment-variables.md`, text: "`ATOMIC_EXAMPLE_MODE`\n" };
			const findings = checkDocs(coverage, [doc], { internalEnv: { ATOMIC_CHILD: "Internal, not for users." } });
			assert.deepEqual(only(findings, "env coverage"), [
				"3: `ATOMIC_EXAMPLE` is read here, but no doc names it. Name it in packages/coding-agent/docs/environment-variables.md, or add it with the reason users don't set it to docs-facts-exceptions.json (internalEnv).",
			]);
			assert.deepEqual(at(findings, "env coverage"), ["src/a.ts:3"]);
		});
	});

	describe("RPC commands", () => {
		const codeFacts = facts({ rpcCommands: new Set(["prompt", "get_state", "agent_view_open", "set_viewed_agent"]) });

		it("accepts headings for public commands and an internal note for the rest", () => {
			const doc: DocFile = {
				path: `${DOCS}/rpc/protocol.md`,
				text: "## Commands\n\n#### prompt\n\n#### Stored summaries\n\n##### `get_state`\n\nInternal commands on the `RpcCommand` union: `agent_view_*`, `set_viewed_agent`.\n\n## Events\n",
			};
			assert.deepEqual(only(checkDocs(codeFacts, [doc]), "rpc"), []);
		});

		it("reports a one-word heading typo, and a union member with no heading or note where the code defines it", () => {
			const doc: DocFile = {
				path: `${DOCS}/rpc/protocol.md`,
				text: "# RPC\n\n## Commands\n\n#### prmpt\n\n#### get_state\n",
			};
			const defined = facts({
				rpcCommands: codeFacts.rpcCommands,
				definedAt: new Map([["rpc:prompt", { file: "src/rpc-types.ts", line: 12 }]]),
			});
			const findings = checkDocs(defined, [doc]);
			const missing = (name: string) =>
				`\`${name}\` is an RPC command ${DOCS}/rpc/protocol.md doesn't document. Add a \`#### ${name}\` heading under "## Commands" there, or name it in the note that lists internal commands.`;
			assert.deepEqual(only(findings, "rpc"), [
				"5: `prmpt` is not in the RpcCommand union (rpc-types.ts). Did you mean `prompt`?",
				`12: ${missing("prompt")}`,
				`3: ${missing("agent_view_open")}`,
				`3: ${missing("set_viewed_agent")}`,
			]);
			assert.deepEqual(at(findings, "rpc"), [
				`${DOCS}/rpc/protocol.md:5`,
				"src/rpc-types.ts:12",
				`${DOCS}/rpc/protocol.md:3`,
				`${DOCS}/rpc/protocol.md:3`,
			]);
		});
	});

	describe("slash commands, extension events and keybindings", () => {
		it("reports an unknown slash command unless an exception explains it", () => {
			const doc: DocFile = {
				path: `${DOCS}/slash-commands.md`,
				text: "| Command | Use |\n| --- | --- |\n| `/model` | Pick |\n| `/modle` | Typo |\n| `/clear` | Extension |\n",
			};
			const findings = checkDocs(facts({ slashCommands: new Set(["model"]) }), [doc], {
				slashCommands: { clear: "An example extension command." },
			});
			assert.deepEqual(only(findings, "slash command"), [
				"4: `/modle` is not a built-in, bundled or registered command. Did you mean `/model`?",
			]);
		});

		it("checks event headings both ways, pointing a missing event at its definition", () => {
			const doc: DocFile = {
				path: `${DOCS}/extensions/events.md`,
				text: "### session_start\n\n### session_begin\n",
			};
			const findings = checkDocs(
				facts({
					extensionEvents: new Set(["session_start", "tool_call"]),
					definedAt: new Map([["event:tool_call", { file: "src/api-types.ts", line: 7 }]]),
				}),
				[doc],
			);
			assert.deepEqual(only(findings, "event"), [
				"3: `session_begin` is not an ExtensionAPI.on event.",
				`7: Extension event \`tool_call\` is not documented on ${DOCS}/extensions/events.md. Add a heading or a mention for it there.`,
			]);
			assert.deepEqual(at(findings, "event"), [`${DOCS}/extensions/events.md:3`, "src/api-types.ts:7"]);
		});

		it("reports an unknown keybinding ID", () => {
			const doc: DocFile = {
				path: `${DOCS}/keybindings.md`,
				text: "| Keybinding ID | Default | Description |\n| --- | --- | --- |\n| `app.clear` | `ctrl+c` | Clear |\n| `app.clean` | `ctrl+c` | Typo |\n",
			};
			assert.deepEqual(only(checkDocs(facts({ keybindingIds: new Set(["app.clear"]) }), [doc]), "keybinding"), [
				"4: `app.clean` is not a keybinding ID. Did you mean `app.clear`?",
			]);
		});
	});

	describe("build outputs and build script variables", () => {
		const codeFacts = facts({
			npmScripts: new Map([["root", new Set(["build"])]]),
			fileExists: (file) => ["CONTRIBUTING.md", "scripts/build-binaries.sh"].includes(file),
			generatedPaths: new Map([
				["packages/*/dist", { command: "npm run build", line: 2 }],
				["packages/coding-agent/binaries", { command: "./scripts/build-binaries.sh", line: 3 }],
			]),
			gitignore: ["dist/", "packages/*/dist/", "packages/coding-agent/binaries/"],
			scriptEnvVars: new Set(["ATOMIC_FIXTURE_REBUILD"]),
		});

		it("lets contributor docs name a build output that a checkout doesn't have yet, and a path under it", () => {
			const doc: DocFile = {
				path: "DEV_SETUP.md",
				text: "Run `npm run build`; it writes `packages/coding-agent/dist`, `packages/ai/dist/index.js` and `packages/coding-agent/binaries`. A typo: `packages/coding-agent/dits`.\n",
			};
			assert.deepEqual(only(checkDocs(codeFacts, [doc]), "path"), [
				"1: `packages/coding-agent/dits` doesn't exist in the repository.",
			]);
		});

		it("checks that each build output is one Git ignores and that its command exists", () => {
			const broken = facts({
				...codeFacts,
				generatedPaths: new Map([
					["packages/*/dist", { command: "npm run bild", line: 2 }],
					["packages/coding-agent/out", { command: "./scripts/build-binaries.sh", line: 3 }],
					["packages/coding-agent/binaries", { command: "./scripts/build-binaris.sh", line: 4 }],
				]),
			});
			assert.deepEqual(
				checkDocs(broken, [])
					.filter((finding) => finding.check === "generated path")
					.map((finding) => `${finding.file}:${finding.line}: ${finding.message}`),
				[
					"packages/coding-agent/scripts/docs-facts-generated-paths.json:2: `npm run bild` names no script in package.json. Did you mean `npm run build`?",
					"packages/coding-agent/scripts/docs-facts-generated-paths.json:3: `packages/coding-agent/out` isn't in .gitignore, so it isn't a build output. Add it to .gitignore if a build creates it, or remove it here.",
					"packages/coding-agent/scripts/docs-facts-generated-paths.json:4: `./scripts/build-binaris.sh` doesn't exist in the repository.",
				],
			);
		});

		it("reads .gitignore rules the way Git applies them to a build output and the folders above it", () => {
			const ignoredBy = (gitignore: string[], generatedPaths = codeFacts.generatedPaths) =>
				checkDocs(facts({ ...codeFacts, gitignore, generatedPaths }), []).filter(
					(finding) => finding.check === "generated path",
				).length === 0;
			assert.equal(ignoredBy(["dist/", "binaries/"]), true, "a rule by name matches at any depth");
			assert.equal(ignoredBy(["packages/*/dist/", "packages/coding-agent/binaries/"]), true);
			assert.equal(ignoredBy(["**/dist", "/packages/**/binaries/"]), true, "** spans folders");
			assert.equal(ignoredBy(["packages/"]), true, "an ignored folder ignores what's inside");
			assert.equal(ignoredBy(["/dist/", "binaries/"]), false, "a leading slash anchors the rule to the root");
			assert.equal(
				ignoredBy(["packages/coding-agent/dist/", "binaries/"]),
				false,
				"one package's dist isn't every package's",
			);
			assert.equal(ignoredBy(["dist/", "binaries/", "!packages/*/dist/"]), false, "a later negation re-includes it");
			assert.equal(ignoredBy(["!dist/", "dist/", "binaries/"]), true, "the last matching rule wins");
			assert.equal(
				ignoredBy(["packages/*/dist/", "!packages/preview/dist/", "binaries/"]),
				false,
				"a negation for one package's output is an exception the wildcard can't cover",
			);
			const preview = new Map([["packages/preview/dist", { command: "npm run build", line: 2 }]]);
			assert.equal(
				ignoredBy(["packages/preview/", "!packages/preview/dist/"], preview),
				true,
				"a negation can't re-include a folder whose parent is ignored",
			);
			const web = new Map([
				["packages/*/dist", { command: "npm run build", line: 2, instances: ["packages/web/dist"] }],
			]);
			assert.equal(
				ignoredBy(["packages/[a-v]*/dist/"], web),
				false,
				"every real folder the pattern covers is checked",
			);
		});

		it("lets contributor docs, but not user docs, name a variable that only a build script reads", () => {
			const contributing: DocFile = {
				path: "CONTRIBUTING.md",
				text: "Set `ATOMIC_FIXTURE_REBUILD=1` to rebuild.\n",
			};
			const userDoc: DocFile = { path: `${DOCS}/build.md`, text: "Set `ATOMIC_FIXTURE_REBUILD=1` to rebuild.\n" };
			assert.deepEqual(
				checkDocs(codeFacts, [contributing, userDoc])
					.filter((finding) => finding.check === "env")
					.map((finding) => finding.file),
				[`${DOCS}/build.md`],
			);
		});
	});

	describe("npm scripts and repository paths", () => {
		const codeFacts = facts({
			npmScripts: new Map([
				["root", new Set(["check", "build"])],
				["@scope/agent", new Set(["generate:schemas", "docs:check"])],
			]),
			packageDirs: new Map([["packages/agent", "@scope/agent"]]),
			fileExists: (file) =>
				["CONTRIBUTING.md", "packages/agent/scripts/build.mjs", "scripts/release.ts"].includes(file),
		});

		it("accepts scripts by workspace name or path, and paths that exist", () => {
			const doc: DocFile = {
				path: "packages/agent/README.md",
				text: "Run `npm run check`, `npm run generate:schemas --workspace=@scope/agent` and `npm run docs:check --workspace=packages/agent`. See [the guide](../../CONTRIBUTING.md), `scripts/build.mjs` and `scripts/release.ts`.\n",
			};
			const findings = checkDocs(codeFacts, [doc]);
			assert.deepEqual([...only(findings, "npm script"), ...only(findings, "path")], []);
		});

		it("reports a missing script or path, and ignores code samples and the docs site's example paths", () => {
			const doc: DocFile = {
				path: "packages/agent/README.md",
				text: 'Run `npm run lint`. See [setup](../../SETUP.md).\n\n```ts\nbash({ command: "npm run e2e" });\n```\n',
			};
			const findings = checkDocs(codeFacts, [doc]);
			assert.deepEqual(only(findings, "npm script"), ["1: `npm run lint` names no script in any package.json."]);
			assert.deepEqual(only(findings, "path"), ["1: `SETUP.md` doesn't exist in the repository."]);
			const guide: DocFile = { path: `${DOCS}/packages.md`, text: "Create `packages/review-kit`.\n" };
			assert.deepEqual(only(checkDocs(codeFacts, [guide]), "path"), []);
		});

		it("checks npm scripts on docs site pages only when they name a workspace of this repository", () => {
			const doc: DocFile = {
				path: `${DOCS}/getting-started/project-instructions.md`,
				text: "Run `npm run lint` in your project.\n\nContributors run `npm run lint --workspace=@scope/agent`.\n",
			};
			assert.deepEqual(only(checkDocs(codeFacts, [doc]), "npm script"), [
				"3: `npm run lint` names no script in @scope/agent.",
			]);
		});
	});

	describe("output", () => {
		const finding: Finding = {
			file: `${DOCS}/settings.md`,
			line: 61,
			check: "setting coverage",
			message: "`thinkingBudgets.low` is a settings key, 50% documented.\nNext line.",
		};

		it("prints one line with the file, line, check and message", () => {
			assert.equal(
				formatFinding(finding),
				`${DOCS}/settings.md:61: [setting coverage] \`thinkingBudgets.low\` is a settings key, 50% documented.\nNext line.`,
			);
		});

		it("prints a GitHub Actions error annotation on the line in CI", () => {
			assert.equal(
				formatFinding(finding, { github: true }),
				`::error file=${DOCS}/settings.md,line=61,title=Docs facts (setting coverage)::${DOCS}/settings.md:61: [setting coverage] \`thinkingBudgets.low\` is a settings key, 50%25 documented.%0ANext line.`,
			);
		});
	});

	describe("exceptions", () => {
		it("reports an exception that hides no finding, an unknown category and a missing reason", () => {
			const doc: DocFile = {
				path: `${DOCS}/environment-variables.md`,
				text: "`ATOMIC_DEBUG` and `ATOMIC_SAMPLE`\n",
			};
			const exceptions: Exceptions = {
				env: { ATOMIC_DEBUG: "Read now.", ATOMIC_SAMPLE: " " },
				other: { x: "Unknown category." },
			};
			const text = JSON.stringify(exceptions, null, "\t");
			const findings = checkDocs(
				facts({ envReads: new Map([["ATOMIC_DEBUG", "src/d.ts:1"]]) }),
				[doc],
				exceptions,
				text,
			);
			assert.deepEqual(only(findings, "stale exception"), [
				"3: The env exception for `ATOMIC_DEBUG` hides no finding any more. Remove it.",
			]);
			assert.deepEqual(only(findings, "exception"), [
				"4: The env exception for `ATOMIC_SAMPLE` needs a reason.",
				'6: Unknown exception category "other". Use one of: env, internalEnv, undocumentedSettings, slashCommands, commands, flags.',
			]);
		});
	});
});

describe("docs facts check on a small repository", () => {
	let root: string;
	const write = (file: string, content: string) => {
		mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		writeFileSync(path.join(root, file), content);
	};

	beforeAll(() => {
		root = mkdtempSync(path.join(tmpdir(), "docs-facts-"));
		write("package.json", JSON.stringify({ name: "fixture-root", scripts: { check: "true" } }));
		write(
			"packages/coding-agent/package.json",
			JSON.stringify({ name: "@fixture/agent", scripts: { "docs:check": "true" } }),
		);
		write(
			"packages/coding-agent/schemas/settings.schema.json",
			JSON.stringify(
				{
					type: "object",
					properties: {
						fixtureFlag: { type: "boolean", default: false },
						fixtureGroup: { type: "object", properties: { inner: { type: "number" } } },
					},
				},
				null,
				2,
			),
		);
		write(
			"packages/coding-agent/src/main.ts",
			[
				'const PACKAGE_COMMAND_NAMES = new Set(["install"]);',
				'if (args[0] === "storage") runStorage();',
				'if (args[0] === "snapshots") runSnapshots();',
			].join("\n"),
		);
		write(
			"packages/coding-agent/src/cli/args.ts",
			[
				'if (arg === "--model") {}',
				"const HELP = `Usage:",
				`  \${APP_NAME} storage status [--json]`,
				"  --print, -p             Print the answer",
				"`;",
			].join("\n"),
		);
		write(
			"packages/coding-agent/src/cli/snapshots-command.ts",
			[
				'if (subcommand === "collect") { if (arg === "--dry-run") {} }',
				'if (subcommand === "base") {',
				'  if (action === "verify") { if (arg === "--all") {} }',
				"}",
			].join("\n"),
		);
		write("packages/coding-agent/src/core/git.ts", 'run("git", ["rev-parse", "--git-common-dir"]);');
		write(
			"packages/coding-agent/src/core/env.ts",
			[
				'const DEBUG_ENV = "ATOMIC_FIXTURE_DEBUG";',
				"getEnvValue(DEBUG_ENV);",
				'const CRASH_ENV = "ATOMIC_FIXTURE_CRASH";',
				"const crash = process.env[CRASH_ENV];",
				'process.env.ATOMIC_FIXTURE_MARKER = "1";',
				'export const PI_FIXTURE_VERSION = "1.0.0";',
			].join("\n"),
		);
		write(
			"packages/coding-agent/src/core/extensions/api-types.ts",
			'export interface ExtensionAPI {\n\ton(event: "tool_call", handler: () => void): void;\n}\n',
		);
		write(
			"crates/fixture/src/lib.rs",
			[
				"pub fn root() -> Option<String> {",
				'\tstd::env::var("ATOMIC_FIXTURE_ROOT").ok()',
				"}",
				"",
				"#[cfg(test)]",
				"mod tests {",
				"\tfn braces<'a>(text: &'a str) -> char {",
				'\t\tlet _ = ("}", text);',
				"\t\t'}'",
				"\t}",
				"",
				"\t#[test]",
				"\tfn reads_the_xfs_mount() {",
				'\t\tlet _ = std::env::var("ATOMIC_FIXTURE_XFS_DIR");',
				"\t}",
				"}",
				"",
				"#[cfg(all(test, unix))]",
				"fn unix_helper() {",
				'\tlet _ = std::env::var("ATOMIC_FIXTURE_UNIX_DIR");',
				"}",
				"",
				"#[cfg(test)]",
				"fn multiline_helper(",
				"\tvalue: u32,",
				") -> u32 {",
				"\tlet first = value + 1;",
				'\tlet _ = std::env::var("ATOMIC_FIXTURE_LATE_TEST");',
				"\tfirst",
				"}",
				"",
				"#[cfg(all(",
				"\ttest,",
				'\ttarget_os = "linux"',
				"))]",
				"mod linux_tests {",
				'\tconst NAME: &str = "ATOMIC_FIXTURE_LINUX_TEST";',
				"\tfn reads() {",
				'\t\tlet _ = std::env::var("ATOMIC_FIXTURE_LINUX_TEST");',
				"\t}",
				"}",
				"",
				"#[cfg(not(test))]",
				"fn shipped_helper() {",
				'\tlet _ = std::env::var("ATOMIC_FIXTURE_SHIPPED");',
				"}",
				"",
				'#[cfg(all(unix, any(test, feature = "probe")))]',
				"fn probe_helper() {",
				'\tlet _ = std::env::var("ATOMIC_FIXTURE_PROBE");',
				"}",
				"",
				"pub fn spawn_args(request: &Request) -> Args {",
				"\tArgs {",
				"\t\t#[cfg(test)]",
				"\t\trefuse: request.refuse,",
				'\t\thome: std::env::var("ATOMIC_FIXTURE_FIELD_AFTER").ok(),',
				"\t\tmask: unsafe { std::mem::zeroed() },",
				"\t}",
				"}",
				"",
				"pub fn route(sink: Sink) {",
				"\tmatch sink {",
				"\t\t#[cfg(test)]",
				"\t\tSink::Probe(probe) => {",
				'\t\t\tlet _ = std::env::var("ATOMIC_FIXTURE_ARM_TEST");',
				"\t\t},",
				"\t\tSink::Host => {",
				'\t\t\tlet _ = std::env::var("ATOMIC_FIXTURE_ARM_AFTER");',
				"\t\t},",
				"\t}",
				"}",
				"",
				"#[cfg(test)]",
				"fn generic_helper<",
				"\tA,",
				"\tB,",
				">(a: A, b: B) {",
				'\tlet _ = std::env::var("ATOMIC_FIXTURE_GENERIC_TEST");',
				"}",
				"",
				'pub const AFTER: &str = "ATOMIC_FIXTURE_TAIL";',
				'pub fn tail() { let _ = std::env::var("ATOMIC_FIXTURE_TAIL"); }',
				"",
				"#[cfg(test)]",
				'#[path = "probe_checks.rs"]',
				"mod probe_tests;",
				"",
				"#[cfg(test)]",
				"mod helpers;",
				"",
				"mod shipped_mod;",
				"",
				"mod parent;",
				"mod helper;",
				"mod shared;",
				"mod inner_only;",
				"",
				"#[cfg(test)]",
				'#[path = "shared.rs"]',
				"mod shared_alias;",
				"",
				"pub fn pick(flag: bool) -> u32 {",
				"\t#[cfg(test)]",
				"\tlet value = if flag {",
				"\t\t1",
				"\t} else {",
				'\t\tstd::env::var("ATOMIC_FIXTURE_LET_ELSE_TEST").map_or(2, |_| 3)',
				"\t};",
				"\t#[cfg(not(test))]",
				"\tlet value = 4;",
				"\tvalue",
				"}",
				"",
				"#[cfg(test)]",
				"#[allow(dead_code)]",
				"fn generic_after_allow<A, B>() {",
				'\tlet _ = std::env::var("ATOMIC_FIXTURE_ALLOW_TEST");',
				"}",
			].join("\n"),
		);
		write(
			"crates/fixture/Cargo.toml",
			'[package]\nname = "fixture"\n\n[[bin]]\nname = "custom"\npath = "tools/custom.rs"\n\n[dependencies]\nother = { path = "../other" }\n',
		);
		write(
			"crates/fixture/tools/custom.rs",
			'#[cfg(test)]\nmod custom_helper;\n\nfn main() { let _ = std::env::var("ATOMIC_FIXTURE_CUSTOM_BIN"); }\n',
		);
		write(
			"crates/fixture/tools/custom_helper.rs",
			'fn helper() { let _ = std::env::var("ATOMIC_FIXTURE_CUSTOM_HELPER_TEST"); }\n',
		);
		write("crates/fixture/src/bin/tool/main.rs", "#[cfg(test)]\nmod helper;\n\nfn main() {}\n");
		write(
			"crates/fixture/src/bin/tool/helper.rs",
			'fn helper() { let _ = std::env::var("ATOMIC_FIXTURE_BIN_HELPER_TEST"); }\n',
		);
		write("crates/fixture/src/bin/direct.rs", 'fn main() { let _ = std::env::var("ATOMIC_FIXTURE_BIN_SHIPPED"); }\n');
		write("crates/fixture/benches/speed.rs", 'fn main() { let _ = std::env::var("ATOMIC_FIXTURE_BENCH"); }\n');
		write("crates/fixture/src/parent.rs", "#[cfg(test)]\nmod helper;\n");
		write(
			"crates/fixture/src/parent/helper.rs",
			'fn nested() { let _ = std::env::var("ATOMIC_FIXTURE_NESTED_TEST"); }\n',
		);
		write("crates/fixture/src/helper.rs", 'pub fn f() { let _ = std::env::var("ATOMIC_FIXTURE_SIBLING"); }\n');
		write("crates/fixture/src/shared.rs", 'pub fn f() { let _ = std::env::var("ATOMIC_FIXTURE_SHARED"); }\n');
		write(
			"crates/fixture/src/inner_only.rs",
			'#![cfg(test)]\nfn inner() { let _ = std::env::var("ATOMIC_FIXTURE_INNER_TEST"); }\n',
		);
		write(
			"crates/fixture/src/probe_checks.rs",
			'fn check() { let _ = std::env::var("ATOMIC_FIXTURE_PATH_TEST"); }\n',
		);
		write(
			"crates/fixture/src/helpers.rs",
			'mod deep;\nfn help() { let _ = std::env::var("ATOMIC_FIXTURE_HELPER_TEST"); }\n',
		);
		write("crates/fixture/src/helpers/deep.rs", 'fn deep() { let _ = std::env::var("ATOMIC_FIXTURE_DEEP_TEST"); }\n');
		write(
			"crates/fixture/src/shipped_mod.rs",
			'pub fn read() { let _ = std::env::var("ATOMIC_FIXTURE_MOD_SHIPPED"); }\n',
		);
		write("install.ps1", '[Environment]::SetEnvironmentVariable("ATOMIC_FIXTURE_REFRESH", $null, "User")\n');
		write("scripts/build.mjs", "const force = process.env.ATOMIC_FIXTURE_BUILD_FORCE;\n");
		write(".gitignore", "node_modules/\npackages/*/dist/\n");
		write(
			"packages/coding-agent/scripts/docs-facts-generated-paths.json",
			JSON.stringify({ "packages/*/dist": "npm run build" }, null, "\t"),
		);
		write(
			"packages/coding-agent/src/modes/rpc/rpc-types.ts",
			'export type RpcCommand =\n\t| { type: "prompt" }\n\t| ViewCommand\n\nexport type Other = string;\n',
		);
		write(
			"packages/coding-agent/src/modes/rpc/view-types.ts",
			'export type ViewCommand =\n\t| { type: "view_open" }\n\nconst x = 1;\n',
		);
	});

	afterAll(() => rmSync(root, { recursive: true, force: true }));

	it("reads parser flags, variable reads and referenced RPC unions, not other programs' arguments", () => {
		const real = collectCodeFacts(root);
		assert.ok(real.cliFlags.has("--model") && real.cliFlags.has("--print"), "parser and help flags");
		assert.ok(!real.cliFlags.has("--git-common-dir"), "a Git argument is not an atomic flag");
		assert.deepEqual([...real.snapshotFlags.keys()].sort(), ["base verify", "collect"]);
		assert.deepEqual([...real.envReads.keys()].sort(), [
			"ATOMIC_FIXTURE_ARM_AFTER",
			"ATOMIC_FIXTURE_BIN_SHIPPED",
			"ATOMIC_FIXTURE_CRASH",
			"ATOMIC_FIXTURE_CUSTOM_BIN",
			"ATOMIC_FIXTURE_DEBUG",
			"ATOMIC_FIXTURE_FIELD_AFTER",
			"ATOMIC_FIXTURE_MOD_SHIPPED",
			"ATOMIC_FIXTURE_PROBE",
			"ATOMIC_FIXTURE_ROOT",
			"ATOMIC_FIXTURE_SHARED",
			"ATOMIC_FIXTURE_SHIPPED",
			"ATOMIC_FIXTURE_SIBLING",
			"ATOMIC_FIXTURE_TAIL",
		]);
		assert.ok(real.envNames.has("ATOMIC_FIXTURE_MARKER"), "a variable Atomic sets is a known name");
		assert.ok(!real.envReads.has("ATOMIC_FIXTURE_REFRESH"), "clearing a variable is not a read");
		assert.deepEqual([...real.legacyAliased], ["ATOMIC_FIXTURE_DEBUG"]);
		assert.deepEqual([...real.rpcCommands].sort(), ["prompt", "view_open"]);
		assert.ok(real.sourceSubcommands.has("install"));
	});

	it("counts reads inside Rust items and module files that only test builds compile as test reads", () => {
		const real = collectCodeFacts(root);
		for (const name of [
			"ATOMIC_FIXTURE_XFS_DIR",
			"ATOMIC_FIXTURE_UNIX_DIR",
			"ATOMIC_FIXTURE_LATE_TEST",
			"ATOMIC_FIXTURE_LINUX_TEST",
			"ATOMIC_FIXTURE_ARM_TEST",
			"ATOMIC_FIXTURE_GENERIC_TEST",
			"ATOMIC_FIXTURE_PATH_TEST",
			"ATOMIC_FIXTURE_HELPER_TEST",
			"ATOMIC_FIXTURE_DEEP_TEST",
			"ATOMIC_FIXTURE_NESTED_TEST",
			"ATOMIC_FIXTURE_LET_ELSE_TEST",
			"ATOMIC_FIXTURE_INNER_TEST",
			"ATOMIC_FIXTURE_ALLOW_TEST",
			"ATOMIC_FIXTURE_BIN_HELPER_TEST",
			"ATOMIC_FIXTURE_CUSTOM_HELPER_TEST",
		]) {
			assert.ok(!real.envReads.has(name), `${name} is read only by tests`);
			assert.ok(real.testEnvVars.has(name), `${name} is a test variable`);
		}
		assert.equal(real.envReads.get("ATOMIC_FIXTURE_SHIPPED"), "crates/fixture/src/lib.rs:45");
		assert.equal(
			real.envReads.get("ATOMIC_FIXTURE_PROBE"),
			"crates/fixture/src/lib.rs:50",
			"a build without tests compiles an item under any(test, feature)",
		);
	});

	it("reads the variables build scripts read, the build outputs it may name, and .gitignore", () => {
		const real = collectCodeFacts(root);
		assert.ok(real.scriptEnvVars.has("ATOMIC_FIXTURE_BUILD_FORCE"));
		assert.ok(!real.envReads.has("ATOMIC_FIXTURE_BUILD_FORCE"), "a build script isn't the shipped source");
		assert.deepEqual(
			[...real.generatedPaths],
			[["packages/*/dist", { command: "npm run build", line: 2, instances: ["packages/coding-agent/dist"] }]],
		);
		assert.deepEqual(real.gitignore, ["node_modules/", "packages/*/dist/"]);
	});

	it("knows exported constants that look like variables, and where settings, RPC commands and events are defined", () => {
		const real = collectCodeFacts(root);
		assert.ok(real.exportedConstants.has("PI_FIXTURE_VERSION"));
		assert.ok(!real.envReads.has("PI_FIXTURE_VERSION") && !real.envNames.has("PI_FIXTURE_VERSION"));
		const schema = "packages/coding-agent/schemas/settings.schema.json";
		assert.deepEqual(real.definedAt.get("setting:fixtureGroup"), { file: schema, line: 8 });
		assert.deepEqual(real.definedAt.get("setting:fixtureGroup.inner"), { file: schema, line: 11 });
		assert.deepEqual(real.definedAt.get("rpc:prompt"), {
			file: "packages/coding-agent/src/modes/rpc/rpc-types.ts",
			line: 2,
		});
		assert.deepEqual(real.definedAt.get("rpc:view_open"), {
			file: "packages/coding-agent/src/modes/rpc/view-types.ts",
			line: 2,
		});
		assert.deepEqual(real.definedAt.get("event:tool_call"), {
			file: "packages/coding-agent/src/core/extensions/api-types.ts",
			line: 2,
		});
	});

	it("checks docs against what it read", () => {
		const docs: DocFile[] = [
			{
				path: "CONTRIBUTING.md",
				text: [
					"```bash",
					"atomic install myextension",
					"atomic --git-common-dir",
					"atomic snapshots collect \\",
					"  --dry-run \\",
					"  --dry-runn",
					"atomic snapshots base garbage",
					"```",
					"",
					"Set `ATOMIC_FIXTURE_DEBUG` or `PI_FIXTURE_DEBUG`, but not `PI_FIXTURE_CRASH`.",
					"Run `npm run docs:check --workspace=packages/coding-agent`.",
				].join("\n"),
			},
		];
		const findings = checkDocs(collectCodeFacts(root), docs).filter((finding) => finding.file === "CONTRIBUTING.md");
		assert.deepEqual(
			findings.map((finding) => `${finding.line} ${finding.check}: ${finding.message}`),
			[
				"3 flag: `--git-common-dir` is not parsed by any atomic command.",
				"4 flag: `--dry-runn` is not parsed by any atomic command. Did you mean `--dry-run`?",
				"7 subcommand: `atomic snapshots base garbage` is not a snapshots subcommand.",
				"10 env: `PI_FIXTURE_CRASH` is not read: the source reads only ATOMIC_FIXTURE_CRASH, without the legacy PI_ name.",
			],
		);
	});

	it("gives each snapshots command the flags its own parser names, and each host verb its command's flags", () => {
		const copy = mkdtempSync(path.join(tmpdir(), "docs-facts-host-"));
		try {
			cpSync(root, copy, { recursive: true });
			writeFileSync(
				path.join(copy, "packages/coding-agent/src/cli/snapshots-command.ts"),
				[
					"const EXPECT_BASE_FLAGS = {",
					'\t"--expect-base": "baseId",',
					"} as const;",
					'const WORKTREE_SUBCOMMANDS: ReadonlySet<string> = new Set(["save"]);',
					'const HOST_VERBS = new Map(Object.entries({ init: ["init"], save: ["save"], gone: ["nothing"] }));',
					'if (subcommand === "init") { if (arg in EXPECT_BASE_FLAGS) { EXPECT_BASE_FLAGS[arg]; } if (arg === "--json") {} }',
					'if (subcommand === "save") { if (arg === "--json") {} }',
				].join("\n"),
			);
			const flags = (name: string) => [...(collected.snapshotFlags.get(name) ?? [])].sort();
			const collected = collectCodeFacts(copy);
			// Only the command that reads the constant takes its flags.
			assert.deepEqual(flags("init"), ["--expect-base", "--json"]);
			assert.deepEqual(flags("save"), ["--json"]);
			// A host verb takes its command's flags, and --worktree only where that command takes it.
			assert.deepEqual(flags("host init"), ["--expect-base", "--json"]);
			assert.deepEqual(flags("host save"), ["--json", "--worktree"]);
			// A verb whose command parses no flags gets none.
			assert.equal(collected.snapshotFlags.has("host gone"), false);
		} finally {
			rmSync(copy, { recursive: true, force: true });
		}
	});
});

describe("docs facts check on this repository", () => {
	it("reads the CLI, settings, RPC, environment and command facts", () => {
		const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
		const real = collectCodeFacts(repoRoot);
		assert.ok(real.cliFlags.has("--model"), "the --model flag");
		assert.ok(!real.cliFlags.has("--show-toplevel"), "a Git argument in a CLI file is not a flag");
		assert.ok(real.subcommands.has("install") && real.sourceSubcommands.has("install"), "the install subcommand");
		assert.equal(real.settings.get("retry.maxRetries")?.defaultValue, 3);
		assert.ok(
			real.rpcCommands.has("prompt") && real.rpcCommands.has("agent_view_open"),
			"RPC commands, referenced ones too",
		);
		assert.ok(real.envReads.has("ATOMIC_CODING_AGENT_DIR") && real.legacyAliased.has("ATOMIC_CODING_AGENT_DIR"));
		assert.ok(real.slashCommands.has("model") && real.slashCommands.has("debug"), "built-in and unlisted commands");
		assert.ok(real.extensionEvents.has("tool_call"), "the tool_call event");
		assert.ok(real.keybindingIds.has("app.interrupt"), "an app keybinding");
		assert.ok(real.npmScripts.get(real.rootPackage)?.has("check"), "the root check script");
		const hostInit = real.snapshotFlags.get("host init");
		assert.ok(
			hostInit?.has("--expect-raw-sha256") && hostInit.has("--worktree"),
			"a host verb takes its command's flags, those a parser names through a constant, and --worktree",
		);
		assert.ok(real.snapshotFlags.get("host fetch")?.has("--expect-compact-sha256"), "a flag with digits");
	});
});
