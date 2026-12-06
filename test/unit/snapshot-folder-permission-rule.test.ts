import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "vitest";
import { folderAboveProblem } from "../../packages/coding-agent/src/core/snapshots/private-state.js";

const ME = 1000;

/** The cases blockdiff's output-folder check is tested on too (`folder_problem` in crates/blockdiff/src/output_folder.rs). */
function sharedCases() {
	const text = readFileSync(join(import.meta.dirname, "..", "fixtures", "folder-permission-vectors.txt"), "utf8");
	return text
		.split("\n")
		.filter((line) => line.trim() !== "" && !line.startsWith("#"))
		.map((line) => {
			const [name, mode, owner, expect] = line.trim().split(/\s+/u);
			assert.ok(name && mode && owner && expect, `malformed case: ${line}`);
			const uid = owner === "me" ? ME : owner === "root" ? 0 : ME + 1;
			return { name, mode: Number.parseInt(mode, 8), uid, expect };
		});
}

describe("the permission rule for the folders above a snapshot state folder", () => {
	const cases = sharedCases();

	test("the shared case file has every case", () => {
		assert.ok(cases.length >= 12, `only ${cases.length} cases`);
	});

	for (const { name, mode, uid, expect } of cases) {
		test(name, () => {
			assert.equal(folderAboveProblem(0o40000 | mode, uid, ME) ?? "ok", expect);
		});
	}
});
