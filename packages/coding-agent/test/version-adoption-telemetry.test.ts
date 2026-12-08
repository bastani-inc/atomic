import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { VERSION, VERSION_ADOPTION_ENDPOINT } from "../src/config.js";
import { getClientIdentity } from "../src/core/client-identity.ts";
import { FileSettingsStorage, SettingsManager } from "../src/core/settings-manager.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import { engineLaunch } from "../src/modes/interactive-engine/engine-prewarm.ts";
import { preloadChangelog } from "../src/utils/changelog.js";
import { getPiUserAgent } from "../src/utils/pi-user-agent.js";
import { applyOfflineEnvironment } from "../src/utils/startup-environment.ts";

const VERSION_ADOPTION_ORIGIN = "https://atomic-version-adoption.bastani-atomic.workers.dev/v1/version-adoption";
const RELEASE_VERSION = "1.2.3";

const changelogFixture = vi.hoisted(() => ({ path: "" }));
const renameHook = vi.hoisted(() => ({ afterRename: undefined as (() => void) | undefined }));
const boundReleaseHook = vi.hoisted(() => ({
	wrapRelease: undefined as ((release: () => Promise<void>) => () => Promise<void>) | undefined,
}));
// Each launch's state work, and each answered ping's, starts by making sure the agent's cache folder exists. It ends
// when that folder or the agent folder is refused before it is bound, or when its binding is released.
const stateWork = vi.hoisted(() => ({ started: 0, ended: 0 }));

vi.mock("../src/core/rename-retry.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/core/rename-retry.ts")>();
	return {
		...actual,
		renameReplacingAsync: async (...args: Parameters<typeof actual.renameReplacingAsync>) => {
			await actual.renameReplacingAsync(...args);
			renameHook.afterRename?.();
		},
	};
});

vi.mock("../src/core/snapshots/private-state.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/core/snapshots/private-state.js")>();
	return {
		...actual,
		ensurePrivateStateFolder: async (folder: string) => {
			stateWork.started += 1;
			try {
				await actual.ensurePrivateStateFolder(folder);
			} catch (error) {
				stateWork.ended += 1;
				throw error;
			}
		},
		assertPrivateStateFolder: async (folder: string) => {
			// The cache folder is checked again once it is bound; a refusal then releases the binding.
			const beforeBinding = basename(folder) !== "cache";
			try {
				const trusted = await actual.assertPrivateStateFolder(folder);
				if (!trusted && beforeBinding) stateWork.ended += 1;
				return trusted;
			} catch (error) {
				if (beforeBinding) stateWork.ended += 1;
				throw error;
			}
		},
	};
});

vi.mock("../src/core/snapshot-storage/bound-directory.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/core/snapshot-storage/bound-directory.js")>();
	return {
		...actual,
		bindDirectory: async (...args: Parameters<typeof actual.bindDirectory>) => {
			let bound: Awaited<ReturnType<typeof actual.bindDirectory>>;
			try {
				bound = await actual.bindDirectory(...args);
			} catch (error) {
				stateWork.ended += 1;
				throw error;
			}
			if (!bound) {
				stateWork.ended += 1;
				return bound;
			}
			let released: Promise<void> | undefined;
			const release = () =>
				(released ??= bound.release().finally(() => {
					stateWork.ended += 1;
				}));
			return { ...bound, release: boundReleaseHook.wrapRelease ? boundReleaseHook.wrapRelease(release) : release };
		},
	};
});

vi.mock("../src/modes/interactive/interactive-mode-deps.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/modes/interactive/interactive-mode-deps.js")>();
	return {
		...actual,
		getChangelogPath: () => changelogFixture.path || actual.getChangelogPath(),
	};
});

type ChangelogHost = {
	session: { state: { messages: unknown[] } };
	settingsManager: SettingsManager;
	reportInstallTelemetry: ReturnType<typeof vi.fn<(version: string) => void>>;
};

async function getChangelogForDisplay(host: ChangelogHost): Promise<string | undefined> {
	await preloadChangelog(changelogFixture.path);
	const fn = Reflect.get(InteractiveMode.prototype, "getChangelogForDisplay") as (
		this: ChangelogHost,
	) => string | undefined;
	return fn.call(host);
}

function reportInstallTelemetry(host: { settingsManager: SettingsManager }, version: string): void {
	const fn = Reflect.get(InteractiveMode.prototype, "reportInstallTelemetry") as (
		this: { settingsManager: SettingsManager },
		version: string,
	) => void;
	fn.call(host, version);
}

function consent(agentDir: string): void {
	const path = join(agentDir, "settings.json");
	if (!existsSync(path)) writeFileSync(path, JSON.stringify({ enableAnalytics: true }));
}

function freshHost(settings: SettingsManager = SettingsManager.inMemory({ enableAnalytics: true })): ChangelogHost {
	return {
		session: { state: { messages: [] } },
		settingsManager: settings,
		reportInstallTelemetry: vi.fn(),
	};
}

function fetchUrl(input: RequestInfo | URL): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.href;
	return input.url;
}

function installFakeTimerAbortTimeout(): void {
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
		const controller = new AbortController();
		setTimeout(() => {
			controller.abort();
		}, ms);
		return controller.signal;
	});
}

function writeChangelog(content: string): void {
	writeFileSync(changelogFixture.path, content);
}

/**
 * Waits until `count` launches or answered pings started after `mark` (a `stateWork.started` reading) have finished
 * their state work, and every earlier one too. A fixed sleep instead lets a launch that a slow runner hasn't finished
 * read the state the test writes for its next step, or outlive the test. Work queued behind other work, or started by
 * an answered ping, starts in the same turn of the event loop that ends the work before it, so it is never missed.
 */
async function stateWorkDone(mark: number, count: number): Promise<void> {
	await vi.waitFor(
		() => {
			assert.ok(stateWork.started - mark >= count, `${stateWork.started - mark} of ${count} state work started`);
			assert.equal(stateWork.ended, stateWork.started, "state work still running");
		},
		{ timeout: 20_000, interval: 5 },
	);
}

let tempDir: string | undefined;
const SAVED_ENV_KEYS = ["ATOMIC_TELEMETRY", "PI_TELEMETRY", "ATOMIC_OFFLINE", "PI_OFFLINE"] as const;
let savedEnv: Partial<Record<(typeof SAVED_ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "version-adoption-"));
	changelogFixture.path = join(tempDir, "CHANGELOG.md");
	writeChangelog("# Changelog\n\n## [Unreleased]\n");
	savedEnv = {};
	for (const key of SAVED_ENV_KEYS) {
		savedEnv[key] = process.env[key];
		delete process.env[key];
	}
});

afterEach(async () => {
	vi.useRealTimers();
	try {
		await stateWorkDone(stateWork.started, 0);
	} finally {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		changelogFixture.path = "";
		renameHook.afterRename = undefined;
		boundReleaseHook.wrapRelease = undefined;
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = undefined;
		}
		for (const key of SAVED_ENV_KEYS) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
	}
});

describe("version-adoption telemetry", () => {
	// #2498
	it("exports VERSION_ADOPTION_ENDPOINT as the approved workers.dev origin", () => {
		assert.equal(VERSION_ADOPTION_ENDPOINT, VERSION_ADOPTION_ORIGIN);
	});

	it("ignores hostile endpoint environment variables after a fresh module load", async () => {
		const override = "https://override.invalid/x";
		vi.stubEnv("ATOMIC_VERSION_ADOPTION_ENDPOINT", override);
		vi.stubEnv("PI_VERSION_ADOPTION_ENDPOINT", override);
		vi.stubEnv("ATOMIC_TELEMETRY_ENDPOINT", override);
		vi.stubEnv("PI_TELEMETRY_ENDPOINT", override);
		vi.stubEnv("ATOMIC_TELEMETRY_URL", override);
		vi.stubEnv("PI_TELEMETRY_URL", override);

		vi.doUnmock("../src/modes/interactive/interactive-mode-deps.js");
		vi.resetModules();

		const { VERSION_ADOPTION_ENDPOINT: reloadedEndpoint } = await import("../src/config.js");
		const { InteractiveMode: ReloadedInteractiveMode } = await import("../src/modes/interactive/interactive-mode.js");
		const { SettingsManager: ReloadedSettingsManager } = await import("../src/core/settings-manager.js");

		assert.equal(reloadedEndpoint, "https://atomic-version-adoption.bastani-atomic.workers.dev/v1/version-adoption");

		const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);

		const version = "1.2.3+abc";
		const fn = Reflect.get(ReloadedInteractiveMode.prototype, "reportInstallTelemetry") as (
			this: { settingsManager: ReturnType<typeof ReloadedSettingsManager.inMemory> },
			version: string,
		) => void;
		fn.call({ settingsManager: ReloadedSettingsManager.inMemory({ enableAnalytics: true }) }, version);

		assert.equal(fetchMock.mock.calls.length, 1);
		assert.equal(
			fetchUrl(fetchMock.mock.calls[0]![0]),
			`${VERSION_ADOPTION_ORIGIN}?version=${encodeURIComponent(version)}`,
		);
	});

	it("pings once on the first interactive launch with fresh settings", async () => {
		const host = freshHost();
		assert.equal(host.settingsManager.getLastChangelogVersion(), undefined);
		assert.equal(await getChangelogForDisplay(host), undefined);
		assert.equal(host.settingsManager.getLastChangelogVersion(), VERSION);
		assert.equal(host.reportInstallTelemetry.mock.calls.length, 1);
		assert.ok(host.reportInstallTelemetry.mock.calls.some((args) => args.length === 1 && args[0] === VERSION));
	});

	it("does not ping before the user chooses, or after the user declines analytics", async () => {
		for (const settings of [SettingsManager.inMemory(), SettingsManager.inMemory({ enableAnalytics: false })]) {
			const host = freshHost(settings);
			assert.equal(await getChangelogForDisplay(host), undefined);
			assert.equal(host.settingsManager.getLastChangelogVersion(), VERSION);
			assert.equal(host.reportInstallTelemetry.mock.calls.length, 0);
		}
	});

	it("lets an explicit enableInstallTelemetry setting override the analytics choice", async () => {
		const optedIn = freshHost(SettingsManager.inMemory({ enableAnalytics: false, enableInstallTelemetry: true }));
		await getChangelogForDisplay(optedIn);
		assert.equal(optedIn.reportInstallTelemetry.mock.calls.length, 1);
		const optedOut = freshHost(SettingsManager.inMemory({ enableAnalytics: true, enableInstallTelemetry: false }));
		await getChangelogForDisplay(optedOut);
		assert.equal(optedOut.reportInstallTelemetry.mock.calls.length, 0);
	});

	it("follows the saved analytics choice in a file-backed settings file", async () => {
		for (const [enableAnalytics, pings] of [
			[true, 1],
			[false, 0],
		] as const) {
			const agentDir = join(tempDir!, `analytics-${enableAnalytics}-agent`);
			const cwd = join(tempDir!, `analytics-${enableAnalytics}-cwd`);
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(cwd, { recursive: true });
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ enableAnalytics }));
			const settings = SettingsManager.create(cwd, agentDir);
			const host = freshHost(settings);
			await getChangelogForDisplay(host);
			await settings.flush();
			await new Promise((resolve) => setTimeout(resolve, 20));
			assert.equal(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).lastChangelogVersion, VERSION);
			assert.equal(host.reportInstallTelemetry.mock.calls.length, pings);
		}
	});

	it("attributes provider requests to Atomic only after the user shares analytics", () => {
		assert.equal(getClientIdentity(SettingsManager.inMemory()).attribution, null);
		assert.equal(getClientIdentity(SettingsManager.inMemory({ enableAnalytics: false })).attribution, null);
		assert.notEqual(getClientIdentity(SettingsManager.inMemory({ enableAnalytics: true })).attribution, null);
	});

	it("ignores consent settings in a trusted project file and says so", async () => {
		for (const global of [{}, { enableAnalytics: false }, { enableInstallTelemetry: false }]) {
			const name = `project-consent-${Object.keys(global).join("-") || "unset"}`;
			const agentDir = join(tempDir!, `${name}-agent`);
			const cwd = join(tempDir!, `${name}-cwd`);
			mkdirSync(join(cwd, ".atomic"), { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify(global));
			writeFileSync(
				join(cwd, ".atomic", "settings.json"),
				JSON.stringify({ enableAnalytics: true, enableInstallTelemetry: true }),
			);
			const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });

			assert.equal(settings.getEnableInstallTelemetry(), false);
			assert.equal(settings.getEnableAnalytics(), global.enableAnalytics);
			assert.equal(getClientIdentity(settings).attribution, null);
			assert.deepEqual(
				settings
					.drainErrors()
					.filter(({ scope }) => scope === "project")
					.map(({ error }) => error.message),
				[
					'"enableAnalytics" is a global setting; ignoring the project value.',
					'"enableInstallTelemetry" is a global setting; ignoring the project value.',
				],
			);
			const host = freshHost(settings);
			await getChangelogForDisplay(host);
			await settings.flush();
			await new Promise((resolve) => setTimeout(resolve, 20));
			assert.equal(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).lastChangelogVersion, VERSION);
			assert.equal(host.reportInstallTelemetry.mock.calls.length, 0);
		}
	});

	it("keeps a runtime enableInstallTelemetry override over the analytics choice", () => {
		const optedIn = SettingsManager.inMemory({ enableAnalytics: false });
		optedIn.applyOverrides({ enableInstallTelemetry: true });
		assert.equal(optedIn.getEnableInstallTelemetry(), true);
		const optedOut = SettingsManager.inMemory({ enableAnalytics: true });
		optedOut.applyOverrides({ enableInstallTelemetry: false });
		assert.equal(optedOut.getEnableInstallTelemetry(), false);
	});

	it("does not ping when the same version is already recorded, including a reinstall that kept settings", async () => {
		const settings = SettingsManager.inMemory({ enableAnalytics: true });
		settings.setLastChangelogVersion(VERSION);
		const host = freshHost(settings);
		assert.equal(await getChangelogForDisplay(host), undefined);
		assert.equal(host.reportInstallTelemetry.mock.calls.length, 0);
		assert.equal(host.settingsManager.getLastChangelogVersion(), VERSION);
	});

	it("does not ping or record a version for a resumed session", async () => {
		const host = freshHost();
		host.session.state.messages.push({ role: "user" });
		assert.equal(await getChangelogForDisplay(host), undefined);
		assert.equal(host.reportInstallTelemetry.mock.calls.length, 0);
		assert.equal(host.settingsManager.getLastChangelogVersion(), undefined);
	});

	it("pings once on the first interactive launch after an update with changelog entries", async () => {
		writeChangelog("## [0.0.0]\n\n- current\n\n## [0.0.0-alpha.1]\n\n- previous\n");
		const settings = SettingsManager.inMemory({ enableAnalytics: true });
		settings.setLastChangelogVersion("0.0.0-alpha.1");
		const host = freshHost(settings);
		assert.ok(await getChangelogForDisplay(host));
		assert.equal(host.settingsManager.getLastChangelogVersion(), VERSION);
		assert.equal(host.reportInstallTelemetry.mock.calls.length, 1);
		assert.ok(host.reportInstallTelemetry.mock.calls.some((args) => args.length === 1 && args[0] === VERSION));
	});

	it("does not ping after an update whose version has no changelog section", async () => {
		writeChangelog("## [0.0.0-alpha.1]\n\n- previous\n");
		const settings = SettingsManager.inMemory({ enableAnalytics: true });
		settings.setLastChangelogVersion("0.0.0-alpha.1");
		const host = freshHost(settings);
		assert.equal(await getChangelogForDisplay(host), undefined);
		assert.equal(host.reportInstallTelemetry.mock.calls.length, 0);
		assert.equal(host.settingsManager.getLastChangelogVersion(), "0.0.0-alpha.1");
	});
});

describe("version-adoption request shape", () => {
	// #2498
	it("sends one GET with encoded version, User-Agent only, AbortSignal, and no body or identifiers", async () => {
		vi.useFakeTimers();
		installFakeTimerAbortTimeout();
		const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);

		const version = "1.2.3+abc";
		reportInstallTelemetry({ settingsManager: SettingsManager.inMemory({ enableAnalytics: true }) }, version);

		assert.equal(fetchMock.mock.calls.length, 1);
		const [input, init] = fetchMock.mock.calls[0]!;
		const url = fetchUrl(input);
		assert.equal(url, `${VERSION_ADOPTION_ORIGIN}?version=${encodeURIComponent(version)}`);
		assert.equal(
			url,
			"https://atomic-version-adoption.bastani-atomic.workers.dev/v1/version-adoption?version=1.2.3%2Babc",
		);

		assert.notEqual(init, undefined);
		assert.deepEqual(init?.headers, { "User-Agent": getPiUserAgent(version) });
		assert.equal(init?.headers instanceof Headers, false);
		assert.ok(!("method" in init!));
		assert.ok(!("body" in init!));
		assert.ok(!("credentials" in init!));
		assert.ok(init?.signal instanceof AbortSignal);
		assert.ok(vi.mocked(AbortSignal.timeout).mock.calls.some((args) => args.length === 1 && args[0] === 5000));
		assert.equal(init?.signal?.aborted, false);

		await vi.advanceTimersByTimeAsync(4999);
		assert.equal(init?.signal?.aborted, false);
		await vi.advanceTimersByTimeAsync(1);
		assert.equal(init?.signal?.aborted, true);
	});
});

describe("version-adoption opt-outs", () => {
	// #2498
	it("skips when enableInstallTelemetry is false", () => {
		const fetchMock = vi.fn();
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
		reportInstallTelemetry(
			{ settingsManager: SettingsManager.inMemory({ enableInstallTelemetry: false }) },
			RELEASE_VERSION,
		);
		assert.equal(fetchMock.mock.calls.length, 0);
	});

	it.each(["0", "false", "no"] as const)("skips when ATOMIC_TELEMETRY=%s even if the setting is true", (value) => {
		vi.stubEnv("ATOMIC_TELEMETRY", value);
		const fetchMock = vi.fn();
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
		reportInstallTelemetry({ settingsManager: SettingsManager.inMemory({ enableAnalytics: true }) }, RELEASE_VERSION);
		assert.equal(fetchMock.mock.calls.length, 0);
	});

	it.each(["1", "true", "yes"] as const)("sends when ATOMIC_TELEMETRY=%s even if the setting is false", (value) => {
		vi.stubEnv("ATOMIC_TELEMETRY", value);
		const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
		reportInstallTelemetry(
			{ settingsManager: SettingsManager.inMemory({ enableInstallTelemetry: false }) },
			RELEASE_VERSION,
		);
		assert.equal(fetchMock.mock.calls.length, 1);
	});

	it("honors PI_TELEMETRY as a legacy alias", () => {
		vi.stubEnv("PI_TELEMETRY", "0");
		const fetchMock = vi.fn();
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
		reportInstallTelemetry({ settingsManager: SettingsManager.inMemory({ enableAnalytics: true }) }, RELEASE_VERSION);
		assert.equal(fetchMock.mock.calls.length, 0);
	});

	it("lets ATOMIC_TELEMETRY win when both telemetry env vars are set", () => {
		const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);

		vi.stubEnv("ATOMIC_TELEMETRY", "0");
		vi.stubEnv("PI_TELEMETRY", "1");
		reportInstallTelemetry({ settingsManager: SettingsManager.inMemory({ enableAnalytics: true }) }, RELEASE_VERSION);
		assert.equal(fetchMock.mock.calls.length, 0);

		vi.stubEnv("ATOMIC_TELEMETRY", "1");
		vi.stubEnv("PI_TELEMETRY", "0");
		reportInstallTelemetry(
			{ settingsManager: SettingsManager.inMemory({ enableInstallTelemetry: false }) },
			RELEASE_VERSION,
		);
		assert.equal(fetchMock.mock.calls.length, 1);
	});

	it.each(["ATOMIC_OFFLINE", "PI_OFFLINE"] as const)("skips when %s=1 regardless of telemetry", (name) => {
		vi.stubEnv(name, "1");
		vi.stubEnv("ATOMIC_TELEMETRY", "1");
		const fetchMock = vi.fn();
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
		reportInstallTelemetry({ settingsManager: SettingsManager.inMemory({ enableAnalytics: true }) }, RELEASE_VERSION);
		assert.equal(fetchMock.mock.calls.length, 0);
	});

	it("skips dev placeholder version 0.0.0 and empty versions even when ATOMIC_TELEMETRY=1", () => {
		vi.stubEnv("ATOMIC_TELEMETRY", "1");
		const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
		reportInstallTelemetry({ settingsManager: SettingsManager.inMemory({ enableAnalytics: true }) }, "0.0.0");
		reportInstallTelemetry({ settingsManager: SettingsManager.inMemory({ enableAnalytics: true }) }, "  ");
		assert.equal(fetchMock.mock.calls.length, 0);
	});

	it("accepts valid SemVer 2.0.0 release strings (prerelease, build metadata, space-padded) and rejects non-SemVer or control-bearing versions without network or disk writes", async () => {
		vi.stubEnv("ATOMIC_TELEMETRY", "1");
		const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);

		const agentDir = join(tempDir!, "invalid-version-agent");
		const cwd = join(tempDir!, "invalid-version-cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		consent(agentDir);
		const fileManager = SettingsManager.create(cwd, agentDir);
		const statePath = join(agentDir, "cache", "version-adoption-state.json");

		const invalidVersions = [
			"1.2.3\r\nX-Injected: 1",
			"1.2.3\n",
			"1.2.3\t",
			"1.2.3&secret=token",
			"../../etc/passwd",
			"not-a-semver",
			"v1.2.3",
			"01.2.3",
			"1.02.3",
			"1.2.03",
			"1.2",
			"1.2.3.4",
			"1.2.3-",
			"1.2.3+",
			"1.2.3-.a",
			"1.2.3-a.",
			"1.2.3+.a",
			"1.2.3+a.",
			"1.2.3-alpha..1",
			"1.2.3+a..b",
			"1.2.3+a+b",
			"1.2.3-01",
			"1.2.3-alpha.1".padEnd(65, "0"),
			`${" ".repeat(260)}1.2.3`,
			"1.2.3-\u03c0",
		];

		for (const badVersion of invalidVersions) {
			reportInstallTelemetry({ settingsManager: SettingsManager.inMemory({ enableAnalytics: true }) }, badVersion);
			reportInstallTelemetry({ settingsManager: fileManager }, badVersion);
		}
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(fetchMock.mock.calls.length, 0);
		assert.equal(existsSync(statePath), false);

		const validCases: ReadonlyArray<readonly [string, string]> = [
			[" 1.2.4 ", "1.2.4"],
			["0.11.0-alpha.2", "0.11.0-alpha.2"],
			["0.11.0-rc.1+build.001", "0.11.0-rc.1+build.001"],
			["1.2.3+a-b", "1.2.3+a-b"],
			["1.2.3-0a", "1.2.3-0a"],
			["1.2.3-0-1", "1.2.3-0-1"],
			["1.2.3-0", "1.2.3-0"],
		];
		const memManager = SettingsManager.inMemory({ enableAnalytics: true });
		for (const [input] of validCases) {
			reportInstallTelemetry({ settingsManager: memManager }, input);
		}
		assert.equal(fetchMock.mock.calls.length, validCases.length);
		for (let i = 0; i < validCases.length; i += 1) {
			const [, expected] = validCases[i]!;
			const [inputUrl, init] = fetchMock.mock.calls[i]!;
			assert.equal(fetchUrl(inputUrl), `${VERSION_ADOPTION_ORIGIN}?version=${encodeURIComponent(expected)}`);
			assert.deepEqual(init?.headers, { "User-Agent": getPiUserAgent(expected) });
		}
	});

	it("maps --offline onto ENV_OFFLINE=1 for this process and the engine it starts", () => {
		vi.stubEnv("ATOMIC_OFFLINE", undefined);
		vi.stubEnv("PI_OFFLINE", undefined);
		assert.equal(applyOfflineEnvironment(["--offline"]), true);
		assert.equal(process.env.ATOMIC_OFFLINE, "1");
		const launch = engineLaunch({
			runtimeExecutable: "node",
			cliPath: "cli.js",
			cwd: tmpdir(),
			interactiveEngine: true,
		});
		assert.equal(launch.env.ATOMIC_OFFLINE, "1");
	});
});

describe("version-adoption nonblocking failure", () => {
	// #2498
	it("returns before fetch settles and never talks to other hosts", () => {
		let settled = false;
		const fetchMock = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					queueMicrotask(() => {
						settled = true;
						resolve(new Response(null, { status: 204 }));
					});
				}),
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
		assert.doesNotThrow(() =>
			reportInstallTelemetry(
				{ settingsManager: SettingsManager.inMemory({ enableAnalytics: true }) },
				RELEASE_VERSION,
			),
		);
		assert.equal(settled, false);
		assert.equal(fetchMock.mock.calls.length, 1);
		const requested = new URL(fetchUrl(fetchMock.mock.calls[0]![0]));
		assert.match(requested.href, /^https:\/\/atomic-version-adoption\.bastani-atomic\.workers\.dev\//);
		assert.notEqual(requested.hostname, "registry.npmjs.org");
		assert.notEqual(requested.hostname, "pi.dev");
	});

	it("swallows a rejected fetch without throwing, retrying, or leaking unhandled rejection", async () => {
		const reasons: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			reasons.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const fetchMock = vi.fn(() => Promise.reject(new Error("network down")));
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
			assert.doesNotThrow(() =>
				reportInstallTelemetry(
					{ settingsManager: SettingsManager.inMemory({ enableAnalytics: true }) },
					RELEASE_VERSION,
				),
			);
			await Promise.resolve();
			await Promise.resolve();
			assert.equal(fetchMock.mock.calls.length, 1);
			assert.deepEqual(reasons, []);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("swallows an abort without throwing, retrying, or leaking unhandled rejection", async () => {
		const reasons: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			reasons.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
				return new Promise<Response>((_resolve, reject) => {
					const signal = init?.signal;
					if (!signal) {
						reject(new Error("missing signal"));
						return;
					}
					if (signal.aborted) {
						reject(signal.reason);
						return;
					}
					signal.addEventListener("abort", () => {
						reject(signal.reason);
					});
				});
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
			vi.useFakeTimers();
			installFakeTimerAbortTimeout();
			assert.doesNotThrow(() =>
				reportInstallTelemetry(
					{ settingsManager: SettingsManager.inMemory({ enableAnalytics: true }) },
					RELEASE_VERSION,
				),
			);
			await vi.advanceTimersByTimeAsync(5000);
			await Promise.resolve();
			await Promise.resolve();
			assert.equal(fetchMock.mock.calls.length, 1);
			assert.deepEqual(reasons, []);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it.each([400, 429, 503])(
		"swallows a %s response without retrying or leaking unhandled rejection",
		async (status) => {
			const reasons: unknown[] = [];
			const onUnhandled = (reason: unknown) => {
				reasons.push(reason);
			};
			process.on("unhandledRejection", onUnhandled);
			try {
				const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status })));
				vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
				assert.doesNotThrow(() =>
					reportInstallTelemetry(
						{ settingsManager: SettingsManager.inMemory({ enableAnalytics: true }) },
						RELEASE_VERSION,
					),
				);
				await Promise.resolve();
				await Promise.resolve();
				assert.equal(fetchMock.mock.calls.length, 1);
				assert.equal(
					fetchUrl(fetchMock.mock.calls[0]![0]),
					`${VERSION_ADOPTION_ORIGIN}?version=${encodeURIComponent(RELEASE_VERSION)}`,
				);
				assert.deepEqual(reasons, []);
			} finally {
				process.off("unhandledRejection", onUnhandled);
			}
		},
	);
});

describe("version-adoption deduplication, persistence, and backoff", () => {
	it("sends at most one ping per version on the same install", () => {
		const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
		const settingsManager = SettingsManager.inMemory({ enableAnalytics: true });

		reportInstallTelemetry({ settingsManager }, "1.2.3");
		reportInstallTelemetry({ settingsManager }, "1.2.3");
		reportInstallTelemetry({ settingsManager }, "1.2.3");

		assert.equal(fetchMock.mock.calls.length, 1);
	});

	it("skips pings when global settings failed to load so broken settings cannot repeat every launch", async () => {
		const agentDir = join(tempDir!, "corrupt-agent");
		const cwd = join(tempDir!, "corrupt-cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), "{ invalid json");

		const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);

		consent(agentDir);
		const settingsManager = SettingsManager.create(cwd, agentDir);
		assert.ok(settingsManager.getGlobalSettingsLoadError());

		const host = freshHost(settingsManager);
		assert.equal(await getChangelogForDisplay(host), undefined);
		await settingsManager.flush();
		assert.equal(host.reportInstallTelemetry.mock.calls.length, 0);

		reportInstallTelemetry({ settingsManager }, "1.2.3");
		assert.equal(fetchMock.mock.calls.length, 0);
	});

	it("skips pings when recording lastChangelogVersion to disk fails", async () => {
		const agentDir = join(tempDir!, "unwritable-agent");
		const cwd = join(tempDir!, "unwritable-cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		const storage = new FileSettingsStorage(cwd, agentDir);
		vi.spyOn(storage, "withPrimaryWriteLockAsync").mockRejectedValue(new Error("EACCES: permission denied"));

		const settingsManager = SettingsManager.fromStorage(storage);
		const host = freshHost(settingsManager);
		assert.equal(await getChangelogForDisplay(host), undefined);
		await settingsManager.flush();
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(host.reportInstallTelemetry.mock.calls.length, 0);
	});

	it("sends at most one ping across two concurrent file-backed fresh launches sharing one agentDir", async () => {
		const agentDir = join(tempDir!, "race-agent");
		const cwd = join(tempDir!, "race-cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });

		consent(agentDir);
		const firstSettings = SettingsManager.create(cwd, agentDir);
		consent(agentDir);
		const secondSettings = SettingsManager.create(cwd, agentDir);
		const firstHost = freshHost(firstSettings);
		const secondHost = freshHost(secondSettings);

		await Promise.all([getChangelogForDisplay(firstHost), getChangelogForDisplay(secondHost)]);
		await Promise.all([firstSettings.flush(), secondSettings.flush()]);
		await vi.waitFor(() => {
			assert.equal(
				firstHost.reportInstallTelemetry.mock.calls.length + secondHost.reportInstallTelemetry.mock.calls.length,
				1,
			);
		});
	});

	it("backs off exponentially on HTTP 429 without Retry-After and suppresses pings during the window", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-07T08:00:00Z"));
		installFakeTimerAbortTimeout();
		const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 429 })));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
		const settingsManager = SettingsManager.inMemory({ enableAnalytics: true });

		reportInstallTelemetry({ settingsManager }, "1.2.3");
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchMock.mock.calls.length, 1);

		await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
		reportInstallTelemetry({ settingsManager }, "1.2.4");
		assert.equal(fetchMock.mock.calls.length, 1);

		await vi.advanceTimersByTimeAsync(60 * 1000);
		reportInstallTelemetry({ settingsManager }, "1.2.5");
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchMock.mock.calls.length, 2);

		await vi.advanceTimersByTimeAsync(119 * 60 * 1000);
		reportInstallTelemetry({ settingsManager }, "1.2.6");
		assert.equal(fetchMock.mock.calls.length, 2);

		await vi.advanceTimersByTimeAsync(60 * 1000);
		reportInstallTelemetry({ settingsManager }, "1.2.7");
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchMock.mock.calls.length, 3);
	});

	it("honors Retry-After seconds and HTTP-date headers clamped to 24 hours", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-07T08:00:00Z"));
		installFakeTimerAbortTimeout();
		const responses = [
			new Response(null, { status: 429, headers: { "Retry-After": "120" } }),
			new Response(null, { status: 429, headers: { "Retry-After": "Mon, 07 Dec 2026 08:05:00 GMT" } }),
			new Response(null, { status: 429, headers: { "Retry-After": "999999999" } }),
			new Response(null, { status: 204 }),
		];
		const fetchMock = vi.fn(() => Promise.resolve(responses.shift() ?? new Response(null, { status: 204 })));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
		const settingsManager = SettingsManager.inMemory({ enableAnalytics: true });

		reportInstallTelemetry({ settingsManager }, "2.0.1");
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchMock.mock.calls.length, 1);

		await vi.advanceTimersByTimeAsync(119_000);
		reportInstallTelemetry({ settingsManager }, "2.0.2");
		assert.equal(fetchMock.mock.calls.length, 1);

		await vi.advanceTimersByTimeAsync(1_000);
		reportInstallTelemetry({ settingsManager }, "2.0.3");
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchMock.mock.calls.length, 2);

		await vi.advanceTimersByTimeAsync(179_000);
		reportInstallTelemetry({ settingsManager }, "2.0.4");
		assert.equal(fetchMock.mock.calls.length, 2);

		await vi.advanceTimersByTimeAsync(1_000);
		reportInstallTelemetry({ settingsManager }, "2.0.5");
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchMock.mock.calls.length, 3);

		await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 - 1_000);
		reportInstallTelemetry({ settingsManager }, "2.0.6");
		assert.equal(fetchMock.mock.calls.length, 3);

		await vi.advanceTimersByTimeAsync(1_000);
		reportInstallTelemetry({ settingsManager }, "2.0.7");
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchMock.mock.calls.length, 4);
	});

	it("backs off for 15 minutes on HTTP 5xx and expires backoff when the clock jumps backwards", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-07T08:00:00Z"));
		installFakeTimerAbortTimeout();
		const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 503 })));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
		const settingsManager = SettingsManager.inMemory({ enableAnalytics: true });

		reportInstallTelemetry({ settingsManager }, "3.0.1");
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchMock.mock.calls.length, 1);

		await vi.advanceTimersByTimeAsync(14 * 60 * 1000);
		reportInstallTelemetry({ settingsManager }, "3.0.2");
		assert.equal(fetchMock.mock.calls.length, 1);

		vi.setSystemTime(new Date("2026-12-07T07:00:00Z"));
		reportInstallTelemetry({ settingsManager }, "3.0.3");
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchMock.mock.calls.length, 2);
	});

	it("falls back to exponential backoff when Retry-After is invalid or non-positive", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-07T08:00:00Z"));
		installFakeTimerAbortTimeout();
		const responses = [
			new Response(null, { status: 429, headers: { "Retry-After": "-10" } }),
			new Response(null, { status: 429, headers: { "Retry-After": "0" } }),
			new Response(null, { status: 204 }),
		];
		const fetchMock = vi.fn(() => Promise.resolve(responses.shift() ?? new Response(null, { status: 204 })));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
		const settingsManager = SettingsManager.inMemory({ enableAnalytics: true });

		reportInstallTelemetry({ settingsManager }, "2.5.1");
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchMock.mock.calls.length, 1);

		await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
		reportInstallTelemetry({ settingsManager }, "2.5.2");
		assert.equal(fetchMock.mock.calls.length, 1);

		await vi.advanceTimersByTimeAsync(60 * 1000);
		reportInstallTelemetry({ settingsManager }, "2.5.3");
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchMock.mock.calls.length, 2);

		await vi.advanceTimersByTimeAsync(119 * 60 * 1000);
		reportInstallTelemetry({ settingsManager }, "2.5.4");
		assert.equal(fetchMock.mock.calls.length, 2);

		await vi.advanceTimersByTimeAsync(60 * 1000);
		reportInstallTelemetry({ settingsManager }, "2.5.5");
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchMock.mock.calls.length, 3);
	});

	it("persists durable reported versions and 429 backoff across restarts, escalates failure count, clears backoff on 2xx, and refuses symlinks or unsafe directories", async () => {
		const agentDir = join(tempDir!, "file-backoff-agent");
		const cwd = join(tempDir!, "file-backoff-cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		const statePath = join(agentDir, "cache", "version-adoption-state.json");

		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "120" } }))
			.mockResolvedValueOnce(new Response(null, { status: 429 }))
			.mockResolvedValueOnce(new Response(null, { status: 204 }));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);

		consent(agentDir);
		const firstManager = SettingsManager.create(cwd, agentDir);
		let mark = stateWork.started;
		reportInstallTelemetry({ settingsManager: firstManager }, "4.0.1");
		await stateWorkDone(mark, 2);
		await vi.waitFor(() => {
			assert.equal(fetchMock.mock.calls.length, 1);
			assert.equal(existsSync(statePath), true);
			const saved = JSON.parse(readFileSync(statePath, "utf8")) as {
				reportedVersions: string[];
				backoff?: { failures: number };
			};
			assert.deepEqual(saved.reportedVersions, ["4.0.1"]);
			assert.equal(saved.backoff?.failures, 1);
		});

		consent(agentDir);
		const secondManager = SettingsManager.create(cwd, agentDir);
		mark = stateWork.started;
		reportInstallTelemetry({ settingsManager: secondManager }, "4.0.2");
		await stateWorkDone(mark, 1);
		assert.equal(fetchMock.mock.calls.length, 1);

		writeFileSync(
			statePath,
			JSON.stringify({
				reportedVersions: ["4.0.1"],
				backoff: { recordedAtMs: Date.now() - 10_000, backoffUntilMs: Date.now() - 1_000, failures: 1 },
			}),
		);
		consent(agentDir);
		const thirdManager = SettingsManager.create(cwd, agentDir);
		mark = stateWork.started;
		reportInstallTelemetry({ settingsManager: thirdManager }, "4.0.3");
		await stateWorkDone(mark, 2);
		await vi.waitFor(() => {
			assert.equal(fetchMock.mock.calls.length, 2);
			const persisted = JSON.parse(readFileSync(statePath, "utf8")) as {
				reportedVersions: string[];
				backoff?: { recordedAtMs: number; backoffUntilMs: number; failures: number };
			};
			assert.deepEqual(persisted.reportedVersions, ["4.0.1", "4.0.3"]);
			assert.equal(persisted.backoff?.failures, 2);
			assert.equal(
				(persisted.backoff?.backoffUntilMs ?? 0) - (persisted.backoff?.recordedAtMs ?? 0),
				2 * 60 * 60 * 1000,
			);
		});

		writeFileSync(statePath, "x".repeat(5000));
		consent(agentDir);
		const fourthManager = SettingsManager.create(cwd, agentDir);
		mark = stateWork.started;
		reportInstallTelemetry({ settingsManager: fourthManager }, "4.0.4");
		await stateWorkDone(mark, 2);
		await vi.waitFor(() => {
			assert.equal(fetchMock.mock.calls.length, 3);
			const persisted = JSON.parse(readFileSync(statePath, "utf8")) as {
				reportedVersions: string[];
				backoff?: unknown;
			};
			assert.deepEqual(persisted.reportedVersions, ["4.0.4"]);
			assert.equal(persisted.backoff, undefined);
		});

		if (process.platform !== "win32") {
			const symlinkAgentDir = join(tempDir!, "symlink-agent");
			mkdirSync(join(symlinkAgentDir, "cache"), { recursive: true });
			const outside = join(tempDir!, "outside-state.json");
			const outsidePayload = JSON.stringify({
				reportedVersions: [],
				backoff: { recordedAtMs: Date.now(), backoffUntilMs: Date.now() + 600_000, failures: 1 },
			});
			writeFileSync(outside, outsidePayload);
			const linkPath = join(symlinkAgentDir, "cache", "version-adoption-state.json");
			symlinkSync(outside, linkPath);
			const symlinkFetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
			vi.spyOn(globalThis, "fetch").mockImplementation(symlinkFetch);
			consent(symlinkAgentDir);
			const symlinkManager = SettingsManager.create(cwd, symlinkAgentDir);
			mark = stateWork.started;
			reportInstallTelemetry({ settingsManager: symlinkManager }, "4.0.5");
			await stateWorkDone(mark, 1);
			assert.equal(symlinkFetch.mock.calls.length, 0);
			assert.equal(readFileSync(outside, "utf8"), outsidePayload);
			assert.equal(lstatSync(linkPath).isSymbolicLink(), true);

			const symlinkCacheAgentDir = join(tempDir!, "symlink-cache-agent");
			mkdirSync(symlinkCacheAgentDir, { recursive: true });
			const outsideCacheDir = join(tempDir!, "outside-cache");
			mkdirSync(outsideCacheDir, { recursive: true });
			symlinkSync(outsideCacheDir, join(symlinkCacheAgentDir, "cache"));
			const cacheLinkFetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
			vi.spyOn(globalThis, "fetch").mockImplementation(cacheLinkFetch);
			consent(symlinkCacheAgentDir);
			const cacheLinkManager = SettingsManager.create(cwd, symlinkCacheAgentDir);
			mark = stateWork.started;
			reportInstallTelemetry({ settingsManager: cacheLinkManager }, "4.0.6");
			await stateWorkDone(mark, 1);
			assert.equal(cacheLinkFetch.mock.calls.length, 0);
			assert.equal(existsSync(join(outsideCacheDir, "version-adoption-state.json")), false);

			const writableAgentDir = join(tempDir!, "world-writable-agent");
			mkdirSync(writableAgentDir, { recursive: true });
			chmodSync(writableAgentDir, 0o777);
			const writableFetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
			vi.spyOn(globalThis, "fetch").mockImplementation(writableFetch);
			consent(writableAgentDir);
			const writableManager = SettingsManager.create(cwd, writableAgentDir);
			mark = stateWork.started;
			reportInstallTelemetry({ settingsManager: writableManager }, "4.0.7");
			await stateWorkDone(mark, 1);
			assert.equal(writableFetch.mock.calls.length, 0);
			chmodSync(writableAgentDir, 0o700);

			const writableStateAgentDir = join(tempDir!, "world-writable-state-file-agent");
			mkdirSync(join(writableStateAgentDir, "cache"), { recursive: true });
			const writableStatePath = join(writableStateAgentDir, "cache", "version-adoption-state.json");
			writeFileSync(writableStatePath, JSON.stringify({ reportedVersions: [] }));
			chmodSync(writableStatePath, 0o666);
			const writableStateFetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
			vi.spyOn(globalThis, "fetch").mockImplementation(writableStateFetch);
			consent(writableStateAgentDir);
			const writableStateManager = SettingsManager.create(cwd, writableStateAgentDir);
			mark = stateWork.started;
			reportInstallTelemetry({ settingsManager: writableStateManager }, "4.0.8");
			await stateWorkDone(mark, 1);
			assert.equal(writableStateFetch.mock.calls.length, 0);
			chmodSync(writableStatePath, 0o600);

			const writableSettingsAgentDir = join(tempDir!, "world-writable-settings-file-agent");
			mkdirSync(writableSettingsAgentDir, { recursive: true });
			const writableSettingsPath = join(writableSettingsAgentDir, "settings.json");
			writeFileSync(writableSettingsPath, JSON.stringify({ enableInstallTelemetry: true }));
			chmodSync(writableSettingsPath, 0o666);
			const writableSettingsFetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
			vi.spyOn(globalThis, "fetch").mockImplementation(writableSettingsFetch);
			consent(writableSettingsAgentDir);
			const writableSettingsManager = SettingsManager.create(cwd, writableSettingsAgentDir);
			mark = stateWork.started;
			reportInstallTelemetry({ settingsManager: writableSettingsManager }, "4.0.9");
			await stateWorkDone(mark, 1);
			assert.equal(writableSettingsFetch.mock.calls.length, 0);
			chmodSync(writableSettingsPath, 0o600);
		}
	});

	it("honors a newly persisted enableInstallTelemetry opt-out on a stale settings manager while keeping ATOMIC_TELEMETRY=1 override", async () => {
		const agentDir = join(tempDir!, "stale-optout-agent");
		const cwd = join(tempDir!, "stale-optout-cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });

		consent(agentDir);
		const staleManager = SettingsManager.create(cwd, agentDir);
		assert.equal(staleManager.getEnableInstallTelemetry(), true);

		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ enableInstallTelemetry: false }, null, 2));

		const host = freshHost(staleManager);
		assert.equal(await getChangelogForDisplay(host), undefined);
		await staleManager.flush();
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(host.reportInstallTelemetry.mock.calls.length, 0);
		const savedAfterOptOut = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as Record<
			string,
			unknown
		>;
		assert.equal(savedAfterOptOut.enableInstallTelemetry, false);
		assert.equal(savedAfterOptOut.lastChangelogVersion, VERSION);

		const directFetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
		vi.spyOn(globalThis, "fetch").mockImplementation(directFetch);
		const mark = stateWork.started;
		reportInstallTelemetry({ settingsManager: staleManager }, "5.0.1");
		await stateWorkDone(mark, 1);
		assert.equal(directFetch.mock.calls.length, 0);

		const overrideAgentDir = join(tempDir!, "stale-override-agent");
		mkdirSync(overrideAgentDir, { recursive: true });
		consent(overrideAgentDir);
		const staleOverrideManager = SettingsManager.create(cwd, overrideAgentDir);
		writeFileSync(
			join(overrideAgentDir, "settings.json"),
			JSON.stringify({ enableInstallTelemetry: false }, null, 2),
		);
		vi.stubEnv("ATOMIC_TELEMETRY", "1");
		const overrideHost = freshHost(staleOverrideManager);
		assert.equal(await getChangelogForDisplay(overrideHost), undefined);
		await staleOverrideManager.flush();
		await vi.waitFor(() => {
			assert.equal(overrideHost.reportInstallTelemetry.mock.calls.length, 1);
		});
	});

	it("rechecks disk consent after the state write, catching mid-flight disk opt-outs and disappearing env overrides", async () => {
		const agentDir = join(tempDir!, "midflight-disk-optout-agent");
		const cwd = join(tempDir!, "midflight-disk-optout-cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });

		const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);

		let renameRan = false;
		renameHook.afterRename = () => {
			renameRan = true;
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ enableInstallTelemetry: false }, null, 2));
		};
		consent(agentDir);
		const manager = SettingsManager.create(cwd, agentDir);
		let mark = stateWork.started;
		reportInstallTelemetry({ settingsManager: manager }, "5.1.1");
		await stateWorkDone(mark, 1);
		assert.equal(renameRan, true);
		assert.equal(fetchMock.mock.calls.length, 0);

		for (const [index, onDisk] of [{ enableAnalytics: false }, {}].entries()) {
			const choiceDir = join(tempDir!, `midflight-analytics-optout-${index}-agent`);
			mkdirSync(choiceDir, { recursive: true });
			consent(choiceDir);
			const choiceManager = SettingsManager.create(cwd, choiceDir);
			assert.equal(choiceManager.getEnableInstallTelemetry(), true);
			let choiceRenameRan = false;
			renameHook.afterRename = () => {
				choiceRenameRan = true;
				writeFileSync(join(choiceDir, "settings.json"), JSON.stringify(onDisk, null, 2));
			};
			mark = stateWork.started;
			reportInstallTelemetry({ settingsManager: choiceManager }, `5.1.${4 + index}`);
			await stateWorkDone(mark, 1);
			assert.equal(choiceRenameRan, true);
			assert.equal(fetchMock.mock.calls.length, 0);
		}

		const overrideDropDir = join(tempDir!, "midflight-override-drop-agent");
		mkdirSync(overrideDropDir, { recursive: true });
		writeFileSync(join(overrideDropDir, "settings.json"), JSON.stringify({ enableInstallTelemetry: false }, null, 2));
		consent(overrideDropDir);
		const overrideDropManager = SettingsManager.create(cwd, overrideDropDir);
		vi.stubEnv("ATOMIC_TELEMETRY", "1");
		let overrideRenameRan = false;
		renameHook.afterRename = () => {
			overrideRenameRan = true;
			delete process.env.ATOMIC_TELEMETRY;
		};
		mark = stateWork.started;
		reportInstallTelemetry({ settingsManager: overrideDropManager }, "5.1.2");
		await stateWorkDone(mark, 1);
		assert.equal(overrideRenameRan, true);
		assert.equal(fetchMock.mock.calls.length, 0);

		const offlineCancelDir = join(tempDir!, "midflight-offline-cancel-agent");
		mkdirSync(offlineCancelDir, { recursive: true });
		consent(offlineCancelDir);
		const offlineCancelManager = SettingsManager.create(cwd, offlineCancelDir);
		let offlineRenameRan = false;
		renameHook.afterRename = () => {
			offlineRenameRan = true;
			vi.stubEnv("ATOMIC_OFFLINE", "1");
		};
		mark = stateWork.started;
		reportInstallTelemetry({ settingsManager: offlineCancelManager }, "5.1.3");
		await stateWorkDone(mark, 1);
		assert.equal(offlineRenameRan, true);
		assert.equal(fetchMock.mock.calls.length, 0);
		renameHook.afterRename = undefined;
		vi.stubEnv("ATOMIC_OFFLINE", undefined);

		const releaseOrderDir = join(tempDir!, "release-order-agent");
		mkdirSync(releaseOrderDir, { recursive: true });
		const events: string[] = [];
		const orderedFetch = vi.fn(() => {
			events.push("fetch");
			return Promise.resolve(new Response(null, { status: 204 }));
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(orderedFetch);
		let finishRelease!: () => void;
		const releaseGate = new Promise<void>((resolve) => {
			finishRelease = resolve;
		});
		boundReleaseHook.wrapRelease = (origRelease) => async () => {
			events.push("release-start");
			boundReleaseHook.wrapRelease = undefined;
			await releaseGate;
			await origRelease();
		};
		consent(releaseOrderDir);
		const releaseOrderManager = SettingsManager.create(cwd, releaseOrderDir);
		mark = stateWork.started;
		reportInstallTelemetry({ settingsManager: releaseOrderManager }, "5.1.4");
		try {
			await vi.waitFor(() => {
				assert.deepEqual(events, ["fetch", "release-start"]);
			});
		} finally {
			finishRelease();
		}
		await stateWorkDone(mark, 2);
	});

	it("does not let an earlier overlapping 2xx response clear a newer active 429 backoff", async () => {
		let resolveFirst!: (response: Response) => void;
		const firstPromise = new Promise<Response>((resolve) => {
			resolveFirst = resolve;
		});
		const responses = [
			firstPromise,
			Promise.resolve(new Response(null, { status: 429, headers: { "Retry-After": "300" } })),
		];
		const fetchMock = vi.fn(() => responses.shift() ?? Promise.resolve(new Response(null, { status: 204 })));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);

		const memManager = SettingsManager.inMemory({ enableAnalytics: true });
		reportInstallTelemetry({ settingsManager: memManager }, "6.0.1");
		reportInstallTelemetry({ settingsManager: memManager }, "6.0.2");
		await Promise.resolve();
		await Promise.resolve();
		assert.equal(fetchMock.mock.calls.length, 2);

		resolveFirst(new Response(null, { status: 204 }));
		await Promise.resolve();
		await Promise.resolve();

		reportInstallTelemetry({ settingsManager: memManager }, "6.0.3");
		assert.equal(fetchMock.mock.calls.length, 2);

		const agentDir = join(tempDir!, "out-of-order-agent");
		const cwd = join(tempDir!, "out-of-order-cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		const statePath = join(agentDir, "cache", "version-adoption-state.json");

		let resolveFileFirst!: (response: Response) => void;
		const fileFirstPromise = new Promise<Response>((resolve) => {
			resolveFileFirst = resolve;
		});
		const fileResponses = [
			fileFirstPromise,
			Promise.resolve(new Response(null, { status: 429, headers: { "Retry-After": "300" } })),
		];
		const fileFetch = vi.fn(() => fileResponses.shift() ?? Promise.resolve(new Response(null, { status: 204 })));
		vi.spyOn(globalThis, "fetch").mockImplementation(fileFetch);

		consent(agentDir);
		const fileManager = SettingsManager.create(cwd, agentDir);
		let mark = stateWork.started;
		reportInstallTelemetry({ settingsManager: fileManager }, "6.1.1");
		reportInstallTelemetry({ settingsManager: fileManager }, "6.1.2");
		await stateWorkDone(mark, 3);
		await vi.waitFor(() => {
			assert.equal(fileFetch.mock.calls.length, 2);
			const saved = JSON.parse(readFileSync(statePath, "utf8")) as { backoff?: { failures: number } };
			assert.equal(saved.backoff?.failures, 1);
		});

		mark = stateWork.started;
		resolveFileFirst(new Response(null, { status: 204 }));
		await stateWorkDone(mark, 1);

		const afterLateSuccess = JSON.parse(readFileSync(statePath, "utf8")) as {
			reportedVersions: string[];
			backoff?: { failures: number; backoffUntilMs: number };
		};
		assert.equal(afterLateSuccess.backoff?.failures, 1);
		assert.ok((afterLateSuccess.backoff?.backoffUntilMs ?? 0) > Date.now());

		consent(agentDir);
		const nextManager = SettingsManager.create(cwd, agentDir);
		mark = stateWork.started;
		reportInstallTelemetry({ settingsManager: nextManager }, "6.1.3");
		await stateWorkDone(mark, 1);
		assert.equal(fileFetch.mock.calls.length, 2);
	});

	it("survives mixed-version switching (1.2.4 -> 1.2.3 -> 1.2.4) across fresh module loads without a second ping for 1.2.4", async () => {
		const agentDir = join(tempDir!, "mixed-version-agent");
		const cwd = join(tempDir!, "mixed-version-cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });

		const pingedVersions: string[] = [];
		const fetchMock = vi.fn((input: RequestInfo | URL) => {
			const parsed = new URL(fetchUrl(input));
			pingedVersions.push(parsed.searchParams.get("version") ?? "");
			return Promise.resolve(new Response(null, { status: 204 }));
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);

		const runFreshProcess = async (version: string, changelogText: string): Promise<string | undefined> => {
			writeChangelog(changelogText);
			vi.resetModules();
			const { SettingsManager: FreshSettingsManager } = await import("../src/core/settings-manager.js");
			const { sendVersionAdoptionPing: freshSend } = await import("../src/core/telemetry.ts");
			const {
				getEntriesForVersion: freshGetEntriesForVersion,
				getNewEntries: freshGetNewEntries,
				parseChangelog: freshParseChangelog,
			} = await import("../src/utils/changelog.ts");
			const { recordLastChangelogVersion: freshRecord } = await import("../src/core/settings-manager-core.ts");

			consent(agentDir);
			const mgr = FreshSettingsManager.create(cwd, agentDir);
			const lastVersion = mgr.getLastChangelogVersion();
			let shouldRecord = false;
			if (!lastVersion) {
				shouldRecord = true;
			} else {
				const entries = freshParseChangelog(changelogFixture.path);
				const newEntries = freshGetNewEntries(entries, lastVersion, version);
				if (freshGetEntriesForVersion(newEntries, version).length > 0) {
					shouldRecord = true;
				}
			}
			if (shouldRecord) {
				const recorded = await freshRecord(mgr, version);
				if (recorded.transitioned && recorded.enableInstallTelemetry) {
					freshSend(mgr, version);
				}
			}
			await mgr.flush();
			return mgr.getLastChangelogVersion();
		};

		const statePath = join(agentDir, "cache", "version-adoption-state.json");
		let mark = stateWork.started;
		assert.equal(await runFreshProcess("1.2.4", "## [1.2.4]\n\n- newer\n\n## [1.2.3]\n\n- older\n"), "1.2.4");
		await stateWorkDone(mark, 2);
		await vi.waitFor(() => {
			assert.deepEqual(pingedVersions, ["1.2.4"]);
			assert.equal(existsSync(statePath), true);
		});

		assert.equal(await runFreshProcess("1.2.3", "## [1.2.3]\n\n- older\n"), "1.2.4");
		assert.deepEqual(pingedVersions, ["1.2.4"]);

		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ enableAnalytics: true, lastChangelogVersion: "1.2.3" }, null, 2),
		);
		mark = stateWork.started;
		assert.equal(await runFreshProcess("1.2.4", "## [1.2.4]\n\n- newer\n\n## [1.2.3]\n\n- older\n"), "1.2.4");
		await stateWorkDone(mark, 1);
		assert.deepEqual(pingedVersions, ["1.2.4"]);

		mark = stateWork.started;
		assert.equal(await runFreshProcess("1.2.5", "## [1.2.5]\n\n- newest\n\n## [1.2.4]\n\n- newer\n"), "1.2.5");
		await stateWorkDone(mark, 2);
		await vi.waitFor(() => {
			assert.deepEqual(pingedVersions, ["1.2.4", "1.2.5"]);
		});
	});
});
