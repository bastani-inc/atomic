import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, test, vi } from "vitest";
import {
	exitOnDecisionConfigError,
	loadStartupFailureRedaction,
} from "../../packages/coding-agent/src/cli/settings-startup.js";
import { DecisionConfigError } from "../../packages/coding-agent/src/core/decision/errors.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import { clearDeprecationWarningsForTests } from "../../packages/coding-agent/src/utils/deprecation.js";

// As in a session, which loads the redaction of startup reports as it starts: without it, a report shows fixed words.
beforeAll(() => loadStartupFailureRedaction());

const directories: string[] = [];

function workspace(global?: object, project?: object): { cwd: string; agentDir: string } {
	const root = mkdtempSync(join(tmpdir(), "atomic-decision-rename-"));
	directories.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".atomic"), { recursive: true });
	if (global) writeFileSync(join(agentDir, "settings.json"), JSON.stringify(global));
	if (project) writeFileSync(join(cwd, ".atomic", "settings.json"), JSON.stringify(project));
	return { cwd, agentDir };
}

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	vi.restoreAllMocks();
	clearDeprecationWarningsForTests();
});

test("decisionModel loads, and other load failures stay recorded warnings", () => {
	const { cwd, agentDir } = workspace({ decisionModel: "typesafe/jev-latest" });
	assert.equal(SettingsManager.create(cwd, agentDir).getDecisionModel(), "typesafe/jev-latest");
	writeFileSync(join(agentDir, "settings.json"), "{ not json");
	const broken = SettingsManager.create(cwd, agentDir);
	assert.equal(broken.drainErrors().length, 1);
});

test("CLI startup prints an invalid-setting message and hint once and exits 1 without a stack", () => {
	const printed: string[] = [];
	const exits: number[] = [];
	const io = {
		error: (text: string) => printed.push(text),
		exit: (code: number): never => {
			exits.push(code);
			throw new Error(`exit ${code}`);
		},
	};
	const failure = new DecisionConfigError({
		code: "invalid-setting",
		source: "settings",
		field: "decisionModel",
		scope: "global",
	});
	assert.throws(() => exitOnDecisionConfigError(failure, io), /exit 1/);
	assert.deepEqual(exits, [1]);
	assert.equal(printed.length, 1);
	assert.ok(printed[0]!.endsWith(failure.message));
	assert.doesNotMatch(printed[0]!, /\n\s+at /);
});

test("CLI startup writes to stderr and exits the process by default", () => {
	const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
	const exitSpy = vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
		throw new Error(`process exit ${code}`);
	});
	assert.throws(
		() =>
			exitOnDecisionConfigError(
				new DecisionConfigError({ code: "invalid-setting", source: "settings", field: "decisionModel" }),
			),
		/process exit 1/,
	);
	assert.equal(errorSpy.mock.calls.length, 1);
	assert.match(errorSpy.mock.calls[0]![0], /Invalid decision model setting/);
	assert.deepEqual(exitSpy.mock.calls, [[1]]);
});

test("CLI startup rethrows any other failure untouched", () => {
	const io = {
		error: () => assert.fail("nothing to print"),
		exit: (): never => assert.fail("no exit"),
	};
	const unrelated = new TypeError("storage exploded");
	assert.throws(
		() => exitOnDecisionConfigError(unrelated, io),
		(error: unknown) => error === unrelated,
	);
	assert.throws(
		() => exitOnDecisionConfigError("text", io),
		(error: unknown) => error === "text",
	);
});
