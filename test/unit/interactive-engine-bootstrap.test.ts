import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "vitest";
import {
	hasInteractiveEngineBootstrapArg,
	INTERACTIVE_ENGINE_BOOTSTRAP_FLAG,
	INTERACTIVE_ENGINE_BOOTSTRAP_VERSION,
	readInteractiveEngineBootstrap,
	removeOwnedInteractiveEngineBootstrap,
	removeOwnedInteractiveEngineBootstrapAsync,
	takeInteractiveEngineBootstrapArg,
	writeInteractiveEngineBootstrap,
	writeInteractiveEngineBootstrapAsync,
} from "../../packages/coding-agent/src/utils/interactive-engine-bootstrap.js";
import { bunExecutable, moduleDir, spawnSyncCollect } from "../helpers/runtime.js";

const WRITERS = [
	{
		write: async (record: Parameters<typeof writeInteractiveEngineBootstrap>[0]) =>
			writeInteractiveEngineBootstrap(record),
		remove: async (handle: Parameters<typeof removeOwnedInteractiveEngineBootstrap>[0]) =>
			removeOwnedInteractiveEngineBootstrap(handle),
	},
	{
		write: writeInteractiveEngineBootstrapAsync,
		remove: removeOwnedInteractiveEngineBootstrapAsync,
	},
] as const;

/**
 * The engine's startup metadata cannot travel in the environment: under Bun a
 * child spawned without an explicit `env` inherits the runtime's launch-time
 * environment, so anything put there stays reachable by every descendant no
 * matter what the engine deletes from `process.env`. It travels in a 0600 file
 * whose path is a private CLI argument, read once and unlinked.
 *
 * Cleanup is ownership-scoped: the path is untrusted child input, so a reader
 * may unlink only that exact file, while recursive removal requires the handle
 * the writer received when it created the directory.
 */

test("a bootstrap record round-trips and the reader consumes only the named file", async () => {
	for (const writer of WRITERS) {
		const handle = await writer.write({
			hostPid: 4242,
			guardFile: "/tmp/atomic-engine-guardian-4242",
			apiKey: "sk-never-in-an-environment",
		});
		try {
			assert.ok(existsSync(handle.path));
			assert.deepEqual(readInteractiveEngineBootstrap(handle.path), {
				version: INTERACTIVE_ENGINE_BOOTSTRAP_VERSION,
				hostPid: 4242,
				guardFile: "/tmp/atomic-engine-guardian-4242",
				apiKey: "sk-never-in-an-environment",
			});
			assert.equal(existsSync(handle.path), false, "the record must not outlive the handshake");
			assert.equal(existsSync(handle.directory), true, "the reader must not remove a directory it does not own");
			assert.equal(readInteractiveEngineBootstrap(handle.path), undefined, "a consumed record cannot be replayed");
		} finally {
			await writer.remove(handle);
		}
		assert.equal(existsSync(handle.directory), false, "the owner's handle removes the directory it created");
	}
});

test("a bootstrap record is owner-only and its filename carries no secret", async () => {
	for (const writer of WRITERS) {
		const handle = await writer.write({
			hostPid: 1,
			guardFile: "/tmp/guard",
			apiKey: "sk-secret-material",
		});
		try {
			// POSIX mode bits do not exist on Windows: writeFileSync's mode option
			// maps only to the read-only attribute, and stat reports 0o666 for any
			// writable file. There the record's protection is the per-user temp
			// directory ACL, so only the POSIX platforms can assert owner-only bits.
			if (process.platform !== "win32") {
				assert.equal(statSync(handle.path).mode & 0o777, 0o600);
			}
			assert.ok(!handle.path.includes("sk-secret-material"));
			assert.ok(!handle.directory.includes("sk-secret-material"));
		} finally {
			await writer.remove(handle);
		}
	}
});

test("a bootstrap record without an API key omits the field", async () => {
	for (const writer of WRITERS) {
		const handle = await writer.write({ hostPid: 7, guardFile: "/tmp/guard-7" });
		try {
			const record = readInteractiveEngineBootstrap(handle.path);
			assert.equal(record?.apiKey, undefined);
			assert.ok(record && !("apiKey" in record));
		} finally {
			await writer.remove(handle);
		}
	}
});

test("a host's request for the queued messages its engine delivers survives the record, and no request reads as none (#6080)", async () => {
	for (const writer of WRITERS) {
		const asking = await writer.write({ hostPid: 8, guardFile: "/tmp/guard-8", queuedDeliveries: true });
		const silent = await writer.write({ hostPid: 9, guardFile: "/tmp/guard-9" });
		try {
			assert.equal(readInteractiveEngineBootstrap(asking.path)?.queuedDeliveries, true);
			const record = readInteractiveEngineBootstrap(silent.path);
			assert.ok(record && !("queuedDeliveries" in record));
		} finally {
			await writer.remove(asking);
			await writer.remove(silent);
		}
	}
});

test("what the host found when it checked its extensions reaches the engine, and an older host's record carries nothing", async () => {
	for (const writer of WRITERS) {
		const found = await writer.write({
			hostPid: 8,
			guardFile: "/tmp/guard-8",
			startupExtensionCheck: { cwd: "/work/project", extensionsCanDecide: false },
		});
		const older = await writer.write({ hostPid: 9, guardFile: "/tmp/guard-9" });
		const directory = mkdtempSync(join(tmpdir(), "atomic-engine-bootstrap-check-"));
		const malformed = join(directory, "bootstrap.json");
		writeFileSync(
			malformed,
			JSON.stringify({
				version: INTERACTIVE_ENGINE_BOOTSTRAP_VERSION,
				hostPid: 10,
				guardFile: "/tmp/guard-10",
				startupExtensionCheck: { cwd: "/work/project", extensionsCanDecide: "no" },
			}),
		);
		try {
			assert.deepEqual(readInteractiveEngineBootstrap(found.path)?.startupExtensionCheck, {
				cwd: "/work/project",
				extensionsCanDecide: false,
			});
			const record = readInteractiveEngineBootstrap(older.path);
			assert.ok(record && !("startupExtensionCheck" in record));
			const unreadable = readInteractiveEngineBootstrap(malformed);
			assert.ok(unreadable && !("startupExtensionCheck" in unreadable));
		} finally {
			await writer.remove(found);
			await writer.remove(older);
			rmSync(directory, { recursive: true, force: true });
		}
	}
});

test("a malformed or foreign-version record is rejected and still consumed", () => {
	for (const content of [
		"{ not json",
		JSON.stringify({ version: 99, hostPid: 1, guardFile: "/tmp/g" }),
		JSON.stringify({ version: INTERACTIVE_ENGINE_BOOTSTRAP_VERSION }),
	]) {
		const handle = writeInteractiveEngineBootstrap({ hostPid: 1, guardFile: "/tmp/guard" });
		try {
			writeFileSync(handle.path, content, "utf8");
			assert.equal(readInteractiveEngineBootstrap(handle.path), undefined, `accepted ${content}`);
			assert.equal(existsSync(handle.path), false, "a rejected record must still be unlinked");
		} finally {
			removeOwnedInteractiveEngineBootstrap(handle);
		}
	}
});

test("an attacker-supplied bootstrap path removes nothing (#7001)", () => {
	const victim = mkdtempSync(join(tmpdir(), "atomic-bootstrap-victim-"));
	const sibling = join(victim, "important.txt");
	const nested = join(victim, "nested");
	mkdirSync(nested);
	writeFileSync(sibling, "keep me", "utf8");
	writeFileSync(join(nested, "deep.txt"), "keep me too", "utf8");

	assert.equal(readInteractiveEngineBootstrap(join(victim, "bootstrap.json")), undefined);
	assert.equal(existsSync(victim), true, "the parent directory must survive");
	assert.equal(readFileSync(sibling, "utf8"), "keep me", "a sibling file must survive");
	assert.equal(readFileSync(join(nested, "deep.txt"), "utf8"), "keep me too");

	const planted = join(victim, "planted.json");
	writeFileSync(planted, "{ not json", "utf8");
	assert.equal(readInteractiveEngineBootstrap(planted), undefined);
	assert.equal(
		readFileSync(planted, "utf8"),
		"{ not json",
		"a file outside a host's bootstrap directory is not removed",
	);
	assert.deepEqual(readdirSync(victim).sort(), ["important.txt", "nested", "planted.json"]);
	rmSync(victim, { recursive: true, force: true });
});

const PLANTED_RECORD = JSON.stringify({
	version: INTERACTIVE_ENGINE_BOOTSTRAP_VERSION,
	hostPid: 1,
	guardFile: "/tmp/guard",
	trustDecisions: { projects: { "/planted/project": true } },
});

function plantRecord(directory: string, name = "bootstrap.json"): string {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const path = join(directory, name);
	writeFileSync(path, PLANTED_RECORD, { encoding: "utf8", mode: 0o600 });
	return path;
}

test("a bootstrap record is read only from a host's private bootstrap directory, and nothing else is read or removed (#7001)", async () => {
	const outside = mkdtempSync(join(tmpdir(), "atomic-bootstrap-outside-"));
	const hostLike = mkdtempSync(join(tmpdir(), "atomic-engine-bootstrap-"));
	const refused = [
		plantRecord(outside),
		plantRecord(join(outside, "atomic-engine-bootstrap-nested")),
		plantRecord(hostLike, "other.json"),
	];
	if (process.platform !== "win32") {
		const shared = mkdtempSync(join(tmpdir(), "atomic-engine-bootstrap-"));
		chmodSync(shared, 0o755);
		refused.push(plantRecord(shared));
		const linkedFile = mkdtempSync(join(tmpdir(), "atomic-engine-bootstrap-"));
		symlinkSync(refused[0]!, join(linkedFile, "bootstrap.json"));
		refused.push(join(linkedFile, "bootstrap.json"));
		const linkedDirectory = `${mkdtempSync(join(tmpdir(), "atomic-engine-bootstrap-"))}-link`;
		symlinkSync(join(outside, "atomic-engine-bootstrap-nested"), linkedDirectory);
		refused.push(join(linkedDirectory, "bootstrap.json"));
	}
	try {
		for (const path of refused) {
			assert.equal(readInteractiveEngineBootstrap(path), undefined, path);
			assert.equal(readFileSync(path, "utf8"), PLANTED_RECORD, `${path} must be left as it was`);
		}
		for (const writer of WRITERS) {
			const handle = await writer.write({ hostPid: 2, guardFile: "/tmp/guard-2" });
			try {
				assert.equal(readInteractiveEngineBootstrap(handle.path)?.hostPid, 2);
				assert.equal(existsSync(handle.path), false, "a host's record is consumed");
			} finally {
				await writer.remove(handle);
			}
		}
	} finally {
		for (const path of refused) rmSync(dirname(path), { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
		rmSync(hostLike, { recursive: true, force: true });
	}
});

/** The same guarantee through the real CLI entry point, not just the helper. */
test("the CLI consumes a hostile --internal-engine-bootstrap path without touching its parent", async () => {
	const victim = mkdtempSync(join(tmpdir(), "atomic-bootstrap-cli-victim-"));
	const sibling = join(victim, "important.txt");
	writeFileSync(sibling, "keep me", "utf8");
	const result = spawnSyncCollect(
		[
			bunExecutable(),
			join(moduleDir(import.meta.url), "..", "..", "packages", "coding-agent", "src", "cli.ts"),
			"--version",
			INTERACTIVE_ENGINE_BOOTSTRAP_FLAG,
			join(victim, "bootstrap.json"),
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	assert.equal(result.exitCode, 0, result.stderr.toString());
	assert.equal(existsSync(victim), true, "the CLI removed a directory it does not own");
	assert.equal(readFileSync(sibling, "utf8"), "keep me");
	assert.deepEqual(readdirSync(victim), ["important.txt"]);
});

test("the RPC entry reads the bootstrap record its RPC client appends (#7001)", () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-bootstrap-rpc-entry-"));
	const handle = writeInteractiveEngineBootstrap({ hostPid: process.pid, guardFile: join(root, "guard") });
	try {
		const result = spawnSyncCollect(
			[
				bunExecutable(),
				join(moduleDir(import.meta.url), "..", "..", "packages", "coding-agent", "src", "rpc-entry.ts"),
				"--version",
				INTERACTIVE_ENGINE_BOOTSTRAP_FLAG,
				handle.path,
			],
			{
				cwd: root,
				env: { ...process.env, ATOMIC_CODING_AGENT_DIR: join(root, "agent") },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.equal(existsSync(handle.path), false, "the RPC entry left its host's record unread");
	} finally {
		removeOwnedInteractiveEngineBootstrap(handle);
		rmSync(root, { recursive: true, force: true });
	}
});

test("a failed publication leaves no temporary file, no directory, and no secret", async () => {
	// Scope the observed temp root: under vitest other test files run in
	// parallel and create their own atomic-engine-bootstrap-* directories in the
	// shared tmpdir, so a before/after snapshot of the real tmpdir races.
	const scoped = mkdtempSync(join(tmpdir(), "atomic-bootstrap-scope-"));
	const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
	process.env.TMPDIR = scoped;
	process.env.TMP = scoped;
	process.env.TEMP = scoped;
	try {
		const unwritable = {
			toJSON(): never {
				throw new Error("serialization failed");
			},
		};
		for (const writer of WRITERS) {
			await assert.rejects(
				() =>
					writer.write({
						hostPid: 1,
						guardFile: "/tmp/guard",
						apiKey: unwritable as unknown as string,
					}),
				/serialization failed/,
			);
			assert.deepEqual(readdirSync(scoped), [], "a failed publication must not leave its owned directory behind");
		}
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(scoped, { recursive: true, force: true });
	}
});

test("a missing record reads as undefined without throwing", async () => {
	assert.equal(
		readInteractiveEngineBootstrap(join(tmpdir(), "atomic-bootstrap-does-not-exist", "bootstrap.json")),
		undefined,
	);
	removeOwnedInteractiveEngineBootstrap(undefined);
	await removeOwnedInteractiveEngineBootstrapAsync(undefined);
});

test("the private argument is stripped before normal CLI parsing, only where a host appends it (#7001)", () => {
	const appended = takeInteractiveEngineBootstrapArg([
		"--mode",
		"rpc",
		"--approve",
		INTERACTIVE_ENGINE_BOOTSTRAP_FLAG,
		"/tmp/b/bootstrap.json",
	]);
	assert.deepEqual(appended.args, ["--mode", "rpc", "--approve"]);
	assert.equal(appended.path, "/tmp/b/bootstrap.json");

	for (const args of [
		["--mode", "rpc", INTERACTIVE_ENGINE_BOOTSTRAP_FLAG, "/tmp/b/bootstrap.json", "--approve"],
		["--system-prompt", `${INTERACTIVE_ENGINE_BOOTSTRAP_FLAG}=/tmp/c/bootstrap.json`],
		[`${INTERACTIVE_ENGINE_BOOTSTRAP_FLAG}=/tmp/c/bootstrap.json`],
		[INTERACTIVE_ENGINE_BOOTSTRAP_FLAG],
		["--mode", "rpc"],
	]) {
		const taken = takeInteractiveEngineBootstrapArg(args);
		assert.deepEqual(taken.args, args, JSON.stringify(args));
		assert.equal(taken.path, undefined, JSON.stringify(args));
	}
});

test("engine mode is selected by the bootstrap argument, which nothing inherits", () => {
	assert.equal(
		hasInteractiveEngineBootstrapArg(["--mode", "rpc", INTERACTIVE_ENGINE_BOOTSTRAP_FLAG, "/tmp/b.json"]),
		true,
	);
	assert.equal(hasInteractiveEngineBootstrapArg(["--mode", "rpc"]), false);
	assert.equal(hasInteractiveEngineBootstrapArg([]), false);
});

test("the published path never exposes partially written content", async () => {
	// Publication is temp-file + rename, so a reader polling for existence of the
	// final path can only ever observe complete JSON.
	for (const writer of WRITERS) {
		for (let attempt = 0; attempt < 25; attempt += 1) {
			const handle = await writer.write({ hostPid: attempt, guardFile: `/tmp/guard-${attempt}` });
			assert.deepEqual(JSON.parse(readFileSync(handle.path, "utf8")), {
				version: INTERACTIVE_ENGINE_BOOTSTRAP_VERSION,
				hostPid: attempt,
				guardFile: `/tmp/guard-${attempt}`,
			});
			assert.equal(existsSync(`${handle.path}.tmp`), false, "the temporary sibling must not survive");
			assert.equal(dirname(handle.path), handle.directory);
			await writer.remove(handle);
		}
	}
});
