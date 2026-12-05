import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, it, vi } from "vitest";
import { HostCredentialManager } from "../../packages/coding-agent/src/core/snapshot-storage/credentials.js";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/registry.js";
import {
	dataObjectKey,
	type SnapshotObjectStore,
	type SnapshotStorageTuning,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

interface FakeIdentityHooks {
	afterReadFile?: () => Promise<void>;
	beforeStat?: () => Promise<void>;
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

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		stat: async (...args: Parameters<typeof actual.stat>) => {
			const hold = (globalThis as { __ambientTokenTestHooks?: FakeIdentityHooks }).__ambientTokenTestHooks
				?.beforeStat;
			if (hold !== undefined) await hold();
			return actual.stat(...args);
		},
		readFile: async (...args: Parameters<typeof actual.readFile>) => {
			const contents = await actual.readFile(...args);
			const hold = (globalThis as { __ambientTokenTestHooks?: FakeIdentityHooks }).__ambientTokenTestHooks
				?.afterReadFile;
			if (hold !== undefined) await hold();
			return contents;
		},
	};
});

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
	const notFound = async (_req: IncomingMessage, res: ServerResponse) => {
		res.writeHead(404);
		res.end();
	};
	let respond: (req: IncomingMessage, res: ServerResponse) => Promise<void> = notFound;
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
			req.resume();
			req.on("end", () => void respond(req, res));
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
		respond = notFound;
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

	it("a token that expired while its request was pending is never sent or cached", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const t0 = Date.now();
		const held = deferred<{ token: string; expiresOnTimestamp: number }>();
		let calls = 0;
		hooks.azureGetToken = () => {
			calls++;
			if (calls === 1) return held.promise;
			return Promise.resolve({ token: "valid", expiresOnTimestamp: Date.now() + 3_600_000 });
		};
		const store = await azureStore();

		const waiting = store.head(KEY);
		await new Promise((resolve) => setTimeout(resolve, 10));
		vi.setSystemTime(t0 + 2 * 60_000);
		held.resolve({ token: "stale", expiresOnTimestamp: t0 + 60_000 });
		await assert.rejects(
			waiting,
			(error: unknown) => error instanceof SnapshotStoreError && error.code === "credentials-expired",
		);
		assert.deepEqual(seenAuthorization, []);

		assert.equal(await store.head(KEY), undefined);
		assert.equal(calls, 2);
		assert.deepEqual(seenAuthorization, ["Bearer valid"]);
	});

	it("a token storage rejected with 401 isn't cached again when a refresh returns it", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const t0 = Date.now();
		const rejected = new Set<string>();
		respond = async (req, res) => {
			res.writeHead(rejected.has(String(req.headers.authorization)) ? 401 : 404);
			res.end();
		};
		const refresh = deferred<{ token: string; expiresOnTimestamp: number }>();
		let calls = 0;
		hooks.azureGetToken = () => {
			calls++;
			if (calls === 1) return Promise.resolve({ token: "first", expiresOnTimestamp: t0 + 10 * 60_000 });
			if (calls === 2) return refresh.promise;
			return Promise.resolve({ token: "second", expiresOnTimestamp: t0 + 70 * 60_000 });
		};
		const store = await azureStore();
		assert.equal(await store.head(KEY), undefined);

		vi.setSystemTime(t0 + 6 * 60_000);
		rejected.add("Bearer first");
		await assert.rejects(
			() => store.head(KEY),
			(error: unknown) => error instanceof SnapshotStoreError && error.statusCode === 401,
		);
		assert.equal(calls, 2);
		refresh.resolve({ token: "first", expiresOnTimestamp: t0 + 10 * 60_000 });
		await refresh.promise;
		await new Promise((resolve) => setImmediate(resolve));

		seenAuthorization = [];
		assert.equal(await store.head(KEY), undefined);
		assert.deepEqual(seenAuthorization, ["Bearer second"]);
		assert.equal(calls, 3);
	});

	it("a token storage already rejected is never sent again while it is the last one rejected", async () => {
		respond = async (req, res) => {
			res.writeHead(req.headers.authorization === "Bearer stale" ? 401 : 404);
			res.end();
		};
		const issued = ["stale", "stale", "fresh"];
		let calls = 0;
		hooks.azureGetToken = async () => {
			const token = issued[calls] ?? "unexpected";
			calls++;
			return { token, expiresOnTimestamp: Date.now() + 3_600_000 };
		};
		const store = await azureStore();

		await assert.rejects(
			() => store.head(KEY),
			(error: unknown) => error instanceof SnapshotStoreError && error.statusCode === 401,
		);
		await assert.rejects(
			() => store.head(KEY),
			(error: unknown) =>
				error instanceof SnapshotStoreError && error.code === "credentials-missing" && !error.retryable,
		);
		assert.equal(calls, 2);
		assert.deepEqual(seenAuthorization, ["Bearer stale"]);

		assert.equal(await store.head(KEY), undefined);
		assert.equal(calls, 3);
		assert.deepEqual(seenAuthorization, ["Bearer stale", "Bearer fresh"]);
	});

	it("a late 401 for an older token keeps the newer cached token", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const t0 = Date.now();
		const rejected = new Set<string>();
		respond = async (req, res) => {
			res.writeHead(rejected.has(String(req.headers.authorization)) ? 401 : 404);
			res.end();
		};
		let calls = 0;
		hooks.azureGetToken = async () => {
			calls++;
			return calls === 1
				? { token: "older", expiresOnTimestamp: t0 + 10 * 60_000 }
				: { token: "newer", expiresOnTimestamp: t0 + 70 * 60_000 };
		};
		const store = await azureStore();
		assert.equal(await store.head(KEY), undefined);

		vi.setSystemTime(t0 + 6 * 60_000);
		rejected.add("Bearer older");
		await assert.rejects(
			() => store.head(KEY),
			(error: unknown) => error instanceof SnapshotStoreError && error.statusCode === 401,
		);
		assert.equal(calls, 2);

		seenAuthorization = [];
		assert.equal(await store.head(KEY), undefined);
		assert.deepEqual(seenAuthorization, ["Bearer newer"]);
		assert.equal(calls, 2);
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

	it("withdrawing the host credential file stops a multipart upload before its next part", async () => {
		const dir = await mkdtemp(join(tmpdir(), "atomic-cred-withdraw-"));
		try {
			const file = join(dir, "credential.json");
			await writeFile(
				file,
				JSON.stringify({ type: "azure-sas", sas: "sv=1&sig=abc", expiresAt: "2099-01-01T00:00:00Z" }),
			);
			const requests: string[] = [];
			respond = async (req, res) => {
				const comp = new URL(req.url ?? "/", endpoint).searchParams.get("comp");
				requests.push(comp ?? req.method ?? "");
				if (comp === "block") await unlink(file).catch(() => undefined);
				res.writeHead(req.method === "HEAD" ? 404 : 201);
				res.end();
			};
			const store = await openSnapshotObjectStore({
				url: "az://myaccount/snapshots/p1",
				credentialFile: file,
				env: {},
				azure: { endpoint },
				tuning: {
					...FAST_TUNING,
					multipartThresholdBytes: 1024,
					multipartPartBytes: 1024,
					multipartConcurrency: 1,
				},
			});
			stores.push(store);
			const payload = randomBytes(4096);
			const sha256 = createHash("sha256").update(payload).digest("hex");

			await assert.rejects(
				() => store.putIfAbsent(dataObjectKey(sha256), payload, { sha256, size: payload.byteLength }),
				(error: unknown) =>
					error instanceof SnapshotStoreError && error.code === "credentials-missing" && !error.retryable,
			);
			assert.deepEqual(requests, ["HEAD", "block"]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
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

	it("a canceled caller stops waiting at once, and one caller's cancellation never fails another", async () => {
		const flags: boolean[] = [];
		const firstRead = deferred<void>();
		const manager = new HostCredentialManager({
			storageType: "gcs",
			storageUrl: "gs://my-bucket/p1",
			credential: async (options) => {
				flags.push(options?.forceRefresh === true);
				if (flags.length === 1) {
					await new Promise<void>((resolve, reject) => {
						options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
						void firstRead.promise.then(resolve);
					});
				}
				return { type: "gcs-token", accessToken: options?.forceRefresh === true ? "rotated" : "current" };
			},
		});
		const firstCaller = new AbortController();
		const forcedCaller = new AbortController();

		const first = manager.get(firstCaller.signal);
		const other = manager.get();
		const forced = manager.refreshOnce(forcedCaller.signal);
		firstCaller.abort(new Error("first caller gave up"));
		forcedCaller.abort(new Error("forced caller gave up"));
		await assert.rejects(first, /first caller gave up/u);
		await assert.rejects(forced, /forced caller gave up/u);

		firstRead.resolve();
		assert.deepEqual(await other, { type: "gcs-token", accessToken: "current" });
		assert.deepEqual(flags, [false, true]);
	});

	it("while a refresh is pending, the read it replaced never hands out the rejected credential", async () => {
		const flags: boolean[] = [];
		const normalGate = deferred<void>();
		const forcedGate = deferred<void>();
		const manager = new HostCredentialManager({
			storageType: "gcs",
			storageUrl: "gs://my-bucket/p1",
			credential: async (options) => {
				const forceRefresh = options?.forceRefresh === true;
				flags.push(forceRefresh);
				await (forceRefresh ? forcedGate : normalGate).promise;
				return { type: "gcs-token", accessToken: forceRefresh ? "rotated" : "rejected" };
			},
		});

		const normalRead = manager.get();
		const refresh = manager.refreshOnce();
		normalGate.resolve();
		assert.deepEqual(await normalRead, { type: "gcs-token", accessToken: "rejected" });

		let settled = false;
		const during = manager.get().finally(() => {
			settled = true;
		});
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(settled, false);

		forcedGate.resolve();
		assert.deepEqual(await during, { type: "gcs-token", accessToken: "rotated" });
		assert.deepEqual(await refresh, { type: "gcs-token", accessToken: "rotated" });
		assert.deepEqual(flags, [false, true]);
	});

	it("a credential that expires while the host is answering is never returned", async () => {
		let clock = Date.parse("2026-12-05T12:00:00Z");
		const answer = deferred<void>();
		const manager = new HostCredentialManager({
			storageType: "gcs",
			storageUrl: "gs://my-bucket/p1",
			now: () => clock,
			credential: async () => {
				await answer.promise;
				return { type: "gcs-token", accessToken: "short-lived", expiresAt: "2026-12-05T12:01:00Z" };
			},
		});

		const read = manager.get();
		clock = Date.parse("2026-12-05T12:02:00Z");
		answer.resolve();
		await assert.rejects(
			read,
			(error: unknown) => error instanceof SnapshotStoreError && error.code === "credentials-expired",
		);
	});

	it("a host callback that never answers is abandoned once its callers give up, so the next request asks again", async () => {
		let calls = 0;
		const manager = new HostCredentialManager({
			storageType: "gcs",
			storageUrl: "gs://my-bucket/p1",
			credential: async () => {
				calls++;
				if (calls === 1) return new Promise<never>(() => undefined);
				return { type: "gcs-token", accessToken: "answered" };
			},
		});
		const caller = new AbortController();

		const first = manager.get(caller.signal);
		caller.abort(new Error("request timed out"));
		await assert.rejects(first, /request timed out/u);

		assert.deepEqual(await manager.get(), { type: "gcs-token", accessToken: "answered" });
		assert.equal(calls, 2);
	});

	it("a request that starts after the credential file is deleted or replaced never gets a read that started before", async () => {
		const dir = await mkdtemp(join(tmpdir(), "atomic-cred-cold-"));
		try {
			const file = join(dir, "credential.json");
			const writeAtomically = async (sas: string) => {
				await writeFile(
					`${file}.tmp`,
					JSON.stringify({ type: "azure-sas", sas, expiresAt: "2099-01-01T00:00:00Z" }),
				);
				await rename(`${file}.tmp`, file);
			};
			const manager = () =>
				new HostCredentialManager({
					storageType: "azure",
					storageUrl: "az://myaccount/snapshots/p1",
					credentialFile: file,
				});

			await writeAtomically("sv=1&sig=first");
			const held = deferred<void>();
			const readStarted = deferred<void>();
			hooks.afterReadFile = () => {
				readStarted.resolve();
				return held.promise;
			};
			const withdrawn = manager();
			const before = withdrawn.get();
			await readStarted.promise;
			await unlink(file);
			await assert.rejects(
				() => withdrawn.get(),
				(error: unknown) => error instanceof SnapshotStoreError && error.code === "credentials-missing",
			);
			hooks.afterReadFile = undefined;
			held.resolve();
			assert.equal((await before).type, "azure-sas");

			await writeAtomically("sv=1&sig=old");
			const heldAgain = deferred<void>();
			const readStartedAgain = deferred<void>();
			hooks.afterReadFile = () => {
				readStartedAgain.resolve();
				return heldAgain.promise;
			};
			const replaced = manager();
			const old = replaced.get();
			await readStartedAgain.promise;
			hooks.afterReadFile = undefined;
			await writeAtomically("sv=1&sig=new");
			assert.deepEqual(await replaced.get(), {
				type: "azure-sas",
				sas: "sv=1&sig=new",
				expiresAt: "2099-01-01T00:00:00.000Z",
			});
			heldAgain.resolve();
			assert.deepEqual(await old, { type: "azure-sas", sas: "sv=1&sig=old", expiresAt: "2099-01-01T00:00:00.000Z" });
			assert.deepEqual(await replaced.get(), {
				type: "azure-sas",
				sas: "sv=1&sig=new",
				expiresAt: "2099-01-01T00:00:00.000Z",
			});
		} finally {
			hooks.afterReadFile = undefined;
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("concurrent first requests on an unchanged credential file share one read", async () => {
		const dir = await mkdtemp(join(tmpdir(), "atomic-cred-shared-"));
		try {
			const file = join(dir, "credential.json");
			await writeFile(
				file,
				JSON.stringify({ type: "azure-sas", sas: "sv=1&sig=shared", expiresAt: "2099-01-01T00:00:00Z" }),
			);
			const manager = new HostCredentialManager({
				storageType: "azure",
				storageUrl: "az://myaccount/snapshots/p1",
				credentialFile: file,
			});
			let reads = 0;
			hooks.afterReadFile = async () => {
				reads++;
			};

			const results = await Promise.all(Array.from({ length: 16 }, () => manager.get()));

			assert.ok(
				results.every((credential) => credential.type === "azure-sas" && credential.sas === "sv=1&sig=shared"),
			);
			assert.equal(reads, 1);
		} finally {
			hooks.afterReadFile = undefined;
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("a request whose file check sees a replaced file never joins a read of the old file", async () => {
		const dir = await mkdtemp(join(tmpdir(), "atomic-cred-race-"));
		try {
			const file = join(dir, "credential.json");
			const writeAtomically = async (sas: string) => {
				await writeFile(
					`${file}.tmp`,
					JSON.stringify({ type: "azure-sas", sas, expiresAt: "2099-01-01T00:00:00Z" }),
				);
				await rename(`${file}.tmp`, file);
			};
			await writeAtomically("sv=1&sig=old");
			const manager = new HostCredentialManager({
				storageType: "azure",
				storageUrl: "az://myaccount/snapshots/p1",
				credentialFile: file,
			});
			const secondCheck = deferred<void>();
			const oldRead = deferred<void>();
			const oldReadStarted = deferred<void>();
			let stats = 0;
			hooks.beforeStat = () => {
				stats++;
				return stats === 2 ? secondCheck.promise : Promise.resolve();
			};
			hooks.afterReadFile = () => {
				oldReadStarted.resolve();
				return oldRead.promise;
			};

			const first = manager.get();
			const second = manager.get();
			await oldReadStarted.promise;
			hooks.afterReadFile = undefined;
			await writeAtomically("sv=1&sig=new");
			secondCheck.resolve();

			assert.deepEqual(await second, {
				type: "azure-sas",
				sas: "sv=1&sig=new",
				expiresAt: "2099-01-01T00:00:00.000Z",
			});
			oldRead.resolve();
			assert.deepEqual(await first, {
				type: "azure-sas",
				sas: "sv=1&sig=old",
				expiresAt: "2099-01-01T00:00:00.000Z",
			});
		} finally {
			hooks.beforeStat = undefined;
			hooks.afterReadFile = undefined;
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("a deleted credential file fails the next request at once, and a replaced file is read again", async () => {
		const dir = await mkdtemp(join(tmpdir(), "atomic-cred-file-"));
		try {
			const file = join(dir, "credential.json");
			const writeAtomically = async (sas: string) => {
				await writeFile(
					`${file}.tmp`,
					JSON.stringify({ type: "azure-sas", sas, expiresAt: "2099-01-01T00:00:00Z" }),
				);
				await rename(`${file}.tmp`, file);
			};
			await writeAtomically("sv=1&sig=first");
			const manager = new HostCredentialManager({
				storageType: "azure",
				storageUrl: "az://myaccount/snapshots/p1",
				credentialFile: file,
			});
			assert.deepEqual(await manager.get(), {
				type: "azure-sas",
				sas: "sv=1&sig=first",
				expiresAt: "2099-01-01T00:00:00.000Z",
			});

			await writeAtomically("sv=1&sig=second");
			assert.deepEqual(await manager.get(), {
				type: "azure-sas",
				sas: "sv=1&sig=second",
				expiresAt: "2099-01-01T00:00:00.000Z",
			});

			await unlink(file);
			await assert.rejects(
				() => manager.get(),
				(error: unknown) =>
					error instanceof SnapshotStoreError && error.code === "credentials-missing" && !error.retryable,
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
