/**
 * Runs one snapshot storage call in this process and prints its outcome as one JSON line. The stall tests start it
 * under Bun, the runtime of the released `atomic` binary, against mock servers in the test process.
 *
 * Usage: `bun snapshot-storage-stall-client.ts '<request JSON>'`, where the request is
 * `{ "store": <openSnapshotObjectStore options>, "op": "get" | "put" | "head", "sha"?: string, "size"?: number }`.
 */
import { createHash, randomBytes } from "node:crypto";
import {
	dataObjectKey,
	openSnapshotObjectStore,
	SnapshotStoreError,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

interface StallClientRequest {
	readonly store: Parameters<typeof openSnapshotObjectStore>[0];
	readonly op: "get" | "put" | "head";
	readonly sha?: string;
	readonly size?: number;
}

const request = JSON.parse(process.argv[2] ?? "{}") as StallClientRequest;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const store = await openSnapshotObjectStore(request.store);
const t0 = performance.now();
let outcome: Record<string, unknown>;
try {
	if (request.op === "get") {
		const sha = request.sha ?? "";
		const bytes = await store.get(dataObjectKey(sha), { expectedSha256: sha });
		outcome = { ok: true, sha256: bytes === undefined ? null : sha256(bytes) };
	} else if (request.op === "put") {
		const body = new Uint8Array(randomBytes(request.size ?? 0));
		const sha = sha256(body);
		const result = await store.putIfAbsent(dataObjectKey(sha), body, { sha256: sha, size: body.byteLength });
		outcome = { ok: true, created: result.created, sha256: sha };
	} else {
		await store.head(dataObjectKey("0".repeat(64)));
		outcome = { ok: true };
	}
} catch (error) {
	outcome =
		error instanceof SnapshotStoreError
			? { ok: false, code: error.code, retryable: error.retryable, message: error.message }
			: { ok: false, message: String(error) };
}
outcome.ms = performance.now() - t0;
outcome.runtime = process.versions.bun === undefined ? "node" : "bun";
await store.close();
process.stdout.write(`${JSON.stringify(outcome)}\n`);
