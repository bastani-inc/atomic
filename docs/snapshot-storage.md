# Snapshot object storage architecture

This design document is for Atomic maintainers and contributors modifying or auditing `packages/coding-agent/src/core/snapshot-storage/`. Use it to verify the library packaging model, wire protocols, integrity invariants, parallel transfer limits, encryption envelope, garbage collection protocol, and test coverage before changing any storage backend.

**Scope:** This page covers the internal storage backend library, emulator conformance harness, and fault-injection suites. End-user configuration surfaces (settings, CLI flags, RPC methods, and user-facing guides) are out of scope here and live in the worktree-snapshots integration change.

## 1. Library selection and packaging rationale

The storage library uses plain-HTTP REST clients with native `node:crypto` signing and optional lazy-loaded cloud authentication packages. The subsections below summarize the evaluated alternatives, why this design was selected, and the patterns borrowed from existing backup tools.

### Candidates evaluated

The following table compares the storage adapter libraries and packaging approaches evaluated for Atomic's snapshot object store:

| Candidate | Maintenance | Binary and install impact | Conditional create (`If-None-Match`) | Multipart and resume | Range `GET` | Standard credential chains |
| --- | --- | --- | --- | --- | --- | --- |
| Apache Arrow Rust `object_store` (0.14.2) | Active (Apache Arrow) | Adds 4–6 MiB to all eight `atomic-natives` `.node` targets and introduces TLS cross-compile risk | Single-shot `PutMode::Create` only; absent on multipart (`arrow-rs-object-store#289`, `#396`) | Multipart supported; no conditional multipart and no resume | Supported | Incomplete (`~/.aws/credentials` profiles `#152`; Azure CLI `#290`) |
| Apache OpenDAL (0.59.5) | Active (Apache) | Larger Rust crate graph across all eight `.node` targets | Varies by service | Supported | Supported | Uses `reqsign`; carries the same Rust TLS cross-compile footprint |
| Hard TypeScript cloud SDK dependencies (`@azure/storage-blob`, `@azure/identity`, `@aws-sdk/client-s3`, `@google-cloud/storage`) | Vendor maintained | Adds 61 packages (~90 MB) to `node_modules` and 3.66 MiB raw to the Bun bundle | Supported | Supported | Supported | Supported |
| Plain-HTTP REST adapters with native `node:crypto` signing and optional lazy cloud auth SDKs (selected) | Small REST modules plus official auth SDKs loaded on demand | Adds zero dependencies to `@bastani/atomic`, zero bytes to `atomic-natives`, and zero entries to `package-lock.json` | Supported on single-part and multipart commits across Azure, S3, Google Cloud Storage (GCS), and local filesystems | Azure content-bound `Put Block`, S3 `UploadPart` with retry-only `ListParts`, and GCS `308 Resume Incomplete` (`bytes */*`) | Supported (served through the verified local cache) | Hot paths require no SDK packages (host SAS, STS session, presigned URLs, GCS token, environment keys, and local emulators). Ambient cloud chains lazily load `@azure/identity`, `@aws-sdk/credential-providers`, or `google-auth-library` from `node_modules` or `<agentDir>/npm` (`atomic install npm:<pkg>@<version>`), matching `@bastani/atomic-storage-postgres`. |

### Why plain-HTTP REST and optional lazy auth SDKs were chosen

This packaging model addresses four constraints across CLI installations, hosted runners, and native release builds:

- **No install overhead for users who keep snapshots off:** Snapshots are opt-in and off by default, so avoiding hard cloud SDK dependencies keeps `package.json`, `package-lock.json`, and the standalone binary unchanged.
- **No cloud SDK required on the hosted hot path:** Hosted VMs using prefix-scoped rotating credentials (Azure Shared Access Signature (`azure-sas`), Amazon Security Token Service (STS) session credentials (`aws-session`), S3 presigned URLs (`aws-presigned`), and GCS downscoped OAuth2 tokens (`gcs-token`)) and local emulator runs (Azurite, MinIO, and `fake-gcs-server`) run on Node and Bun built-ins (`undici` plus `node:crypto` HMAC-SHA256, SHA-256, MD5, and CRC32C).
- **Standard ambient cloud identity chains on demand:** Ambient Microsoft Entra ID (`DefaultAzureCredential`), AWS profiles, SSO, IAM Roles for Service Accounts (IRSA), and Instance Metadata Service version 2 (IMDSv2) (`fromNodeProviderChain`), and Google Application Default Credentials (ADC) (`GoogleAuth`) lazily load their official authentication packages through `optional-sdk.ts`. The loader checks normal module resolution and `<agentDir>/npm/node_modules`, and reports the exact `atomic install npm:<pkg>@<version>` command when a package is absent.
- **Release cross-compilation stability:** Keeping HTTP, TLS, and cloud signing out of `crates/atomic-natives` preserves all eight native cross-compile targets, including `aarch64-pc-windows-msvc` and static Linux `musl`.

### Design patterns from existing tools

Several layout, caching, and resilience patterns follow established open-source backup and replication clients:

- **From restic:** Sharded immutable content-addressed layout (`data/sha256/<2-hex>/<64-hex>`), manifest-last publication (`manifests/<snapshotId>.json`), bucket-resident roots separating manifest removal (`forget`) from sweep (`prune`), and a local filesystem store passing the same conformance suite as cloud stores.
- **From kopia:** A verified content-addressed local read-through disk cache (full download, SHA-256 verification, atomic rename, and Least Recently Used (LRU) eviction, serving range reads strictly from verified cached bytes), server-clock safety margins with two-phase marking, and jittered exponential backoff retries.
- **From Litestream:** Uniform URL-based storage selection (`az://`, `abfss://`, `https://<acct>.blob.core.windows.net/...`, `https://<acct>.dfs.core.windows.net/...`, `s3://`, `gs://`, and `file://`), streaming file-based I/O (`getToFile` and `{ filePath, size }`), and standard HTTP proxy environment variables.

## 2. Key layout and integrity invariants

Every object key stays strictly inside the configured URL prefix. The key validator rejects `..`, `.`, leading or trailing `/`, backslashes, and NUL bytes with `invalid-key`.

The backend prefix uses five key namespaces:

- `data/sha256/<hex[0..2]>/<hex>` — immutable content-addressed data blobs.
- `manifests/<snapshotId>.json` — immutable snapshot manifests, written last after every referenced data blob is durable (`SavedImpliesDurable` and `NoPartialSnapshotVisible`).
- `heads/<chainId>.json` — mutable chain head advanced through conditional compare-and-swap (CAS) (`If-None-Match: *` for generation 0 to 1, and `If-Match` or `ifGenerationMatch` for generation `g` to `g + 1`, refusing losers with `chain-conflict`).
- `locks/gc-<uuid>.json` — operator-only garbage collection (GC) locks, untouched by writers.
- `.atomic-probe` — fixed probe object overwritten and read back by `probeSnapshotStorage()` without listing or deleting objects.

### Storage URL parsing

`parseSnapshotStorageUrl` in `url.ts` turns a `snapshots.storage` value into a storage type, an account, bucket, or container, a decoded prefix, and a canonical URL. Settings resolution stores the canonical URL and opening the store parses it again, so the parser follows these rules:

- **One split, one decode.** The parser splits the URL into scheme, authority, path, query, and fragment once ([RFC 3986, appendix B](https://www.rfc-editor.org/rfc/rfc3986#appendix-B)), splits the path on its literal `/` characters, and percent-decodes each segment once. `s3://bucket/team%2541` names the prefix `team%41`, never `teamA`.
- **Canonical URLs encode each segment again.** Every character outside the RFC 3986 path character set, including `%`, `?`, `#`, spaces, and non-ASCII text, becomes a `%XX` UTF-8 escape. Parsing a canonical URL returns the same location and the same canonical URL.
- **Segments can't move the root.** The parser refuses segments that decode to `.` or `..`, contain an encoded `/` or `\` (`%2F` or `%5C`), or contain control characters such as `%00`. It also refuses empty segments (`a//b`) and ignores leading and trailing slashes.
- **The authority holds only the location.** The parser refuses ports, userinfo (except the container before `@` in an `abfss://` URL), query strings, and fragments, even empty ones. Userinfo and credential query parameters fail with `credential-in-config`. Account, bucket, and container names ignore ASCII case only, so a name with a non-ASCII letter that lowercases to an ASCII one, such as the Kelvin sign `K` (U+212A), is refused instead of naming another account.
- **Local URLs name an absolute folder.** The parser accepts only `file:///` or `file://localhost/` followed by an absolute folder path, such as `file:///var/lib/atomic/snapshots`, or `file:///C:/atomic/snapshots` on Windows. It refuses forms without `//`, extra slashes before the path (`file:////server/share`), empty or relative paths, remote hosts, and the filesystem root. On Windows, it also refuses folder names that Windows rewrites or reserves: a trailing `.` or space, one of `< > : " | ? *`, or a device name such as `CON` or `NUL`.
- **Errors don't quote the URL.** A parse error states the rule that failed and how to fix it, never the URL or any part of it, so a credential pasted by mistake can't reach logs or notices.

### Per-backend write and deduplication verification

Each backend enforces content integrity on upload, deduplication, and repair while keeping hot-path writes free of `DELETE` calls:

- **HEAD-first deduplication and persistent verified-object memo:** For `data/sha256/<xx>/<hash>` keys, `putIfAbsent` issues a `HEAD` request before uploading so existing valid blobs are not re-uploaded. After full verification (a verified upload commit, a streaming SHA-256 read-back, or a verified `get` or `getToFile` read), backends persist `(storageUrl, key, sha256, size, versionToken)` in `<cacheDir>/verified-memo/` and in a bounded in-memory map. When a subsequent `HEAD` returns a matching version token (ETag on Azure or S3, generation on GCS) and size, deduplication completes in one `HEAD` request and downloads 0 bytes. Metadata-only `touch()` calls rotate the memo token conditionally (`If-Match` on Azure, `x-amz-copy-source-if-match` on S3; GCS preserves `generation` across metadata patches). If the memo is missing or the version token changed after an overwrite, each backend verifies the object before deduplicating:
  - **Azure:** Streams the object through SHA-256 read-back because Azure does not validate `x-ms-blob-content-md5` on `Put Block List`.
  - **S3:** Confirms single-part MD5 ETags or non-KMS multipart composite ETags from source part MD5s without downloading; for opaque ETags on Server-Side Encryption with AWS Key Management Service (SSE-KMS), Dual-layer Server-Side Encryption with KMS (DSSE-KMS), or Server-Side Encryption with Customer-Provided Keys (SSE-C), accepts `x-amz-checksum-sha256` when returned or streams the object through SHA-256 read-back.
  - **GCS:** Verifies server-computed `md5Hash` and `crc32c` from object metadata and falls back to streaming SHA-256 read-back only when neither digest is present.
- **Azure Blob and Azure Data Lake Storage Gen2 (ADLS Gen2):** Multipart uploads stage blocks with fixed-length content-bound IDs (`at-<part8>-<md5hex32>`) and server-validated transactional `Content-MD5`, never calling `getBlockList("uncommitted")` or reusing uncommitted blocks from other writers. If a blob path contains leftover uncommitted blocks with a different block ID length (HTTP 400 `InvalidBlobOrBlock`), `putMultipartVerified` verifies that no committed blob exists yet and falls back to a single-shot `Put Blob` (streaming `{ filePath, size }` up to Azure's 5000 MiB single-put limit), which clears the uncommitted block list without delete permission; above 5000 MiB or for non-replayable streams, it returns `corrupt` with guidance citing the seven-day expiry and delete remedy. `AZURE_STORAGE_CONNECTION_STRING` is accepted only when its `AccountName` matches the URL account, and custom endpoints require `options.azure.endpoint`.
- **Amazon S3 and S3-compatible stores:** Response headers (`x-amz-server-side-encryption` and `x-amz-server-side-encryption-customer-algorithm`) determine whether ETags are opaque for SSE-KMS, DSSE-KMS, or SSE-C buckets even when `options.s3.kmsKeyId` is unset. Single-part uploads send `x-amz-checksum-sha256` alongside `Content-MD5` where supported and fall back when an S3-compatible server rejects checksum headers. Multipart uploads enforce S3's 5 MiB minimum `multipartPartBytes` in `validateSnapshotStorageTuning` and call `ListParts` (`part-number-marker` with `max-parts=1`) only inside the retry path after an ambiguous `UploadPart` failure. Presigned mode (`aws-presigned`) streams `{ filePath, size }` and large `{ stream: AsyncIterable<Uint8Array>, size }` sources without buffering whole payloads in memory, holds back the final byte of non-file streams until EOF and SHA-256 match so mismatched streams never satisfy `Content-Length`, sends `x-amz-checksum-sha256`, and enforces S3's 5 GiB single-put limit.
- **Google Cloud Storage:** Resumable uploads send `Content-Range: bytes */*` status probes (detecting emulators that finalize on `bytes */*`), enforce strict HTTP 308 `Range` parsing (a missing `Range` header means 0 bytes persisted, and a partial `Range` resends the remaining slice of the same chunk), send `x-goog-hash` (`crc32c` and `md5`) on the final chunk, and verify post-finalize size and server digests. GCS uploads remain sequential because the GCS resumable protocol requires strictly ordered byte offsets, and GCS parallel composite uploads require `storage.objects.delete` to clean up temporary component objects (violating the zero-delete least-privilege hot path) while omitting `md5Hash` on composite objects. Adaptive 256 KiB-aligned 8–64 MiB chunks minimize per-chunk round trips (~150–400 MB/s single-stream throughput on Compute Engine), while large GCS `getToFile` downloads run 16-way parallel ranged reads pinned by `generation`.
- **Parallel transfers, adaptive part sizing, and memory backpressure:** Large uploads on Azure (`Put Block`) and S3 (`UploadPart`) and large downloads (`getToFile`) across Azure, S3, and GCS run with bounded concurrency (`tuning.multipartConcurrency`, default 16) and adaptive part or range sizes (8 MiB up to 256 MiB, 16 MiB up to 2 GiB, 32 MiB up to 8 GiB, and 64 MiB above 8 GiB, clamped to each service's part-size and part-count limits). Total concurrent in-flight buffers are capped at 256 MiB (`MAX_PARALLEL_TRANSFER_IN_FLIGHT_BYTES`) so memory remains bounded on multi-gigabyte uploads and downloads. Parallel ranged `getToFile` pins object versions (`If-Match` on Azure and S3; `generation` on GCS), retries failed ranges individually, and verifies the assembled temporary file end-to-end against `expectedSha256` before atomic rename. `CachedSnapshotObjectStore` tracks cached disk usage incrementally in O(1) per write, coalesces eviction scans, and skips `fsync` on disposable cache staging because every read verifies SHA-256 and re-fetches on corruption. `publishSnapshot` runs blob uploads, deduplication, and re-stamps with bounded concurrency (`tuning.objectConcurrency`, default 32).
- **Zero-delete conditional content-addressed repair and response-body retry:** When post-finalize verification or deduplication finds a corrupt `data/sha256/...` object, each backend repairs it via conditional overwrite matching the bad object's ETag or generation (`If-Match`, `ifGenerationMatch`, or atomic local rename) and re-verifies without calling `DELETE`. Non-content-addressed manifest conflicts fail closed with `corrupt`. Every XML, JSON, and streaming response body is read inside the retry and error-mapping scope so mid-body socket drops (including undici `terminated` errors) classify as retryable `unreachable` errors and retry automatically.

## 3. Hot-path least privilege and lock-free garbage collection

A host that sleeps sessions and wakes them on fresh VMs may grant a runner only prefix-scoped read, create, and write permissions (`sp=rcw` on Azure — no `list`, no `delete`, and no container or account calls).

The writer hot path honors those least-privilege boundaries on each cloud backend:

- **Azure:** Performs zero `list`, zero `delete`, and zero `getBlockList` calls on the hot path.
- **S3:** Performs zero `ListParts` calls on healthy multipart uploads; calls best-effort `ListParts` only when resuming after an ambiguous `UploadPart` failure, and best-effort `AbortMultipartUpload` on unrecoverable errors (silently skipped if denied by minimal capture IAM policies).
- **GCS:** Performs zero `list` and zero `delete` calls on the hot path.

Concurrent writer and collector safety relies on four ordered garbage collection safety rules:

1. **Re-stamp on deduplication:** When `putIfAbsent` verifies an existing content-addressed blob (`created: false`), `publishSnapshot` calls `touch` (Azure `PUT ?comp=metadata`, GCS `PATCH` metadata, S3 self-`CopyObject` or multipart `UploadPartCopy` above 5 GiB, or local `utimes`), rotating the backend's precondition token and refreshing its timestamp. If `touch` returns 404, the writer recreates the object.
2. **Precondition token checked on delete:** Collectors delete candidates conditionally using the token observed during candidate scan (`If-Match` on Azure, `ifGenerationMatch` and `ifMetagenerationMatch` on GCS, `If-Match` and `x-amz-if-match-last-modified-time` on S3, and atomic `.trash/` rename with re-stat on local filesystems).
3. **Post-manifest re-stamp against lower-bound stamp time `τ`:** Each blob's stamp time `τ` is anchored to a lower bound (`min(beforeOpStoreNow, object.lastModified)`), never to a post-stamp HTTP `Date` from a stalled response. After the manifest `PUT` returns store clock `m`, any blob with `m - τ >= graceSeconds / 2` is re-stamped before advancing the chain head.
4. **Two-phase mark:** The collector lists `manifests/` and `heads/` (Mark Pass 1), scans `data/sha256/` for unmarked objects with `lastModified <= t_list - graceSeconds`, re-lists `manifests/` and `heads/` (Mark Pass 2) to spare newly referenced keys, and conditionally deletes remaining candidates. Unreadable manifests abort collection without deleting any object.

## 4. Client-side encryption

Server-side encryption (SSE) is enabled by default on every cloud provider. Callers that require zero-knowledge storage can opt in to client-side AES-256-GCM encryption through `EncryptedSnapshotObjectStore`, which wraps `data/sha256/*` and `manifests/*` underneath `CachedSnapshotObjectStore`.

The encryption layer enforces four rules for wire format, key handling, and conflict repair:

- **Wire format:** Each encrypted object uses the fixed 36-byte header `ATENC1\0\0 || iv(12) || authTag(16) || ciphertext`.
- **Additional Authenticated Data (AAD) binding:** AAD binds `${key}\0${sha256FromDataObjectKey(key) ?? ""}` so ciphertext cannot be swapped across keys or content hashes.
- **Key sources:** Keys come from `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`, `snapshots.encryption.keyFile`, or SDK `Uint8Array` bytes, never inline in `settings.json`.
- **Conflict verification and conditional repair:** Because each upload uses a random 96-bit nonce, deduplication checks the encryption-key-scoped verified memo first and otherwise decrypts and verifies plaintext SHA-256. If a content-addressed key holds corrupt ciphertext, the wrapper conditionally overwrites it via `inner.putConditional` (`If-Match` or `ifGenerationMatch`, with zero deletes) and re-verifies after writing.

## 5. Testing matrix

Three test layers verify URL parsing, protocol semantics, emulator conformance, fault recovery, and large-object parallel transfers:

- **Unit tests (`test/unit/snapshot-storage-*.test.ts`):** Cover URL parsing (one percent-decode per segment, canonical URLs that parse back to the same location, refused encoded dot segments and separators, invalid percent-encoding, secret rejection, and errors that never quote the URL), tuning validation (including S3's 5 MiB minimum part size), credential redaction, CRC32C vectors, key confinement, local filesystem storage, incremental O(1) cache tracking and LRU eviction, AES-256-GCM encryption and corrupt-ciphertext repair, jittered retries with `Retry-After`, host credential rotation (`credentials-missing`, `credentials-invalid`, and `credentials-expired`), optional cloud auth package absence and `<agentDir>/npm` discovery, concurrent `publishSnapshot`, and all four garbage collection safety rules including slow-writer stalls and lower-bound `τ` regressions.
- **Conformance suite (`test/integration/snapshot-storage-conformance.test.ts`):** Runs against `file://`, plus Azurite, MinIO, and `fake-gcs-server` in CI (`storage-conformance` in `.github/workflows/test.yml`) with zero cloud SDKs installed, and against any cloud URL supplied via `ATOMIC_SNAPSHOTS_TEST_URL`.
- **Fault and large-transfer tests (`test/integration/snapshot-storage-faults.test.ts`):** Exercise deterministic mock servers and live emulator fault proxies covering HTTP 429 (`Retry-After`), HTTP 503 (`throttled`), mid-upload and mid-response-body TCP socket resets (`terminated`), Azure stale uncommitted blocks, forged `Content-MD5` repair, and `InvalidBlobOrBlock` fallback under `sp=rcw` SAS, S3 SSE-KMS and DSSE-KMS default buckets, retry-only O(1) `ListParts`, bounded-memory presigned file and stream uploads with 1-byte EOF holdback, GCS `bytes */*` status probes and HTTP 308 missing or partial `Range` handling, HEAD-first deduplication with persistent verified memos, Azure connection-string account matching, rotating host credential files, `TenantIsolation`, and full 1 GiB parallel upload and parallel ranged download round-trips on Azurite, MinIO, and `fake-gcs-server`.
