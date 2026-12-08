// Decides whether a `test.yml` run includes the release gate tests: the tests that build, pack, install and update
// Atomic. `test/helpers/release-gate-tests.json` lists the tests and the paths that make a pull request run them.
//
// Usage: git diff --name-only -z BASE HEAD | node scripts/release-gate-tests.mjs decide -z --event EVENT --head-ref HEAD_REF
//
// Standard input holds the changed paths, one a line, or separated by NUL bytes with -z. It prints `run` or `skip`
// and gives the reason on stderr. See docs/ci.md ("Release gate tests").
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const manifest = JSON.parse(readFileSync(new URL("../test/helpers/release-gate-tests.json", import.meta.url), "utf8"));

/** The release gate test files, relative to the repository root. */
export const releaseGateTests = manifest.tests;

/** The path patterns that make a pull request run the release gate tests. A change to a release gate test does too. */
export const releaseGateTriggers = [...manifest.tests, ...manifest.triggers];

/**
 * A pattern where `**` matches any number of folders, `*` any part of one name and `?` one character. A name can hold
 * any character, also a line break, so the expression uses the `s` flag.
 */
export function globToRegExp(pattern) {
	let source = "";
	for (let index = 0; index < pattern.length; index++) {
		const character = pattern[index];
		if (character === "*" && pattern[index + 1] === "*") {
			const slashFollows = pattern[index + 2] === "/";
			source += slashFollows ? "(?:.*/)?" : ".*";
			index += slashFollows ? 2 : 1;
		} else if (character === "*") {
			source += "[^/]*";
		} else if (character === "?") {
			source += "[^/]";
		} else {
			source += character.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`^${source}$`, "s");
}

/** The first trigger pattern that matches `path`, or undefined. */
export function matchingTrigger(path, triggers = releaseGateTriggers) {
	return triggers.find((pattern) => globToRegExp(pattern).test(path));
}

/**
 * Every run except a pull request run includes the release gate tests. A pull request run includes them when its head
 * branch is a release branch, when its changed paths are unknown, or when a changed path matches a trigger. The reason
 * holds no path, branch or pattern: the runner reads workflow commands anywhere in a log line, and these come from the
 * pull request.
 */
export function decide({ event, headRef, changedPaths, triggers = releaseGateTriggers }) {
	if (event !== "pull_request") return { run: true, reason: "the run is not a pull request run" };
	if (/^(?:release|prerelease)\//.test(headRef ?? ""))
		return { run: true, reason: "the head branch is a release branch" };
	if (changedPaths.length === 0) return { run: true, reason: "the changed paths of the pull request are unknown" };
	if (changedPaths.some((path) => matchingTrigger(path, triggers) !== undefined)) {
		return { run: true, reason: "a changed path matches a trigger" };
	}
	return { run: false, reason: `none of the ${changedPaths.length} changed paths matches a trigger` };
}

function option(args, name) {
	const index = args.indexOf(name);
	return index === -1 ? undefined : args[index + 1];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	if (args[0] !== "decide") {
		console.error(
			"Usage: node scripts/release-gate-tests.mjs decide --event EVENT --head-ref HEAD_REF < CHANGED_PATHS",
		);
		process.exit(2);
	}
	const input = readFileSync(0, "utf8");
	const changedPaths = (
		args.includes("-z") ? input.split("\0") : input.split(/\r?\n/).map((line) => line.trim())
	).filter((path) => path !== "");
	const decision = decide({ event: option(args, "--event"), headRef: option(args, "--head-ref"), changedPaths });
	console.error(`Release gate tests ${decision.run ? "run" : "skipped"}: ${decision.reason}.`);
	console.log(decision.run ? "run" : "skip");
}
