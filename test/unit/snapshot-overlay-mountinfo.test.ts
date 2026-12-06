import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "vitest";
import { overlayMounts } from "../../packages/coding-agent/src/core/snapshots/private-state.js";

/** The cases blockdiff's output-folder check reads overlays on too (`overlay::mounts` in output_folder.rs). */
function sharedCases() {
	const text = readFileSync(join(import.meta.dirname, "..", "fixtures", "overlay-mountinfo-vectors.txt"), "utf8");
	const cases: { name: string; lines: string[]; mounts: string[][] }[] = [];
	let current: (typeof cases)[number] | undefined;
	for (const raw of text.split(/\r?\n/u)) {
		if (raw.startsWith("case ")) current = { name: raw.slice("case ".length), lines: [], mounts: [] };
		else if (raw === "end" && current !== undefined) {
			cases.push(current);
			current = undefined;
		} else if (current !== undefined && raw.startsWith("line ")) current.lines.push(raw.slice("line ".length));
		else if (current !== undefined && raw.startsWith("mount "))
			current.mounts.push(raw.slice("mount ".length).split("|"));
	}
	return cases;
}

describe("reading overlay mounts from /proc/self/mountinfo", () => {
	const cases = sharedCases();

	test("the shared case file has every case", () => {
		assert.ok(cases.length >= 8, `only ${cases.length} cases`);
	});

	for (const { name, lines, mounts } of cases) {
		test(name, () => {
			assert.deepEqual(
				overlayMounts(lines.join("\n")).map((mount) => [mount.mountPoint, mount.root, ...mount.layers]),
				mounts,
			);
		});
	}
});
