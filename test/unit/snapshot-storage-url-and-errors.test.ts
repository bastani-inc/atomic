import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { resolveSnapshotStorageConfig } from "../../packages/coding-agent/src/core/snapshot-storage/config.js";
import {
	isRetryableSnapshotStoreError,
	redactStorageSecrets,
	SNAPSHOT_CLOUD_STORAGE_DOCS_URL,
	SnapshotConfigError,
	SnapshotStoreError,
	storageNotConfiguredError,
} from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/registry.js";
import { Crc32cHasher, crc32cBase64Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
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
import { parseSnapshotStorageUrl } from "../../packages/coding-agent/src/core/snapshot-storage/url.js";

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
				assert.match(err.message, /--snapshots-storage/);
				assert.match(err.message, /ATOMIC_SNAPSHOTS_STORAGE/);
				assert.match(err.message, /snapshots\.enabled to false/);
				assert.ok(err.message.includes(SNAPSHOT_CLOUD_STORAGE_DOCS_URL));
				assert.doesNotMatch(err.message, /\bbackend\b/i);
				return true;
			},
		);

		const err = storageNotConfiguredError("settings");
		assert.equal(err.code, "no-storage");
		assert.match(err.message, /Snapshots are enabled, but no snapshot storage is set/);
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

	it("L6/L8: rejects invalid percent-encoding with bad-storage-url and formats S3 bucket article cleanly", () => {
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

	it("L9: validates SnapshotStorageTuning bounds including S3 5 MiB minimum part size", () => {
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

	it("L1: resolves snapshot storage config cleanly across precedence layers with zero legacy notices", () => {
		const res = resolveSnapshotStorageConfig({
			globalSettings: { enabled: true, storage: "az://acct/cont/global" },
			projectSettings: { enabled: false, storage: "s3://proj-bucket/p" },
			projectTrusted: true,
			env: { ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_STORAGE: "gs://env-bucket/e" },
			cli: { enabled: false },
		});
		assert.equal(res.enabled, false);
		assert.equal(res.enabledSource, "cli");
		assert.equal(res.storage, "gs://env-bucket/e");
		assert.equal(res.storageSource, "env");
		assert.equal("removedNotices" in res, false);

		assert.throws(
			() => resolveSnapshotStorageConfig({ globalSettings: { enabled: true } }),
			(err: unknown) =>
				err instanceof SnapshotConfigError &&
				err.code === "no-storage" &&
				!err.message.includes("legacy") &&
				!err.message.includes("existing"),
		);
	});

	it("M6: missing optional cloud auth SDKs report exact `atomic install npm:<pkg>` command and resolve user-installed packages under sdkSearchPaths", async () => {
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
});
