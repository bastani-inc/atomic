import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, test } from "vitest";
import { type BlueprintCacheKeys, blueprintCacheKeys } from "../src/core/resume/blueprint/cache.js";

const scratch: string[] = [];

afterEach(() => {
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

interface Checkout {
	readonly root: string;
	readonly home: string;
	readonly agentDir: string;
}

/** A plain directory whose project settings declare `cache` as `resume.cache`, with a separate home. */
function checkout(cache: readonly Record<string, unknown>[]): Checkout {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "atomic-cache-secrets-")));
	scratch.push(base);
	const root = join(base, "repo");
	const home = join(base, "home");
	const agentDir = join(home, ".atomic", "agent");
	mkdirSync(join(root, ".atomic"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(root, ".atomic", "settings.json"), JSON.stringify({ resume: { cache } }));
	return { root, home, agentDir };
}

function keysOf(at: Checkout): Promise<BlueprintCacheKeys> {
	return blueprintCacheKeys(at.root, {
		platform: "linux",
		arch: "x64",
		home: at.home,
		agentDir: at.agentDir,
		env: {},
	});
}

/** Kept store paths, which come back resolved on this machine (with a drive letter on Windows). */
function storePaths(keys: BlueprintCacheKeys): readonly string[] {
	return keys.entries.find((entry) => entry.name === "stores")?.paths ?? [];
}

const CREDENTIALS_REFUSAL = "it is, holds or is inside a location that keeps credentials";

/** Each path declared on its own, so one refusal can never hide behind another. */
async function refusalFor(
	path: string,
): Promise<{ readonly kept: readonly string[]; readonly warnings: readonly string[] }> {
	const at = checkout([{ paths: [path] }]);
	const keys = await keysOf(at);
	return { kept: storePaths(keys), warnings: keys.warnings };
}

describe("a resume.cache store path that names a secret file is left out", () => {
	const secretFiles = [
		["a dotenv file", "/opt/cache/.env"],
		["a dotenv file in capitals", "/opt/cache/.ENV.LOCAL"],
		["a dotenv variant the list doesn't name", "/opt/cache/.env.staging"],
		["a package registry token file", "/opt/cache/.npmrc"],
		["a netrc file at the top of the filesystem", "/.netrc"],
		["a private key by its suffix", "/opt/certs/server.pem"],
		["a private key by its suffix in capitals", "/opt/certs/SERVER.KEY"],
		["a keystore", "/opt/certs/release.keystore"],
		["an SSH key by name", "/opt/backup/id_ed25519"],
		["an SSH key named by the user", "/opt/backup/.ssh/id_work"],
		["cloud credentials", "/opt/backup/.aws/credentials"],
		["a Docker login", "/opt/backup/.docker/config.json"],
		["a Kubernetes config", "/opt/backup/.kube/config"],
		["a service account key", "/opt/backup/Service-Account-prod.json"],
		["a gcloud application credential", "/opt/backup/application_default_credentials.json"],
		["a secret below a folder whose name ends in a dot", "/opt/release./.env"],
		["a secret whose folder separator is a backslash", "/opt/cache\\.npmrc"],
		["a secret whose only separator is a leading backslash", "/\\.npmrc"],
	] as const;

	for (const [what, path] of secretFiles) {
		test(`${what} (${path}) is omitted with the credentials warning`, async () => {
			const { kept, warnings } = await refusalFor(path);
			assert.deepEqual(kept, []);
			assert.deepEqual(warnings, [`cache path '${path}' is omitted: ${CREDENTIALS_REFUSAL}`]);
		});
	}

	const ordinaryFolders = [
		["a folder named like a dotenv file without the dot", "/opt/cache/env"],
		["a file whose name only starts like a key suffix", "/opt/cache/.pem-notes"],
		["a folder that holds the word credentials", "/opt/cache/credentials-docs"],
		["a folder named like an SSH folder without the dot", "/opt/cache/ssh/id_work"],
		["a store under a folder whose name ends in a dot", "/opt/release./store"],
	] as const;

	for (const [what, path] of ordinaryFolders) {
		test(`${what} (${path}) is kept`, async () => {
			const { kept, warnings } = await refusalFor(path);
			assert.deepEqual(warnings, []);
			assert.deepEqual(kept, [resolve(path)]);
		});
	}
});

describe("resume.cache entries say their kind explicitly", () => {
	test("an entry that names the kind 'store' is kept like one that leaves it out", async () => {
		const at = checkout([{ paths: ["/opt/keep-named"], kind: "store" }, { paths: ["/opt/keep-unnamed"] }]);
		const keys = await keysOf(at);
		assert.deepEqual(keys.warnings, []);
		assert.deepEqual(storePaths(keys), [resolve("/opt/keep-named"), resolve("/opt/keep-unnamed")]);
	});

	test("an entry with an unknown kind is ignored with a warning that says the only kind", async () => {
		const at = checkout([{ paths: ["/opt/skip"], kind: "cache" }, { paths: ["/opt/keep"] }]);
		const keys = await keysOf(at);
		assert.deepEqual(keys.warnings, ["resume.cache[0]: 'kind' must be 'store'; entry ignored"]);
		assert.deepEqual(storePaths(keys), [resolve("/opt/keep")]);
	});
});
