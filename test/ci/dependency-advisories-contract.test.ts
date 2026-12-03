import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { satisfies, valid } from "semver";
import { test } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as {
	packages: Record<string, { version?: string }>;
};

function installedCopies(name: string): Array<[path: string, version: string | undefined]> {
	return Object.entries(lock.packages)
		.filter(([path]) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`))
		.map(([path, entry]) => [path, entry.version]);
}

test.each([
	["minimatch", ">=11.0.0 <=11.0.6", "GHSA-cf2h-pxjq-68xw"],
	["minimatch", ">=11.0.3 <=11.0.7", "GHSA-hqmv-qgp3-jx75"],
	["minimatch", ">=7.4.0 <=11.0.7", "GHSA-c859-jr93-m5j4"],
	["ws", "<5.2.8 || >=6.0.0 <6.2.7 || >=7.0.0 <7.5.14 || >=8.0.0 <8.23.0", "GHSA-37g9-w4hg-h9qr"],
])("no installed %s is in %s (%s)", (name, affected) => {
	const copies = installedCopies(name);
	assert.notEqual(copies.length, 0, `package-lock.json installs no ${name}`);
	const affectedCopies = copies.filter(
		([, version]) => version === undefined || valid(version) === null || satisfies(version, affected),
	);
	assert.deepEqual(affectedCopies, []);
});
