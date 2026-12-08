import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Plugin } from "vite";
import type {} from "vitest/config";

/**
 * The TypeScript settings resolver of the installed Vite transform. Vite's transform reads a module's TypeScript
 * settings with `resolveTsconfig` of its own copy of `rolldown/experimental`, so this module loads that copy.
 */
const viteRequire = createRequire(
	join(dirname(createRequire(import.meta.url).resolve("vite/package.json")), "package.json"),
);
const { resolveTsconfig } = (await import(
	pathToFileURL(viteRequire.resolve("rolldown/experimental")).href
)) as typeof import("rolldown/experimental");

/**
 * A key of the TypeScript settings that Vite's transform reads for `file`: the compiler options that `resolveTsconfig`
 * gives after it follows `extends` and `references`. Every file gets a key, because the transform also reads settings
 * such as `jsxFactory` for JavaScript and JSX files that a `tsconfig.json` includes. Only a module that is not a file,
 * such as a virtual module, gets no key.
 */
export function tsconfigKey(file: string): string | undefined {
	if (!isAbsolute(file)) return undefined;
	const result = resolveTsconfig(file);
	return result === null ? "no tsconfig" : JSON.stringify(result.tsconfig.compilerOptions ?? {});
}

/**
 * Vitest keeps each module that it transforms (`fsModuleCache`) under a key from the module's path, its content and
 * the Vitest configuration. The TypeScript settings that the transform reads are not part of that key. A change to
 * these settings, such as `useDefineForClassFields`, can change the transformed code. This plugin adds the settings to
 * the key of each module, so Vitest transforms the module again after such a change. CI keeps the cache between runs
 * (docs/ci.md, "Vitest module cache").
 */
export function tsconfigCacheKey(): Plugin {
	return {
		name: "atomic:tsconfig-cache-key",
		configureVitest({ defineCacheKeyGenerator }) {
			defineCacheKeyGenerator(({ id }) => tsconfigKey(id.split("?")[0] ?? id));
		},
	};
}
