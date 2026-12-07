import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { parse } from "yaml";

const ROOT = join(import.meta.dirname, "..", "..");

/** Runs delivery-smoke.yml's "Check the dispatch inputs" step with bash, as the job does, for these inputs. */
function checkInputs(release: string): { status: number | null; output: string } {
	const workflow = parse(readFileSync(join(ROOT, ".github/workflows/delivery-smoke.yml"), "utf8")) as {
		jobs: { smoke: { steps: { name?: string; run?: string }[] } };
	};
	const step = workflow.jobs.smoke.steps.find((candidate) => candidate.name === "Check the dispatch inputs");
	assert.ok(step?.run, "delivery-smoke.yml has a step that checks the dispatch inputs");
	const result = spawnSync("bash", ["-c", step.run], {
		encoding: "utf8",
		env: { ...process.env, RELEASE: release, CHILDREN: "20", MINUTES: "10", CONTEXT_WINDOW: "65536" },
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
