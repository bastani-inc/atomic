import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "vitest";
import { isUserPrivateGroupIn } from "../../packages/coding-agent/src/core/snapshots/private-state.js";

/** The cases blockdiff's output-folder check is tested on too (crates/blockdiff/src/output_folder.rs). */
function sharedCases() {
	const text = readFileSync(join(import.meta.dirname, "..", "fixtures", "user-private-group-vectors.txt"), "utf8");
	const cases: { name: string; uid: number; gid: number; expect: boolean; passwd: string; group: string }[] = [];
	let current: (typeof cases)[number] | undefined;
	for (const line of text.split("\n")) {
		const header = /^case (\S+) uid=(\d+) gid=(\d+) expect=(true|false)$/u.exec(line);
		if (header !== null) {
			current = {
				name: header[1]!,
				uid: Number(header[2]),
				gid: Number(header[3]),
				expect: header[4] === "true",
				passwd: "",
				group: "",
			};
		} else if (line === "end" && current !== undefined) {
			cases.push(current);
			current = undefined;
		} else if (current !== undefined && line.startsWith("passwd ")) {
			current.passwd += `${line.slice("passwd ".length)}\n`;
		} else if (current !== undefined && line.startsWith("group ")) {
			current.group += `${line.slice("group ".length)}\n`;
		}
	}
	return cases;
}

describe("the user-private-group rule", () => {
	const cases = sharedCases();

	test("the shared case file has every case", () => {
		assert.ok(cases.length >= 10, `only ${cases.length} cases`);
	});

	for (const { name, uid, gid, expect, passwd, group } of cases) {
		test(name, () => {
			assert.equal(isUserPrivateGroupIn(passwd, group, uid, gid), expect);
		});
	}
});
