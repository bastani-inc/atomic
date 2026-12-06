/**
 * Binds a local snapshot cache directory to the real directory it names when it is first used.
 *
 * Later calls return that real path only while the same directory (device and inode, checked without following a
 * link) is still there. Once bound, a missing, unreadable, or replaced directory makes the cache unusable for the rest
 * of the process, and callers skip it rather than create or bind a directory somewhere else.
 */

import { lstat, mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";

interface BoundCacheRoot {
	readonly path: string;
	readonly identity: string;
}

const bindings = new Map<string, Promise<BoundCacheRoot | undefined>>();

function bind(configured: string): Promise<BoundCacheRoot | undefined> {
	return (async () => {
		try {
			await mkdir(configured, { recursive: true, mode: 0o700 });
			const path = await realpath(configured);
			const info = await lstat(path);
			return info.isDirectory() ? { path, identity: `${info.dev}:${info.ino}` } : undefined;
		} catch {
			return undefined;
		}
	})();
}

/** Returns the real path of `cacheDir` while it is the directory bound on first use, or undefined to skip the cache. */
export async function boundCacheRoot(cacheDir: string): Promise<string | undefined> {
	const configured = resolve(cacheDir);
	let binding = bindings.get(configured);
	if (binding === undefined) {
		binding = bind(configured);
		bindings.set(configured, binding);
	}
	const bound = await binding;
	if (bound === undefined) return undefined;
	const info = await lstat(bound.path).catch(() => undefined);
	return info?.isDirectory() && `${info.dev}:${info.ino}` === bound.identity ? bound.path : undefined;
}
