import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { getBuiltinPackageLocations, getBuiltinPackagePaths } from "../src/core/builtin-packages.js";
import { DefaultPackageManager } from "../src/core/package-manager.js";
import { DefaultResourceLoader } from "../src/core/resource-loader.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { buildGroups, ResourceList } from "../src/modes/interactive/components/config-selector-list.js";
import { withoutDefaultBuiltins } from "./helpers/default-builtins.js";

test("builtin extension paths remain synthetic and explicit loading overrides both extension flags", async () => {
	const root = mkdtempSync(join(tmpdir(), "builtin-resource-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	try {
		const loader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noBuiltinExtensions: true,
			additionalExtensionPaths: ["builtin:fixture"],
			extensionFactories: [
				{
					name: "fixture",
					builtin: true,
					factory: (atomic) => atomic.registerCommand("fixture", { handler: async () => {} }),
				},
			],
		});
		await loader.reload();
		const result = loader.getExtensions();
		assert.deepEqual(result.errors, []);
		assert.equal(result.extensions.length, 1);
		assert.equal(result.extensions[0].path, "builtin:fixture");
		assert.equal(result.extensions[0].resolvedPath, "builtin:fixture");
		assert.equal(result.extensions[0].sourceInfo.source, "builtin");
		assert.equal(result.extensions[0].hidden, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("trusted project builtin settings override global exclusions only after trust resolves", async () => {
	const root = mkdtempSync(join(tmpdir(), "builtin-trust-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	mkdirSync(join(root, ".atomic"));
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: ["-builtin:fixture"] }));
	writeFileSync(join(root, ".atomic/settings.json"), JSON.stringify({ extensions: ["+builtin:fixture"] }));
	let loads = 0;
	try {
		const factories = [
			{
				name: "fixture",
				builtin: true,
				factory: () => {
					loads++;
				},
			},
		];
		const loader = new DefaultResourceLoader({ cwd: root, agentDir, extensionFactories: factories });
		await loader.reload({
			resolveProjectTrust: async ({ extensionsResult }) => {
				assert.equal(loads, 0);
				assert.equal(
					extensionsResult.extensions.some((extension) => extension.path === "builtin:fixture"),
					false,
				);
				return true;
			},
		});
		assert.equal(loads, 1);
		assert.equal(
			loader.getExtensions().extensions.find((extension) => extension.path === "builtin:fixture")?.sourceInfo.scope,
			"project",
		);
		const trustedSettings = () => SettingsManager.create(root, agentDir, { projectTrusted: true });
		const noExtensions = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager: trustedSettings(),
			noExtensions: true,
			extensionFactories: factories,
		});
		await noExtensions.reload();
		assert.equal(loads, 2, "--no-extensions keeps a built-in the settings enable (#7448)");
		const noBuiltinExtensions = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager: trustedSettings(),
			noBuiltinExtensions: true,
			extensionFactories: factories,
		});
		await noBuiltinExtensions.reload();
		assert.equal(loads, 2);
		assert.deepEqual(noBuiltinExtensions.getExtensions().extensions, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("replacing an opt-in builtin reports the owner and Atomic recovery command", async () => {
	const root = mkdtempSync(join(tmpdir(), "builtin-replacement-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	try {
		const loader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			extensionFactories: [
				{
					name: "fixture",
					builtin: true,
					replaceable: true,
					factory: (atomic) => atomic.registerCommand("fixture", { handler: async () => {} }),
				},
				{
					name: "replacement",
					factory: (atomic) => atomic.registerCommand("fixture", { handler: async () => {} }),
				},
			],
		});
		await loader.reload();
		const result = loader.getExtensions();
		assert.deepEqual(
			withoutDefaultBuiltins(result.extensions).map((extension) => extension.path),
			["<inline:replacement>"],
		);
		assert.deepEqual(result.errors, []);
		assert.equal(result.warnings?.length, 1);
		assert.equal(result.warnings?.[0].path, "builtin:fixture");
		assert.match(result.warnings?.[0].warning ?? "", /<inline:replacement>.*command.*\/fixture.*atomic config/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("config lists builtin names and writes portable global and project toggles", async () => {
	const settings = SettingsManager.inMemory();
	const manager = new DefaultPackageManager({
		cwd: "/project",
		agentDir: "/agent",
		settingsManager: settings,
		builtinExtensions: ["fixture"],
	});
	const resolved = await manager.resolve();
	const groups = buildGroups(resolved, "/agent");
	assert.equal(groups[0].label, "Built-in extensions");
	assert.equal(groups[0].subgroups[0].items[0].displayName, "builtin:fixture");
	const list = new ResourceList(groups, settings, "/project", "/agent");
	list.handleInput("fixture");
	list.handleInput(" ");
	assert.deepEqual(settings.getGlobalSettings().extensions, ["-builtin:fixture"]);
	list.setWriteScope("project");
	list.handleInput(" ");
	assert.deepEqual(settings.getProjectSettings().extensions, ["+builtin:fixture"]);
	const reloaded = await manager.resolve();
	assert.equal(reloaded.extensions[0].path, "builtin:fixture");
	assert.equal(reloaded.extensions[0].enabled, true);
	assert.equal(reloaded.extensions[0].metadata.scope, "project");
});

test("-e builtin:<name> loads a built-in the extensions setting turns off (#7448)", async () => {
	const root = mkdtempSync(join(tmpdir(), "builtin-explicit-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	try {
		const loader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager: SettingsManager.inMemory({ extensions: ["-builtin:fixture"] }),
			additionalExtensionPaths: ["builtin:fixture"],
			extensionFactories: [{ name: "fixture", builtin: true, factory: () => {} }],
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		assert.ok(loader.getExtensions().extensions.some((extension) => extension.path === "builtin:fixture"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("--no-builtin-extensions keeps the bundled packages -e names, unless disabledBuiltinExtensions turns one off (#7448)", async () => {
	const root = mkdtempSync(join(tmpdir(), "builtin-packages-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const packageOf = (path: string) =>
		getBuiltinPackageLocations().find((location) => path.startsWith(location.packageDir))?.distDirName;
	const loadedPackages = async (options: { noBuiltinExtensions?: boolean; disabledBuiltinExtensions?: string[] }) => {
		const loader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			builtinPackagePaths: getBuiltinPackagePaths(),
			additionalExtensionPaths: ["builtin:subagents", "builtin:mcp"],
			...options,
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		return loader
			.getExtensions()
			.extensions.map((extension) => packageOf(extension.resolvedPath))
			.filter((name) => name !== undefined)
			.sort();
	};
	try {
		assert.deepEqual(await loadedPackages({}), ["intercom", "mcp", "subagents", "web-access"]);
		assert.deepEqual(await loadedPackages({ noBuiltinExtensions: true }), ["mcp", "subagents"]);
		assert.deepEqual(await loadedPackages({ noBuiltinExtensions: true, disabledBuiltinExtensions: ["mcp"] }), [
			"subagents",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a loader built from another's inheritance snapshot keeps both extension flags (#7448)", async () => {
	const root = mkdtempSync(join(tmpdir(), "builtin-inherit-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	try {
		for (const flags of [{ noBuiltinExtensions: true }, { noExtensions: true }]) {
			const parent = new DefaultResourceLoader({
				cwd: root,
				agentDir,
				settingsManager: SettingsManager.inMemory(),
				...flags,
			});
			const snapshot = parent.getInheritanceSnapshot();
			assert.equal(snapshot.noExtensions, flags.noExtensions === true);
			assert.equal(snapshot.noBuiltinExtensions, flags.noBuiltinExtensions === true);
			const child = new DefaultResourceLoader({
				cwd: root,
				agentDir,
				settingsManager: SettingsManager.inMemory(),
				resourceLoaderInheritanceSnapshot: snapshot,
			});
			await child.reload();
			assert.equal(
				child.getExtensions().extensions.some((extension) => extension.path === "builtin:codemode"),
				flags.noBuiltinExtensions !== true,
			);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("--no-extensions drops the MCP servers its excluded packages declare and keeps those of -e packages (#7448)", async () => {
	const root = mkdtempSync(join(tmpdir(), "builtin-mcp-contributions-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const mcpPackage = (name: string, server: string) => {
		const dir = join(root, name);
		mkdirSync(dir);
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ name, atomic: { mcpServers: { [server]: { command: "node", args: ["server.js"] } } } }),
		);
		return dir;
	};
	const configured = mcpPackage("configured-pkg", "configured");
	const explicit = mcpPackage("explicit-pkg", "explicit");
	const contributions = async (options: { noExtensions?: boolean; noBuiltinExtensions?: boolean }) => {
		const loader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager: SettingsManager.inMemory({ packages: [configured] }),
			additionalExtensionPaths: [explicit],
			...options,
		});
		await loader.reload();
		return loader
			.getMcpServerContributions()
			.map((server) => server.name)
			.sort();
	};
	try {
		assert.deepEqual(await contributions({}), ["configured", "explicit"]);
		assert.deepEqual(await contributions({ noExtensions: true }), ["explicit"]);
		assert.deepEqual(await contributions({ noBuiltinExtensions: true }), ["configured", "explicit"]);
		assert.deepEqual(await contributions({ noExtensions: true, noBuiltinExtensions: true }), ["explicit"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
