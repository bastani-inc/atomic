import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { parse } from "yaml";

const ROOT = join(import.meta.dirname, "..", "..");

/** Runs delivery-smoke.yml's "Check the dispatch inputs" step with bash, as the job does, for these inputs. */
function checkInputs(release: string, inputs: Record<string, string> = {}): { status: number | null; output: string } {
	const workflow = parse(readFileSync(join(ROOT, ".github/workflows/delivery-smoke.yml"), "utf8")) as {
		jobs: { smoke: { steps: { name?: string; run?: string }[] } };
	};
	const step = workflow.jobs.smoke.steps.find((candidate) => candidate.name === "Check the dispatch inputs");
	assert.ok(step?.run, "delivery-smoke.yml has a step that checks the dispatch inputs");
	const result = spawnSync("bash", ["-c", step.run], {
		encoding: "utf8",
		env: {
			...process.env,
			RELEASE: release,
			CHILDREN: "20",
			MINUTES: "10",
			CONTEXT_WINDOW: "65536",
			BLOCK_MS: "50",
			...inputs,
		},
	});
	return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

test("a dispatch takes a published release by its tag, which has no leading v", () => {
	for (const release of ["", "0.11.0", "0.11.1-alpha.1"]) assert.equal(checkInputs(release).status, 0, release);

	const prefixed = checkInputs("v0.11.0");
	assert.equal(prefixed.status, 1);
	assert.match(prefixed.output, /release tags have no leading v: use release=0\.11\.0/);

	for (const release of ["latest", "0.11", "0.11.0; rm -rf /"]) assert.equal(checkInputs(release).status, 1, release);
});

test("a dispatch takes Atomic's event-loop stall threshold from 10 to 1000 ms", () => {
	for (const blockMs of ["10", "50", "1000"]) assert.equal(checkInputs("", { BLOCK_MS: blockMs }).status, 0, blockMs);
	for (const blockMs of ["9", "1001", "0", "5.5", "50; rm -rf /"]) {
		const refused = checkInputs("", { BLOCK_MS: blockMs });
		assert.equal(refused.status, 1, blockMs);
		assert.match(refused.output, /block_ms must be a whole number from 10 to 1000/);
	}
});

test("the smoke takes --block-ms from 10 to 1000 and --stacks, and refuses anything else before it starts", () => {
	const smoke = (...args: string[]) =>
		spawnSync("bun", ["run", join(ROOT, "scripts/perf/delivery-smoke/smoke.ts"), ...args], { encoding: "utf8" });
	const help = smoke("--help");
	assert.equal(help.status, 0);
	assert.match(help.stdout, /--block-ms N/);
	assert.match(help.stdout, /--stacks/);
	for (const blockMs of ["9", "1001"]) {
		const refused = smoke("--bin", "atomic", "--out", "out", "--block-ms", blockMs);
		assert.equal(refused.status, 2, blockMs);
		assert.match(refused.stderr, new RegExp(`--block-ms needs a whole number from 10 to 1000, not ${blockMs}`));
	}
	const extra = smoke("--bin", "atomic", "--out", "out", "--stacks", "yes");
	assert.equal(extra.status, 2, "--stacks takes no value");
	assert.match(extra.stderr, /Unknown argument: yes/);
});

test("a dispatch refuses numbers that bash arithmetic would wrap or read as octal, for every numeric input", () => {
	const wrapsTo50 = "18446744073709551666"; // 2^64 + 50
	const cases: [string, string][] = [
		["CHILDREN", "children must be a whole number from 1 to 200"],
		["MINUTES", "minutes must be a whole number from 6 to 120"],
		["CONTEXT_WINDOW", "context_window must be a whole number from 32768 to 10000000"],
		["BLOCK_MS", "block_ms must be a whole number from 10 to 1000"],
	];
	for (const [input, message] of cases) {
		for (const value of [wrapsTo50, "0050", "-50"]) {
			const refused = checkInputs("", { [input]: value });
			assert.equal(refused.status, 1, `${input}=${value}`);
			assert.match(refused.output, new RegExp(message), `${input}=${value}`);
		}
	}
});

test("the smoke takes --profile, which also turns on --stacks, and refuses a value for it", () => {
	const smoke = (...args: string[]) =>
		spawnSync("bun", ["run", join(ROOT, "scripts/perf/delivery-smoke/smoke.ts"), ...args], { encoding: "utf8" });
	assert.match(smoke("--help").stdout, /--profile {2,}/);
	const extra = smoke("--bin", "atomic", "--out", "out", "--profile", "yes");
	assert.equal(extra.status, 2, "--profile takes no value");
	assert.match(extra.stderr, /Unknown argument: yes/);
});

test("a dispatch with profile=true passes --profile to the smoke, and one without passes nothing", () => {
	const workflow = parse(readFileSync(join(ROOT, ".github/workflows/delivery-smoke.yml"), "utf8")) as {
		on: { workflow_dispatch: { inputs: Record<string, { type: string; default?: unknown }> } };
		jobs: { smoke: { steps: { name?: string; run?: string; env?: Record<string, string> }[] } };
	};
	assert.equal(workflow.on.workflow_dispatch.inputs.profile?.type, "boolean");
	assert.equal(workflow.on.workflow_dispatch.inputs.profile?.default, false);
	const step = workflow.jobs.smoke.steps.find((candidate) => candidate.name === "Run the delivery smoke");
	assert.ok(step?.run && step.env);
	assert.match(step.env.PROFILE ?? "", /inputs\.profile && '--profile' \|\| ''/);
	// Run the step's script with bun replaced by a stub that prints its arguments.
	const argsOf = (profile: string): string => {
		const script = `bun() { printf '%s\\n' "$@"; }\n${step.run}`;
		const result = spawnSync("bash", ["-c", script], {
			encoding: "utf8",
			env: {
				...process.env,
				BIN: "atomic",
				RUNNER_TEMP: "/tmp",
				CHILDREN: "20",
				MINUTES: "10",
				CONTEXT_WINDOW: "65536",
				BLOCK_MS: "50",
				STACKS: "",
				HEAP_HISTORY: "",
				PROFILE: profile,
			},
		});
		assert.equal(result.status, 0, result.stderr);
		return result.stdout;
	};
	assert.match(argsOf("--profile"), /^--profile$/m);
	assert.doesNotMatch(argsOf(""), /--profile/);
});
