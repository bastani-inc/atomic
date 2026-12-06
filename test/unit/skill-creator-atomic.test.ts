import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { removeTempDirectory, spawnProcess, spawnSyncCollect } from "../helpers/runtime.js";
import {
	createScriptSandbox,
	processRuns,
	python,
	readLine,
	readUntil,
	type ScriptSandbox,
	skillCreatorDir,
	startedPids,
	waitUntilGone,
} from "../helpers/skill-creator-scripts.js";

// A Python start for the fake Atomic and for the file holder; seconds under load on Windows.
const HOLDER_START_MS = 15_000;
// The query's 4 s timeout, the holder's 6 s hold, and the removal retries that outlast it.
const HOLDER_TEST_MS = HOLDER_START_MS + 30_000;

const sandboxes: ScriptSandbox[] = [];
afterEach(() => {
	for (const sandbox of sandboxes.splice(0)) removeTempDirectory(sandbox.dir);
});

function sandbox(): ScriptSandbox {
	const created = createScriptSandbox("skill-creator-atomic-");
	sandboxes.push(created);
	return created;
}

function runScript(box: ScriptSandbox, args: readonly string[], env: Record<string, string> = {}) {
	return spawnSyncCollect([python ?? "python3", "-m", ...args], { cwd: box.project, env: box.env(env) });
}

interface EvalOutput {
	readonly results: readonly { readonly query: string; readonly triggers: number; readonly runs: number }[];
}

function triggersByQuery(stdout: Buffer): Record<string, number> {
	const output = JSON.parse(stdout.toString()) as EvalOutput;
	return Object.fromEntries(output.results.map((result) => [result.query, result.triggers]));
}

describe.skipIf(python === undefined)("skill-creator scripts run Atomic", () => {
	test("evaluate a description with `atomic -p`, the read tool only and the candidate in a private folder, never `claude` (#5625)", () => {
		const box = sandbox();
		const claudeMarker = join(box.dir, "claude-started");
		const bin = join(box.dir, "bin");
		if (process.platform === "win32") writeFileSync(join(bin, "claude.cmd"), `@echo started> "${claudeMarker}"\r\n`);
		else writeFileSync(join(bin, "claude"), `#!/bin/sh\necho started > "${claudeMarker}"\n`, { mode: 0o755 });
		// Read verbatim from standard input: not an option, not a file reference, not a shell word.
		const query = '--help @notes.md "quoted" & 100% \u2713\nsecond line';
		const evalSet = box.writeEvalSet([{ query, should_trigger: true }]);
		const result = runScript(box, [
			"scripts.run_eval",
			"--eval-set",
			evalSet,
			"--skill-path",
			box.skill,
			"--runs-per-query",
			"1",
			"--model",
			"local/model:high",
		]);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.deepEqual(triggersByQuery(result.stdout), { [query]: 1 });

		const [record] = box.records();
		assert.ok(record);
		const skillDir = record.args[record.args.indexOf("--skill") + 1] ?? "";
		assert.deepEqual(record.args, [
			"-p",
			"--mode",
			"json",
			"--no-session",
			"--no-extensions",
			"--no-builtin-extensions",
			"--no-mcp",
			"--no-prompt-templates",
			"--tools",
			"read",
			"--no-skills",
			"--skill",
			skillDir,
			"--model",
			"local/model:high",
		]);
		assert.equal(record.prompt, query);
		assert.equal(realpathSync(record.cwd), realpathSync(box.project));
		assert.equal(record.heap, "0", "a single Atomic process, without a larger-heap restart");
		if (process.platform === "linux") {
			// Started with SIGTSTP blocked, so a Ctrl+Z before it runs its program cannot stop it while the script
			// waits for that start; the runtime clears the mask.
			assert.equal(record.tstp_blocked_at_start, true);
		}
		assert.match(basename(skillDir), /^sample-skill-[0-9a-f]{8}$/u);
		assert.equal(
			record.skill,
			`---\nname: ${basename(skillDir)}\ndescription: |\n  Use this skill for sample reports.\n---\n\n# sample\n\nThis skill handles: Use this skill for sample reports.\n`,
		);
		assert.equal(realpathSync(dirname(dirname(skillDir))), realpathSync(box.temp));
		assert.deepEqual(readdirSync(box.project), [], "nothing is written into the project");
		assert.deepEqual(readdirSync(box.temp), [], "the private folder is removed");
		assert.equal(existsSync(claudeMarker), false);
	});

	test("run the optimization loop as SKILL.md documents it from a project with its own `scripts` package (#5625)", () => {
		const box = sandbox();
		mkdirSync(join(box.project, "scripts"));
		writeFileSync(join(box.project, "scripts", "__init__.py"), "");
		const evalSet = box.writeEvalSet([{ query: "make the report", should_trigger: true }]);
		const documented = readFileSync(join(skillCreatorDir, "SKILL.md"), "utf8");
		assert.match(documented, /PYTHONPATH=<skill-creator-path> python <skill-creator-path>\/scripts\/run_loop\.py/u);
		const args = ["--eval-set", evalSet, "--skill-path", box.skill, "--model", "local/model"];
		const loop = ["--max-iterations", "1", "--holdout", "0", "--report", "none"];
		const result = spawnSyncCollect(
			[python ?? "python3", join(skillCreatorDir, "scripts", "run_loop.py"), ...args, ...loop],
			{
				cwd: box.project,
				env: box.env(),
			},
		);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.equal((JSON.parse(result.stdout.toString()) as { best_score: string }).best_score, "1/1");
		const [record] = box.records();
		assert.equal(realpathSync(record?.cwd ?? ""), realpathSync(box.project), "the queries run in the project");
	});

	test("count a trigger only when the model's first tool call reads the candidate's SKILL.md (#5625)", () => {
		const box = sandbox();
		const expected: Record<string, number> = {
			"read-skill": 1,
			"read-skill-relative": 1,
			"read-skill-selector": 1,
			"read-skill-at": 1,
			"final-only": 1,
			"retry-then-read": 1,
			unterminated: 1,
			"read-other": 0,
			"bash-first": 0,
			answer: 0,
		};
		const scenarios = Object.keys(expected);
		const evalSet = box.writeEvalSet(scenarios.map((query) => ({ query, should_trigger: true })));
		const result = runScript(
			box,
			["scripts.run_eval", "--eval-set", evalSet, "--skill-path", box.skill, "--runs-per-query", "1"],
			{ FAKE_ATOMIC_PLAN: JSON.stringify(Object.fromEntries(scenarios.map((name) => [name, name]))) },
		);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.deepEqual(triggersByQuery(result.stdout), expected);
		assert.doesNotMatch(result.stderr.toString(), /query failed/u);
	});

	test("count a read of the candidate's skill:// address as a trigger, and no other skill:// read (#7057)", () => {
		const box = sandbox();
		const expected: Record<string, number> = {
			"read-skill-url": 1,
			"read-skill-url-file": 1,
			"read-skill-url-selector": 1,
			"read-skill-url-raw": 1,
			"read-skill-url-at": 1,
			"read-other-url": 0,
			"read-installed-url": 0,
		};
		const scenarios = Object.keys(expected);
		const evalSet = box.writeEvalSet(scenarios.map((query) => ({ query, should_trigger: true })));
		const result = runScript(
			box,
			["scripts.run_eval", "--eval-set", evalSet, "--skill-path", box.skill, "--runs-per-query", "1"],
			{ FAKE_ATOMIC_PLAN: JSON.stringify(Object.fromEntries(scenarios.map((name) => [name, name]))) },
		);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.deepEqual(triggersByQuery(result.stdout), expected);
		assert.doesNotMatch(result.stderr.toString(), /query failed/u);
	});

	test("count a read that opens the candidate's SKILL.md as Atomic resolves the path, in the file system's letter case (#7069)", () => {
		const box = sandbox();
		// The candidate is written next to this skill, on the same file system.
		const ignoresCase = existsSync(join(box.skill, "skill.md")) ? 1 : 0;
		const expected: Record<string, number> = {
			"read-skill-lowercase": ignoresCase,
			"read-skill-url-lowercase": ignoresCase,
			"read-skill-url-dotdot": 1,
			// Atomic refuses a skill:// path that leaves the skill's folder, comparing names in any case only on Windows.
			"read-skill-url-out-and-back": process.platform === "win32" ? 1 : 0,
		};
		const scenarios = Object.keys(expected);
		const evalSet = box.writeEvalSet(scenarios.map((query) => ({ query, should_trigger: true })));
		const result = runScript(
			box,
			["scripts.run_eval", "--eval-set", evalSet, "--skill-path", box.skill, "--runs-per-query", "1"],
			{ FAKE_ATOMIC_PLAN: JSON.stringify(Object.fromEntries(scenarios.map((name) => [name, name]))) },
		);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.deepEqual(triggersByQuery(result.stdout), expected);
	});

	test("list the skills a session in the project lists, with the candidate in place of the installed skill of its name (#7095)", () => {
		const box = sandbox();
		const installed = join(box.dir, "installed");
		// As Atomic lists them: each name's winner by its bare name, every copy of a shared name by a qualified one.
		const listed = {
			sample: join(installed, "project", "sample", "SKILL.md"),
			"sample@project": join(installed, "project", "sample", "SKILL.md"),
			"sample@builtin": join(installed, "builtin", "sample", "SKILL.md"),
			other: join(installed, "project", "other", "SKILL.md"),
			"other@project": join(installed, "project", "other", "SKILL.md"),
			"other@user": join(installed, "user", "other", "SKILL.md"),
			tdd: join(installed, "builtin", "tdd", "SKILL.md"),
		};
		const evalSet = box.writeEvalSet([{ query: "make the report", should_trigger: true }]);
		const result = runScript(
			box,
			["scripts.run_eval", "--eval-set", evalSet, "--skill-path", box.skill, "--runs-per-query", "2"],
			{ FAKE_ATOMIC_SKILLS: JSON.stringify(listed) },
		);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.deepEqual(triggersByQuery(result.stdout), { "make the report": 2 });

		const listings = readdirSync(box.log).filter((name) => name.endsWith(".rpc"));
		assert.equal(box.records().length, 2, "two query runs");
		assert.equal(listings.length, 1, "one listing for the whole evaluation");
		const listing = JSON.parse(readFileSync(join(box.log, listings[0] ?? ""), "utf8")) as {
			args: string[];
			cwd: string;
			requests: unknown[];
		};
		assert.deepEqual(listing.args, [
			"--mode",
			"rpc",
			"--no-session",
			"--no-extensions",
			"--no-builtin-extensions",
			"--no-mcp",
			"--no-prompt-templates",
		]);
		assert.equal(realpathSync(listing.cwd), realpathSync(box.project), "listed where the queries run");
		assert.deepEqual(listing.requests, [{ type: "get_commands" }]);

		for (const record of box.records()) {
			const skills = record.args.flatMap((arg, index) => (record.args[index - 1] === "--skill" ? [arg] : []));
			assert.ok(record.args.includes("--no-skills"));
			assert.deepEqual(skills, [listed.other, listed.tdd, skills.at(-1)]);
			assert.match(basename(skills.at(-1) ?? ""), /^sample-skill-[0-9a-f]{8}$/u, "the candidate");
		}
	});

	test.skipIf(process.platform !== "win32")(
		"stop before any query when a batch-file Atomic cannot take the listed skills on one command line (#7095)",
		() => {
			const box = sandbox();
			// Far past cmd.exe's 8191 characters: 40 skills whose paths are over 200 characters long.
			const listed = Object.fromEntries(
				Array.from({ length: 40 }, (_, index) => [
					`s${index}`,
					join(box.dir, "x".repeat(200), `s${index}`, "SKILL.md"),
				]),
			);
			const evalSet = box.writeEvalSet([{ query: "make the report", should_trigger: true }]);
			const result = runScript(
				box,
				["scripts.run_eval", "--eval-set", evalSet, "--skill-path", box.skill, "--runs-per-query", "1"],
				{ FAKE_ATOMIC_SKILLS: JSON.stringify(listed) },
			);
			assert.notEqual(result.exitCode, 0, result.stdout.toString());
			assert.match(result.stderr.toString(), /cmd\.exe cuts command lines longer than 8191 characters/u);
			assert.deepEqual(box.records(), [], "no query started");
		},
	);

	test("report a failed Atomic run with its exit status and error output (#5625)", () => {
		const box = sandbox();
		const evalSet = box.writeEvalSet([{ query: "fails", should_trigger: true }]);
		const result = runScript(
			box,
			["scripts.run_eval", "--eval-set", evalSet, "--skill-path", box.skill, "--runs-per-query", "1"],
			{ FAKE_ATOMIC_SCENARIO: "exit:3" },
		);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.deepEqual(triggersByQuery(result.stdout), { fails: 0 });
		assert.match(result.stderr.toString(), /query failed: atomic -p exited 3: fake atomic failed on purpose/u);
	});

	test("do not start Atomic for a query whose time is already up (#5625)", () => {
		const box = sandbox();
		const program = [
			"import sys",
			// Every process start, even one that is stopped before it could do anything.
			"sys.addaudithook(lambda event, args: event == 'subprocess.Popen' and print('started', args[1], file=sys.stderr))",
			"from scripts.run_eval import run_single_query",
			"try:",
			"    run_single_query('query', 'sample', 'sample skill', 0, '.')",
			"except TimeoutError as error:",
			"    print(error)",
		].join("\n");
		const result = spawnSyncCollect([python ?? "python3", "-c", program], { cwd: box.project, env: box.env() });
		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.match(result.stdout.toString(), /Timed out after 0s/u);
		assert.doesNotMatch(result.stderr.toString(), /started/u);
	});

	test("stop with an error, evaluating nothing, when no `atomic` command exists (#5625)", () => {
		const box = sandbox();
		const evalSet = box.writeEvalSet([{ query: "q", should_trigger: true }]);
		const empty = join(box.dir, "empty");
		mkdirSync(empty);
		const result = runScript(box, ["scripts.run_eval", "--eval-set", evalSet, "--skill-path", box.skill], {
			PATH: empty,
		});
		assert.equal(result.exitCode, 1);
		assert.match(result.stderr.toString(), /Error: Atomic was not found/u);
		assert.equal(result.stdout.toString(), "");
	});

	test("improve a description with `atomic -p` and no tools, sending the prompt on standard input (#5625)", () => {
		const box = sandbox();
		const results = join(box.dir, "results.json");
		writeFileSync(
			results,
			JSON.stringify({
				description: "Use this skill for sample reports.",
				summary: { passed: 0, failed: 1, total: 1 },
				results: [{ query: "make the quarterly report", should_trigger: true, pass: false, triggers: 0, runs: 3 }],
			}),
		);
		const result = runScript(
			box,
			[
				"scripts.improve_description",
				"--eval-results",
				results,
				"--skill-path",
				box.skill,
				"--model",
				"local/model",
			],
			{ FAKE_ATOMIC_SCENARIO: "improve" },
		);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.equal(
			(JSON.parse(result.stdout.toString()) as { description: string }).description,
			"Use this skill for fake work. \u2713",
		);
		const [record] = box.records();
		assert.ok(record);
		assert.deepEqual(record.args, [
			"-p",
			"--no-session",
			"--no-extensions",
			"--no-builtin-extensions",
			"--no-mcp",
			"--no-prompt-templates",
			"--no-tools",
			"--model",
			"local/model",
		]);
		assert.match(record.prompt, /make the quarterly report/u);
		assert.match(record.prompt, /# Sample/u);
		assert.deepEqual(readdirSync(box.temp), []);
	});

	test.skipIf(process.platform === "win32")(
		"serve the review viewer on a free port and leave the program on the requested port running (#5625)",
		async () => {
			const box = sandbox();
			const workspace = join(box.dir, "workspace");
			mkdirSync(join(workspace, "eval-1", "with_skill", "outputs"), { recursive: true });
			writeFileSync(join(workspace, "eval-1", "with_skill", "outputs", "answer.txt"), "answer");
			const listener = spawnProcess(
				[
					python ?? "python3",
					"-c",
					"import socket,sys,time\ns=socket.socket()\ns.bind(('127.0.0.1',0))\ns.listen()\nprint(s.getsockname()[1],flush=True)\ntime.sleep(60)",
				],
				{ stdout: "pipe" },
			);
			let viewer: ReturnType<typeof spawnProcess> | undefined;
			try {
				const port = Number((await readLine(listener.stdout)).trim());
				viewer = spawnProcess(
					[
						python ?? "python3",
						join(skillCreatorDir, "eval-viewer", "generate_review.py"),
						workspace,
						"--port",
						`${port}`,
					],
					{ cwd: box.dir, env: box.env({ PYTHONUNBUFFERED: "1" }), stdout: "pipe" },
				);
				const url = await readUntil(viewer.stdout, /URL:\s+(\S+)/u);
				assert.notEqual(new URL(url).port, `${port}`);
				assert.ok(listener.pid !== undefined && processRuns(listener.pid), "the program on the port still runs");
			} finally {
				viewer?.kill("SIGTERM");
				listener.kill("SIGKILL");
				await Promise.allSettled([viewer?.exited, listener.exited]);
			}
		},
	);

	test.skipIf(process.platform !== "win32")(
		"report a timed-out query's timeout, not a temporary file another process still holds open, and remove it once released",
		async () => {
			const box = sandbox();
			const evalSet = box.writeEvalSet([{ query: "slow", should_trigger: true }]);
			const args = ["--eval-set", evalSet, "--skill-path", box.skill, "--runs-per-query", "1", "--timeout", "4"];
			const startedAt = Date.now();
			const script = spawnProcess([python ?? "python3", "-m", "scripts.run_eval", ...args], {
				cwd: box.project,
				env: box.env({ FAKE_ATOMIC_SCENARIO: "hold" }),
				stderr: "pipe",
			});
			await box.waitForRecords(1, HOLDER_START_MS);
			// The query's error output file, in the evaluation's temporary folder.
			const run = readdirSync(box.temp).find((name) => name.startsWith("skill-eval-")) ?? "";
			const log = readdirSync(join(box.temp, run)).find((name) => name.startsWith("atomic-")) ?? "";
			assert.ok(run && log, "the query's error output file exists");
			// Open without delete sharing, as a process that is still exiting holds an inherited handle: removing
			// the file fails with a sharing violation until the holder lets go, after the query has timed out.
			const holder = spawnProcess(
				[
					python ?? "python3",
					"-c",
					"import sys, time\nf = open(sys.argv[1], 'rb')\nprint('held', flush=True)\ntime.sleep(float(sys.argv[2]))",
					join(box.temp, run, log),
					// Until 2.5 s after the query's 4 s timeout, well within the retries that follow it.
					`${(startedAt + 6_500 - Date.now()) / 1_000}`,
				],
				{ stdout: "pipe" },
			);
			await readUntil(holder.stdout, /(held)/u);
			assert.equal(await script.exited, 0);
			const stderr = await new Response(script.stderr).text();
			assert.match(stderr, /query failed: Timed out after 4s/u);
			assert.doesNotMatch(stderr, /WinError|being used by another process/u);
			await holder.exited;
			assert.deepEqual(readdirSync(box.temp), [], "the temporary folder is removed once it is released");
		},
		HOLDER_TEST_MS,
	);

	test("leave no Atomic process running after a query that timed out (#5625)", async () => {
		const box = sandbox();
		const evalSet = box.writeEvalSet([{ query: "slow", should_trigger: true }]);
		const result = runScript(
			box,
			[
				"scripts.run_eval",
				"--eval-set",
				evalSet,
				"--skill-path",
				box.skill,
				"--runs-per-query",
				"1",
				"--timeout",
				"1",
			],
			{ FAKE_ATOMIC_SCENARIO: "hold-child" },
		);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.match(result.stderr.toString(), /query failed: Timed out after 1s/u);
		await waitUntilGone(startedPids(box.records()), 5_000);
		assert.deepEqual(readdirSync(box.temp), []);
	});
});
