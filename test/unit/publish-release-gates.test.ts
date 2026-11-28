import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { describe, test } from "vitest";
import {
	collectConfiguredRequiredChecks,
	createReleaseBoundary,
	evaluatePreparationReuse,
	evaluatePublishRuns,
	evaluateRequiredChecks,
	mergeExactHead,
	type PollClock,
	type PublishRun,
	pollPublish,
	pollRequiredChecks,
	prereleaseVersionPattern,
	type ReleaseCommandResult,
	type ReleaseCommandTransport,
	type RequiredChecksSnapshot,
	releaseVersionPattern,
	validateReleaseRequest,
} from "../../scripts/release/publish-release-gates.js";
import { renderChangelogPage } from "../../scripts/sync-changelog-docs.js";
import { bunExecutable } from "../helpers/runtime.js";

const headSha = "1".repeat(40);
const baseSha = "2".repeat(40);
const releaseSha = "3".repeat(40);
const release = { kind: "release" as const, version: "1.2.3", branch: "release/1.2.3" };
const publishedReleaseSha = "5d0bed847a646e3ad6bcf63346e5523679b5615e";
const publishedRelease = {
	kind: "prerelease" as const,
	version: "0.9.16-alpha.1",
	branch: "prerelease/0.9.16-alpha.1",
};
const expectedPublish = { release: publishedRelease, releaseSha: publishedReleaseSha };
const pullRequest = { url: "https://github.com/bastani-inc/atomic/pull/42", number: 42, headSha };
const expectedCi = { release, baseRef: "main", pullRequest };
const unprotectedBranchResponse =
	'{"message":"Branch not protected","documentation_url":"https://docs.github.com/rest/branches/branch-protection#get-status-checks-protection","status":"404"}';

function ciSnapshot(overrides: Partial<RequiredChecksSnapshot> = {}): RequiredChecksSnapshot {
	return {
		pullRequest: {
			number: 42,
			url: pullRequest.url,
			state: "open",
			merged: false,
			baseRef: "main",
			headRef: release.branch,
			headSha,
			repository: "bastani-inc/atomic",
		},
		required: [{ context: "test (linux)", appId: 15368 }],
		observations: [],
		mergeableState: "clean",
		...overrides,
	};
}

function publishRun(overrides: Partial<PublishRun> = {}): PublishRun {
	return {
		id: 100,
		repository: "bastani-inc/atomic",
		workflowPath: ".github/workflows/publish.yml",
		workflowName: "Publish 0.9.16-alpha.1",
		displayTitle: "Publish 0.9.16-alpha.1",
		event: "push",
		headBranch: "0.9.16-alpha.1",
		headSha: publishedReleaseSha,
		status: "completed",
		conclusion: "success",
		url: "https://github.com/bastani-inc/atomic/actions/runs/100",
		...overrides,
	};
}

function fakeClock(): PollClock & { readonly elapsed: () => number } {
	let now = 0;
	return {
		now: () => now,
		sleep: async (milliseconds, signal) => {
			if (signal.aborted) throw signal.reason;
			now += milliseconds;
		},
		elapsed: () => now,
	};
}

function validReuseState() {
	return {
		worktreeStatus: "",
		baseSha,
		remoteSha: headSha,
		localSha: headSha,
		pullRequests: [
			{
				url: pullRequest.url,
				number: pullRequest.number,
				state: "open",
				merged: false,
				baseRef: "main",
				repository: "bastani-inc/atomic",
				headRef: release.branch,
				headSha,
			},
		],
		commit: { sha: headSha, parents: [baseSha], changedFiles: ["packages/coding-agent/CHANGELOG.md"] },
	};
}

function commandResult(stdout = "", exitCode = 0, stderr = ""): ReleaseCommandResult {
	return { exitCode, stdout, stderr };
}

function apiPull() {
	return {
		number: 42,
		html_url: pullRequest.url,
		state: "open",
		merged: false,
		base: { ref: "main", repo: { full_name: "bastani-inc/atomic" } },
		head: { ref: release.branch, sha: headSha, repo: { full_name: "bastani-inc/atomic" } },
		mergeable_state: "clean",
	};
}

function fakeTransport(
	respond: (
		argv: readonly string[],
		call: number,
		signal: AbortSignal,
	) => ReleaseCommandResult | Promise<ReleaseCommandResult>,
): ReleaseCommandTransport & {
	readonly calls: readonly (readonly string[])[];
	readonly signals: readonly AbortSignal[];
} {
	const calls: (readonly string[])[] = [];
	const signals: AbortSignal[] = [];
	return {
		calls,
		signals,
		run: async (argv, _cwd, signal) => {
			calls.push(argv);
			signals.push(signal);
			return await respond(argv, calls.length, signal);
		},
	};
}

function exactPreparationResponse(argv: readonly string[], worktreeStatus = ""): ReleaseCommandResult | undefined {
	const command = argv.join(" ");
	if (command === "git status --porcelain=v1 --untracked-files=all") return commandResult(worktreeStatus);
	if (command.includes(`git ls-remote --heads origin refs/heads/${release.branch}`)) {
		return commandResult(`${headSha}\trefs/heads/${release.branch}`);
	}
	if (command.includes("git ls-remote --heads origin refs/heads/main")) {
		return commandResult(`${baseSha}\trefs/heads/main`);
	}
	if (command.includes(`git rev-parse --verify --quiet --end-of-options refs/heads/${release.branch}`)) {
		return commandResult(headSha);
	}
	if (command.includes("/pulls?state=open")) return commandResult(JSON.stringify([apiPull()]));
	return undefined;
}

describe("publish-release request validation", () => {
	test("accepts stable and alpha versions with matching release kinds", () => {
		assert.equal(releaseVersionPattern.test("1.2.3"), true);
		assert.equal(prereleaseVersionPattern.test("1.2.3-alpha.1"), true);
		assert.deepEqual(validateReleaseRequest("release", "1.2.3"), release);
		assert.deepEqual(validateReleaseRequest("prerelease", "1.2.3-alpha.1"), {
			kind: "prerelease",
			version: "1.2.3-alpha.1",
			branch: "prerelease/1.2.3-alpha.1",
		});
	});

	test("rejects placeholders, leading v, mismatched kinds, and alpha revision zero", () => {
		for (const [kind, version] of [
			["release", "0.0.0"],
			["release", "v1.2.3"],
			["release", "01.2.3"],
			["release", "1.2.3-alpha.1"],
			["prerelease", "1.2.3"],
			["prerelease", "1.2.3-alpha.0"],
		] as const) {
			assert.throws(() => validateReleaseRequest(kind, version), /target_version/u);
		}
	});
});

test("the preparation CLI rejects invalid release requests before reading the repository", () => {
	for (const [kind, version, base, expected] of [
		["release", "v1.2.3", "main", /target_version/u],
		["prerelease", "1.2.3", "main", /target_version/u],
		["release", "1.2.3", "origin/main", /canonical remote branch name/u],
	] as const) {
		const result = spawnSync(
			bunExecutable(),
			[
				"scripts/release/publish-release.ts",
				"inspect-preparation",
				"--kind",
				kind,
				"--version",
				version,
				"--base",
				base,
				"--dry-run",
			],
			{ encoding: "utf8" },
		);
		assert.equal(result.status, 1, result.stderr);
		assert.match(JSON.parse(result.stdout).summary, expected);
	}
});

test("exact-head merge refuses changed PRs and absent or failed checks; a verified dry run has no side effects", async () => {
	const olderBase = "a".repeat(40);
	for (const state of [
		"drift",
		"wrong PR",
		"missing",
		"failed",
		"inconsistent merge",
		"unrelated parent",
		"passed",
		"execute",
		"interrupt during pull",
	] as const) {
		let prReads = 0;
		let merged = false;
		const inspection = new AbortController();
		const sync = new AbortController();
		let pullFinished = false;
		const transport = fakeTransport((argv, _call, signal) => {
			const cmd = argv.join(" ");
			const prep = exactPreparationResponse(argv);
			if (prep) return prep;
			if (cmd.endsWith("/pulls/42")) {
				const pr = apiPull();
				if (state === "drift") pr.head.sha = "7".repeat(40);
				if (state === "wrong PR") pr.number = 43;
				prReads++;
				if (merged || (state === "inconsistent merge" && prReads === 2))
					return commandResult(
						JSON.stringify({ ...pr, state: "closed", merged: true, merge_commit_sha: baseSha }),
					);
				return commandResult(JSON.stringify(pr));
			}
			if (cmd.endsWith(`/compare/${baseSha}...${headSha}?per_page=1`))
				return commandResult(
					JSON.stringify({
						base_commit: { sha: baseSha },
						merge_base_commit: { sha: state === "unrelated parent" ? "b".repeat(40) : olderBase },
						ahead_by: state === "unrelated parent" ? 2 : 1,
					}),
				);
			if (cmd.includes(`commits/${headSha}?`))
				return commandResult(
					JSON.stringify({
						sha: headSha,
						parents: [{ sha: state === "passed" || state === "unrelated parent" ? olderBase : baseSha }],
						files: [{ filename: "packages/coding-agent/CHANGELOG.md" }],
					}),
				);
			if (cmd.includes("/protection/required_status_checks"))
				return commandResult(JSON.stringify({ checks: [{ context: "ci", app_id: 1 }] }));
			if (cmd.includes("/rules/branches")) return commandResult("[]");
			if (cmd.includes("/check-runs"))
				return commandResult(
					JSON.stringify({
						check_runs:
							state === "missing"
								? []
								: [
										{
											id: 1,
											name: "ci",
											status: "completed",
											conclusion: state === "failed" ? "failure" : "success",
											app: { id: 1 },
										},
									],
					}),
				);
			if (cmd.includes("/status?")) return commandResult('{"statuses":[]}');
			if (state === "execute" || state === "interrupt during pull") {
				if (cmd === `gh pr merge ${pullRequest.url} --squash --match-head-commit ${headSha}`) {
					merged = true;
					return commandResult();
				}
				if (cmd === "git fetch --no-tags origin refs/heads/main") {
					inspection.abort(new DOMException("pre-merge deadline expired", "TimeoutError"));
					signal.throwIfAborted();
					return commandResult();
				}
				if (cmd === "git pull --ff-only origin main") {
					if (state === "interrupt during pull") sync.abort(new Error("user stopped release"));
					signal.throwIfAborted();
					pullFinished = true;
					return commandResult();
				}
				if (cmd === "git switch main" || cmd === `git merge-base --is-ancestor ${baseSha} ${baseSha}`)
					return commandResult();
				if (cmd === "git rev-parse HEAD") return commandResult(baseSha);
				if (cmd === "git branch --show-current") return commandResult("main");
			}
			throw Error(`Unexpected operation: ${cmd}`);
		});
		const gate = mergeExactHead(
			{
				cwd: "/unused",
				baseRef: "main",
				release,
				pullRequest,
				signal: inspection.signal,
				syncSignal: sync.signal,
				dryRun: state === "passed",
			},
			transport,
		);
		if (state === "passed") assert.equal((await gate).action, "would-merge-exact-head");
		else if (state === "execute") {
			assert.equal((await gate).baseSha, baseSha);
			assert.equal(merged, true);
		} else if (state === "interrupt during pull") {
			await assert.rejects(gate, /user stopped release/u);
			assert.equal(pullFinished, true);
		} else
			await assert.rejects(
				gate,
				/Expected open or merged|pending or not yet created|terminal failure|merged state changed|not exactly one commit/u,
			);
	}
});

test("an empty configured required-check set fails closed", () => {
	const result = evaluateRequiredChecks(ciSnapshot({ required: [] }), expectedCi);
	assert.equal(result.status, "failed");
	assert.match(result.summary, /protection.*empty/u);
});

test("configured checks preserve branch-protection and ruleset order, app identity, and duplicates", () => {
	assert.deepEqual(
		collectConfiguredRequiredChecks({ contexts: ["legacy"], checks: [{ context: "linux", app_id: 15368 }] }, [
			{ type: "creation" },
			{
				type: "required_status_checks",
				parameters: {
					required_status_checks: [{ context: "windows", integration_id: 15368 }, { context: "legacy" }],
				},
			},
		]),
		[
			{ context: "legacy", appId: null },
			{ context: "linux", appId: 15368 },
			{ context: "windows", appId: 15368 },
			{ context: "legacy", appId: null },
		],
	);
});

test("preparation adapter treats an absent local prerelease branch as preparation state", async () => {
	const prerelease = {
		kind: "prerelease" as const,
		version: "0.9.16-alpha.1",
		branch: "prerelease/0.9.16-alpha.1",
	};
	const transport = fakeTransport((argv) => {
		const command = argv.join(" ");
		if (command === "git status --porcelain=v1 --untracked-files=all") return commandResult();
		if (command === `git ls-remote --heads origin refs/heads/${prerelease.branch}`) return commandResult();
		if (command === "git ls-remote --heads origin refs/heads/main") {
			return commandResult(`${baseSha}\trefs/heads/main`);
		}
		if (command === `git show-ref --verify refs/heads/${prerelease.branch}`) {
			return commandResult("", 128, `fatal: 'refs/heads/${prerelease.branch}' - not a valid ref`);
		}
		if (command === `git rev-parse --verify --quiet --end-of-options refs/heads/${prerelease.branch}`) {
			return commandResult("", 1);
		}
		if (command.includes("/pulls?state=open")) return commandResult("[]");
		throw new Error(`unexpected fake command: ${command}`);
	});

	const result = await createReleaseBoundary("/safe/fake/repository", { transport }).inspectPreparation({
		cwd: "/safe/fake/repository",
		release: prerelease,
		baseRef: "main",
		signal: new AbortController().signal,
	});

	assert.deepEqual(result, {
		mode: "prepare",
		baseSha,
		summary: `No existing ${prerelease.branch} branch or open PR; prepare from ${baseSha}.`,
	});
});

test("preparation sends slash-named base and release branches to GitHub as one encoded path segment or query value", async () => {
	// GitHub documents {branch} as a single path parameter, so its '/' is sent as %2F, as Octokit does.
	const baseRef = "rmwf/x";
	const prerelease = validateReleaseRequest("prerelease", "0.9.16-alpha.1");
	const github = new Map([
		[
			"repos/bastani-inc/atomic/branches/rmwf%2Fx/protection/required_status_checks",
			JSON.stringify({ checks: [{ context: "test (linux)", app_id: 15368 }] }),
		],
		["repos/bastani-inc/atomic/rules/branches/rmwf%2Fx?per_page=100&page=1", "[]"],
		["repos/bastani-inc/atomic/pulls?state=open&head=bastani-inc%3Aprerelease%2F0.9.16-alpha.1&per_page=100", "[]"],
	]);
	const transport = fakeTransport((argv) => {
		const command = argv.join(" ");
		if (command === "git status --porcelain=v1 --untracked-files=all") return commandResult();
		if (command === "git ls-remote --heads origin refs/heads/prerelease/0.9.16-alpha.1") return commandResult();
		if (command === "git ls-remote --heads origin refs/heads/rmwf/x")
			return commandResult(`${baseSha}\trefs/heads/rmwf/x`);
		if (command === "git rev-parse --verify --quiet --end-of-options refs/heads/prerelease/0.9.16-alpha.1") {
			return commandResult("", 1);
		}
		const response = argv[0] === "gh" && argv[1] === "api" ? github.get(argv[2] ?? "") : undefined;
		if (response !== undefined) return commandResult(response);
		throw new Error(`unexpected fake command: ${command}`);
	});

	const result = await createReleaseBoundary("/safe/fake/repository", { transport }).inspectPreparation({
		cwd: "/safe/fake/repository",
		release: prerelease,
		baseRef,
		signal: new AbortController().signal,
	});

	assert.equal(result.mode, "prepare");
	assert.deepEqual(
		transport.calls.filter((argv) => argv[0] === "gh").map((argv) => argv.join(" ")),
		[...github.keys()].map((endpoint) => `gh api ${endpoint}`),
	);
});

test("release-0.9.15 retry regression reuses the exact changelog-only branch, commit, and PR", () => {
	const result = evaluatePreparationReuse(release, "main", validReuseState());
	assert.deepEqual(result, {
		mode: "reuse",
		summary: `Reusing exact changelog-only ${release.branch} commit ${headSha} and PR #42.`,
		changedFiles: ["packages/coding-agent/CHANGELOG.md"],
		pullRequest,
	});
});

test("conflicting reuse base, files, commit, branch, and PR identity are rejected", () => {
	const valid = validReuseState();
	assert.throws(
		() => evaluatePreparationReuse(release, "main", { ...valid, localSha: "4".repeat(40) }),
		/local .* expected remote/u,
	);
	assert.throws(
		() =>
			evaluatePreparationReuse(release, "main", {
				...valid,
				commit: { ...valid.commit, parents: ["5".repeat(40)] },
			}),
		/not exactly one commit atop/u,
	);
	assert.throws(
		() => evaluatePreparationReuse(release, "main", { ...valid, commit: { ...valid.commit, sha: "6".repeat(40) } }),
		/not exactly one commit atop/u,
	);
	assert.throws(
		() =>
			evaluatePreparationReuse(release, "main", {
				...valid,
				commit: { ...valid.commit, changedFiles: ["package.json"] },
			}),
		/not changelog-only/u,
	);
	assert.throws(
		() =>
			evaluatePreparationReuse(release, "main", {
				...valid,
				pullRequests: [{ ...valid.pullRequests[0], baseRef: "next" }],
			}),
		/PR identity conflicts/u,
	);
});

test("preparation reuse validates the generated page against the exact remote commit", async () => {
	const notes = "packages/coding-agent/CHANGELOG.md";
	const page = "packages/coding-agent/docs/changelog.mdx";
	const storage = "packages/coding-agent/docs/storage.mdx";
	const content = "## [1.2.3] - 2026-11-28\n\nRead [Storage](docs/storage.md).";
	const sourceSha = "4".repeat(40);
	const generated = renderChangelogPage(
		[{ version: "1.2.3", major: 1, minor: 2, patch: 3, prerelease: null, content }],
		new Set(["storage"]),
	);
	const inspect = (pageBytes: string) => {
		const pageSha = execFileSync("git", ["hash-object", "--stdin"], { input: pageBytes, encoding: "utf8" }).trim();
		const transport = fakeTransport((argv) => {
			const preparation = exactPreparationResponse(argv);
			if (preparation !== undefined) return preparation;
			const endpoint = argv[2];
			if (endpoint?.endsWith(`/commits/${headSha}?per_page=100&page=1`)) {
				return commandResult(
					JSON.stringify({
						sha: headSha,
						parents: [{ sha: baseSha }],
						files: [{ filename: notes }, { filename: page }],
					}),
				);
			}
			if (endpoint?.endsWith(`/git/trees/${headSha}?recursive=1`)) {
				return commandResult(
					JSON.stringify({
						truncated: false,
						tree: [
							{ path: notes, mode: "100644", sha: sourceSha },
							{ path: page, mode: "100644", sha: pageSha },
							{ path: storage, mode: "100644", sha: "5".repeat(40) },
						],
					}),
				);
			}
			if (endpoint?.endsWith(`/git/blobs/${sourceSha}`)) {
				return commandResult(
					JSON.stringify({ encoding: "base64", content: Buffer.from(content).toString("base64") }),
				);
			}
			throw new Error(`unexpected fake command: ${argv.join(" ")}`);
		});
		const cwd = "/safe/fake/repository";
		return createReleaseBoundary(cwd, { transport }).inspectPreparation({
			cwd,
			release,
			baseRef: "main",
			signal: new AbortController().signal,
		});
	};

	const result = await inspect(generated);
	assert.equal(result.mode, "reuse");
	assert.deepEqual(result.changedFiles, [notes, page]);
	await assert.rejects(inspect(generated.trimEnd()), /changelog\.mdx does not match the generated page/u);
});

test("preparation adapter exhausts commit pages and validates both sides of renames", async () => {
	const firstPage = Array.from({ length: 100 }, (_, index) => ({
		filename: `packages/package-${index}/CHANGELOG.md`,
	}));
	const paginated = fakeTransport((argv) => {
		const preparation = exactPreparationResponse(argv);
		if (preparation !== undefined) return preparation;
		const command = argv.join(" ");
		if (command.endsWith(`commits/${headSha}?per_page=100&page=1`)) {
			return commandResult(JSON.stringify({ sha: headSha, parents: [{ sha: baseSha }], files: firstPage }));
		}
		if (command.endsWith(`commits/${headSha}?per_page=100&page=2`)) {
			return commandResult(
				JSON.stringify({ sha: headSha, parents: [{ sha: baseSha }], files: [{ filename: "package.json" }] }),
			);
		}
		throw new Error(`unexpected fake command: ${command}`);
	});
	await assert.rejects(
		createReleaseBoundary("/safe/fake/repository", { transport: paginated }).inspectPreparation({
			cwd: "/safe/fake/repository",
			release,
			baseRef: "main",
			signal: new AbortController().signal,
		}),
		/not changelog-only.*package\.json/u,
	);
	assert.ok(paginated.calls.some((argv) => argv.join(" ").endsWith("per_page=100&page=2")));

	const renamed = fakeTransport((argv) => {
		const preparation = exactPreparationResponse(argv);
		if (preparation !== undefined) return preparation;
		const command = argv.join(" ");
		if (command.endsWith(`commits/${headSha}?per_page=100&page=1`)) {
			return commandResult(
				JSON.stringify({
					sha: headSha,
					parents: [{ sha: baseSha }],
					files: [{ filename: "packages/new/CHANGELOG.md", previous_filename: "package.json" }],
				}),
			);
		}
		throw new Error(`unexpected fake command: ${command}`);
	});
	await assert.rejects(
		createReleaseBoundary("/safe/fake/repository", { transport: renamed }).inspectPreparation({
			cwd: "/safe/fake/repository",
			release,
			baseRef: "main",
			signal: new AbortController().signal,
		}),
		/not changelog-only.*package\.json/u,
	);
});

test("rules lookup failures cannot be hidden by a partial classic protection set", async () => {
	const transport = fakeTransport((argv) => {
		const command = argv.join(" ");
		if (command.endsWith(`/pulls/${pullRequest.number}`)) return commandResult(JSON.stringify(apiPull()));
		if (command.includes("/protection/required_status_checks")) {
			return commandResult(JSON.stringify({ contexts: ["classic"] }));
		}
		if (command.includes("/rules/branches/main")) return commandResult("", 1, "HTTP 404: Not Found");
		if (command.includes("/check-runs")) {
			return commandResult(
				JSON.stringify({
					check_runs: [{ id: 1, name: "classic", status: "completed", conclusion: "success", app: { id: 1 } }],
				}),
			);
		}
		if (command.includes("/status?")) return commandResult(JSON.stringify({ statuses: [] }));
		throw new Error(`unexpected fake command: ${command}`);
	});
	await assert.rejects(
		createReleaseBoundary("/safe/fake/repository", {
			transport,
			clock: fakeClock(),
			requiredCheckIntervalMs: 1,
			requiredCheckTimeoutMs: 2,
		}).waitForRequiredChecks({ release, baseRef: "main", pullRequest, signal: new AbortController().signal }),
		/rules\/branches\/main\?per_page=100&page=1 failed.*404/u,
	);
});

test("branch rules paginate before a page-two app-bound check can pass", async () => {
	const firstPage = [
		{
			type: "required_status_checks",
			parameters: { required_status_checks: [{ context: "page-one", integration_id: 15368 }] },
		},
		...Array.from({ length: 99 }, () => ({ type: "creation" })),
	];
	const transport = fakeTransport((argv) => {
		const command = argv.join(" ");
		if (command.endsWith(`/pulls/${pullRequest.number}`)) return commandResult(JSON.stringify(apiPull()));
		if (command.includes("/protection/required_status_checks")) return commandResult(JSON.stringify({}));
		if (command.endsWith("/rules/branches/main")) return commandResult(JSON.stringify(firstPage));
		if (command.endsWith("/rules/branches/main?per_page=100&page=1")) {
			return commandResult(JSON.stringify(firstPage));
		}
		if (command.endsWith("/rules/branches/main?per_page=100&page=2")) {
			return commandResult(
				JSON.stringify([
					{
						type: "required_status_checks",
						parameters: { required_status_checks: [{ context: "page-two", integration_id: 15368 }] },
					},
				]),
			);
		}
		if (command.includes("/check-runs")) {
			return commandResult(
				JSON.stringify({
					check_runs: [
						{ id: 1, name: "page-one", status: "completed", conclusion: "success", app: { id: 15368 } },
					],
				}),
			);
		}
		if (command.includes("/status?")) return commandResult(JSON.stringify({ statuses: [] }));
		throw new Error(`unexpected fake command: ${command}`);
	});
	const result = await createReleaseBoundary("/safe/fake/repository", {
		transport,
		clock: fakeClock(),
		requiredCheckIntervalMs: 1,
		requiredCheckTimeoutMs: 2,
	}).waitForRequiredChecks({ release, baseRef: "main", pullRequest, signal: new AbortController().signal });
	assert.equal(result.status, "failed");
	assert.match(result.summary, /not yet created.*page-two \(app 15368\)/u);
	const ruleCalls = transport.calls
		.map((argv) => argv.join(" "))
		.filter((command) => command.includes("/rules/branches/"));
	assert.ok(ruleCalls.some((command) => command.endsWith("/rules/branches/main?per_page=100&page=1")));
	assert.ok(ruleCalls.some((command) => command.endsWith("/rules/branches/main?per_page=100&page=2")));
	assert.equal(
		ruleCalls.some((command) => command.endsWith("&page=3")),
		false,
	);
});

test("a later branch-rules page API failure rejects without evaluating partial rules", async () => {
	const transport = fakeTransport((argv) => {
		const command = argv.join(" ");
		if (command.endsWith(`/pulls/${pullRequest.number}`)) return commandResult(JSON.stringify(apiPull()));
		if (command.includes("/protection/required_status_checks")) return commandResult(JSON.stringify({}));
		if (command.endsWith("/rules/branches/main?per_page=100&page=1")) {
			return commandResult(JSON.stringify(Array.from({ length: 100 }, () => ({ type: "creation" }))));
		}
		if (command.endsWith("/rules/branches/main?per_page=100&page=2")) {
			return commandResult("", 1, "authentication denied");
		}
		if (command.includes("/check-runs")) return commandResult(JSON.stringify({ check_runs: [] }));
		if (command.includes("/status?")) return commandResult(JSON.stringify({ statuses: [] }));
		throw new Error(`unexpected fake command: ${command}`);
	});
	await assert.rejects(
		createReleaseBoundary("/safe/fake/repository", { transport }).waitForRequiredChecks({
			release,
			baseRef: "main",
			pullRequest,
			signal: new AbortController().signal,
		}),
		/rules\/branches\/main\?per_page=100&page=2 failed.*authentication denied/u,
	);
});

test("malformed JSON on a later branch-rules page rejects without evaluating partial rules", async () => {
	const transport = fakeTransport((argv) => {
		const command = argv.join(" ");
		if (command.endsWith(`/pulls/${pullRequest.number}`)) return commandResult(JSON.stringify(apiPull()));
		if (command.includes("/protection/required_status_checks")) return commandResult(JSON.stringify({}));
		if (command.endsWith("/rules/branches/main?per_page=100&page=1")) {
			return commandResult(JSON.stringify(Array.from({ length: 100 }, () => ({ type: "creation" }))));
		}
		if (command.endsWith("/rules/branches/main?per_page=100&page=2")) return commandResult("{");
		if (command.includes("/check-runs")) return commandResult(JSON.stringify({ check_runs: [] }));
		if (command.includes("/status?")) return commandResult(JSON.stringify({ statuses: [] }));
		throw new Error(`unexpected fake command: ${command}`);
	});
	await assert.rejects(
		createReleaseBoundary("/safe/fake/repository", { transport }).waitForRequiredChecks({
			release,
			baseRef: "main",
			pullRequest,
			signal: new AbortController().signal,
		}),
		SyntaxError,
	);
});

test("valid non-array JSON on a later branch-rules page fails closed", async () => {
	const firstPage = [
		{
			type: "required_status_checks",
			parameters: { required_status_checks: [{ context: "page-one", integration_id: 15368 }] },
		},
		...Array.from({ length: 99 }, () => ({ type: "creation" })),
	];
	const transport = fakeTransport((argv) => {
		const command = argv.join(" ");
		if (command.endsWith(`/pulls/${pullRequest.number}`)) return commandResult(JSON.stringify(apiPull()));
		if (command.includes("/protection/required_status_checks")) return commandResult(JSON.stringify({}));
		if (command.endsWith("/rules/branches/main?per_page=100&page=1")) {
			return commandResult(JSON.stringify(firstPage));
		}
		if (command.endsWith("/rules/branches/main?per_page=100&page=2")) return commandResult(JSON.stringify("x"));
		if (command.includes("/check-runs")) {
			return commandResult(
				JSON.stringify({
					check_runs: [
						{ id: 1, name: "page-one", status: "completed", conclusion: "success", app: { id: 15368 } },
					],
				}),
			);
		}
		if (command.includes("/status?")) return commandResult(JSON.stringify({ statuses: [] }));
		throw new Error(`unexpected fake command: ${command}`);
	});
	await assert.rejects(
		createReleaseBoundary("/safe/fake/repository", { transport }).waitForRequiredChecks({
			release,
			baseRef: "main",
			pullRequest,
			signal: new AbortController().signal,
		}),
		/GitHub branch-rules page 2 response must be an array/u,
	);
});

test("the exact classic unprotected-branch response is the only allowed absent source", async () => {
	const transport = fakeTransport((argv) => {
		const command = argv.join(" ");
		if (command.endsWith(`/pulls/${pullRequest.number}`)) return commandResult(JSON.stringify(apiPull()));
		if (command.includes("/protection/required_status_checks")) {
			return commandResult(unprotectedBranchResponse, 1, "gh: Branch not protected (HTTP 404)");
		}
		if (command.includes("/rules/branches/main")) {
			return commandResult(
				JSON.stringify([
					{
						type: "required_status_checks",
						parameters: { required_status_checks: [{ context: "rules-only", integration_id: 15368 }] },
					},
				]),
			);
		}
		if (command.includes("/check-runs")) {
			return commandResult(
				JSON.stringify({
					check_runs: [
						{ id: 1, name: "rules-only", status: "completed", conclusion: "success", app: { id: 15368 } },
					],
				}),
			);
		}
		if (command.includes("/status?")) return commandResult(JSON.stringify({ statuses: [] }));
		throw new Error(`unexpected fake command: ${command}`);
	});
	const result = await createReleaseBoundary("/safe/fake/repository", {
		transport,
		clock: fakeClock(),
		requiredCheckIntervalMs: 1,
		requiredCheckTimeoutMs: 2,
	}).waitForRequiredChecks({ release, baseRef: "main", pullRequest, signal: new AbortController().signal });
	assert.equal(result.status, "passed");
});

test("a generic classic protection 404 cannot hide a partial required-check set", async () => {
	const transport = fakeTransport((argv) => {
		const command = argv.join(" ");
		if (command.endsWith(`/pulls/${pullRequest.number}`)) return commandResult(JSON.stringify(apiPull()));
		if (command.includes("/protection/required_status_checks")) {
			return commandResult("", 1, "HTTP 404: Not Found");
		}
		if (command.includes("/rules/branches/main")) {
			return commandResult(
				JSON.stringify([
					{
						type: "required_status_checks",
						parameters: { required_status_checks: [{ context: "rules-only", integration_id: 15368 }] },
					},
				]),
			);
		}
		if (command.includes("/check-runs")) return commandResult(JSON.stringify({ check_runs: [] }));
		if (command.includes("/status?")) return commandResult(JSON.stringify({ statuses: [] }));
		throw new Error(`unexpected fake command: ${command}`);
	});
	await assert.rejects(
		createReleaseBoundary("/safe/fake/repository", {
			transport,
			clock: fakeClock(),
			requiredCheckIntervalMs: 1,
			requiredCheckTimeoutMs: 2,
		}).waitForRequiredChecks({ release, baseRef: "main", pullRequest, signal: new AbortController().signal }),
		/protection\/required_status_checks failed.*HTTP 404: Not Found/u,
	);
});

test("malformed or mismatched classic protection stdout fails closed", async () => {
	const cases = [
		{ name: "empty legacy body", stdout: "", exitCode: 1 },
		{ name: "malformed JSON", stdout: "{", exitCode: 1 },
		{
			name: "mismatched JSON",
			stdout: JSON.stringify({
				message: "Not Found",
				documentation_url: "https://docs.github.com/rest/branches/branch-protection#get-status-checks-protection",
				status: "404",
			}),
			exitCode: 1,
		},
		{ name: "mismatched exit code", stdout: unprotectedBranchResponse, exitCode: 2 },
	] as const;
	for (const candidate of cases) {
		const transport = fakeTransport((argv) => {
			const command = argv.join(" ");
			if (command.endsWith(`/pulls/${pullRequest.number}`)) return commandResult(JSON.stringify(apiPull()));
			if (command.includes("/protection/required_status_checks")) {
				return commandResult(candidate.stdout, candidate.exitCode, "gh: Branch not protected (HTTP 404)");
			}
			if (command.includes("/rules/branches/main")) return commandResult(JSON.stringify([]));
			if (command.includes("/check-runs")) return commandResult(JSON.stringify({ check_runs: [] }));
			if (command.includes("/status?")) return commandResult(JSON.stringify({ statuses: [] }));
			throw new Error(`unexpected fake command: ${command}`);
		});
		await assert.rejects(
			createReleaseBoundary("/safe/fake/repository", { transport }).waitForRequiredChecks({
				release,
				baseRef: "main",
				pullRequest,
				signal: new AbortController().signal,
			}),
			/protection\/required_status_checks failed.*Branch not protected/u,
			candidate.name,
		);
		assert.equal(
			transport.calls.some((argv) => argv.join(" ").includes("/rules/branches/main")),
			false,
			candidate.name,
		);
	}
});
test("release-0.9.15 CI regression keeps configured checks pending until they materialize", () => {
	const result = evaluateRequiredChecks(ciSnapshot(), expectedCi);
	assert.equal(result.status, "pending");
	assert.match(result.summary, /not yet created/u);
});

test("a same-name check from the wrong app does not satisfy exact configured identity", () => {
	const result = evaluateRequiredChecks(
		ciSnapshot({ observations: [{ context: "test (linux)", appId: 999, state: "success", sequence: 10 }] }),
		expectedCi,
	);
	assert.equal(result.status, "pending");
	assert.match(result.summary, /app 15368/u);
});

test("a failed exact required check fails closed", () => {
	const result = evaluateRequiredChecks(
		ciSnapshot({
			observations: [{ context: "test (linux)", appId: 15368, state: "failure", sequence: 9 }],
		}),
		expectedCi,
	);
	assert.equal(result.status, "failed");
	assert.match(result.summary, /terminal failure/u);
});

const passingCheck = { context: "test (linux)", appId: 15368, state: "success" as const, sequence: 9 };

test("passing required checks wait while the base branch's rules still block the merge", () => {
	for (const mergeableState of ["blocked", "unknown"] as const) {
		const result = evaluateRequiredChecks(ciSnapshot({ observations: [passingCheck], mergeableState }), expectedCi);
		assert.equal(result.status, "pending", mergeableState);
		assert.match(result.summary, /still block merging PR #42/u);
		assert.match(result.summary, new RegExp(`merge state ${mergeableState}`, "u"));
	}
});

test("passing required checks fail when GitHub cannot merge the PR", () => {
	for (const mergeableState of ["behind", "dirty", "draft"] as const) {
		const result = evaluateRequiredChecks(ciSnapshot({ observations: [passingCheck], mergeableState }), expectedCi);
		assert.equal(result.status, "failed", mergeableState);
		assert.match(result.summary, new RegExp(`merge state is ${mergeableState}`, "u"));
	}
});

test("passing required checks pass once GitHub reports the PR mergeable", () => {
	for (const mergeableState of ["clean", "unstable", "has_hooks"] as const) {
		const result = evaluateRequiredChecks(ciSnapshot({ observations: [passingCheck], mergeableState }), expectedCi);
		assert.equal(result.status, "passed", mergeableState);
	}
});

test("the CI gate waits for code scanning that finishes after the required checks (0.10.0 release)", async () => {
	let pullCalls = 0;
	const transport = fakeTransport((argv) => {
		const command = argv.join(" ");
		if (command.endsWith(`/pulls/${pullRequest.number}`)) {
			pullCalls += 1;
			return commandResult(JSON.stringify({ ...apiPull(), mergeable_state: pullCalls < 3 ? "blocked" : "clean" }));
		}
		if (command.includes("/protection/required_status_checks")) {
			return commandResult(JSON.stringify({ checks: [{ context: "test (linux)", app_id: 15368 }] }));
		}
		if (command.includes("/rules/branches/main")) {
			return commandResult(
				JSON.stringify([
					{
						type: "code_scanning",
						parameters: { code_scanning_tools: [{ tool: "CodeQL", alerts_threshold: "errors" }] },
					},
				]),
			);
		}
		if (command.includes("/check-runs")) {
			return commandResult(
				JSON.stringify({
					check_runs: [
						{ id: 2, name: "test (linux)", status: "completed", conclusion: "success", app: { id: 15368 } },
					],
				}),
			);
		}
		if (command.includes("/status?")) return commandResult(JSON.stringify({ statuses: [] }));
		throw new Error(`unexpected fake command: ${command}`);
	});
	const boundary = createReleaseBoundary("/safe/fake/repository", { transport, clock: fakeClock() });
	const ci = await boundary.waitForRequiredChecks({
		release,
		baseRef: "main",
		pullRequest,
		signal: new AbortController().signal,
	});
	assert.equal(ci.status, "passed");
	assert.match(ci.summary, /mergeable/u);
	assert.equal(pullCalls, 3);
});

test("required-check identity drift fails before check evaluation", () => {
	const result = evaluateRequiredChecks(
		ciSnapshot({ pullRequest: { ...ciSnapshot().pullRequest, headSha: "9".repeat(40) } }),
		expectedCi,
	);
	assert.equal(result.status, "failed");
	assert.match(result.summary, /head SHA drifted/u);
});

test("an exact admin merge satisfies a non-empty CI gate", () => {
	const result = evaluateRequiredChecks(
		ciSnapshot({ pullRequest: { ...ciSnapshot().pullRequest, state: "closed", merged: true } }),
		expectedCi,
	);
	assert.equal(result.status, "passed");
	assert.match(result.summary, /admin-merged/u);
});

test("release-0.9.15 CI regression polls through delayed materialization and times out finitely", async () => {
	const controller = new AbortController();
	const clock = fakeClock();
	let calls = 0;
	const passed = await pollRequiredChecks({
		expected: expectedCi,
		signal: controller.signal,
		clock,
		intervalMs: 10,
		timeoutMs: 30,
		inspect: async () => {
			calls += 1;
			return calls < 3
				? ciSnapshot()
				: ciSnapshot({ observations: [{ context: "test (linux)", appId: 15368, state: "success", sequence: 10 }] });
		},
	});
	assert.equal(passed.status, "passed");
	assert.equal(calls, 3);
	assert.equal(clock.elapsed(), 20);

	const timeoutClock = fakeClock();
	const timedOut = await pollRequiredChecks({
		expected: expectedCi,
		signal: controller.signal,
		clock: timeoutClock,
		intervalMs: 10,
		timeoutMs: 20,
		inspect: async () => ciSnapshot(),
	});
	assert.equal(timedOut.status, "failed");
	assert.match(timedOut.summary, /timed out after 20 ms/u);
});

test("CI that passes between the last interval and the deadline permits the release", async () => {
	const clock = fakeClock();
	const result = await pollRequiredChecks({
		expected: expectedCi,
		signal: new AbortController().signal,
		clock,
		intervalMs: 30_000,
		timeoutMs: 35_000,
		inspect: async () =>
			ciSnapshot({
				observations: [
					{
						context: "test (linux)",
						appId: 15368,
						state: clock.elapsed() >= 32_000 ? "success" : "pending",
						sequence: 10,
					},
				],
			}),
	});
	assert.equal(result.status, "passed", result.summary);
	assert.equal(clock.elapsed(), 35_000);
});

test("absent CI and publish evidence block after 45 and 60 minutes respectively", async () => {
	const signal = new AbortController().signal;
	const ciClock = fakeClock();
	const ci = await pollRequiredChecks({
		expected: expectedCi,
		signal,
		clock: ciClock,
		inspect: async () => ciSnapshot(),
	});
	assert.equal(ci.status, "failed");
	assert.equal(ciClock.elapsed(), 45 * 60_000);
	const publishClock = fakeClock();
	const publish = await pollPublish({
		expected: expectedPublish,
		signal,
		clock: publishClock,
		inspect: async () => [],
	});
	assert.equal(publish.status, "failed");
	assert.equal(publishClock.elapsed(), 60 * 60_000);
});

test("a 59-minute pending publish window can pass in the final minute or block at the hour", async () => {
	for (const appears of [true, false]) {
		const clock = fakeClock();
		const wait = (ms: number) =>
			pollPublish({
				expected: expectedPublish,
				clock,
				signal: new AbortController().signal,
				timeoutMs: ms,
				inspect: async () => (appears && clock.elapsed() >= 60 * 60_000 - 1_000 ? [publishRun()] : []),
			});
		const first = await wait(59 * 60_000);
		assert.equal(first.status, "failed");
		assert.equal(first.lastObservation, "pending");
		const final = await wait(60_000);
		assert.equal(final.status, appears ? "passed" : "failed");
		if (!appears) {
			assert.equal(final.lastObservation, "pending");
			assert.equal(clock.elapsed(), 60 * 60_000);
		}
	}
});

test("a CI deadline during sleep names the last observed pending checks", async () => {
	const ctrl = new AbortController();
	const clock: PollClock = {
		now: () => 0,
		sleep: async () => {
			ctrl.abort(new DOMException("deadline", "TimeoutError"));
			ctrl.signal.throwIfAborted();
		},
	};
	const result = await pollRequiredChecks({
		expected: expectedCi,
		signal: ctrl.signal,
		inspect: async () => ciSnapshot(),
		timeoutMs: 123,
		clock,
	});
	assert.equal(result.status, "failed");
	assert.match(result.summary, /timed out after 123 ms.*pending.*test \(linux\) \(app 15368\)/u);
});

test("polling propagates aborts and inspection errors", async () => {
	const aborted = new AbortController();
	aborted.abort(new Error("operator stopped release"));
	await assert.rejects(
		pollRequiredChecks({ expected: expectedCi, signal: aborted.signal, inspect: async () => ciSnapshot() }),
		/operator stopped release/u,
	);
	await assert.rejects(
		pollRequiredChecks({
			expected: expectedCi,
			signal: new AbortController().signal,
			inspect: async () => {
				throw new Error("gh auth failed");
			},
		}),
		/gh auth failed/u,
	);
});

test("real GitHub REST publish payload accepts the custom run name as the exact workflow identity", () => {
	const result = evaluatePublishRuns(
		[
			{
				id: 32633038643,
				repository: "bastani-inc/atomic",
				workflowPath: ".github/workflows/publish.yml",
				workflowName: "Publish 0.9.16-alpha.1",
				displayTitle: "Publish 0.9.16-alpha.1",
				event: "push",
				headBranch: "0.9.16-alpha.1",
				headSha: "5d0bed847a646e3ad6bcf63346e5523679b5615e",
				status: "completed",
				conclusion: "success",
				url: "https://github.com/bastani-inc/atomic/actions/runs/32633038643",
			},
		],
		{
			release: {
				kind: "prerelease",
				version: "0.9.16-alpha.1",
				branch: "prerelease/0.9.16-alpha.1",
			},
			releaseSha: "5d0bed847a646e3ad6bcf63346e5523679b5615e",
		},
	);

	assert.deepEqual(result, {
		status: "passed",
		summary: "Publish run 32633038643 completed successfully.",
		evidenceUrl: "https://github.com/bastani-inc/atomic/actions/runs/32633038643",
	});
});

test("createReleaseBoundary maps the real REST payload and accepts the exact custom run identity", async () => {
	const payload = {
		workflow_runs: [
			{
				id: 32633038643,
				name: "Publish 0.9.16-alpha.1",
				display_title: "Publish 0.9.16-alpha.1",
				path: ".github/workflows/publish.yml",
				event: "push",
				head_branch: "0.9.16-alpha.1",
				head_sha: "5d0bed847a646e3ad6bcf63346e5523679b5615e",
				status: "completed",
				conclusion: "success",
				html_url: "https://github.com/bastani-inc/atomic/actions/runs/32633038643",
				repository: { full_name: "bastani-inc/atomic" },
			},
		],
	};
	const transport = fakeTransport((argv) => {
		assert.deepEqual(argv, [
			"gh",
			"api",
			"repos/bastani-inc/atomic/actions/workflows/publish.yml/runs?event=push&per_page=100",
		]);
		return commandResult(JSON.stringify(payload));
	});
	const signal = new AbortController().signal;

	const result = await createReleaseBoundary("/safe/fake/repository", { transport }).waitForPublish({
		release: publishedRelease,
		releaseSha: "5d0bed847a646e3ad6bcf63346e5523679b5615e",
		signal,
	});

	assert.deepEqual(result, {
		status: "passed",
		summary: "Publish run 32633038643 completed successfully.",
		evidenceUrl: "https://github.com/bastani-inc/atomic/actions/runs/32633038643",
	});
	assert.deepEqual(transport.signals, [signal]);
});

test("exact queued and in-progress publish runs retain the pending result shape", () => {
	for (const status of ["queued", "in_progress"] as const) {
		assert.deepEqual(evaluatePublishRuns([publishRun({ status, conclusion: null })], expectedPublish), {
			status: "pending",
			summary: `Publish run 100 is ${status}.`,
			evidenceUrl: "https://github.com/bastani-inc/atomic/actions/runs/100",
		});
	}
});

test("publish verification fails closed on every exact identity mismatch without prefix or normalization", () => {
	const cases: readonly {
		readonly label: string;
		readonly overrides: Partial<PublishRun>;
		readonly summary: RegExp;
	}[] = [
		{ label: "unversioned API name", overrides: { workflowName: "Publish" }, summary: /workflow identity drifted/u },
		{
			label: "prefixed API name",
			overrides: { workflowName: "Publish 0.9.16-alpha.1 retry" },
			summary: /workflow identity drifted/u,
		},
		{
			label: "normalized API name",
			overrides: { workflowName: "publish 0.9.16-alpha.1" },
			summary: /workflow identity drifted/u,
		},
		{
			label: "mismatched display title",
			overrides: { displayTitle: "Publish 0.9.16-alpha.1 retry" },
			summary: /workflow identity drifted/u,
		},
		{
			label: "normalized display title",
			overrides: { displayTitle: "publish 0.9.16-alpha.1" },
			summary: /workflow identity drifted/u,
		},
		{
			label: "mismatched workflow path",
			overrides: { workflowPath: ".github/workflows/Publish.yml" },
			summary: /workflow path drifted/u,
		},
		{
			label: "mismatched repository",
			overrides: { repository: "bastani-inc/atomic-fork" },
			summary: /repository drifted/u,
		},
		{
			label: "mismatched event",
			overrides: { event: "workflow_dispatch" },
			summary: /event drifted/u,
		},
		{
			label: "mismatched release SHA",
			overrides: { headSha: "5d0bed847a646e3ad6bcf63346e5523679b5615f" },
			summary: /SHA drifted/u,
		},
	];

	for (const candidate of cases) {
		const result = evaluatePublishRuns([publishRun(candidate.overrides)], expectedPublish);
		assert.equal(result.status, "failed", candidate.label);
		assert.match(result.summary, candidate.summary, candidate.label);
	}
});

test("a mismatched tag branch is treated as missing and retains the missing-run pending shape", () => {
	const missing = {
		status: "pending" as const,
		summary: "Publish 0.9.16-alpha.1 has not materialized.",
	};
	assert.deepEqual(evaluatePublishRuns([], expectedPublish), missing);
	assert.deepEqual(evaluatePublishRuns([publishRun({ headBranch: "0.9.16-alpha.2" })], expectedPublish), missing);
});

test("duplicate exact-tag publish runs fail closed without mutating raw input order", () => {
	const runs = [publishRun({ id: 99 }), publishRun({ id: 100 })];
	const result = evaluatePublishRuns(runs, expectedPublish);

	assert.equal(result.status, "failed");
	assert.match(result.summary, /multiple publish runs.*0\.9\.16-alpha\.1/iu);
	assert.deepEqual(
		runs.map((run) => run.id),
		[99, 100],
	);
});

test("a completed publish run with a failure conclusion retains the failed result shape", () => {
	assert.deepEqual(evaluatePublishRuns([publishRun({ conclusion: "failure" })], expectedPublish), {
		status: "failed",
		summary: "Publish run 100 completed with failure.",
		evidenceUrl: "https://github.com/bastani-inc/atomic/actions/runs/100",
	});
});

test("safe fake-boundary E2E executes production Git/GitHub adapters through delayed CI and publish", async () => {
	const controller = new AbortController();
	let checkRunCalls = 0;
	let publishCalls = 0;
	const transport = fakeTransport((argv) => {
		const preparation = exactPreparationResponse(argv);
		if (preparation !== undefined) return preparation;
		const command = argv.join(" ");
		if (command.endsWith(`commits/${headSha}?per_page=100&page=1`)) {
			return commandResult(
				JSON.stringify({
					sha: headSha,
					parents: [{ sha: baseSha }],
					files: [{ filename: "packages/coding-agent/CHANGELOG.md" }],
				}),
			);
		}
		if (command.endsWith(`/pulls/${pullRequest.number}`)) return commandResult(JSON.stringify(apiPull()));
		if (command.includes("/protection/required_status_checks")) {
			return commandResult(JSON.stringify({ checks: [{ context: "test (linux)", app_id: 15368 }] }));
		}
		if (command.includes("/rules/branches/main")) return commandResult("[]");
		if (command.includes("/check-runs")) {
			checkRunCalls += 1;
			return commandResult(
				JSON.stringify({
					check_runs:
						checkRunCalls < 3
							? []
							: [
									{
										id: 2,
										name: "test (linux)",
										status: "completed",
										conclusion: "success",
										html_url: "https://github.com/bastani-inc/atomic/actions/runs/2",
										app: { id: 15368 },
									},
								],
				}),
			);
		}
		if (command.includes("/status?")) return commandResult(JSON.stringify({ statuses: [] }));
		if (command.includes("/actions/workflows/publish.yml/runs")) {
			publishCalls += 1;
			return commandResult(
				JSON.stringify({
					workflow_runs:
						publishCalls < 2
							? []
							: [
									{
										id: 100,
										name: "Publish 1.2.3",
										display_title: "Publish 1.2.3",
										path: ".github/workflows/publish.yml",
										event: "push",
										head_branch: "1.2.3",
										head_sha: releaseSha,
										status: "completed",
										conclusion: "success",
										html_url: "https://github.com/bastani-inc/atomic/actions/runs/100",
										repository: { full_name: "bastani-inc/atomic" },
									},
								],
				}),
			);
		}
		throw new Error(`unexpected fake command: ${command}`);
	});
	const cwd = "/safe/fake/repository";
	const boundary = createReleaseBoundary(cwd, { transport, clock: fakeClock() });
	const signal = controller.signal;
	const preparation = await boundary.inspectPreparation({ cwd, release, baseRef: "main", signal });
	assert.equal(preparation.mode, "reuse");
	const ci = await boundary.waitForRequiredChecks({
		release,
		baseRef: "main",
		pullRequest: preparation.pullRequest,
		signal,
	});
	assert.equal(ci.status, "passed");
	const publish = await boundary.waitForPublish({ release, releaseSha, signal });
	assert.equal(publish.status, "passed");
	assert.equal(checkRunCalls, 3);
	assert.equal(publishCalls, 2);
	assert.ok(transport.calls.every((argv) => argv[0] === "git" || argv[0] === "gh"));
	assert.ok(transport.signals.every((signal) => signal === controller.signal));
});

test("release-0.9.15 retry regression blocks a stale dirty checkout before reuse or mutation", async () => {
	const transport = fakeTransport((argv) => {
		const response = exactPreparationResponse(argv, " M packages/coding-agent/CHANGELOG.md");
		if (response !== undefined) return response;
		const command = argv.join(" ");
		if (command.endsWith(`commits/${headSha}?per_page=100&page=1`)) {
			return commandResult(
				JSON.stringify({
					sha: headSha,
					parents: [{ sha: baseSha }],
					files: [{ filename: "packages/coding-agent/CHANGELOG.md" }],
				}),
			);
		}
		throw new Error(`unexpected fake command: ${command}`);
	});

	const cwd = "/safe/fake/repository";
	await assert.rejects(
		createReleaseBoundary(cwd, { transport }).inspectPreparation({
			cwd,
			release,
			baseRef: "main",
			signal: new AbortController().signal,
		}),
		/not clean.*CHANGELOG\.md/u,
	);
	assert.deepEqual(transport.calls, [["git", "status", "--porcelain=v1", "--untracked-files=all"]]);
});
