import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, describe, test } from "vitest";
import { type Args, insertForcedOptionsBeforeTerminator, parseArgs } from "../src/cli/args.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import {
	ENGINE_SESSION_STORAGE_FLAG,
	resolveSessionStore,
	takeEngineSessionStorageArg,
} from "../src/core/session-storage.js";
import type { SessionStore } from "../src/core/storage/session/types.js";
import { buildInteractiveEngineArgs } from "../src/modes/interactive-engine/engine-args.ts";
import { INTERACTIVE_ENGINE_PROTOCOL_VERSION } from "../src/modes/interactive-engine/protocol.ts";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";
import { restartCliArgs } from "../src/modes/rpc/rpc-client-process.js";
import { isHeadlessInvocation } from "../src/utils/heap-relaunch.ts";
import {
	hasInteractiveEngineBootstrapArg,
	INTERACTIVE_ENGINE_BOOTSTRAP_FLAG,
	takeInteractiveEngineBootstrapArg,
} from "../src/utils/interactive-engine-bootstrap.ts";

const BOOTSTRAP = INTERACTIVE_ENGINE_BOOTSTRAP_FLAG;
const STORAGE = ENGINE_SESSION_STORAGE_FLAG;
const BOOTSTRAP_PATH = "/engine-bootstrap/bootstrap.json";

const ADVERSARIAL_TOKENS = [
	"--approve",
	"--no-approve",
	"-a",
	"-na",
	"--system-prompt",
	"--provider",
	"--fallback-models",
	"--models",
	"--probe",
	"--probe=--approve",
	"--approve=",
	"--system-prompt=x",
	BOOTSTRAP,
	`${BOOTSTRAP}=/p`,
	STORAGE,
	"/p",
	JSON.stringify({ kind: "sqlite", path: "/argv/store.sqlite" }),
	" --approve",
	"-c",
	"--session",
	"--no-session",
	"--",
	"x",
	"@f",
	"",
];
const RPC_ENTRY_TOKENS = [...ADVERSARIAL_TOKENS, "--mode", "json", "--session-dir", "--name", "-p"];
const MAX_HOST_ARGS = 3;
const MIN_ENGINE_COMMAND_LINES = 100_000;

const FORWARDED_OPTIONS = [
	"projectTrustOverride",
	"provider",
	"model",
	"thinking",
	"systemPrompt",
	"appendSystemPrompt",
	"models",
	"fallbackModels",
	"noFallback",
	"tools",
	"excludeTools",
	"noTools",
	"noBuiltinTools",
	"noExtensions",
	"noBuiltinExtensions",
	"noMcp",
	"noSkills",
	"noPromptTemplates",
	"noThemes",
	"noContextFiles",
	"offline",
	"debug",
	"verbose",
	"storage",
] as const satisfies readonly (keyof Args)[];

const RESTARTS: ReadonlyArray<readonly [string | undefined, string | undefined]> = [
	["restarted-id", undefined],
	["moved-id", "/moved/sessions"],
	[undefined, undefined],
];

function* hostCommandLines(length: number, tokens: readonly string[] = ADVERSARIAL_TOKENS): Generator<string[]> {
	let layer: string[][] = [[]];
	yield [];
	for (let size = 1; size <= length; size++) {
		layer = layer.flatMap((prefix) => tokens.map((token) => [...prefix, token]));
		yield* layer;
	}
}

function parseOutcome(argv: string[]): Args | string {
	try {
		return parseArgs(argv);
	} catch (error) {
		return (error as Error).message;
	}
}

function engineCommandLine(engineArgs: readonly string[]): string[] {
	return ["--mode", "rpc", ...engineArgs, BOOTSTRAP, BOOTSTRAP_PATH];
}

function readCommandLine(argv: readonly string[]) {
	const bootstrap = takeInteractiveEngineBootstrapArg(argv);
	const storage = takeEngineSessionStorageArg(bootstrap.args);
	return { bootstrapPath: bootstrap.path, sessionStorage: storage.sessionStorage, args: storage.args };
}

function optionsDifference(host: Args, engine: Args): string | undefined {
	for (const option of FORWARDED_OPTIONS) {
		if (JSON.stringify(engine[option]) !== JSON.stringify(host[option])) {
			return `${option}: host ${JSON.stringify(host[option])}, engine ${JSON.stringify(engine[option])}`;
		}
	}
	if (
		host.unknownFlags.size !== engine.unknownFlags.size ||
		[...host.unknownFlags].some(([name, value]) => engine.unknownFlags.get(name) !== value)
	) {
		return `unknown flags: host ${JSON.stringify([...host.unknownFlags])}, engine ${JSON.stringify([...engine.unknownFlags])}`;
	}
	if (engine.diagnostics.length > 0) return `diagnostics ${JSON.stringify(engine.diagnostics)}`;
	if (engine.mode !== "rpc" || engine.messages.length > 0 || engine.fileArgs.length > 0) return "mode or messages";
	return undefined;
}

function engineDifference(
	host: Args,
	engineArgs: readonly string[],
	expected: { sessionId: string | undefined; sessionDir?: string; storagePath: string | undefined },
): string | undefined {
	const read = readCommandLine(engineCommandLine(engineArgs));
	if (read.bootstrapPath !== BOOTSTRAP_PATH) return `bootstrap ${read.bootstrapPath}`;
	if (read.sessionStorage?.path !== expected.storagePath) return `storage ${JSON.stringify(read.sessionStorage)}`;
	const others = expected.storagePath === undefined ? engineArgs : engineArgs.slice(2);
	if (JSON.stringify(read.args) !== JSON.stringify(["--mode", "rpc", ...others])) {
		return `taking the private arguments changed the others: ${JSON.stringify(read.args)}`;
	}
	let engine: Args;
	try {
		engine = parseArgs(read.args);
	} catch (error) {
		return `parse threw ${(error as Error).message}`;
	}
	const difference = optionsDifference(host, engine);
	if (difference) return difference;
	if (engine.session !== expected.sessionId || engine.noSession !== (expected.sessionId === undefined || undefined)) {
		return `session ${engine.session}, noSession ${engine.noSession}`;
	}
	if (expected.sessionDir !== undefined && engine.sessionDir !== expected.sessionDir) {
		return `session directory ${engine.sessionDir}`;
	}
	return undefined;
}

describe("interactive engine command line", () => {
	let root: string;
	let sqlitePath: string;
	const managers: Array<{ name: string; manager: SessionManager; storagePath: string | undefined }> = [];
	const stores: SessionStore[] = [];

	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), "engine-argv-"));
		sqlitePath = join(root, "sessions.sqlite");
		const sqlite = await resolveSessionStore(root, { sessionStore: { kind: "sqlite", path: sqlitePath } });
		const jsonl = await resolveSessionStore(root, { sessionStore: { kind: "jsonl", dir: join(root, "jsonl") } });
		stores.push(sqlite, jsonl);
		managers.push(
			{ name: "unsaved", manager: SessionManager.inMemory(root), storagePath: undefined },
			{
				name: "SQLite",
				manager: await SessionManager.create(sqlite, root, { id: "sqlite-id" }),
				storagePath: sqlitePath,
			},
			{
				name: "JSONL",
				manager: await SessionManager.create(jsonl, root, { id: "jsonl-id" }),
				storagePath: undefined,
			},
		);
	});

	afterAll(async () => {
		for (const store of stores) await store.close();
		rmSync(root, { recursive: true, force: true });
	});

	test("the engine and every engine restarted from it read exactly the options the host parsed (#7001)", () => {
		const differences: string[] = [];
		let checked = 0;
		for (const hostArgv of hostCommandLines(MAX_HOST_ARGS)) {
			let host: Args;
			try {
				host = parseArgs(readCommandLine(hostArgv).args);
			} catch {
				continue;
			}
			if (host.diagnostics.some((diagnostic) => diagnostic.type === "error")) continue;
			for (const { name, manager, storagePath } of managers) {
				const report = (stage: string, difference: string | undefined) => {
					checked++;
					if (difference) differences.push(`${JSON.stringify(hostArgv)} ${name} ${stage}: ${difference}`);
				};
				const engineArgs = buildInteractiveEngineArgs(host, manager, {});
				const sessionId = host.noSession || !manager.isPersisted() ? undefined : manager.getSessionId();
				report("start", engineDifference(host, engineArgs, { sessionId, storagePath }));
				for (const [restartId, restartDir] of RESTARTS) {
					const restarted = restartCliArgs(engineArgs, restartId, restartDir);
					const kept = restartId !== undefined && restartDir === undefined ? storagePath : undefined;
					report(
						"restart",
						engineDifference(host, restarted, {
							sessionId: restartId,
							sessionDir: restartDir,
							storagePath: kept,
						}),
					);
					report(
						"second restart",
						engineDifference(host, restartCliArgs(restarted, "again-id"), {
							sessionId: "again-id",
							storagePath: kept,
						}),
					);
				}
			}
		}
		assert.ok(checked > MIN_ENGINE_COMMAND_LINES, `checked ${checked}`);
		assert.deepEqual(differences.slice(0, 10), []);
	});

	test("a private argument is honored only where a host puts it, and never as another option's value (#7001)", () => {
		const misread: string[] = [];
		for (const argv of hostCommandLines(MAX_HOST_ARGS)) {
			const last = argv.length - 2;
			const bootstrap = takeInteractiveEngineBootstrapArg(argv);
			const bootstrapPlaced = last >= 0 && argv[last] === BOOTSTRAP;
			if (
				bootstrap.path !== (bootstrapPlaced ? argv[last + 1] : undefined) ||
				hasInteractiveEngineBootstrapArg(argv) !== bootstrapPlaced ||
				JSON.stringify(bootstrap.args) !== JSON.stringify(bootstrapPlaced ? argv.slice(0, last) : argv)
			) {
				misread.push(`bootstrap ${JSON.stringify(argv)}`);
			}
			const storagePlaced = argv[0] === STORAGE;
			let storage: ReturnType<typeof takeEngineSessionStorageArg>;
			try {
				storage = takeEngineSessionStorageArg(argv);
			} catch {
				if (!storagePlaced) misread.push(`storage threw ${JSON.stringify(argv)}`);
				continue;
			}
			if (
				(storage.sessionStorage !== undefined) !== storagePlaced ||
				JSON.stringify(storage.args) !== JSON.stringify(storagePlaced ? argv.slice(2) : argv)
			) {
				misread.push(`storage ${JSON.stringify(argv)}`);
			}
		}
		assert.deepEqual(misread.slice(0, 10), []);
	});

	test("an explicit --no-approve stays in effect when the bootstrap flag is the value of another option (#7001)", () => {
		const read = readCommandLine(["--no-session", "--system-prompt", `${BOOTSTRAP}=/p`, "--no-approve"]);
		assert.equal(read.bootstrapPath, undefined);
		const parsed = parseArgs(read.args);
		assert.equal(parsed.projectTrustOverride, false);
		assert.equal(parsed.systemPrompt, `${BOOTSTRAP}=/p`);
	});

	test("a print run whose system prompt is the bootstrap flag still relaunches as a headless run (#7001)", () => {
		const terminal = { stdinIsTTY: true, stdoutIsTTY: true };
		assert.equal(isHeadlessInvocation(["--system-prompt", BOOTSTRAP, "-p", "hi"], terminal), true);
		assert.equal(isHeadlessInvocation(["--mode", "rpc", BOOTSTRAP, BOOTSTRAP_PATH], terminal), false);
	});

	test("--fallback-models refuses a list whose first model looks like an option (#7001)", () => {
		for (const value of [" --approve", ",-x", " -x,a/b"]) {
			const parsed = parseArgs(["--fallback-models", value]);
			assert.equal(parsed.fallbackModels, undefined, value);
			assert.deepEqual(
				parsed.diagnostics.filter((diagnostic) => diagnostic.type === "error").map(({ message }) => message),
				["--fallback-models requires a comma-separated list of provider/model IDs"],
				value,
			);
		}
		assert.deepEqual(parseArgs(["--fallback-models", "a/b, -c"]).fallbackModels, ["a/b", "-c"]);
	});
});

describe("RPC entry command line", () => {
	test("the forced --mode rpc takes effect and every caller argument keeps the meaning parseArgs gave it (#7001)", () => {
		const differences: string[] = [];
		for (const argv of hostCommandLines(MAX_HOST_ARGS, RPC_ENTRY_TOKENS)) {
			const caller = parseOutcome(argv);
			const forced = parseOutcome(insertForcedOptionsBeforeTerminator(argv, ["--mode", "rpc"]));
			if (typeof caller === "string" || typeof forced === "string") {
				if (caller !== forced) differences.push(`${JSON.stringify(argv)}: ${JSON.stringify([caller, forced])}`);
				continue;
			}
			if (
				forced.mode !== "rpc" ||
				!isDeepStrictEqual({ ...forced, mode: undefined }, { ...caller, mode: undefined })
			) {
				differences.push(`${JSON.stringify(argv)}: mode ${forced.mode}, trust ${forced.projectTrustOverride}`);
			}
		}
		assert.deepEqual(differences.slice(0, 10), []);
	});

	test("a caller's --no-approve after a system prompt of -- stays an option (#7001)", () => {
		const parsed = parseArgs(
			insertForcedOptionsBeforeTerminator(["--system-prompt", "--", "--no-approve"], ["--mode", "rpc"]),
		);
		assert.equal(parsed.mode, "rpc");
		assert.equal(parsed.systemPrompt, "--");
		assert.equal(parsed.projectTrustOverride, false);
		assert.deepEqual(parsed.messages, []);
	});
});

describe("interactive engine started by an RPC client", () => {
	let root: string;

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "engine-argv-spawn-"));
	});

	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	test("the engine it starts and restarts reads the options its host parsed (#7001)", async () => {
		const record = join(root, "argv.jsonl");
		const script = join(root, "engine.mjs");
		writeFileSync(
			script,
			`import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
send({ type: "engine_ready", protocolVersion: ${INTERACTIVE_ENGINE_PROTOCOL_VERSION}, pid: process.pid });
send({ type: "engine_bound" });
process.stdin.resume();
`,
		);
		const host = parseArgs([
			"--no-session",
			"--no-approve",
			"--probe=--approve",
			"--provider",
			"-c",
			"--model",
			"--approve",
		]);
		assert.equal(host.projectTrustOverride, false);
		const engineArgs = buildInteractiveEngineArgs(host, SessionManager.inMemory(root), {});
		const client = new RpcClient({
			cliPath: script,
			runtimeExecutable: process.execPath,
			cwd: root,
			args: engineArgs,
			interactiveEngine: { onDiagnostic: () => {} },
		});
		try {
			await client.start();
			await client.restart("restarted-id");
		} finally {
			await client.stop();
		}
		const [started, restarted] = readFileSync(record, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as string[]);
		assert.deepEqual(started!.slice(0, -1), engineCommandLine(engineArgs).slice(0, -1));
		assert.deepEqual(
			restarted!.slice(0, -1),
			engineCommandLine(restartCliArgs(engineArgs, "restarted-id")).slice(0, -1),
		);
		for (const argv of [started!, restarted!]) {
			const read = readCommandLine(argv);
			assert.equal(read.bootstrapPath, argv.at(-1));
			assert.equal(optionsDifference(host, parseArgs(read.args)), undefined);
		}
	});
});
