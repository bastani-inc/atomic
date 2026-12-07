import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { ENV_AGENT_DIR, ENV_OFFLINE } from "../src/config.js";
import { isManagedToolDownloadError, isManagedToolError } from "../src/utils/managed-tool-errors.js";

type ExecFileCallback = (error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void;

const mocks = vi.hoisted(() => ({
	execFile: vi.fn<(command: string, args: readonly string[], options: object, callback: ExecFileCallback) => void>(),
}));

// Neither fd nor ripgrep is on PATH, and find cannot fall back to the native search.
vi.mock("child_process", async () => {
	const actual = await vi.importActual<typeof import("child_process")>("child_process");
	return { ...actual, execFile: mocks.execFile };
});
vi.mock("../src/core/tools/search-native.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/core/tools/search-native.js")>()),
	loadNativeSearchBinding: () => null,
}));

/** The grep and find tool calls report why their managed tool could not be downloaded (#4389). */
describe("search tools when their managed tool cannot be downloaded (#4389)", () => {
	let tempDir: string;
	let workDir: string;
	let grep: ReturnType<typeof import("../src/core/tools/grep.js").createGrepTool>;
	let find: ReturnType<typeof import("../src/core/tools/find.js").createFindTool>;
	const lookupFailure = new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND github.com") });

	beforeEach(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "atomic-search-download-failure-"));
		workDir = join(tempDir, "work");
		vi.stubEnv(ENV_AGENT_DIR, join(tempDir, "agent"));
		vi.stubEnv(ENV_OFFLINE, "");
		vi.stubEnv("PI_OFFLINE", "");
		mocks.execFile.mockReset();
		mocks.execFile.mockImplementation((command, _args, _options, callback) => {
			const notFound: NodeJS.ErrnoException = new Error(`spawn ${command} ENOENT`);
			notFound.code = "ENOENT";
			queueMicrotask(() => callback(notFound, "", ""));
		});
		vi.spyOn(globalThis, "fetch").mockRejectedValue(lookupFailure);
		vi.resetModules();
		mkdirSync(workDir);
		writeFileSync(join(workDir, "notes.txt"), "needle\n");
		grep = (await import("../src/core/tools/grep.js")).createGrepTool(workDir);
		find = (await import("../src/core/tools/find.js")).createFindTool(workDir);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it.each([
		["grep", "rg", "https://github.com/BurntSushi/ripgrep/releases/latest"],
		["find", "fd", "https://github.com/sharkdp/fd/releases/latest"],
	] as const)("%s rejects with the %s download failure, its URL and its cause", async (toolName, tool, url) => {
		const call =
			toolName === "grep"
				? grep.execute("grep-download-failure", { pattern: "needle", path: workDir, literal: true })
				: find.execute("find-download-failure", { paths: ["**/*.txt"] });

		const error = await call.catch((caught: Error) => caught);

		assert.ok(isManagedToolDownloadError(error));
		assert.deepEqual([error.fields.tool, error.fields.phase, error.fields.url], [tool, "resolve-version", url]);
		assert.equal(error.cause, lookupFailure);
	});

	it.each([
		[
			"grep",
			"Atomic runs this search with ripgrep (`rg`), which isn't installed, and Atomic didn't download it (ripgrep not found. Offline mode enabled, skipping download). Install ripgrep so `rg` is on PATH, for example with `brew install ripgrep` on macOS or `sudo apt install ripgrep` on Debian and Ubuntu, then search again.",
		],
		[
			"find",
			"Atomic runs this search with `fd`, which isn't installed, and Atomic didn't download it (fd not found. Offline mode enabled, skipping download). Install fd so `fd` or `fdfind` is on PATH, for example with `brew install fd` on macOS or `sudo apt install fd-find` on Debian and Ubuntu, then search again.",
		],
	] as const)(
		"%s keeps its plain error, with how to install the tool, when no download was tried",
		async (toolName, message) => {
			vi.stubEnv(ENV_OFFLINE, "1");
			const call =
				toolName === "grep"
					? grep.execute("grep-offline", { pattern: "needle", path: workDir, literal: true })
					: find.execute("find-offline", { paths: ["**/*.txt"] });

			const error = await call.catch((caught: Error) => caught);

			assert.ok(!isManagedToolError(error));
			assert.equal(error.message, message);
			assert.equal(vi.mocked(fetch).mock.calls.length, 0);
		},
	);
});
