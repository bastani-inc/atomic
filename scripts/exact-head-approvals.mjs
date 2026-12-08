// The `approvals (exact head)` check: whether a pull request has an approval of its exact head commit, and, when it is
// in security review scope, a clean security verdict on that same commit. In CI it runs only on merge queue entries
// (`merge_group` inside `.github/workflows/test.yml`), reading reviews with a read-only token so pull requests never
// show a red approvals check while awaiting review. Maintainers can also run it locally with `--pr <number>` before
// queueing. See docs/ci.md ("Merge queue").
//
// A verdict is a review whose first line starts with a prefixed verdict heading: `**Code review: APPROVE**` or
// `**Code review: Changes requested**` (code review), or `**Security review: Clean**` or
// `**Security review: Changes requested**` (security review; `Security review: **Clean**` and
// `Security review: **Changes requested**` also carry the `Security review:` prefix). Headings without the required
// prefix (such as bare `**APPROVE**`, `**Changes requested**`, or `**Docs review: APPROVE**`) do not count. A verdict
// counts only when it was posted on the exact head commit and its first line names that commit's full SHA. The latest
// verdict of each kind decides. A pull request is in security review scope when it carries the `security` label, has
// any security verdict, or changes a file under `.github/` or `scripts/exact-head-approvals.mjs` (or GitHub's
// comparison doesn't list all its changed files).
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, writeSync } from "node:fs";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

/** Accounts whose reviews count. Every team reviewer posts as this account; anyone else's review is ignored. */
export const REVIEWERS = ["lavaman131"];
export const SECURITY_LABEL = "security";

const GITHUB_API_ORIGIN = "https://api.github.com";
const HEX_DIGITS = "0123456789abcdef";
const REPO_SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/u;
const MAX_EVENT_BYTES = 10 * 1024 * 1024;
const MAX_SUMMARY_BYTES = 16 * 1024;
const MAX_REVIEW_PAGES = 100;

const firstLine = (body) => (body ?? "").split("\n", 1)[0];
const CODE = /^\s*\*\*code review:\s*(approve|changes requested)\*\*/iu;
const SECURITY = /^\s*(?:\*\*security review:\s*|security review:\s*\*\*)(clean|changes requested)\*\*/iu;

function escapeRunnerCommands(text) {
	return text.replaceAll("::", "%3A%3A").replaceAll("##[", "%23%23%5B");
}

function sanitizeInline(text, maxLen = 200) {
	const raw = String(text ?? "");
	let out = "";
	let lastSpace = false;
	for (let i = 0; i < raw.length; i += 1) {
		const code = raw.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) {
			if (!lastSpace) {
				out += " ";
				lastSpace = true;
			}
		} else {
			out += raw[i];
			lastSpace = false;
		}
	}
	const trimmed = out.trim();
	return trimmed.length <= maxLen ? trimmed : `${trimmed.slice(0, maxLen - 1)}…`;
}

function truncateUtf8(text, maxBytes) {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const ellipsis = "…";
	const limit = Math.max(0, maxBytes - Buffer.byteLength(ellipsis, "utf8"));
	let out = "";
	let used = 0;
	for (const ch of text) {
		const chBytes = Buffer.byteLength(ch, "utf8");
		if (used + chBytes > limit) break;
		out += ch;
		used += chBytes;
	}
	return `${out}${ellipsis}`;
}

export function canonicalShortSha(value) {
	if (typeof value !== "string" || !/^[0-9a-f]{10,40}$/u.test(value)) {
		return "unknown";
	}
	let out = "";
	for (let i = 0; i < 10; i += 1) {
		const nibble = Number.parseInt(value[i], 16);
		if (Number.isNaN(nibble) || nibble < 0 || nibble > 15) return "unknown";
		out += HEX_DIGITS[nibble];
	}
	return out;
}

export function parseCommitSha(value, label = "commit SHA") {
	if (typeof value !== "string" || !/^[0-9a-f]{40}$/u.test(value)) {
		throw new Error(`unexpected ${label}: ${sanitizeInline(String(value), 64)}`);
	}
	let canonical = "";
	for (let i = 0; i < 40; i += 1) {
		const nibble = Number.parseInt(value[i], 16);
		if (Number.isNaN(nibble) || nibble < 0 || nibble > 15) {
			throw new Error(`unexpected ${label}`);
		}
		canonical += HEX_DIGITS[nibble];
	}
	return canonical;
}

export function parsePullNumber(value, label = "pull request number") {
	if (typeof value === "number") {
		if (!Number.isSafeInteger(value) || value <= 0) {
			throw new Error(`unexpected ${label}: ${String(value)}`);
		}
		return Number.parseInt(String(value), 10);
	}
	if (typeof value === "string" && /^[1-9]\d{0,15}$/u.test(value)) {
		const parsed = Number.parseInt(value, 10);
		if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
	}
	throw new Error(`unexpected ${label}: ${sanitizeInline(String(value), 64)}`);
}

export function parseRepository(value) {
	if (typeof value !== "string") throw new Error("missing GITHUB_REPOSITORY");
	const parts = value.split("/");
	if (parts.length !== 2) throw new Error(`unexpected repository: ${sanitizeInline(value, 100)}`);
	const [owner, name] = parts;
	if (
		!REPO_SEGMENT.test(owner) ||
		!REPO_SEGMENT.test(name) ||
		owner === "." ||
		owner === ".." ||
		name === "." ||
		name === ".."
	) {
		throw new Error(`unexpected repository: ${sanitizeInline(value, 100)}`);
	}
	return `${owner}/${name}`;
}

export function buildGithubUrl(path) {
	if (typeof path !== "string" || !path.startsWith("/repos/")) {
		throw new Error(`unexpected GitHub API path: ${sanitizeInline(String(path), 128)}`);
	}
	const rawPathname = path.split(/[?#]/u, 1)[0];
	for (const segment of rawPathname.split("/")) {
		let decoded;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			throw new Error("malformed GitHub API path segment");
		}
		if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
			throw new Error("traversal in GitHub API path");
		}
	}
	const url = new URL(path, GITHUB_API_ORIGIN);
	if (url.origin !== GITHUB_API_ORIGIN || url.username !== "" || url.password !== "") {
		throw new Error(`unexpected GitHub API origin: ${url.origin}`);
	}
	if (!url.pathname.startsWith("/repos/") || url.pathname !== rawPathname) {
		throw new Error(`GitHub API path escaped /repos/: ${url.pathname}`);
	}
	return url.toString();
}

function assertSafeAbsoluteFilePath(filePath, label) {
	if (typeof filePath !== "string" || filePath.length === 0) {
		throw new Error(`missing ${label}`);
	}
	if (filePath.includes("\0") || !isAbsolute(filePath)) {
		throw new Error(`${label} must be an absolute path without NUL bytes`);
	}
	if (filePath.split(/[\\/]/u).includes("..")) {
		throw new Error(`${label} must not contain '..' segments`);
	}
}

export function readBoundedUtf8(fd, maxBytes, label) {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
		throw new Error(`invalid byte limit for ${label}`);
	}
	const chunks = [];
	let total = 0;
	const chunkSize = 64 * 1024;
	while (total <= maxBytes) {
		const remaining = maxBytes + 1 - total;
		const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
		const n = readSync(fd, buf, 0, buf.length, null);
		if (n === 0) break;
		total += n;
		if (total > maxBytes) {
			throw new Error(`${label} exceeds ${maxBytes} bytes`);
		}
		chunks.push(buf.subarray(0, n));
	}
	return Buffer.concat(chunks, total).toString("utf8");
}

function openRegularFileNoFollow(filePath, flags, label) {
	assertSafeAbsoluteFilePath(filePath, label);
	const noFollow = fsConstants.O_NOFOLLOW ?? 0;
	const nonBlock = fsConstants.O_NONBLOCK ?? 0;
	let fd;
	try {
		fd = openSync(filePath, flags | noFollow | nonBlock);
	} catch (error) {
		if (error?.code === "ELOOP") {
			throw new Error(`${label} must be a regular file, not a symbolic link`);
		}
		if (error?.code === "EISDIR" || error?.code === "ENXIO") {
			throw new Error(`${label} must be a regular file`);
		}
		throw error;
	}
	try {
		const fstat = fstatSync(fd, { bigint: true });
		if (!fstat.isFile()) {
			throw new Error(`${label} must be a regular file`);
		}
		if (noFollow === 0) {
			const lstat = lstatSync(filePath, { bigint: true });
			if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.dev !== fstat.dev || lstat.ino !== fstat.ino) {
				throw new Error(`${label} must be a regular file, not a symbolic link`);
			}
		}
		return { fd, fstat };
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

export function readEventFile(eventPath, maxBytes = MAX_EVENT_BYTES) {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
		throw new Error("invalid byte limit for GITHUB_EVENT_PATH");
	}
	const { fd, fstat } = openRegularFileNoFollow(eventPath, fsConstants.O_RDONLY, "GITHUB_EVENT_PATH");
	try {
		if (fstat.size > BigInt(maxBytes)) {
			throw new Error(`GITHUB_EVENT_PATH exceeds ${maxBytes} bytes`);
		}
		return JSON.parse(readBoundedUtf8(fd, maxBytes, "GITHUB_EVENT_PATH"));
	} finally {
		closeSync(fd);
	}
}

export function appendStepSummary(summaryPath, summary) {
	const text = `${truncateUtf8(String(summary), MAX_SUMMARY_BYTES - 1)}\n`;
	const { fd } = openRegularFileNoFollow(
		summaryPath,
		fsConstants.O_WRONLY | fsConstants.O_APPEND,
		"GITHUB_STEP_SUMMARY",
	);
	try {
		writeSync(fd, Buffer.from(text, "utf8"));
	} finally {
		closeSync(fd);
	}
}

/** The verdict word the anchored `pattern` captured at the start of the review's first line, in lower case. */
const verdict = (review, pattern) => pattern.exec(firstLine(review.body))?.[1].toLowerCase();

/** The latest counted review whose first line matches `pattern`, in submission order. */
function latest(reviews, pattern) {
	const counted = reviews
		.filter((review) => REVIEWERS.includes(review?.user?.login) && review?.state !== "DISMISSED")
		.filter((review) => pattern.test(firstLine(review?.body)))
		.sort((a, b) => String(a.submitted_at).localeCompare(String(b.submitted_at)));
	return counted.at(-1);
}

/** Why `review` does not cover `safeHead`, or undefined when it does. */
function notAtHead(review, safeHead, kind) {
	if (review.commit_id !== safeHead) {
		return `the latest ${kind} was posted on ${canonicalShortSha(review.commit_id)}, not on the head ${safeHead.slice(0, 10)}`;
	}
	const named = /\b[0-9a-f]{40}\b/u.exec(firstLine(review.body))?.[0];
	if (named !== safeHead) return `the latest ${kind} does not name the head ${safeHead} on its first line`;
	return undefined;
}

/**
 * Decides the check for one pull request at one head commit.
 * @param {{ head: string, labels: string[], reviews: Array<{ user?: { login?: string }, state?: string, body?: string, commit_id?: string, submitted_at?: string }>, files?: string[] }} input
 *   `files`: every path the pull request changes (both paths of a rename), or null when they couldn't all be listed.
 * @returns {{ ok: boolean, reasons: string[], summaryReasons: string[], securityScope: boolean }}
 */
export function decide({ head, labels, reviews, files = [] }) {
	if (!/^[0-9a-f]{40}$/u.test(head ?? "")) {
		return {
			ok: false,
			reasons: [`not a full commit SHA: ${sanitizeInline(String(head), 64)}`],
			summaryReasons: ["not a full commit SHA"],
			securityScope: false,
		};
	}
	const safeHead = parseCommitSha(head, "pull request head");
	const reasons = [];
	const summaryReasons = [];
	const code = latest(reviews, CODE);
	if (!code) {
		reasons.push("no code review verdict");
		summaryReasons.push("no code review verdict");
	} else if (verdict(code, CODE) !== "approve") {
		reasons.push(`the latest code review verdict is not an approval: ${sanitizeInline(firstLine(code.body))}`);
		summaryReasons.push("the latest code review verdict is not an approval");
	} else {
		const why = notAtHead(code, safeHead, "approval");
		if (why) {
			reasons.push(why);
			summaryReasons.push(why);
		}
	}
	const security = latest(reviews, SECURITY);
	// A change under .github/ or to scripts/exact-head-approvals.mjs changes what the repository's checks or approval
	// gate run, so it always needs a security review. When the changed files couldn't all be listed, one of them may be
	// there.
	const gateFile = files?.find((file) => file.startsWith(".github/") || file === "scripts/exact-head-approvals.mjs");
	const scopeReason =
		files === null
			? "GitHub's comparison didn't list all its changed files (a change under .github/ or scripts/exact-head-approvals.mjs can't be ruled out)"
			: gateFile
				? `changes ${sanitizeInline(gateFile, 256)}`
				: labels.includes(SECURITY_LABEL)
					? `is labelled ${SECURITY_LABEL}`
					: undefined;
	const summaryScopeReason =
		files === null
			? "GitHub's comparison didn't list all its changed files (a change under .github/ or scripts/exact-head-approvals.mjs can't be ruled out)"
			: gateFile === "scripts/exact-head-approvals.mjs"
				? "changes scripts/exact-head-approvals.mjs"
				: gateFile
					? "changes a file under .github/"
					: labels.includes(SECURITY_LABEL)
						? `is labelled ${SECURITY_LABEL}`
						: undefined;
	const securityScope = scopeReason !== undefined || security !== undefined;
	if (securityScope) {
		let failure;
		let summaryFailure;
		if (!security) {
			failure = "it has no security verdict";
			summaryFailure = failure;
		} else if (verdict(security, SECURITY) !== "clean") {
			failure = `the latest security verdict is not clean: ${sanitizeInline(firstLine(security.body))}`;
			summaryFailure = "the latest security verdict is not clean";
		} else {
			failure = notAtHead(security, safeHead, "security verdict");
			summaryFailure = failure;
		}
		if (failure) {
			reasons.push(
				scopeReason
					? `${scopeReason}, so it needs a clean security verdict on the exact head: ${failure}`
					: failure,
			);
			summaryReasons.push(
				summaryScopeReason
					? `${summaryScopeReason}, so it needs a clean security verdict on the exact head: ${summaryFailure}`
					: summaryFailure,
			);
		}
	}
	return { ok: reasons.length === 0, reasons, summaryReasons, securityScope };
}

/**
 * The pull request this run is about, the head commit to check and the base to compare it with, from the event GitHub
 * sent. For a merge queue entry the head is null: the SHA that ends a queue branch name is the base commit the entry was
 * built on, so the caller checks the pull request's current head (the queue removes an entry whose pull request gets a
 * new head).
 */
export function subject(eventName, event) {
	if (eventName === "merge_group") {
		const ref = event?.merge_group?.head_ref;
		const match =
			typeof ref === "string"
				? /^refs\/heads\/gh-readonly-queue\/[^/]+\/pr-([1-9]\d{0,15})-[0-9a-f]{40}$/u.exec(ref)
				: null;
		if (!match) throw new Error(`unexpected merge queue ref: ${sanitizeInline(String(ref), 128)}`);
		const base = parseCommitSha(event.merge_group?.base_sha, "merge queue base");
		return { number: parsePullNumber(match[1], "merge queue pull request number"), head: null, base };
	}
	if (eventName === "pull_request" || eventName === "pull_request_review") {
		const pr = event?.pull_request;
		const number = parsePullNumber(pr?.number, "pull request number");
		const head = parseCommitSha(pr?.head?.sha, "pull request head");
		const base = parseCommitSha(pr?.base?.sha, "pull request base");
		return { number, head, base };
	}
	throw new Error(`unexpected event: ${sanitizeInline(String(eventName), 64)}`);
}

/** A comparison of two commits lists at most this many changed files. */
export const COMPARE_FILE_LIMIT = 300;

/**
 * Every path a comparison of two commits changes (both paths of a rename), or null when the list may be cut short.
 * @param {Array<{ filename: string, previous_filename?: string }> | undefined} files the comparison's `files`
 */
export function changedPaths(files) {
	if (!Array.isArray(files) || files.length >= COMPARE_FILE_LIMIT) return null;
	return files.flatMap((file) => {
		const out = [];
		if (typeof file?.filename === "string") out.push(file.filename);
		if (typeof file?.previous_filename === "string") out.push(file.previous_filename);
		return out;
	});
}

export function formatSummary(number, head, result) {
	const safeNumber = parsePullNumber(number, "pull request number");
	const safeHead = parseCommitSha(head, "pull request head");
	return result.ok
		? `#${safeNumber} is approved at its exact head ${safeHead}${result.securityScope ? ", with a clean security review there" : ""}.`
		: `#${safeNumber} at ${safeHead} is not approved at its exact head:\n${result.reasons.map((reason) => `- ${escapeRunnerCommands(sanitizeInline(reason, 400))}`).join("\n")}`;
}

export function formatStepSummary(number, head, result) {
	const safeNumber = parsePullNumber(number, "pull request number");
	const safeHead = parseCommitSha(head, "pull request head");
	if (result.ok) {
		return `#${safeNumber} is approved at its exact head ${safeHead}${result.securityScope ? ", with a clean security review there" : ""}.`;
	}
	const lines = (result.summaryReasons ?? []).map((reason) => `- ${reason}`);
	return `#${safeNumber} at ${safeHead} is not approved at its exact head:\n${lines.join("\n")}`;
}

export async function fetchGithubJson(path, token, fetchImpl = fetch) {
	const url = buildGithubUrl(path);
	const response = await fetchImpl(url, {
		redirect: "manual",
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2022-11-28",
		},
	});
	if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
		throw new Error(`GET ${path}: unexpected redirect ${response.status}`);
	}
	if (!response.ok) throw new Error(`GET ${path}: ${response.status} ${sanitizeInline(await response.text(), 300)}`);
	return response.json();
}

export function parseCliArgs(argv, envRepo) {
	if (!Array.isArray(argv) || argv.length === 0) {
		return { mode: "event" };
	}
	let number;
	let repo = envRepo ?? "bastani-inc/atomic";
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--pr") {
			if (i + 1 >= argv.length) throw new Error("missing value for --pr");
			number = parsePullNumber(argv[++i], "pull request number");
		} else if (arg === "--repo") {
			if (i + 1 >= argv.length) throw new Error("missing value for --repo");
			repo = parseRepository(argv[++i]);
		} else {
			throw new Error(`unexpected argument: ${sanitizeInline(String(arg), 64)}`);
		}
	}
	if (number === undefined) throw new Error("missing --pr <number>");
	return { mode: "pr", number, repo: parseRepository(repo) };
}

async function main() {
	const cli = parseCliArgs(process.argv.slice(2), process.env.GITHUB_REPOSITORY);
	const {
		GITHUB_REPOSITORY: rawRepo,
		GITHUB_EVENT_NAME: eventName,
		GITHUB_EVENT_PATH: eventPath,
		GH_TOKEN: token,
	} = process.env;
	if (!token) throw new Error("missing GH_TOKEN");
	let repo;
	let number;
	let eventHead;
	let base;
	if (cli.mode === "pr") {
		repo = cli.repo;
		number = cli.number;
		eventHead = null;
		base = null;
	} else {
		repo = parseRepository(rawRepo);
		const event = readEventFile(eventPath);
		({ number, head: eventHead, base } = subject(eventName, event));
	}
	const reviews = [];
	for (let page = 1; page <= MAX_REVIEW_PAGES; page += 1) {
		const batch = await fetchGithubJson(`/repos/${repo}/pulls/${number}/reviews?per_page=100&page=${page}`, token);
		if (!Array.isArray(batch)) throw new Error("unexpected GitHub reviews response");
		reviews.push(...batch);
		if (batch.length < 100) break;
		if (page === MAX_REVIEW_PAGES) throw new Error("pull request review list exceeded page limit");
	}
	const pull = await fetchGithubJson(`/repos/${repo}/pulls/${number}`, token);
	const head = eventHead ?? parseCommitSha(pull?.head?.sha, "pull request head");
	const compareBase = base ?? parseCommitSha(pull?.base?.sha, "pull request base");
	// The changed files of exactly this head: a comparison of two commits, not the pull request's current file list,
	// which a push can change while this runs.
	const comparison = await fetchGithubJson(`/repos/${repo}/compare/${compareBase}...${head}`, token);
	const labels = Array.isArray(pull?.labels)
		? pull.labels.map((label) => label?.name).filter((name) => typeof name === "string")
		: [];
	const result = decide({ head, labels, reviews, files: changedPaths(comparison?.files) });
	if (eventHead === null) {
		const now = parseCommitSha(
			(await fetchGithubJson(`/repos/${repo}/pulls/${number}`, token))?.head?.sha,
			"pull request head",
		);
		if (now !== head) {
			const moved = `the head moved from ${head.slice(0, 10)} to ${now.slice(0, 10)} while it was checked`;
			result.ok = false;
			result.reasons.push(moved);
			result.summaryReasons.push(moved);
		}
	}
	const summary = formatStepSummary(number, head, result);
	console.log(summary);
	if (process.env.GITHUB_STEP_SUMMARY) {
		appendStepSummary(process.env.GITHUB_STEP_SUMMARY, summary);
	}
	if (!result.ok) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	main().catch((error) => {
		console.error(escapeRunnerCommands(sanitizeInline(error?.message ?? String(error), 400)));
		process.exitCode = 1;
	});
}
