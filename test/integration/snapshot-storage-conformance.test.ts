/**
 * Snapshot storage conformance matrix across:
 * - Local filesystem (`file://`) — always runs.
 * - Any live or emulated URL passed via `ATOMIC_SNAPSHOTS_TEST_URL` (chaos tester & operator E2E door).
 * - Azurite (`ATOMIC_TEST_AZURITE_URL`), MinIO (`ATOMIC_TEST_MINIO_URL`), and fake-gcs-server
 *   (`ATOMIC_TEST_GCS_EMULATOR_URL`) in CI and local Docker runs.
 *
 * Every run appends a unique random sub-prefix so concurrent runners safely share one bucket/container.
 */

import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, it } from "vitest";
import { registerSnapshotObjectStoreConformance } from "../../packages/coding-agent/src/core/snapshot-storage/conformance.js";
import {
	openSnapshotObjectStore,
	parseSnapshotStorageUrl,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	AZURITE_ACCOUNT_KEY,
	AZURITE_ACCOUNT_NAME,
	ensureAzuriteContainer,
	ensureMinioBucket,
} from "../helpers/snapshot-emulator-admin.js";

const runner = { describe, it, beforeAll, afterAll };

function appendUniquePrefix(rawUrl: string, suffix: string): string {
	const trimmed = rawUrl.trim().replace(/\/+$/u, "");
	return `${trimmed}/${suffix}`;
}

// 1. Local filesystem (always runs on every platform)
registerSnapshotObjectStoreConformance(runner, "local filesystem (file://)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "atomic-snap-conf-local-"));
	const url = pathToFileURL(dir).toString();
	const store = await openSnapshotObjectStore({ url });
	const multipartStore = await openSnapshotObjectStore({
		url,
		tuning: { multipartThresholdBytes: 128 * 1024, multipartPartBytes: 128 * 1024 },
	});
	return {
		store,
		multipartStore,
		multipartPayloadBytes: 400 * 1024,
		supportsConditionalDeleteOnTouch: true,
		async cleanup() {
			await rm(dir, { recursive: true, force: true });
		},
	};
});

// 2. Arbitrary user/chaos-tester URL via ATOMIC_SNAPSHOTS_TEST_URL
const customTestUrl = process.env.ATOMIC_SNAPSHOTS_TEST_URL?.trim();
if (customTestUrl) {
	const parsed = parseSnapshotStorageUrl(customTestUrl, "env", "ATOMIC_SNAPSHOTS_TEST_URL");
	registerSnapshotObjectStoreConformance(
		runner,
		`custom (${parsed.storageType}: ${parsed.canonicalUrl})`,
		async () => {
			const runPrefix = `conformance-${randomUUID()}`;
			const scopedUrl = appendUniquePrefix(customTestUrl, runPrefix);
			const credentialFile = process.env.ATOMIC_SNAPSHOTS_CREDENTIAL_FILE?.trim() || undefined;
			const store = await openSnapshotObjectStore({
				url: scopedUrl,
				...(credentialFile ? { credentialFile } : {}),
			});
			const mpThreshold = parsed.storageType === "s3" ? 5 * 1024 * 1024 : 256 * 1024;
			const mpPart = parsed.storageType === "s3" ? 5 * 1024 * 1024 : 256 * 1024;
			const multipartStore = await openSnapshotObjectStore({
				url: scopedUrl,
				...(credentialFile ? { credentialFile } : {}),
				tuning: { multipartThresholdBytes: mpThreshold, multipartPartBytes: mpPart },
			});
			return {
				store,
				multipartStore,
				multipartPayloadBytes: parsed.storageType === "s3" ? 6 * 1024 * 1024 : 600 * 1024,
				// S3 refuses a stale delete only on directory buckets behind a zonal endpoint; a run against one opts in with
				// ATOMIC_SNAPSHOTS_TEST_FENCED_DELETE=1. Other services refuse it unless the variable says 0.
				supportsConditionalDeleteOnTouch:
					process.env.ATOMIC_SNAPSHOTS_TEST_FENCED_DELETE === undefined
						? parsed.storageType !== "s3"
						: process.env.ATOMIC_SNAPSHOTS_TEST_FENCED_DELETE === "1",
			};
		},
	);
}

// 3. Azurite (Azure Blob emulator — zero SDK packages required!)
const azuriteUrl = process.env.ATOMIC_TEST_AZURITE_URL?.trim();
if (azuriteUrl) {
	registerSnapshotObjectStoreConformance(runner, "Azure Blob (Azurite emulator)", async () => {
		const runPrefix = `conformance-${randomUUID()}`;
		const containerName = "atomic-snapshots";
		await ensureAzuriteContainer(azuriteUrl, containerName);
		const connStr =
			process.env.AZURE_STORAGE_CONNECTION_STRING ??
			`DefaultEndpointsProtocol=http;AccountName=${AZURITE_ACCOUNT_NAME};AccountKey=${AZURITE_ACCOUNT_KEY};BlobEndpoint=${azuriteUrl.replace(/\/+$/u, "")}/${AZURITE_ACCOUNT_NAME};`;

		const scopedUrl = `az://${AZURITE_ACCOUNT_NAME}/${containerName}/${runPrefix}`;
		const env = { ...process.env, AZURE_STORAGE_CONNECTION_STRING: connStr };
		const store = await openSnapshotObjectStore({ url: scopedUrl, env });
		const multipartStore = await openSnapshotObjectStore({
			url: scopedUrl,
			env,
			tuning: { multipartThresholdBytes: 128 * 1024, multipartPartBytes: 128 * 1024 },
		});
		return {
			store,
			multipartStore,
			multipartPayloadBytes: 400 * 1024,
			supportsConditionalDeleteOnTouch: true,
		};
	});
}

// 4. MinIO (S3-compatible emulator — zero SDK packages required!)
const minioUrl = process.env.ATOMIC_TEST_MINIO_URL?.trim();
if (minioUrl) {
	registerSnapshotObjectStoreConformance(runner, "S3-compatible (MinIO emulator)", async () => {
		const runPrefix = `conformance-${randomUUID()}`;
		const bucketName = "atomic-snapshots";
		const accessKeyId = process.env.ATOMIC_TEST_MINIO_ACCESS_KEY ?? "minioadmin";
		const secretAccessKey = process.env.ATOMIC_TEST_MINIO_SECRET_KEY ?? "minioadmin";
		await ensureMinioBucket(minioUrl, bucketName, { accessKeyId, secretAccessKey });

		const scopedUrl = `s3://${bucketName}/${runPrefix}`;
		const env = {
			...process.env,
			AWS_ACCESS_KEY_ID: accessKeyId,
			AWS_SECRET_ACCESS_KEY: secretAccessKey,
			AWS_REGION: "us-east-1",
		};
		const store = await openSnapshotObjectStore({
			url: scopedUrl,
			s3: { endpoint: minioUrl, region: "us-east-1", forcePathStyle: true },
			env,
		});
		const multipartStore = await openSnapshotObjectStore({
			url: scopedUrl,
			s3: { endpoint: minioUrl, region: "us-east-1", forcePathStyle: true },
			env,
			tuning: { multipartThresholdBytes: 5 * 1024 * 1024, multipartPartBytes: 5 * 1024 * 1024 },
		});
		return {
			store,
			multipartStore,
			multipartPayloadBytes: 6 * 1024 * 1024,
			// MinIO does not enforce S3's IfMatchLastModifiedTime precondition on DeleteObject.
			supportsConditionalDeleteOnTouch: false,
		};
	});
}

// 5. fake-gcs-server (Google Cloud Storage emulator)
const gcsEmulatorUrl = process.env.ATOMIC_TEST_GCS_EMULATOR_URL?.trim();
if (gcsEmulatorUrl) {
	registerSnapshotObjectStoreConformance(runner, "Google Cloud Storage (fake-gcs-server emulator)", async () => {
		const runPrefix = `conformance-${randomUUID()}`;
		const bucketName = "atomic-snapshots";
		await fetch(`${gcsEmulatorUrl.replace(/\/+$/u, "")}/storage/v1/b?project=local-emulator`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: bucketName }),
		}).catch(() => {});

		const scopedUrl = `gs://${bucketName}/${runPrefix}`;
		const env = { ...process.env, STORAGE_EMULATOR_HOST: gcsEmulatorUrl };
		const store = await openSnapshotObjectStore({
			url: scopedUrl,
			gcs: { endpoint: gcsEmulatorUrl },
			env,
		});
		const multipartStore = await openSnapshotObjectStore({
			url: scopedUrl,
			gcs: { endpoint: gcsEmulatorUrl },
			env,
			tuning: { multipartThresholdBytes: 256 * 1024, multipartPartBytes: 256 * 1024 },
		});
		return {
			store,
			multipartStore,
			multipartPayloadBytes: 600 * 1024,
			// fake-gcs-server ignores ifGenerationMatch/ifMetagenerationMatch on DELETE (verified against emulator);
			// real GCS enforces both, and our fault suite tests 412 precondition handling on GCS delete directly.
			supportsConditionalDeleteOnTouch: false,
		};
	});
}

if (process.env.ATOMIC_TEST_SNAPSHOT_EMULATORS_REQUIRED === "1") {
	describe("snapshot storage CI emulator coverage gate", () => {
		it("requires Azurite, MinIO, and fake-gcs-server emulators to be configured", () => {
			if (!azuriteUrl || !minioUrl || !gcsEmulatorUrl) {
				throw new Error(
					"ATOMIC_TEST_SNAPSHOT_EMULATORS_REQUIRED=1 requires ATOMIC_TEST_AZURITE_URL, ATOMIC_TEST_MINIO_URL, and ATOMIC_TEST_GCS_EMULATOR_URL",
				);
			}
		});
	});
}
