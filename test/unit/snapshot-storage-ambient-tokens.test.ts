import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, it, vi } from "vitest";
import { HostCredentialManager } from "../../packages/coding-agent/src/core/snapshot-storage/credentials.js";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/registry.js";
import type {
	SnapshotObjectStore,
	SnapshotStorageTuning,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

interface FakeIdentityHooks {
	azureGetToken?: () => Promise<{ token: string; expiresOnTimestamp: number } | null>;
	awsProvider?: () => Promise<{
		accessKeyId: string;
		secretAccessKey: string;
		sessionToken?: string;
		expiration?: Date;
	}>;
	gcsGetAccessToken?: () => Promise<string | null>;
}

vi.mock("google-auth-library", () => ({
	GoogleAuth: class {
		getAccessToken() {
			const hooks = (globalThis as { __ambientTokenTestHooks?: FakeIdentityHooks }).__ambientTokenTestHooks;
			if (hooks?.gcsGetAccessToken === undefined) throw new Error("gcsGetAccessToken hook not set");
			return hooks.gcsGetAccessToken();
		}
	},
}));

const hooks: FakeIdentityHooks = {};
(globalThis as { __ambientTokenTestHooks?: FakeIdentityHooks }).__ambientTokenTestHooks = hooks;

const KEY = `data/sha256/00/${"0".repeat(64)}`;
const FAST_TUNING: Partial<SnapshotStorageTuning> = { maxRetries: 0, retryBaseDelayMs: 1, retryMaxDelayMs: 1 };

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

function namedError(name: string, message: string, extra: Record<string, unknown> = {}): Error {
	return Object.assign(new Error(message, extra.cause === undefined ? undefined : { cause: extra.cause }), {
		name,
		...extra,
	});
}

/** The shape `DefaultAzureCredential` throws when every credential in its chain fails. */
function azureChainError(managedIdentityMessage: string, managedIdentityCause: Error): Error {
	const errors = [
		namedError(
			"CredentialUnavailableError",
			"EnvironmentCredential is unavailable. No underlying credential could be used.",
		),
		namedError(
			"CredentialUnavailableError",
			`ManagedIdentityCredential: Authentication failed. Message ${managedIdentityMessage}`,
			{ cause: managedIdentityCause },
		),
		namedError("CredentialUnavailableError", "Azure CLI could not be found."),
	];
	return namedError(
		"AggregateAuthenticationError",
		`ChainedTokenCredential authentication failed.\n${errors.join("\n")}`,
		{ errors },
	);
}

const THROTTLED_MESSAGE =
	"invalid_request: Error(s): Not Available - Timestamp: Not Available - Description: Temporarily throttled, too many requests - Correlation ID: Not Available - Trace ID: Not Available";
const PROBE_UNAVAILABLE_MESSAGE = "Attempted to use the IMDS endpoint, but it is not available.";

function azureThrottled(): Error {
	return azureChainError(THROTTLED_MESSAGE, namedError("ServerError", THROTTLED_MESSAGE));
}

function azureProbeUnavailable(): Error {
	return azureChainError(
		PROBE_UNAVAILABLE_MESSAGE,
		namedError("CredentialUnavailableError", PROBE_UNAVAILABLE_MESSAGE),
	);
}

function azureIdentityNotFound(): Error {
	const message = "invalid_request: Identity not found";
	return azureChainError(message, namedError("ServerError", message));
}

async function installFakePackage(agentDir: string, name: string, source: string): Promise<void> {
	const dir = join(agentDir, "npm", "node_modules", ...name.split("/"));
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", main: "index.cjs" }));
	await writeFile(join(dir, "index.cjs"), source);
}

describe("ambient cloud identity tokens", () => {
	let agentDir: string;
	let server: Server;
	let endpoint: string;
	let seenAuthorization: string[] = [];
	const stores: SnapshotObjectStore[] = [];

	beforeAll(async () => {
		agentDir = await mkdtemp(join(tmpdir(), "atomic-ambient-token-"));
		await installFakePackage(
			agentDir,
			"@azure/identity",
			"exports.DefaultAzureCredential = class { getToken() { return globalThis.__ambientTokenTestHooks.azureGetToken(); } };",
		);
		await installFakePackage(
			agentDir,
			"@aws-sdk/credential-providers",
			"exports.fromNodeProviderChain = () => () => globalThis.__ambientTokenTestHooks.awsProvider();",
		);
		server = createServer((req, res) => {
			seenAuthorization.push(String(req.headers.authorization ?? ""));
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(agentDir, { recursive: true, force: true });
	});

	afterEach(async () => {
		vi.useRealTimers();
		hooks.azureGetToken = undefined;
		hooks.awsProvider = undefined;
		hooks.gcsGetAccessToken = undefined;
		seenAuthorization = [];
		for (const store of stores.splice(0)) await store.close();
	});

	async function azureStore(tuning: Partial<SnapshotStorageTuning> = FAST_TUNING): Promise<SnapshotObjectStore> {
		const store = await openSnapshotObjectStore({
			url: "az://myaccount/snapshots/p1",
			agentDir,
			env: {},
			azure: { endpoint },
			tuning,
		});
		stores.push(store);
		return store;
	}

	it("64 concurrent first requests on an Azure store share one token request", async () => {
		let calls = 0;
		hooks.azureGetToken = async () => {
			calls++;
			await new Promise((resolve) => setTimeout(resolve, 20));
			return { token: `token-${calls}`, expiresOnTimestamp: Date.now() + 3_600_000 };
		};
		const store = await azureStore();

		const results = await Promise.all(Array.from({ length: 64 }, () => store.head(KEY)));

		assert.deepEqual(results, Array(64).fill(undefined));
		assert.equal(calls, 1);
		assert.equal(seenAuthorization.length, 64);
		assert.ok(seenAuthorization.every((header) => header === "Bearer token-1"));
	});

	it("a throttled managed identity is retried once, reported as retryable, and the next request succeeds", async () => {
		let calls = 0;
		hooks.azureGetToken = async () => {
			calls++;
			if (calls <= 2) throw azureThrottled();
			return { token: "fresh", expiresOnTimestamp: Date.now() + 3_600_000 };
		};
		const store = await azureStore();

		const results = await Promise.allSettled(Array.from({ length: 8 }, () => store.head(KEY)));
		for (const result of results) {
			assert.equal(result.status, "rejected");
			const error = (result as PromiseRejectedResult).reason;
			assert.ok(error instanceof SnapshotStoreError);
			assert.equal(error.code, "throttled");
			assert.equal(error.retryable, true);
		}
		assert.equal(calls, 2);

		assert.equal(await store.head(KEY), undefined);
		assert.equal(calls, 3);
		assert.deepEqual(seenAuthorization, ["Bearer fresh"]);
	});

	it("one throttled token request is retried inside the shared request, so callers never see it", async () => {
		let calls = 0;
		hooks.azureGetToken = async () => {
			calls++;
			if (calls === 1) throw azureThrottled();
			return { token: "second-try", expiresOnTimestamp: Date.now() + 3_600_000 };
		};
		const store = await azureStore();

		await Promise.all(Array.from({ length: 8 }, () => store.head(KEY)));

		assert.equal(calls, 2);
		assert.equal(seenAuthorization.length, 8);
		assert.ok(seenAuthorization.every((header) => header === "Bearer second-try"));
	});

	it("a host without a managed identity still reports credentials-missing, and a failed request is never reused", async () => {
		let calls = 0;
		hooks.azureGetToken = async () => {
			calls++;
			throw azureProbeUnavailable();
		};
		const store = await azureStore();

		await assert.rejects(
			() => store.head(KEY),
			(error: unknown) =>
				error instanceof SnapshotStoreError && error.code === "credentials-missing" && !error.retryable,
		);
		assert.equal(calls, 2);

		hooks.azureGetToken = async () => {
			calls++;
			if (calls === 3) throw azureIdentityNotFound();
			return { token: "after-failures", expiresOnTimestamp: Date.now() + 3_600_000 };
		};
		await assert.rejects(
			() => store.head(KEY),
			(error: unknown) => error instanceof SnapshotStoreError && error.code === "credentials-missing",
		);
		assert.equal(calls, 3);

		assert.equal(await store.head(KEY), undefined);
		assert.equal(calls, 4);
		assert.deepEqual(seenAuthorization, ["Bearer after-failures"]);
	});

	it("refreshes once before expiry while the current token keeps serving, and never sends an expired token", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const t0 = Date.now();
		const tokens = [deferred<{ token: string; expiresOnTimestamp: number }>()];
		let calls = 0;
		hooks.azureGetToken = () => {
			calls++;
			const next = tokens[calls - 1];
			if (next === undefined) throw new Error(`unexpected token request ${calls}`);
			return next.promise;
		};
		const store = await azureStore();
		tokens[0].resolve({ token: "A", expiresOnTimestamp: t0 + 10 * 60_000 });
		await store.head(KEY);
		assert.equal(calls, 1);

		vi.setSystemTime(t0 + 6 * 60_000);
		tokens.push(deferred());
		await Promise.all(Array.from({ length: 20 }, () => store.head(KEY)));
		assert.equal(calls, 2);
		assert.ok(seenAuthorization.every((header) => header === "Bearer A"));

		tokens[1].resolve({ token: "B", expiresOnTimestamp: t0 + 70 * 60_000 });
		await tokens[1].promise;
		await new Promise((resolve) => setImmediate(resolve));
		seenAuthorization = [];
		await store.head(KEY);
		assert.deepEqual(seenAuthorization, ["Bearer B"]);
		assert.equal(calls, 2);

		vi.setSystemTime(t0 + 71 * 60_000);
		tokens.push(deferred());
		seenAuthorization = [];
		const waiting = store.head(KEY);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.deepEqual(seenAuthorization, []);
		tokens[2].resolve({ token: "C", expiresOnTimestamp: t0 + 130 * 60_000 });
		await waiting;
		assert.deepEqual(seenAuthorization, ["Bearer C"]);
		assert.equal(calls, 3);
	});

	it("one caller's abort does not fail the shared token request for the others", async () => {
		const token = deferred<{ token: string; expiresOnTimestamp: number }>();
		let calls = 0;
		hooks.azureGetToken = () => {
			calls++;
			return token.promise;
		};
		const store = await azureStore();
		const controller = new AbortController();

		const aborted = store.head(KEY, { signal: controller.signal });
		const other = store.head(KEY);
		await new Promise((resolve) => setTimeout(resolve, 10));
		controller.abort();
		await assert.rejects(
			aborted,
			(error: unknown) => error instanceof SnapshotStoreError && error.code === "aborted",
		);

		token.resolve({ token: "shared", expiresOnTimestamp: Date.now() + 3_600_000 });
		assert.equal(await other, undefined);
		assert.equal(calls, 1);
		assert.deepEqual(seenAuthorization, ["Bearer shared"]);
	});

	it("a token request that never answers is abandoned after requestTimeoutMs, so later requests start a new one", async () => {
		let calls = 0;
		hooks.azureGetToken = () => {
			calls++;
			if (calls === 1) return new Promise(() => undefined);
			return Promise.resolve({ token: "late", expiresOnTimestamp: Date.now() + 3_600_000 });
		};
		const store = await azureStore({ ...FAST_TUNING, requestTimeoutMs: 100 });

		await assert.rejects(
			() => store.head(KEY),
			(error: unknown) => error instanceof SnapshotStoreError && error.code === "unreachable" && error.retryable,
		);
		await new Promise((resolve) => setTimeout(resolve, 100));

		assert.equal(await store.head(KEY), undefined);
		assert.equal(calls, 2);
		assert.deepEqual(seenAuthorization, ["Bearer late"]);
	});

	it("64 concurrent first requests on an S3 store share one credential request", async () => {
		let calls = 0;
		hooks.awsProvider = async () => {
			calls++;
			await new Promise((resolve) => setTimeout(resolve, 20));
			return { accessKeyId: "AKIAEXAMPLE", secretAccessKey: "secret", sessionToken: "session" };
		};
		const store = await openSnapshotObjectStore({
			url: "s3://my-bucket/p1",
			agentDir,
			env: {},
			s3: { endpoint, region: "us-east-1" },
			tuning: FAST_TUNING,
		});
		stores.push(store);

		await Promise.all(Array.from({ length: 64 }, () => store.head(KEY)));
		await Promise.all(Array.from({ length: 8 }, () => store.head(KEY)));

		assert.equal(calls, 1);
		assert.equal(seenAuthorization.length, 72);
		assert.ok(seenAuthorization.every((header) => header.includes("Credential=AKIAEXAMPLE/")));
	});

	it("64 concurrent first requests on a GCS store share one token request, and a throttled one is retryable", async () => {
		const closed = createServer();
		await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
		const closedPort = (closed.address() as AddressInfo).port;
		await new Promise<void>((resolve) => closed.close(() => resolve()));
		const store = await openSnapshotObjectStore({
			url: "gs://my-bucket/p1",
			agentDir,
			env: {},
			gcs: { endpoint: `https://127.0.0.1:${closedPort}` },
			tuning: FAST_TUNING,
		});
		stores.push(store);

		let calls = 0;
		hooks.gcsGetAccessToken = async () => {
			calls++;
			await new Promise((resolve) => setTimeout(resolve, 20));
			return "gcs-token";
		};
		const results = await Promise.allSettled(Array.from({ length: 64 }, () => store.head(KEY)));
		assert.equal(calls, 1);
		for (const result of results) {
			const error = (result as PromiseRejectedResult).reason;
			assert.ok(error instanceof SnapshotStoreError);
			assert.equal(error.code, "unreachable");
			assert.ok(!error.summary.includes("token request"));
		}

		calls = 0;
		hooks.gcsGetAccessToken = async () => {
			calls++;
			throw Object.assign(new Error("Could not refresh access token: Too Many Requests"), { status: 429 });
		};
		await assert.rejects(
			() => store.head(KEY),
			(error: unknown) => error instanceof SnapshotStoreError && error.code === "throttled" && error.retryable,
		);
		assert.equal(calls, 2);
	});
});

describe("host credential refresh", () => {
	it("a refresh after a rejected credential asks the host for a new one even while a normal read is in flight", async () => {
		const forceRefreshFlags: boolean[] = [];
		const firstRead = deferred<void>();
		const manager = new HostCredentialManager({
			storageType: "gcs",
			storageUrl: "gs://my-bucket/p1",
			credential: async (options) => {
				const forceRefresh = options?.forceRefresh === true;
				forceRefreshFlags.push(forceRefresh);
				if (forceRefreshFlags.length === 1) await firstRead.promise;
				return { type: "gcs-token", accessToken: forceRefresh ? "rotated" : "rejected" };
			},
		});

		const normalRead = manager.get();
		const refreshes = [manager.refreshOnce(), manager.refreshOnce()];
		firstRead.resolve();

		assert.deepEqual(await normalRead, { type: "gcs-token", accessToken: "rejected" });
		for (const refreshed of await Promise.all(refreshes)) {
			assert.deepEqual(refreshed, { type: "gcs-token", accessToken: "rotated" });
		}
		assert.deepEqual(forceRefreshFlags, [false, true]);
		assert.deepEqual(await manager.get(), { type: "gcs-token", accessToken: "rotated" });
	});
});
