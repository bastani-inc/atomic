import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import { createGitEnvironment } from "../../packages/coding-agent/src/utils/git-env.js";
import { bunExecutable, moduleDir, readStreamText, sleep, spawnProcess } from "../helpers/runtime.js";
import { cleanups, makeHarness, makeRepo, namedWorktreePathLock, text } from "./subagents-named-worktree-fixtures.js";

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

test("a missing cwd is refused before launch with the hint about a parallel tool call (#5202)", async () => {
	const repo = makeRepo();
	const harness = makeHarness(repo);
	const missing = join(repo, "..", "not-yet-created");

	const result = await harness.execute({ agent: "worker", task: "t", cwd: missing });

	assert.equal(result.isError, true);
	assert.match(text(result), /cwd does not exist: .*not-yet-created/);
	assert.match(text(result), /parallel tool call in this same turn/);
	assert.match(text(result), /worktree: \{ branch/);
	assert.equal(harness.launches.length, 0);
});

test("a child in a worktree its launch made is marked with the folder the worktree was made from, never the worktree's own path (#7003)", async () => {
	const repo = makeRepo();
	const other = makeRepo();
	const harness = makeHarness(repo);
	const outside = join(repo, "..", "outside-worktree");
	mkdirSync(join(repo, "..", "sibling"));

	const launched = [
		await harness.execute({ agent: "worker", task: "named-outside", worktree: { branch: "outside", path: outside } }),
		await harness.execute({
			worktree: true,
			tasks: [
				{ agent: "worker", task: "isolated-a" },
				{ agent: "worker", task: "isolated-b" },
			],
		}),
		await harness.execute({
			tasks: [
				{ agent: "worker", task: "sibling-cwd", cwd: "../sibling" },
				{ agent: "worker", task: "named-task", worktree: { branch: "task-named" } },
				{ agent: "worker", task: "foreign-task-named", cwd: other, worktree: { branch: "foreign-task" } },
			],
		}),
		await harness.execute({ agent: "worker", task: "foreign-named", cwd: other, worktree: { branch: "foreign" } }),
		await harness.execute({ cwd: other, worktree: true, tasks: [{ agent: "worker", task: "foreign-isolated" }] }),
		await harness.execute({ agent: "worker", task: "own-cwd" }),
	];

	for (const result of launched) assert.equal(result.isError, undefined, text(result));
	const marked = (task: string) => harness.launches.find((launch) => launch.task.includes(task))?.worktreeSource;
	assert.deepEqual(
		[
			"named-outside",
			"isolated-a",
			"isolated-b",
			"named-task",
			"foreign-task-named",
			"foreign-named",
			"foreign-isolated",
			"sibling-cwd",
			"own-cwd",
		].map((task) => [task, marked(task)]),
		[
			["named-outside", repo],
			["isolated-a", repo],
			["isolated-b", repo],
			["named-task", repo],
			["foreign-task-named", other],
			["foreign-named", other],
			["foreign-isolated", other],
			["sibling-cwd", undefined],
			["own-cwd", undefined],
		],
	);
	assert.equal(
		harness.launches.find((launch) => launch.task.includes("named-outside"))?.cwd,
		outside,
		"the named worktree is outside the parent's folder",
	);
	assert.deepEqual(
		["foreign-task-named", "foreign-named", "foreign-isolated"].map((task) => {
			const cwd = harness.launches.find((launch) => launch.task.includes(task))?.cwd;
			return harness.records.find((record) => record.cwd === cwd)?.worktree?.source;
		}),
		[other, other, other],
		"each child's record keeps the folder its worktree was made from, for a restore",
	);
});

test("waiting for named-worktree creation lets the session event loop release the holder (#5202)", async () => {
	const repo = makeRepo();
	const holder = spawnProcess(
		[
			bunExecutable(),
			join(moduleDir(import.meta.url), "../fixtures/named-worktree-lock-holder.ts"),
			namedWorktreePathLock(repo, "responsive"),
		],
		{ cwd: repo, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: createGitEnvironment() },
	);
	assert.ok(holder.stdout);
	assert.ok(holder.stdin);
	const reader = holder.stdout.getReader();
	try {
		const ready = await reader.read();
		assert.match(new TextDecoder().decode(ready.value), /ready/);
	} finally {
		reader.releaseLock();
	}
	const input = holder.stdin;
	let timerRan = false;
	const release = sleep(100).then(() => {
		timerRan = true;
		input.write("release\n");
	});
	const result = await makeHarness(repo).execute({ agent: "worker", task: "t", worktree: { branch: "responsive" } });
	const responsive = timerRan;
	await release;
	const [stderr, exitCode] = await Promise.all([readStreamText(holder.stderr), holder.exited]);
	assert.equal(exitCode, 0, stderr);
	assert.equal(responsive, true, "lock contention does not block the parent's timer");
	assert.equal(result.isError, undefined, text(result));
});
