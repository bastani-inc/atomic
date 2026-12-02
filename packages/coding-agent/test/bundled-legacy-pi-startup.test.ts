import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withTestTimezone } from "../../../test/helpers/system-prompt-date-isolation.js";
import { killProcessTree } from "../src/utils/shell.js";

const packageDir = path.resolve(import.meta.dirname, "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-bundled-legacy-pi-"));
const app = path.join(root, "app.js");

// Each case starts a real bundled CLI and cold-loads its extension graph under suite load.
// Native Windows reached 87 s under CPU contention; allow headroom on slower hosted runners.
const BUNDLED_CLI_EXIT_TIMEOUT_MS = 180_000;
const BUNDLED_CLI_CLOSE_TIMEOUT_MS = 10_000;
const BUNDLED_CLI_TEST_TIMEOUT_MS = BUNDLED_CLI_EXIT_TIMEOUT_MS + 20_000;
/** A tmux command answers at once; a hung one fails the test by name instead of blocking the worker. */
const TMUX_COMMAND_TIMEOUT_MS = 10_000;
/**
 * `bun` flags for the bundled app. Its `require("@bastani/atomic-natives")` resolves next to app.js, and Bun installs a
 * bare specifier it cannot resolve from the npm registry while the require blocks: the published natives package
 * (28 MB packed, 146 MB unpacked) for every case, since each runs under its own HOME and so its own install cache. On a
 * slow registry that stalled these cases for minutes on CI. The workspace's natives are linked next to app.js instead,
 * and auto-install is off, so an unresolved import fails at once instead of reaching the network.
 */
const BUN_APP_FLAGS = ["--no-install"];

beforeAll(() => {
	const build = spawnSync(
		"bun",
		[
			"build",
			"src/bun/cli.ts",
			"--target=bun",
			"--external",
			"mupdf",
			"--define",
			'process.env.ATOMIC_BUNDLED_BUILD="1"',
			"--outfile",
			app,
		],
		{ cwd: packageDir, encoding: "utf8", timeout: 60_000 },
	);
	expect(build.status, build.stderr).toBe(0);
	const natives = path.dirname(
		createRequire(path.join(packageDir, "package.json")).resolve("@bastani/atomic-natives/package.json"),
	);
	fs.mkdirSync(path.join(root, "node_modules", "@bastani"), { recursive: true });
	fs.symlinkSync(natives, path.join(root, "node_modules", "@bastani", "atomic-natives"), "junction");
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function run(name: string, source: string, mode: "print" | "rpc" | "interactive" = "print", explicit = false) {
	const home = path.join(root, name);
	const extensions = path.join(home, ".pi", "agent", "extensions");
	fs.mkdirSync(extensions, { recursive: true });
	fs.writeFileSync(path.join(extensions, "legacy.ts"), source);
	const child = spawn(
		"bun",
		[
			...BUN_APP_FLAGS,
			app,
			"--offline",
			"--approve",
			"--no-session",
			...(mode === "print" ? ["-p", "hi"] : ["--mode", "rpc"]),
			...(explicit ? ["--extension", path.join(extensions, "legacy.ts")] : []),
		],
		{
			cwd: home,
			env: withTestTimezone({
				HOME: home,
				USERPROFILE: home,
				PATH: process.env.PATH,
				TERM: "dumb",
				NO_COLOR: "1",
				ATOMIC_PACKAGE_DIR: packageDir,
				ATOMIC_SKIP_VERSION_CHECK: "1",
				ATOMIC_INTERCOM_JOIN_AT_STARTUP: "0",
				...(mode === "interactive" ? { ATOMIC_INTERACTIVE_ENGINE_CHILD: "1" } : {}),
			}),
			stdio: "pipe",
			// Give the watchdog a process group to kill on POSIX.
			detached: process.platform !== "win32",
		},
	);
	return collectChild(child, mode);
}

function collectChild(
	child: ChildProcessWithoutNullStreams,
	mode: "print" | "rpc" | "interactive" = "print",
	exitTimeoutMs = BUNDLED_CLI_EXIT_TIMEOUT_MS,
	closeTimeoutMs = BUNDLED_CLI_CLOSE_TIMEOUT_MS,
) {
	return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let closeTimer: ReturnType<typeof setTimeout> | undefined;
		const timer = setTimeout(() => {
			timedOut = true;
			if (child.pid) killProcessTree(child.pid);
			closeTimer = setTimeout(() => {
				reject(
					new Error(
						`CLI pid ${child.pid}: close did not arrive within ${closeTimeoutMs} ms after tree kill\n${stderr}\n${stdout}`,
					),
				);
				child.stdout.destroy();
				child.stderr.destroy();
			}, closeTimeoutMs);
		}, exitTimeoutMs);
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (text) => {
			stderr += text;
		});
		child.stdout.on("data", (text) => {
			stdout += text;
			if (
				stdout.split("\n").some((line) => {
					try {
						return JSON.parse(line).id === "resources";
					} catch {
						return false;
					}
				})
			)
				child.stdin.end();
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			clearTimeout(closeTimer);
			reject(error);
		});
		child.on("close", (status) => {
			clearTimeout(timer);
			clearTimeout(closeTimer);
			// Windows may still hold app.js open until the killed process and its pipes close.
			if (timedOut) reject(new Error(`CLI did not finish\n${stderr}\n${stdout}`));
			else resolve({ status, stdout, stderr });
		});
		child.stdin.on("error", () => {});
		if (mode === "print") child.stdin.end();
		else child.stdin.write('{"id":"probe","type":"get_state"}\n{"id":"resources","type":"get_available_models"}\n');
	});
}

it("waits for close before rejecting an ordinary watchdog kill (#4553)", async () => {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "pipe" });
	const CHILD_BUDGET_MS = 250;
	let closed = false;
	child.on("close", () => {
		closed = true;
	});
	await expect(collectChild(child, "print", CHILD_BUDGET_MS)).rejects.toThrow("CLI did not finish");
	expect(closed).toBe(true);
});

it("kills pipe-holding descendants before rejecting a watchdog timeout (#4553)", async () => {
	const child = spawn(
		process.execPath,
		[
			"-e",
			`const { spawn } = require("node:child_process");
const descendant = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
  stdio: ["ignore", "inherit", "inherit"]
});
descendant.on("spawn", () => console.log(descendant.pid));
process.stdin.resume();
process.stdin.on("end", () => console.error("HELD_PIPE_MARKER"));
setInterval(() => {}, 1000);`,
		],
		{ stdio: "pipe", detached: process.platform !== "win32" },
	);
	const CHILD_BUDGET_MS = 250;
	const CLOSE_GRACE_MS = 250;
	const REJECTION_DEADLINE_MS = CHILD_BUDGET_MS + CLOSE_GRACE_MS + 2_000;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	try {
		const [ready] = await once(child.stdout, "data");
		const descendantPid = Number(ready.toString().trim());
		const result = collectChild(child, "print", CHILD_BUDGET_MS, CLOSE_GRACE_MS);
		const bounded = Promise.race([
			result,
			new Promise((_, reject) => {
				deadline = setTimeout(
					() => reject(new Error("helper did not reject within its close bound")),
					REJECTION_DEADLINE_MS,
				);
			}),
		]);
		await expect(bounded).rejects.toThrow(/CLI did not finish[\s\S]*HELD_PIPE_MARKER/);
		await expect
			.poll(() => {
				try {
					process.kill(descendantPid, 0);
					return false;
				} catch (error) {
					return (error as NodeJS.ErrnoException).code === "ESRCH";
				}
			})
			.toBe(true);
	} finally {
		clearTimeout(deadline);
		if (child.pid) killProcessTree(child.pid);
		child.stdout.destroy();
		child.stderr.destroy();
	}
});

it(
	"loads an auto-discovered legacy pi extension through the bundled app without installed pi packages",
	async () => {
		const expectedTz = process.env.TZ ?? "";
		const result = await run(
			"legacy",
			`import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { getAgentDir as legacy } from "@mariozechner/pi-coding-agent";
import { getAgentDir as current } from "@earendil-works/pi-coding-agent";
export default function(pi: ExtensionAPI) {
  if (legacy !== current) throw new Error("host identity mismatch");
  console.error("LEGACY_EXTENSION_LOADED TZ=" + (process.env.TZ ?? ""));
}`,
		);
		expect(result.stderr).toContain(`LEGACY_EXTENSION_LOADED TZ=${expectedTz}`);
		expect(result.stderr).not.toContain("Failed to load extension");
		expect(result.stderr).not.toContain("missing sourcemaps");
	},
	BUNDLED_CLI_TEST_TIMEOUT_MS,
);

it(
	"keeps a broken legacy extension fatal and named in print mode",
	async () => {
		const result = await run(
			"broken-print",
			'throw new Error("legacy dependency unavailable"); export default () => {};',
		);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain('Failed to load extension "');
		expect(result.stderr).toContain("legacy.ts");
		expect(result.stderr).toContain("legacy dependency unavailable");
		expect(result.stderr).not.toContain("missing sourcemaps");
	},
	BUNDLED_CLI_TEST_TIMEOUT_MS,
);

it(
	"skips a broken legacy extension when RPC is serving the interactive host, which lists it once under its issues (#6977)",
	async () => {
		const result = await run(
			"broken-interactive",
			'throw new Error("legacy dependency unavailable"); export default () => {};',
			"interactive",
		);
		const lines = result.stdout.split("\n");
		const probe = lines
			.map((line) => {
				try {
					return JSON.parse(line) as {
						id?: string;
						data?: { resourceErrors?: { path: string; error: string }[] };
					};
				} catch {
					return undefined;
				}
			})
			.find((event) => event?.id === "probe");
		const issues = JSON.stringify(probe?.data?.resourceErrors ?? []);
		expect(issues, result.stderr).toContain("legacy.ts");
		expect(issues).toContain("legacy dependency unavailable");
		expect(lines.filter((line) => line.includes("legacy dependency unavailable"))).toHaveLength(1);
		expect(result.stderr).not.toContain("legacy dependency unavailable");
		expect(result.stdout).toContain('"success":true');
		expect(result.stderr).not.toContain("missing sourcemaps");
	},
	BUNDLED_CLI_TEST_TIMEOUT_MS,
);

it(
	"keeps a broken legacy extension fatal and named in standalone RPC mode",
	async () => {
		const result = await run(
			"broken-rpc",
			'throw new Error("legacy dependency unavailable"); export default () => {};',
			"rpc",
		);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain('Failed to load extension "');
		expect(result.stderr).toContain("legacy.ts");
		expect(result.stderr).toContain("legacy dependency unavailable");
		expect(result.stderr).not.toContain("missing sourcemaps");
	},
	BUNDLED_CLI_TEST_TIMEOUT_MS,
);

it(
	"completes deferred interactive startup with a named diagnostic for a broken explicit extension",
	async () => {
		const result = await run(
			"broken-deferred",
			'throw new Error("legacy dependency unavailable"); export default () => {};',
			"interactive",
			true,
		);
		expect(result.stdout).toContain('"type":"extension_error"');
		expect(result.stdout).toContain("legacy.ts");
		expect(result.stdout).toContain("legacy dependency unavailable");
		const response = result.stdout
			.split("\n")
			.map((line) => {
				try {
					return JSON.parse(line);
				} catch {
					return undefined;
				}
			})
			.find((event) => event?.id === "resources");
		expect(response, result.stderr).toMatchObject({ success: true });
		expect(result.stderr).not.toContain("missing sourcemaps");
	},
	BUNDLED_CLI_TEST_TIMEOUT_MS,
);

const tmuxAvailable = spawnSync("tmux", ["-V"], { timeout: TMUX_COMMAND_TIMEOUT_MS }).status === 0;

it.skipIf(!tmuxAvailable)(
	"keeps an unexpected engine exit visible after restoring the fullscreen terminal (#4524)",
	async () => {
		const home = path.join(root, "terminal-crash");
		const agentDir = path.join(home, "agent");
		const extensions = path.join(agentDir, "extensions");
		fs.mkdirSync(extensions, { recursive: true });
		fs.writeFileSync(
			path.join(extensions, "crash.ts"),
			'export default function() { console.error("REVIEW_UNEXPECTED_ENGINE_EXIT"); process.exit(43); }',
		);
		// tmux's socket path must fit even when macOS puts the fixture under a long temp directory.
		const socket = `atomic-terminal-crash-${randomUUID()}`;
		const config = path.join(home, "tmux.conf");
		const modes = path.join(home, "terminal-modes.txt");
		fs.writeFileSync(config, "set -g remain-on-exit on\n");
		const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
		const env = withTestTimezone({
			HOME: home,
			USERPROFILE: home,
			PATH: process.env.PATH ?? "",
			TERM: "xterm-256color",
			NO_COLOR: "1",
			ATOMIC_CODING_AGENT_DIR: agentDir,
			ATOMIC_PACKAGE_DIR: packageDir,
			ATOMIC_SKIP_VERSION_CHECK: "1",
			ATOMIC_INTERCOM_JOIN_AT_STARTUP: "0",
		});
		const command = [
			"env -i",
			...Object.entries(env).map(([key, value]) => `${key}=${quote(value)}`),
			`bun ${BUN_APP_FLAGS.join(" ")} ${quote(app)} --offline --approve --no-session`,
			`; status=$?; stty -a > ${quote(modes)}; echo REVIEW_STATUS=$status; exit "$status"`,
		].join(" ");
		const tmux = (...args: string[]) => {
			const result = spawnSync("tmux", ["-L", socket, "-f", config, ...args], {
				encoding: "utf8",
				timeout: TMUX_COMMAND_TIMEOUT_MS,
			});
			expect(result.status, result.stderr).toBe(0);
			return result.stdout;
		};
		try {
			tmux("new-session", "-d", "-s", "crash", "-x", "140", "-y", "45", "-c", home, "sh", "-c", command);
			const deadline = Date.now() + BUNDLED_CLI_EXIT_TIMEOUT_MS;
			let pane = "";
			do {
				pane = tmux("capture-pane", "-p", "-J", "-S", "-", "-t", "crash");
				if (pane.includes("REVIEW_STATUS=")) break;
				await new Promise((resolve) => setTimeout(resolve, 50));
			} while (Date.now() < deadline);
			expect(pane).toContain("REVIEW_STATUS=1");
			expect(pane).toContain("Error: Agent process exited (code=43 signal=null).");
			expect(pane).toContain("REVIEW_UNEXPECTED_ENGINE_EXIT");
			expect(pane).not.toContain("missing sourcemaps");
			const terminalModes = fs.readFileSync(modes, "utf8");
			expect(terminalModes).toMatch(/\sicanon(?:\s|;)/);
			expect(terminalModes).toMatch(/\secho(?:\s|;)/);
		} finally {
			spawnSync("tmux", ["-L", socket, "kill-server"], { timeout: TMUX_COMMAND_TIMEOUT_MS });
		}
	},
	BUNDLED_CLI_TEST_TIMEOUT_MS,
);
