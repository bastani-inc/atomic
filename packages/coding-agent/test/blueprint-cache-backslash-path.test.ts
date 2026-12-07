import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, test } from "vitest";
import { blueprintCacheKeys } from "../src/core/resume/blueprint/cache.js";

const scratch: string[] = [];

afterEach(() => {
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A scratch folder, its own symbolic links resolved. */
function folder(): string {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "atomic-cache-backslash-")));
	scratch.push(base);
	return base;
}

/** The resume.cache store paths kept, and the warnings given, for a checkout that declares `path` as a store. */
async function declaredStore(
	path: string,
): Promise<{ readonly kept: readonly string[]; readonly warnings: readonly string[] }> {
	const base = folder();
	const root = join(base, "repo");
	const home = join(base, "home");
	const agentDir = join(home, ".atomic", "agent");
	mkdirSync(join(root, ".atomic"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(root, ".atomic", "settings.json"), JSON.stringify({ resume: { cache: [{ paths: [path] }] } }));
	const keys = await blueprintCacheKeys(root, { platform: "linux", arch: "x64", home, agentDir, env: {} });
	return { kept: keys.entries.find((entry) => entry.name === "stores")?.paths ?? [], warnings: keys.warnings };
}

// On Linux and macOS a backslash is an ordinary character of a file name, which the secret check reads as a separator.
describe.skipIf(process.platform === "win32")("a resume.cache store path whose name ends in a backslash", () => {
	test("is kept: the empty name after it is no secret file", async () => {
		const path = join(folder(), "store\\");
		mkdirSync(path);
		const { kept, warnings } = await declaredStore(path);
		assert.deepEqual(warnings, []);
		assert.deepEqual(kept, [resolve(path)]);
	});
});
