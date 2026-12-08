import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { runCliProcess } from "./cli-test-helpers.js";

/** A real CLI process transpiles the CLI graph before it parses its arguments. */
const REAL_CLI_PROCESS_TIMEOUT_MS = 120_000;
/** A run that tried to read the FIFO would wait for a writer that never comes, and time out. */
const RUN_TIMEOUT_MS = 60_000;

/** Every file under `dir`, as paths relative to it. */
function filesUnder(dir: string, prefix = ""): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory() ? filesUnder(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`],
	);
}

describe.skipIf(process.platform === "win32")("atomic with a removed --snapshots-* flag and an @file value", () => {
	it(
		"stops with Unknown option before it reads the file or opens a session store",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "atomic-removed-snapshot-flags-cli-"));
			try {
				const agentDir = join(root, "agent");
				const cwd = join(root, "project");
				mkdirSync(agentDir, { recursive: true });
				mkdirSync(cwd, { recursive: true });
				assert.equal(spawnSync("mkfifo", [join(cwd, "secret.json")]).status, 0, "mkfifo");
				for (const args of [
					["--snapshots-credential-file", "@secret.json", "-p", "hello"],
					["--snapshots-credential-file=@secret.json", "-p", "hello"],
				]) {
					const result = await runCliProcess(args, {
						cwd,
						timeoutMs: RUN_TIMEOUT_MS,
						env: {
							...process.env,
							[ENV_AGENT_DIR]: agentDir,
							ATOMIC_OFFLINE: "1",
							ATOMIC_SKIP_VERSION_CHECK: "1",
							ATOMIC_INTERACTIVE_ENGINE_CHILD: undefined,
							ATOMIC_INTERCOM_GROUP: undefined,
							PI_INTERCOM_GROUP: undefined,
							NO_COLOR: "1",
						},
					});
					assert.equal(result.timedOut, false, `the FIFO was opened: ${args.join(" ")}\n${result.stderr}`);
					assert.equal(result.code, 1, result.stderr);
					assert.match(result.stderr, /Error: Unknown option: --snapshots-credential-file/);
					assert.equal(result.stdout, "");
				}
				assert.deepEqual(
					filesUnder(agentDir).filter((file) => /sqlite|sessions|journal/.test(file)),
					[],
					"no session store was opened",
				);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
		REAL_CLI_PROCESS_TIMEOUT_MS * 2,
	);
});
