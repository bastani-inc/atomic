import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME } from "../src/config.ts";
import { DefaultPackageManager, type ProgressEvent, type ResolvedResource } from "../src/core/package-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

function normalizeForMatch(value: string): string {
	return value.replace(/\\/g, "/");
}

function _pathEndsWith(actualPath: string, suffix: string): boolean {
	return normalizeForMatch(actualPath).endsWith(normalizeForMatch(suffix));
}

interface ParsedNpmSourceForTest {
	type: "npm";
	spec: string;
	name: string;
	version?: string;
	range?: string;
	pinned: boolean;
}

type ParsedSourceForTest = ParsedNpmSourceForTest | { type: "git" | "local" };

interface PackageManagerInternals {
	runCommand(command: string, args: string[], options?: { cwd?: string }): Promise<void>;
	runCommandSync(command: string, args: string[]): string;
	runCommandCapture(
		command: string,
		args: string[],
		options?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> },
	): Promise<string>;
	parseSource(source: string): ParsedSourceForTest;
	getLocalGitUpdateTarget(installedPath: string): Promise<{ ref: string; head: string; fetchArgs: string[] }>;
}

// Helper to check if a resource is enabled
const _isEnabled = (r: ResolvedResource, pathMatch: string, matchFn: "endsWith" | "includes" = "endsWith") => {
	const normalizedPath = normalizeForMatch(r.path);
	const normalizedMatch = normalizeForMatch(pathMatch);
	return matchFn === "endsWith"
		? normalizedPath.endsWith(normalizedMatch) && r.enabled
		: normalizedPath.includes(normalizedMatch) && r.enabled;
};

const _isDisabled = (r: ResolvedResource, pathMatch: string, matchFn: "endsWith" | "includes" = "endsWith") => {
	const normalizedPath = normalizeForMatch(r.path);
	const normalizedMatch = normalizeForMatch(pathMatch);
	return matchFn === "endsWith"
		? normalizedPath.endsWith(normalizedMatch) && !r.enabled
		: normalizedPath.includes(normalizedMatch) && !r.enabled;
};

describe("DefaultPackageManager", () => {
	let tempDir: string;
	let agentDir: string;
	let settingsManager: SettingsManager;
	let packageManager: DefaultPackageManager;
	let previousOfflineEnv: string | undefined;

	beforeEach(() => {
		previousOfflineEnv = process.env.ATOMIC_OFFLINE;
		delete process.env.ATOMIC_OFFLINE;
		tempDir = join(tmpdir(), `pm-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });

		settingsManager = SettingsManager.inMemory();
		packageManager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});
	});

	afterEach(() => {
		if (previousOfflineEnv === undefined) {
			delete process.env.ATOMIC_OFFLINE;
		} else {
			process.env.ATOMIC_OFFLINE = previousOfflineEnv;
		}
		vi.restoreAllMocks();
		const viWithUnstub = vi as typeof vi & { unstubAllGlobals?: () => void };
		viWithUnstub.unstubAllGlobals?.();
		rmSync(tempDir, { recursive: true, force: true });
	});

	describe("offline mode and network timeouts", () => {
		it("should update project npm packages using @latest when newer version is available", async () => {
			const installedPath = join(tempDir, CONFIG_DIR_NAME, "npm", "node_modules", "example");
			mkdirSync(installedPath, { recursive: true });
			writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
			settingsManager.setProjectPackages(["npm:example"]);

			const runCommandCaptureSpy = vi.spyOn(packageManager as any, "runCommandCapture").mockResolvedValue('"1.2.3"');
			const runCommandSpy = vi.spyOn(packageManager as any, "runCommand").mockResolvedValue(undefined);

			await packageManager.update("npm:example");

			expect(runCommandCaptureSpy).toHaveBeenCalledWith(
				"npm",
				["view", "example", "version", "--json"],
				expect.objectContaining({ cwd: tempDir, timeoutMs: expect.any(Number) }),
			);
			assert.deepEqual(runCommandSpy.mock.calls.at(-1), [
				"npm",
				[
					"install",
					"example@latest",
					"--prefix",
					realpathSync(join(tempDir, CONFIG_DIR_NAME, "npm")),
					"--legacy-peer-deps",
					"--no-audit",
					"--no-fund",
				],
				undefined,
			]);
		});

		it("should update npm range packages using the configured spec", async () => {
			const installedPath = join(tempDir, CONFIG_DIR_NAME, "npm", "node_modules", "example");
			mkdirSync(installedPath, { recursive: true });
			writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
			settingsManager.setProjectPackages(["npm:example@^1.0.0"]);

			const internals = packageManager as object as PackageManagerInternals;
			const runCommandCaptureSpy = vi.spyOn(internals, "runCommandCapture").mockResolvedValue('["1.0.0","1.2.0"]');
			const runCommandSpy = vi.spyOn(internals, "runCommand").mockImplementation(async () => {
				writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "1.2.0" }));
			});
			const events: ProgressEvent[] = [];
			packageManager.setProgressCallback((event) => events.push(event));

			await packageManager.update("npm:example");

			// The changed package is a separate result event, so each start still has exactly one complete (upstream #11707).
			assert.deepEqual(
				events.map((event) => [event.type, event.source, event.message]),
				[
					["start", "npm:example@^1.0.0", "Updating npm:example@^1.0.0..."],
					["complete", "npm:example@^1.0.0", undefined],
					["result", "npm:example@^1.0.0", "npm:example@^1.0.0 (project) 1.0.0 -> 1.2.0"],
				],
			);

			expect(runCommandCaptureSpy).toHaveBeenCalledWith(
				"npm",
				["view", "example@^1.0.0", "version", "--json"],
				expect.objectContaining({ cwd: tempDir, timeoutMs: expect.any(Number) }),
			);
			assert.deepEqual(runCommandSpy.mock.calls.at(-1), [
				"npm",
				[
					"install",
					"example@^1.0.0",
					"--prefix",
					realpathSync(join(tempDir, CONFIG_DIR_NAME, "npm")),
					"--legacy-peer-deps",
					"--no-audit",
					"--no-fund",
				],
				undefined,
			]);
		});

		it("reports the packages that changed even when another package update fails", async () => {
			const projectPath = join(tempDir, CONFIG_DIR_NAME, "npm", "node_modules", "example");
			mkdirSync(projectPath, { recursive: true });
			writeFileSync(join(projectPath, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
			const userPath = join(agentDir, "npm", "node_modules", "other");
			mkdirSync(userPath, { recursive: true });
			writeFileSync(join(userPath, "package.json"), JSON.stringify({ name: "other", version: "1.0.0" }));
			settingsManager.setProjectPackages(["npm:example"]);
			settingsManager.setPackages(["npm:other"]);

			const internals = packageManager as object as PackageManagerInternals;
			vi.spyOn(internals, "runCommandCapture").mockResolvedValue('"2.0.0"');
			vi.spyOn(internals, "runCommand").mockImplementation(async (_command, args) => {
				if (args.includes("other@latest")) throw new Error("npm install failed");
				writeFileSync(join(projectPath, "package.json"), JSON.stringify({ name: "example", version: "2.0.0" }));
			});
			const updated: string[] = [];
			packageManager.setProgressCallback((event) => {
				if (event.type === "result" && event.action === "update" && event.message) updated.push(event.message);
			});

			await assert.rejects(packageManager.update(), /npm install failed/);
			assert.deepEqual(updated, ["npm:example (project) 1.0.0 -> 2.0.0"]);
		});

		it("should update npm dist-tag packages using the configured tag spec", async () => {
			const installedPath = join(tempDir, CONFIG_DIR_NAME, "npm", "node_modules", "example");
			mkdirSync(installedPath, { recursive: true });
			writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
			settingsManager.setProjectPackages(["npm:example@beta"]);

			const internals = packageManager as object as PackageManagerInternals;
			const runCommandCaptureSpy = vi.spyOn(internals, "runCommandCapture").mockResolvedValue('"2.0.0"');
			const runCommandSpy = vi.spyOn(internals, "runCommand").mockResolvedValue(undefined);

			await packageManager.update("npm:example");

			expect(runCommandCaptureSpy).toHaveBeenCalledWith(
				"npm",
				["view", "example@beta", "version", "--json"],
				expect.objectContaining({ cwd: tempDir, timeoutMs: expect.any(Number) }),
			);
			assert.deepEqual(runCommandSpy.mock.calls.at(-1), [
				"npm",
				[
					"install",
					"example@beta",
					"--prefix",
					realpathSync(join(tempDir, CONFIG_DIR_NAME, "npm")),
					"--legacy-peer-deps",
					"--no-audit",
					"--no-fund",
				],
				undefined,
			]);
		});

		describe("Atomic release channel", () => {
			const npmRoot = () => realpathSync(join(tempDir, CONFIG_DIR_NAME, "npm"));
			const installArgs = (...specs: string[]) => [
				"npm",
				["install", ...specs, "--prefix", npmRoot(), "--legacy-peer-deps", "--no-audit", "--no-fund"],
				undefined,
			];
			const installPackage = (name: string, version: string) => {
				const installedPath = join(tempDir, CONFIG_DIR_NAME, "npm", "node_modules", ...name.split("/"));
				mkdirSync(installedPath, { recursive: true });
				writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name, version }));
			};
			const mockRegistry = () =>
				vi
					.spyOn(packageManager as object as PackageManagerInternals, "runCommandCapture")
					.mockImplementation(async (_command, args) => {
						if (args[1] === "example") return '"1.0.0"';
						if (args[2] === "versions") return '["0.0.0-placeholder.0","0.12.6","0.12.7-alpha.1","0.12.5"]';
						return '"0.12.6"';
					});

			it("moves Atomic's own packages to the newest prerelease with --prerelease", async () => {
				installPackage("@bastani/atomic-storage-postgres", "0.12.6");
				installPackage("example", "1.0.0");
				settingsManager.setProjectPackages(["npm:@bastani/atomic-storage-postgres", "npm:example"]);
				mockRegistry();
				const runCommandSpy = vi
					.spyOn(packageManager as object as PackageManagerInternals, "runCommand")
					.mockResolvedValue(undefined);

				await packageManager.update(undefined, { atomicRelease: { prerelease: true } });

				assert.deepEqual(runCommandSpy.mock.calls, [
					installArgs("@bastani/atomic-storage-postgres@0.12.7-alpha.1"),
				]);
			});

			it("installs the requested release of Atomic's own packages with --version", async () => {
				installPackage("@bastani/atomic-storage-postgres", "0.12.6");
				settingsManager.setProjectPackages(["npm:@bastani/atomic-storage-postgres"]);
				mockRegistry();
				const runCommandSpy = vi
					.spyOn(packageManager as object as PackageManagerInternals, "runCommand")
					.mockResolvedValue(undefined);

				await packageManager.update(undefined, { atomicRelease: { version: "0.12.5" } });

				assert.deepEqual(runCommandSpy.mock.calls, [installArgs("@bastani/atomic-storage-postgres@0.12.5")]);
			});

			it("keeps a configured tag on Atomic's own packages", async () => {
				installPackage("@bastani/atomic-storage-postgres", "0.12.6");
				settingsManager.setProjectPackages(["npm:@bastani/atomic-storage-postgres@next"]);
				mockRegistry();
				const runCommandSpy = vi
					.spyOn(packageManager as object as PackageManagerInternals, "runCommand")
					.mockResolvedValue(undefined);

				await packageManager.update(undefined, { atomicRelease: { prerelease: true } });

				assert.deepEqual(runCommandSpy.mock.calls, []);
			});
		});

		it("should skip npm range package update when installed version matches the satisfying target", async () => {
			const installedPath = join(tempDir, CONFIG_DIR_NAME, "npm", "node_modules", "example");
			mkdirSync(installedPath, { recursive: true });
			writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "1.3.1" }));
			settingsManager.setProjectPackages(["npm:example@^1.0.0"]);

			const internals = packageManager as object as PackageManagerInternals;
			const runCommandCaptureSpy = vi
				.spyOn(internals, "runCommandCapture")
				.mockResolvedValue('["1.0.0","1.3.1","1.0.2"]');
			const runCommandSpy = vi.spyOn(internals, "runCommand").mockResolvedValue(undefined);

			const updated: string[] = [];
			packageManager.setProgressCallback((event) => {
				if (event.type === "result" && event.action === "update" && event.message) updated.push(event.message);
			});
			await packageManager.update("npm:example");

			assert.deepEqual(updated, []);

			expect(runCommandCaptureSpy).toHaveBeenCalledWith(
				"npm",
				["view", "example@^1.0.0", "version", "--json"],
				expect.objectContaining({ cwd: tempDir, timeoutMs: expect.any(Number) }),
			);
			expect(runCommandSpy).not.toHaveBeenCalled();
		});

		it("should skip project npm update when installed version matches latest", async () => {
			const installedPath = join(tempDir, CONFIG_DIR_NAME, "npm", "node_modules", "example");
			mkdirSync(installedPath, { recursive: true });
			writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "1.2.3" }));
			settingsManager.setProjectPackages(["npm:example"]);

			const runCommandCaptureSpy = vi.spyOn(packageManager as any, "runCommandCapture").mockResolvedValue('"1.2.3"');
			const runCommandSpy = vi.spyOn(packageManager as any, "runCommand").mockResolvedValue(undefined);

			await packageManager.update("npm:example");

			expect(runCommandCaptureSpy).toHaveBeenCalledWith(
				"npm",
				["view", "example", "version", "--json"],
				expect.objectContaining({ cwd: tempDir, timeoutMs: expect.any(Number) }),
			);
			expect(runCommandSpy).not.toHaveBeenCalled();
		});

		it("should migrate legacy user npm installs into the managed npm root during update", async () => {
			const legacyRoot = join(tempDir, "legacy-global", "node_modules");
			const legacyPath = join(legacyRoot, "legacy-pkg");
			const managedPath = join(agentDir, "npm", "node_modules", "legacy-pkg");
			mkdirSync(legacyPath, { recursive: true });
			writeFileSync(join(legacyPath, "package.json"), JSON.stringify({ name: "legacy-pkg", version: "1.0.0" }));
			settingsManager.setPackages(["npm:legacy-pkg"]);

			vi.spyOn(packageManager as any, "getGlobalNpmRoot").mockReturnValue(legacyRoot);
			const runCommandCaptureSpy = vi.spyOn(packageManager as any, "runCommandCapture").mockResolvedValue('"1.0.0"');
			const runCommandSpy = vi
				.spyOn(packageManager as any, "runCommand")
				.mockImplementation(async (...callArgs: unknown[]) => {
					const [command, args] = callArgs as [string, string[]];
					assert.equal(command, "npm");
					assert.deepEqual(args, [
						"install",
						"legacy-pkg@latest",
						"--prefix",
						realpathSync(join(agentDir, "npm")),
						"--legacy-peer-deps",
						"--no-audit",
						"--no-fund",
					]);
					mkdirSync(managedPath, { recursive: true });
					writeFileSync(
						join(managedPath, "package.json"),
						JSON.stringify({ name: "legacy-pkg", version: "1.0.0" }),
					);
				});

			expect(packageManager.getInstalledPath("npm:legacy-pkg", "user")).toBe(legacyPath);

			await packageManager.update("npm:legacy-pkg");

			expect(runCommandCaptureSpy).not.toHaveBeenCalled();
			expect(runCommandSpy).toHaveBeenCalledTimes(1);
			expect(packageManager.getInstalledPath("npm:legacy-pkg", "user")).toBe(managedPath);
		});

		it("looks up the global npm root once while update checks of legacy installs run concurrently", async () => {
			const legacyRoot = join(tempDir, "legacy-global", "node_modules");
			const names = ["legacy-a", "legacy-b", "legacy-c"];
			for (const name of names) {
				mkdirSync(join(legacyRoot, name), { recursive: true });
				writeFileSync(join(legacyRoot, name, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
			}
			settingsManager.setPackages(names.map((name) => `npm:${name}`));
			const managerWithInternals = packageManager as object as PackageManagerInternals;
			const runCommandCaptureSpy = vi
				.spyOn(managerWithInternals, "runCommandCapture")
				.mockImplementation(async (_command, args) => {
					if (args[0] !== "root") return '"2.0.0"';
					await new Promise((resolve) => setTimeout(resolve, 100));
					return legacyRoot;
				});

			const updates = await packageManager.checkForAvailableUpdates();

			expect(updates.map((update) => update.source).sort()).toEqual(names.map((name) => `npm:${name}`));
			const rootLookups = runCommandCaptureSpy.mock.calls.filter(([, args]) => args[0] === "root");
			expect(rootLookups).toEqual([
				["npm", ["root", "-g"], expect.objectContaining({ timeoutMs: expect.any(Number) })],
			]);
		});

		it("should batch npm updates per scope and run git updates in parallel while skipping pinned npm and current packages", async () => {
			const userOldPath = join(agentDir, "npm", "node_modules", "user-old");
			const userCurrentPath = join(agentDir, "npm", "node_modules", "user-current");
			const userUnknownPath = join(agentDir, "npm", "node_modules", "user-unknown");
			const projectOldPath = join(tempDir, CONFIG_DIR_NAME, "npm", "node_modules", "project-old");
			const projectCurrentPath = join(tempDir, CONFIG_DIR_NAME, "npm", "node_modules", "project-current");
			const installPaths = [userOldPath, userCurrentPath, userUnknownPath, projectOldPath, projectCurrentPath];
			for (const installPath of installPaths) {
				mkdirSync(installPath, { recursive: true });
			}
			writeFileSync(join(userOldPath, "package.json"), JSON.stringify({ name: "user-old", version: "1.0.0" }));
			writeFileSync(
				join(userCurrentPath, "package.json"),
				JSON.stringify({ name: "user-current", version: "1.0.0" }),
			);
			writeFileSync(
				join(userUnknownPath, "package.json"),
				JSON.stringify({ name: "user-unknown", version: "1.0.0" }),
			);
			writeFileSync(join(projectOldPath, "package.json"), JSON.stringify({ name: "project-old", version: "1.0.0" }));
			writeFileSync(
				join(projectCurrentPath, "package.json"),
				JSON.stringify({ name: "project-current", version: "1.0.0" }),
			);

			settingsManager.setPackages([
				"npm:user-old",
				"npm:user-current",
				"npm:user-unknown",
				"npm:user-pinned@1.0.0",
				"git:github.com/example/user-repo-a",
				"git:github.com/example/user-repo-b",
				"git:github.com/example/user-repo-pinned@v1",
			]);
			settingsManager.setProjectPackages([
				"npm:project-old",
				"npm:project-current",
				"npm:project-missing",
				"git:github.com/example/project-repo-a",
			]);

			const runCommandCaptureSpy = vi
				.spyOn(packageManager as any, "runCommandCapture")
				.mockImplementation(async (...callArgs: unknown[]) => {
					const [_command, args] = callArgs as [string, string[]];
					if (args[0] !== "view") {
						throw new Error(`Unexpected runCommandCapture args: ${args.join(" ")}`);
					}
					switch (args[1]) {
						case "user-old":
						case "project-old":
							return '"2.0.0"';
						case "user-current":
						case "project-current":
							return '"1.0.0"';
						case "user-unknown":
							throw new Error("registry unavailable");
						default:
							throw new Error(`Unexpected package lookup: ${args[1]}`);
					}
				});

			// Each mock waits until as many calls of its kind have started as the update is meant to run at once, so the
			// test sees them overlap however slowly each one starts. An update that ran them one at a time would leave the
			// first one waiting, and the test would time out instead of passing.
			const startedTogether = (count: number) => {
				let started = 0;
				let release!: () => void;
				const all = new Promise<void>((resolve) => {
					release = resolve;
				});
				return () => {
					started += 1;
					if (started === count) release();
					return all;
				};
			};
			const npmBatchStarted = startedTogether(2);
			let activeNpmUpdates = 0;
			let maxConcurrentNpmUpdates = 0;
			const runCommandSpy = vi
				.spyOn(packageManager as any, "runCommand")
				.mockImplementation(async (...callArgs: unknown[]) => {
					const [command, args] = callArgs as [string, string[]];
					if (command !== "npm") {
						throw new Error(`Unexpected runCommand call: ${command} ${args.join(" ")}`);
					}
					activeNpmUpdates += 1;
					maxConcurrentNpmUpdates = Math.max(maxConcurrentNpmUpdates, activeNpmUpdates);
					await npmBatchStarted();
					activeNpmUpdates -= 1;
				});

			const gitUpdateStarted = startedTogether(2);
			let activeGitUpdates = 0;
			let maxConcurrentGitUpdates = 0;
			const updateGitSpy = vi.spyOn(packageManager as any, "updateGit").mockImplementation(async () => {
				activeGitUpdates += 1;
				maxConcurrentGitUpdates = Math.max(maxConcurrentGitUpdates, activeGitUpdates);
				await gitUpdateStarted();
				activeGitUpdates -= 1;
			});

			await packageManager.update();

			expect(runCommandCaptureSpy).toHaveBeenCalledTimes(5);
			expect(runCommandSpy).toHaveBeenCalledTimes(2);
			// Each scope's batch holds its own install lock, so the two batches run at once in either order.
			const npmCalls = [...runCommandSpy.mock.calls].sort((left, right) =>
				String((left[1] as string[])[1]).localeCompare(String((right[1] as string[])[1])),
			);
			assert.deepEqual(npmCalls[1], [
				"npm",
				[
					"install",
					"user-old@latest",
					"user-unknown@latest",
					"--prefix",
					realpathSync(join(agentDir, "npm")),
					"--legacy-peer-deps",
					"--no-audit",
					"--no-fund",
				],
				undefined,
			]);
			assert.deepEqual(npmCalls[0], [
				"npm",
				[
					"install",
					"project-old@latest",
					"project-missing@latest",
					"--prefix",
					realpathSync(join(tempDir, CONFIG_DIR_NAME, "npm")),
					"--legacy-peer-deps",
					"--no-audit",
					"--no-fund",
				],
				undefined,
			]);
			expect(updateGitSpy).toHaveBeenCalledTimes(4);
			expect(maxConcurrentNpmUpdates).toBeGreaterThan(1);
			expect(maxConcurrentGitUpdates).toBeGreaterThan(1);
		});

		// Upstream #11571: npm can install a stale version after a publish without an error.
		it("should warn when an npm update leaves the installed version unchanged", async () => {
			const stalePath = join(agentDir, "npm", "node_modules", "stale-pkg");
			const freshPath = join(agentDir, "npm", "node_modules", "fresh-pkg");
			mkdirSync(stalePath, { recursive: true });
			mkdirSync(freshPath, { recursive: true });
			writeFileSync(join(stalePath, "package.json"), JSON.stringify({ name: "stale-pkg", version: "1.0.0" }));
			writeFileSync(join(freshPath, "package.json"), JSON.stringify({ name: "fresh-pkg", version: "1.0.0" }));
			settingsManager.setPackages(["npm:stale-pkg", "npm:fresh-pkg"]);

			vi.spyOn(packageManager as any, "runCommandCapture").mockResolvedValue('"1.0.1"');
			vi.spyOn(packageManager as any, "runCommand").mockImplementation(async () => {
				// Simulate npm resolving stale metadata for stale-pkg only.
				writeFileSync(join(freshPath, "package.json"), JSON.stringify({ name: "fresh-pkg", version: "1.0.1" }));
			});

			const events: Array<{ type: string; source: string; message?: string }> = [];
			packageManager.setProgressCallback((event) => events.push(event));

			await packageManager.update();

			const warnings = events.filter((event) => event.type === "progress");
			assert.equal(warnings.length, 1);
			assert.equal(warnings[0].source, "npm:stale-pkg");
			assert.ok(warnings[0].message?.includes("is still 1.0.0"));
			assert.ok(warnings[0].message?.includes("1.0.1"));
		});

		it("should suggest npm source prefixes for update lookups", async () => {
			settingsManager.setProjectPackages(["npm:example"]);

			await expect(packageManager.update("example")).rejects.toThrow(
				"No matching package found for example. Did you mean npm:example?",
			);
		});

		it("should suggest git source prefixes for update lookups", async () => {
			settingsManager.setProjectPackages(["git:github.com/example/repo"]);

			await expect(packageManager.update("github.com/example/repo")).rejects.toThrow(
				"No matching package found for github.com/example/repo. Did you mean git:github.com/example/repo?",
			);
		});
	});
});
