import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { noteAtomicCredentialVariable } from "../src/core/atomic-credential-variables.ts";
import { runGit } from "../src/core/resume/git.ts";
import { StdioTransport } from "../src/extensions/mcp/client/transports/stdio.ts";
import { createRpcClientProcessEnvironment } from "../src/modes/rpc/rpc-client-process.ts";
import { createChildProcessEnvironment, spawnProcess, waitForChildProcess } from "../src/utils/child-process.ts";

afterEach(() => {
	vi.unstubAllEnvs();
});

/** Atomic's own credentials in its environment, one from the fixed list and one a storage selection reads. */
function plantCredentials(): void {
	vi.stubEnv("ATOMIC_TEAM_TOKEN", "team-secret");
	noteAtomicCredentialVariable("CHILD_ENV_TEST_STORAGE_PASSWORD");
	vi.stubEnv("CHILD_ENV_TEST_STORAGE_PASSWORD", "storage-secret");
	vi.stubEnv("CHILD_ENV_TEST_ORDINARY", "ordinary");
}

describe("Atomic's own credentials and the processes Atomic starts", () => {
	test("a child process environment never carries them, from Atomic's environment, a base or overrides", () => {
		plantCredentials();

		const inherited = createChildProcessEnvironment();
		const fromBase = createChildProcessEnvironment(undefined, { PATH: "/usr/bin", atomic_team_token: "lower" });
		const fromOverrides = createChildProcessEnvironment({ ATOMIC_TEAM_TOKEN: "override" });

		assert.equal(inherited.ATOMIC_TEAM_TOKEN, undefined);
		assert.equal(inherited.CHILD_ENV_TEST_STORAGE_PASSWORD, undefined);
		assert.equal(inherited.CHILD_ENV_TEST_ORDINARY, "ordinary");
		assert.equal(fromBase.atomic_team_token, undefined);
		assert.equal(fromBase.PATH, "/usr/bin");
		assert.equal(fromOverrides.ATOMIC_TEAM_TOKEN, undefined);
	});

	test("a program Atomic runs doesn't see them", async () => {
		plantCredentials();
		const child = spawnProcess(
			process.execPath,
			[
				"-e",
				"process.stdout.write(JSON.stringify([process.env.ATOMIC_TEAM_TOKEN ?? null, process.env.CHILD_ENV_TEST_STORAGE_PASSWORD ?? null, process.env.CHILD_ENV_TEST_ORDINARY ?? null]))",
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		let output = "";
		child.stdout.on("data", (data: Buffer) => {
			output += data.toString();
		});

		await waitForChildProcess(child);

		assert.deepEqual(JSON.parse(output), [null, null, "ordinary"]);
	});

	test("Git that worktree snapshots run doesn't see them, even in an environment its caller passes", async () => {
		plantCredentials();
		vi.stubEnv("ATOMIC_SNAPSHOTS_ENCRYPTION_KEY", "snapshot-key");
		const cwd = mkdtempSync(join(tmpdir(), "child-env-git-"));
		const names = [
			"ATOMIC_SNAPSHOTS_ENCRYPTION_KEY",
			"ATOMIC_TEAM_TOKEN",
			"CHILD_ENV_TEST_ORDINARY",
			"CHILD_ENV_TEST_GIVEN",
		];
		const show = `alias.show-env=!printf '%s|' ${names.map((name) => `"\${${name}-unset}"`).join(" ")}`;
		try {
			const seen = async (env?: NodeJS.ProcessEnv) =>
				(await runGit(["-c", show, "show-env"], { cwd, ...(env ? { env } : {}) })).stdout.toString("utf8");

			assert.equal(await seen(), "unset|unset|ordinary|unset|");
			assert.equal(
				await seen({ ATOMIC_SNAPSHOTS_ENCRYPTION_KEY: "from-caller", CHILD_ENV_TEST_GIVEN: "given" }),
				"unset|unset|ordinary|given|",
			);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("an MCP server doesn't inherit them, and still gets a value its configuration sets", async () => {
		plantCredentials();
		const dir = mkdtempSync(join(tmpdir(), "child-env-mcp-"));
		const out = join(dir, "env.json");
		const transport = new StdioTransport({
			command: process.execPath,
			args: [
				"-e",
				`require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify([process.env.ATOMIC_TEAM_TOKEN ?? null, process.env.CHILD_ENV_TEST_STORAGE_PASSWORD ?? null, process.env.CHILD_ENV_TEST_ORDINARY ?? null]))`,
			],
			env: { CHILD_ENV_TEST_STORAGE_PASSWORD: "configured" },
		});
		try {
			await transport.start();
			for (let waited = 0; !existsSync(out) && waited < 10_000; waited += 50)
				await new Promise((resolve) => setTimeout(resolve, 50));

			assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), [null, "configured", "ordinary"]);
		} finally {
			await transport.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the detached-child guardian's taskkill fallback runs, with an environment without them", async () => {
		plantCredentials();
		const workers: Array<{ source: string; workerData: { childEnvironment: NodeJS.ProcessEnv } }> = [];
		vi.resetModules();
		vi.doMock("node:worker_threads", async (importOriginal) => ({
			...(await importOriginal<typeof import("node:worker_threads")>()),
			Worker: class {
				constructor(source: string, options: { workerData: { childEnvironment: NodeJS.ProcessEnv } }) {
					workers.push({ source, workerData: options.workerData });
				}
				postMessage() {}
				unref() {}
				async terminate() {}
			},
		}));
		const { startParentProcessGuardian } = await import("../src/utils/shell.ts");
		await startParentProcessGuardian(process.pid)();
		vi.doUnmock("node:worker_threads");
		const [worker] = workers;
		assert.ok(worker);
		// The worker's own fallback, run as Windows runs it when native cleanup is unavailable.
		const fallback = /function fallbackTaskkillSelf\(\) \{[\s\S]*?\n\}\n/u.exec(worker.source)?.[0];
		assert.ok(fallback);
		const spawned: Array<{ file: string; env: NodeJS.ProcessEnv | undefined }> = [];
		let exitedWithoutKill = 0;
		new Function(
			"spawn",
			"join",
			"safeKillCwd",
			"exitHost",
			"workerData",
			"process",
			`${fallback}\nfallbackTaskkillSelf();`,
		)(
			(file: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
				spawned.push({ file, env: options.env });
				return { once() {} };
			},
			win32.join,
			() => undefined,
			() => exitedWithoutKill++,
			worker.workerData,
			{ env: { SystemRoot: "C:\\Windows" }, pid: 4321 },
		);

		assert.equal(exitedWithoutKill, 0);
		assert.deepEqual(
			spawned.map(({ file }) => file),
			["C:\\Windows\\System32\\taskkill.exe"],
		);
		assert.equal(spawned[0]?.env, worker.workerData.childEnvironment);
		assert.equal(worker.workerData.childEnvironment.ATOMIC_TEAM_TOKEN, undefined);
		assert.equal(worker.workerData.childEnvironment.CHILD_ENV_TEST_ORDINARY, "ordinary");
	});

	test("Atomic's own processes keep them, since they open the same storage", () => {
		plantCredentials();

		for (const env of [createRpcClientProcessEnvironment()]) {
			assert.equal(env.ATOMIC_TEAM_TOKEN, "team-secret");
			assert.equal(env.CHILD_ENV_TEST_STORAGE_PASSWORD, "storage-secret");
		}
	});
});
