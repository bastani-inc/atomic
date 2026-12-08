// The `approvals (exact head)` check's rule: an approval counts only on the exact head it names, from a team reviewer,
// and a pull request in security review scope also needs a clean security verdict on that head.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	closeSync,
	existsSync,
	constants as fsConstants,
	fstatSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	appendStepSummary,
	buildGithubUrl,
	canonicalShortSha,
	changedPaths,
	decide,
	fetchGithubJson,
	formatStepSummary,
	formatSummary,
	parseCliArgs,
	parseCommitSha,
	parsePullNumber,
	parseRepository,
	readBoundedUtf8,
	readEventFile,
	subject,
} from "./exact-head-approvals.mjs";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
let clock = 0;
const review = (body, commit = HEAD, extra = {}) => ({
	user: { login: "lavaman131" },
	state: "COMMENTED",
	body,
	commit_id: commit,
	submitted_at: new Date(Date.UTC(2026, 11, 6, 20, 0, clock++)).toISOString(),
	...extra,
});
const approve = (commit = HEAD) => review(`**Code review: APPROVE** at \`${commit}\`.`, commit);

test("an approval of the exact head, naming it, passes", () => {
	assert.deepEqual(decide({ head: HEAD, labels: [], reviews: [approve()] }).ok, true);
});

test("an approval of an older head fails, even when the head was only rebased", () => {
	const result = decide({ head: HEAD, labels: [], reviews: [approve(OLD)] });
	assert.equal(result.ok, false);
	assert.match(result.reasons.join("\n"), /posted on bbbbbbbbbb, not on the head aaaaaaaaaa/u);
});

test("an approval posted on the head but naming another commit fails", () => {
	const result = decide({
		head: HEAD,
		labels: [],
		reviews: [review(`**Code review: APPROVE** at \`${OLD}\`.`, HEAD)],
	});
	assert.equal(result.ok, false);
});

test("the latest verdict decides: changes requested after an approval fails, an approval after changes requested passes", () => {
	assert.equal(
		decide({
			head: HEAD,
			labels: [],
			reviews: [approve(), review(`**Code review: Changes requested** at \`${HEAD}\`.`)],
		}).ok,
		false,
	);
	assert.equal(
		decide({
			head: HEAD,
			labels: [],
			reviews: [review(`**Code review: Changes requested** at \`${HEAD}\`.`), approve()],
		}).ok,
		true,
	);
});

test("reviews by other accounts, dismissed reviews and wording that only mentions approval do not count", () => {
	const outsider = review(`**Code review: APPROVE** at \`${HEAD}\`.`, HEAD, { user: { login: "someone-else" } });
	const dismissed = review(`**Code review: APPROVE** at \`${HEAD}\`.`, HEAD, { state: "DISMISSED" });
	const prose = review(`I don't approve at ${HEAD} yet.`);
	for (const reviews of [[outsider], [dismissed], [prose], []])
		assert.equal(decide({ head: HEAD, labels: [], reviews }).ok, false);
});

test("bare APPROVE and non-code headings do not count as a code review verdict", () => {
	const nonCodeApprovals = [
		`**APPROVE** at \`${HEAD}\`.`,
		`**Approve** at \`${HEAD}\`.`,
		`**Docs review: APPROVE** at \`${HEAD}\`.`,
		`Docs review: APPROVE at \`${HEAD}\`.`,
		`Docs review: **APPROVE** at \`${HEAD}\`.`,
		`Code review: APPROVE at \`${HEAD}\`.`,
	];
	for (const heading of nonCodeApprovals) {
		const alone = decide({ head: HEAD, labels: [], reviews: [review(heading)] });
		assert.equal(alone.ok, false, `expected ${heading} alone to fail`);
		assert.match(alone.reasons.join("\n"), /no code review verdict/u);

		const afterReject = decide({
			head: HEAD,
			labels: [],
			reviews: [review(`**Code review: Changes requested** at \`${HEAD}\`.`), review(heading)],
		});
		assert.equal(afterReject.ok, false, `expected ${heading} not to override Code review: Changes requested`);
		assert.match(afterReject.reasons.join("\n"), /not an approval/u);

		const afterApprove = decide({
			head: HEAD,
			labels: [],
			reviews: [approve(), review(heading)],
		});
		assert.equal(afterApprove.ok, true, `expected ${heading} after Code review: APPROVE to leave approval intact`);
	}

	const nonCodeRejects = [
		`**Changes requested** at \`${HEAD}\`.`,
		`**Docs review: Changes requested** at \`${HEAD}\`.`,
	];
	for (const heading of nonCodeRejects) {
		const afterApprove = decide({
			head: HEAD,
			labels: [],
			reviews: [approve(), review(heading)],
		});
		assert.equal(afterApprove.ok, true, `expected ${heading} not to match Code review or Security review`);
		assert.equal(afterApprove.securityScope, false);
	}
});

test("bare Clean and non-security headings do not count as a security review verdict", () => {
	const nonSecurityClean = [
		`**Clean** at \`${HEAD}\`.`,
		`**Docs review: Clean** at \`${HEAD}\`.`,
		`Docs review: **Clean** at \`${HEAD}\`.`,
		`Security review: Clean at \`${HEAD}\`.`,
	];
	for (const heading of nonSecurityClean) {
		const inScope = decide({ head: HEAD, labels: ["security"], reviews: [approve(), review(heading)] });
		assert.equal(inScope.ok, false, `expected ${heading} not to satisfy security scope`);
		assert.equal(inScope.securityScope, true);
		assert.match(inScope.reasons.join("\n"), /no security verdict/u);

		const afterReject = decide({
			head: HEAD,
			labels: [],
			reviews: [approve(), review(`**Security review: Changes requested** at \`${HEAD}\`.`), review(heading)],
		});
		assert.equal(afterReject.ok, false, `expected ${heading} not to override Security review: Changes requested`);
		assert.match(afterReject.reasons.join("\n"), /not clean/u);
	}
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

test("verdicts require the 'Code review:' and 'Security review:' prefixes", () => {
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

test("a pull request that changes scripts/exact-head-approvals.mjs needs a clean security verdict on the exact head", () => {
	const clean = review(`**Security review: Clean** at \`${HEAD}\`.`);
	const gateScript = ["docs/ci.md", "scripts/exact-head-approvals.mjs"];
	const missing = decide({ head: HEAD, labels: [], reviews: [approve()], files: gateScript });
	assert.equal(missing.ok, false);
	assert.equal(missing.securityScope, true);
	assert.match(missing.reasons.join("\n"), /changes scripts\/exact-head-approvals\.mjs, .*no security verdict/u);
	assert.match(missing.summaryReasons.join("\n"), /changes scripts\/exact-head-approvals\.mjs/u);
	assert.equal(decide({ head: HEAD, labels: [], reviews: [approve(), clean], files: gateScript }).ok, true);
	const stale = decide({
		head: HEAD,
		labels: [],
		reviews: [approve(), review(`**Security review: Clean** at \`${OLD}\`.`, OLD)],
		files: gateScript,
	});
	assert.equal(stale.ok, false);
	assert.match(stale.reasons.join("\n"), /posted on bbbbbbbbbb/u);
	const renamed = changedPaths([
		{ filename: "scripts/moved.mjs", previous_filename: "scripts/exact-head-approvals.mjs" },
	]);
	assert.equal(decide({ head: HEAD, labels: [], reviews: [approve()], files: renamed }).ok, false);
});

test("parseCliArgs accepts GitHub event mode (no args) and local --pr pre-queue mode, and rejects malformed flags", () => {
	assert.deepEqual(parseCliArgs([]), { mode: "event" });
	assert.deepEqual(parseCliArgs(["--pr", "8015"]), { mode: "pr", number: 8015, repo: "bastani-inc/atomic" });
	assert.deepEqual(parseCliArgs(["--pr", "8015", "--repo", "owner/repo"]), {
		mode: "pr",
		number: 8015,
		repo: "owner/repo",
	});
	assert.deepEqual(parseCliArgs(["--pr", "42"], "acme/app"), { mode: "pr", number: 42, repo: "acme/app" });
	for (const bad of [
		["--pr"],
		["--pr", "0"],
		["--pr", "8015/../../x"],
		["--repo", "bastani-inc/atomic"],
		["--pr", "8015", "--repo"],
		["--pr", "8015", "--repo", "../bad"],
		["--unknown"],
	]) {
		assert.throws(() => parseCliArgs(bad), `expected ${JSON.stringify(bad)} to throw`);
	}
});

test("subject rejects invalid pull request numbers, non-40-hex SHAs, and unexpected event names", () => {
	assert.deepEqual(
		subject("pull_request_review", { pull_request: { number: 7, head: { sha: HEAD }, base: { sha: OLD } } }),
		{ number: 7, head: HEAD, base: OLD },
	);
	for (const badNumber of ["7/../../orgs/x", "0", 0, -1, 1.5, Number.NaN, undefined]) {
		assert.throws(
			() =>
				subject("pull_request", { pull_request: { number: badNumber, head: { sha: HEAD }, base: { sha: OLD } } }),
			/pull request number/u,
			`expected bad number ${String(badNumber)} to throw`,
		);
	}
	for (const badSha of ["../../other", HEAD.slice(0, 10), "A".repeat(40), "g".repeat(40), undefined]) {
		assert.throws(
			() => subject("pull_request", { pull_request: { number: 7, head: { sha: badSha }, base: { sha: OLD } } }),
			/pull request head/u,
			`expected bad head ${String(badSha)} to throw`,
		);
		assert.throws(
			() => subject("pull_request", { pull_request: { number: 7, head: { sha: HEAD }, base: { sha: badSha } } }),
			/pull request base/u,
			`expected bad base ${String(badSha)} to throw`,
		);
	}
	assert.throws(
		() => subject("push", { pull_request: { number: 7, head: { sha: HEAD }, base: { sha: OLD } } }),
		/unexpected event/u,
	);
});

test("decide strips newlines and control characters from workflow paths and review lines in reasons", () => {
	const result = decide({
		head: HEAD,
		labels: [],
		reviews: [approve()],
		files: [".github/workflows/ci.yml\n- forged approved line\r\x00"],
	});
	assert.equal(result.ok, false);
	for (const reason of result.reasons) {
		assert.equal(/[\r\n\0]/u.test(reason), false, `reason must stay single-line without control chars: ${reason}`);
	}
});

test("decide rejects arbitrary non-hex commit_id text and omits untrusted workflow/review strings from step summary reasons", () => {
	const result = decide({
		head: HEAD,
		labels: [],
		reviews: [
			review(`**Code review: APPROVE** at \`${HEAD}\`.`, "<img src=x>"),
			review(`**Security review: Changes requested** <script>alert(1)</script> at \`${HEAD}\`.`, HEAD),
		],
		files: [".github/workflows/[click](https://evil.example).yml"],
	});
	assert.equal(result.ok, false);
	assert.match(result.reasons.join("\n"), /posted on unknown, not on the head/u);
	assert.ok(Array.isArray(result.summaryReasons) && result.summaryReasons.length === 2);
	const joinedSummary = result.summaryReasons.join("\n");
	assert.equal(
		joinedSummary.includes("evil.example"),
		false,
		`untrusted filename leaked into step summary: ${joinedSummary}`,
	);
	assert.equal(
		joinedSummary.includes("<script>"),
		false,
		`untrusted review text leaked into step summary: ${joinedSummary}`,
	);
	assert.equal(
		joinedSummary.includes("<img"),
		false,
		`untrusted commit_id leaked into step summary: ${joinedSummary}`,
	);
	assert.match(joinedSummary, /changes a file under \.github\//u);
	assert.match(joinedSummary, /the latest security verdict is not clean$/mu);

	const stepSummary = formatStepSummary(7, HEAD, result);
	assert.equal(stepSummary.includes("evil.example"), false);
	assert.equal(stepSummary.includes("<script>"), false);
	assert.equal(stepSummary.includes("<img"), false);
	assert.match(stepSummary, new RegExp(`^#7 at ${HEAD} is not approved at its exact head:`, "u"));
	assert.equal(canonicalShortSha(OLD), "bbbbbbbbbb");
	assert.equal(canonicalShortSha("<img src=x>"), "unknown");
	assert.equal(canonicalShortSha("abc"), "unknown");

	const cmdInjected = decide({
		head: HEAD,
		labels: [],
		reviews: [review(`**Code review: Changes requested** ::error::injected ##[set-variable] at \`${HEAD}\`.`, HEAD)],
		files: [".github/workflows/::add-mask::secret.yml"],
	});
	const formattedLog = formatSummary(7, HEAD, cmdInjected);
	const formattedStep = formatStepSummary(7, HEAD, cmdInjected);
	for (const output of [formattedLog, formattedStep]) {
		assert.equal(output.includes("::"), false, `runner command marker leaked: ${output}`);
		assert.equal(output.includes("##["), false, `legacy runner command marker leaked: ${output}`);
	}
});

test("parseRepository and buildGithubUrl keep outbound API requests within https://api.github.com/repos/", () => {
	assert.equal(parseRepository("bastani-inc/atomic"), "bastani-inc/atomic");
	for (const badRepo of ["", "only-one", "a/b/c", "../atomic", "bastani-inc/..", "./atomic", "a/b?x=1", "a/b#frag"]) {
		assert.throws(() => parseRepository(badRepo), `expected bad repo ${JSON.stringify(badRepo)} to throw`);
	}

	assert.equal(
		buildGithubUrl(`/repos/bastani-inc/atomic/compare/${OLD}...${HEAD}`),
		`https://api.github.com/repos/bastani-inc/atomic/compare/${OLD}...${HEAD}`,
	);
	assert.equal(
		buildGithubUrl("/repos/bastani-inc/atomic/pulls/7/reviews?per_page=100&page=1"),
		"https://api.github.com/repos/bastani-inc/atomic/pulls/7/reviews?per_page=100&page=1",
	);
	for (const badPath of [
		"@evil.example/repos/a/b",
		"//evil.example/repos/a/b",
		"/users/octocat",
		"/repos/a/b/pulls/1/../../issues",
		"/repos/a/b/%2e%2e/c",
		"/repos/a/b/./c",
		"/repos/a/b/%2f/c",
	]) {
		assert.throws(() => buildGithubUrl(badPath), `expected bad path ${JSON.stringify(badPath)} to throw`);
	}

	assert.equal(parseCommitSha(HEAD), HEAD);
	assert.equal(parsePullNumber(42), 42);
	assert.equal(parsePullNumber("42"), 42);
});

function trySymlinkFile(target, link) {
	try {
		symlinkSync(target, link);
		return true;
	} catch (error) {
		if (process.platform === "win32" && error?.code === "EPERM") return false;
		throw error;
	}
}

test("readEventFile and appendStepSummary refuse symlinks, traversal, relative paths, and missing summary targets", () => {
	const dir = mkdtempSync(join(tmpdir(), "atomic-approvals-test-"));
	try {
		const validEvent = join(dir, "event.json");
		writeFileSync(
			validEvent,
			JSON.stringify({ pull_request: { number: 7, head: { sha: HEAD }, base: { sha: OLD } } }),
		);
		assert.deepEqual(readEventFile(validEvent).pull_request.number, 7);

		const symlinkEvent = join(dir, "event-link.json");
		if (trySymlinkFile(validEvent, symlinkEvent)) {
			assert.throws(() => readEventFile(symlinkEvent), /symbolic link/u);
		}
		assert.throws(() => readEventFile("relative/event.json"), /absolute path/u);
		assert.throws(() => readEventFile(`${dir}/../event.json`), /\.\./u);
		assert.throws(() => readEventFile(`${validEvent}\0`), /NUL/u);
		assert.throws(() => readEventFile(dir), /regular file/u);

		const victim = join(dir, "victim.txt");
		writeFileSync(victim, "untouched");
		const symlinkSummary = join(dir, "summary-link.md");
		const hasSummarySymlink = trySymlinkFile(victim, symlinkSummary);
		if (hasSummarySymlink) {
			assert.throws(() => appendStepSummary(symlinkSummary, "forged"), /symbolic link/u);
			assert.equal(readFileSync(victim, "utf8"), "untouched");
		}

		const missingSummary = join(dir, "does-not-exist.md");
		assert.throws(() => appendStepSummary(missingSummary, "forged"));
		assert.equal(existsSync(missingSummary), false, "must not create a non-existent summary file");

		assert.throws(() => appendStepSummary("relative-summary.md", "forged"), /absolute path/u);
		assert.throws(() => appendStepSummary(`${dir}/../summary.md`, "forged"), /\.\./u);
		assert.throws(() => appendStepSummary(dir, "forged"), /regular file/u);

		if (process.platform !== "win32") {
			const fifoPath = join(dir, "named-pipe");
			const mkfifo = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
			assert.equal(mkfifo.status, 0, `mkfifo failed: ${mkfifo.stderr}`);
			const moduleUrl = new URL("./exact-head-approvals.mjs", import.meta.url).href;
			for (const [label, snippet] of [
				[
					"readEventFile",
					`import { readEventFile } from ${JSON.stringify(moduleUrl)}; readEventFile(${JSON.stringify(fifoPath)});`,
				],
				[
					"appendStepSummary",
					`import { appendStepSummary } from ${JSON.stringify(moduleUrl)}; appendStepSummary(${JSON.stringify(fifoPath)}, "forged");`,
				],
			]) {
				const probe = spawnSync(process.execPath, ["--input-type=module", "-e", snippet], {
					encoding: "utf8",
					timeout: 5_000,
				});
				assert.equal(probe.signal, null, `${label} on FIFO timed out or was killed (${probe.signal})`);
				assert.notEqual(probe.status, 0, `${label} on FIFO should fail`);
				assert.match(probe.stderr, /regular file/u, `${label} on FIFO should report regular-file error`);
			}
		}

		const summaryFile = join(dir, "step_summary.md");
		writeFileSync(summaryFile, "");
		const text = formatSummary(7, HEAD, { ok: true, reasons: [], securityScope: true });
		appendStepSummary(summaryFile, text);
		assert.equal(
			readFileSync(summaryFile, "utf8"),
			`#7 is approved at its exact head ${HEAD}, with a clean security review there.\n`,
		);

		const hugeSummary = join(dir, "huge_summary.md");
		writeFileSync(hugeSummary, "");
		appendStepSummary(hugeSummary, "x".repeat(32 * 1024));
		const written = readFileSync(hugeSummary, "utf8");
		assert.ok(Buffer.byteLength(written, "utf8") <= 16 * 1024, "summary write must be bounded to 16 KiB");
		assert.ok(written.endsWith("…\n"));

		const scriptPath = fileURLToPath(new URL("./exact-head-approvals.mjs", import.meta.url));
		const badEventFile = join(dir, "bad-event.json");
		writeFileSync(
			badEventFile,
			JSON.stringify({ pull_request: { number: "7/../../orgs/x", head: { sha: HEAD }, base: { sha: OLD } } }),
		);
		const child = spawnSync(process.execPath, [scriptPath], {
			env: {
				PATH: process.env.PATH,
				GITHUB_REPOSITORY: "bastani-inc/atomic",
				GITHUB_EVENT_NAME: "pull_request",
				GITHUB_EVENT_PATH: badEventFile,
				GITHUB_STEP_SUMMARY: hasSummarySymlink ? symlinkSummary : summaryFile,
				GH_TOKEN: "dummy-token",
			},
			encoding: "utf8",
		});
		assert.notEqual(child.status, 0);
		assert.match(child.stderr, /pull request number/u);
		assert.equal(readFileSync(victim, "utf8"), "untouched");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fetchGithubJson disables redirects and rejects 3xx responses without reading their body", async () => {
	for (const status of [301, 302, 307, 308]) {
		let calls = 0;
		let jsonRead = false;
		const fakeFetch = async (url, init) => {
			calls += 1;
			assert.equal(url, "https://api.github.com/repos/bastani-inc/atomic/pulls/7");
			assert.equal(init.redirect, "manual");
			return {
				ok: false,
				status,
				type: "basic",
				json: async () => {
					jsonRead = true;
					return { head: { sha: HEAD } };
				},
				text: async () => "redirected",
			};
		};
		await assert.rejects(
			() => fetchGithubJson("/repos/bastani-inc/atomic/pulls/7", "tok", fakeFetch),
			new RegExp(`unexpected redirect ${status}`, "u"),
		);
		assert.equal(calls, 1);
		assert.equal(jsonRead, false);
	}

	const okPayload = await fetchGithubJson("/repos/bastani-inc/atomic/pulls/7", "tok", async (_url, init) => {
		assert.equal(init.redirect, "manual");
		return new Response(JSON.stringify({ head: { sha: HEAD } }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	});
	assert.deepEqual(okPayload, { head: { sha: HEAD } });
});

test("readBoundedUtf8 and readEventFile enforce the byte cap during reads even if a file grows after fstat", () => {
	const dir = mkdtempSync(join(tmpdir(), "atomic-approvals-cap-"));
	try {
		const exact = join(dir, "exact.json");
		const exactContent = '{"a":1}';
		writeFileSync(exact, exactContent);
		assert.deepEqual(readEventFile(exact, Buffer.byteLength(exactContent, "utf8")), { a: 1 });
		assert.throws(() => readEventFile(exact, Buffer.byteLength(exactContent, "utf8") - 1), /exceeds/u);

		const growing = join(dir, "growing.json");
		writeFileSync(growing, '{"x":"1234"}');
		const fd = openSync(growing, fsConstants.O_RDONLY);
		try {
			const cap = 16;
			assert.ok(fstatSync(fd).size <= cap, "initial fstat size is within cap");
			appendFileSync(growing, "y".repeat(128 * 1024));
			assert.throws(() => readBoundedUtf8(fd, cap, "GITHUB_EVENT_PATH"), /exceeds 16 bytes/u);
		} finally {
			closeSync(fd);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("CLI --pr mode fails closed on missing GH_TOKEN or malformed flags before any API or event-file read", () => {
	const scriptPath = fileURLToPath(new URL("./exact-head-approvals.mjs", import.meta.url));
	const baseEnv = { PATH: process.env.PATH, GITHUB_EVENT_PATH: "/nonexistent/event.json" };

	const missingToken = spawnSync(process.execPath, [scriptPath, "--pr", "8020"], {
		env: baseEnv,
		encoding: "utf8",
	});
	assert.notEqual(missingToken.status, 0);
	assert.match(missingToken.stderr, /missing GH_TOKEN/u);

	const badPr = spawnSync(process.execPath, [scriptPath, "--pr", "8020/../../orgs/x"], {
		env: { ...baseEnv, GH_TOKEN: "dummy-token" },
		encoding: "utf8",
	});
	assert.notEqual(badPr.status, 0);
	assert.match(badPr.stderr, /pull request number/u);

	const badRepo = spawnSync(process.execPath, [scriptPath, "--pr", "8020", "--repo", "../bad"], {
		env: { ...baseEnv, GH_TOKEN: "dummy-token" },
		encoding: "utf8",
	});
	assert.notEqual(badRepo.status, 0);
	assert.match(badRepo.stderr, /unexpected repository/u);

	const unknownFlag = spawnSync(process.execPath, [scriptPath, "--unknown"], {
		env: { ...baseEnv, GH_TOKEN: "dummy-token" },
		encoding: "utf8",
	});
	assert.notEqual(unknownFlag.status, 0);
	assert.match(unknownFlag.stderr, /unexpected argument/u);
});
