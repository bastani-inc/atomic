import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { getFixtureModel } from "../../../test/helpers/catalog-model-fixtures.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { getBuiltinPackagePaths } from "../src/core/builtin-packages.ts";
import {
	canonicalizeBuiltinOrPathAsync,
	clearBuiltinResourceCache,
	getOrLoadBuiltinDiscovery,
	getOrLoadBuiltinSkillPath,
} from "../src/core/builtin-resource-cache.ts";
import { clearExtensionCache } from "../src/core/extensions/loader.ts";
import type { ExtensionFactory } from "../src/core/extensions/types.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import {
	DefaultResourceLoader,
	dedicatedSessionLoader,
	disposeDedicatedSessionLoader,
} from "../src/core/resource-loader-core.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { sessionLifecycleCreation, sessionLifecycleScopes } from "../src/core/session-lifecycle-scope.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { loadSkillsAsync } from "../src/core/skills-async.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
	clearExtensionCache();
});

function makeTempDirs() {
	const root = mkdtempSync(join(tmpdir(), "atomic-dedicated-loader-"));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return { root, cwd, agentDir };
}

async function makeModelRuntime(agentDir: string) {
	return ModelRuntime.create({
		credentials: AuthStorage.inMemory({ anthropic: { type: "api_key", key: "test-key" } }),
		modelsPath: join(agentDir, "models.json"),
		allowModelNetwork: false,
	});
}

function makeDedicatedOptions(
	options: ConstructorParameters<typeof DefaultResourceLoader>[0],
): ConstructorParameters<typeof DefaultResourceLoader>[0] {
	const dedicated = { ...options };
	Object.defineProperty(dedicated, dedicatedSessionLoader, {
		value: true,
		enumerable: false,
		configurable: true,
	});
	return dedicated;
}

function disposeDedicated(loader: DefaultResourceLoader): Promise<void> {
	const fn = (loader as unknown as { [disposeDedicatedSessionLoader]?: () => Promise<void> })[
		disposeDedicatedSessionLoader
	];
	assert.equal(typeof fn, "function");
	return fn!();
}

function snapshotBoundSet(result: Awaited<ReturnType<typeof createAgentSession>>) {
	const { session, extensionsResult } = result;
	const runner = session.extensionRunner;
	assert.ok(runner, "expected extension runner");
	const loader = session.resourceLoader;
	const skills = loader.getSkills();
	const prompts = loader.getPrompts();
	const themes = loader.getThemes();
	const catalog = loader.getSkillCatalog?.();
	return {
		extensionPaths: extensionsResult.extensions.map((ext) => ext.resolvedPath),
		registeredTools: runner
			.getAllRegisteredTools()
			.map((tool) => tool.definition.name)
			.sort(),
		activeTools: session.getActiveToolNames().slice().sort(),
		commands: runner
			.getRegisteredCommands()
			.map((cmd) => cmd.name)
			.sort(),
		shortcuts: [...runner.getShortcuts({}).keys()].sort(),
		flags: [...runner.getFlags().keys()].sort(),
		skills: skills.skills.map((skill) => ({
			name: skill.name,
			filePath: skill.filePath,
			description: skill.description,
			scope: skill.sourceInfo.scope,
			origin: skill.sourceInfo.origin,
			configurationOrigin: skill.sourceInfo.configurationOrigin,
		})),
		catalogCommands: catalog?.commands.map((cmd) => ({ name: cmd.name, candidateId: cmd.candidateId })) ?? [],
		prompts: prompts.prompts.map((prompt) => ({ name: prompt.name, filePath: prompt.filePath })),
		themes: themes.themes.map((theme) => ({ name: theme.name, sourcePath: theme.sourcePath })),
		systemPrompt: session.systemPrompt,
	};
}

describe("dedicated session resource loader reuse and bundled asset cache", () => {
	it("produces an identical bound set for adopted vs cloned sessions with default and custom builtins", async () => {
		const { cwd, agentDir } = makeTempDirs();
		const model = getFixtureModel("anthropic", "claude-sonnet-4-5")!;
		const modelRuntime = await makeModelRuntime(agentDir);

		for (const builtins of [undefined, { mcp: false, "web-access": false, intercom: false } as const]) {
			const disabledBuiltinExtensions = builtins
				? Object.entries(builtins)
						.filter(([, enabled]) => enabled === false)
						.map(([name]) => name)
				: undefined;
			const baseOptions: ConstructorParameters<typeof DefaultResourceLoader>[0] = {
				cwd,
				agentDir,
				settingsManager: SettingsManager.inMemory(),
				builtinPackagePaths: getBuiltinPackagePaths(builtins),
				...(disabledBuiltinExtensions ? { disabledBuiltinExtensions } : {}),
			};

			const dedicatedLoader = new DefaultResourceLoader(makeDedicatedOptions(baseOptions));
			await dedicatedLoader.reload({ useLoadedSettings: true });
			const adoptedResult = await createAgentSession({
				cwd,
				agentDir,
				model,
				modelRuntime,
				settingsManager: SettingsManager.inMemory(),
				sessionManager: SessionManager.inMemory(cwd),
				resourceLoader: dedicatedLoader,
				builtins: builtins ?? { intercom: false },
			});
			cleanups.push(() => adoptedResult.session.dispose());
			await adoptedResult.session.bindExtensions({});

			const borrowedLoader = new DefaultResourceLoader(baseOptions);
			await borrowedLoader.reload({ useLoadedSettings: true });
			const clonedResult = await createAgentSession({
				cwd,
				agentDir,
				model,
				modelRuntime,
				settingsManager: SettingsManager.inMemory(),
				sessionManager: SessionManager.inMemory(cwd),
				resourceLoader: borrowedLoader,
				builtins: builtins ?? { intercom: false },
			});
			cleanups.push(() => clonedResult.session.dispose());
			await clonedResult.session.bindExtensions({});

			const adoptedSnap = snapshotBoundSet(adoptedResult);
			const clonedSnap = snapshotBoundSet(clonedResult);
			assert.deepEqual(adoptedSnap, clonedSnap);

			if (builtins?.mcp === false) {
				assert.ok(
					!adoptedSnap.extensionPaths.some((p) => p.replaceAll("\\", "/").includes("/mcp/")),
					"disabled mcp builtin must not be bound",
				);
			}
			if (builtins?.["web-access"] === false) {
				assert.ok(
					!adoptedSnap.extensionPaths.some((p) => p.replaceAll("\\", "/").includes("/web-access/")),
					"disabled web-access builtin must not be bound",
				);
			}
		}
	}, 60_000);

	it("runs each extension factory once, skips redundant reload/clone, and invokes session_start hooks once in order", async () => {
		const { cwd, agentDir } = makeTempDirs();
		const model = getFixtureModel("anthropic", "claude-sonnet-4-5")!;
		const modelRuntime = await makeModelRuntime(agentDir);

		const factoryRuns: string[] = [];
		const startEvents: string[] = [];
		const makeRecorder =
			(name: string): ExtensionFactory =>
			(atomic) => {
				factoryRuns.push(name);
				atomic.on("session_start", () => {
					startEvents.push(name);
				});
			};

		const reloadSpy = vi.spyOn(DefaultResourceLoader.prototype, "reload");
		const loader = new DefaultResourceLoader(
			makeDedicatedOptions({
				cwd,
				agentDir,
				settingsManager: SettingsManager.inMemory(),
				builtinPackagePaths: getBuiltinPackagePaths({ intercom: false }),
				disabledBuiltinExtensions: ["intercom"],
				extensionFactories: [makeRecorder("first"), makeRecorder("second")],
			}),
		);
		await loader.reload({ useLoadedSettings: true });
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model,
			modelRuntime,
			settingsManager: SettingsManager.inMemory(),
			sessionManager: SessionManager.inMemory(cwd),
			resourceLoader: loader,
			builtins: { intercom: false },
		});
		cleanups.push(() => session.dispose());
		await session.bindExtensions({});

		assert.deepEqual(factoryRuns, ["first", "second"]);
		assert.deepEqual(startEvents, ["first", "second"]);
		assert.equal(reloadSpy.mock.calls.length, 1);
	}, 60_000);

	it("gives a dedicated loader a fresh private scope even when constructed inside a parent creation scope", async () => {
		const { cwd, agentDir } = makeTempDirs();
		const model = getFixtureModel("anthropic", "claude-sonnet-4-5")!;
		const modelRuntime = await makeModelRuntime(agentDir);

		const parentScope = { role: "parent" };
		const loader = sessionLifecycleCreation.run(
			{ scope: parentScope, claimed: true },
			() =>
				new DefaultResourceLoader(
					makeDedicatedOptions({
						cwd,
						agentDir,
						settingsManager: SettingsManager.inMemory(),
						builtinPackagePaths: [],
						noBuiltinExtensions: true,
						noSkills: true,
						noPromptTemplates: true,
						noThemes: true,
						noContextFiles: true,
					}),
				),
		);
		await loader.reload({ useLoadedSettings: true });
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model,
			modelRuntime,
			settingsManager: SettingsManager.inMemory(),
			sessionManager: SessionManager.inMemory(cwd),
			resourceLoader: loader,
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		});
		cleanups.push(() => session.dispose());

		const childScope = sessionLifecycleScopes.get(session);
		assert.ok(childScope !== undefined);
		assert.notEqual(childScope, parentScope);
		assert.equal(childScope, sessionLifecycleScopes.get(loader));
	});

	it("adopts at most once under concurrent createAgentSession calls and clones for the second session", async () => {
		const { cwd, agentDir } = makeTempDirs();
		const model = getFixtureModel("anthropic", "claude-sonnet-4-5")!;
		const modelRuntime = await makeModelRuntime(agentDir);

		let factoryCount = 0;
		const factory: ExtensionFactory = (atomic) => {
			const instanceId = ++factoryCount;
			atomic.registerCommand(`probe-${instanceId}`, {
				description: "probe",
				handler: async () => {},
			});
		};

		const loader = new DefaultResourceLoader(
			makeDedicatedOptions({
				cwd,
				agentDir,
				settingsManager: SettingsManager.inMemory(),
				builtinPackagePaths: [],
				noBuiltinExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionFactories: [factory],
			}),
		);
		await loader.reload({ useLoadedSettings: true });
		assert.equal(factoryCount, 1);

		const [first, second] = await Promise.all([
			createAgentSession({
				cwd,
				agentDir,
				model,
				modelRuntime,
				settingsManager: SettingsManager.inMemory(),
				sessionManager: SessionManager.inMemory(cwd),
				resourceLoader: loader,
				builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			}),
			createAgentSession({
				cwd,
				agentDir,
				model,
				modelRuntime,
				settingsManager: SettingsManager.inMemory(),
				sessionManager: SessionManager.inMemory(cwd),
				resourceLoader: loader,
				builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			}),
		]);
		cleanups.push(
			() => first.session.dispose(),
			() => second.session.dispose(),
		);

		assert.equal(factoryCount, 2);
		assert.notEqual(sessionLifecycleScopes.get(first.session), sessionLifecycleScopes.get(second.session));
		assert.notEqual(first.extensionsResult.runtime, second.extensionsResult.runtime);
	});

	it("rolls back adopted factories once when session creation fails after adoption", async () => {
		const { cwd, agentDir } = makeTempDirs();
		let shutdownCount = 0;
		const factory: ExtensionFactory = (atomic) => {
			atomic.on("session_shutdown", () => {
				shutdownCount += 1;
			});
		};

		const loader = new DefaultResourceLoader(
			makeDedicatedOptions({
				cwd,
				agentDir,
				settingsManager: SettingsManager.inMemory(),
				builtinPackagePaths: [],
				noBuiltinExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionFactories: [factory],
			}),
		);
		await loader.reload({ useLoadedSettings: true });

		const aborted = AbortSignal.abort(new Error("start cancelled"));
		await assert.rejects(
			() =>
				createAgentSession({
					cwd,
					agentDir,
					settingsManager: SettingsManager.inMemory(),
					sessionManager: SessionManager.inMemory(cwd),
					resourceLoader: loader,
					resourceAdmissionSignal: aborted,
					resourceAdmission: {
						acquire: async () => {
							throw new Error("admission denied");
						},
					},
					builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
				}),
			/admission denied/,
		);
		assert.equal(shutdownCount, 1);
	});

	it("disposes acquired factories once when runner aborts after reload or while reload is in flight", async () => {
		const { cwd, agentDir } = makeTempDirs();
		const model = getFixtureModel("anthropic", "claude-sonnet-4-5")!;
		const modelRuntime = await makeModelRuntime(agentDir);

		// Case 1: disposed after reload, before adoption -> shuts down once, subsequent createAgentSession clones.
		let afterShutdowns = 0;
		let afterRuns = 0;
		const afterLoader = new DefaultResourceLoader(
			makeDedicatedOptions({
				cwd,
				agentDir,
				settingsManager: SettingsManager.inMemory(),
				builtinPackagePaths: [],
				noBuiltinExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionFactories: [
					(atomic) => {
						afterRuns += 1;
						atomic.on("session_shutdown", () => {
							afterShutdowns += 1;
						});
					},
				],
			}),
		);
		await afterLoader.reload({ useLoadedSettings: true });
		await disposeDedicated(afterLoader);
		await disposeDedicated(afterLoader);
		assert.equal(afterShutdowns, 1);
		assert.equal(afterRuns, 1);

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model,
			modelRuntime,
			settingsManager: SettingsManager.inMemory(),
			sessionManager: SessionManager.inMemory(cwd),
			resourceLoader: afterLoader,
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		});
		cleanups.push(() => session.dispose());
		assert.equal(afterRuns, 2);

		// Case 2: disposed while reload is in flight -> rolls back once when reload settles and cannot be adopted.
		const factoryEntered = Promise.withResolvers<void>();
		const allowFactoryFinish = Promise.withResolvers<void>();
		let inflightShutdowns = 0;
		let inflightRuns = 0;
		const inflightLoader = new DefaultResourceLoader(
			makeDedicatedOptions({
				cwd,
				agentDir,
				settingsManager: SettingsManager.inMemory(),
				builtinPackagePaths: [],
				noBuiltinExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionFactories: [
					async (atomic) => {
						inflightRuns += 1;
						atomic.on("session_shutdown", () => {
							inflightShutdowns += 1;
						});
						if (inflightRuns === 1) {
							factoryEntered.resolve();
							await allowFactoryFinish.promise;
						}
					},
				],
			}),
		);
		const reloadPromise = inflightLoader.reload({ useLoadedSettings: true });
		await factoryEntered.promise;
		const disposePromise = disposeDedicated(inflightLoader);
		allowFactoryFinish.resolve();
		await Promise.all([reloadPromise, disposePromise]);
		assert.equal(inflightShutdowns, 1);

		const { session: second } = await createAgentSession({
			cwd,
			agentDir,
			model,
			modelRuntime,
			settingsManager: SettingsManager.inMemory(),
			sessionManager: SessionManager.inMemory(cwd),
			resourceLoader: inflightLoader,
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		});
		cleanups.push(() => second.dispose());
		assert.equal(inflightRuns, 2);
	});

	it("caches shipped builtin discovery across reloads, never caches user/project skills, and clears on clearExtensionCache", async () => {
		const { cwd, agentDir } = makeTempDirs();
		clearExtensionCache();
		const resolveSourcesSpy = vi.spyOn(DefaultPackageManager.prototype, "resolveExtensionSources");

		const first = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			builtinPackagePaths: getBuiltinPackagePaths({ intercom: false }),
			disabledBuiltinExtensions: ["intercom"],
		});
		await first.reload({ useLoadedSettings: true });
		const callsAfterFirst = resolveSourcesSpy.mock.calls.length;
		assert.equal(callsAfterFirst, 1);

		// Mutating returned skill objects must not corrupt cached entries.
		const firstBundledSkill = first.getSkills().skills[0];
		assert.ok(firstBundledSkill, "expected at least one bundled skill");
		const originalName = firstBundledSkill.name;
		(firstBundledSkill as { name: string }).name = "mutated-skill-name";

		// Write a brand-new user skill and project skill after the first reload.
		const userSkillDir = join(agentDir, "skills", "fresh-user-skill");
		const projectSkillDir = join(cwd, ".atomic", "skills", "fresh-project-skill");
		mkdirSync(userSkillDir, { recursive: true });
		mkdirSync(projectSkillDir, { recursive: true });
		writeFileSync(
			join(userSkillDir, "SKILL.md"),
			"---\nname: fresh-user-skill\ndescription: Added after first child started\n---\nbody\n",
		);
		writeFileSync(
			join(projectSkillDir, "SKILL.md"),
			"---\nname: fresh-project-skill\ndescription: Added in project after first child started\n---\nbody\n",
		);

		const settingsWithTrust = SettingsManager.inMemory();
		settingsWithTrust.setProjectTrusted(true);
		const second = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: settingsWithTrust,
			builtinPackagePaths: getBuiltinPackagePaths({ intercom: false }),
			disabledBuiltinExtensions: ["intercom"],
		});
		await second.reload({ useLoadedSettings: true });

		// Builtin package discovery hit the cache (no second resolveExtensionSources call).
		assert.equal(resolveSourcesSpy.mock.calls.length, callsAfterFirst);
		const secondSkillNames = second.getSkills().skills.map((skill) => skill.name);
		assert.ok(secondSkillNames.includes(originalName), "cached bundled skill must return unmutated clone");
		assert.ok(!secondSkillNames.includes("mutated-skill-name"));
		assert.ok(secondSkillNames.includes("fresh-user-skill"), "new user skill must be visible without cache clear");
		assert.ok(
			secondSkillNames.includes("fresh-project-skill"),
			"new project skill must be visible without cache clear",
		);

		// Clearing the extension cache invalidates the bundled discovery cache too.
		clearExtensionCache();
		const third = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			builtinPackagePaths: getBuiltinPackagePaths({ intercom: false }),
			disabledBuiltinExtensions: ["intercom"],
		});
		await third.reload({ useLoadedSettings: true });
		assert.equal(resolveSourcesSpy.mock.calls.length, callsAfterFirst + 1);
	}, 60_000);

	it("does not claim coversLoadedBuiltins after reload({ deferExtensions: true })", async () => {
		const { cwd, agentDir } = makeTempDirs();
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			builtinPackagePaths: getBuiltinPackagePaths({ intercom: false }),
			disabledBuiltinExtensions: ["intercom"],
		});
		await loader.reload({ deferExtensions: true });
		assert.equal(loader.coversLoadedBuiltins({ intercom: false }), false);
	});

	it("never process-caches linked project or user skills that resolve outside shipped builtin roots", async () => {
		const { root, cwd, agentDir } = makeTempDirs();
		const pkgDir = join(root, "override-pkg");
		const intercomRoot = join(pkgDir, "dist", "builtin", "intercom");
		const builtinSkillsDir = join(intercomRoot, "skills");
		const projectDirSkill = join(cwd, "linked-project-skill-dir");
		const projectFileSkillDir = join(cwd, "linked-project-file-skill");
		mkdirSync(builtinSkillsDir, { recursive: true });
		mkdirSync(projectDirSkill, { recursive: true });
		mkdirSync(projectFileSkillDir, { recursive: true });
		writeFileSync(
			join(intercomRoot, "package.json"),
			JSON.stringify({ name: "@bastani/intercom", atomic: { skills: ["./skills"] } }),
		);
		writeFileSync(join(intercomRoot, "index.bundle.mjs"), "export default () => {};\n");
		const dirSkillFile = join(projectDirSkill, "SKILL.md");
		writeFileSync(dirSkillFile, "---\nname: linked-dir-skill\ndescription: v1-dir\n---\nbody\n");
		const fileSkillTarget = join(projectFileSkillDir, "SKILL.md");
		writeFileSync(fileSkillTarget, "---\nname: linked-file-skill\ndescription: v1-file\n---\nbody\n");

		// Link a project directory inside the builtin package's skills dir (junction on Windows, dir symlink on POSIX).
		symlinkSync(
			projectDirSkill,
			join(builtinSkillsDir, "linked-dir-skill"),
			process.platform === "win32" ? "junction" : "dir",
		);
		let fileSymlinkCreated = false;
		const linkedFileDir = join(builtinSkillsDir, "linked-file-skill");
		mkdirSync(linkedFileDir, { recursive: true });
		try {
			symlinkSync(fileSkillTarget, join(linkedFileDir, "SKILL.md"), "file");
			fileSymlinkCreated = true;
		} catch (error) {
			if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
		}

		const prevAtomicPackageDir = process.env.ATOMIC_PACKAGE_DIR;
		const prevPiPackageDir = process.env.PI_PACKAGE_DIR;
		process.env.ATOMIC_PACKAGE_DIR = pkgDir;
		delete process.env.PI_PACKAGE_DIR;
		cleanups.push(() => {
			if (prevAtomicPackageDir === undefined) delete process.env.ATOMIC_PACKAGE_DIR;
			else process.env.ATOMIC_PACKAGE_DIR = prevAtomicPackageDir;
			if (prevPiPackageDir === undefined) delete process.env.PI_PACKAGE_DIR;
			else process.env.PI_PACKAGE_DIR = prevPiPackageDir;
		});

		const linkedDirAlias = join(builtinSkillsDir, "linked-dir-skill");
		const linkedFileAlias = join(linkedFileDir, "SKILL.md");

		clearExtensionCache();
		const first = await loadSkillsAsync({
			cwd,
			agentDir,
			skillPaths: [builtinSkillsDir],
			includeDefaults: false,
		});
		const firstAlias = await loadSkillsAsync({
			cwd,
			agentDir,
			skillPaths: fileSymlinkCreated ? [linkedDirAlias, linkedFileAlias] : [linkedDirAlias],
			includeDefaults: false,
		});
		assert.equal(first.skills.find((s) => s.name === "linked-dir-skill")?.description, "v1-dir");
		assert.equal(firstAlias.skills.find((s) => s.name === "linked-dir-skill")?.description, "v1-dir");
		if (fileSymlinkCreated) {
			assert.equal(first.skills.find((s) => s.name === "linked-file-skill")?.description, "v1-file");
			assert.equal(firstAlias.skills.find((s) => s.name === "linked-file-skill")?.description, "v1-file");
		}
		assert.equal(
			await canonicalizeBuiltinOrPathAsync(linkedDirAlias),
			await canonicalizeBuiltinOrPathAsync(projectDirSkill),
		);

		// Edit the external project targets without clearing the extension cache.
		writeFileSync(dirSkillFile, "---\nname: linked-dir-skill\ndescription: v2-dir\n---\nbody\n");
		writeFileSync(fileSkillTarget, "---\nname: linked-file-skill\ndescription: v2-file\n---\nbody\n");

		const second = await loadSkillsAsync({
			cwd,
			agentDir,
			skillPaths: [builtinSkillsDir],
			includeDefaults: false,
		});
		const secondAlias = await loadSkillsAsync({
			cwd,
			agentDir,
			skillPaths: fileSymlinkCreated ? [linkedDirAlias, linkedFileAlias] : [linkedDirAlias],
			includeDefaults: false,
		});
		assert.equal(
			second.skills.find((s) => s.name === "linked-dir-skill")?.description,
			"v2-dir",
			"symlinked external skill directory must not be served from stale builtin cache",
		);
		assert.equal(
			secondAlias.skills.find((s) => s.name === "linked-dir-skill")?.description,
			"v2-dir",
			"direct load of symlinked external skill directory must not be served from stale builtin cache",
		);
		if (fileSymlinkCreated) {
			assert.equal(
				second.skills.find((s) => s.name === "linked-file-skill")?.description,
				"v2-file",
				"symlinked external SKILL.md must not be served from stale builtin cache",
			);
			assert.equal(
				secondAlias.skills.find((s) => s.name === "linked-file-skill")?.description,
				"v2-file",
				"direct load of symlinked external SKILL.md must not be served from stale builtin cache",
			);
		}
	});

	it("never caches discovery choices read from a symlinked external package.json manifest", async () => {
		const { root, cwd, agentDir } = makeTempDirs();
		const pkgDir = join(root, "override-manifest-pkg");
		const intercomRoot = join(pkgDir, "dist", "builtin", "intercom");
		const skillOneDir = join(intercomRoot, "skills", "s1");
		const skillTwoDir = join(intercomRoot, "skills", "s2");
		mkdirSync(skillOneDir, { recursive: true });
		mkdirSync(skillTwoDir, { recursive: true });
		writeFileSync(join(intercomRoot, "index.bundle.mjs"), "export default () => {};\n");
		writeFileSync(join(skillOneDir, "SKILL.md"), "---\nname: s1\ndescription: skill one\n---\nbody\n");
		writeFileSync(join(skillTwoDir, "SKILL.md"), "---\nname: s2\ndescription: skill two\n---\nbody\n");

		const externalManifest = join(cwd, "external-manifest.json");
		writeFileSync(
			externalManifest,
			JSON.stringify({ name: "@bastani/intercom", atomic: { skills: ["./skills/s1"] } }),
		);
		let manifestLinked = false;
		try {
			symlinkSync(externalManifest, join(intercomRoot, "package.json"), "file");
			manifestLinked = true;
		} catch (error) {
			if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
		}
		if (!manifestLinked) return;

		const prevAtomicPackageDir = process.env.ATOMIC_PACKAGE_DIR;
		const prevPiPackageDir = process.env.PI_PACKAGE_DIR;
		process.env.ATOMIC_PACKAGE_DIR = pkgDir;
		delete process.env.PI_PACKAGE_DIR;
		cleanups.push(() => {
			if (prevAtomicPackageDir === undefined) delete process.env.ATOMIC_PACKAGE_DIR;
			else process.env.ATOMIC_PACKAGE_DIR = prevAtomicPackageDir;
			if (prevPiPackageDir === undefined) delete process.env.PI_PACKAGE_DIR;
			else process.env.PI_PACKAGE_DIR = prevPiPackageDir;
		});

		clearExtensionCache();
		const firstLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			builtinPackagePaths: [intercomRoot],
			noExtensions: true,
			noBuiltinExtensions: true,
		});
		await firstLoader.reload({ useLoadedSettings: true });
		assert.deepEqual(
			firstLoader.getSkills().skills.map((s) => s.name),
			["s1"],
		);

		// Update the external manifest to include s2 without clearing the cache.
		writeFileSync(
			externalManifest,
			JSON.stringify({ name: "@bastani/intercom", atomic: { skills: ["./skills/s1", "./skills/s2"] } }),
		);
		const secondLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			builtinPackagePaths: [intercomRoot],
			noExtensions: true,
			noBuiltinExtensions: true,
		});
		await secondLoader.reload({ useLoadedSettings: true });
		assert.deepEqual(
			secondLoader
				.getSkills()
				.skills.map((s) => s.name)
				.sort(),
			["s1", "s2"],
			"discovery must not cache choices from a linked external package.json manifest",
		);

		// Overlapping loads against a linked external manifest must each run independently rather than sharing
		// an unverified in-flight discovery result.
		clearExtensionCache();
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const makeDiscovery = (tag: string) => ({
			extensions: [],
			skills: [
				{
					path: join(skillOneDir, "SKILL.md"),
					enabled: true,
					metadata: { source: tag, scope: "temporary" as const, origin: "package" as const },
				},
			],
			prompts: [],
			themes: [],
			legacyWorkflowFiles: [],
			agents: [],
			mcpServers: [],
		});
		const overlappingFirst = getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			firstStarted.resolve();
			await releaseFirst.promise;
			return makeDiscovery("first-call");
		});
		await firstStarted.promise;
		let secondComputeCalls = 0;
		const overlappingSecond = getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			secondComputeCalls += 1;
			return makeDiscovery("second-call");
		});
		const secondResult = await overlappingSecond;
		assert.equal(secondComputeCalls, 1, "overlapping caller must run its own discovery for uncontained manifest");
		assert.equal(secondResult.skills[0]?.metadata.source, "second-call");
		releaseFirst.resolve();
		const firstResult = await overlappingFirst;
		assert.equal(firstResult.skills[0]?.metadata.source, "first-call");
	});

	it("does not allow pre-clear in-flight builtin cache reads to overwrite a cleared cache", async () => {
		const { root } = makeTempDirs();
		const pkgDir = join(root, "override-gen-pkg");
		const intercomRoot = join(pkgDir, "dist", "builtin", "intercom");
		const skillDir = join(intercomRoot, "skills", "sample");
		mkdirSync(skillDir, { recursive: true });
		const skillFile = join(skillDir, "SKILL.md");
		writeFileSync(
			join(intercomRoot, "package.json"),
			JSON.stringify({ name: "@bastani/intercom", atomic: { skills: ["./skills"] } }),
		);
		writeFileSync(join(intercomRoot, "index.bundle.mjs"), "export default () => {};\n");
		writeFileSync(skillFile, "---\nname: sample\ndescription: v1\n---\nbody\n");

		const prevAtomicPackageDir = process.env.ATOMIC_PACKAGE_DIR;
		const prevPiPackageDir = process.env.PI_PACKAGE_DIR;
		process.env.ATOMIC_PACKAGE_DIR = pkgDir;
		delete process.env.PI_PACKAGE_DIR;
		cleanups.push(() => {
			if (prevAtomicPackageDir === undefined) delete process.env.ATOMIC_PACKAGE_DIR;
			else process.env.ATOMIC_PACKAGE_DIR = prevAtomicPackageDir;
			if (prevPiPackageDir === undefined) delete process.env.PI_PACKAGE_DIR;
			else process.env.PI_PACKAGE_DIR = prevPiPackageDir;
		});

		clearBuiltinResourceCache();
		const releaseOldSkill = Promise.withResolvers<void>();
		const makeSkillResult = (description: string) => {
			const skill = {
				name: "sample",
				description,
				filePath: skillFile,
				baseDir: skillDir,
				sourceInfo: { path: skillFile, source: "local", scope: "temporary" as const, origin: "package" as const },
				disableModelInvocation: false,
			};
			return { skills: [skill], candidates: [skill], diagnostics: [] };
		};

		const oldSkillLoad = getOrLoadBuiltinSkillPath(skillFile, async () => {
			await releaseOldSkill.promise;
			return makeSkillResult("old");
		});

		// Clear the cache while the old load is still in flight, then populate fresh "new" data.
		clearBuiltinResourceCache();
		const freshSkill = await getOrLoadBuiltinSkillPath(skillFile, async () => makeSkillResult("new"));
		assert.equal(freshSkill.skills[0]?.description, "new");

		// Now let the pre-clear read settle; it must NOT overwrite the post-clear cache entry.
		releaseOldSkill.resolve();
		const settledOld = await oldSkillLoad;
		assert.equal(settledOld.skills[0]?.description, "old");

		const afterSettle = await getOrLoadBuiltinSkillPath(skillFile, async () =>
			makeSkillResult("unexpected-recompute"),
		);
		assert.equal(afterSettle.skills[0]?.description, "new");

		// Same generation fence check for getOrLoadBuiltinDiscovery.
		clearBuiltinResourceCache();
		const releaseOldDiscovery = Promise.withResolvers<void>();
		const makeDiscovery = (tag: string) => ({
			extensions: [],
			skills: [
				{
					path: skillFile,
					enabled: true,
					metadata: { source: tag, scope: "temporary" as const, origin: "package" as const },
				},
			],
			prompts: [],
			themes: [],
			legacyWorkflowFiles: [],
			agents: [],
			mcpServers: [],
		});

		const oldDiscovery = getOrLoadBuiltinDiscovery([intercomRoot], async () => {
			await releaseOldDiscovery.promise;
			return makeDiscovery("old-source");
		});
		clearBuiltinResourceCache();
		const freshDiscovery = await getOrLoadBuiltinDiscovery([intercomRoot], async () => makeDiscovery("new-source"));
		assert.equal(freshDiscovery.skills[0]?.metadata.source, "new-source");

		releaseOldDiscovery.resolve();
		await oldDiscovery;

		const afterDiscovery = await getOrLoadBuiltinDiscovery([intercomRoot], async () => makeDiscovery("unexpected"));
		assert.equal(afterDiscovery.skills[0]?.metadata.source, "new-source");
	});
});
