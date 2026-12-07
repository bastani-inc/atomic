import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { describe, it } from "vitest";
import {
	resolveSnapshotStorageConfig,
	toOpenSnapshotObjectStoreOptions,
} from "../../packages/coding-agent/src/core/snapshot-storage/config.js";
import { validateHostCredential } from "../../packages/coding-agent/src/core/snapshot-storage/credentials.js";
import {
	isRetryableSnapshotStoreError,
	redactStorageSecrets,
	SNAPSHOT_CLOUD_STORAGE_DOCS_URL,
	SnapshotConfigError,
	SnapshotStoreError,
	storageNotConfiguredError,
} from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import {
	openSnapshotObjectStore,
	registerSnapshotObjectStoreProvider,
} from "../../packages/coding-agent/src/core/snapshot-storage/registry.js";
import {
	Crc32cHasher,
	crc32cBase64Bytes,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import {
	chainHeadObjectKey,
	dataObjectKey,
	gcLockObjectKey,
	manifestObjectKey,
	S3_MIN_MULTIPART_PART_BYTES,
	sha256FromDataObjectKey,
	validateRelativeKey,
	validateRelativePrefix,
	validateSnapshotStorageTuning,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";
import {
	type ParsedSnapshotStorageUrl,
	parseSnapshotStorageUrl,
} from "../../packages/coding-agent/src/core/snapshot-storage/url.js";
import { toSnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

describe("snapshot storage URL parsing, key validation, and error redaction", () => {
	it("parses file://, az://, abfss://, Azure HTTPS blob/dfs, s3://, and gs:// URLs", () => {
		const localUrl =
			process.platform === "win32" ? "file:///C:/atomic/snapshots" : "file:///var/lib/atomic/snapshots";
		const local = parseSnapshotStorageUrl(localUrl);
		assert.equal(local.storageType, "local");
		assert.equal(local.canonicalUrl, localUrl);

		const az = parseSnapshotStorageUrl("az://MyAccount/Atomic-Snapshots/team-a/sub/");
		assert.deepEqual(az, {
			storageType: "azure",
			account: "myaccount",
			container: "atomic-snapshots",
			prefix: "team-a/sub",
			endpoint: "https://myaccount.blob.core.windows.net",
			isAdlsGen2: false,
			canonicalUrl: "az://myaccount/atomic-snapshots/team-a/sub",
		});

		const abfss = parseSnapshotStorageUrl("abfss://snapshots@myadlsacct.dfs.core.windows.net/org/doc1");
		assert.deepEqual(abfss, {
			storageType: "azure",
			account: "myadlsacct",
			container: "snapshots",
			prefix: "org/doc1",
			endpoint: "https://myadlsacct.blob.core.windows.net",
			isAdlsGen2: true,
			canonicalUrl: "abfss://snapshots@myadlsacct.dfs.core.windows.net/org/doc1",
		});

		const azHttpsBlob = parseSnapshotStorageUrl("https://myacct.blob.core.windows.net/mycontainer/p1");
		assert.equal(azHttpsBlob.storageType, "azure");
		assert.equal(azHttpsBlob.isAdlsGen2, false);
		assert.equal(azHttpsBlob.endpoint, "https://myacct.blob.core.windows.net");
		assert.equal(azHttpsBlob.prefix, "p1");

		const azHttpsDfs = parseSnapshotStorageUrl("https://myacct.dfs.core.windows.net/mycontainer/p1/p2");
		assert.equal(azHttpsDfs.storageType, "azure");
		assert.equal(azHttpsDfs.isAdlsGen2, true);
		assert.equal(azHttpsDfs.endpoint, "https://myacct.blob.core.windows.net");
		assert.equal(azHttpsDfs.prefix, "p1/p2");

		const s3 = parseSnapshotStorageUrl("s3://my-bucket/atomic/prod/");
		assert.deepEqual(s3, {
			storageType: "s3",
			bucket: "my-bucket",
			prefix: "atomic/prod",
			canonicalUrl: "s3://my-bucket/atomic/prod",
		});

		const gs = parseSnapshotStorageUrl("gs://my-gcs-bucket/prefix");
		assert.deepEqual(gs, {
			storageType: "gcs",
			bucket: "my-gcs-bucket",
			prefix: "prefix",
			canonicalUrl: "gs://my-gcs-bucket/prefix",
		});
	});

	it("rejects empty URLs with no-storage and actionable multi-surface guidance", () => {
		assert.throws(
			() => parseSnapshotStorageUrl(undefined, "settings"),
			(err: unknown) => {
				assert.ok(err instanceof SnapshotConfigError);
				assert.equal(err.code, "no-storage");
				assert.match(err.message, /snapshots\.storage/);
				assert.doesNotMatch(err.message, /--snapshots-storage/);
				assert.match(err.message, /ATOMIC_SNAPSHOTS_STORAGE/);
				assert.match(err.message, /atomic snapshots on --storage <url>/);
				assert.match(err.message, /the SDK option snapshots\.storage/);
				assert.match(err.message, /the RPC command set_snapshots/);
				assert.ok(err.message.includes(SNAPSHOT_CLOUD_STORAGE_DOCS_URL));
				assert.doesNotMatch(err.message, /\bbackend\b/i);
				return true;
			},
		);

		const err = storageNotConfiguredError("settings");
		assert.equal(err.code, "no-storage");
		assert.match(
			err.message,
			/Snapshots are turned on in settings\.json, but no snapshot storage is set, so no snapshots are being saved/,
		);
		assert.match(err.message, /To turn snapshots off instead: `atomic snapshots off`/);

		const offErr = storageNotConfiguredError("cli", false);
		assert.match(offErr.message, /^No snapshot storage is set \(no-storage\)\./);
		assert.doesNotMatch(offErr.message, /turned on|atomic snapshots off/);
		assert.equal(
			offErr.hint,
			"Set an az://, s3://, gs://, or file:// URL with ATOMIC_SNAPSHOTS_STORAGE=<url>. Other ways to set it: " +
				"`atomic snapshots on --storage <url>` (snapshots.storage in settings.json); " +
				"the SDK option snapshots.storage; or the RPC command set_snapshots. " +
				"See https://docs.bastani.ai/worktree-snapshots/cloud-storage",
		);
	});

	it("rejects database URLs and unknown schemes with bad-storage-url", () => {
		for (const url of [
			"postgres://user@host/db",
			"postgresql://host/db",
			"sqlite:///tmp/a.db",
			"sql://local",
			"ftp://example.com/a",
			"https://example.com/bucket",
			"not-a-url",
		]) {
			assert.throws(
				() => parseSnapshotStorageUrl(url),
				(err: unknown) => err instanceof SnapshotConfigError && err.code === "bad-storage-url",
				`expected bad-storage-url for ${url}`,
			);
		}
	});

	it("rejects embedded credentials in URLs and redacts secrets from error text", () => {
		const secretUrls = [
			"https://myacct.blob.core.windows.net/c/p?sv=2025-01-05&sig=SUPERSECRET1234567890",
			"s3://user:pass@my-bucket/prefix",
			"s3://my-bucket/prefix?X-Amz-Signature=deadbeef",
			"gs://my-bucket/prefix?X-Goog-Signature=deadbeef",
			"az://user@myacct/mycontainer",
		];
		for (const url of secretUrls) {
			assert.throws(
				() => parseSnapshotStorageUrl(url),
				(err: unknown) => {
					assert.ok(err instanceof SnapshotConfigError);
					assert.equal(err.code, "credential-in-config");
					assert.doesNotMatch(err.message, /SUPERSECRET|deadbeef|:pass/);
					assert.match(err.message, /ATOMIC_SNAPSHOTS_CREDENTIAL_FILE/);
					return true;
				},
				`expected credential-in-config for ${url}`,
			);
		}

		const redacted = redactStorageSecrets(
			"GET https://acct.blob.core.windows.net/c/k?sv=2025&sig=abc123XYZ Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload AccountKey=secretkey123;",
		);
		assert.doesNotMatch(redacted, /abc123XYZ|eyJhbGciOiJIUzI1NiJ9|secretkey123/);
		assert.match(redacted, /sig=\[redacted\]/);
		assert.match(redacted, /Bearer \[redacted\]/);
		assert.match(redacted, /AccountKey=\[redacted\]/);

		// Redactor must NEVER eat normal English prose or documentation example placeholders!
		const prose =
			'The host-supplied SAS or bearer credential expired. Expected shape: {"type":"azure-sas","sas":"sv=...&sig=...","expiresAt":"2026-12-05T13:00:00Z"}.';
		assert.equal(redactStorageSecrets(prose), prose);

		// Castagnoli CRC32C standard RFC 3720 test vectors (GCS crc32c base64 format)
		assert.equal(crc32cBase64Bytes(new Uint8Array(0)), "AAAAAA==");
		const vec = new TextEncoder().encode("123456789");
		assert.equal(new Crc32cHasher().update(vec.subarray(0, 4)).update(vec.subarray(4)).digestUint32(), 0xe3069283);
		assert.equal(crc32cBase64Bytes(vec), "4waSgw==");
	});

	it("shows a SAS without a signature an example SAS that survives redaction whole", () => {
		assert.throws(
			() => validateHostCredential({ type: "azure-sas", sas: "sv=2025-01-05&sr=d" }, "azure", "az://acct/c/p"),
			(err: unknown) =>
				err instanceof SnapshotStoreError &&
				err.code === "credentials-invalid" &&
				err.hint ===
					'Write the whole SAS query string that Azure returned, with its sig parameter, for example "sv=...&se=...&sr=...&sp=...&sig=...".',
		);
	});

	it("rejects prefix traversal in URLs and object keys", () => {
		assert.throws(
			() => parseSnapshotStorageUrl("s3://my-bucket/a/../b"),
			(err: unknown) => err instanceof SnapshotConfigError && err.code === "bad-storage-url",
		);
		for (const badKey of ["", "/abs", "a/../b", "../escape", "a/./b", "a\\b", "a\0b", "a//b", "a/"]) {
			assert.throws(
				() => validateRelativeKey(badKey),
				(err: unknown) => err instanceof SnapshotStoreError && err.code === "invalid-key",
				`expected invalid-key for ${JSON.stringify(badKey)}`,
			);
		}
		assert.equal(validateRelativeKey("data/sha256/ab/cdef"), "data/sha256/ab/cdef");
		assert.equal(validateRelativePrefix(""), "");
		assert.equal(validateRelativePrefix("manifests/"), "manifests/");
	});

	it("builds injective sharded data keys, manifest keys, chain head keys, and GC lock keys", () => {
		const hash = "a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0";
		const key = dataObjectKey(hash);
		assert.equal(key, `data/sha256/a1/${hash}`);
		assert.equal(sha256FromDataObjectKey(key), hash);
		assert.equal(sha256FromDataObjectKey("manifests/s1.json"), undefined);
		assert.equal(manifestObjectKey("snap-1_v2.0"), "manifests/snap-1_v2.0.json");
		assert.equal(chainHeadObjectKey("doc-42"), "heads/doc-42.json");
		assert.equal(gcLockObjectKey("gc-1"), "locks/gc-gc-1.json");

		assert.throws(() => dataObjectKey("not-a-hash"));
		assert.throws(() => manifestObjectKey("../escape"));
		assert.throws(() => chainHeadObjectKey("a/b"));
	});

	it("classifies retryable vs non-retryable SnapshotStoreError codes", () => {
		assert.equal(
			isRetryableSnapshotStoreError(
				new SnapshotStoreError({ code: "throttled", storageUrl: "s3://b", summary: "429", hint: "retry" }),
			),
			true,
		);
		assert.equal(
			isRetryableSnapshotStoreError(
				new SnapshotStoreError({ code: "unreachable", storageUrl: "s3://b", summary: "down", hint: "retry" }),
			),
			true,
		);
		assert.equal(
			isRetryableSnapshotStoreError(
				new SnapshotStoreError({
					code: "credentials-expired",
					storageUrl: "s3://b",
					summary: "expired",
					hint: "refresh",
				}),
			),
			true,
		);
		assert.equal(
			isRetryableSnapshotStoreError(
				new SnapshotStoreError({ code: "access-denied", storageUrl: "s3://b", summary: "403", hint: "fix role" }),
			),
			false,
		);
		assert.equal(
			isRetryableSnapshotStoreError(
				new SnapshotStoreError({ code: "chain-conflict", storageUrl: "s3://b", summary: "412", hint: "reload" }),
			),
			false,
		);
		assert.equal(
			isRetryableSnapshotStoreError(
				new SnapshotStoreError({ code: "corrupt", storageUrl: "s3://b", summary: "sha256", hint: "check" }),
			),
			false,
		);
	});

	it("rejects invalid percent-encoding with bad-storage-url and formats S3 bucket article cleanly", () => {
		for (const bad of [
			"az://myaccount/mycontainer/%ZZ",
			"s3://my-bucket/%E0%A4%A",
			"gs://my-bucket/bad%2",
			"abfss://%ZZ@myaccount.dfs.core.windows.net/prefix",
		]) {
			assert.throws(
				() => parseSnapshotStorageUrl(bad),
				(err: unknown) => err instanceof SnapshotConfigError && err.code === "bad-storage-url",
				`expected bad-storage-url for ${bad}`,
			);
		}
		assert.throws(
			() => parseSnapshotStorageUrl("s3://ab/p"),
			(err: unknown) =>
				err instanceof SnapshotConfigError && err.code === "bad-storage-url" && /An S3 bucket name/.test(err.hint),
		);
	});

	it("validates SnapshotStorageTuning bounds including S3 5 MiB minimum part size", () => {
		const okS3 = validateSnapshotStorageTuning({ multipartPartBytes: S3_MIN_MULTIPART_PART_BYTES }, "s3");
		assert.equal(okS3.multipartPartBytes, S3_MIN_MULTIPART_PART_BYTES);

		assert.throws(
			() => validateSnapshotStorageTuning({ multipartPartBytes: 1024 * 1024 }, "s3"),
			(err: unknown) => err instanceof SnapshotConfigError && err.code === "invalid-setting",
		);
		assert.throws(
			() => validateSnapshotStorageTuning({ requestTimeoutMs: 0 }, "azure"),
			(err: unknown) => err instanceof SnapshotConfigError && err.code === "invalid-setting",
		);
		assert.throws(
			() => validateSnapshotStorageTuning({ retryBaseDelayMs: 500, retryMaxDelayMs: 100 }, "gcs"),
			(err: unknown) => err instanceof SnapshotConfigError && err.code === "invalid-setting",
		);
		assert.throws(
			() => validateSnapshotStorageTuning({ maxRetries: -1 }, "local"),
			(err: unknown) => err instanceof SnapshotConfigError && err.code === "invalid-setting",
		);
	});

	it("resolves snapshot storage config cleanly across precedence layers with zero legacy notices", () => {
		const res = resolveSnapshotStorageConfig({
			globalSettings: { on: true, storage: "az://acct/cont/global" },
			projectSettings: { on: false, storage: "s3://proj-bucket/p" },
			projectTrusted: true,
			env: { ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_STORAGE: "gs://env-bucket/e" },
			cli: { on: false },
		});
		assert.equal(res.on, false);
		assert.equal(res.onSource, "cli");
		assert.equal(res.storage, "gs://env-bucket/e");
		assert.equal(res.storageSource, "env");
		assert.equal("removedNotices" in res, false);

		assert.throws(
			() => resolveSnapshotStorageConfig({ globalSettings: { on: true } }),
			(err: unknown) =>
				err instanceof SnapshotConfigError &&
				err.code === "no-storage" &&
				!err.message.includes("legacy") &&
				!err.message.includes("existing"),
		);
	});

	it("missing optional cloud auth SDKs report exact `atomic install npm:<pkg>` command and resolve user-installed packages under sdkSearchPaths", async () => {
		const emptyDir = await mkdtemp(join(tmpdir(), "atomic-nosdk-"));
		try {
			// Azure ambient Entra ID with @azure/identity absent
			const azStore = await openSnapshotObjectStore({
				url: "az://myaccount/mycontainer/p1",
				sdkSearchPaths: [emptyDir],
				env: {},
			});
			await assert.rejects(
				() => azStore.head(`data/sha256/00/${"0".repeat(64)}`),
				(err: unknown) =>
					err instanceof SnapshotStoreError &&
					err.code === "credentials-missing" &&
					/No Azure credentials found/u.test(err.summary) &&
					err.hint.includes("AZURE_STORAGE_CONNECTION_STRING") &&
					err.hint.includes("atomic install npm:@azure/identity@"),
			);
			await azStore.close();

			// AWS ambient chain (no env keys, no host cred) with @aws-sdk/credential-providers absent
			const s3Store = await openSnapshotObjectStore({
				url: "s3://my-bucket/p1",
				sdkSearchPaths: [emptyDir],
				env: {},
			});
			await assert.rejects(
				() => s3Store.head(`data/sha256/00/${"0".repeat(64)}`),
				(err: unknown) =>
					err instanceof SnapshotStoreError &&
					err.code === "credentials-missing" &&
					/No AWS credentials found/u.test(err.summary) &&
					err.hint.includes("Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY") &&
					err.hint.includes("atomic install npm:@aws-sdk/credential-providers@"),
			);
			await s3Store.close();

			// GCS ambient ADC (non-emulator, no host cred): fails cleanly as credentials-missing (either
			// naming `atomic install npm:google-auth-library@` when absent or Google ADC hint when present)
			const gcsStore = await openSnapshotObjectStore({
				url: "gs://my-bucket/p1",
				sdkSearchPaths: [emptyDir],
				env: {},
			});
			await assert.rejects(
				() => gcsStore.head(`data/sha256/00/${"0".repeat(64)}`),
				(err: unknown) =>
					err instanceof SnapshotStoreError &&
					err.code === "credentials-missing" &&
					(err.hint.includes("atomic install npm:google-auth-library@") ||
						err.hint.includes("gcloud auth application-default login")),
			);
			await gcsStore.close();

			// Installing a mock @azure/identity package into `<agentDir>/npm/node_modules` is picked up dynamically!
			const userPkgDir = join(emptyDir, "npm", "node_modules", "@azure", "identity");
			await mkdir(userPkgDir, { recursive: true });
			await writeFile(
				join(userPkgDir, "package.json"),
				JSON.stringify({ name: "@azure/identity", version: "4.14.1", main: "index.cjs" }),
			);
			await writeFile(
				join(userPkgDir, "index.cjs"),
				"exports.DefaultAzureCredential = class { async getToken() { return null; } };",
			);
			const azWithUserPkg = await openSnapshotObjectStore({
				url: "az://myaccount/mycontainer/p1",
				agentDir: emptyDir,
				env: {},
			});
			await assert.rejects(
				() => azWithUserPkg.head(`data/sha256/00/${"0".repeat(64)}`),
				(err: unknown) =>
					err instanceof SnapshotStoreError &&
					err.code === "credentials-missing" &&
					err.summary.includes("No usable Azure credentials found") &&
					!err.hint.includes("atomic install"),
			);
			await azWithUserPkg.close();
		} finally {
			await rm(emptyDir, { recursive: true, force: true });
		}
	});

	it("a folder Atomic can't write to becomes access-denied with the folder and the fix, never the raw system error", () => {
		const denied = toSnapshotError(
			Object.assign(new Error("EACCES: permission denied, mkdir '/srv/snapshots/data'"), {
				code: "EACCES",
				path: "/srv/snapshots/data",
			}),
		);
		assert.equal(denied.code, "access-denied");
		assert.equal(
			denied.message,
			"Atomic can't write to /srv/snapshots/data: permission denied. Make that folder writable, or choose a folder you own: for snapshot storage set snapshots.storage (for example `atomic snapshots on --storage file://$HOME/atomic-snapshots`), and for worktree images set snapshots.imageDir.",
		);
		const readOnly = toSnapshotError(
			Object.assign(new Error("EROFS: read-only file system, open '/mnt/ro/x'"), {
				code: "EROFS",
				path: "/mnt/ro/x",
			}),
		);
		assert.equal(readOnly.code, "access-denied");
		assert.match(readOnly.message, /^Atomic can't write to \/mnt\/ro\/x: the file system is read-only\./);
	});
});

describe("snapshot storage URL canonical form and error text", () => {
	const isWindows = process.platform === "win32";
	const localBase = isWindows ? "file:///C:/atomic" : "file:///var/atomic";

	function parseOrError(url: string): ParsedSnapshotStorageUrl | SnapshotConfigError {
		try {
			return parseSnapshotStorageUrl(url);
		} catch (error) {
			if (error instanceof SnapshotConfigError) return error;
			throw new Error(`${JSON.stringify(url)} threw ${String(error)} instead of a SnapshotConfigError`);
		}
	}

	function assertRefused(url: string, code: SnapshotConfigError["code"] = "bad-storage-url"): SnapshotConfigError {
		const result = parseOrError(url);
		assert.ok(result instanceof SnapshotConfigError, `expected ${JSON.stringify(url)} to be refused`);
		assert.equal(result.code, code, `code for ${JSON.stringify(url)}`);
		return result;
	}

	function assertCanonicalFixedPoint(parsed: ParsedSnapshotStorageUrl, input: string): void {
		const again = parseSnapshotStorageUrl(parsed.canonicalUrl);
		assert.deepEqual(again, parsed, `canonical URL of ${JSON.stringify(input)} names another location`);
		assert.equal(again.canonicalUrl, parsed.canonicalUrl);
	}

	it("keeps percent-escaped text literal, so the canonical URL names the same prefix", () => {
		const cases: readonly { readonly input: string; readonly prefix: string; readonly canonicalUrl: string }[] = [
			{ input: "s3://bucket-1/team%2541", prefix: "team%41", canonicalUrl: "s3://bucket-1/team%2541" },
			{ input: "gs://bucket-1/a%3Fb/x%23y", prefix: "a?b/x#y", canonicalUrl: "gs://bucket-1/a%3Fb/x%23y" },
			{
				input: "az://acct1/cont/a b/%E6%97%A5",
				prefix: "a b/日",
				canonicalUrl: "az://acct1/cont/a%20b/%E6%97%A5",
			},
			{
				input: "abfss://cont@acct1.dfs.core.windows.net/p%25/q",
				prefix: "p%/q",
				canonicalUrl: "abfss://cont@acct1.dfs.core.windows.net/p%25/q",
			},
			{
				input: "https://acct1.blob.core.windows.net/cont/caf%C3%A9/k=v:1@x",
				prefix: "café/k=v:1@x",
				canonicalUrl: "https://acct1.blob.core.windows.net/cont/caf%C3%A9/k=v:1@x",
			},
		];
		for (const { input, prefix, canonicalUrl } of cases) {
			const parsed = parseSnapshotStorageUrl(input);
			assert.ok(parsed.storageType !== "local");
			assert.equal(parsed.prefix, prefix, input);
			assert.equal(parsed.canonicalUrl, canonicalUrl, input);
			assertCanonicalFixedPoint(parsed, input);
		}

		const local = parseSnapshotStorageUrl(`${localBase}/team%2541`);
		assert.ok(local.storageType === "local");
		assert.equal(local.rootDir, isWindows ? "C:\\atomic\\team%41" : "/var/atomic/team%41");
		assert.equal(local.canonicalUrl, `${localBase}/team%2541`);
		assertCanonicalFixedPoint(local, `${localBase}/team%2541`);
	});

	it("opens the store at the configured prefix after the settings resolve the URL", async () => {
		const dir = await mkdtemp(join(tmpdir(), "atomic-snap-url-"));
		try {
			const storage = `${pathToFileURL(dir).href}/team%2541`;
			const config = resolveSnapshotStorageConfig({
				cli: { on: true, storage },
				env: {},
				agentDir: join(dir, "agent"),
				cwd: dir,
			});
			assert.equal(config.storage, storage);
			const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, {}));
			assert.equal(store.url, storage);
			const payload = new TextEncoder().encode('{"manifest":1}');
			await store.putIfAbsent(manifestObjectKey("m1"), payload, {
				sha256: sha256Bytes(payload),
				size: payload.byteLength,
			});
			await store.close();
			assert.equal(existsSync(join(dir, "team%41", "manifests", "m1.json")), true);
			assert.equal(existsSync(join(dir, "teamA")), false);

			const requestPaths: string[] = [];
			const server = createServer((req, res) => {
				requestPaths.push((req.url ?? "").split("?")[0]!);
				res.writeHead(404);
				res.end();
			});
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			const address = server.address();
			assert.ok(address !== null && typeof address === "object");
			const endpoint = `http://127.0.0.1:${address.port}`;
			const expiresAt = "2099-01-01T00:00:00Z";
			try {
				for (const { input, options, objectPath } of [
					{
						input: "s3://bucket-1/team%2541",
						options: {
							s3: { endpoint, region: "us-east-1", forcePathStyle: true },
							credential: {
								type: "aws-session",
								accessKeyId: "AKIAIOSFODNN7EXAMPLE",
								secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
								sessionToken: "session",
								expiresAt,
							},
						},
						objectPath: "/bucket-1/team%2541/manifests/m1.json",
					},
					{
						input: "gs://bucket-1/x%23y",
						options: { gcs: { endpoint }, credential: { type: "gcs-token", accessToken: "token", expiresAt } },
						objectPath: "/storage/v1/b/bucket-1/o/x%23y%2Fmanifests%2Fm1.json",
					},
					{
						input: "az://acct1/cont/a%3Fb",
						options: {
							azure: { endpoint },
							credential: { type: "azure-sas", sas: "sv=2025-01-05&sp=rcw&sig=OK", expiresAt },
						},
						objectPath: "/cont/a%3Fb/manifests/m1.json",
					},
				] as const) {
					const cloudConfig = resolveSnapshotStorageConfig({
						cli: { on: true, storage: input },
						env: {},
						agentDir: join(dir, "agent"),
						cwd: dir,
					});
					assert.equal(cloudConfig.storage, input);
					const cloudStore = await openSnapshotObjectStore({
						...toOpenSnapshotObjectStoreOptions(cloudConfig, {}),
						cacheDir: undefined,
						...options,
					});
					assert.equal(cloudStore.url, input);
					requestPaths.length = 0;
					assert.equal(await cloudStore.head(manifestObjectKey("m1")), undefined);
					assert.deepEqual([...new Set(requestPaths)], [objectPath], input);
					await cloudStore.close();
				}
			} finally {
				server.closeAllConnections();
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("chooses the same custom provider and URL whether a store opens directly or through the settings", async () => {
		const calls: string[] = [];
		const reached = new Error("custom factory reached");
		const unregister = ["abfs", "abfss"].map((scheme) =>
			registerSnapshotObjectStoreProvider(scheme, (parsed, options) => {
				calls.push(`${scheme} ${options.url} ${parsed.canonicalUrl}`);
				throw reached;
			}),
		);
		try {
			const direct = "abfs://cont@acct1.dfs.core.windows.net/p";
			await assert.rejects(() => openSnapshotObjectStore({ url: direct }), reached);
			const config = resolveSnapshotStorageConfig({ cli: { on: true, storage: direct }, env: {} });
			await assert.rejects(
				() => openSnapshotObjectStore({ ...toOpenSnapshotObjectStoreOptions(config, {}), cacheDir: undefined }),
				reached,
			);
			const expected = "abfss abfss://cont@acct1.dfs.core.windows.net/p abfss://cont@acct1.dfs.core.windows.net/p";
			assert.deepEqual(calls, [expected, expected]);
		} finally {
			for (const remove of unregister) remove();
		}
	});

	it("ignores whitespace around the URL the same way on every surface", () => {
		for (const [input, canonicalUrl] of [
			[" s3://bucket-1/p \n", "s3://bucket-1/p"],
			["\ts3://bucket-1/p%20", "s3://bucket-1/p%20"],
		] as const) {
			assert.equal(parseSnapshotStorageUrl(input).canonicalUrl, canonicalUrl);
			assert.equal(resolveSnapshotStorageConfig({ cli: { storage: input }, env: {} }).storage, canonicalUrl);
			assert.equal(resolveSnapshotStorageConfig({ env: { ATOMIC_SNAPSHOTS_STORAGE: input } }).storage, canonicalUrl);
		}
		const spaced = parseSnapshotStorageUrl("s3://bucket-1/p%20");
		assert.ok(spaced.storageType === "s3");
		assert.equal(spaced.prefix, "p ");
		for (const inside of ["s3://bucket-1/p\tq", "s3://bucket-1/p\nq"]) {
			assertRefused(inside);
			const config = resolveSnapshotStorageConfig({ env: { ATOMIC_SNAPSHOTS_STORAGE: inside } });
			assert.equal(config.storage, undefined);
			assert.equal(config.storageError?.code, "bad-storage-url");
			assert.equal(config.storageError?.source, "env");
			assert.throws(() =>
				resolveSnapshotStorageConfig({ env: { ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_STORAGE: inside } }),
			);
		}
	});

	it("refuses path segments that decode to a separator, a dot segment, or a control character", () => {
		const templates = [
			(seg: string) => `s3://bucket-1/${seg}/p`,
			(seg: string) => `gs://bucket-1/p/${seg}`,
			(seg: string) => `az://acct1/cont/${seg}`,
			(seg: string) => `abfss://cont@acct1.dfs.core.windows.net/${seg}/p`,
			(seg: string) => `https://acct1.blob.core.windows.net/cont/${seg}`,
			(seg: string) => `${localBase}/${seg}/x`,
		];
		const segments = [
			"..",
			".",
			"%2e%2e",
			"%2E",
			".%2e",
			"%2e.",
			"%2F",
			"a%2fb",
			"%5C",
			"a%5cb",
			"%00",
			"a%0Ab",
			"a%7Fb",
			"a//b",
		];
		for (const template of templates) {
			for (const segment of segments) {
				assertRefused(template(segment));
			}
		}
	});

	it("refuses URL parts that the canonical URL would drop", () => {
		assertRefused("s3://bucket-1/tenant-a/%2e%2e/tenant-b");
		assertRefused("s3://bucket-1:9000/p");
		assertRefused("https://acct1.blob.core.windows.net:443/cont");
		assertRefused("gs://@bucket-1/p", "credential-in-config");
		assertRefused("s3://bucket-1/p#");
		assertRefused("az://acct1/cont/p?");
	});

	it("refuses account, bucket, and container names that only turn into ASCII when lowercased", () => {
		for (const url of [
			"s3://\u212Aucket/p",
			"gs://\u212Aucket/p",
			"az://\u212Aacct1/cont/p",
			"abfss://cont@\u212Aacct1.dfs.core.windows.net/p",
			"https://\u212Aacct1.blob.core.windows.net/cont/p",
			"az://acct1/\u212Aont/p",
			"az://acct1/%E2%84%AAont/p",
			"https://acct1.blob.core.windows.net/\u212Aont/p",
			"abfss://\u212Aont@acct1.dfs.core.windows.net/p",
		]) {
			assertRefused(url);
		}
		const upper = parseSnapshotStorageUrl("abfss://CONT@ACCT1.DFS.CORE.WINDOWS.NET/P");
		assert.equal(upper.canonicalUrl, "abfss://cont@acct1.dfs.core.windows.net/P");
	});

	it("accepts only file URLs that name an absolute folder below the filesystem root", () => {
		const refused = [
			"file://",
			"file:",
			"file:./x",
			"file:snapshots",
			"file:~/x",
			"file:/var/atomic",
			"file:///",
			"file:////",
			"file:////var/atomic",
			"file:////C:/snapshots",
			"file://localhost",
			"file://localhost/",
			"file://server/share",
			"file:///%2e%2e/etc",
			"file:///a/%2E%2E/%2e",
			"file:///%2F",
			"file:///a%2Fb",
			"file:///a/%00b",
			"file:///a\\b",
		];
		if (isWindows) {
			refused.push(
				"file:///C:",
				"file:///C:/",
				"file:///atomic/snapshots",
				"file:////server/share",
				"file:///c|/x",
				"file:///C:/snap ./x",
				"file:///C:/snap./x",
				"file:///C:/a:b/x",
				"file:///C:/nul/x",
				"file:///C:/COM1.txt/x",
				"file:///C:/nul .txt/x",
				"file:///C:/CONIN$/x",
				"file:///C:/conout$.log/x",
				"file:///C:/COM%C2%B9/x",
				"file:///C:/lpt0/x",
			);
		}
		for (const url of refused) {
			const error = assertRefused(url);
			assert.match(error.hint, /file:\/\/\/var\/lib\/atomic\/snapshots/u, url);
		}

		const accepted = isWindows
			? [
					["file:///C:/atomic/snapshots", "C:\\atomic\\snapshots", "file:///C:/atomic/snapshots"],
					["file://localhost/C:/atomic/snapshots/", "C:\\atomic\\snapshots", "file:///C:/atomic/snapshots"],
					["FILE:///C:/atomic/a%20b", "C:\\atomic\\a b", "file:///C:/atomic/a%20b"],
				]
			: [
					["file:///var/lib/atomic/snapshots", "/var/lib/atomic/snapshots", "file:///var/lib/atomic/snapshots"],
					["file://localhost/var/atomic/", "/var/atomic", "file:///var/atomic"],
					["FILE:///var/atomic/a%20b", "/var/atomic/a b", "file:///var/atomic/a%20b"],
					["file:///C:/x", "/C:/x", "file:///C:/x"],
				];
		for (const [url, rootDir, canonicalUrl] of accepted) {
			const parsed = parseSnapshotStorageUrl(url);
			assert.deepEqual(parsed, { storageType: "local", rootDir, canonicalUrl }, url);
			assertCanonicalFixedPoint(parsed, url);
		}
	});

	it("parses every accepted URL's canonical URL back to the same location", () => {
		const minimized = [
			"s3://localhost//%2541",
			"gs://bucket/%2541",
			"AZ://localhost/nul/a b/%2541",
			"AZ://bucket/nul/%23",
			"file:///\u65e5\u672c/a b/%3F",
			"file:/[myac>t123/\u65e5\u672c\u65e5\u672c/%5c",
			"S3://acct.dfs.core.windows.net/%2e%2e/~/%23",
			" s3://BUCKET/%2e%2e/%3F/%E2%80%AE ",
			"gs://acct.dfs.core.windows.net/%23/prefix",
			"gs://myacct123/%3F/%E2%80%AE/%3F&sig=S3CR3Tz9Qx7Lm2Vb8Wk4",
			"S3://xn--bcher-kva//caf\u00e9/%3F&key=harmless",
		];
		const schemes = ["s3", "S3", "gs", "az", "abfss", "https", "file", "FILE"] as const;
		const segmentPool = [
			"p",
			"prefix",
			"a b",
			"a%20b",
			"%2e%2e",
			"%2F",
			"%25",
			"%2541",
			"%3F",
			"%23",
			"..",
			".",
			"",
			"x;y",
			"k=v",
			"a:b",
			"a@b",
			"\u65e5\u672c",
			"%5c",
			"%00",
			"~",
			"a%",
			"%zz",
			"caf\u00e9",
			"%E2%80%AE",
			"%ED%A0%80",
			"\ud800",
			"con",
			"[x]",
			"a+b",
			"%7C",
		];
		let state = 0x2545f491;
		const next = (n: number): number => {
			state ^= state << 13;
			state ^= state >>> 17;
			state ^= state << 5;
			return (state >>> 0) % n;
		};
		const generated: string[] = [];
		for (let i = 0; i < 3000; i++) {
			const scheme = schemes[next(schemes.length)]!;
			const authority =
				scheme.toLowerCase() === "file"
					? ["", "localhost", isWindows ? "" : "LOCALHOST"][next(3)]!
					: scheme.toLowerCase() === "abfss"
						? "cont@acct1.dfs.core.windows.net"
						: scheme.toLowerCase() === "https"
							? "acct1.blob.core.windows.net/cont"
							: scheme.toLowerCase() === "az"
								? "acct1/cont"
								: "bucket-1";
			const drive = scheme.toLowerCase() === "file" && isWindows ? "/C:" : "";
			const segments = Array.from({ length: 1 + next(4) }, () => segmentPool[next(segmentPool.length)]!);
			const trailing = next(4) === 0 ? "/" : "";
			generated.push(`${scheme}://${authority}${drive}/${segments.join("/")}${trailing}`);
		}
		let accepted = 0;
		for (const url of [...minimized, ...generated]) {
			const result = parseOrError(url);
			if (result instanceof SnapshotConfigError) continue;
			accepted++;
			assertCanonicalFixedPoint(result, url);
			if (result.storageType !== "local" && result.prefix !== "") {
				for (const segment of result.prefix.split("/")) {
					assert.ok(segment !== "" && segment !== "." && segment !== "..", url);
					assert.doesNotMatch(segment, /[\\/\u0000-\u001f\u007f]/u, url);
				}
			}
		}
		assert.ok(accepted > 500, `only ${accepted} generated URLs were accepted`);
	});

	it("never quotes the URL, its credentials, query, fragment, or path in parse errors", () => {
		const templates: readonly ((secret: string) => string)[] = [
			(secret) => `s3://user:${secret}@bucket-1/p`,
			(secret) => `s3://${secret}@bucket-1/p`,
			(secret) => `abfss://:${secret}@acct1.dfs.core.windows.net/./x`,
			(secret) => `abfss://${secret}_x@acct1.dfs.core.windows.net/p`,
			(secret) => `az://acct1/cont/p?sig=${secret}`,
			(secret) => `az://acct1/cont/p?other=${secret}`,
			(secret) => `gs://bucket-1/p?${secret}=1`,
			(secret) => `abfs://acct1.dfs.core.windows.net/p?a=1&sig%00=${secret}`,
			(secret) => `s3://bucket-1/p#${secret}`,
			(secret) => `s3://bucket-1/${secret}/%2e%2e`,
			(secret) => `s3://bucket-1/${secret}/a%2Fb`,
			(secret) => `s3://bucket-1/${secret}%zz`,
			(secret) => `az://acct1/${secret}_x/p`,
			(secret) => `s3://bucket-1:${secret}/p`,
			(secret) => `ftp://${secret}.example.com/x`,
			(secret) => `https://${secret}.example.com/cont`,
			(secret) => `file://${secret}/x`,
			(secret) => `file:///${secret}/%2e%2e`,
			(secret) => `s3:/${secret}`,
			(secret) => secret,
		];
		const secretA = "Zq7Wv3Kp9Lm2Xr8Tn4Bc6Hd";
		const secretB = "Yh5Fj1Qs8Dw4Ge7Ru2Ma9Pk";
		const forms = (secret: string): string[] => {
			const percent = [...secret].map((ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`).join("");
			return [secret, percent, percent.replaceAll("%", "%25")].map((form) => form.toLowerCase());
		};
		for (const template of templates) {
			const errorA = parseOrError(template(secretA));
			assert.ok(errorA instanceof SnapshotConfigError, `expected ${template(secretA)} to be refused`);
			const errorB = parseOrError(template(secretB));
			assert.ok(errorB instanceof SnapshotConfigError);
			assert.equal(errorA.cause, undefined, template(secretA));
			const texts = [
				inspect(errorA, { depth: null, showHidden: true }),
				JSON.stringify(errorA, Object.getOwnPropertyNames(errorA)),
				String(errorA.stack),
			].map((text) => text.toLowerCase());
			for (const form of forms(secretA)) {
				for (const text of texts) {
					assert.ok(!text.includes(form), `error for ${template(secretA)} quotes ${form}: ${text}`);
				}
			}
			for (const key of ["code", "source", "field", "summary", "hint", "message"] as const) {
				assert.equal(errorB[key], errorA[key], `${key} differs between secrets for ${template(secretA)}`);
			}
		}
	});

	it("classifies S3 endpoints by parsed URL hostname rather than substring matches", async () => {
		const nonAwsEndpoints = [
			"https://amazonaws.com.attacker.example",
			"https://s3.amazonaws.com.cn.attacker.example",
			"https://notamazonaws.com",
			"https://notamazonaws.com.cn",
			"https://minio.internal/amazonaws.com",
			"https://minio.internal/?host=amazonaws.com",
			"https://amazonaws.com@minio.internal:9000",
			"https://user:pass@s3.us-east-1.amazonaws.com",
			"https://.amazonaws.com",
			"https://a..amazonaws.com",
			"https://s3.us-east-1.amazonaws.com..",
			"ftp://s3.us-east-1.amazonaws.com",
			"http://127.0.0.1:9000/amazonaws.com",
			"http://localhost:9000/amazonaws.com",
			"http://[::1]:9000",
			"not-a-url amazonaws.com",
		];
		for (const endpoint of nonAwsEndpoints) {
			const store = await openSnapshotObjectStore({
				url: "s3://my-bucket/prefix",
				s3: { endpoint, region: "us-east-1" },
				env: {},
			});
			try {
				assert.ok(
					store.cacheNamespace?.endsWith(" path-style"),
					`expected path-style default for non-AWS endpoint ${endpoint}, got ${store.cacheNamespace}`,
				);
			} finally {
				await store.close();
			}
		}

		const awsEndpoints = [
			"https://s3.us-east-1.amazonaws.com",
			"HTTPS://S3.US-EAST-1.AMAZONAWS.COM",
			"https://s3.us-gov-west-1.amazonaws.com",
			"https://s3.cn-north-1.amazonaws.com.cn",
			"https://s3.us-east-1.amazonaws.com.",
			"https://amazonaws.com",
			"https://s3.us-east-1.amazonaws.com/localhost",
		];
		for (const endpoint of awsEndpoints) {
			const store = await openSnapshotObjectStore({
				url: "s3://my-bucket/prefix",
				s3: { endpoint, region: "us-east-1" },
				env: {},
			});
			try {
				assert.ok(
					store.cacheNamespace?.endsWith(" virtual-hosted"),
					`expected virtual-hosted default for AWS endpoint ${endpoint}, got ${store.cacheNamespace}`,
				);
			} finally {
				await store.close();
			}
		}
	});

	it("sends default AES256 SSE header only for parsed AWS S3 hostnames, not lookalikes or path matches", async () => {
		const seen: Array<{ method: string; url: string; host: string | undefined; sse: string | string[] | undefined }> =
			[];
		const payload = new TextEncoder().encode('{"manifest":1}');
		const sha256 = sha256Bytes(payload);
		const payloadMd5 = `"${(await import("node:crypto")).createHash("md5").update(payload).digest("hex")}"`;
		let stored = false;
		const server = createServer((req, res) => {
			req.resume();
			req.on("end", () => {
				seen.push({
					method: req.method ?? "",
					url: req.url ?? "",
					host: req.headers.host,
					sse: req.headers["x-amz-server-side-encryption"],
				});
				if (req.method === "PUT") {
					stored = true;
					const checksum = req.headers["x-amz-checksum-sha256"];
					res.writeHead(200, {
						etag: payloadMd5,
						...(typeof checksum === "string" ? { "x-amz-checksum-sha256": checksum } : {}),
					});
					res.end();
					return;
				}
				if (req.method === "HEAD") {
					res.writeHead(
						stored ? 200 : 404,
						stored ? { etag: payloadMd5, "content-length": String(payload.byteLength) } : {},
					);
					res.end();
					return;
				}
				if (req.method === "GET" && stored) {
					res.writeHead(200, { etag: payloadMd5, "content-length": String(payload.byteLength) });
					res.end(payload);
					return;
				}
				res.writeHead(404);
				res.end();
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		assert.ok(address !== null && typeof address === "object");
		const proxyUrl = `http://127.0.0.1:${address.port}`;
		const env = { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" };

		try {
			const cases: ReadonlyArray<{ endpoint: string; useProxy: boolean; expectAws: boolean }> = [
				{ endpoint: `${proxyUrl}/amazonaws.com`, useProxy: false, expectAws: false },
				{ endpoint: "http://amazonaws.com.attacker.example", useProxy: true, expectAws: false },
				{ endpoint: "http://notamazonaws.com", useProxy: true, expectAws: false },
				{ endpoint: "http://minio.internal/amazonaws.com", useProxy: true, expectAws: false },
				{ endpoint: "http://S3.US-EAST-1.AMAZONAWS.COM", useProxy: true, expectAws: true },
				{ endpoint: "http://s3.cn-north-1.amazonaws.com.cn", useProxy: true, expectAws: true },
			];

			for (const testCase of cases) {
				seen.length = 0;
				stored = false;
				const store = await openSnapshotObjectStore({
					url: "s3://my-bucket/prefix",
					s3: { endpoint: testCase.endpoint, region: "us-east-1" },
					proxyUrl: testCase.useProxy ? proxyUrl : undefined,
					env,
					tuning: { maxRetries: 0 },
				});
				try {
					await store.putIfAbsent(manifestObjectKey("m1"), payload, { sha256, size: payload.byteLength });
				} finally {
					await store.close();
				}
				const put = seen.find((entry) => entry.method === "PUT");
				assert.ok(put, `expected PUT request for ${testCase.endpoint}`);
				if (testCase.expectAws) {
					assert.equal(put.sse, "AES256", `expected AES256 SSE header for ${testCase.endpoint}`);
					assert.ok(
						put.host?.startsWith("my-bucket."),
						`expected virtual-hosted host for ${testCase.endpoint}, got ${put.host}`,
					);
				} else {
					assert.equal(put.sse, undefined, `unexpected SSE header for non-AWS endpoint ${testCase.endpoint}`);
					assert.ok(
						put.url.includes("/my-bucket/prefix/manifests/m1.json"),
						`expected path-style URL for ${testCase.endpoint}, got ${put.url}`,
					);
				}
			}
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});
