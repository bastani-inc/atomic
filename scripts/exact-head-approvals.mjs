// The `approvals (exact head)` check: a pull request may merge only with an approval of its exact head commit, and,
// when it is in security review scope, a clean security verdict on that same commit. It runs for pull requests (as a
// report the merge queue reads before queueing) and for merge queue entries (where it decides). It reads reviews with
// the workflow's own read-only token. See docs/ci.md ("Merge queue").
//
// A verdict is a review whose first line starts with `**APPROVE**` or `**Changes requested**` (code review) or with
// `Security review:` followed by `**Clean**` or `**Changes requested**` (security review). It counts only when it was
// posted on the exact head commit and its first line names that commit's full SHA. The latest verdict of each kind
// decides. A pull request is in security review scope when it carries the `security` label or has any security verdict.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Accounts whose reviews count. Every team reviewer posts as this account; anyone else's review is ignored. */
export const REVIEWERS = ["lavaman131"];
export const SECURITY_LABEL = "security";

const firstLine = (body) => (body ?? "").split("\n", 1)[0];
const CODE = /^\s*\*\*(approve|changes requested)\*\*/iu;
const SECURITY = /^\s*security review:\s*\*\*(clean|changes requested)\*\*/iu;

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
 * @param {{ head: string, labels: string[], reviews: Array<{ user?: { login?: string }, state?: string, body?: string, commit_id?: string, submitted_at?: string }> }} input
 * @returns {{ ok: boolean, reasons: string[], securityScope: boolean }}
 */
export function decide({ head, labels, reviews }) {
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
	const securityScope = labels.includes(SECURITY_LABEL) || security !== undefined;
	if (securityScope) {
		if (!security) reasons.push(`labelled ${SECURITY_LABEL} but has no security verdict`);
		else if (verdict(security, SECURITY) !== "clean")
			reasons.push(`the latest security verdict is not clean: ${firstLine(security.body)}`);
		else {
			const why = notAtHead(security, head, "security verdict");
			if (why) reasons.push(why);
		}
	}
	return { ok: reasons.length === 0, reasons, securityScope };
}

/** The pull request and head commit this run is about, from the event GitHub sent. */
export function subject(eventName, event) {
	if (eventName === "merge_group") {
		const match = /^refs\/heads\/gh-readonly-queue\/[^/]+\/pr-(\d+)-([0-9a-f]{40})$/u.exec(
			event.merge_group?.head_ref ?? "",
		);
		if (!match) throw new Error(`unexpected merge queue ref: ${event.merge_group?.head_ref}`);
		return { number: Number(match[1]), head: match[2] };
	}
	return { number: event.pull_request.number, head: event.pull_request.head.sha };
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
	const { number, head } = subject(eventName, event);
	const reviews = [];
	for (let page = 1; ; page += 1) {
		const batch = await github(`/repos/${repo}/pulls/${number}/reviews?per_page=100&page=${page}`, token);
		reviews.push(...batch);
		if (batch.length < 100) break;
	}
	const pull = await github(`/repos/${repo}/pulls/${number}`, token);
	const labels = (pull.labels ?? []).map((label) => label.name);
	const result = decide({ head, labels, reviews });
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
