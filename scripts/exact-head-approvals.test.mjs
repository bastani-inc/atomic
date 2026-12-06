// The `approvals (exact head)` check's rule: an approval counts only on the exact head it names, from a team reviewer,
// and a pull request in security review scope also needs a clean security verdict on that head.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, subject } from "./exact-head-approvals.mjs";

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

test("a merge queue run checks the pull request and head commit its queue branch names", () => {
	const ref = `refs/heads/gh-readonly-queue/main/pr-7387-${HEAD}`;
	assert.deepEqual(subject("merge_group", { merge_group: { head_ref: ref } }), { number: 7387, head: HEAD });
	assert.deepEqual(subject("pull_request", { pull_request: { number: 7, head: { sha: HEAD } } }), {
		number: 7,
		head: HEAD,
	});
	assert.throws(() => subject("merge_group", { merge_group: { head_ref: "refs/heads/main" } }));
});
