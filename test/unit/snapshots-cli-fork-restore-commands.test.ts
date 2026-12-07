import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { parseSnapshotStorageUrl } from "../../packages/coding-agent/src/core/snapshot-storage/url.ts";

type Call = Record<string, unknown>;

// collect checks its storage flag as a URL, so it must name an absolute folder on this platform (with a drive on Windows).
const STORE = pathToFileURL(resolve("/srv/store")).href;
/** A local storage URL as the settings resolver writes it, on this platform: what a suggested command names. */
const SRV_STORE = parseSnapshotStorageUrl(pathToFileURL(resolve("/srv/store")).href).canonicalUrl;
const SRV_BASES = parseSnapshotStorageUrl(pathToFileURL(resolve("/srv/bases")).href).canonicalUrl;

const stubs = vi.hoisted(() => ({
	calls: [] as [string, Record<string, unknown>][],
	results: {} as Record<string, unknown[]>,
	during: undefined as (() => void) | undefined,
	closed: 0,
}));

function next(name: string): unknown {
	const queue = stubs.results[name] ?? [];
	const result = queue.length > 1 ? queue.shift() : queue[0];
	if (result instanceof Error) throw result;
	return result;
}

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	const stub = (name: string) => async (options: Record<string, unknown>) => {
		stubs.calls.push([name, options]);
		stubs.during?.();
		return next(name);
	};
	return {
		...actual,
		forkSnapshotInternal: stub("fork"),
		restoreSnapshotInternal: stub("restore"),
		detachSnapshotImage: stub("detach"),
	};
});

vi.mock("../../packages/coding-agent/src/core/snapshot-storage/index.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshot-storage/index.js")>();
	return {
		...actual,
		openSnapshotObjectStore: async (options: Record<string, unknown>) => {
			stubs.calls.push(["open", options]);
			return {
				url: "file:///srv/store",
				close: async () => {
					stubs.closed += 1;
				},
			};
		},
		collectSnapshotStoreGarbage: async (_store: unknown, options: Record<string, unknown>) => {
			stubs.calls.push(["collect", options]);
			return next("collect");
		},
	};
});

const { runSnapshotsCommand } = await import("../../packages/coding-agent/src/cli/snapshots-command.js");
const { SnapshotError, changeFolderCommand, commandInFolder, mountedAgainText, quoteShellWord } = await import(
	"../../packages/coding-agent/src/core/snapshots/index.js"
);
const { SnapshotStoreError } = await import("../../packages/coding-agent/src/core/snapshot-storage/index.js");

const USAGE = 'Run "atomic snapshots --help" for usage.';
const HOST_USAGE = 'Run "atomic snapshots host --help" for usage.';
const RAW = "a".repeat(64);

function withoutFunctions(options: Call): Call {
	return Object.fromEntries(
		Object.entries(options).filter(([, value]) => typeof value !== "function" && !(value instanceof AbortSignal)),
	);
}

describe("atomic snapshots fork, restore, detach and cleanup: what they pass and what they print", () => {
	let root: string;
	let cwd: string;
	let agentDir: string;
	let listeners: ((signal: "SIGTERM" | "SIGINT") => void)[];

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "atomic-fork-restore-cli-"));
		cwd = join(root, "wt");
		agentDir = join(root, "agent");
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		stubs.calls.length = 0;
		stubs.results = {};
		stubs.during = undefined;
		stubs.closed = 0;
		listeners = [];
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	const run = async (args: readonly string[], env: NodeJS.ProcessEnv = {}) => {
		const out: string[] = [];
		const err: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd,
			agentDir,
			env,
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
			signals: { on: (_event, listener) => listeners.push(listener), off: () => undefined },
		});
		return { code, out, err };
	};
	const usage = (message: string, pointer = USAGE) => ({ code: 2, out: [], err: [`Error: ${message}. ${pointer}`] });
	const callsTo = (name: string) => stubs.calls.filter(([step]) => step === name).map(([, options]) => options);

	describe("fork", () => {
		const FORKED = {
			chain: "c2",
			generation: 1,
			snapshotId: "s1",
			baseId: "b1",
			forkedFrom: { chain: "c1", generation: 3, snapshotId: "s0" },
			ms: 1200,
		};

		it("passes every option it was given, and only those", async () => {
			stubs.results.fork = [FORKED];
			const result = await run([
				"fork",
				"--from-chain",
				"c1",
				"--generation",
				"3",
				"--chain",
				"c2",
				"--from-storage",
				"file:///srv/old",
				"--from-credential-file",
				"/creds/old.json",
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
				"--into",
				"/srv/into",
				"--image",
				"/img/wt.img",
				"--verify-base",
			]);
			assert.deepEqual(result, { code: 0, out: ["forked c1 gen 3 -> new chain c2 (s1 in 1.2 s)"], err: [] });
			assert.deepEqual(withoutFunctions(callsTo("fork")[0]!), {
				fromChain: "c1",
				generation: 3,
				snapshotId: undefined,
				chain: "c2",
				cwd: "/srv/into",
				into: "/srv/into",
				imagePath: "/img/wt.img",
				verifyBase: true,
				agentDir,
				env: {},
				fromCli: { storage: "file:///srv/old", credentialFile: "/creds/old.json" },
				cli: {
					chain: "c2",
					storage: "file:///srv/store",
					credentialFile: "/creds/store.json",
					baseStorage: "file:///srv/bases",
					baseCredentialFile: "/creds/bases.json",
					mountHelper: "/run/helper.sock",
				},
			});

			await run(["fork", "--from-chain", "c1", "--snapshot", "s0", "--from-storage", "file:///srv/old"]);
			await run(["fork", "--new-chain"]);
			assert.deepEqual(
				callsTo("fork")
					.slice(1)
					.map((options) => withoutFunctions(options)),
				[
					{
						fromChain: "c1",
						generation: undefined,
						snapshotId: "s0",
						chain: undefined,
						imagePath: undefined,
						verifyBase: false,
						agentDir,
						env: {},
						fromCli: { storage: "file:///srv/old" },
						cli: {},
					},
					{
						newChain: true,
						cwd,
						generation: undefined,
						snapshotId: undefined,
						chain: undefined,
						imagePath: undefined,
						verifyBase: false,
						agentDir,
						env: {},
						cli: {},
					},
				],
			);
		});

		it("needs a source chain or --new-chain, and --from-storage for a source credential file", async () => {
			assert.deepEqual(
				await run(["fork"]),
				usage('"atomic snapshots fork" needs --from-chain <chain-id> or --new-chain'),
			);
			assert.deepEqual(
				await run(["fork", "--from-chain", "c1", "--from-credential-file", "/creds/old.json"]),
				usage("--from-credential-file needs --from-storage <url>"),
			);
			assert.deepEqual(await run(["fork", "--bogus"]), usage('Unknown option for "atomic snapshots fork": --bogus'));
			assert.equal(callsTo("fork").length, 0);
		});

		it("--new-chain says what it saved, with the edits it carried over, and retries without a quick copy", async () => {
			stubs.results.fork = [
				new SnapshotError({ code: "no-quick-copy", message: "no quick copy", retryable: false }),
				FORKED,
			];
			const restoreHint = "restore it elsewhere with: atomic snapshots restore --chain c2 --into <empty-folder>";
			assert.deepEqual(await run(["fork", "--new-chain"]), {
				code: 0,
				out: [
					`Saved this worktree's current files, edits since generation 3 of chain c1 included, as generation 1 of the new chain c2 (s1 in 1.2 s). This worktree now saves to c2; ${restoreHint}`,
				],
				err: [],
			});
			assert.deepEqual(
				callsTo("fork").map((options) => options.detachToSave),
				[undefined, true],
			);

			stubs.results.fork = [{ ...FORKED, forkedFrom: { chain: "c1", generation: 0, snapshotId: "" }, ms: 40 }];
			assert.deepEqual((await run(["fork", "--new-chain"])).out, [
				`Saved this worktree's current files as generation 1 of the new chain c2 (s1 in 40 ms). This worktree now saves to c2; ${restoreHint}`,
			]);

			stubs.calls.length = 0;
			stubs.results.fork = [
				new SnapshotError({ code: "no-quick-copy", message: "no quick copy", retryable: false }),
			];
			assert.deepEqual(await run(["fork", "--from-chain", "c1"]), {
				code: 1,
				out: [],
				err: ["Error (no-quick-copy): no quick copy"],
			});
			assert.equal(callsTo("fork").length, 1);
			stubs.results.fork = [new Error("disk gone")];
			assert.deepEqual((await run(["fork", "--new-chain"])).err, ["Error: disk gone"]);
		});

		it("a busy worktree is reworded for a new-chain fork, and not for a fork from another chain", async () => {
			const busy = new SnapshotError({
				code: "busy",
				message: "The worktree is busy, then save again.",
				retryable: true,
			});
			stubs.results.fork = [busy];
			assert.deepEqual((await run(["fork", "--from-chain", "c1"])).err, [
				"Error (busy): The worktree is busy, then save again.",
			]);
			assert.deepEqual((await run(["fork", "--new-chain"])).err, [
				"Error (busy): The worktree is busy, then run the fork again.",
			]);
			stubs.results.fork = [new SnapshotError({ code: "io", message: "then save again.", retryable: false })];
			assert.deepEqual((await run(["fork", "--new-chain"])).err, ["Error (io): then save again."]);
		});

		it("a fork it couldn't mount fails, and says how to mount it with the same options", async () => {
			stubs.results.fork = [
				{
					...FORKED,
					restored: {
						status: "conversation-only",
						why: "unmounted",
						message: "The image couldn't be attached.",
					},
				},
			];
			const into = join(root, "into");
			const args = [
				"fork",
				"--from-chain",
				"c1",
				"--into",
				into,
				"--storage",
				SRV_STORE,
				"--base-storage",
				SRV_BASES,
				"--image",
				"/img/wt.img",
				"--verify-base",
			];
			const mount = commandInFolder(
				dirname(into),
				`atomic snapshots restore ${[
					"--snapshots",
					"--chain",
					"c2",
					"--into",
					into,
					"--storage",
					SRV_STORE,
					"--base-storage",
					SRV_BASES,
					"--image",
					resolve("/img/wt.img"),
					"--verify-base",
				]
					.map((word) => quoteShellWord(word))
					.join(" ")}`,
			);
			const message = `Forked chain c1 generation 3 to the new chain c2 (s1), but its files couldn't be put in ${into}: The image couldn't be attached. Fix that, then run \`${mount}\`.`;
			assert.deepEqual(await run(args), { code: 1, out: [], err: [`Error (unmounted): ${message}`] });
			const json = await run([...args, "--json"]);
			assert.equal(json.code, 1);
			assert.deepEqual((JSON.parse(json.out.join("\n")) as { error: unknown }).error, {
				code: "unmounted",
				message,
				retryable: false,
			});
		});

		it("the mount command carries only the storage options the fork was given, from fork or restore", async () => {
			const unmounted = {
				...FORKED,
				restored: { status: "conversation-only", why: "unmounted", message: "The image couldn't be attached." },
			};
			const into = join(root, "into");
			const mountWith = (...words: string[]) =>
				commandInFolder(
					dirname(into),
					`atomic snapshots restore ${["--snapshots", "--chain", "c2", "--into", into, ...words]
						.map((word) => quoteShellWord(word))
						.join(" ")}`,
				);
			const said = (mount: string) => [
				`Error (unmounted): Forked chain c1 generation 3 to the new chain c2 (s1), but its files couldn't be put in ${into}: The image couldn't be attached. Fix that, then run \`${mount}\`.`,
			];
			stubs.results.fork = [unmounted];
			assert.deepEqual((await run(["fork", "--from-chain", "c1", "--into", into])).err, said(mountWith()));
			assert.deepEqual(
				(await run(["restore", "--from-chain", "c1", "--new-chain", "--into", into])).err,
				said(mountWith()),
			);
			assert.deepEqual(
				(
					await run([
						"restore",
						"--from-chain",
						"c1",
						"--new-chain",
						"--into",
						into,
						"--storage",
						SRV_STORE,
						"--base-storage",
						SRV_BASES,
					])
				).err,
				said(mountWith("--storage", SRV_STORE, "--base-storage", SRV_BASES)),
			);
		});
	});

	describe("restore", () => {
		const RESTORED = {
			status: "restored",
			chain: "c1",
			generation: 3,
			snapshotId: "s3",
			baseId: "b1",
			usedReflink: true,
			bytes: 1024,
			files: 2,
			omitted: [],
			ms: 2500,
		};

		it("passes every host option it was given, and only those", async () => {
			stubs.results.restore = [RESTORED];
			const into = join(root, "into");
			const result = await run([
				"host",
				"restore",
				"--chain",
				"c1",
				"--generation",
				"3",
				"--snapshots",
				"--verify-base",
				"--force",
				"--into",
				into,
				"--image",
				"/img/wt.img",
				"--expect",
				'{"slot":"s1"}',
				"--mount-helper",
				"/run/helper.sock",
				"--mount-helper-image-dir",
				"images",
				"--mount-helper-slot-dir",
				"slots",
				"--storage",
				"file:///srv/store",
				"--credential-file",
				"/creds/store.json",
				"--base-storage",
				"file:///srv/bases",
				"--base-credential-file",
				"/creds/bases.json",
				"--head-must-be",
				"4",
				"--skip-unacknowledged",
				"--expect-generation",
				"3",
				"--expect-base",
				"b1",
				"--expect-raw-sha256",
				RAW,
			]);
			assert.equal(result.code, 0, result.err.join("\n"));
			assert.deepEqual(withoutFunctions(callsTo("restore")[0]!), {
				cwd,
				generation: 3,
				snapshotId: undefined,
				into,
				imagePath: "/img/wt.img",
				expect: { slot: "s1" },
				expectCliValue: '{"slot":"s1"}',
				hostSurface: true,
				verifyBase: true,
				force: true,
				agentDir,
				env: {},
				headMustBe: 4,
				skipUnacknowledged: true,
				expectGeneration: 3,
				expectBase: { baseId: "b1", rawSha256: RAW },
				cli: {
					on: true,
					chain: "c1",
					storage: "file:///srv/store",
					credentialFile: "/creds/store.json",
					baseStorage: "file:///srv/bases",
					baseCredentialFile: "/creds/bases.json",
					mountHelper: "/run/helper.sock",
					mountHelperImageDir: join(cwd, "images"),
					mountHelperSlotDir: join(cwd, "slots"),
				},
			});

			await run(["restore", "--snapshot", "s3", "--no-snapshots"]);
			assert.deepEqual(withoutFunctions(callsTo("restore")[1]!), {
				cwd,
				generation: undefined,
				snapshotId: "s3",
				refuseOlderGeneration: true,
				into: undefined,
				imagePath: undefined,
				expect: undefined,
				verifyBase: false,
				force: false,
				agentDir,
				env: {},
				cli: { on: false },
			});
		});

		it("refuses --skip-unacknowledged without a head, and --new-chain without a source chain", async () => {
			assert.deepEqual(
				await run(["host", "restore", "--skip-unacknowledged"]),
				usage(
					"--skip-unacknowledged needs --head-must-be <n>: name the unacknowledged head you expect, so no other head is replaced",
					HOST_USAGE,
				),
			);
			assert.deepEqual(
				await run(["restore", "--new-chain"]),
				usage("--new-chain on restore needs --from-chain <chain-id>"),
			);
			assert.deepEqual(
				await run(["restore", "--bogus"]),
				usage('Unknown option for "atomic snapshots restore": --bogus'),
			);
			assert.equal(stubs.calls.length, 0);
		});

		it("restore --from-chain --new-chain forks with the options it was given", async () => {
			stubs.results.fork = [
				{
					chain: "c2",
					generation: 1,
					snapshotId: "s1",
					baseId: "b1",
					forkedFrom: { chain: "c1", generation: 3, snapshotId: "s0" },
					ms: 10,
				},
			];
			const result = await run([
				"restore",
				"--from-chain",
				"c1",
				"--new-chain",
				"--generation",
				"3",
				"--chain",
				"c2",
				"--into",
				"/srv/into",
				"--storage",
				"file:///srv/store",
				"--credential-file",
				"/creds/store.json",
				"--base-storage",
				"file:///srv/bases",
				"--base-credential-file",
				"/creds/bases.json",
				"--mount-helper",
				"/run/helper.sock",
			]);
			assert.deepEqual(result, { code: 0, out: ["forked c1 gen 3 -> new chain c2 (s1)"], err: [] });
			assert.deepEqual(withoutFunctions(callsTo("fork")[0]!), {
				fromChain: "c1",
				generation: 3,
				snapshotId: undefined,
				chain: "c2",
				cwd,
				into: "/srv/into",
				imagePath: undefined,
				expect: undefined,
				verifyBase: false,
				agentDir,
				env: {},
				cli: {
					chain: "c2",
					storage: "file:///srv/store",
					credentialFile: "/creds/store.json",
					baseStorage: "file:///srv/bases",
					baseCredentialFile: "/creds/bases.json",
					mountHelper: "/run/helper.sock",
				},
			});
			await run(["restore", "--from-chain", "c1"]);
			assert.deepEqual((withoutFunctions(callsTo("fork")[1]!) as { cli: unknown }).cli, {});
		});

		it("says what it restored and how", async () => {
			stubs.results.restore = [RESTORED];
			assert.deepEqual(await run(["restore"]), {
				code: 0,
				out: [
					"Restored s3 (chain c1, generation 3, base b1) in 2.5 s: Atomic made a quick copy of the base image and applied 1.0 KiB of changes.",
				],
				err: [],
			});
			stubs.results.restore = [{ ...RESTORED, usedReflink: false, skippedUnacknowledged: 4 }];
			assert.deepEqual((await run(["restore"])).out, [
				"Restored s3 (chain c1, generation 3, skipping the unacknowledged head generation 4, base b1) in 2.5 s: Atomic copied the whole base image (this file system has no quick copy) and applied 1.0 KiB of changes.",
			]);
		});

		it.skipIf(process.platform === "win32")(
			"tells a shell inside the restored folder to change folder (a Windows shell doesn't keep a covered folder)",
			async () => {
				const before = process.cwd();
				process.chdir(cwd);
				try {
					stubs.results.restore = [RESTORED];
					const inside = await run(["restore"]);
					assert.deepEqual(inside.out.slice(1), [
						`Run \`${changeFolderCommand(cwd)}\` before you edit: your shell is still in the folder the restored image now covers.`,
					]);
					const mountedAgain = {
						status: "current",
						snapshotId: "s3",
						generation: 3,
						baseId: "b1",
						mountedAgain: { reason: "detached" },
					};
					stubs.results.restore = [mountedAgain];
					assert.deepEqual((await run(["restore"])).out, [
						mountedAgainText(cwd, mountedAgain as never),
						`Run \`${changeFolderCommand(cwd)}\` before you edit: your shell is still in the folder the mounted image now covers.`,
					]);
				} finally {
					process.chdir(before);
				}
			},
		);

		it("says a worktree mounted again, without a note when the shell is elsewhere", async () => {
			const mountedAgain = {
				status: "current",
				snapshotId: "s3",
				generation: 3,
				baseId: "b1",
				mountedAgain: { reason: "detached" },
			};
			stubs.results.restore = [mountedAgain];
			assert.deepEqual(await run(["restore"]), {
				code: 0,
				out: [mountedAgainText(cwd, mountedAgain as never)],
				err: [],
			});
			const into = join(root, "into");
			assert.deepEqual((await run(["restore", "--into", into])).out, [
				mountedAgainText(into, mountedAgain as never),
			]);
		});

		it("says when the worktree is already current, or nothing is stored, and fails for a chain it was asked for", async () => {
			stubs.results.restore = [{ status: "current", snapshotId: "s3", generation: 3, baseId: "b1" }];
			assert.deepEqual(await run(["restore"]), { code: 0, out: ["current s3 (generation 3, base b1)"], err: [] });
			stubs.results.restore = [{ status: "none", chain: "c1" }];
			assert.deepEqual(await run(["restore"]), { code: 0, out: ["no snapshots found for chain c1"], err: [] });
			stubs.results.restore = [{ status: "none" }];
			assert.deepEqual(await run(["restore"]), { code: 0, out: ["no snapshots found"], err: [] });

			stubs.results.restore = [{ status: "none", storage: SRV_STORE }];
			assert.deepEqual(
				await run(["restore", "--chain", "c1", "--storage", SRV_STORE, "--credential-file", "/creds/x.json"]),
				{
					code: 1,
					out: [],
					err: [
						`Error (no-chain): Chain c1 has no snapshots in ${SRV_STORE}, so nothing was restored. Check the chain ID (\`atomic snapshots list --chain c1 --storage ${quoteShellWord(SRV_STORE)} --credential-file /creds/x.json\`) and snapshots.storage.`,
					],
				},
			);
			stubs.results.restore = [{ status: "none", chain: "c9" }];
			assert.deepEqual((await run(["restore", "--into", join(root, "into")])).err, [
				"Error (no-chain): Chain c9 has no snapshots in the configured snapshot storage, so nothing was restored. Check the chain ID (`atomic snapshots list --chain c9`) and snapshots.storage.",
			]);
			stubs.results.restore = [{ status: "none" }];
			assert.deepEqual((await run(["restore", "--into", join(root, "into")])).err, [
				"Error (no-chain): Chain  has no snapshots in the configured snapshot storage, so nothing was restored. Check the chain ID (`atomic snapshots list --chain ''`) and snapshots.storage.",
			]);
			stubs.results.restore = [{ status: "none", chain: "c1" }];
			assert.deepEqual(await run(["host", "restore", "--chain", "c1", "--head-must-be", "0"]), {
				code: 0,
				out: ["no snapshots found for chain c1"],
				err: [],
			});
		});

		it("a restore that couldn't mount fails, and a host gets the error as every refusal reads", async () => {
			const notMounted = {
				status: "conversation-only",
				why: "unmounted",
				message: "The image couldn't be attached.",
			};
			stubs.results.restore = [notMounted];
			assert.deepEqual(await run(["restore"]), {
				code: 1,
				out: [],
				err: ["Error (unmounted): The image couldn't be attached."],
			});
			assert.deepEqual(await run(["host", "restore"]), {
				code: 1,
				out: [],
				err: ["Error (io): The image couldn't be attached."],
			});
			stubs.results.restore = [
				{
					...notMounted,
					error: new SnapshotError({ code: "busy", message: "The helper is busy.", retryable: true }),
				},
			];
			assert.deepEqual((await run(["host", "restore"])).err, ["Error (busy): The helper is busy."]);
			assert.equal((await run(["restore", "--json"])).code, 1);
			stubs.results.restore = [RESTORED];
			assert.equal((await run(["restore", "--json"])).code, 0);

			stubs.results.restore = [notMounted];
			assert.deepEqual(JSON.parse((await run(["host", "restore", "--json"])).out.join("\n")), {
				error: { code: "io", message: "The image couldn't be attached.", retryable: false },
			});
		});
	});

	describe("detach", () => {
		it("is a host step that needs an image, and says whether the image was attached", async () => {
			assert.deepEqual(await run(["detach", "--image", "x.img"]), usage('Unknown snapshots subcommand "detach"'));
			assert.deepEqual(
				await run(["host", "detach"]),
				usage('"atomic snapshots host detach" needs --image <path>', HOST_USAGE),
			);
			assert.deepEqual(
				await run(["host", "detach", "--bogus"]),
				usage('Unknown option for "atomic snapshots host detach": --bogus', HOST_USAGE),
			);
			const hostHelp = (await run(["host", "--help"])).out;
			assert.deepEqual(await run(["host", "detach", "-h"]), { code: 0, out: hostHelp, err: [] });
			assert.deepEqual(await run(["host", "detach", "--help"]), { code: 0, out: hostHelp, err: [] });

			stubs.results.detach = [{ alreadyDetached: false }];
			const image = join(cwd, "x.img");
			assert.deepEqual(
				await run([
					"host",
					"detach",
					"--image",
					"x.img",
					"--mount-helper",
					"/run/helper.sock",
					"--mount-helper-image-dir",
					"/srv/images",
				]),
				{ code: 0, out: [`detached ${image}`], err: [] },
			);
			assert.deepEqual(withoutFunctions(callsTo("detach")[0]!), {
				imagePath: image,
				cli: { mountHelper: "/run/helper.sock", mountHelperImageDir: "/srv/images" },
				agentDir,
				env: {},
			});
			stubs.results.detach = [{ alreadyDetached: true }];
			assert.deepEqual((await run(["host", "detach", "--image", "x.img"])).out, [
				`${image} was not attached; nothing to detach`,
			]);
			assert.deepEqual(JSON.parse((await run(["host", "detach", "--image", "x.img", "--json"])).out.join("\n")), {
				detached: true,
				alreadyDetached: true,
				imagePath: image,
			});
			stubs.results.detach = [new SnapshotError({ code: "io", message: "The helper failed.", retryable: false })];
			assert.deepEqual((await run(["host", "detach", "--image", "x.img"])).err, ["Error (io): The helper failed."]);

			stubs.results.detach = [{ alreadyDetached: false }];
			stubs.during = () => {
				for (const listener of listeners) listener("SIGINT");
			};
			assert.deepEqual(await run(["host", "detach", "--image", "x.img"]), {
				code: 130,
				out: [],
				err: [
					"Error (aborted): Stopped by SIGINT before it finished. Any checkpoint it held was released and nothing was reported as done; if it got as far as updating the chain head, `atomic snapshots head` shows it.",
				],
			});
		});
	});

	describe("cleanup", () => {
		const COLLECTED = {
			status: "collected",
			dryRun: false,
			manifestsScanned: 4,
			dataObjectsScanned: 10,
			liveObjects: 7,
			candidateObjects: ["a", "b"],
			deleted: ["a", "b"],
			skippedPrecondition: ["c"],
			failed: [],
			bytesReclaimed: 2048,
		};

		it("reads --grace as a whole number of seconds, and passes it with the run's options", async () => {
			stubs.results.collect = [COLLECTED];
			assert.deepEqual(await run(["cleanup", "--grace"]), usage("--grace requires a value"));
			for (const raw of ["-1", "1.5", "x", " 60"]) {
				assert.deepEqual(
					await run(["cleanup", "--grace", raw]),
					usage(`Invalid --grace value "${raw}": expected a non-negative integer number of seconds`),
					raw,
				);
			}
			await run([
				"cleanup",
				"--grace",
				"7200",
				"--dry-run",
				"--no-active-writers",
				"--storage",
				STORE,
				"--credential-file",
				"/creds/store.json",
			]);
			await run(["cleanup", "--storage", STORE]);
			assert.deepEqual(callsTo("collect"), [
				{ graceSeconds: 7200, dryRun: true, noActiveWriters: true },
				{ graceSeconds: 3600, dryRun: false, noActiveWriters: false },
			]);
			assert.deepEqual(
				callsTo("open").map((options) => [options.url, options.credentialFile]),
				[
					[STORE, resolve("/creds/store.json")],
					[STORE, undefined],
				],
			);
			assert.equal(stubs.closed, 2);
			assert.deepEqual(
				await run(["cleanup", "--bogus"]),
				usage('Unknown option for "atomic snapshots cleanup": --bogus'),
			);
		});

		it("works with snapshots on in settings and the storage given on the command line", async () => {
			stubs.results.collect = [COLLECTED];
			const result = await run(["cleanup", "--storage", STORE], { ATOMIC_SNAPSHOTS: "1" });
			assert.deepEqual([result.code, result.err], [0, []]);
		});

		it("says what it collected, skipped or would collect, and exits 1 when a delete failed", async () => {
			stubs.results.collect = [COLLECTED];
			const storage = ["--storage", STORE];
			assert.deepEqual(await run(["cleanup", ...storage]), {
				code: 0,
				out: [
					"Deleted 2 unreferenced object(s) (2048 bytes) from file:///srv/store (7 live retained, 1 kept because a save was using them, 0 failed).",
				],
				err: [],
			});
			stubs.results.collect = [{ ...COLLECTED, failed: ["d"] }];
			assert.equal((await run(["cleanup", ...storage])).code, 1);
			stubs.results.collect = [{ ...COLLECTED, dryRun: true }];
			assert.deepEqual((await run(["cleanup", ...storage])).out, [
				"Dry run on file:///srv/store: scanned 4 manifest(s) and 10 data object(s); 7 live, 2 eligible for deletion (2048 bytes) with grace 3600s. A real run checks whether this storage needs --no-active-writers.",
			]);
			assert.deepEqual((await run(["cleanup", ...storage, "--no-active-writers"])).out, [
				"Dry run on file:///srv/store: scanned 4 manifest(s) and 10 data object(s); 7 live, 2 eligible for deletion (2048 bytes) with grace 3600s.",
			]);
			stubs.results.collect = [{ ...COLLECTED, status: "skipped", skipReason: "another collect holds the lock" }];
			assert.deepEqual((await run(["cleanup", ...storage])).out, [
				"No snapshot data was deleted by this run: another cleanup holds the lock on file:///srv/store. Run this command again after it finishes.",
			]);
			stubs.results.collect = [{ ...COLLECTED, status: "skipped" }];
			assert.deepEqual((await run(["cleanup", ...storage])).out, [
				"No snapshot data was deleted by this run: another cleanup holds the lock on file:///srv/store. Run this command again after it finishes.",
			]);
			assert.deepEqual(JSON.parse((await run(["cleanup", ...storage, "--json"])).out.join("\n")), {
				...COLLECTED,
				status: "skipped",
			});
		});

		it("explains a storage that can't refuse racing deletes, and a grace too short while saves may run", async () => {
			const storeError = (code: string, operation: string) =>
				new SnapshotStoreError({
					code: code as never,
					storageUrl: "file:///srv/store",
					operation: operation as never,
					summary: "refused",
					hint: "",
					retryable: false,
				});
			const storage = ["--storage", STORE];
			const command = `atomic snapshots cleanup --storage ${quoteShellWord(STORE)} --no-active-writers`;

			stubs.results.collect = [storeError("conditional-delete-unsupported", "collectGarbage")];
			const unsupported = `Nothing was deleted. file:///srv/store can't refuse a delete that happens while a save reuses the same object, so cleanup won't delete while saves might run (conditional-delete-unsupported). When no machine is saving snapshots to this storage, run \`${command}\`.`;
			assert.deepEqual(await run(["cleanup", ...storage]), { code: 3, out: [unsupported], err: [] });
			assert.deepEqual(JSON.parse((await run(["cleanup", ...storage, "--json"])).out.join("\n")), {
				error: {
					code: "conditional-delete-unsupported",
					message: `Nothing was deleted. file:///srv/store can't refuse a delete that happens while a save reuses the same object, so cleanup won't delete while saves might run (conditional-delete-unsupported). When no machine is saving snapshots to this storage, run \`atomic snapshots cleanup --storage ${quoteShellWord(STORE)} --json --no-active-writers\`.`,
					retryable: false,
				},
			});

			stubs.results.collect = [storeError("invalid-setting", "collectGarbage")];
			const short = await run(["cleanup", ...storage, "--grace", "60"]);
			assert.deepEqual(short, {
				code: 1,
				out: [],
				err: [
					`Error: --grace 60 is shorter than 1800 seconds, the shortest grace that is safe while saves might run (invalid-setting). Nothing was deleted. Use --grace 1800 or longer, or, when no machine is saving snapshots to this storage, run \`atomic snapshots cleanup --storage ${quoteShellWord(STORE)} --grace 60 --no-active-writers\`.`,
				],
			});
			const longEnough = await run(["cleanup", ...storage, "--grace", "1800"]);
			assert.equal(longEnough.code, 1);
			assert.ok(!longEnough.err[0]?.includes("is shorter than"), longEnough.err[0]);

			for (const [code, operation, flags] of [
				["conditional-delete-unsupported", "collectGarbage", ["--no-active-writers"]],
				["conditional-delete-unsupported", "deleteMany", []],
				["access-denied", "collectGarbage", []],
			] as const) {
				stubs.results.collect = [storeError(code, operation)];
				const result = await run(["cleanup", ...storage, ...flags]);
				assert.equal(result.code, 1, `${code} ${operation}`);
				assert.deepEqual(result.out, [], `${code} ${operation}`);
			}
			stubs.results.collect = [new Error("collectGarbage failed")];
			assert.deepEqual((await run(["cleanup", ...storage])).err, ["Error: collectGarbage failed"]);

			stubs.results.collect = [storeError("access-denied", "collectGarbage")];
			const refusedWithShortGrace = await run(["cleanup", ...storage, "--grace", "60"]);
			assert.equal(refusedWithShortGrace.code, 1);
			assert.ok(!refusedWithShortGrace.err[0]?.includes("is shorter than"), refusedWithShortGrace.err[0]);

			// With the command line left out of the settings sources, cleanup used the storage from the environment, so the
			// command it suggests gives neither typed storage option.
			stubs.results.collect = [storeError("invalid-setting", "collectGarbage")];
			const envOnly = await run(
				["cleanup", "--storage", "file:///srv/ignored", "--credential-file", "c.json", "--grace", "60"],
				{ ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env", ATOMIC_SNAPSHOTS_STORAGE: STORE },
			);
			assert.equal(envOnly.code, 1);
			assert.ok(
				envOnly.err[0]?.endsWith("run `atomic snapshots cleanup --grace 60 --no-active-writers`."),
				envOnly.err[0],
			);
		});

		it("needs storage even while snapshots are turned on without one", async () => {
			const result = await run(["cleanup"], { ATOMIC_SNAPSHOTS: "1" });
			assert.equal(result.code, 1);
			assert.equal(callsTo("collect").length, 0);
			assert.match(result.err[0] ?? "", /^Error \(no-storage\): /u);
		});

		it("reports an unusable compression or base storage setting before the missing storage", async () => {
			for (const [env, code] of [
				[{ ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_COMPRESSION: "fast" }, "invalid-setting"],
				[{ ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_BASE_STORAGE: "ftp://example.com/bases" }, "bad-storage-url"],
			] as const) {
				const result = await run(["cleanup", "--json"], env);
				assert.equal(result.code, 1);
				assert.equal((JSON.parse(result.out.join("\n")) as { error: { code: string } }).error.code, code);
			}
			assert.equal(callsTo("collect").length, 0);
		});
	});
});
