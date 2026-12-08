// Checks the release gate decision and that the manifest names only files that exist.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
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

/**
 * The repository files that a release gate test reads directly: its relative imports, and the string literals that name a
 * file under `test/fixtures` by its repository path or by its name.
 */
function directInputs(file) {
	const source = readFileSync(join(root, file), "utf8");
	const isFile = (path) => existsSync(path) && statSync(path).isFile();
	const inputs = new Set();
	for (const [, specifier] of source.matchAll(/(?:from\s+|import\()\s*"(\.[^"]+)"/g)) {
		const path = resolve(root, dirname(file), specifier);
		const found = [path, path.replace(/\.js$/, ".ts"), path.replace(/\.mjs$/, ".mts")].find(isFile);
		if (found !== undefined) inputs.add(relative(root, found).replaceAll("\\", "/"));
	}
	const fixtures = new Set(readdirSync(join(root, "test/fixtures")));
	for (const [, literal] of source.matchAll(/"([^"\s]+)"/g)) {
		if (literal.startsWith("test/fixtures/") && isFile(join(root, literal))) inputs.add(literal);
		else if (fixtures.has(literal) && isFile(join(root, "test/fixtures", literal)))
			inputs.add(`test/fixtures/${literal}`);
	}
	return inputs;
}

test("each helper or fixture that a release gate test reads directly is a trigger", () => {
	const inputs = releaseGateTests.flatMap((file) => [...directInputs(file)].map((input) => [file, input]));
	assert.ok(inputs.some(([, input]) => input === "test/fixtures/consumer-parity.mjs"));
	for (const [file, input] of inputs) assert.notEqual(matchingTrigger(input), undefined, `${file} reads ${input}`);
});

test("a renamed file counts at its old path and its new path", () => {
	const workflow = readFileSync(join(root, ".github/workflows/test.yml"), "utf8");
	assert.match(workflow, /git diff --name-only --no-renames -z HEAD\^1 HEAD/);
	assert.match(workflow, /release-gate-tests\.mjs decide -z /);
	assert.equal(
		decide({ event: "pull_request", headRef: "fix/x", changedPaths: ["install.sh", "installer.sh"] }).run,
		true,
	);
	assert.equal(decide({ event: "pull_request", headRef: "fix/x", changedPaths: ["installer.sh"] }).run, false);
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
	assert.match(included.stderr, /a changed path matches a trigger/);
	assert.doesNotMatch(included.stderr, /package-lock/);
	assert.equal(run("", "--event", "push", "--head-ref", "").stdout, "run\n");
	assert.equal(spawnSync(process.execPath, [script], { encoding: "utf8" }).status, 2);
});

test("with -z, a path that git quotes still reaches the matcher unchanged", (t) => {
	const repository = mkdtempSync(join(tmpdir(), "atomic-release-gate-"));
	t.after(() => rmSync(repository, { recursive: true, force: true }));
	const git = (...args) =>
		spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
			cwd: repository,
		});
	assert.equal(git("init", "-q").status, 0);
	writeFileSync(join(repository, "README.md"), "base\n");
	assert.equal(git("add", ".").status, 0);
	assert.equal(git("commit", "-q", "-m", "base").status, 0);
	const path = "packages/coding-agent/src/utils/größe-update.ts";
	mkdirSync(join(repository, dirname(path)), { recursive: true });
	writeFileSync(join(repository, path), "export {};\n");
	assert.equal(git("add", ".").status, 0);
	assert.equal(git("commit", "-q", "-m", "change").status, 0);
	const quoted = git("-c", "core.quotePath=true", "diff", "--name-only", "HEAD^1", "HEAD").stdout.toString("utf8");
	assert.equal(quoted, '"packages/coding-agent/src/utils/gr\\303\\266\\303\\237e-update.ts"\n');
	const changed = git(
		"-c",
		"core.quotePath=true",
		"diff",
		"--name-only",
		"--no-renames",
		"-z",
		"HEAD^1",
		"HEAD",
	).stdout;
	assert.equal(changed.toString("utf8"), `${path}\0`);
	const decided = spawnSync(
		process.execPath,
		[script, "decide", "-z", "--event", "pull_request", "--head-ref", "fix/x"],
		{
			input: changed,
			encoding: "utf8",
		},
	);
	assert.equal(decided.stdout, "run\n");
});

test("a path with a line break matches, and the reason names no path, branch or pattern", () => {
	const path = "scripts/part-one\npart-two.mjs";
	assert.equal(matchingTrigger(path), "scripts/**");
	assert.equal(decide({ event: "pull_request", headRef: "fix/x", changedPaths: ["docs/a\nb.md"] }).run, false);
	const decided = spawnSync(
		process.execPath,
		[script, "decide", "-z", "--event", "pull_request", "--head-ref", "release/::warning::x"],
		{ input: `docs/ci.md\0${path}\0::error::y\0`, encoding: "utf8" },
	);
	assert.equal(decided.stdout, "run\n");
	assert.equal(decided.stderr, "Release gate tests run: the head branch is a release branch.\n");
	const matched = spawnSync(
		process.execPath,
		[script, "decide", "-z", "--event", "pull_request", "--head-ref", "fix/x"],
		{
			input: `docs/ci.md\0${path}\0::error::y\0`,
			encoding: "utf8",
		},
	);
	assert.equal(matched.stderr, "Release gate tests run: a changed path matches a trigger.\n");
});
