import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, test, vi } from "vitest";

const hooks = vi.hoisted(() => ({
	targetManifestPath: undefined as string | undefined,
	manifestOpenAttempts: 0,
	manifestReadAttempts: 0,
	onAfterManifestStat: undefined as (() => void) | undefined,
	onAfterManifestCanonicalize: undefined as (() => void) | undefined,
}));

vi.mock("../../packages/coding-agent/src/utils/canonical-path.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/utils/canonical-path.ts")>();
	const canonicalizePathAsync = async (filePath: string): Promise<string> => {
		const result = await actual.canonicalizePathAsync(filePath);
		if (
			hooks.targetManifestPath !== undefined &&
			resolve(filePath) === hooks.targetManifestPath &&
			hooks.onAfterManifestCanonicalize !== undefined
		) {
			const hook = hooks.onAfterManifestCanonicalize;
			hooks.onAfterManifestCanonicalize = undefined;
			hook();
		}
		return result;
	};
	return { ...actual, canonicalizePathAsync };
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const matchesTarget = (filePath: Parameters<typeof actual.open>[0]): boolean =>
		typeof filePath === "string" &&
		hooks.targetManifestPath !== undefined &&
		resolve(filePath) === hooks.targetManifestPath;

	const open = (async (...args: Parameters<typeof actual.open>) => {
		const filePath = args[0];
		const isTarget = matchesTarget(filePath);
		if (isTarget) hooks.manifestOpenAttempts += 1;
		const handle = await actual.open(...args);
		if (isTarget) {
			const origRead = handle.read.bind(handle);
			handle.read = ((...readArgs: Parameters<typeof handle.read>) => {
				hooks.manifestReadAttempts += 1;
				return origRead(...readArgs);
			}) as typeof handle.read;
		}
		if (isTarget && hooks.onAfterManifestStat !== undefined) {
			const hook = hooks.onAfterManifestStat;
			hooks.onAfterManifestStat = undefined;
			const origStat = handle.stat.bind(handle);
			handle.stat = (async (...statArgs: Parameters<typeof handle.stat>) => {
				const st = await origStat(...statArgs);
				hook();
				return st;
			}) as typeof handle.stat;
		}
		return handle;
	}) as typeof actual.open;

	return { ...actual, open };
});

import {
	clearBuiltinResourceCache,
	getOrLoadBuiltinDiscovery,
} from "../../packages/coding-agent/src/core/builtin-resource-cache.ts";
import type { PackageDiscovery } from "../../packages/coding-agent/src/core/package-manager-types.ts";

const tempDirs: string[] = [];
const envRestores: Array<() => void> = [];

afterEach(() => {
	hooks.targetManifestPath = undefined;
	hooks.manifestOpenAttempts = 0;
	hooks.manifestReadAttempts = 0;
	hooks.onAfterManifestStat = undefined;
	hooks.onAfterManifestCanonicalize = undefined;
	clearBuiltinResourceCache();
	while (envRestores.length > 0) envRestores.pop()?.();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function setupBuiltinRoot(): {
	root: string;
	intercomRoot: string;
	manifestPath: string;
	skillFile: string;
	validManifest: string;
} {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-builtin-manifest-")));
	tempDirs.push(root);
	const pkgDir = join(root, "pkg");
	const intercomRoot = join(pkgDir, "dist", "builtin", "intercom");
	const skillDir = join(intercomRoot, "skills", "sample");
	mkdirSync(skillDir, { recursive: true });
	const skillFile = join(skillDir, "SKILL.md");
	writeFileSync(skillFile, "---\nname: sample\ndescription: sample skill\n---\nbody\n");
	writeFileSync(join(intercomRoot, "index.bundle.mjs"), "export default () => {};\n");
	const validManifest = JSON.stringify({ name: "@bastani/intercom", atomic: { skills: ["./skills"] } });

	const prevAtomicPackageDir = process.env.ATOMIC_PACKAGE_DIR;
	const prevPiPackageDir = process.env.PI_PACKAGE_DIR;
	process.env.ATOMIC_PACKAGE_DIR = pkgDir;
	delete process.env.PI_PACKAGE_DIR;
	envRestores.push(() => {
		if (prevAtomicPackageDir === undefined) delete process.env.ATOMIC_PACKAGE_DIR;
		else process.env.ATOMIC_PACKAGE_DIR = prevAtomicPackageDir;
		if (prevPiPackageDir === undefined) delete process.env.PI_PACKAGE_DIR;
		else process.env.PI_PACKAGE_DIR = prevPiPackageDir;
	});
	clearBuiltinResourceCache();

	return {
		root,
		intercomRoot,
		manifestPath: resolve(join(intercomRoot, "package.json")),
		skillFile,
		validManifest,
	};
}

function makeDiscovery(skillFile: string, tag: string): PackageDiscovery {
	return {
		extensions: [],
		skills: [
			{
				path: skillFile,
				enabled: true,
				metadata: { source: tag, scope: "temporary", origin: "package" },
			},
		],
		prompts: [],
		themes: [],
		legacyWorkflowFiles: [],
		agents: [],
		mcpServers: [],
	};
}

describe("builtin-resource-cache manifest reading", () => {
	test("caches discovery when package.json is a valid contained regular file", async () => {
		const { intercomRoot, manifestPath, skillFile, validManifest } = setupBuiltinRoot();
		writeFileSync(manifestPath, validManifest);
		hooks.targetManifestPath = manifestPath;

		let calls = 0;
		const first = await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			calls += 1;
			return makeDiscovery(skillFile, `call-${calls}`);
		});
		const second = await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			calls += 1;
			return makeDiscovery(skillFile, `call-${calls}`);
		});

		assert.equal(hooks.manifestOpenAttempts, 2, "expected pre- and post-compute manifest opens");
		assert.equal(calls, 1);
		assert.equal(first.skills[0]?.metadata.source, "call-1");
		assert.equal(second.skills[0]?.metadata.source, "call-1");
	});

	test("handles package.json vanishing mid-discovery without caching stale state, then caches once restored", async () => {
		const { intercomRoot, manifestPath, skillFile, validManifest } = setupBuiltinRoot();
		writeFileSync(manifestPath, validManifest);
		hooks.targetManifestPath = manifestPath;

		let calls = 0;
		const first = await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			calls += 1;
			// Remove package.json after root recognition so post-compute check exercises the ENOENT path.
			rmSync(manifestPath);
			return makeDiscovery(skillFile, `call-${calls}`);
		});
		assert.equal(hooks.manifestOpenAttempts, 2);
		assert.equal(first.skills[0]?.metadata.source, "call-1");

		// Restore package.json: the vanished-manifest discovery must not have been cached, while a clean run caches.
		writeFileSync(manifestPath, validManifest);
		const second = await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			calls += 1;
			return makeDiscovery(skillFile, `call-${calls}`);
		});
		const third = await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			calls += 1;
			return makeDiscovery(skillFile, `call-${calls}`);
		});

		assert.equal(hooks.manifestOpenAttempts, 4);
		assert.equal(calls, 2);
		assert.equal(second.skills[0]?.metadata.source, "call-2");
		assert.equal(third.skills[0]?.metadata.source, "call-2");
	});

	test("refuses caching when package.json exceeds 1 MiB", async () => {
		const { intercomRoot, manifestPath, skillFile, validManifest } = setupBuiltinRoot();
		writeFileSync(manifestPath, `${validManifest}${" ".repeat(1024 * 1024 + 64)}`);
		hooks.targetManifestPath = manifestPath;

		let calls = 0;
		await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			calls += 1;
			return makeDiscovery(skillFile, `call-${calls}`);
		});
		await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			calls += 1;
			return makeDiscovery(skillFile, `call-${calls}`);
		});

		assert.equal(hooks.manifestOpenAttempts, 2);
		assert.equal(calls, 2, "oversized manifest must not be cached");
	});

	test("refuses caching when package.json grows past 1 MiB after handle.stat", async () => {
		const { intercomRoot, manifestPath, skillFile, validManifest } = setupBuiltinRoot();
		writeFileSync(manifestPath, validManifest);

		let hookFired = false;
		hooks.targetManifestPath = manifestPath;
		hooks.onAfterManifestStat = () => {
			hookFired = true;
			writeFileSync(manifestPath, `${validManifest}${" ".repeat(1024 * 1024 + 64)}`);
		};

		let calls = 0;
		await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			calls += 1;
			return makeDiscovery(skillFile, `call-${calls}`);
		});
		await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			calls += 1;
			return makeDiscovery(skillFile, `call-${calls}`);
		});

		assert.equal(hookFired, true, "expected post-stat growth hook to fire");
		assert.equal(calls, 2, "manifest growing past 1 MiB after stat must not be cached");
	});

	test.skipIf(process.platform === "win32")(
		"refuses caching without blocking when package.json becomes a FIFO during discovery",
		async () => {
			const { intercomRoot, manifestPath, skillFile, validManifest } = setupBuiltinRoot();
			writeFileSync(manifestPath, validManifest);
			hooks.targetManifestPath = manifestPath;

			let calls = 0;
			const run = getOrLoadBuiltinDiscovery([intercomRoot], async () => {
				calls += 1;
				rmSync(manifestPath);
				const mkfifo = spawnSync("mkfifo", [manifestPath]);
				assert.equal(mkfifo.status, 0, `mkfifo failed: ${mkfifo.stderr?.toString()}`);
				return makeDiscovery(skillFile, `call-${calls}`);
			});
			let timer: ReturnType<typeof setTimeout> | undefined;
			const outcome = await Promise.race([
				run.then(() => "completed" as const),
				new Promise<"timed-out">((resolveTimeout) => {
					timer = setTimeout(() => resolveTimeout("timed-out"), 2_000);
				}),
			]);
			if (timer !== undefined) clearTimeout(timer);

			assert.equal(outcome, "completed", "FIFO package.json must not block discovery");
			assert.equal(hooks.manifestOpenAttempts, 2, "post-compute check must open the FIFO non-blocking");
			assert.equal(calls, 1);

			// Restore regular manifest and verify the FIFO discovery did not populate the cache.
			rmSync(manifestPath);
			writeFileSync(manifestPath, validManifest);
			await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
				calls += 1;
				return makeDiscovery(skillFile, `call-${calls}`);
			});
			assert.equal(calls, 2, "FIFO manifest must not be cached");
		},
	);

	test("refuses caching when package.json inode changes after open or becomes a symlink", async () => {
		const { root, intercomRoot, manifestPath, skillFile, validManifest } = setupBuiltinRoot();
		const externalManifest = join(root, "external-package.json");
		writeFileSync(externalManifest, validManifest);
		writeFileSync(manifestPath, validManifest);

		let swapHookFired = false;
		hooks.targetManifestPath = manifestPath;
		hooks.onAfterManifestStat = () => {
			swapHookFired = true;
			const moved = join(intercomRoot, "package.json.prev");
			renameSync(manifestPath, moved);
			writeFileSync(manifestPath, validManifest);
		};

		let calls = 0;
		await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			calls += 1;
			return makeDiscovery(skillFile, `call-${calls}`);
		});
		hooks.onAfterManifestStat = undefined;
		await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			calls += 1;
			return makeDiscovery(skillFile, `call-${calls}`);
		});

		assert.equal(swapHookFired, true, "expected inode-swap hook to fire");
		assert.equal(calls, 2, "discovery whose package.json inode changed after open must not populate cache");

		// Verify live symlink and dangling symlink at package.json are never cached.
		clearBuiltinResourceCache();
		hooks.manifestOpenAttempts = 0;
		rmSync(manifestPath, { force: true });
		let symlinkCreated = false;
		try {
			symlinkSync(externalManifest, manifestPath, "file");
			symlinkCreated = true;
		} catch (error) {
			if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
		}
		if (symlinkCreated) {
			let symCalls = 0;
			await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
				symCalls += 1;
				return makeDiscovery(skillFile, `sym-${symCalls}`);
			});
			await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
				symCalls += 1;
				return makeDiscovery(skillFile, `sym-${symCalls}`);
			});
			assert.equal(hooks.manifestOpenAttempts, 2);
			assert.equal(symCalls, 2, "symlink package.json must not be cached");

			// Swap package.json to a dangling symlink during compute so post-compute open hits ELOOP (POSIX) or ENOENT+lstat (Windows).
			clearBuiltinResourceCache();
			hooks.manifestOpenAttempts = 0;
			rmSync(manifestPath, { force: true });
			writeFileSync(manifestPath, validManifest);
			let danglingCalls = 0;
			await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
				danglingCalls += 1;
				rmSync(manifestPath);
				symlinkSync(join(root, "does-not-exist.json"), manifestPath, "file");
				return makeDiscovery(skillFile, `dangling-${danglingCalls}`);
			});
			assert.equal(hooks.manifestOpenAttempts, 2);
			rmSync(manifestPath);
			writeFileSync(manifestPath, validManifest);
			await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
				danglingCalls += 1;
				return makeDiscovery(skillFile, `dangling-${danglingCalls}`);
			});
			assert.equal(danglingCalls, 2, "dangling symlink package.json must not populate cache");
		}
	});

	test("refuses caching when package.json is replaced during the containment check", async () => {
		const { intercomRoot, manifestPath, skillFile, validManifest } = setupBuiltinRoot();
		writeFileSync(manifestPath, validManifest);

		let hookFired = false;
		hooks.targetManifestPath = manifestPath;
		hooks.onAfterManifestCanonicalize = () => {
			hookFired = true;
			const moved = join(intercomRoot, "package.json.containment-prev");
			renameSync(manifestPath, moved);
			writeFileSync(manifestPath, validManifest);
		};

		let calls = 0;
		await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			calls += 1;
			return makeDiscovery(skillFile, `call-${calls}`);
		});
		assert.equal(hooks.manifestReadAttempts, 0, "must refuse replaced canonical manifest before reading bytes");
		await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			calls += 1;
			return makeDiscovery(skillFile, `call-${calls}`);
		});

		assert.equal(hookFired, true, "expected containment-phase swap hook to fire");
		assert.equal(calls, 2, "manifest replaced during containment must not populate cache");
	});

	test("refuses caching without reading when the canonical manifest path becomes unavailable during containment", async () => {
		const { intercomRoot, manifestPath, skillFile, validManifest } = setupBuiltinRoot();
		writeFileSync(manifestPath, validManifest);
		const moved = join(intercomRoot, "package.json.containment-gone");

		let hookFired = false;
		hooks.targetManifestPath = manifestPath;
		hooks.onAfterManifestCanonicalize = () => {
			hookFired = true;
			renameSync(manifestPath, moved);
		};

		let calls = 0;
		await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			calls += 1;
			// Restore package.json before post-compute checks so only the pre-compute containment check sees it missing.
			if (calls === 1) renameSync(moved, manifestPath);
			return makeDiscovery(skillFile, `call-${calls}`);
		});
		assert.equal(hooks.manifestReadAttempts, 0, "must refuse unavailable canonical manifest before reading bytes");
		await getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			calls += 1;
			return makeDiscovery(skillFile, `call-${calls}`);
		});

		assert.equal(hookFired, true, "expected containment-phase removal hook to fire");
		assert.equal(calls, 2, "unavailable canonical manifest during containment must not populate cache");
	});
});
