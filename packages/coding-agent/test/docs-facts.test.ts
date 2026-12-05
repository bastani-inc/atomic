import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import {
	type CodeFacts,
	checkDocs,
	collectCodeFacts,
	type DocFile,
	type Exceptions,
	type Finding,
	headingSlug,
	type SettingFact,
} from "../scripts/check-docs-facts.ts";

const DOCS = "packages/coding-agent/docs";

function facts(overrides: Partial<CodeFacts> = {}): CodeFacts {
	return {
		settings: new Map<string, SettingFact>(),
		cliFlags: new Set(),
		subcommands: new Set(),
		subcommandActions: new Set(),
		snapshotFlags: new Map(),
		worktreeSubcommands: new Set(),
		envVars: new Set(),
		testEnvVars: new Set(),
		rpcCommands: new Set(),
		slashCommands: new Set(),
		extensionEvents: new Set(),
		keybindingIds: new Set(),
		npmScripts: new Map([["root", new Set<string>()]]),
		rootPackage: "root",
		fileExists: () => true,
		...overrides,
	};
}

function setting(defaultValue: unknown, values: string[] = [], extra: Partial<SettingFact> = {}): SettingFact {
	return { defaultValue, values, open: false, hasChildren: false, deprecated: false, ...extra };
}

function check(codeFacts: CodeFacts, docs: DocFile[], exceptions: Exceptions = {}): Finding[] {
	return checkDocs(codeFacts, docs, exceptions);
}

function only(findings: Finding[], kind: string): string[] {
	return findings.filter((finding) => finding.check === kind).map((finding) => `${finding.line}: ${finding.message}`);
}

describe("docs facts check", () => {
	describe("anchors", () => {
		const target: DocFile = {
			path: `${DOCS}/settings.md`,
			text: '# Settings\n\n## What\'s next\n\n## Retry settings {#retry}\n\n<div id="legacy-anchor"></div>\n',
		};

		it("accepts a heading slug, a {#id} and an id attribute", () => {
			const page: DocFile = {
				path: `${DOCS}/guide.md`,
				text: "See [next](/settings#whats-next), [retry](/settings#retry), and [old](/settings#legacy-anchor).\n",
			};
			assert.deepEqual(only(check(facts(), [target, page]), "anchor"), []);
		});

		it("reports a fragment that matches no heading on the target page", () => {
			const page: DocFile = { path: `${DOCS}/guide.md`, text: "Intro.\n\nSee [retry](/settings#retries).\n" };
			assert.deepEqual(only(check(facts(), [target, page]), "anchor"), [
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
			const findings = check(codeFacts, [doc]);
			assert.deepEqual(
				[...only(findings, "setting"), ...only(findings, "setting default"), ...only(findings, "setting values")],
				[],
			);
		});

		it("reports an unknown key, a wrong default and a wrong list of values", () => {
			const doc: DocFile = {
				path: `${DOCS}/settings.md`,
				text: table(
					'| `retry.maxRetry` | number | `3` | Typo |\n| `retry.maxRetries` | number | `5` | Wrong default |\n| `transport` | `"auto" \\| "sse"` | `"auto"` | Missing a value |\n| `theme` | string | `"dark"` | Runtime default |\n',
				),
			};
			const findings = check(codeFacts, [doc]);
			assert.equal(only(findings, "setting").length, 1);
			assert.match(only(findings, "setting")[0]!, /`retry.maxRetry` is not a key/);
			assert.deepEqual(only(findings, "setting default"), [
				"4: `retry.maxRetries` is documented with default 5, but the code default is 3.",
			]);
			assert.deepEqual(only(findings, "setting values"), [
				"5: `transport` lists auto, sse, but the schema accepts auto, sse, websocket.",
			]);
		});

		it("skips a table of another file's options", () => {
			const doc: DocFile = {
				path: `${DOCS}/intercom/reference.md`,
				text: table(
					"| `confirmSend` | boolean | `false` | Intercom option |\n| `group` | string | None | Intercom option |\n",
				),
			};
			assert.deepEqual(only(check(codeFacts, [doc]), "setting"), []);
		});

		it("requires every schema key on settings.md, counting keys a parent row names", () => {
			const coverage = facts({
				settings: new Map([
					["s3", setting(undefined, [], { hasChildren: true })],
					["s3.region", setting(undefined)],
					["s3.endpoint", setting(undefined)],
				]),
			});
			const doc: DocFile = { path: `${DOCS}/settings.md`, text: "| `s3` | object | None | Options: `region`. |\n" };
			assert.deepEqual(
				only(check(coverage, [doc]), "setting coverage").map((line) => line.split(" is in")[0]),
				["1: Setting `s3.endpoint`"],
			);
		});
	});

	describe("atomic commands and flags", () => {
		const codeFacts = facts({
			subcommands: new Set(["storage", "snapshots"]),
			subcommandActions: new Set(["storage status", "snapshots save"]),
			cliFlags: new Set(["--json", "--worktree", "--force"]),
			snapshotFlags: new Map([["save", new Set(["--json"])]]),
			worktreeSubcommands: new Set(["save"]),
		});

		it("accepts a dispatched command, its action and its flags", () => {
			const doc: DocFile = {
				path: `${DOCS}/storage.md`,
				text: "```bash\natomic storage status --json\natomic snapshots save --worktree DIR --json\n```\n",
			};
			const findings = check(codeFacts, [doc]);
			assert.deepEqual([...only(findings, "subcommand"), ...only(findings, "flag")], []);
		});

		it("reports an unknown command, action or flag, and a flag the snapshots subcommand doesn't parse", () => {
			const doc: DocFile = {
				path: `${DOCS}/storage.md`,
				text: "Run `atomic storage stats`, `atomic stash`, `atomic storage status --verbose`, and `atomic snapshots save --force`.\n",
			};
			const findings = check(codeFacts, [doc]);
			assert.deepEqual(only(findings, "subcommand"), [
				"1: `atomic storage stats` is not an action of `atomic storage` in its help text or parser.",
				"1: `atomic stash` is not a command the CLI dispatches.",
			]);
			assert.deepEqual(only(findings, "flag"), [
				"1: `--verbose` is not parsed anywhere in the CLI.",
				"1: `atomic snapshots save` doesn't accept `--force`.",
			]);
		});

		it("skips commands in lines about removed features and names listed as exceptions", () => {
			const doc: DocFile = {
				path: `${DOCS}/storage.md`,
				text: "`atomic storage adopt` was removed.\n\nRun `atomic storage self`.\n",
			};
			const findings = check(codeFacts, [doc], { commands: { "storage self": "An alias the parser accepts." } });
			assert.deepEqual(only(findings, "subcommand"), []);
		});
	});

	describe("environment variables", () => {
		const codeFacts = facts({ envVars: new Set(["ATOMIC_DEBUG"]), testEnvVars: new Set(["ATOMIC_TEST_HOOK"]) });

		it("accepts read variables, their PI_ aliases, test-only names, removed ones, and exceptions", () => {
			const doc: DocFile = {
				path: "CONTRIBUTING.md",
				text: "Set `ATOMIC_DEBUG` or `PI_DEBUG`, or `ATOMIC_TEST_HOOK` in tests.\n\nUnset `ATOMIC_OLD_THING`; it was removed.\n\nPick `ATOMIC_DB_PASSWORD`.\n",
			};
			const findings = check(codeFacts, [doc], {
				env: { ATOMIC_DB_PASSWORD: "An example name the reader chooses." },
			});
			assert.deepEqual(only(findings, "env"), []);
		});

		it("reports a variable the source never reads", () => {
			const doc: DocFile = { path: `${DOCS}/environment-variables.md`, text: "| `ATOMIC_DEBUGG` | Typo |\n" };
			assert.deepEqual(only(check(codeFacts, [doc]), "env"), [
				"1: `ATOMIC_DEBUGG` is not read anywhere in the source.",
			]);
		});

		it("requires every read variable in some doc unless it's an internal exception or a test hook", () => {
			const coverage = facts({
				envVars: new Set(["ATOMIC_DEBUG", "ATOMIC_CHILD_MARKER", "ATOMIC_TEST_X", "ATOMIC_NEW"]),
			});
			const doc: DocFile = { path: `${DOCS}/environment-variables.md`, text: "`ATOMIC_DEBUG`\n" };
			const findings = check(coverage, [doc], { internalEnv: { ATOMIC_CHILD_MARKER: "Internal, not for users." } });
			assert.deepEqual(
				only(findings, "env coverage").map((line) => line.split(" is read")[0]),
				["1: `ATOMIC_NEW`"],
			);
		});
	});

	describe("RPC commands", () => {
		const codeFacts = facts({ rpcCommands: new Set(["prompt", "get_state", "open_panel"]) });

		it("accepts headings for public commands and an internal note for the rest", () => {
			const doc: DocFile = {
				path: `${DOCS}/rpc/protocol.md`,
				text: "## Commands\n\n#### prompt\n\n#### get_state\n\nInternal commands on the `RpcCommand` union: `open_panel`.\n\n## Events\n",
			};
			assert.deepEqual(only(check(codeFacts, [doc]), "rpc"), []);
		});

		it("reports a heading the union lacks and a union member with no heading", () => {
			const doc: DocFile = {
				path: `${DOCS}/rpc/protocol.md`,
				text: "## Commands\n\n#### prompt\n\n#### get_status\n",
			};
			assert.deepEqual(only(check(codeFacts, [doc]), "rpc"), [
				"5: `get_status` is not in the RpcCommand union.",
				'1: RPC command `get_state` has no heading under "## Commands" and isn\'t listed as internal.',
				'1: RPC command `open_panel` has no heading under "## Commands" and isn\'t listed as internal.',
			]);
		});
	});

	describe("slash commands, extension events and keybindings", () => {
		it("reports an unknown slash command unless an exception explains it", () => {
			const doc: DocFile = {
				path: `${DOCS}/slash-commands.md`,
				text: "| Command | Use |\n| --- | --- |\n| `/model` | Pick |\n| `/modle` | Typo |\n| `/clear` | Extension |\n",
			};
			const findings = check(facts({ slashCommands: new Set(["model"]) }), [doc], {
				slashCommands: { clear: "An example extension command." },
			});
			assert.deepEqual(only(findings, "slash command"), [
				"4: `/modle` is not a built-in, bundled or registered command.",
			]);
		});

		it("checks event headings both ways", () => {
			const doc: DocFile = {
				path: `${DOCS}/extensions/events.md`,
				text: "### session_start\n\n### session_begin\n",
			};
			assert.deepEqual(
				only(check(facts({ extensionEvents: new Set(["session_start", "tool_call"]) }), [doc]), "event"),
				[
					"3: `session_begin` is not an ExtensionAPI.on event.",
					"1: Extension event `tool_call` is not documented here.",
				],
			);
		});

		it("reports an unknown keybinding ID", () => {
			const doc: DocFile = {
				path: `${DOCS}/keybindings.md`,
				text: "| Keybinding ID | Default | Description |\n| --- | --- | --- |\n| `app.clear` | `ctrl+c` | Clear |\n| `app.clean` | `ctrl+c` | Typo |\n",
			};
			assert.deepEqual(only(check(facts({ keybindingIds: new Set(["app.clear"]) }), [doc]), "keybinding"), [
				"4: `app.clean` is not a keybinding ID.",
			]);
		});
	});

	describe("npm scripts and repository paths", () => {
		const codeFacts = facts({
			npmScripts: new Map([
				["root", new Set(["check", "build"])],
				["@scope/agent", new Set(["generate:schemas"])],
			]),
			fileExists: (file) =>
				["CONTRIBUTING.md", "packages/agent/scripts/build.mjs", "scripts/release.ts"].includes(file),
		});

		it("accepts scripts and paths that exist", () => {
			const doc: DocFile = {
				path: "packages/agent/README.md",
				text: "Run `npm run check` and `npm run generate:schemas --workspace=@scope/agent`. See [the guide](../../CONTRIBUTING.md), `scripts/build.mjs` and `scripts/release.ts`.\n",
			};
			const findings = check(codeFacts, [doc]);
			assert.deepEqual([...only(findings, "npm script"), ...only(findings, "path")], []);
		});

		it("reports a missing script or path, and ignores code samples and the docs site's example paths", () => {
			const doc: DocFile = {
				path: "packages/agent/README.md",
				text: 'Run `npm run lint`. See [setup](../../SETUP.md).\n\n```ts\nbash({ command: "npm run e2e" });\n```\n',
			};
			const findings = check(codeFacts, [doc]);
			assert.deepEqual(only(findings, "npm script"), ["1: `npm run lint` names no script in any package.json."]);
			assert.deepEqual(only(findings, "path"), ["1: `SETUP.md` doesn't exist in the repository."]);
			const guide: DocFile = { path: `${DOCS}/packages.md`, text: "Create `packages/review-kit`.\n" };
			assert.deepEqual(only(check(codeFacts, [guide]), "path"), []);
		});
	});

	it("reports an exception nothing needs any more", () => {
		const doc: DocFile = { path: `${DOCS}/environment-variables.md`, text: "`ATOMIC_DEBUG`\n" };
		const findings = check(facts({ envVars: new Set(["ATOMIC_DEBUG"]) }), [doc], {
			env: { ATOMIC_GONE: "Was an example." },
			internalEnv: { ATOMIC_DEBUG: "Now documented." },
		});
		assert.deepEqual(only(findings, "stale exception"), [
			"1: The env exception for `ATOMIC_GONE` is no longer needed. Remove it.",
			"1: The internalEnv exception for `ATOMIC_DEBUG` is no longer needed. Remove it.",
		]);
	});

	it("reads the CLI, settings, RPC, environment and command facts from this repository", () => {
		const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
		const real = collectCodeFacts(repoRoot);
		assert.ok(real.cliFlags.has("--model"), "the --model flag");
		assert.ok(real.subcommands.has("install"), "the install subcommand");
		assert.equal(real.settings.get("retry.maxRetries")?.defaultValue, 3);
		assert.ok(real.rpcCommands.has("prompt"), "the prompt RPC command");
		assert.ok(real.envVars.has("ATOMIC_CODING_AGENT_DIR"), "a variable built from the prefix");
		assert.ok(real.slashCommands.has("model") && real.slashCommands.has("debug"), "built-in and unlisted commands");
		assert.ok(real.extensionEvents.has("tool_call"), "the tool_call event");
		assert.ok(real.keybindingIds.has("app.interrupt"), "an app keybinding");
		assert.ok(real.npmScripts.get(real.rootPackage)?.has("check"), "the root check script");
	});
});
