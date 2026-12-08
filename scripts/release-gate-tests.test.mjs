// Checks the release gate decision and that the manifest names only files that exist.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { decide, globToRegExp, matchingTrigger, releaseGateTests, releaseGateTriggers } from "./release-gate-tests.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(new URL("./release-gate-tests.mjs", import.meta.url));

test("a pattern matches folders with ** and one name with *", () => {
	assert.equal(globToRegExp("**/package.json").test("package.json"), true);
	assert.equal(globToRegExp("**/package.json").test("packages/ai/package.json"), true);
	assert.equal(globToRegExp("**/package.json").test("packages/ai/package.json.bak"), false);
	assert.equal(globToRegExp("scripts/**").test("scripts/build.mjs"), true);
	assert.equal(globToRegExp("scripts/**").test("scripts/release/notes.ts"), true);
	assert.equal(globToRegExp("scripts/**").test("test/scripts/build.mjs"), false);
	assert.equal(globToRegExp("packages/*/scripts/**").test("packages/ai/scripts/generate-models.ts"), true);
	assert.equal(globToRegExp("packages/*/scripts/**").test("packages/ai/src/scripts/x.ts"), false);
	assert.equal(
		globToRegExp("packages/coding-agent/src/**/*update*").test("packages/coding-agent/src/utils/updated-install.ts"),
		true,
	);
	assert.equal(globToRegExp("install.sh").test("install.sh"), true);
	assert.equal(globToRegExp("install.sh").test("installXsh"), false);
});

test("every run that is not a pull request run includes the release gate tests", () => {
	for (const event of ["push", "merge_group", "workflow_dispatch", "schedule"]) {
		assert.equal(decide({ event, headRef: "", changedPaths: ["README.md"] }).run, true, event);
	}
});

test("a pull request from a release branch includes the release gate tests", () => {
	for (const headRef of ["release/0.12.0", "prerelease/0.12.0-alpha.1"]) {
		assert.equal(decide({ event: "pull_request", headRef, changedPaths: ["README.md"] }).run, true, headRef);
	}
	assert.equal(
		decide({ event: "pull_request", headRef: "fix/release/notes", changedPaths: ["README.md"] }).run,
		false,
	);
});

test("a pull request includes the release gate tests only when a changed path matches a trigger", () => {
	const pullRequest = (changedPaths) => decide({ event: "pull_request", headRef: "fix/x", changedPaths });
	assert.equal(pullRequest(["packages/coding-agent/src/core/agent-session.ts", "docs/ci.md"]).run, false);
	assert.equal(pullRequest(["packages/ai/package.json"]).run, true);
	assert.equal(pullRequest(["install.ps1"]).run, true);
	assert.equal(pullRequest(["packages/coding-agent/src/utils/compile-cache.ts"]).run, true);
	assert.equal(pullRequest(["test/unit/published-package-contents.test.ts"]).run, true);
	assert.equal(pullRequest([]).run, true);
});

test("every release gate test is a trigger, so a change to the test runs it", () => {
	for (const file of releaseGateTests) assert.equal(matchingTrigger(file) !== undefined, true, file);
});

test("the manifest names only files that exist", () => {
	for (const file of releaseGateTests) assert.equal(existsSync(join(root, file)), true, file);
	for (const pattern of releaseGateTriggers.filter((pattern) => !/[*?]/.test(pattern))) {
		assert.equal(existsSync(join(root, pattern)), true, pattern);
	}
});

test("the command prints run or skip from the changed paths on standard input", () => {
	const run = (input, ...args) =>
		spawnSync(process.execPath, [script, "decide", ...args], { input, encoding: "utf8" });
	const skipped = run("docs/ci.md\nREADME.md\n", "--event", "pull_request", "--head-ref", "fix/x");
	assert.equal(skipped.status, 0);
	assert.equal(skipped.stdout, "skip\n");
	assert.match(skipped.stderr, /none of the 2 changed paths matches a trigger/);
	const included = run("docs/ci.md\r\npackage-lock.json\r\n", "--event", "pull_request", "--head-ref", "fix/x");
	assert.equal(included.stdout, "run\n");
	assert.match(included.stderr, /package-lock\.json matches the trigger package-lock\.json/);
	assert.equal(run("", "--event", "push", "--head-ref", "").stdout, "run\n");
	assert.equal(spawnSync(process.execPath, [script], { encoding: "utf8" }).status, 2);
});
