import { readFile } from "node:fs/promises";
import { APP_NAME, getUserConfigPaths } from "@bastani/atomic";
import { findReadableConfigPath } from "./config-paths.ts";
import { createOwnerState } from "./owner-state.js";

export const ALLOW_BROWSER_COOKIES_ENV = `${APP_NAME.toUpperCase()}_ALLOW_BROWSER_COOKIES`;

interface GeminiWebConfig {
	chromeProfile?: string;
	allowBrowserCookies?: boolean;
}

export interface AsyncOwnerState<T> {
	(): Promise<T>;
	reset(): void;
}

const configState = createOwnerState(() => ({ generation: {} }));

export function resetWebSearchConfig(): void {
	configState().generation = {};
}

export function createAsyncOwnerState<T>(load: () => Promise<T>): AsyncOwnerState<T> {
	const cache = new WeakMap<object, Promise<T>>();
	const get = (() => {
		const { generation } = configState();
		const cached = cache.get(generation);
		if (cached) return cached;
		const pending = load().catch((err) => {
			if (cache.get(generation) === pending) cache.delete(generation);
			throw err;
		});
		cache.set(generation, pending);
		return pending;
	}) as AsyncOwnerState<T>;
	get.reset = () => {
		cache.delete(configState().generation);
	};
	return get;
}

export async function readWebSearchConfigFile<T extends object>(): Promise<T | null> {
	const primaryPath = await findReadableConfigPath();
	const userPaths = getUserConfigPaths("web-search.json");
	const candidates =
		primaryPath && (userPaths.length === 0 || primaryPath !== userPaths[0])
			? [primaryPath]
			: userPaths.length > 0
				? userPaths
				: primaryPath
					? [primaryPath]
					: [];

	for (const configPath of candidates) {
		if (!configPath) continue;
		let rawText: string;
		try {
			rawText = await readFile(configPath, "utf-8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw err;
		}
		try {
			return JSON.parse(rawText) as T;
		} catch {
			throw new Error(`Failed to parse ${configPath}: invalid JSON`);
		}
	}
	return null;
}

export function normalizeChromeProfile(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim();
	return normalized.length > 0 ? normalized : undefined;
}

const loadConfig = createAsyncOwnerState<GeminiWebConfig>(async () => {
	const raw = await readWebSearchConfigFile<{ chromeProfile?: unknown; allowBrowserCookies?: unknown }>();
	if (!raw) return {};

	return {
		chromeProfile: normalizeChromeProfile(raw.chromeProfile),
		allowBrowserCookies: raw.allowBrowserCookies === true,
	};
});

export async function getChromeProfileFromConfig(): Promise<string | undefined> {
	return (await loadConfig()).chromeProfile;
}

export async function isBrowserCookieAccessAllowed(): Promise<boolean> {
	if (process.env[ALLOW_BROWSER_COOKIES_ENV] === "1") {
		return true;
	}
	return (await loadConfig()).allowBrowserCookies === true;
}
