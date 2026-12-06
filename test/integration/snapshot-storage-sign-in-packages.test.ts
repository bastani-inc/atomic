/**
 * What a snapshot store says when a cloud's optional sign-in package is missing or can't load. The AWS and Google
 * Cloud packages are installed here as development dependencies, so this file makes them fail to load.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it, vi } from "vitest";
import {
	loadOptionalCloudAuthPackage,
	SnapshotStoreError,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

vi.mock("@aws-sdk/credential-providers", () => {
	throw new Error("broken install");
});
vi.mock("google-auth-library", () => {
	throw new Error("broken install");
});

const DOCS = "https://docs.bastani.ai/worktree-snapshots/cloud-storage";

/** Whether the module that loads sign-in packages can resolve `name` from where it lives in this checkout. */
function resolvableBySnapshotStorage(name: string): boolean {
	try {
		createRequire(
			new URL("../../packages/coding-agent/src/core/snapshot-storage/optional-sdk.ts", import.meta.url),
		).resolve(name);
		return true;
	} catch {
		return false;
	}
}

async function refusal(cloud: "azure" | "aws" | "gcp", url: string): Promise<SnapshotStoreError> {
	const error = await loadOptionalCloudAuthPackage(cloud, url, []).then(
		() => assert.fail("expected the sign-in package to be refused"),
		(err: unknown) => err,
	);
	assert.ok(error instanceof SnapshotStoreError && error.code === "credentials-missing", String(error));
	return error;
}

describe("a cloud's sign-in package that is missing or broken", () => {
	// Needs a checkout without @azure/identity, which is optional and not a dependency of this repository.
	it.skipIf(resolvableBySnapshotStorage("@azure/identity"))(
		"says no Azure credentials were found and how to supply them",
		async () => {
			const missing = await refusal("azure", "az://acct/container/prefix");
			assert.equal(missing.summary, "No Azure credentials found for az://acct/container/prefix");
			assert.equal(
				missing.hint,
				"Set AZURE_STORAGE_CONNECTION_STRING (for example for Azurite), or, to use `az login`, a managed identity, or a service principal, install `atomic install npm:@azure/identity@4.14.1` (or `npm install @azure/identity@4.14.1` in an SDK project). A host can also supply a credential file (ATOMIC_SNAPSHOTS_CREDENTIAL_FILE). See " +
					DOCS,
			);
		},
	);

	it("names the AWS and Google Cloud packages that failed to load and the command that reinstalls them", async () => {
		const aws = await refusal("aws", "s3://bucket/prefix");
		assert.match(
			aws.summary,
			/^The AWS sign-in package @aws-sdk\/credential-providers is installed but failed to load \(/u,
		);
		assert.equal(
			aws.hint,
			`Reinstall it with \`atomic install npm:@aws-sdk/credential-providers@3.1184.0\` (or \`npm install @aws-sdk/credential-providers@3.1184.0\` in an SDK project). See ${DOCS}`,
		);

		const gcp = await refusal("gcp", "gs://bucket/prefix");
		assert.match(
			gcp.summary,
			/^The Google Cloud sign-in package google-auth-library is installed but failed to load \(/u,
		);
		assert.equal(
			gcp.hint,
			`Reinstall it with \`atomic install npm:google-auth-library@11.3.4\` (or \`npm install google-auth-library@11.3.4\` in an SDK project). See ${DOCS}`,
		);
	});
});
