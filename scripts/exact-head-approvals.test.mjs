// The `approvals (exact head)` check's rule: an approval counts only on the exact head it names, from a team reviewer,
// and a pull request in security review scope also needs a clean security verdict on that head.
import assert from "node:assert/strict";
import { test } from "node:test";
import { changedPaths, decide, subject } from "./exact-head-approvals.mjs";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
let clock = 0;
const review = (body, commit = HEAD, extra = {}) => ({
	user: { login: "lavaman131" },
	state: "COMMENTED",
	body,
	commit_id: commit,
	submitted_at: `2026-12-06T20:${String(clock++).padStart(2, "0")}:00Z`,
	...extra,
});
const approve = (commit = HEAD) => review(`**APPROVE** at \`${commit}\`.`, commit);

test("an approval of the exact head, naming it, passes", () => {
	assert.deepEqual(decide({ head: HEAD, labels: [], reviews: [approve()] }).ok, true);
});

test("an approval of an older head fails, even when the head was only rebased", () => {
	const result = decide({ head: HEAD, labels: [], reviews: [approve(OLD)] });
	assert.equal(result.ok, false);
	assert.match(result.reasons.join("\n"), /posted on bbbbbbbbbb, not on the head aaaaaaaaaa/u);
});

test("an approval posted on the head but naming another commit fails", () => {
	const result = decide({ head: HEAD, labels: [], reviews: [review(`**APPROVE** at \`${OLD}\`.`, HEAD)] });
	assert.equal(result.ok, false);
});

test("the latest verdict decides: changes requested after an approval fails, an approval after changes requested passes", () => {
	assert.equal(
		decide({ head: HEAD, labels: [], reviews: [approve(), review(`**Changes requested** at \`${HEAD}\`.`)] }).ok,
		false,
	);
	assert.equal(
		decide({ head: HEAD, labels: [], reviews: [review(`**Changes requested** at \`${HEAD}\`.`), approve()] }).ok,
		true,
	);
});

test("reviews by other accounts, dismissed reviews and wording that only mentions approval do not count", () => {
	const outsider = review(`**APPROVE** at \`${HEAD}\`.`, HEAD, { user: { login: "someone-else" } });
	const dismissed = review(`**APPROVE** at \`${HEAD}\`.`, HEAD, { state: "DISMISSED" });
	const prose = review(`I don't approve at ${HEAD} yet.`);
	for (const reviews of [[outsider], [dismissed], [prose], []])
		assert.equal(decide({ head: HEAD, labels: [], reviews }).ok, false);
});

test("a pull request in security scope needs a clean security verdict on the exact head", () => {
	const clean = (commit = HEAD) => review(`Security review: **Clean** at \`${commit}\`.`, commit);
	assert.equal(
		decide({ head: HEAD, labels: ["security"], reviews: [approve()] }).ok,
		false,
		"label without a verdict",
	);
	assert.equal(decide({ head: HEAD, labels: ["security"], reviews: [approve(), clean()] }).ok, true);
	assert.equal(
		decide({ head: HEAD, labels: [], reviews: [approve(), clean(OLD)] }).ok,
		false,
		"a clean verdict of an older head",
	);
	assert.equal(
		decide({
			head: HEAD,
			labels: [],
			reviews: [approve(), clean(), review(`Security review: **Changes requested** at \`${HEAD}\`.`)],
		}).ok,
		false,
		"the latest security verdict asks for changes",
	);
	assert.equal(
		decide({ head: HEAD, labels: [], reviews: [approve()] }).securityScope,
		false,
		"no label and no verdict: out of scope",
	);
	assert.equal(
		decide({
			head: HEAD,
			labels: [],
			reviews: [
				approve(),
				review(`Security review: **Changes requested** at \`${HEAD}\`; the earlier **Clean** no longer holds.`),
			],
		}).ok,
		false,
		"a negative verdict that mentions **Clean** later on its first line is still negative",
	);
});

test("a short or missing head never passes", () => {
	assert.equal(decide({ head: HEAD.slice(0, 10), labels: [], reviews: [approve()] }).ok, false);
});

test("verdicts headed 'Code review:' and 'Security review:' in bold count like the earlier headings", () => {
	const code = (word, commit = HEAD) => review(`**Code review: ${word}** at \`${commit}\`.`, commit);
	const sec = (word, commit = HEAD) => review(`**Security review: ${word}** at \`${commit}\`.`, commit);
	assert.equal(decide({ head: HEAD, labels: [], reviews: [code("APPROVE")] }).ok, true);
	assert.equal(decide({ head: HEAD, labels: [], reviews: [code("APPROVE"), code("Changes requested")] }).ok, false);
	assert.equal(decide({ head: HEAD, labels: [], reviews: [code("APPROVE", OLD)] }).ok, false, "an older head");
	assert.equal(
		decide({ head: HEAD, labels: [], reviews: [review(`**Code review: APPROVE** at \`${OLD}\`.`, HEAD)] }).ok,
		false,
		"posted on the head but naming another commit",
	);
	assert.equal(decide({ head: HEAD, labels: ["security"], reviews: [code("APPROVE"), sec("Clean")] }).ok, true);
	const asked = decide({ head: HEAD, labels: [], reviews: [code("APPROVE"), sec("Clean"), sec("Changes requested")] });
	assert.equal(asked.ok, false);
	assert.match(asked.reasons.join("\n"), /not clean/u);
	assert.equal(
		decide({ head: HEAD, labels: [], reviews: [review(`**Code review: I approve the idea** at \`${HEAD}\`.`)] }).ok,
		false,
		"a heading that isn't a verdict",
	);
});

test("a merge queue run checks the pull request its queue branch names, at that pull request's own head", () => {
	// The SHA that ends a queue branch name is the base commit the entry was built on, not the pull request's head.
	const ref = `refs/heads/gh-readonly-queue/main/pr-7387-${OLD}`;
	assert.deepEqual(subject("merge_group", { merge_group: { head_ref: ref, base_sha: OLD } }), {
		number: 7387,
		head: null,
		base: OLD,
	});
	assert.deepEqual(subject("pull_request", { pull_request: { number: 7, head: { sha: HEAD }, base: { sha: OLD } } }), {
		number: 7,
		head: HEAD,
		base: OLD,
	});
	assert.throws(() => subject("merge_group", { merge_group: { head_ref: "refs/heads/main", base_sha: OLD } }));
	assert.throws(() => subject("merge_group", { merge_group: { head_ref: ref } }), /merge queue base/u);
});

test("the changed files come from a comparison of two commits, and a list that may be cut short is no list", () => {
	assert.deepEqual(
		changedPaths([{ filename: "docs/ci.md" }, { filename: "ci/x.yml", previous_filename: ".github/x.yml" }]),
		["docs/ci.md", "ci/x.yml", ".github/x.yml"],
	);
	const many = (n) => Array.from({ length: n }, (_, i) => ({ filename: `src/f${i}.ts` }));
	assert.equal(changedPaths(many(299))?.length, 299);
	assert.equal(changedPaths(many(300)), null, "a comparison lists at most 300 files");
	assert.equal(changedPaths(undefined), null);
});

test("a pull request that changes a file under .github/ needs a clean security verdict on the exact head", () => {
	const clean = review(`Security review: **Clean** at \`${HEAD}\`.`);
	const workflow = ["docs/ci.md", ".github/workflows/test.yml"];
	const missing = decide({ head: HEAD, labels: [], reviews: [approve()], files: workflow });
	assert.equal(missing.ok, false);
	assert.match(missing.reasons.join("\n"), /changes \.github\/workflows\/test\.yml, .*no security verdict/u);
	assert.equal(decide({ head: HEAD, labels: [], reviews: [approve(), clean], files: workflow }).ok, true);
	const stale = decide({
		head: HEAD,
		labels: [],
		reviews: [approve(), review(`Security review: **Clean** at \`${OLD}\`.`, OLD)],
		files: workflow,
	});
	assert.match(
		stale.reasons.join("\n"),
		/changes \.github\/workflows\/test\.yml, .*posted on bbbbbbbbbb/u,
		"a stale Clean",
	);
	const asked = decide({
		head: HEAD,
		labels: [],
		reviews: [approve(), review(`Security review: **Changes requested** at \`${HEAD}\`.`)],
		files: workflow,
	});
	assert.match(asked.reasons.join("\n"), /changes \.github\/workflows\/test\.yml, .*not clean/u, "changes requested");
	assert.equal(
		decide({ head: HEAD, labels: [], reviews: [approve()], files: ["docs/ci.md", "scripts/x.mjs"] }).securityScope,
		false,
		"no file under .github/: out of scope",
	);
	const unlisted = decide({ head: HEAD, labels: [], reviews: [approve()], files: null });
	assert.equal(unlisted.ok, false, "changed files that couldn't all be listed may include .github/");
	assert.match(unlisted.reasons.join("\n"), /didn't list all its changed files/u);
});
