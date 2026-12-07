// Covers how the test run's setup tells a native binding built from this checkout's sources from one built from others,
// by the build record every native build writes beside the binding.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { otherSourcesMessage, recordedSources } from "../global-setup-natives.ts";

const NAME = "atomic_natives.linux-x64-gnu.node";
const THESE = "a".repeat(64);

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A native folder holding a binding, with `record` as its build record when given. */
function nativeDir(record?: string): string {
	const directory = mkdtempSync(join(tmpdir(), "atomic-native-sources-"));
	directories.push(directory);
	writeFileSync(join(directory, NAME), "binding");
	if (record !== undefined) writeFileSync(join(directory, `${NAME}.build.json`), record);
	return directory;
}

const recordOf = (sources: unknown) => JSON.stringify({ binding: NAME, sources });

describe("the native binding the tests would run", () => {
	test("is stopped when its build record names other sources than this checkout's, saying how to rebuild it", () => {
		assert.equal(
			recordedSources(nativeDir(recordOf("b".repeat(64))), NAME, () => THESE),
			"others",
		);
		assert.equal(
			otherSourcesMessage(NAME),
			"The native addon atomic_natives.linux-x64-gnu.node was built from other sources than this checkout's, so the tests would run old native code. Rebuild it, then run the tests again: npm run build --workspace=@bastani/atomic-natives",
		);
	});

	test("runs when its build record names this checkout's sources", () => {
		assert.equal(
			recordedSources(nativeDir(recordOf(THESE)), NAME, () => THESE),
			"these",
		);
	});

	test("can't be judged without a build record that names its sources", () => {
		let digests = 0;
		const digest = () => {
			digests += 1;
			return THESE;
		};
		for (const record of [undefined, "{ not json", recordOf(7), JSON.stringify({ binding: NAME })]) {
			assert.equal(recordedSources(nativeDir(record), NAME, digest), "unknown", String(record));
		}
		assert.equal(digests, 0, "the sources are read only when a record can be compared with them");
	});
});
