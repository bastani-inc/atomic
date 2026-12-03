import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	getProjectTrustOptions,
	getProjectTrustOptionsAsync,
	getProjectTrustPath,
	getProjectTrustPathAsync,
	hasProjectConfigDir,
	hasProjectTrustInputs,
	hasProjectTrustInputsAsync,
	hasProjectTrustInputsBelowAsync,
	hasTrustRequiringProjectResources,
	ProjectTrustStore,
	TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES,
} from "../src/core/trust-manager.ts";

const tempDirs: string[] = [];

function createTempProject(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-trust-manager-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("project trust input detection", () => {
	it("treats empty or inert Atomic project config roots as config dirs but not trust inputs", () => {
		const cwd = createTempProject();

		expect(hasProjectConfigDir(cwd)).toBe(false);
		expect(hasProjectTrustInputs(cwd)).toBe(false);
		expect(hasTrustRequiringProjectResources(cwd)).toBe(false);

		mkdirSync(join(cwd, ".atomic", "todos"), { recursive: true });
		mkdirSync(join(cwd, ".atomic", "sessions"), { recursive: true });
		expect(hasProjectConfigDir(cwd)).toBe(true);
		expect(hasProjectTrustInputs(cwd)).toBe(false);
		expect(hasTrustRequiringProjectResources(cwd)).toBe(false);
	});

	it("treats empty or inert legacy .pi project config roots as config dirs but not trust inputs", () => {
		const cwd = createTempProject();

		expect(hasProjectConfigDir(cwd)).toBe(false);
		expect(hasProjectTrustInputs(cwd)).toBe(false);
		expect(hasTrustRequiringProjectResources(cwd)).toBe(false);

		mkdirSync(join(cwd, ".pi", "sessions"), { recursive: true });
		expect(hasProjectConfigDir(cwd)).toBe(true);
		expect(hasProjectTrustInputs(cwd)).toBe(false);
		expect(hasTrustRequiringProjectResources(cwd)).toBe(false);
	});

	it("detects trust-requiring resources in Atomic and legacy project config roots", () => {
		for (const configDirName of [".atomic", ".pi"] as const) {
			for (const entry of TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES) {
				const cwd = createTempProject();
				mkdirSync(join(cwd, configDirName), { recursive: true });
				if (entry.endsWith(".json") || entry.endsWith(".md")) {
					writeFileSync(join(cwd, configDirName, entry), "{}");
				} else {
					mkdirSync(join(cwd, configDirName, entry), { recursive: true });
				}

				expect(hasTrustRequiringProjectResources(cwd)).toBe(true);
				expect(hasProjectTrustInputs(cwd)).toBe(true);
			}
		}
	});

	it("detects ancestor context files as project trust inputs", () => {
		const root = createTempProject();
		const nested = join(root, "a", "b");
		mkdirSync(nested, { recursive: true });

		expect(hasProjectTrustInputs(nested)).toBe(false);

		writeFileSync(join(root, "AGENTS.md"), "project instructions");
		expect(hasProjectTrustInputs(nested)).toBe(true);

		writeFileSync(join(root, "CLAUDE.md"), "project instructions");
		expect(hasProjectTrustInputs(nested)).toBe(true);
	});

	it("detects AGENTS.override.md as an ancestor project trust input", () => {
		const root = createTempProject();
		const nested = join(root, "a", "b");
		mkdirSync(nested, { recursive: true });

		expect(hasProjectTrustInputs(nested)).toBe(false);

		writeFileSync(join(root, "AGENTS.override.md"), "project override instructions");
		expect(hasProjectTrustInputs(nested)).toBe(true);
	});

	it("detects ancestor .agents skills as project trust inputs", () => {
		const root = createTempProject();
		const nested = join(root, "a", "b");
		mkdirSync(nested, { recursive: true });

		expect(hasProjectTrustInputs(nested)).toBe(false);

		mkdirSync(join(root, ".agents", "skills"), { recursive: true });
		expect(hasProjectTrustInputs(nested)).toBe(true);
	});

	it("does not treat user-global ~/.agents skills as project trust inputs", () => {
		const home = createTempProject();
		const previousHome = process.env.HOME;
		const previousUserProfile = process.env.USERPROFILE;
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		try {
			mkdirSync(join(home, ".agents", "skills"), { recursive: true });
			const project = join(home, "project");
			mkdirSync(project, { recursive: true });

			expect(hasProjectTrustInputs(project)).toBe(false);
			expect(hasTrustRequiringProjectResources(project)).toBe(false);

			const workspace = join(home, "workspace");
			const nestedProject = join(workspace, "project");
			mkdirSync(join(workspace, ".agents", "skills"), { recursive: true });
			mkdirSync(nestedProject, { recursive: true });
			expect(hasProjectTrustInputs(nestedProject)).toBe(true);
			expect(hasTrustRequiringProjectResources(nestedProject)).toBe(true);
		} finally {
			if (previousHome === undefined) {
				delete process.env.HOME;
			} else {
				process.env.HOME = previousHome;
			}
			if (previousUserProfile === undefined) {
				delete process.env.USERPROFILE;
			} else {
				process.env.USERPROFILE = previousUserProfile;
			}
		}
	});
});

describe("project trust inputs below a folder", () => {
	it("finds what a session in a folder below one with no trust inputs would check, without the folders above (#7003)", async () => {
		const layouts: ReadonlyArray<readonly [name: string, paths: readonly string[], expected: boolean]> = [
			["nothing", [], false],
			["extensions in the folder's own config dir", ["a/b/.atomic/extensions/"], true],
			["settings in the nearest config dir above it", ["a/.atomic/settings.json"], true],
			["only extensions in the nearest config dir above it", ["a/.atomic/extensions/"], false],
			["a context file above it", ["a/AGENTS.md"], true],
			["a context file in it", ["a/b/CLAUDE.md"], true],
			["project skills above it", ["a/.agents/skills/"], true],
			["a legacy agents dir above it", ["a/.agents/"], true],
			["inert state in its config dir", ["a/b/.atomic/todos/"], false],
			["the home folder's own skills, with home above it", ["a/.agents/skills/", "home:a"], false],
		];
		const previousHome = process.env.HOME;
		const previousUserProfile = process.env.USERPROFILE;
		const restoreHome = () => {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			if (previousUserProfile === undefined) delete process.env.USERPROFILE;
			else process.env.USERPROFILE = previousUserProfile;
		};
		try {
			for (const [name, paths, expected] of layouts) {
				const root = realpathSync(createTempProject());
				const cwd = join(root, "a", "b");
				mkdirSync(cwd, { recursive: true });
				restoreHome();
				const home = paths.find((path) => path.startsWith("home:"));
				if (home) {
					process.env.HOME = join(root, home.slice("home:".length));
					process.env.USERPROFILE = process.env.HOME;
				}
				for (const path of paths.filter((entry) => !entry.startsWith("home:"))) {
					if (path.endsWith("/")) mkdirSync(join(root, path), { recursive: true });
					else {
						mkdirSync(join(root, path, ".."), { recursive: true });
						writeFileSync(join(root, path), "{}\n");
					}
				}
				assert.equal(await hasProjectTrustInputsBelowAsync(root, cwd), expected, name);
				assert.equal(await hasProjectTrustInputsAsync(cwd), expected, `a session there agrees: ${name}`);
			}
		} finally {
			restoreHome();
		}
	});
});

describe("ProjectTrustStore", () => {
	it("reads trust.json with a leading UTF-8 BOM", () => {
		const agentDir = createTempProject();
		const cwd = createTempProject();
		const trustPath = join(agentDir, "trust.json");
		writeFileSync(trustPath, `\uFEFF${JSON.stringify({ [getProjectTrustPath(cwd)]: true })}`);

		expect(new ProjectTrustStore(agentDir).get(cwd)).toBe(true);
	});

	it("offers and saves a project reached through a link under its real path, asynchronously as synchronously", async () => {
		const root = createTempProject();
		const agentDir = join(root, "agent");
		const project = join(root, "project");
		const link = join(root, "link");
		mkdirSync(agentDir);
		mkdirSync(project);
		symlinkSync(project, link, "junction");
		const realProject = realpathSync(project);

		expect(await getProjectTrustPathAsync(link)).toBe(realProject);
		expect(getProjectTrustPath(link)).toBe(realProject);
		expect(await getProjectTrustOptionsAsync(link, { includeSessionOnly: true })).toEqual(
			getProjectTrustOptions(link, { includeSessionOnly: true }),
		);
		await new ProjectTrustStore(agentDir).setManyAsync([{ path: link, decision: true }]);
		expect(JSON.parse(readFileSync(join(agentDir, "trust.json"), "utf-8"))).toEqual({ [realProject]: true });
	});
});

describe("project trust on Windows paths", () => {
	const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
	const homeEnv = ["HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"] as const;
	const originalEnv = new Map(homeEnv.map((name) => [name, process.env[name]]));

	afterEach(() => {
		if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		for (const [name, value] of originalEnv) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	// Regression test for upstream https://github.com/earendil-works/pi/issues/10488
	it("ignores the user .agents/skills dir when the home directory differs only by case", () => {
		const mixedCaseHome = join(createTempProject(), "Home");
		const projectDir = join(mixedCaseHome, "project");
		mkdirSync(join(mixedCaseHome, ".agents", "skills"), { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		for (const name of homeEnv) delete process.env[name];
		process.env.USERPROFILE = mixedCaseHome.toLowerCase();
		Object.defineProperty(process, "platform", { value: "win32" });

		expect(hasTrustRequiringProjectResources(projectDir)).toBe(false);
		expect(hasProjectTrustInputs(projectDir)).toBe(false);
	});

	// Regression test for upstream https://github.com/earendil-works/pi/issues/10488
	it("matches saved decisions regardless of casing", () => {
		const root = createTempProject();
		const agentDir = join(root, "agent");
		const projectDir = join(root, "Project-Mixed");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		const store = new ProjectTrustStore(agentDir);
		store.set(projectDir, true);
		Object.defineProperty(process, "platform", { value: "win32" });

		expect(store.get(projectDir.toLowerCase())).toBe(true);
		store.set(projectDir.toLowerCase(), false);
		const saved = JSON.parse(readFileSync(join(agentDir, "trust.json"), "utf-8")) as Record<string, boolean>;
		expect(Object.values(saved)).toEqual([false]);
		expect(store.get(projectDir)).toBe(false);
	});
});
