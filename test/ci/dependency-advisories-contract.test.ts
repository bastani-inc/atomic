import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { satisfies, valid } from "semver";
import { test } from "vitest";
import {
	codingAgentDependencyClosure,
	type LockEntry,
	resolveFrom,
} from "../helpers/coding-agent-dependency-closure.js";

const root = fileURLToPath(new URL("../..", import.meta.url));

const ATOMIC = "packages/coding-agent";

function shippedCopies(lockRoot: string, name: string): Array<[path: string, version: string | undefined]> {
	const { packages } = JSON.parse(readFileSync(join(lockRoot, "package-lock.json"), "utf8")) as {
		packages: Record<string, LockEntry>;
	};
	const installed = codingAgentDependencyClosure(lockRoot)
		.filter((pkg) => pkg.name === name)
		.map(({ lockPath }) => lockPath);
	const bundled = Object.hasOwn(packages[ATOMIC]?.devDependencies ?? {}, name)
		? [resolveFrom(packages, name, ATOMIC)]
		: [];
	return [...new Set([...installed, ...bundled])]
		.filter((path) => path !== undefined)
		.map((path) => [path, packages[path]?.version]);
}

function affectedShippedCopies(lockRoot: string, name: string, affected: string) {
	return shippedCopies(lockRoot, name).filter(
		([, version]) =>
			version === undefined || valid(version) === null || satisfies(version, affected, { includePrerelease: true }),
	);
}

test.each([
	["minimatch", ">=11.0.0 <=11.0.6", "GHSA-cf2h-pxjq-68xw"],
	["minimatch", ">=11.0.3 <=11.0.7", "GHSA-hqmv-qgp3-jx75"],
	["minimatch", ">=7.4.0 <=11.0.7", "GHSA-c859-jr93-m5j4"],
	["minimatch", ">=11.0.6 <=11.0.9", "GHSA-3924-r96c-gp9w"],
	["ws", "<5.2.8 || >=6.0.0 <6.2.7 || >=7.0.0 <7.5.14 || >=8.0.0 <8.23.0", "GHSA-37g9-w4hg-h9qr"],
])("no %s that Atomic installs or bundles is in %s (%s)", (name, affected) => {
	assert.deepEqual(affectedShippedCopies(root, name, affected), []);
});

test("an affected copy only a dev tool installs is left to Dependabot, and installed or bundled ones still fail", () => {
	const lockRoot = mkdtempSync(join(tmpdir(), "atomic-dependency-advisories-"));
	try {
		writeFileSync(
			join(lockRoot, "package-lock.json"),
			JSON.stringify({
				packages: {
					[ATOMIC]: {
						dependencies: { glob: "15.0.0" },
						devDependencies: { minimatch: "11.0.4", vitest: "5.1.2" },
					},
					"node_modules/glob": { version: "15.0.0", dependencies: { minimatch: "^11.0.5" } },
					"node_modules/glob/node_modules/minimatch": { version: "11.0.5" },
					"node_modules/minimatch": { version: "11.0.4", dev: true },
					"node_modules/vitest": { version: "5.1.2", dev: true, dependencies: { minimatch: "^9.0.4" } },
					"node_modules/vitest/node_modules/minimatch": { version: "9.0.5", dev: true },
				},
			}),
		);
		assert.deepEqual(affectedShippedCopies(lockRoot, "minimatch", ">=7.4.0 <=11.0.7"), [
			["node_modules/glob/node_modules/minimatch", "11.0.5"],
			["node_modules/minimatch", "11.0.4"],
		]);
	} finally {
		rmSync(lockRoot, { recursive: true, force: true });
	}
});
