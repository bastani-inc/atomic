import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Plugin } from "vite";
import type {} from "vitest/config";

/**
 * Vitest keeps each module that it transforms (`fsModuleCache`) under a key from the module's path, its content and
 * the Vitest configuration. The TypeScript settings that the transform reads are not part of that key: the nearest
 * `tsconfig.json` of the module, and the files that it extends or references. A change to these settings, such as
 * `useDefineForClassFields`, can change the transformed code. This plugin adds the content of these files to the key
 * of each module, so Vitest transforms the module again after such a change. CI keeps the cache between runs
 * (docs/ci.md, "Vitest module cache").
 */
export function tsconfigCacheKey(): Plugin {
	const keyOfDirectory = new Map<string, string>();
	const keyOf = (directory: string): string => {
		const known = keyOfDirectory.get(directory);
		if (known !== undefined) return known;
		const tsconfig = join(directory, "tsconfig.json");
		const parent = dirname(directory);
		const key = readable(tsconfig)
			? settingsKey(tsconfig)
			: parent === directory
				? "no tsconfig.json"
				: keyOf(parent);
		keyOfDirectory.set(directory, key);
		return key;
	};
	return {
		name: "atomic:tsconfig-cache-key",
		configureVitest({ defineCacheKeyGenerator }) {
			defineCacheKeyGenerator(({ id }) => {
				const file = id.split("?")[0] ?? id;
				return isAbsolute(file) ? keyOf(dirname(file)) : undefined;
			});
		},
	};
}

/** A digest of a TypeScript settings file and of each file that it extends or references, as a path in this checkout. */
function settingsKey(tsconfig: string): string {
	const hash = createHash("sha256");
	const seen = new Set<string>();
	const add = (file: string): void => {
		if (seen.has(file) || !readable(file)) return;
		seen.add(file);
		const text = readFileSync(file, "utf8");
		hash.update(`${file}\0${text}\0`);
		for (const target of relativeTargets(text)) {
			const path = resolve(dirname(file), target);
			add(path.endsWith(".json") ? path : join(path, "tsconfig.json"));
		}
	};
	add(tsconfig);
	return hash.digest("hex");
}

/** The relative paths in the `extends` and `references` of a settings file. A package name is covered by the lockfile. */
function relativeTargets(text: string): string[] {
	return [...text.matchAll(/"(?:extends|path)"\s*:\s*(\[[^\]]*\]|"[^"]*")/g)]
		.flatMap((match) => [...(match[1] ?? "").matchAll(/"([^"]*)"/g)].map((value) => value[1] ?? ""))
		.filter((target) => target.startsWith("."));
}

function readable(file: string): boolean {
	try {
		return statSync(file).isFile();
	} catch {
		return false;
	}
}
