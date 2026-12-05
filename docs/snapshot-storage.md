# Snapshot Object Storage: Architecture and Design

This internal design document records the library selection rationale, zero-hard-dependency packaging model, wire semantics, integrity guarantees, encryption design, and garbage collection protocol for Atomic's pluggable snapshot object storage (`packages/coding-agent/src/core/snapshot-storage/`).

## 1. Library Selection and Packaging Rationale

### Candidates evaluated

| Candidate | Maintenance | Binary / install impact | Conditional put (`If-None-Match`) | Multipart + resume | Range GET | Standard credential chains |
| --- | --- | --- | --- | --- | --- | --- |
| **Apache Arrow Rust `object_store` (0.14.2)** | Active (Apache Arrow) | +4–6 MiB to all 8 `atomic-natives` `.node` targets; TLS cross-compile risk | Single-shot `PutMode::Create` only; **missing on multipart** (`arrow-rs-object-store#289`, `#396`) | Multipart yes; **no conditional multipart, no resume** | Yes | Incomplete (`~/.aws/credentials` profiles `#152`; Azure CLI `#290`) |
| **Apache OpenDAL (0.59.5)** | Active (Apache) | Larger Rust crate graph across 8 `.node` targets | Varies by service | Yes | Yes | Via `reqsign`; same Rust TLS cross-compile footprint |
| **Hard TypeScript cloud SDKs** (`@azure/storage-blob`, `@azure/identity`, `@aws-sdk/client-s3`, `@google-cloud/storage`) | Vendor maintained | **+61 packages (~90 MB)** in `node_modules` and +3.66 MiB raw in Bun bundle | Yes | Yes | Yes | Yes |
| **Plain-HTTP REST adapters + native `node:crypto` signing + optional lazy cloud auth SDKs** (chosen) | Small, auditable REST modules + official auth SDKs loaded lazily when needed | **0 new dependencies** in `@bastani/atomic` (`+0 bytes` to `atomic-natives`, `+0 packages` in `package-lock.json`) | **Yes, on BOTH single-part AND multipart commit** across Azure, S3, GCS, and local FS | **Yes:** Azure content-bound `Put Block`, S3 `UploadPart` + best-effort `ListParts`, GCS `308 Resume Incomplete` (`bytes */*`) | Yes (served through verified local cache) | **Hot path needs ZERO SDKs** (host SAS, STS session, presigned URLs, GCS token, env keys, Azurite/MinIO/fake-gcs). Ambient cloud chains lazily load `@azure/identity`, `@aws-sdk/credential-providers`, or `google-auth-library` from `node_modules` or `<agentDir>/npm` (`atomic install npm:<pkg>@<version>`), matching `@bastani/atomic-storage-postgres`. |

### Why plain-HTTP REST + optional lazy auth SDKs won

1. **Zero bloat for every Atomic user:** Keeping snapshots opt-in and off by default means users who never configure cloud snapshots pay zero install weight, zero lockfile churn, and zero bundle growth.
2. **Zero-SDK hosted hot path:** Hosted VMs using prefix-scoped rotating credentials (`azure-sas`, `aws-session`, `aws-presigned`, `gcs-token`) and local emulator runs (Azurite SharedKey/SAS, MinIO env keys, `fake-gcs-server`) run entirely on Node/Bun built-ins (`fetch` / `undici` proxy + `node:crypto` HMAC-SHA256 / SHA-256 / MD5 / CRC32C) with zero optional cloud packages installed.
3. **Full ambient cloud identity chains on demand:** Ambient Entra ID (`DefaultAzureCredential`), AWS profiles/SSO/IRSA/IMDSv2 (`fromNodeProviderChain`), and Google ADC (`GoogleAuth`) lazily load their official auth packages via `optional-sdk.ts` (checking normal module resolution and `<agentDir>/npm/node_modules`) and report the exact `atomic install npm:<pkg>@<version>` command when absent.
4. **Release cross-compilation safety:** Keeping HTTP/TLS/cloud signing out of `crates/atomic-natives` preserves all 8 native cross-compile targets (including `aarch64-pc-windows-msvc` and static Linux `musl`).

### Design patterns adopted from proven projects

- **From restic:** sharded immutable content-addressed layout (`data/sha256/<2-hex>/<64-hex>`), manifest-last publication (`manifests/<snapshotId>.json`), bucket-resident roots (`forget` vs `prune`), and explicit local filesystem parity passing the same conformance suite.
- **From kopia:** verified content-addressed local read-through disk cache (full download -> SHA-256 verification -> `fsync` -> atomic rename -> LRU eviction; range reads served strictly from verified cached bytes), server-clock safety margins with two-phase marking, and jittered exponential backoff retries.
- **From Litestream:** uniform URL-based storage configuration (`az://`, `abfss://`, `https://<acct>.blob.core.windows.net/...`, `https://<acct>.dfs.core.windows.net/...`, `s3://`, `gs://`, `file://`), streaming file-based I/O (`getToFile` / `{ filePath, size }`), and standard proxy environment conventions.

## 2. Key Layout and Integrity Invariants

All keys live strictly under the configured URL prefix. Keys containing `..`, `.`, leading/trailing `/`, backslashes, or NUL bytes are rejected (`invalid-key`).

- `data/sha256/<hex[0..2]>/<hex>` — immutable content-addressed data blobs.
- `manifests/<snapshotId>.json` — immutable snapshot manifests, written **last** only after every referenced data blob is acknowledged (`SavedImpliesDurable`, `NoPartialSnapshotVisible`).
- `heads/<chainId>.json` — mutable chain head advanced exclusively via conditional CAS (`If-None-Match: *` for generation `0 -> 1`, `If-Match` / `ifGenerationMatch` for `g -> g+1`, refusing losers with `chain-conflict` — `SingleWriterChain`).
- `locks/gc-<uuid>.json` — operator-only collector locks (never touched by writers).
- `.atomic-probe` — fixed probe object overwritten and read back by `probeSnapshotStorage()` (zero `list`, zero `delete`).

### Per-backend write & dedupe verification

1. **HEAD-first dedupe:** On `data/sha256/<xx>/<hash>` keys, `putIfAbsent` issues `HEAD` first so existing valid blobs are verified and deduped without re-uploading large payloads.
2. **Azure Blob / ADLS Gen2:**
   - Multipart uploads use fixed-length content-bound block IDs (`at-<part8>-<md5hex32>`) and never call `getBlockList("uncommitted")` or reuse uncommitted blocks across sessions. Every `Put Block` sends server-validated transactional `Content-MD5`.
   - Because Azure does not validate `x-ms-blob-content-md5` on `Put Block List`, pre-existing blobs on HEAD-first dedupe or conflict are always verified via streaming SHA-256 read-back (never trusting declared `Content-MD5` alone).
   - `AZURE_STORAGE_CONNECTION_STRING` is accepted only when its `AccountName` matches the URL account (never silently redirecting to another account), and custom endpoints require explicit `options.azure.endpoint`.
3. **Amazon S3 / S3-compatible:**
   - Detects SSE-KMS (`aws:kms`), DSSE-KMS (`aws:kms:dsse`), and SSE-C from response headers (`x-amz-server-side-encryption`, `x-amz-server-side-encryption-customer-algorithm`) rather than relying solely on `options.s3.kmsKeyId`.
   - Sends `x-amz-checksum-sha256` alongside `Content-MD5` where supported (falling back gracefully on S3-compatible servers that reject checksum headers) and verifies opaque/KMS ETags via streaming SHA-256 read-back.
   - Enforces S3's 5 MiB minimum `multipartPartBytes` in `validateSnapshotStorageTuning`.
   - Presigned mode streams `{ filePath }` without full-file heap buffering, sends `x-amz-checksum-sha256`, routes through retry/refresh/error-mapping, verifies post-finalize, and enforces S3's 5 GiB single-PUT limit with a clear error.
4. **Google Cloud Storage:**
   - Resumable multipart status probes send `Content-Range: bytes */*` (and detect non-compliant emulators that finalize on `bytes */*`), enforce strict HTTP 308 `Range` handling (missing `Range` = 0 bytes persisted; partial `Range < chunkEnd` resends the remaining slice on the same chunk), send `x-goog-hash` (`crc32c`, `md5`) on the final chunk, and verify post-finalize size and server-computed digests.
5. **Zero-delete conditional CAS repair:** On post-finalize mismatch or corrupt existing `data/sha256/...` object, every backend repairs via conditional **overwrite** matching the bad object's generation/ETag (`If-Match` / `ifGenerationMatch` / atomic local rename) and re-verifies — never calling `DELETE` on the hot path, and never overwriting non-CAS manifest keys.

## 3. Hot-Path Least Privilege and Lock-Free GC Protocol

A host that sleeps sessions and wakes them on fresh machines may grant a VM only prefix-scoped **read, create, and write** permissions (`sp=rcw` — no `list`, no `delete`, no container or account calls).

- Azure hot path performs zero `list`, zero `delete`, and zero `getBlockList` calls.
- S3 multipart performs best-effort `ListParts` and `AbortMultipartUpload` (silently skipped if denied by minimal capture/resume IAM policies).
- GCS hot path performs zero `list` and zero `delete` calls.

Concurrent writer-vs-collector safety rests on four load-bearing rules:

1. **Re-stamp on dedup:** When `putIfAbsent` verifies an existing CAS blob (`created: false`), `publishSnapshot` calls `touch` (Azure `PUT ?comp=metadata`, GCS `PATCH` metadata, S3 self-`CopyObject` or multipart `UploadPartCopy` above 5 GiB, local `utimes`), rotating the backend's precondition token and refreshing its timestamp. If `touch` returns 404, the writer recreates the object fresh.
2. **Precondition token checked on delete:** Collectors delete candidates conditionally using the token observed during candidate scan (`If-Match: etag` on Azure, `ifGenerationMatch` + `ifMetagenerationMatch` on GCS, `IfMatchLastModifiedTime` on S3, atomic `.trash/` rename + re-stat on local FS).
3. **Post-manifest re-stamp keyed on store clock `m` against lower-bound `τ`:** Each blob's stamp time `τ` is anchored strictly to a lower bound (`min(beforeOpStoreNow, object.lastModified)`, never a post-stamp HTTP `Date` from a stalled request). After the manifest PUT returns store clock `m`, any blob with `m - τ >= graceSeconds / 2` is re-stamped before advancing the chain head.
4. **Two-phase mark:** The collector lists `manifests/` and `heads/` (Mark Pass 1), scans `data/sha256/` for unmarked objects with `lastModified <= t_list - graceSeconds`, re-lists `manifests/` and `heads/` (Mark Pass 2) to spare newly referenced keys, and conditionally deletes remaining candidates. Unreadable manifests fail closed without deleting anything.

## 4. Client-Side Encryption

Server-side encryption (SSE) is on by default. Optional client-side AES-256-GCM encryption (`EncryptedSnapshotObjectStore`) wraps `data/sha256/*` and `manifests/*` underneath `CachedSnapshotObjectStore` using wire format `ATENC1\0\0 || iv(12) || authTag(16) || ciphertext` with AAD bound to `${key}\0${sha256FromDataObjectKey(key) ?? ""}`. Keys come exclusively from `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`, `snapshots.encryption.keyFile`, or SDK `Uint8Array` bytes—never inline in `settings.json`. On `putIfAbsent` conflict, the wrapper decrypts and verifies plaintext SHA-256; if a CAS key holds corrupt ciphertext, it conditionally overwrites via `inner.putConditional` (`If-Match` / `ifGenerationMatch`, zero deletes) and re-verifies.

## 5. Testing Matrix

- **Unit tests (`test/unit/snapshot-storage-*.test.ts`):** URL parsing (including bad percent-encoding & secret rejection), tuning validation (including S3 5 MiB minimum), redaction, CRC32C vectors, key confinement, local store, verified cache & LRU eviction, AES-256-GCM encryption & corrupt-ciphertext repair, retry backoff & `Retry-After`, host credential rotation (`credentials-missing` vs `credentials-invalid` vs `credentials-expired`), optional cloud auth SDK absence & `<agentDir>/npm` discovery, and all 4 GC safety rules including slow-writer stalls and GC-τ regressions.
- **Conformance suite (`test/integration/snapshot-storage-conformance.test.ts`):** Runs against `file://`, plus Azurite, MinIO, and `fake-gcs-server` in CI (`storage-conformance` job in `.github/workflows/test.yml`) with zero cloud SDKs installed, plus any arbitrary cloud URL passed via `ATOMIC_SNAPSHOTS_TEST_URL`.
- **Fault tests (`test/integration/snapshot-storage-faults.test.ts`):** Deterministic mock servers + live emulator fault proxies exercising 429 (`Retry-After`), 503 (`throttled`), mid-upload TCP socket destruction, Azure C1 stale-uncommitted-block & forged `Content-MD5` repair under `sp=rcw` SAS, S3 H1 SSE-KMS/DSSE-KMS default buckets & M3 streaming presigned mode, GCS G1 `bytes */*` + `x-goog-hash` & M5 308 missing/partial `Range` handling, M1 HEAD-first dedupe, M4 Azure connection-string account mismatch rejection, rotating host credential files, and `TenantIsolation`.
