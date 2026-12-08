import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import { tsconfigKey } from "../helpers/tsconfig-cache-key.js";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A project whose tsconfig.json extends tsconfig.base.json by a name without `.json`, and the path of its module. */
function moduleOf(base: object, tsconfig: object = { extends: "./tsconfig.base", include: ["src/**/*.ts"] }): string {
	const root = mkdtempSync(join(tmpdir(), "atomic-tsconfig-key-"));
	roots.push(root);
	mkdirSync(join(root, "src"));
	writeFileSync(join(root, "tsconfig.base.json"), JSON.stringify(base));
	writeFileSync(join(root, "tsconfig.json"), JSON.stringify(tsconfig));
	const module = join(root, "src", "a.ts");
	writeFileSync(module, "export class A {\n\tx = 1;\n}\n");
	return module;
}

test("a setting that an extended file gives, named without .json, is part of the key", () => {
	const defineFields = tsconfigKey(moduleOf({ compilerOptions: { useDefineForClassFields: true } }));
	const assignFields = tsconfigKey(moduleOf({ compilerOptions: { useDefineForClassFields: false } }));
	assert.notEqual(defineFields, undefined);
	assert.notEqual(defineFields, assignFields);
	assert.equal(
		tsconfigKey(
			moduleOf(
				{ compilerOptions: { useDefineForClassFields: true } },
				{ extends: "./tsconfig.base", include: ["src/**/*.ts", "other/**/*.ts"] },
			),
		),
		defineFields,
	);
});

test("a module that no tsconfig.json includes gets the key of no settings, and a virtual module gets no key", () => {
	const module = moduleOf({ compilerOptions: { useDefineForClassFields: true } }, { include: ["other/**/*.ts"] });
	assert.equal(tsconfigKey(module), "no tsconfig");
	assert.equal(tsconfigKey("src/a.ts"), undefined);
});

test("a JSX module's key holds the JSX settings that the transform reads", () => {
	const jsxModule = (jsxFactory: string): string => {
		const module = moduleOf(
			{ compilerOptions: { allowJs: true, jsx: "react", jsxFactory } },
			{ extends: "./tsconfig.base", include: ["src/**/*"] },
		).replace(/\.ts$/, ".jsx");
		writeFileSync(module, "export const element = <div />;\n");
		return module;
	};
	const alpha = tsconfigKey(jsxModule("alpha"));
	assert.notEqual(alpha, undefined);
	assert.notEqual(alpha, "no tsconfig");
	assert.notEqual(alpha, tsconfigKey(jsxModule("beta")));
});

test("every Vitest configuration in the repository adds the TypeScript settings to the module cache key", () => {
	const root = join(import.meta.dirname, "..", "..");
	const listed = spawnSync("git", ["ls-files", "--", "*vitest.config.ts", "*vitest.config.mts", "*vitest.config.js"], {
		cwd: root,
		encoding: "utf8",
	});
	assert.equal(listed.status, 0, listed.stderr);
	const configs = listed.stdout.split("\n").filter((line) => line !== "");
	assert.ok(configs.length >= 9, configs.join(", "));
	for (const config of configs) {
		assert.match(readFileSync(join(root, config), "utf8"), /plugins: \[tsconfigCacheKey\(\)\]/, config);
	}
});
