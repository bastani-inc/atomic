import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { parse } from "yaml";

const root = fileURLToPath(new URL("../..", import.meta.url));

interface IgnoreRule {
	"dependency-name": string;
	versions?: unknown;
	"update-types"?: unknown;
}
interface UpdateEntry {
	"package-ecosystem": string;
	directory: string;
	cooldown?: { "default-days"?: number };
	ignore?: IgnoreRule[];
}

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
type Manifest = Partial<Record<(typeof DEPENDENCY_FIELDS)[number], Record<string, string>>> & {
	overrides?: Record<string, string | Record<string, string>>;
};

const readManifest = (path: string): Manifest => JSON.parse(readFileSync(join(root, path), "utf8")) as Manifest;

const config = parse(readFileSync(join(root, ".github/dependabot.yml"), "utf8")) as { updates: UpdateEntry[] };
const rootNpm = config.updates.find((entry) => entry["package-ecosystem"] === "npm" && entry.directory === "/");
assert.ok(rootNpm, "dependabot.yml has no npm entry for the root workspace");
const rules = rootNpm.ignore ?? [];

const declaredByAtomic = new Set(
	["package.json", ...readdirSync(join(root, "packages")).map((name) => `packages/${name}/package.json`)]
		.filter((path) => existsSync(join(root, path)))
		.flatMap((path) => {
			const manifest = readManifest(path);
			return DEPENDENCY_FIELDS.flatMap((field) => Object.keys(manifest[field] ?? {}));
		}),
);

test("Dependabot ignores exactly the declared packages that a root override pins", () => {
	const pinned = Object.entries(readManifest("package.json").overrides ?? {})
		.filter(([name, version]) => typeof version === "string" && declaredByAtomic.has(name))
		.map(([name]) => name)
		.sort();
	const ignored = rules.map((rule) => rule["dependency-name"]).sort();
	assert.deepEqual(ignored, pinned, "the override, not a Dependabot bump, decides these packages' installed version");
});

test("each ignored package is ignored by name for every version", () => {
	for (const rule of rules) {
		const name = rule["dependency-name"];
		assert.doesNotMatch(name, /\*/u, `${name}: a wildcard can cover packages no override pins`);
		assert.equal(rule.versions, undefined, `${name}: a version-scoped ignore lets other bumps through`);
		assert.equal(rule["update-types"], undefined, `${name}: an update-type-scoped ignore lets other bumps through`);
	}
});

test("every Dependabot ecosystem's cooldown matches the .npmrc release-age gate", () => {
	const minReleaseAge = /^min-release-age=(\d+)$/mu.exec(readFileSync(join(root, ".npmrc"), "utf8"))?.[1];
	assert.ok(minReleaseAge, ".npmrc must declare min-release-age");
	for (const entry of config.updates) {
		assert.equal(
			entry.cooldown?.["default-days"],
			Number(minReleaseAge),
			`${entry["package-ecosystem"]} ${entry.directory}: cooldown.default-days must equal .npmrc min-release-age`,
		);
	}
});
