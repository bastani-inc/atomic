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

// On POSIX both helpers are the system's own call; on Windows they resolve the last name themselves.
describe.skipIf(process.platform !== "win32")("resolving a state file through links as the system opens it", () => {
	let root: string;

	beforeEach((context) => {
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "atomic-real-path-")));
		mkdirSync(join(root, "a"));
		mkdirSync(join(root, "b", "inner"), { recursive: true });
		writeFileSync(join(root, "a", "actual.json"), "{}");
		writeFileSync(join(root, "b", "actual.json"), "{}");
		try {
			symlinkSync(join("..", "b", "inner"), join(root, "a", "jump"), "dir");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
			context.skip("this account may not create symbolic links");
		}
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const cases: ReadonlyArray<readonly [string, (root: string) => string]> = [
		[
			"a target that climbs out of a linked folder",
			(root) => {
				symlinkSync("jump\\..\\actual.json", join(root, "a", "alias.json"), "file");
				return join(root, "a", "alias.json");
			},
		],
		[
			"a target that names a file as a folder",
			(root) => {
				symlinkSync("actual.json\\", join(root, "a", "alias.json"), "file");
				return join(root, "a", "alias.json");
			},
		],
		[
			"a target that climbs out of a file",
			(root) => {
				symlinkSync("actual.json\\..", join(root, "a", "alias.json"), "file");
				return join(root, "a", "alias.json");
			},
		],
		["a file named as a folder", (root) => `${join(root, "a", "actual.json")}\\`],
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
