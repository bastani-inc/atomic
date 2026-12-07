import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
	prepared: [] as Record<string, unknown>[],
	prepareResult: undefined as unknown,
	progress: [] as unknown[],
	ensured: [] as unknown[],
	ensureResult: undefined as unknown,
	verified: [] as unknown[],
	verifyResult: undefined as unknown,
	host: [] as [string, Record<string, unknown>][],
	hostResult: {} as Record<string, unknown>,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	const hostStep = (name: string) => async (options: Record<string, unknown>) => {
		stubs.host.push([name, options]);
		return stubs.hostResult[name];
	};
	return {
		...actual,
		prepareSnapshotBaseInternal: async (options: Record<string, unknown>) => {
			stubs.prepared.push(options);
			const onProgress = options.onProgress as ((step: unknown) => void) | undefined;
			for (const step of stubs.progress) onProgress?.(step);
			return stubs.prepareResult;
		},
		ensureSnapshotBaseInternal: async (options: unknown) => {
			stubs.ensured.push(options);
			return stubs.ensureResult;
		},
		checkpointSnapshotBase: hostStep("checkpoint"),
		publishSnapshotBaseFromHandle: hostStep("publish"),
		releaseSnapshotBaseCheckpoint: hostStep("release"),
		fetchSnapshotBase: hostStep("fetch"),
	};
});

vi.mock("../../packages/coding-agent/src/core/snapshots/base-image.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/base-image.js")>();
	return {
		...actual,
		verifyLocalBaseCache: async (dir: string, options: unknown) => {
			stubs.verified.push([dir, options]);
			return stubs.verifyResult;
		},
	};
});

const { runSnapshotsCommand } = await import("../../packages/coding-agent/src/cli/snapshots-command.js");

const BASE = {
	baseId: "base-1",
	imageFormat: "raw",
	compactBytes: 3 * 1024 * 1024,
	head: "0123456789abcdef0123",
};
const USAGE = 'Run "atomic snapshots --help" for usage.';
const HOST_USAGE = 'Run "atomic snapshots host --help" for usage.';

describe("atomic snapshots base and its host steps", () => {
	let root: string;
	let agentDir: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "atomic-base-cli-"));
		agentDir = join(root, "agent");
		await mkdir(agentDir, { recursive: true });
		stubs.prepared.length = 0;
		stubs.progress.length = 0;
		stubs.ensured.length = 0;
		stubs.verified.length = 0;
		stubs.host.length = 0;
		stubs.prepareResult = { base: BASE, localBasePath: "/cache/base-1.img", reused: false };
		stubs.ensureResult = { base: BASE, localBasePath: "/cache/base-1.img", cacheHit: true };
		stubs.verifyResult = { cached: 0, checked: 0, valid: 0, evicted: 0 };
		stubs.hostResult = {
			checkpoint: { handle: "h-1", attestation: { kind: "test" } },
			publish: { base: BASE, reused: false },
			release: { alreadyReleased: false },
			fetch: { base: BASE, path: "/srv/bases/base-1.img", alreadyPresent: false },
		};
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	const run = async (args: readonly string[], env: NodeJS.ProcessEnv = {}) => {
		const out: string[] = [];
		const err: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd: root,
			agentDir,
			env,
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
		});
		return { code, out, err };
	};
	const usage = (message: string, pointer = USAGE) => ({ code: 2, out: [], err: [`Error: ${message}. ${pointer}`] });
	const withoutFunctions = (options: Record<string, unknown>) =>
		Object.fromEntries(
			Object.entries(options).filter(([, value]) => typeof value !== "function" && !(value instanceof AbortSignal)),
		);

	it("-h, --help and no action print the help, and a host step prints the host help", async () => {
		const help = (await run(["--help"])).out;
		const hostHelp = (await run(["host", "--help"])).out;
		assert.ok(help[0]?.startsWith("Usage:"), help[0]);
		assert.ok(hostHelp[0]?.startsWith("Usage:"), hostHelp[0]);
		assert.notDeepEqual(help, hostHelp);
		for (const args of [["base"], ["base", "-h"], ["base", "--help"], ["base", "create", "-h"]]) {
			assert.deepEqual(await run(args), { code: 0, out: help, err: [] }, args.join(" "));
		}
		for (const args of [
			["host", "verify", "-h"],
			["host", "ensure", "-h"],
			["host", "ensure", "base-1", "-h"],
			["host", "seed", "base-1", "--help"],
			["host", "fetch", "-h"],
			["host", "fetch", "--help"],
			["host", "fetch", "base-1", "--help"],
			["host", "checkpoint", "-h"],
			["host", "publish", "--help"],
		]) {
			assert.deepEqual(await run(args), { code: 0, out: hostHelp, err: [] }, args.join(" "));
		}
		assert.equal(stubs.prepared.length + stubs.ensured.length + stubs.verified.length + stubs.host.length, 0);
	});

	it("the host steps have one spelling, under snapshots host", async () => {
		for (const action of ["verify", "ensure", "seed", "checkpoint", "publish", "release", "fetch"]) {
			assert.deepEqual(
				await run(["base", action, "base-1"]),
				usage(`Unknown "atomic snapshots base" action "${action}"; expected create`),
				action,
			);
		}
		assert.deepEqual(
			await run(["base", "unpack"]),
			usage('Unknown "atomic snapshots base" action "unpack"; expected create'),
		);
	});

	it("create passes every option it was given, and only those", async () => {
		const result = await run([
			"base",
			"create",
			"--repo",
			"https://example.com/r.git",
			"--ref",
			"main",
			"--source-image",
			"/images/source.img",
			"--size",
			"4096",
			"--env-hash",
			"env-1",
			"--storage",
			"file:///srv/store",
			"--credential-file",
			"/creds/store.json",
			"--base-storage",
			"file:///srv/bases",
			"--base-credential-file",
			"/creds/bases.json",
			"--json",
		]);
		assert.equal(result.code, 0, result.err.join("\n"));
		assert.deepEqual(stubs.prepared, [
			{
				repoUrl: "https://example.com/r.git",
				ref: "main",
				sourceImagePath: "/images/source.img",
				imageSizeBytes: 4096,
				envHash: "env-1",
				agentDir,
				env: {},
				cli: {
					storage: "file:///srv/store",
					credentialFile: "/creds/store.json",
					baseStorage: "file:///srv/bases",
					baseCredentialFile: "/creds/bases.json",
				},
			},
		]);
		assert.deepEqual(JSON.parse(result.out.join("\n")), {
			base: BASE,
			localBasePath: "/cache/base-1.img",
			reused: false,
		});

		stubs.prepared.length = 0;
		await run(["base", "create", "--snapshots-base-storage", "file:///b", "--snapshots-base-credential-file", "x"]);
		assert.deepEqual(stubs.prepared[0]?.cli, { baseStorage: "file:///b", baseCredentialFile: "x" });
		stubs.prepared.length = 0;
		await run(["base", "create"]);
		assert.deepEqual(withoutFunctions(stubs.prepared[0]!), {
			repoUrl: undefined,
			ref: undefined,
			sourceImagePath: undefined,
			imageSizeBytes: undefined,
			envHash: undefined,
			agentDir,
			env: {},
			cli: {},
		});
	});

	it("create refuses a --size that isn't a positive whole number of bytes that fits", async () => {
		for (const raw of ["0", "1.5", "a1", "1a", " 12", "12 ", "1e3", "9007199254740993"]) {
			assert.deepEqual(
				await run(["base", "create", "--size", raw]),
				usage(`Invalid --size value "${raw}": expected a positive whole number of bytes`),
				raw,
			);
		}
		assert.equal(stubs.prepared.length, 0);
		await run(["base", "create", "--size", "1"]);
		assert.equal(stubs.prepared[0]?.imageSizeBytes, 1);
	});

	it("create prints each step on stderr as it starts and what it made or reused, unless --json", async () => {
		stubs.progress.push(
			{ phase: "copying-image" },
			{ phase: "creating-image", bytes: 2 * 1024 * 1024 },
			{ phase: "creating-image" },
			{ phase: "checking-out" },
			{ phase: "running-setup" },
			{ phase: "reusing", baseId: "base-0" },
			{ phase: "hashing" },
			{ phase: "packing" },
			{ phase: "uploading", bytes: 1024 },
			{ phase: "uploading" },
			{ phase: "caching" },
		);
		assert.deepEqual(await run(["base", "create"]), {
			code: 0,
			out: ["created base base-1 (raw, 3 MiB stored, cached at /cache/base-1.img)"],
			err: [
				"Copying the source image...",
				"Creating a 2 MiB disk image...",
				"Creating a 0 B disk image...",
				"Checking out the repository...",
				"Running setup in the image...",
				"Base base-0 already holds this; reusing it...",
				"Hashing the image (it reads the whole image, so a large one takes a while)...",
				"Packing the image for upload...",
				"Uploading 1.0 KiB...",
				"Uploading 0 B...",
				"Caching the base on this machine...",
			],
		});

		stubs.progress.length = 0;
		stubs.progress.push({ phase: "checking-out" });
		stubs.prepareResult = { base: BASE, localBasePath: "/cache/base-1.img", reused: true };
		assert.deepEqual(await run(["base", "create", "--repo", "https://example.com/r.git", "--ref", "v2"]), {
			code: 0,
			out: [
				"reused base base-1, prepared before from commit 0123456789ab (raw, 3 MiB stored, cached at /cache/base-1.img)",
			],
			err: ["Checking out https://example.com/r.git at v2..."],
		});
		assert.deepEqual((await run(["base", "create", "--repo", "/src/repo"])).err, ["Checking out /src/repo..."]);

		stubs.prepareResult = {
			base: { ...BASE, head: undefined },
			localBasePath: "/cache/base-1.img",
			reused: true,
		};
		stubs.prepared.length = 0;
		assert.deepEqual((await run(["base", "create", "--json"])).err, []);
		assert.equal("onProgress" in stubs.prepared[0]!, false);
		assert.deepEqual((await run(["base", "create"])).out, [
			"reused base base-1, prepared before (raw, 3 MiB stored, cached at /cache/base-1.img)",
		]);
	});

	it("an unknown option is a usage error naming the command as it was spelled", async () => {
		assert.deepEqual(
			await run(["base", "create", "--worktree-x"]),
			usage('Unknown option for "atomic snapshots base create": --worktree-x'),
		);
		assert.deepEqual(
			await run(["host", "verify", "--deep"]),
			usage('Unknown option for "atomic snapshots host verify": --deep', HOST_USAGE),
		);
		assert.deepEqual(
			await run(["host", "ensure", "base-1", "--deep"]),
			usage('Unknown option for "atomic snapshots host ensure": --deep', HOST_USAGE),
		);
		assert.deepEqual(
			await run(["host", "seed", "base-1", "--verify-base"]),
			usage('Unknown option for "atomic snapshots host seed": --verify-base', HOST_USAGE),
		);
		assert.deepEqual(
			await run(["host", "checkpoint", "--handle", "h-1"]),
			usage('Unknown option for "atomic snapshots host checkpoint": --handle', HOST_USAGE),
		);
		for (const [step, option] of [
			["publish", "--image"],
			["checkpoint", "--output"],
			["publish", "--expect-raw-sha256"],
			["release", "--expect-compact-sha256"],
			["release", "--env-hash"],
			["checkpoint", "--repo-url"],
			["release", "--head"],
			["checkpoint", "--blueprint-hash"],
			["release", "--compression"],
			["publish", "--mount-helper-image-dir"],
		] as const) {
			assert.deepEqual(
				await run(["host", step, option, "x"]),
				usage(`Unknown option for "atomic snapshots host ${step}": ${option}`, HOST_USAGE),
				`${step} ${option}`,
			);
		}
		assert.equal(stubs.host.length, 0);
	});

	it("verify says how many cached bases it checked and which aren't due, in the singular and plural", async () => {
		const cacheDir = join(agentDir, "snapshot-bases");
		assert.deepEqual(await run(["host", "verify"]), {
			code: 0,
			out: [`No base images are cached in ${cacheDir}.`],
			err: [],
		});
		assert.deepEqual(stubs.verified, [[cacheDir, { all: false }]]);

		const checked = (cached: number, checkedCount: number) =>
			`Checked ${checkedCount} of ${cached} cached base image(s) in ${cacheDir}: 1 intact, 1 removed because they no longer matched their recorded hash (they are downloaded again when needed).`;
		stubs.verifyResult = { cached: 3, checked: 2, valid: 1, evicted: 1 };
		assert.deepEqual((await run(["host", "verify"])).out, [
			`${checked(3, 2)} 1 was checked in the last 24 hours and isn't due yet; run \`atomic snapshots host verify --all\` to check it now.`,
		]);
		stubs.verifyResult = { cached: 4, checked: 2, valid: 1, evicted: 1 };
		assert.deepEqual((await run(["host", "verify"])).out, [
			`${checked(4, 2)} 2 were checked in the last 24 hours and aren't due yet; run \`atomic snapshots host verify --all\` to check them now.`,
		]);
		stubs.verifyResult = { cached: 2, checked: 2, valid: 1, evicted: 1 };
		stubs.verified.length = 0;
		assert.deepEqual((await run(["host", "verify", "--all"])).out, [checked(2, 2)]);
		assert.deepEqual(stubs.verified, [[cacheDir, { all: true }]]);

		assert.deepEqual(JSON.parse((await run(["host", "verify", "--json"])).out.join("\n")), {
			baseCacheDir: cacheDir,
			cached: 2,
			checked: 2,
			valid: 1,
			evicted: 1,
		});

		await writeFile(join(agentDir, "settings.json"), JSON.stringify({ snapshots: { on: true } }));
		const onWithoutStorage = await run(["host", "verify"]);
		assert.deepEqual([onWithoutStorage.code, onWithoutStorage.err], [0, []]);
	});

	it("ensure and seed need a base, pass the options they were given, and say where the base is", async () => {
		assert.deepEqual(
			await run(["host", "ensure"]),
			usage('"atomic snapshots host ensure" needs a base ID', HOST_USAGE),
		);
		assert.deepEqual(await run(["host", "seed", "--json"]), {
			code: 2,
			out: [
				JSON.stringify(
					{
						error: {
							code: "usage",
							message: `"atomic snapshots host seed" needs a base image file or base ID. ${HOST_USAGE}`,
						},
					},
					null,
					2,
				),
			],
			err: [],
		});

		const full = await run([
			"host",
			"ensure",
			"base-1",
			"--verify-base",
			"--storage",
			"file:///srv/store",
			"--credential-file",
			"/creds/store.json",
			"--base-storage",
			"file:///srv/bases",
			"--base-credential-file",
			"/creds/bases.json",
		]);
		assert.deepEqual(full, { code: 0, out: ["ensured base base-1 (cache hit) at /cache/base-1.img"], err: [] });
		assert.deepEqual(stubs.ensured, [
			{
				baseId: "base-1",
				verifyBase: true,
				agentDir,
				env: {},
				cli: {
					storage: "file:///srv/store",
					credentialFile: "/creds/store.json",
					baseStorage: "file:///srv/bases",
					baseCredentialFile: "/creds/bases.json",
				},
			},
		]);

		stubs.ensured.length = 0;
		stubs.ensureResult = { base: BASE, localBasePath: "/cache/base-1.img", cacheHit: false };
		assert.deepEqual((await run(["host", "seed", "base-1"])).out, [
			"ensured base base-1 (downloaded) at /cache/base-1.img",
		]);
		assert.deepEqual(stubs.ensured, [{ baseId: "base-1", verifyBase: false, agentDir, env: {}, cli: {} }]);
		assert.deepEqual(JSON.parse((await run(["host", "ensure", "base-1", "--json"])).out.join("\n")), {
			base: BASE,
			localBasePath: "/cache/base-1.img",
			cacheHit: false,
		});

		const image = join(root, "base.img");
		await writeFile(image, "image");
		const seeded = await run(["host", "seed", image, "--base-storage", "file:///srv/bases"]);
		assert.deepEqual(seeded, { code: 0, out: ["seeded base base-1 at /cache/base-1.img"], err: [] });
		assert.deepEqual(stubs.prepared, [
			{ sourceImagePath: image, agentDir, env: {}, cli: { baseStorage: "file:///srv/bases" } },
		]);
		assert.deepEqual(JSON.parse((await run(["host", "seed", image, "--json"])).out.join("\n")), {
			base: BASE,
			localBasePath: "/cache/base-1.img",
		});

		stubs.prepared.length = 0;
		await run([
			"host",
			"seed",
			image,
			"--storage",
			"file:///srv/store",
			"--credential-file",
			"/creds/store.json",
			"--base-credential-file",
			"/creds/bases.json",
		]);
		await run(["host", "seed", image]);
		assert.deepEqual(
			stubs.prepared.map((options) => options.cli),
			[
				{
					storage: "file:///srv/store",
					credentialFile: "/creds/store.json",
					baseCredentialFile: "/creds/bases.json",
				},
				{},
			],
		);
	});

	it("checkpoint needs an image, takes only the helper options, and prints the handle and the next commands", async () => {
		assert.deepEqual(
			await run(["host", "checkpoint"]),
			usage('"atomic snapshots host checkpoint" needs --image <path>', HOST_USAGE),
		);
		const result = await run([
			"host",
			"checkpoint",
			"--image",
			"/srv/images/b.img",
			"--mount-helper",
			"/run/helper.sock",
			"--mount-helper-image-dir",
			"/srv/images",
		]);
		assert.deepEqual(result, {
			code: 0,
			out: [
				'checkpoint kept by the mount helper as "h-1"',
				"Publish it with `atomic snapshots host publish --handle '\"h-1\"'`, or let the helper delete it with `atomic snapshots host release --handle '\"h-1\"'`.",
			],
			err: [],
		});
		assert.deepEqual(
			stubs.host.map(([step, options]) => [step, withoutFunctions(options)]),
			[
				[
					"checkpoint",
					{
						cli: { mountHelper: "/run/helper.sock", mountHelperImageDir: "/srv/images" },
						agentDir,
						env: {},
						imagePath: "/srv/images/b.img",
					},
				],
			],
		);
		assert.ok(stubs.host[0]![1].signal instanceof AbortSignal);
		assert.deepEqual(JSON.parse((await run(["host", "checkpoint", "--image", "/i.img", "--json"])).out.join("\n")), {
			handle: "h-1",
			attestation: { kind: "test" },
		});
		stubs.hostResult.checkpoint = {};
		assert.equal(
			(await run(["host", "checkpoint", "--image", "/i.img"])).out[0],
			"checkpoint kept by the mount helper as null",
		);
		for (const option of ["--storage", "--credential-file", "--base-storage", "--base-credential-file"]) {
			assert.deepEqual(
				await run(["host", "checkpoint", "--image", "/i.img", option, "x"]),
				usage(`Unknown option for "atomic snapshots host checkpoint": ${option}`, HOST_USAGE),
				option,
			);
		}
	});

	it("publish and release need a handle, read it as JSON or text, and say what happened", async () => {
		assert.deepEqual(
			await run(["host", "publish"]),
			usage('"atomic snapshots base publish" needs --handle <handle>', HOST_USAGE),
		);
		assert.deepEqual(
			await run(["host", "release"]),
			usage('"atomic snapshots base release" needs --handle <handle>', HOST_USAGE),
		);

		const published = await run([
			"host",
			"publish",
			"--handle",
			'{"id":"h-1"}',
			"--env-hash",
			"env-1",
			"--repo-url",
			"https://example.com/r.git",
			"--head",
			"abc123",
			"--blueprint-hash",
			"bp-1",
			"--compression",
			"none",
			"--mount-helper",
			"/run/helper.sock",
			"--storage",
			"file:///srv/store",
			"--credential-file",
			"/creds/store.json",
			"--base-storage",
			"file:///srv/bases",
			"--base-credential-file",
			"/creds/bases.json",
		]);
		assert.deepEqual(published, { code: 0, out: ["published base base-1 (raw, 3 MiB stored)"], err: [] });
		assert.deepEqual(withoutFunctions(stubs.host[0]![1]), {
			cli: {
				compression: "none",
				mountHelper: "/run/helper.sock",
				storage: "file:///srv/store",
				credentialFile: "/creds/store.json",
				baseStorage: "file:///srv/bases",
				baseCredentialFile: "/creds/bases.json",
			},
			agentDir,
			env: {},
			handle: { id: "h-1" },
			envHash: "env-1",
			repoUrl: "https://example.com/r.git",
			head: "abc123",
			blueprintHash: "bp-1",
		});
		stubs.hostResult.publish = { base: BASE, reused: true };
		assert.deepEqual((await run(["host", "publish", "--handle", "h-2"])).out, [
			"base already published base-1 (raw, 3 MiB stored)",
		]);
		assert.equal(stubs.host[1]![1].handle, "h-2");
		assert.deepEqual(JSON.parse((await run(["host", "publish", "--handle", "h-2", "--json"])).out.join("\n")), {
			base: BASE,
			reused: true,
		});

		stubs.host.length = 0;
		assert.deepEqual(await run(["host", "release", "--handle", '"h-1"', "--mount-helper", "/run/helper.sock"]), {
			code: 0,
			out: ["released"],
			err: [],
		});
		assert.deepEqual(withoutFunctions(stubs.host[0]![1]), {
			cli: { mountHelper: "/run/helper.sock" },
			agentDir,
			env: {},
			handle: "h-1",
		});
		stubs.hostResult.release = { alreadyReleased: true };
		assert.deepEqual((await run(["host", "release", "--handle", "h-1"])).out, [
			"the mount helper had already released it",
		]);
		assert.deepEqual(JSON.parse((await run(["host", "release", "--handle", "h-1", "--json"])).out.join("\n")), {
			alreadyReleased: true,
		});
		assert.deepEqual(
			await run(["host", "release", "--handle", "h-1", "--storage", "file:///srv/store"]),
			usage('Unknown option for "atomic snapshots host release": --storage', HOST_USAGE),
		);
	});

	it("fetch needs a base, an output and the raw SHA-256, and says whether it fetched the base", async () => {
		assert.deepEqual(
			await run(["host", "fetch"]),
			usage('"atomic snapshots host fetch" needs a base ID', HOST_USAGE),
		);
		assert.deepEqual(
			await run(["host", "fetch", "--output", "/o.img"]),
			usage('"atomic snapshots host fetch" needs a base ID', HOST_USAGE),
		);
		const needs = usage(
			'"atomic snapshots host fetch" needs --output <path> and --expect-raw-sha256 <hex>',
			HOST_USAGE,
		);
		assert.deepEqual(await run(["host", "fetch", "base-1"]), needs);
		assert.deepEqual(await run(["host", "fetch", "base-1", "--output", "/o.img"]), needs);
		assert.deepEqual(await run(["host", "fetch", "base-1", "--expect-raw-sha256", "aa"]), needs);
		assert.equal(stubs.host.length, 0);

		const fetched = await run([
			"host",
			"fetch",
			"base-1",
			"--output",
			"/srv/bases/base-1.img",
			"--expect-raw-sha256",
			"aa",
			"--expect-compact-sha256",
			"bb",
			"--storage",
			"file:///srv/store",
			"--base-storage",
			"file:///srv/bases",
		]);
		assert.deepEqual(fetched, { code: 0, out: ["fetched base base-1 at /srv/bases/base-1.img"], err: [] });
		assert.deepEqual(withoutFunctions(stubs.host[0]![1]), {
			cli: { storage: "file:///srv/store", baseStorage: "file:///srv/bases" },
			agentDir,
			env: {},
			output: "/srv/bases/base-1.img",
			expected: { baseId: "base-1", rawSha256: "aa", compactSha256: "bb" },
		});
		stubs.hostResult.fetch = { base: BASE, path: "/srv/bases/base-1.img", alreadyPresent: true };
		assert.deepEqual(
			(await run(["host", "fetch", "base-1", "--output", "/o.img", "--expect-raw-sha256", "aa"])).out,
			["already in place base base-1 at /srv/bases/base-1.img"],
		);
		assert.deepEqual(stubs.host[1]![1].expected, { baseId: "base-1", rawSha256: "aa" });
		assert.deepEqual(
			JSON.parse(
				(
					await run(["host", "fetch", "base-1", "--output", "/o.img", "--expect-raw-sha256", "aa", "--json"])
				).out.join("\n"),
			),
			{ base: BASE, path: "/srv/bases/base-1.img", alreadyPresent: true },
		);
		assert.deepEqual(
			await run(["host", "fetch", "base-1", "--mount-helper", "/run/helper.sock"]),
			usage('Unknown option for "atomic snapshots host fetch": --mount-helper', HOST_USAGE),
		);
	});
});
