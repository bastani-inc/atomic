// The `approvals (exact head)` report: whether a pull request has an approval of its exact head commit, and, when it is
// in security review scope, a clean security verdict on that same commit. It runs for pull requests and merge queue
// entries and reads reviews with the workflow's own read-only token. It is not a required check; maintainers check it
// before queueing. See docs/ci.md ("Merge queue").
//
// A verdict is a review whose first line starts with a verdict heading: `**Code review: APPROVE**` or
// `**Code review: Changes requested**` (code review), or `**Security review: Clean**` or
// `**Security review: Changes requested**` (security review). The earlier headings `**APPROVE**`,
// `**Changes requested**` and `Security review: **Clean**` still count. It counts only when it was posted on the exact
// head commit and its first line names that commit's full SHA. The latest verdict of each kind decides. A pull request
// is in security review scope when it carries the `security` label, has any security verdict, or changes a file under
// `.github/` (or GitHub's comparison doesn't list all its changed files).
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Accounts whose reviews count. Every team reviewer posts as this account; anyone else's review is ignored. */
export const REVIEWERS = ["lavaman131"];
export const SECURITY_LABEL = "security";

const firstLine = (body) => (body ?? "").split("\n", 1)[0];
const CODE = /^\s*\*\*(?:code review:\s*)?(approve|changes requested)\*\*/iu;
const SECURITY = /^\s*(?:\*\*security review:\s*|security review:\s*\*\*)(clean|changes requested)\*\*/iu;

/** The verdict word the anchored `pattern` captured at the start of the review's first line, in lower case. */
const verdict = (review, pattern) => pattern.exec(firstLine(review.body))?.[1].toLowerCase();

/** The latest counted review whose first line matches `pattern`, in submission order. */
function latest(reviews, pattern) {
	const counted = reviews
		.filter((review) => REVIEWERS.includes(review.user?.login) && review.state !== "DISMISSED")
		.filter((review) => pattern.test(firstLine(review.body)))
		.sort((a, b) => String(a.submitted_at).localeCompare(String(b.submitted_at)));
	return counted.at(-1);
}

/** Why `review` does not cover `head`, or undefined when it does. */
function notAtHead(review, head, kind) {
	if (review.commit_id !== head)
		return `the latest ${kind} was posted on ${String(review.commit_id).slice(0, 10)}, not on the head ${head.slice(0, 10)}`;
	const named = /\b[0-9a-f]{40}\b/u.exec(firstLine(review.body))?.[0];
	if (named !== head) return `the latest ${kind} does not name the head ${head} on its first line`;
	return undefined;
}

/**
 * Decides the check for one pull request at one head commit.
 * @param {{ head: string, labels: string[], reviews: Array<{ user?: { login?: string }, state?: string, body?: string, commit_id?: string, submitted_at?: string }>, files?: string[] }} input
 *   `files`: every path the pull request changes (both paths of a rename), or null when they couldn't all be listed.
 * @returns {{ ok: boolean, reasons: string[], securityScope: boolean }}
 */
export function decide({ head, labels, reviews, files = [] }) {
	if (!/^[0-9a-f]{40}$/u.test(head ?? "")) return { ok: false, reasons: [`not a full commit SHA: ${head}`] };
	const reasons = [];
	const code = latest(reviews, CODE);
	if (!code) reasons.push("no code review verdict");
	else if (verdict(code, CODE) !== "approve")
		reasons.push(`the latest code review verdict is not an approval: ${firstLine(code.body)}`);
	else {
		const why = notAtHead(code, head, "approval");
		if (why) reasons.push(why);
	}
	const security = latest(reviews, SECURITY);
	// A change under .github/ changes what the repository's checks run, so it always needs a security review. When the
	// changed files couldn't all be listed, one of them may be there.
	const workflowFile = files?.find((file) => file.startsWith(".github/"));
	const scopeReason =
		files === null
			? "GitHub's comparison didn't list all its changed files (a change under .github/ can't be ruled out)"
			: workflowFile
				? `changes ${workflowFile}`
				: labels.includes(SECURITY_LABEL)
					? `is labelled ${SECURITY_LABEL}`
					: undefined;
	const securityScope = scopeReason !== undefined || security !== undefined;
	if (securityScope) {
		const failure = !security
			? "it has no security verdict"
			: verdict(security, SECURITY) !== "clean"
				? `the latest security verdict is not clean: ${firstLine(security.body)}`
				: notAtHead(security, head, "security verdict");
		if (failure)
			reasons.push(
				scopeReason
					? `${scopeReason}, so it needs a clean security verdict on the exact head: ${failure}`
					: failure,
			);
	}
	return { ok: reasons.length === 0, reasons, securityScope };
}

/**
 * The pull request this run is about, the head commit to check and the base to compare it with, from the event GitHub
 * sent. For a merge queue entry the head is null: the SHA that ends a queue branch name is the base commit the entry was
 * built on, so the caller checks the pull request's current head (the queue removes an entry whose pull request gets a
 * new head).
 */
export function subject(eventName, event) {
	if (eventName === "merge_group") {
		const match = /^refs\/heads\/gh-readonly-queue\/[^/]+\/pr-(\d+)-[0-9a-f]{40}$/u.exec(
			event.merge_group?.head_ref ?? "",
		);
		if (!match) throw new Error(`unexpected merge queue ref: ${event.merge_group?.head_ref}`);
		const base = event.merge_group.base_sha;
		if (!/^[0-9a-f]{40}$/u.test(base ?? "")) throw new Error(`unexpected merge queue base: ${base}`);
		return { number: Number(match[1]), head: null, base };
	}
	return { number: event.pull_request.number, head: event.pull_request.head.sha, base: event.pull_request.base.sha };
}

/** A comparison of two commits lists at most this many changed files. */
export const COMPARE_FILE_LIMIT = 300;

/**
 * Every path a comparison of two commits changes (both paths of a rename), or null when the list may be cut short.
 * @param {Array<{ filename: string, previous_filename?: string }> | undefined} files the comparison's `files`
 */
export function changedPaths(files) {
	if (!Array.isArray(files) || files.length >= COMPARE_FILE_LIMIT) return null;
	return files.flatMap((file) => (file.previous_filename ? [file.filename, file.previous_filename] : [file.filename]));
}

async function github(path, token) {
	const response = await fetch(`https://api.github.com${path}`, {
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2022-11-28",
		},
	});
	if (!response.ok) throw new Error(`GET ${path}: ${response.status} ${await response.text()}`);
	return response.json();
}

async function main() {
	const {
		GITHUB_REPOSITORY: repo,
		GITHUB_EVENT_NAME: eventName,
		GITHUB_EVENT_PATH: eventPath,
		GH_TOKEN: token,
	} = process.env;
	const event = JSON.parse(await (await import("node:fs/promises")).readFile(eventPath, "utf8"));
	const { number, head: eventHead, base } = subject(eventName, event);
	const reviews = [];
	for (let page = 1; ; page += 1) {
		const batch = await github(`/repos/${repo}/pulls/${number}/reviews?per_page=100&page=${page}`, token);
		reviews.push(...batch);
		if (batch.length < 100) break;
	}
	const pull = await github(`/repos/${repo}/pulls/${number}`, token);
	const head = eventHead ?? pull.head.sha;
	// The changed files of exactly this head: a comparison of two commits, not the pull request's current file list,
	// which a push can change while this runs.
	const comparison = await github(`/repos/${repo}/compare/${base}...${head}`, token);
	const labels = (pull.labels ?? []).map((label) => label.name);
	const result = decide({ head, labels, reviews, files: changedPaths(comparison.files) });
	if (eventHead === null) {
		const now = (await github(`/repos/${repo}/pulls/${number}`, token)).head.sha;
		if (now !== head) {
			result.ok = false;
			result.reasons.push(`the head moved from ${head.slice(0, 10)} to ${now.slice(0, 10)} while it was checked`);
		}
	}
	const summary = result.ok
		? `#${number} is approved at its exact head ${head}${result.securityScope ? ", with a clean security review there" : ""}.`
		: `#${number} at ${head} is not approved at its exact head:\n${result.reasons.map((reason) => `- ${reason}`).join("\n")}`;
	console.log(summary);
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
	if (!result.ok) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	main().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
}
