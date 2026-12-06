import { fstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR, PACKAGE_NAME, VERSION } from "../src/config.ts";
import { main } from "../src/main.ts";
import { type FakeInstalledAtomic, installFakeAtomicOnPath } from "./helpers/fake-installed-atomic.ts";

describe("package commands", () => {
	let tempDir: string;
	let agentDir: string;
	let projectDir: string;
	let packageDir: string;
	let originalCwd: string;
	let originalAgentDir: string | undefined;
	let originalAtomicPackageDir: string | undefined;
	let originalExitCode: typeof process.exitCode;
	let originalExecPath: string;
	let fakeAtomic: FakeInstalledAtomic;

	type WriteCallback = (error?: Error | null) => void;
	type WriteEncodingOrCallback = BufferEncoding | WriteCallback;

	function getWriteCallback(
		encodingOrCallback?: WriteEncodingOrCallback,
		callback?: WriteCallback,
	): WriteCallback | undefined {
		return typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
	}

	async function waitForDrainMarker(getCallback: () => WriteCallback | undefined): Promise<WriteCallback> {
		for (let attempt = 0; attempt < 10; attempt++) {
			const callback = getCallback();
			if (callback) {
				return callback;
			}
			await Promise.resolve();
		}
		throw new Error("stdio drain marker was not written");
	}

	function createWriteMock(onEmptyWrite: (callback: WriteCallback | undefined) => void): typeof process.stdout.write {
		return ((
			chunk: string | Uint8Array,
			encodingOrCallback?: WriteEncodingOrCallback,
			callback?: WriteCallback,
		): boolean => {
			const writeCallback = getWriteCallback(encodingOrCallback, callback);
			if (chunk === "") {
				onEmptyWrite(writeCallback);
				return true;
			}
			writeCallback?.();
			return true;
		}) as typeof process.stdout.write;
	}

	function expectSuccessfulExitCode(): void {
		expect(process.exitCode ?? 0).toBe(0);
	}

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-package-commands-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		projectDir = join(tempDir, "project");
		packageDir = join(tempDir, "local-package");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(packageDir, { recursive: true });

		originalCwd = process.cwd();
		originalAgentDir = process.env[ENV_AGENT_DIR];
		originalAtomicPackageDir = process.env.ATOMIC_PACKAGE_DIR;
		originalExitCode = process.exitCode;
		originalExecPath = process.execPath;
		process.exitCode = 0;
		// `atomic update` runs the installed `atomic intercom upgrade`; never let a test reach the host's real Atomic.
		fakeAtomic = installFakeAtomicOnPath(tempDir);
		vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
			if (code === undefined || code === null || Number(code) === 0) {
				process.exitCode = 0;
			} else {
				process.exitCode = code;
			}
			return undefined as never;
		}) as typeof process.exit);
		process.env[ENV_AGENT_DIR] = agentDir;
		process.chdir(projectDir);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		process.chdir(originalCwd);
		process.exitCode = originalExitCode ?? 0;
		if (originalAgentDir === undefined) {
			delete process.env[ENV_AGENT_DIR];
		} else {
			process.env[ENV_AGENT_DIR] = originalAgentDir;
		}
		if (originalAtomicPackageDir === undefined) {
			delete process.env.ATOMIC_PACKAGE_DIR;
		} else {
			process.env.ATOMIC_PACKAGE_DIR = originalAtomicPackageDir;
		}
		Object.defineProperty(process, "execPath", {
			value: originalExecPath,
			configurable: true,
		});
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("should persist global relative local package paths relative to settings.json", async () => {
		const relativePkgDir = join(projectDir, "packages", "local-package");
		mkdirSync(relativePkgDir, { recursive: true });

		await main(["install", "./packages/local-package"]);

		const settingsPath = join(agentDir, "settings.json");
		const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as {
			packages?: string[];
		};
		expect(settings.packages?.length).toBe(1);
		const stored = settings.packages?.[0] ?? "";
		const resolvedFromSettings = realpathSync(join(agentDir, stored));
		expect(resolvedFromSettings).toBe(realpathSync(relativePkgDir));
	});
	it("should remove local packages using a path with a trailing slash", async () => {
		await main(["install", `${packageDir}/`]);

		const settingsPath = join(agentDir, "settings.json");
		const installedSettings = JSON.parse(readFileSync(settingsPath, "utf-8")) as { packages?: string[] };
		expect(installedSettings.packages?.length).toBe(1);

		await main(["remove", `${packageDir}/`]);

		const removedSettings = JSON.parse(readFileSync(settingsPath, "utf-8")) as {
			packages?: string[];
		};
		expect(removedSettings.packages ?? []).toHaveLength(0);
	});
	it("does not list project packages when project trust is denied", async () => {
		mkdirSync(join(projectDir, ".atomic"), { recursive: true });
		writeFileSync(
			join(projectDir, ".atomic", "settings.json"),
			JSON.stringify({ packages: ["npm:pi-formatter"] }, null, 2),
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			await expect(main(["list", "--no-approve"])).resolves.toBeUndefined();

			const stdout = logSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stdout).not.toContain("Project packages:");
			expect(stdout).not.toContain("npm:pi-formatter");
			expect(stdout).toContain("No packages installed.");
		} finally {
			logSpy.mockRestore();
		}
	});
	it("lists project packages when project trust is approved", async () => {
		mkdirSync(join(projectDir, ".atomic"), { recursive: true });
		writeFileSync(
			join(projectDir, ".atomic", "settings.json"),
			JSON.stringify({ packages: ["npm:pi-formatter"] }, null, 2),
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			await expect(main(["list", "--approve"])).resolves.toBeUndefined();

			const stdout = logSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stdout).toContain("Project packages:");
			expect(stdout).toContain("npm:pi-formatter");
		} finally {
			logSpy.mockRestore();
		}
	});
	it("prints user and project packages as one JSON object with list --json", async () => {
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ packages: [packageDir, { source: "npm:not-installed", extensions: [] }] }, null, 2),
		);
		mkdirSync(join(projectDir, ".atomic"), { recursive: true });
		writeFileSync(
			join(projectDir, ".atomic", "settings.json"),
			JSON.stringify({ packages: ["npm:pi-formatter"] }, null, 2),
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			await expect(main(["list", "--json", "--approve"])).resolves.toBeUndefined();

			expectSuccessfulExitCode();
			const stdout = logSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(JSON.parse(stdout)).toEqual({
				packages: [
					{ source: packageDir, scope: "user", filtered: false, installedPath: packageDir },
					{ source: "npm:not-installed", scope: "user", filtered: true, installedPath: null },
					{ source: "npm:pi-formatter", scope: "project", filtered: false, installedPath: null },
				],
			});
		} finally {
			logSpy.mockRestore();
		}
	});
	it("prints an empty package list as JSON, leaving out an untrusted project's packages", async () => {
		mkdirSync(join(projectDir, ".atomic"), { recursive: true });
		writeFileSync(
			join(projectDir, ".atomic", "settings.json"),
			JSON.stringify({ packages: ["npm:pi-formatter"] }, null, 2),
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["list", "--json", "--no-approve"])).resolves.toBeUndefined();

			expectSuccessfulExitCode();
			const stdout = logSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(JSON.parse(stdout)).toEqual({ packages: [] });
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});
	it.each([
		["install", ["install", "npm:a", "--json"], 'Unknown option --json for "install".'],
		["remove", ["remove", "npm:a", "npm:b"], "Unexpected argument npm:b."],
		["update", ["update", "--all", "--models"], "--all cannot be combined"],
		["update --extension", ["update", "--extension"], "Missing value for --extension."],
		["list", ["list", "--local"], 'Unknown option --local for "list".'],
		["config", ["config", "--wat"], 'Unknown option --wat for "config".'],
	])("exits 2 on a usage mistake in %s, before reading or changing settings", async (_name, args, message) => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(args)).resolves.toBeUndefined();

			expect(process.exitCode).toBe(2);
			expect(errorSpy.mock.calls.map(([line]) => String(line)).join("\n")).toContain(message);
			expect(logSpy).not.toHaveBeenCalled();
			expect(() => readFileSync(join(agentDir, "settings.json"), "utf-8")).toThrow();
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});
	it.each([
		["list", ["list", "--borked"]],
		["install", ["install"]],
		["config", ["config", "--wat"]],
	])("ends a usage mistake in %s before migrating or writing a settings file", async (_name, args) => {
		const legacy = `${JSON.stringify({ modelRouting: { enabled: true }, packages: [] }, null, 2)}\n`;
		writeFileSync(join(agentDir, "settings.json"), legacy);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(args)).resolves.toBeUndefined();

			expect(process.exitCode).toBe(2);
			expect(readFileSync(join(agentDir, "settings.json"), "utf-8")).toBe(legacy);
		} finally {
			errorSpy.mockRestore();
		}
	});
	it("refuses atomic --resume without a terminal instead of drawing its picker into the output", async () => {
		const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
		Object.defineProperty(process.stdin, "isTTY", { value: undefined, configurable: true });
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const writeSpy = vi.spyOn(process.stdout, "write");

		try {
			await main(["--resume"]);

			expect(process.exit).toHaveBeenCalledWith(2);
			expect(errorSpy.mock.calls.map(([line]) => String(line)).join("\n")).toContain(
				'atomic --resume opens a session picker, so it needs a terminal for its input and output. Without one, continue the latest session in this folder with "atomic --continue", or open one by its ID with "atomic --session ID".',
			);
			// Only the empty write that drains stdout before exiting.
			expect(writeSpy.mock.calls.filter(([chunk]) => String(chunk) !== "")).toEqual([]);
		} finally {
			if (stdin) Object.defineProperty(process.stdin, "isTTY", stdin);
			else delete (process.stdin as { isTTY?: boolean }).isTTY;
			errorSpy.mockRestore();
			writeSpy.mockRestore();
		}
	});
	it.each([
		["--resume", "--version"],
		["--resume", "--help"],
	])("lets %s %s print without a terminal", async (...args) => {
		const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
		Object.defineProperty(process.stdin, "isTTY", { value: undefined, configurable: true });
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		// Stop at the first exit: the version and help paths end there.
		const exited = new Error("exited");
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			throw exited;
		}) as typeof process.exit);

		try {
			await expect(main(args)).rejects.toBe(exited);

			expect(exitSpy).toHaveBeenCalledWith(0);
			expect(errorSpy.mock.calls.map(([line]) => String(line)).join("\n")).not.toContain("opens a session picker");
			expect(logSpy).toHaveBeenCalled();
		} finally {
			if (stdin) Object.defineProperty(process.stdin, "isTTY", stdin);
			else delete (process.stdin as { isTTY?: boolean }).isTTY;
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});
	it("refuses atomic config without a terminal, before reading settings", async () => {
		const legacy = `${JSON.stringify({ modelRouting: { enabled: true } }, null, 2)}\n`;
		writeFileSync(join(agentDir, "settings.json"), legacy);
		const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
		Object.defineProperty(process.stdin, "isTTY", { value: undefined, configurable: true });
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const writeSpy = vi.spyOn(process.stdout, "write");

		try {
			await expect(main(["config"])).resolves.toBeUndefined();

			expect(process.exitCode).toBe(2);
			expect(errorSpy.mock.calls.map(([line]) => String(line)).join("\n")).toContain(
				"atomic config opens an interactive picker, so it needs a terminal",
			);
			expect(writeSpy).not.toHaveBeenCalled();
			expect(readFileSync(join(agentDir, "settings.json"), "utf-8")).toBe(legacy);
		} finally {
			if (stdin) Object.defineProperty(process.stdin, "isTTY", stdin);
			else delete (process.stdin as { isTTY?: boolean }).isTTY;
			errorSpy.mockRestore();
			writeSpy.mockRestore();
		}
	});
	it.each(["install", "remove", "update", "list", "config"])("lists the exit codes in %s --help", async (command) => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			await expect(main([command, "--help"])).resolves.toBeUndefined();

			const help = logSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(help).toContain("Exit codes:");
			expect(help).toContain("0  The command succeeded.");
			expect(help).toContain("2  An option or argument was invalid or missing");
			expect(help).toContain("Examples:");
		} finally {
			logSpy.mockRestore();
		}
	});
	it("refuses local package writes when project trust is denied", async () => {
		mkdirSync(join(projectDir, ".atomic"), { recursive: true });
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["install", packageDir, "--local", "--no-approve"])).resolves.toBeUndefined();

			const stderr = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stderr).toContain("Project is not trusted");
			expect(process.exitCode).toBe(1);
			const settingsPath = join(projectDir, ".atomic", "settings.json");
			expect(() => readFileSync(settingsPath, "utf-8")).toThrow();
		} finally {
			errorSpy.mockRestore();
		}
	});
	it("shows install subcommand help", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["install", "--help"])).resolves.toBeUndefined();

			const stdout = logSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stdout).toContain("Usage:");
			expect(stdout).toContain("atomic install <source> [-l]");
			expect(errorSpy).not.toHaveBeenCalled();
			expectSuccessfulExitCode();
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});
	it("drains stdout before forcing package-command help exit", async () => {
		let stdoutDrainCallback: WriteCallback | undefined;
		let stdoutDrainReleased = false;
		let runPromise: Promise<void> | undefined;
		const stdoutWriteSpy = vi.spyOn(process.stdout, "write").mockImplementation(
			createWriteMock((callback) => {
				stdoutDrainCallback = callback;
			}),
		);
		const stderrWriteSpy = vi
			.spyOn(process.stderr, "write")
			.mockImplementation(createWriteMock((callback) => callback?.()));
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			runPromise = main(["install", "--help"]);
			const releaseStdoutDrain = await waitForDrainMarker(() => stdoutDrainCallback);

			expect(process.exit).not.toHaveBeenCalled();
			expect(stdoutWriteSpy).toHaveBeenCalledWith("", expect.any(Function));
			expect(stderrWriteSpy).toHaveBeenCalledWith("", expect.any(Function));

			stdoutDrainReleased = true;
			releaseStdoutDrain();
			await expect(runPromise).resolves.toBeUndefined();

			expect(process.exit).toHaveBeenCalledWith(0);
			expect(errorSpy).not.toHaveBeenCalled();
			expectSuccessfulExitCode();
		} finally {
			if (!stdoutDrainReleased) {
				stdoutDrainCallback?.();
			}
			if (runPromise) {
				await runPromise.catch(() => undefined);
			}
			logSpy.mockRestore();
			errorSpy.mockRestore();
			stdoutWriteSpy.mockRestore();
			stderrWriteSpy.mockRestore();
		}
	});
	it("shows a friendly error for unknown install options", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["install", "--unknown"])).resolves.toBeUndefined();

			const stderr = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stderr).toContain('Unknown option --unknown for "install".');
			expect(stderr).toContain('Use "atomic --help" or "atomic install <source> [-l] [--approve|--no-approve]".');
			expect(process.exitCode).toBe(2);
		} finally {
			errorSpy.mockRestore();
		}
	});
	it("drains stderr before forcing package-command error exit", async () => {
		let stderrDrainCallback: WriteCallback | undefined;
		let stderrDrainReleased = false;
		let runPromise: Promise<void> | undefined;
		const stdoutWriteSpy = vi
			.spyOn(process.stdout, "write")
			.mockImplementation(createWriteMock((callback) => callback?.()));
		const stderrWriteSpy = vi.spyOn(process.stderr, "write").mockImplementation(
			createWriteMock((callback) => {
				stderrDrainCallback = callback;
			}),
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			runPromise = main(["install", "--unknown"]);
			const releaseStderrDrain = await waitForDrainMarker(() => stderrDrainCallback);

			expect(process.exit).not.toHaveBeenCalled();
			expect(stdoutWriteSpy).toHaveBeenCalledWith("", expect.any(Function));
			expect(stderrWriteSpy).toHaveBeenCalledWith("", expect.any(Function));

			stderrDrainReleased = true;
			releaseStderrDrain();
			await expect(runPromise).resolves.toBeUndefined();

			expect(process.exit).toHaveBeenCalledWith(2);
			expect(logSpy).not.toHaveBeenCalled();
			expect(process.exitCode).toBe(2);
		} finally {
			if (!stderrDrainReleased) {
				stderrDrainCallback?.();
			}
			if (runPromise) {
				await runPromise.catch(() => undefined);
			}
			logSpy.mockRestore();
			errorSpy.mockRestore();
			stdoutWriteSpy.mockRestore();
			stderrWriteSpy.mockRestore();
		}
	});
	it("shows a friendly error for missing install source", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["install"])).resolves.toBeUndefined();

			const stderr = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stderr).toContain("Missing install source.");
			expect(stderr).toContain("Usage: atomic install <source> [-l]");
			expect(stderr).not.toContain("at ");
			expect(process.exitCode).toBe(2);
		} finally {
			errorSpy.mockRestore();
		}
	});
	it("routes uninstall subcommand through package-manager CLI for help, validation, and removal", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["uninstall", "--help"])).resolves.toBeUndefined();
			expect(logSpy.mock.calls.map(([message]) => String(message)).join("\n")).toContain(
				"atomic remove <source> [-l]",
			);
			expectSuccessfulExitCode();

			await expect(main(["uninstall"])).resolves.toBeUndefined();
			const missingErr = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(missingErr).toContain("Missing remove source.");
			expect(process.exitCode).toBe(2);

			process.exitCode = 0;
			logSpy.mockClear();
			errorSpy.mockClear();
			await expect(main(["install", packageDir])).resolves.toBeUndefined();
			expectSuccessfulExitCode();
			await expect(main(["uninstall", packageDir])).resolves.toBeUndefined();
			expect(logSpy.mock.calls.map(([message]) => String(message)).join("\n")).toContain(`Removed ${packageDir}`);
			expectSuccessfulExitCode();
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});
	it("uses the update check version for forced self updates even when current", async () => {
		const globalPrefix = join(tempDir, "global-prefix");
		const projectPrefix = join(tempDir, "project-prefix");
		const selfPackageDir = join(globalPrefix, "lib", "node_modules", "@bastani", "atomic");
		const fakeNpmPath = join(tempDir, "fake-npm.cjs");
		const recordPath = join(tempDir, "self-update.json");
		mkdirSync(selfPackageDir, { recursive: true });
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		writeFileSync(
			fakeNpmPath,
			`const fs=require("node:fs"),path=require("node:path"),args=process.argv.slice(2),prefix=args[args.indexOf("--prefix")+1];
if(args.includes("root")) console.log(path.join(prefix,"lib","node_modules"));
else fs.writeFileSync(${JSON.stringify(recordPath)},JSON.stringify(args));
`,
		);
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify(
				{
					npmCommand: [originalExecPath, fakeNpmPath, "--prefix", globalPrefix],
				},
				null,
				2,
			),
		);
		writeFileSync(
			join(projectDir, ".pi", "settings.json"),
			JSON.stringify(
				{
					npmCommand: [originalExecPath, fakeNpmPath, "--prefix", projectPrefix],
				},
				null,
				2,
			),
		);
		process.env.ATOMIC_PACKAGE_DIR = selfPackageDir;
		Object.defineProperty(process, "execPath", {
			value: join(selfPackageDir, "dist", "cli.js"),
			configurable: true,
		});
		const fetchMock = vi.fn(async () => Response.json({ version: VERSION }));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["update", "--self", "--force"])).resolves.toBeUndefined();

			expectSuccessfulExitCode();
			expect(errorSpy).not.toHaveBeenCalled();
			expect(fetchMock).toHaveBeenCalledOnce();
			const recordedArgs = JSON.parse(readFileSync(recordPath, "utf-8")) as string[];
			expect(recordedArgs).toContain(globalPrefix);
			expect(recordedArgs).toContain(`${PACKAGE_NAME}@${VERSION}`);
			expect(recordedArgs).not.toContain(PACKAGE_NAME);
			expect(recordedArgs).not.toContain(projectPrefix);
			const stdout = logSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stdout).toContain(`Updated atomic from ${VERSION} to ${VERSION}`);
			// The new Atomic is asked to retire an older Intercom broker, without this installation's package override.
			expect(fakeAtomic.upgradeCalls()).toEqual([{ args: ["intercom", "upgrade"], packageDir: null }]);
			// Its output reaches the user's terminal: the upgrade writes to this process's own standard output. Windows
			// reports a pipe's or console's handle value as its inode, which differs between processes, so only POSIX
			// can compare them.
			if (process.platform !== "win32") {
				const ownStdout = fstatSync(1);
				expect(fakeAtomic.upgradeStdout()).toEqual([{ dev: ownStdout.dev, ino: ownStdout.ino }]);
			}
			// It is asked whether it has the command first, and neither call reads this process's input.
			const intercomCalls = fakeAtomic.intercomCalls();
			expect(intercomCalls.map(({ call }) => call)).toEqual(["help", "upgrade"]);
			if (process.platform !== "win32") expect(intercomCalls.every(({ stdinIsNull }) => stdinIsNull)).toBe(true);
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});

	/** A global npm install that succeeds, with `ATOMIC_PACKAGE_DIR` set the way a real npm install sets it. */
	function prepareSuccessfulNpmSelfUpdate(): void {
		const globalPrefix = join(tempDir, "global-prefix");
		const selfPackageDir = join(globalPrefix, "lib", "node_modules", "@bastani", "atomic");
		const fakeNpmPath = join(tempDir, "fake-npm.cjs");
		mkdirSync(selfPackageDir, { recursive: true });
		writeFileSync(
			fakeNpmPath,
			`const path=require("node:path"),args=process.argv.slice(2),prefix=args[args.indexOf("--prefix")+1];
if(args.includes("root")) console.log(path.join(prefix,"lib","node_modules"));
`,
		);
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ npmCommand: [originalExecPath, fakeNpmPath, "--prefix", globalPrefix] }),
		);
		process.env.ATOMIC_PACKAGE_DIR = selfPackageDir;
		Object.defineProperty(process, "execPath", {
			value: join(selfPackageDir, "dist", "cli.js"),
			configurable: true,
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(vi.fn(async () => Response.json({ version: VERSION })));
	}

	it("only warns when the post-update 'intercom upgrade' fails, keeping the exit code (#4538)", async () => {
		fakeAtomic = installFakeAtomicOnPath(tempDir, { upgradeExitCode: 2 });
		prepareSuccessfulNpmSelfUpdate();
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(main(["update", "--self", "--force"])).resolves.toBeUndefined();

		expectSuccessfulExitCode();
		expect(fakeAtomic.upgradeCalls()).toHaveLength(1);
		expect(logSpy.mock.calls.map(([message]) => String(message)).join("\n")).toContain(
			`Updated atomic from ${VERSION} to ${VERSION}`,
		);
		const warnings = errorSpy.mock.calls.map(([message]) => String(message));
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("atomic intercom upgrade exited with code 2");
	});

	for (const [label, pathVersion] of [
		["is missing from PATH", undefined],
		["on PATH reports another version", "9.9.9"],
	] as const) {
		it(`leaves the Intercom broker alone with a note when \`atomic\` ${label} after the update (#4538)`, async () => {
			if (pathVersion === undefined) {
				const emptyBinDir = join(tempDir, "empty-bin");
				mkdirSync(emptyBinDir);
				vi.stubEnv("PATH", emptyBinDir);
			} else fakeAtomic = installFakeAtomicOnPath(tempDir, { version: pathVersion });
			prepareSuccessfulNpmSelfUpdate();
			const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

			await expect(main(["update", "--self", "--force"])).resolves.toBeUndefined();

			expectSuccessfulExitCode();
			expect(errorSpy).not.toHaveBeenCalled();
			const stdout = logSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stdout).toContain(`Updated atomic from ${VERSION} to ${VERSION}`);
			expect(stdout).toContain(
				`\`atomic --version\` on PATH reports ${pathVersion ?? "no version"}, not ${VERSION}, so the Intercom broker was left as it is; run \`atomic intercom upgrade\` with the new version.`,
			);
			expect(fakeAtomic.intercomCalls()).toEqual([]);
		});
	}

	for (const [release, intercom] of [
		["0.9.42 to 0.9.71", "without-upgrade"],
		["0.9.41 and older", "prompt"],
		["a release whose help fails", "failing-help"],
	] as const) {
		it(`asks an installed Atomic of ${release} only for its help, never runs 'intercom upgrade' on it, and does not warn (#4538)`, async () => {
			fakeAtomic = installFakeAtomicOnPath(tempDir, { intercom });
			prepareSuccessfulNpmSelfUpdate();
			vi.spyOn(console, "log").mockImplementation(() => {});
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

			await expect(main(["update", "--self", "--force"])).resolves.toBeUndefined();

			expectSuccessfulExitCode();
			expect(errorSpy).not.toHaveBeenCalled();
			expect(fakeAtomic.intercomCalls().map(({ call }) => call)).toEqual(["help"]);
			expect(fakeAtomic.upgradeCalls()).toEqual([]);
		});
	}

	it.skipIf(process.platform === "win32")(
		"only warns when the post-update 'intercom upgrade' is terminated by a signal, keeping the exit code (#4538)",
		async () => {
			fakeAtomic = installFakeAtomicOnPath(tempDir, { upgradeSignal: "SIGKILL" });
			prepareSuccessfulNpmSelfUpdate();
			vi.spyOn(console, "log").mockImplementation(() => {});
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

			await expect(main(["update", "--self", "--force"])).resolves.toBeUndefined();

			expectSuccessfulExitCode();
			expect(fakeAtomic.upgradeCalls()).toHaveLength(1);
			const warnings = errorSpy.mock.calls.map(([message]) => String(message));
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain("atomic intercom upgrade terminated by signal SIGKILL");
		},
	);

	it("does not run 'intercom upgrade' when the self update fails (#4538)", async () => {
		prepareSuccessfulNpmSelfUpdate();
		writeFileSync(
			join(tempDir, "fake-npm.cjs"),
			`const path=require("node:path"),args=process.argv.slice(2),prefix=args[args.indexOf("--prefix")+1];
if(args.includes("root")) { console.log(path.join(prefix,"lib","node_modules")); process.exit(0); }
process.exit(23);
`,
		);
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(main(["update", "--self", "--force"])).resolves.toBeUndefined();

		expect(process.exitCode).toBe(1);
		expect(fakeAtomic.upgradeCalls()).toEqual([]);
	});

	it("prints the Windows install-directory lock hint only on EBUSY/EPERM rename/unlink failures, not unrelated npm failures", async () => {
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
		const runWithStderr = async (stderrMessage: string): Promise<string> => {
			process.exitCode = 0;
			prepareSuccessfulNpmSelfUpdate();
			writeFileSync(
				join(tempDir, "fake-npm.cjs"),
				`const path=require("node:path"),args=process.argv.slice(2),prefix=args[args.indexOf("--prefix")+1];
if(args.includes("root")) { console.log(path.join(prefix,"lib","node_modules")); process.exit(0); }
process.stderr.write(${JSON.stringify(stderrMessage)});
process.exit(127);
`,
			);
			const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
			const stderrWriteSpy = vi.spyOn(process.stderr, "write").mockImplementation(((
				_chunk: unknown,
				encodingOrCallback?: unknown,
				callback?: unknown,
			) => {
				const done =
					typeof encodingOrCallback === "function"
						? (encodingOrCallback as () => void)
						: typeof callback === "function"
							? (callback as () => void)
							: undefined;
				done?.();
				return true;
			}) as typeof process.stderr.write);
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			try {
				await expect(main(["update", "--self", "--force"])).resolves.toBeUndefined();
				expect(process.exitCode).toBe(1);
				return errorSpy.mock.calls.map(([msg]) => String(msg)).join("\n");
			} finally {
				Object.defineProperty(process, "platform", originalPlatform);
				logSpy.mockRestore();
				errorSpy.mockRestore();
				stderrWriteSpy.mockRestore();
			}
		};

		const ebusyErrors = await runWithStderr(
			"npm error code EBUSY\nnpm error syscall rename\nnpm error errno -4082\nnpm error EBUSY: resource busy or locked, rename 'C:\\prefix\\node_modules\\@bastani\\atomic\\dist\\builtin\\intercom'\n",
		);
		expect(ebusyErrors).toContain("Close running atomic sessions");
		expect(ebusyErrors).toContain("atomic intercom restart");

		const unrelatedErrors = await runWithStderr(
			"npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@bastani/atomic\n",
		);
		expect(unrelatedErrors).not.toContain("Close running atomic sessions");
		expect(unrelatedErrors).not.toContain("atomic intercom restart");
	});
});
