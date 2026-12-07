import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { realPathAsync, realPathSync } from "../src/utils/real-path.js";

type Outcome = { path: string } | { code: string | undefined };

function outcome(resolve: () => string): Outcome {
	try {
		return { path: resolve() };
	} catch (error) {
		return { code: (error as NodeJS.ErrnoException).code };
	}
}

async function outcomeAsync(resolve: () => Promise<string>): Promise<Outcome> {
	try {
		return { path: await resolve() };
	} catch (error) {
		return { code: (error as NodeJS.ErrnoException).code };
	}
}

// Symbolic links need no privilege on POSIX; the Windows cases live in state-path-ancestor-attributes-windows.test.ts.
describe.skipIf(process.platform === "win32")("resolving a state file through links as the system opens it", () => {
	let root: string;

	beforeEach(() => {
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "atomic-real-path-")));
		mkdirSync(join(root, "a"));
		mkdirSync(join(root, "b", "inner"), { recursive: true });
		writeFileSync(join(root, "a", "actual.json"), "{}");
		writeFileSync(join(root, "b", "actual.json"), "{}");
		symlinkSync(join("..", "b", "inner"), join(root, "a", "jump"));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** A chain of `length` links in a/, each naming the next, the last naming a/actual.json. */
	function chain(length: number): string {
		let next = "actual.json";
		for (let index = length; index >= 1; index -= 1) {
			symlinkSync(next, join(root, "a", `link-${length}-${index}`));
			next = `link-${length}-${index}`;
		}
		return join(root, "a", next);
	}

	const cases: ReadonlyArray<readonly [string, (root: string) => string]> = [
		[
			"a target that climbs out of a linked folder",
			(root) => {
				symlinkSync("jump/../actual.json", join(root, "a", "alias.json"));
				return join(root, "a", "alias.json");
			},
		],
		[
			"a target that names a file as a folder",
			(root) => {
				symlinkSync("actual.json/", join(root, "a", "alias.json"));
				return join(root, "a", "alias.json");
			},
		],
		[
			"a target that climbs out of a file",
			(root) => {
				symlinkSync("actual.json/..", join(root, "a", "alias.json"));
				return join(root, "a", "alias.json");
			},
		],
		["a file named as a folder", (root) => `${join(root, "a", "actual.json")}/`],
		["a chain of 40 links", () => chain(40)],
		["a chain of 41 links", () => chain(41)],
	];

	for (const [label, fixture] of cases) {
		it(`answers ${label} as the system's own resolution does`, async () => {
			const path = fixture(root);
			const expected = outcome(() => realpathSync.native(path));

			assert.deepEqual(
				outcome(() => realPathSync(path)),
				expected,
			);
			assert.deepEqual(await outcomeAsync(() => realPathAsync(path)), await outcomeAsync(() => realpath(path)));
			assert.deepEqual(await outcomeAsync(() => realPathAsync(path)), expected);
		});
	}
});
