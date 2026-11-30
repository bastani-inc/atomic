import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, test, vi } from "vitest";

const rmInterceptor = vi.hoisted(() => ({
	failTarget: undefined as string | undefined,
	failError: undefined as Error | undefined,
	calls: [] as Array<{ path: string; options: Parameters<typeof fsPromises.rm>[1] }>,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		rm: (async (target: Parameters<typeof actual.rm>[0], options?: Parameters<typeof actual.rm>[1]) => {
			const targetPath = String(target);
			if (rmInterceptor.failTarget && resolve(targetPath) === resolve(rmInterceptor.failTarget)) {
				rmInterceptor.calls.push({ path: targetPath, options });
				throw rmInterceptor.failError!;
			}
			return actual.rm(target, options);
		}) as typeof actual.rm,
	};
});

import {
	prepareRpcClientBootstrap,
	removePreparedRpcClientBootstrapAsync,
	spawnRpcClientProcess,
	terminateRpcClientProcess,
} from "../src/modes/rpc/rpc-client-process.js";

const tempDirs: string[] = [];

afterEach(() => {
	rmInterceptor.failTarget = undefined;
	rmInterceptor.failError = undefined;
	rmInterceptor.calls = [];
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("RPC client guardian stop file temp-dir isolation", () => {
	test("places the guardian stop file inside a dedicated owner-only temp directory rather than directly in os.tmpdir()", async () => {
		const prepared = await prepareRpcClientBootstrap();
		const parentDir = dirname(prepared.guardianFile);
		tempDirs.push(prepared.bootstrap.directory);
		if (resolve(parentDir) !== resolve(tmpdir())) tempDirs.push(parentDir);

		assert.notEqual(
			resolve(parentDir),
			resolve(tmpdir()),
			"guardian stop file must live inside a private mkdtemp directory, not directly in os.tmpdir()",
		);
		assert.equal(existsSync(parentDir), true, "guardian private directory must exist before engine start");
		assert.equal(existsSync(prepared.guardianFile), false, "guardian stop file must not exist until stop triggers");
		if (process.platform !== "win32") {
			assert.equal(statSync(parentDir).mode & 0o077, 0, "guardian directory must not be group/world accessible");
		}
		const bootstrapRecord = JSON.parse(readFileSync(prepared.bootstrap.path, "utf8")) as { guardFile: string };
		assert.equal(bootstrapRecord.guardFile, prepared.guardianFile);
	});

	test("writes the guardian stop file with 0600 permissions and removes the private directory after termination", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-guardian-mode-test-"));
		tempDirs.push(dir);
		const observedModePath = join(dir, "observed-mode");
		const prepared = await prepareRpcClientBootstrap();
		const parentDir = dirname(prepared.guardianFile);
		tempDirs.push(prepared.bootstrap.directory);
		if (resolve(parentDir) !== resolve(tmpdir())) tempDirs.push(parentDir);

		const script = join(dir, "engine.mjs");
		writeFileSync(
			script,
			`import { existsSync, statSync, writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
process.stdout.write("ready\\n");
const guardFile = ${JSON.stringify(prepared.guardianFile)};
const timer = setInterval(() => {
	if (!existsSync(guardFile)) return;
	clearInterval(timer);
	writeFileSync(${JSON.stringify(observedModePath)}, String(statSync(guardFile).mode & 0o777));
	process.exit(0);
}, 10);
setTimeout(() => process.exit(0), 30_000);
`,
		);

		const child = spawnRpcClientProcess({
			cliPath: script,
			cliArgs: [],
			runtimeExecutable: process.execPath,
			interactiveEngine: true,
			preparedBootstrap: prepared,
		});
		await new Promise<void>((resolvePromise, reject) => {
			let buffered = "";
			const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
				reject(new Error(`engine exited before ready: code=${code} signal=${signal}`));
			};
			const onData = (chunk: Buffer) => {
				buffered += chunk.toString("utf8");
				if (!buffered.includes("ready\n")) return;
				child.stdout?.off("data", onData);
				child.off("exit", onExit);
				resolvePromise();
			};
			child.once("exit", onExit);
			child.stdout?.on("data", onData);
		});

		await terminateRpcClientProcess(child, true);

		if (process.platform !== "win32") {
			assert.equal(existsSync(observedModePath), true, "engine should have observed the guardian stop file");
			const mode = Number(readFileSync(observedModePath, "utf8"));
			assert.equal(mode & 0o077, 0, `guardian stop file mode ${mode.toString(8)} must not grant group/other access`);
		}
		assert.equal(existsSync(prepared.guardianFile), false, "guardian stop file must be removed");
		if (resolve(parentDir) !== resolve(tmpdir())) {
			assert.equal(existsSync(parentDir), false, "guardian private directory must be removed");
		}
	});

	test("removes the guardian private directory when the engine child exits normally", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-guardian-exit-cleanup-"));
		tempDirs.push(dir);
		const prepared = await prepareRpcClientBootstrap();
		const parentDir = dirname(prepared.guardianFile);
		tempDirs.push(prepared.bootstrap.directory);
		if (resolve(parentDir) !== resolve(tmpdir())) tempDirs.push(parentDir);

		const script = join(dir, "exit-fast.mjs");
		writeFileSync(script, "process.exit(0);\n");

		const child = spawnRpcClientProcess({
			cliPath: script,
			cliArgs: [],
			runtimeExecutable: process.execPath,
			interactiveEngine: true,
			preparedBootstrap: prepared,
		});
		await new Promise<void>((resolvePromise) => child.once("exit", () => resolvePromise()));

		assert.notEqual(resolve(parentDir), resolve(tmpdir()));
		const deadline = performance.now() + 2_000;
		while (existsSync(parentDir) && performance.now() < deadline) {
			await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
		}
		assert.equal(existsSync(parentDir), false, "guardian private directory must be cleaned up after child exit");
	});

	test("removePreparedRpcClientBootstrapAsync removes both the bootstrap and guardian private directories", async () => {
		const prepared = await prepareRpcClientBootstrap();
		const parentDir = dirname(prepared.guardianFile);
		tempDirs.push(prepared.bootstrap.directory, parentDir);

		assert.equal(existsSync(prepared.bootstrap.directory), true);
		assert.equal(existsSync(parentDir), true);

		await removePreparedRpcClientBootstrapAsync(prepared);

		assert.equal(existsSync(prepared.bootstrap.directory), false);
		assert.equal(existsSync(parentDir), false);
	});

	test("terminateRpcClientProcess and removePreparedRpcClientBootstrapAsync ignore EPERM when removing guardian directory", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-guardian-eperm-test-"));
		tempDirs.push(dir);
		const prepared = await prepareRpcClientBootstrap();
		const parentDir = dirname(prepared.guardianFile);
		tempDirs.push(prepared.bootstrap.directory, parentDir);

		const eperm = Object.assign(new Error(`EPERM: operation not permitted, rmdir '${parentDir}'`), { code: "EPERM" });
		rmInterceptor.failTarget = parentDir;
		rmInterceptor.failError = eperm;

		const script = join(dir, "exit-fast.mjs");
		writeFileSync(script, "process.stdout.write('ready\\n'); setTimeout(() => process.exit(0), 30_000);\n");

		const child = spawnRpcClientProcess({
			cliPath: script,
			cliArgs: [],
			runtimeExecutable: process.execPath,
			interactiveEngine: true,
			preparedBootstrap: prepared,
		});
		await new Promise<void>((resolvePromise, reject) => {
			let buffered = "";
			const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
				reject(new Error(`engine exited before ready: code=${code} signal=${signal}`));
			};
			const onData = (chunk: Buffer) => {
				buffered += chunk.toString("utf8");
				if (!buffered.includes("ready\n")) return;
				child.stdout?.off("data", onData);
				child.off("exit", onExit);
				resolvePromise();
			};
			child.once("exit", onExit);
			child.stdout?.on("data", onData);
		});

		await terminateRpcClientProcess(child, true);
		await removePreparedRpcClientBootstrapAsync(prepared);

		assert.ok(rmInterceptor.calls.length >= 1, "expected rm to be attempted on guardian directory");
		for (const call of rmInterceptor.calls) {
			assert.deepEqual(call.options, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});
});
