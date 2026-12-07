/**
 * What `atomic snapshots on`, `off` and `storage` say after they write a setting that something else overrides here,
 * and how they refuse to write a settings file that ATOMIC_SNAPSHOTS_SETTINGS_SOURCES leaves out.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import { APP_NAME } from "../../packages/coding-agent/src/config.js";
import { resolveSnapshotStorageRequest } from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { quoteShellWord } from "../../packages/coding-agent/src/core/snapshots/index.js";
import { ProjectTrustStore } from "../../packages/coding-agent/src/core/trust-manager.js";

/** These tests don't mount anything: the mount check `on` runs passes at once. */
vi.mock("../../packages/coding-agent/src/core/snapshots/mount-check.ts", () => ({
	checkSnapshotMounting: async (options: { readonly imageDir: string }) => ({
		ok: true,
		ms: 2,
		message: `Made, mounted and detached a test disk image in "${options.imageDir}".`,
	}),
}));

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface Workspace {
	readonly agentDir: string;
	readonly cwd: string;
	readonly storageUrl: string;
	/** A second storage folder that exists, for a layer that names another storage. */
	readonly otherStorageUrl: string;
	readonly imageDir: string;
	readonly globalFile: string;
	readonly projectFile: string;
}

function newWorkspace(): Workspace {
	const root = mkdtempSync(join(tmpdir(), "atomic-settings-writes-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	mkdirSync(join(root, "store"));
	mkdirSync(join(root, "other-store"));
	return {
		agentDir,
		cwd,
		storageUrl: pathToFileURL(join(root, "store")).toString(),
		otherStorageUrl: pathToFileURL(join(root, "other-store")).toString(),
		imageDir: join(root, "images"),
		globalFile: join(agentDir, "settings.json"),
		projectFile: join(cwd, ".atomic", "settings.json"),
	};
}

/** Writes the project's `.atomic/settings.json` and trusts the project. */
function trustedProject(ws: Workspace, snapshots: Record<string, unknown>): void {
	mkdirSync(join(ws.cwd, ".atomic"), { recursive: true });
	writeFileSync(ws.projectFile, JSON.stringify({ snapshots }));
	new ProjectTrustStore(ws.agentDir).set(ws.cwd, true);
}

async function cli(ws: Workspace, args: readonly string[], env: NodeJS.ProcessEnv = {}) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runSnapshotsCommand(args, {
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		env: { ATOMIC_SNAPSHOTS_IMAGE_DIR: ws.imageDir, ...env },
		stdout: (line) => out.push(line),
		stderr: (line) => err.push(line),
	});
	return { code, out, err };
}

function snapshotsIn(file: string): unknown {
	return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { snapshots?: unknown }).snapshots : "no file";
}

const checking = (ws: Workspace) =>
	`Checking that this machine can mount a worktree image in "${ws.imageDir}"${process.platform === "win32" ? " (about 10 seconds on Windows)" : ""}...`;
const mountOk = (ws: Workspace) =>
	`Mount check: ok (2 ms) - Made, mounted and detached a test disk image in "${ws.imageDir}".`;
const projectLabel = (ws: Workspace) => `project settings: ${ws.projectFile}`;

/** The first line `atomic snapshots status` prints in the same folder and environment. */
async function statusLine(ws: Workspace, env: NodeJS.ProcessEnv): Promise<string> {
	const status = await cli(ws, ["status"], env);
	assert.equal(status.code, 0, status.err.join("\n"));
	return status.out[0]!;
}

describe("on and off when ATOMIC_SNAPSHOTS overrides the setting here", () => {
	test("on saves the setting, says ATOMIC_SNAPSHOTS keeps snapshots off, and ends with the status line", async () => {
		for (const value of ["0", "false"]) {
			const ws = newWorkspace();
			const env = { ATOMIC_SNAPSHOTS: value };
			const run = await cli(ws, ["on", "--storage", ws.storageUrl], env);
			assert.deepEqual(run, {
				code: 0,
				out: [
					`Saved snapshots on in global settings (storage: ${ws.storageUrl}). ATOMIC_SNAPSHOTS=${value} in this shell keeps snapshots off here; unset it to use the setting.`,
					mountOk(ws),
					"Snapshots: off (environment variable)",
				],
				err: [checking(ws)],
			});
			assert.deepEqual(snapshotsIn(ws.globalFile), { on: true, storage: ws.storageUrl });
			assert.equal(run.out.at(-1), await statusLine(ws, env));
		}
	});

	test("off saves the setting and says ATOMIC_SNAPSHOTS keeps snapshots on", async () => {
		const ws = newWorkspace();
		const env = { ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl };
		assert.deepEqual(await cli(ws, ["off"], env), {
			code: 0,
			out: [
				"Saved snapshots off in global settings. ATOMIC_SNAPSHOTS=1 in this shell keeps snapshots on here; unset it to use the setting.",
			],
			err: [],
		});
		assert.deepEqual(snapshotsIn(ws.globalFile), { on: false });
		assert.deepEqual(await cli(ws, ["off", "--project"], env), {
			code: 0,
			out: [
				"Saved snapshots off in project settings. ATOMIC_SNAPSHOTS=1 in this shell keeps snapshots on here; unset it to use the setting.",
			],
			err: [],
		});
		assert.deepEqual(snapshotsIn(ws.projectFile), { on: false });
	});

	test("with ATOMIC_SNAPSHOTS asking for what was saved, on and off say it as before", async () => {
		const ws = newWorkspace();
		assert.deepEqual(await cli(ws, ["on", "--storage", ws.storageUrl], { ATOMIC_SNAPSHOTS: "1" }), {
			code: 0,
			out: [`Snapshots turned on in global settings (storage: ${ws.storageUrl}).`, mountOk(ws)],
			err: [checking(ws)],
		});
		assert.deepEqual(await cli(ws, ["off"], { ATOMIC_SNAPSHOTS: "0" }), {
			code: 0,
			out: ["Snapshots turned off in global settings."],
			err: [],
		});
	});
});

describe("on, off and storage when trusted project settings override a global write here", () => {
	test("on names the project file that keeps snapshots off and the command that changes it", async () => {
		const ws = newWorkspace();
		trustedProject(ws, { on: false });
		const run = await cli(ws, ["on", "--storage", ws.storageUrl]);
		assert.deepEqual(run, {
			code: 0,
			out: [
				`Saved snapshots on in global settings (storage: ${ws.storageUrl}). The project settings in ${ws.projectFile} keep snapshots off here; run \`${APP_NAME} snapshots on --project\` to turn them on here too.`,
				mountOk(ws),
				`Snapshots: off (${projectLabel(ws)})`,
			],
			err: [checking(ws)],
		});
		assert.equal(run.out.at(-1), await statusLine(ws, {}));
		assert.deepEqual(snapshotsIn(ws.globalFile), { on: true, storage: ws.storageUrl });
		assert.deepEqual(snapshotsIn(ws.projectFile), { on: false });
	});

	test("off names the project file that keeps snapshots on", async () => {
		const ws = newWorkspace();
		trustedProject(ws, { on: true, storage: ws.storageUrl });
		assert.deepEqual(await cli(ws, ["off"]), {
			code: 0,
			out: [
				`Saved snapshots off in global settings. The project settings in ${ws.projectFile} keep snapshots on here; run \`${APP_NAME} snapshots off --project\` to turn them off here too.`,
			],
			err: [],
		});
	});

	test("storage names the project file that sets another storage here", async () => {
		const ws = newWorkspace();
		trustedProject(ws, { storage: ws.otherStorageUrl });
		assert.deepEqual(await cli(ws, ["storage", ws.storageUrl]), {
			code: 0,
			out: [
				`Saved snapshot storage ${ws.storageUrl} (local) in global settings. The project settings in ${ws.projectFile} set another storage here; run \`${APP_NAME} snapshots storage --project ${quoteShellWord(ws.storageUrl)}\` to use this one here too.`,
			],
			err: [],
		});
		assert.deepEqual(snapshotsIn(ws.globalFile), { storage: ws.storageUrl });
	});
});

describe("on and storage when ATOMIC_SNAPSHOTS_STORAGE overrides the saved storage here", () => {
	test("storage and on --storage say the variable sets another storage here", async () => {
		const ws = newWorkspace();
		const env = { ATOMIC_SNAPSHOTS_STORAGE: ws.otherStorageUrl };
		assert.deepEqual(await cli(ws, ["storage", ws.storageUrl], env), {
			code: 0,
			out: [
				`Saved snapshot storage ${ws.storageUrl} (local) in global settings. ATOMIC_SNAPSHOTS_STORAGE in this shell sets another storage here; unset it to use the setting.`,
			],
			err: [],
		});
		assert.deepEqual(await cli(ws, ["on", "--storage", ws.storageUrl], env), {
			code: 0,
			out: [
				`Saved snapshots on in global settings (storage: ${ws.storageUrl}). ATOMIC_SNAPSHOTS_STORAGE in this shell sets another storage here; unset it to use the setting.`,
				mountOk(ws),
			],
			err: [checking(ws)],
		});
		assert.deepEqual(snapshotsIn(ws.globalFile), { storage: ws.storageUrl, on: true });
	});

	test("ATOMIC_SNAPSHOTS_STORAGE that the settings sources leave out overrides nothing", async () => {
		const ws = newWorkspace();
		const env = { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "user", ATOMIC_SNAPSHOTS_STORAGE: ws.otherStorageUrl };
		assert.deepEqual(await cli(ws, ["storage", ws.storageUrl], env), {
			code: 0,
			out: [`Saved snapshot storage ${ws.storageUrl} (local) in global settings.`],
			err: [],
		});
	});

	test("an unusable ATOMIC_SNAPSHOTS_STORAGE is named without its value, and no line says undefined", async () => {
		const ws = newWorkspace();
		const env = { ATOMIC_SNAPSHOTS_STORAGE: "postgres://user:s3cret@db.example/snapshots" };
		const run = await cli(ws, ["on", "--storage", ws.storageUrl], env);
		assert.deepEqual(run, {
			code: 0,
			out: [
				`Saved snapshots on in global settings (storage: ${ws.storageUrl}). ATOMIC_SNAPSHOTS_STORAGE in this shell sets another storage here; unset it to use the setting.`,
				mountOk(ws),
				`Requested: on (global settings: ${ws.globalFile}) · Storage: invalid (bad-storage-url) · Snapshots: off, nothing is being saved`,
			],
			err: [checking(ws)],
		});
		assert.equal(run.out.at(-1), await statusLine(ws, env));
	});

	test("on without --storage names where the storage it uses comes from when that isn't the file it writes", async () => {
		const ws = newWorkspace();
		const run = await cli(ws, ["on"], { ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl });
		assert.deepEqual(run, {
			code: 0,
			out: [
				`Snapshots turned on in global settings (storage: ${ws.storageUrl}, from environment variable).`,
				mountOk(ws),
			],
			err: [checking(ws)],
		});
		assert.deepEqual(snapshotsIn(ws.globalFile), { on: true });
	});
});

describe("on, off and storage when another snapshot setting doesn't resolve", () => {
	const BAD_SETTING = { ATOMIC_SNAPSHOTS_COMPRESSION: "bogus" };
	const UNREADABLE = [
		`Warning: Atomic can't read the snapshot settings here, so nothing is saved until they're fixed: Invalid snapshots.compression value "bogus" (invalid-setting). Set snapshots.compression to "zstd" or "none". Check again with \`${APP_NAME} snapshots status --check\`.`,
	];

	test("off and storage still name the variable that overrides what they saved", async () => {
		const ws = newWorkspace();
		const env = { ...BAD_SETTING, ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_STORAGE: ws.otherStorageUrl };
		assert.deepEqual(await cli(ws, ["off"], env), {
			code: 0,
			out: [
				"Saved snapshots off in global settings. ATOMIC_SNAPSHOTS=1 in this shell keeps snapshots on here; unset it to use the setting.",
			],
			err: [],
		});
		assert.deepEqual(await cli(ws, ["storage", ws.storageUrl], env), {
			code: 0,
			out: [
				`Saved snapshot storage ${ws.storageUrl} (local) in global settings. ATOMIC_SNAPSHOTS_STORAGE in this shell sets another storage here; unset it to use the setting.`,
			],
			err: [],
		});
		assert.deepEqual(snapshotsIn(ws.globalFile), { on: false, storage: ws.storageUrl });
	});

	test("on says it saved, warns that nothing is saved until the setting is fixed, and exits 0", async () => {
		const ws = newWorkspace();
		const run = await cli(ws, ["on", "--storage", ws.storageUrl], BAD_SETTING);
		assert.deepEqual(run, {
			code: 0,
			out: [
				`Saved snapshots on in global settings (storage: ${ws.storageUrl}).`,
				`Requested: on (global settings: ${ws.globalFile}) · Storage: invalid (invalid-setting) · Snapshots: off, nothing is being saved`,
			],
			err: UNREADABLE,
		});
		assert.deepEqual(snapshotsIn(ws.globalFile), { on: true, storage: ws.storageUrl });
		assert.equal(run.out.at(-1), await statusLine(ws, BAD_SETTING));

		const again = await cli(ws, ["on"], { ...BAD_SETTING, ATOMIC_SNAPSHOTS: "0" });
		assert.deepEqual(again, {
			code: 0,
			out: [
				`Saved snapshots on in global settings (storage: ${ws.storageUrl}). ATOMIC_SNAPSHOTS=0 in this shell keeps snapshots off here; unset it to use the setting.`,
				"Snapshots: off (environment variable)",
			],
			err: UNREADABLE,
		});
		assert.equal(again.out.at(-1), await statusLine(ws, { ...BAD_SETTING, ATOMIC_SNAPSHOTS: "0" }));
	});
});

describe("ATOMIC_SNAPSHOTS_SETTINGS_SOURCES that leaves out the file a command would change", () => {
	const userRefusal = (ws: Workspace, sources: string, orProject = "") =>
		`Error: ATOMIC_SNAPSHOTS_SETTINGS_SOURCES leaves out user settings, so Atomic won't change ${ws.globalFile} here. Unset ATOMIC_SNAPSHOTS_SETTINGS_SOURCES or add user to it (ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=${sources})${orProject}.`;

	test("on, off and storage refuse to change user settings it leaves out, and write nothing", async () => {
		const ws = newWorkspace();
		const env = { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env, flags" };
		for (const args of [["on", "--storage", ws.storageUrl], ["on"], ["off"], ["storage", ws.storageUrl]]) {
			assert.deepEqual(
				await cli(ws, args, env),
				{ code: 1, out: [], err: [userRefusal(ws, "env,flags,user")] },
				args.join(" "),
			);
		}
		assert.equal(existsSync(ws.globalFile), false);
		assert.equal(existsSync(ws.projectFile), false);
	});

	test("the refusal offers --project when it keeps trusted project settings", async () => {
		const ws = newWorkspace();
		trustedProject(ws, {});
		const env = { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags,project" };
		assert.deepEqual(await cli(ws, ["off"], env), {
			code: 1,
			out: [],
			err: [userRefusal(ws, "env,flags,project,user", ", or add --project to change this project's settings")],
		});
		assert.deepEqual(await cli(ws, ["off", "--project"], env), {
			code: 0,
			out: ["Snapshots turned off in project settings."],
			err: [],
		});
		assert.equal(existsSync(ws.globalFile), false);
	});

	test("--project refused for project settings it leaves out gives a fix that doesn't refuse again", async () => {
		const ws = newWorkspace();
		const projectRefusal = (sources: string, orGlobal = "") =>
			`Error: ATOMIC_SNAPSHOTS_SETTINGS_SOURCES leaves out project settings, so Atomic won't change .atomic/settings.json here. Unset ATOMIC_SNAPSHOTS_SETTINGS_SOURCES or add project to it (ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=${sources})${orGlobal}.`;
		assert.deepEqual(await cli(ws, ["off", "--project"], { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags" }), {
			code: 1,
			out: [],
			err: [projectRefusal("env,flags,project")],
		});
		assert.deepEqual(await cli(ws, ["off", "--project"], { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "user" }), {
			code: 1,
			out: [],
			err: [projectRefusal("user,project", ", or leave out --project to change your global settings")],
		});
		assert.equal(existsSync(ws.projectFile), false);
	});
});

describe("resolveSnapshotStorageRequest, which reads only snapshots.storage", () => {
	// Cloud URLs read the same on every platform; a file:// URL's canonical form depends on the platform's paths.
	const GLOBAL = { storage: "az://acct/global/p" };
	const PROJECT = { storage: "az://acct/project/p" };

	test("takes the highest layer that sets it, reading project settings only when they're trusted", () => {
		const env = { ATOMIC_SNAPSHOTS_STORAGE: "az://acct/env/p", ATOMIC_SNAPSHOTS_COMPRESSION: "bogus" };
		const input = { globalSettings: GLOBAL, projectSettings: PROJECT };
		assert.deepEqual(resolveSnapshotStorageRequest({ ...input, projectTrusted: true, env }), {
			storage: "az://acct/env/p",
			source: "env",
		});
		assert.deepEqual(resolveSnapshotStorageRequest({ ...input, projectTrusted: true, env: {} }), {
			storage: "az://acct/project/p",
			source: "project",
		});
		assert.deepEqual(resolveSnapshotStorageRequest({ ...input, projectTrusted: false, env: {} }), {
			storage: "az://acct/global/p",
			source: "global",
		});
		assert.deepEqual(
			resolveSnapshotStorageRequest({
				...input,
				projectTrusted: true,
				env: { ...env, ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "user" },
			}),
			{ storage: "az://acct/global/p", source: "global" },
		);
		assert.deepEqual(resolveSnapshotStorageRequest({ env: {} }), { source: "default" });
	});

	test("gives a value that isn't a storage URL as its error, not as a storage", () => {
		const request = resolveSnapshotStorageRequest({
			globalSettings: GLOBAL,
			env: { ATOMIC_SNAPSHOTS_STORAGE: "postgres://user:s3cret@db.example/snapshots" },
		});
		assert.equal(request.source, "env");
		assert.equal(request.storage, undefined);
		assert.equal(request.storageError?.code, "bad-storage-url");
	});
});

describe("on, off and storage across settings sources, ATOMIC_SNAPSHOTS and project settings", () => {
	const SOURCES = [
		undefined,
		"env,flags",
		"env,flags,user",
		"env,flags,project",
		"user,project",
		"env,flags,user,project",
	];
	const ON_VARIABLE = [undefined, "0", "1"];
	const PROJECTS = ["trusted, none", "trusted off", "trusted on elsewhere", "untrusted off elsewhere"] as const;
	/** An unrelated snapshot setting that's fine, or one that keeps the settings from resolving. */
	const COMPRESSION = [undefined, "bogus"];

	/** `snapshots.KEY` in a settings file, or `undefined` when the file or the key is missing. */
	function settingIn(file: string, key: string): unknown {
		const block = snapshotsIn(file);
		return typeof block === "object" && block !== null ? (block as Record<string, unknown>)[key] : undefined;
	}

	/** What the settings files hold, as text, so a refusal can be checked to leave them byte for byte. */
	function files(ws: Workspace): readonly string[] {
		return [ws.globalFile, ws.projectFile].map((file) => (existsSync(file) ? readFileSync(file, "utf8") : ""));
	}

	// One test per sources value, so each stays well inside its time budget on a slow Windows runner. The line `on` ends
	// with is checked against what precedence says applies; the tests above compare it with `status` itself, which on
	// Windows takes seconds a call.
	for (const sources of SOURCES) {
		test(`each refuses exactly when its file is left out or untrusted, writes only on success, and says what is true (ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=${sources ?? "unset"})`, async () => {
			for (const onVariable of ON_VARIABLE) {
				for (const [project, compression] of PROJECTS.flatMap((p) => COMPRESSION.map((c) => [p, c] as const))) {
					const ws = newWorkspace();
					if (project === "trusted, none") new ProjectTrustStore(ws.agentDir).set(ws.cwd, true);
					if (project === "trusted off") trustedProject(ws, { on: false });
					if (project === "trusted on elsewhere") trustedProject(ws, { on: true, storage: ws.otherStorageUrl });
					if (project === "untrusted off elsewhere") {
						mkdirSync(join(ws.cwd, ".atomic"), { recursive: true });
						writeFileSync(
							ws.projectFile,
							JSON.stringify({ snapshots: { on: false, storage: ws.otherStorageUrl } }),
						);
					}
					const env: NodeJS.ProcessEnv = {
						...(sources !== undefined ? { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: sources } : {}),
						...(onVariable !== undefined ? { ATOMIC_SNAPSHOTS: onVariable } : {}),
						...(compression !== undefined ? { ATOMIC_SNAPSHOTS_COMPRESSION: compression } : {}),
					};
					const allowed = (source: string) => sources === undefined || sources.split(",").includes(source);
					const commands = [
						["on", "--storage", ws.storageUrl],
						["on", "--project", "--storage", ws.storageUrl],
						["off"],
						["off", "--project"],
						["storage", ws.storageUrl],
						["storage", "--project", ws.storageUrl],
					];
					for (const args of commands) {
						const where = `${args.join(" ")} | sources=${sources} ATOMIC_SNAPSHOTS=${onVariable} project=${project} ATOMIC_SNAPSHOTS_COMPRESSION=${compression}`;
						const toProject = args.includes("--project");
						const before = files(ws);
						const run = await cli(ws, args, env);
						const shown = `${where}\n${[...run.out, ...run.err].join("\n")}`;
						assert.ok(![...run.out, ...run.err].some((line) => line.includes("undefined")), shown);

						const leftOut = !allowed(toProject ? "project" : "user");
						const untrusted = toProject && project === "untrusted off elsewhere";
						assert.equal(run.code, leftOut || untrusted ? 1 : 0, shown);
						if (run.code !== 0) {
							assert.deepEqual(files(ws), before, shown);
							assert.deepEqual(run.out, [], shown);
							// Each fix the refusal offers makes the command work. Only the project's trust can still stop the same
							// command once its file is read, and that refusal says so.
							const refusal = run.err[0]!;
							const sourcesFix = /\(ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=([a-z,]+)\)/u.exec(refusal);
							assert.equal(sourcesFix !== null, leftOut, shown);
							const retries: [readonly string[], NodeJS.ProcessEnv, boolean][] = [];
							if (sourcesFix !== null) {
								retries.push([args, { ...env, ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: sourcesFix[1] }, untrusted]);
							}
							if (refusal.includes("add --project")) {
								retries.push([[args[0]!, "--project", ...args.slice(1)], env, false]);
							}
							if (refusal.includes("leave out --project")) {
								retries.push([args.filter((arg) => arg !== "--project"), env, false]);
							}
							for (const [retryArgs, retryEnv, mayMeetTrust] of retries) {
								const retry = await cli(ws, retryArgs, retryEnv);
								const trustRefusal = retry.err[0]?.startsWith("Error: This project is not trusted") === true;
								assert.ok(
									retry.code === 0 || (mayMeetTrust && trustRefusal),
									`${shown}\nretry: ${retryArgs.join(" ")} ${JSON.stringify(retryEnv)}\n${retry.err.join("\n")}`,
								);
							}
							continue;
						}

						// What applies here, by precedence: the environment, then trusted project settings, then user settings.
						const projectRead = project !== "untrusted off elsewhere" && allowed("project");
						const envOn = allowed("env") && onVariable !== undefined ? onVariable === "1" : undefined;
						const projectOn = projectRead ? settingIn(ws.projectFile, "on") : undefined;
						const appliedOn =
							envOn ?? projectOn ?? (allowed("user") ? settingIn(ws.globalFile, "on") : undefined);
						const appliedStorage =
							(projectRead ? settingIn(ws.projectFile, "storage") : undefined) ??
							(allowed("user") ? settingIn(ws.globalFile, "storage") : undefined);

						const savedIn = toProject ? ws.projectFile : ws.globalFile;
						const storageOverridden = args.includes(ws.storageUrl) && appliedStorage !== ws.storageUrl;
						assert.equal(run.out[0]!.includes("set another storage here"), storageOverridden, shown);
						if (args[0] === "storage") {
							assert.equal(settingIn(savedIn, "storage"), ws.storageUrl, shown);
							continue;
						}
						const wanted = args[0] === "on";
						assert.equal(settingIn(savedIn, "on"), wanted, shown);
						const overridden = appliedOn !== wanted;
						const kept = `snapshots ${wanted ? "off" : "on"} here`;
						const by =
							envOn !== undefined
								? `ATOMIC_SNAPSHOTS=${onVariable} in this shell keeps ${kept}; unset it to use the setting.`
								: `The project settings in ${ws.projectFile} keep ${kept};`;
						assert.equal(run.out[0]!.includes(by), overridden, shown);
						const unresolved = wanted && compression !== undefined && allowed("env");
						assert.equal(
							run.out[0]!.startsWith("Saved snapshots"),
							overridden || storageOverridden || unresolved,
							shown,
						);
						assert.equal(
							run.err.some((line) => line.startsWith("Warning: Atomic can't read the snapshot settings")),
							unresolved,
							shown,
						);
						if (wanted) {
							const label =
								envOn !== undefined
									? "environment variable"
									: projectOn !== undefined
										? `project settings: ${ws.projectFile}`
										: `global settings: ${ws.globalFile}`;
							if (appliedOn && !unresolved) {
								// Saving here: `on` ends with its mount check, in whichever image folder the sources allow.
								assert.match(run.out.at(-1)!, /^Mount check: ok /u, shown);
							} else {
								const last = !appliedOn
									? `Snapshots: off (${label})`
									: `Requested: on (${label}) · Storage: invalid (invalid-setting) · Snapshots: off, nothing is being saved`;
								assert.equal(run.out.at(-1), last, shown);
							}
						}
					}
				}
			}
		});
	}
});
