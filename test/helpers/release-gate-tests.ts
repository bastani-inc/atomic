import { readFileSync } from "node:fs";

/**
 * The release gate test files that this run leaves out, relative to `projectRoot`, which is a folder relative to the
 * repository root such as `packages/coding-agent`. These tests build, pack, install and update Atomic
 * (`test/helpers/release-gate-tests.json`). A pull request run that changes no trigger path of that manifest sets
 * `ATOMIC_TEST_SKIP_RELEASE_GATES=1`. All other runs, also the runs on a developer's machine, include them. See
 * docs/ci.md ("Release gate tests").
 */
export function skippedReleaseGateTests(projectRoot = ""): string[] {
	if (process.env.ATOMIC_TEST_SKIP_RELEASE_GATES !== "1") return [];
	const { tests } = JSON.parse(readFileSync(new URL("./release-gate-tests.json", import.meta.url), "utf8")) as {
		tests: string[];
	};
	const prefix = projectRoot === "" ? "" : `${projectRoot}/`;
	return tests.filter((file) => file.startsWith(prefix)).map((file) => file.slice(prefix.length));
}
