---
title: "Store snapshots in the cloud"
sidebarTitle: "Cloud snapshot storage"
description: "Configure Azure Blob Storage, Amazon S3, S3-compatible stores, Google Cloud Storage, or an explicit local directory for Atomic workspace snapshots."
---

Session storage keeps conversations, snapshot storage keeps workspace snapshots, and snapshot data never goes into session storage.

Workspace snapshots are **off by default** and have no implicit storage location. When you turn snapshots on, you point Atomic at a dedicated **snapshot storage** URL:

- **Azure Blob Storage** (including **ADLS Gen2** accounts with hierarchical namespace)
- **Amazon S3** and **S3-compatible stores** (MinIO, Cloudflare R2, Backblaze B2)
- **Google Cloud Storage**
- An **explicit local directory** (`file://`) for single-machine use

Credentials never go in `settings.json` or in the `snapshots.storage` URL. Atomic signs in through each cloud's standard credential chain, or through a short-lived, prefix-scoped credential file rotated by a host.

<Note>
**Optional cloud identity SDKs.** Host credential files (Azure user-delegation SAS, AWS session/presigned credentials, GCS downscoped tokens) and environment-key credentials work over plain HTTP with **zero extra packages** installed. Ambient cloud identity chains (`DefaultAzureCredential`, AWS profiles/IMDS/SSO, Google ADC) lazy-load optional packages on demand—install the one you use with `atomic install npm:@azure/identity@4.14.1`, `atomic install npm:@aws-sdk/credential-providers@3.1184.0`, or `atomic install npm:google-auth-library@11.3.4`.
</Note>

<Note>
**No silent fallback.** If you turn snapshots on without setting `snapshots.storage`, Atomic reports an error naming how to configure snapshot storage (or how to turn snapshots off) and continues without capturing snapshots. If snapshot storage is unreachable or denies access, Atomic shows the reason and your session continues without a snapshot.
</Note>

## Quick setup by provider

Pick your provider, grant the least-privilege role below, sign in with your cloud's normal identity, and run one command to turn snapshots on.

### Azure Blob Storage and ADLS Gen2

Works with both flat-namespace Azure Blob accounts and ADLS Gen2 (hierarchical namespace) accounts, including accounts that disable shared-key access (`allowSharedKeyAccess: false`).

1. Create a storage account and container through Azure Resource Manager (`container-rm` does not require data-plane roles beforehand), then grant your user or managed identity **Storage Blob Data Contributor** scoped to that container:

```bash
az storage account create \
  --name <account> \
  --resource-group <rg> \
  --location <region> \
  --sku Standard_LRS \
  --allow-shared-key-access false

az storage container-rm create \
  --storage-account <account> \
  --resource-group <rg> \
  --name atomic-snapshots

CONTAINER_SCOPE="/subscriptions/<sub-id>/resourceGroups/<rg>/providers/Microsoft.Storage/storageAccounts/<account>/blobServices/default/containers/atomic-snapshots"

az role assignment create \
  --assignee <user-or-managed-identity-object-id> \
  --role "Storage Blob Data Contributor" \
  --scope "$CONTAINER_SCOPE"
```

2. Sign in (or run on a VM/container with Managed Identity, AKS Workload Identity, or `AZURE_TENANT_ID` / `AZURE_CLIENT_ID` / `AZURE_CLIENT_SECRET`):

```bash
az login
```

<Note>
**Azure Managed Identity behind `HTTPS_PROXY`.** When `HTTPS_PROXY` is set on an Azure VM using Managed Identity, add the Instance Metadata Service endpoint to `NO_PROXY` (`NO_PROXY=169.254.169.254`, plus any private identity endpoint) so Managed Identity token requests bypass the proxy.
</Note>

3. Enable snapshots and verify read/write access:

```bash
# Flat-namespace Blob Storage:
atomic snapshots on --storage az://<account>/atomic-snapshots/team-a
# Or full HTTPS URL:
# atomic snapshots on --storage https://<account>.blob.core.windows.net/atomic-snapshots/team-a

# ADLS Gen2 (hierarchical namespace):
# atomic snapshots on --storage abfss://atomic-snapshots@<account>.dfs.core.windows.net/team-a
# atomic snapshots on --storage https://<account>.dfs.core.windows.net/atomic-snapshots/team-a

atomic snapshots status --check
```

### Amazon S3

1. Create a bucket (server-side encryption SSE-S3 is enabled by default on Amazon S3) and attach the minimal capture/resume IAM policy scoped to your prefix (`atomic-snapshots/*`). `s3:AbortMultipartUpload` and `s3:ListMultipartUploadParts` allow best-effort multipart cleanup on interrupted large uploads (Azure Blob multipart uploads commit staged blocks directly without listing blocks):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AtomicSnapshotsCaptureAndResume",
      "Effect": "Allow",
      "Action": [
        "s3:GetObject",
        "s3:PutObject",
        "s3:AbortMultipartUpload",
        "s3:ListMultipartUploadParts"
      ],
      "Resource": "arn:aws:s3:::<bucket>/atomic-snapshots/*"
    }
  ]
}
```

For an operator identity that runs `atomic snapshots collect`, add `s3:DeleteObject` on the prefix and `s3:ListBucket` restricted to the prefix:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AtomicSnapshotsCollectObjects",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::<bucket>/atomic-snapshots/*"
    },
    {
      "Sid": "AtomicSnapshotsCollectList",
      "Effect": "Allow",
      "Action": ["s3:ListBucket"],
      "Resource": "arn:aws:s3:::<bucket>",
      "Condition": {
        "StringLike": {
          "s3:prefix": ["atomic-snapshots/*"]
        }
      }
    }
  ]
}
```

2. Sign in through the standard AWS credential chain (`aws sso login` / `AWS_PROFILE`, `~/.aws/credentials`, IAM role / IRSA, ECS task role, EC2 IMDSv2, or `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`):

```bash
export AWS_PROFILE=my-profile
export AWS_REGION=us-east-1
```

3. Enable snapshots and check connectivity:

```bash
atomic snapshots on --storage s3://<bucket>/atomic-snapshots
atomic snapshots status --check
```

### S3-compatible stores (MinIO, Cloudflare R2, Backblaze B2)

Use an `s3://<bucket>/<prefix>` URL together with `snapshots.s3` endpoint settings (or `AWS_ENDPOINT_URL_S3`):

<Tabs>
  <Tab title="Cloudflare R2">
    Put the endpoint and `"region": "auto"` in `~/.atomic/agent/settings.json`:

    ```json
    {
      "snapshots": {
        "enabled": true,
        "storage": "s3://<bucket>/atomic-snapshots",
        "s3": {
          "endpoint": "https://<account-id>.r2.cloudflarestorage.com",
          "region": "auto"
        }
      }
    }
    ```

    Export your R2 S3 API token via `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (or a named profile in `~/.aws/credentials`), then run `atomic snapshots status --check`.
  </Tab>
  <Tab title="Backblaze B2">
    Put your bucket's S3-compatible endpoint and region in `~/.atomic/agent/settings.json`:

    ```json
    {
      "snapshots": {
        "enabled": true,
        "storage": "s3://<bucket>/atomic-snapshots",
        "s3": {
          "endpoint": "https://s3.<region>.backblazeb2.com",
          "region": "<region>"
        }
      }
    }
    ```

    Provide your B2 Application Key ID and Application Key via `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (or `~/.aws/credentials`), then run `atomic snapshots status --check`.
  </Tab>
  <Tab title="MinIO">
    Set `"forcePathStyle": true` for MinIO in `~/.atomic/agent/settings.json`:

    ```json
    {
      "snapshots": {
        "enabled": true,
        "storage": "s3://<bucket>/atomic-snapshots",
        "s3": {
          "endpoint": "https://minio.example.com:9000",
          "region": "us-east-1",
          "forcePathStyle": true
        }
      }
    }
    ```

    Export `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, then run `atomic snapshots status --check`.
  </Tab>
</Tabs>

### Google Cloud Storage

1. Create a bucket (Google-managed AES-256 server-side encryption is always on) and grant `roles/storage.objectUser` (or `roles/storage.objectAdmin` for machines that run `atomic snapshots collect`) scoped with an IAM condition to your prefix:

```bash
gcloud storage buckets create gs://<bucket> --location=US --uniform-bucket-level-access

gcloud storage buckets add-iam-policy-binding gs://<bucket> \
  --member="serviceAccount:<sa-email>" \
  --role="roles/storage.objectUser" \
  --condition="expression=resource.name.startsWith('projects/_/buckets/<bucket>/objects/atomic-snapshots/'),title=atomic-snapshots-prefix"
```

2. Sign in with Application Default Credentials (`gcloud auth application-default login`, Workload Identity Federation, an attached GCP service account, or `GOOGLE_APPLICATION_CREDENTIALS`):

```bash
gcloud auth application-default login
```

3. Enable snapshots and check connectivity:

```bash
atomic snapshots on --storage gs://<bucket>/atomic-snapshots
atomic snapshots status --check
```

### Local directory (`file://`)

If you work on one machine and want snapshots stored locally without a cloud account, configure an explicit absolute directory path:

```bash
atomic snapshots on --storage file:///var/lib/atomic/snapshots
atomic snapshots status --check
```

On Windows, use `file:///C:/atomic/snapshots`. Never place a local snapshot directory inside a synced folder or on a slow network share when a cloud object store is available.

## Configuring snapshot storage across every surface

Every surface reads the same settings using one precedence order (highest first):

1. **SDK or RPC** (`createAgentSession({ snapshots })` / `set_snapshots`)
2. **CLI flag** (`--snapshots` / `--no-snapshots`, `--snapshots-storage <url>`, `--snapshots-credential-file <path>`, `--snapshots-chain <id>`)
3. **Environment variable** (`ATOMIC_SNAPSHOTS`, `ATOMIC_SNAPSHOTS_STORAGE`, `ATOMIC_SNAPSHOTS_CREDENTIAL_FILE`, `ATOMIC_SNAPSHOTS_CHAIN`)
4. **Project settings** (`.atomic/settings.json`, only in a trusted project)
5. **Global settings** (`~/.atomic/agent/settings.json`)
6. **Default** (snapshots off, no storage set)

Run `atomic snapshots status` at any time to see the effective values and which layer each came from.

<Tabs>
  <Tab title="settings.json">
    ```json
    {
      "snapshots": {
        "enabled": true,
        "storage": "az://myaccount/atomic-snapshots/team-a"
      }
    }
    ```
  </Tab>
  <Tab title="CLI">
    ```bash
    # Persist globally (add --project for .atomic/settings.json)
    atomic snapshots on --storage az://myaccount/atomic-snapshots/team-a
    atomic snapshots status --check
    atomic snapshots off

    # Override for one run without editing settings.json
    atomic --snapshots --snapshots-storage s3://my-bucket/atomic-snapshots
    atomic --no-snapshots
    ```
  </Tab>
  <Tab title="Environment">
    ```bash
    export ATOMIC_SNAPSHOTS=1
    export ATOMIC_SNAPSHOTS_STORAGE="az://myaccount/atomic-snapshots/team-a"
    ```
  </Tab>
  <Tab title="TypeScript SDK">
    ```typescript
    import { createAgentSession, openSnapshotObjectStore, probeSnapshotStorage } from "@bastani/atomic";

    // Pass snapshot storage when creating a session:
    const { session } = await createAgentSession({
      snapshots: {
        enabled: true,
        storage: "az://myaccount/atomic-snapshots/team-a",
      },
    });

    // Or open the store directly to run health checks or garbage collection:
    const store = await openSnapshotObjectStore({
      url: "az://myaccount/atomic-snapshots/team-a",
      cacheDir: "/tmp/atomic-snapshot-cache",
    });
    const probe = await probeSnapshotStorage(store);
    await store.close();
    ```
  </Tab>
  <Tab title="RPC">
    ```json
    { "id": "1", "type": "set_snapshots", "enabled": true, "storage": "az://myaccount/atomic-snapshots/team-a" }
    { "id": "2", "type": "get_state" }
    ```

    `set_snapshots` is session-scoped by default (reporting `source: "rpc"` without editing `settings.json`); pass `"persist": true` (and optional `"scope": "global" | "project"`) to save it. `get_state` includes `data.snapshots` with `enabled`, `source`, `storage`, `storageType`, `storageSource`, `chain`, `engine`, and non-secret `credential` metadata (`type`, `expiresAt`, `source`). Secrets are never returned. See [RPC protocol](/rpc/protocol#set_snapshots).
  </Tab>
</Tabs>

## A host that issues each machine credentials for its own prefix

A host that sleeps sessions and wakes them on fresh machines should never give a worker VM broad access to the whole bucket or container. Instead, the host issues a short-lived credential scoped strictly to one session or workspace prefix and rotates it before expiry.

### Rotating credential file

Pass the path via `ATOMIC_SNAPSHOTS_CREDENTIAL_FILE` or `--snapshots-credential-file <path>` (never in `settings.json`). The host writes one JSON object atomically (`write`, `fsync`, `rename`) using one of these exact shapes with an ISO-8601 UTC `expiresAt`:

```json
{ "type": "azure-sas", "sas": "sv=2025-01-05&sr=d&sdd=2&sp=rcw&se=2026-12-05T13:00:00Z&sig=...", "expiresAt": "2026-12-05T13:00:00Z" }
```

```json
{ "type": "aws-session", "accessKeyId": "...", "secretAccessKey": "...", "sessionToken": "...", "expiresAt": "2026-12-05T13:00:00Z" }
```

```json
{ "type": "gcs-token", "accessToken": "...", "expiresAt": "2026-12-05T13:00:00Z" }
```

How Atomic handles host credentials:

- **No silent widening.** When a host credential is configured, Atomic disables the machine's ambient cloud credential chain completely.
- **Proactive rotation.** Atomic re-reads the file when within 5 minutes of `expiresAt`. If the cloud returns an expired-credential 401/403, Atomic re-reads once and retries the request once.
- **Immediate withdrawal.** If the host deletes the credential file, Atomic fails immediately with `credentials-missing` and does not retry.
- **Least privilege on the hot path.** Capturing, saving, and waking need only **read, create, and write** on keys under the prefix (for example Azure user-delegation SAS with `sp=rcw`). Atomic never calls `list`, `delete`, container creation, or account APIs on the hot path.
- **Health check for minimal credentials.** `atomic snapshots status --check` writes and reads back a single fixed `.atomic-probe` object under the prefix (no `list`, no `delete`) and reports plainly which permission is missing if it fails.
- **Shared-worktree chains.** Set `snapshots.chain` / `ATOMIC_SNAPSHOTS_CHAIN` / `--snapshots-chain` when multiple sessions share one worktree. Atomic enforces single-writer fencing with conditional writes so two VMs waking the same chain cannot fork it; the loser receives `chain-conflict`.

Hosts embedding the SDK can also pass a `credential: () => Promise<SnapshotCredential>` callback (or push a rotated credential over RPC via `set_snapshots { credential }`).

## Encryption

**Server-side encryption (SSE) is on by default** on every cloud provider:

- **Azure Blob / ADLS Gen2:** AES-256 Storage Service Encryption (optional custom scope via `snapshots.azure.encryptionScope`).
- **Amazon S3:** SSE-S3 AES-256 (optional KMS key via `snapshots.s3.kmsKeyId`).
- **Google Cloud Storage:** Google-managed AES-256 (optional CMEK via `snapshots.gcs.kmsKeyName`).

### Optional client-side encryption

If you want data and manifests encrypted before leaving the machine, opt in to AES-256-GCM client-side encryption:

```bash
# Generate a 256-bit key and save it with owner-only permissions
openssl rand -base64 32 > ~/.atomic/agent/snapshot.key
chmod 600 ~/.atomic/agent/snapshot.key
```

```json
{
  "snapshots": {
    "enabled": true,
    "storage": "s3://my-bucket/atomic-snapshots",
    "encryption": {
      "mode": "aes-256-gcm",
      "keyFile": "/home/alice/.atomic/agent/snapshot.key"
    }
  }
}
```

Or pass the base64/hex 32-byte key in `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`. Client-side encryption is optional rather than mandatory because Atomic already excludes credential files before capture and most teams prefer cloud-managed RBAC and KMS without distributing a separate key across every machine. If you lose the client-side key, existing encrypted snapshots cannot be decrypted.

## Local read-through cache and cleanup

For cloud snapshot storage, Atomic keeps a verified local read-through cache at `~/.atomic/agent/snapshot-cache` (configurable via `snapshots.cacheDir` and `snapshots.cacheMaxBytes`, default `512 MiB`). Objects enter the cache only after a full SHA-256 check, so repeated resumes avoid re-downloading unchanged data.

To remove unreferenced snapshot data from your bucket or container, run garbage collection from a machine or operator identity that has list and delete permission on the prefix:

```bash
# Preview what would be deleted without modifying storage
atomic snapshots collect --dry-run

# Delete unreferenced objects older than the default 1-hour grace period
atomic snapshots collect

# Use a custom grace window (in seconds)
atomic snapshots collect --grace 3600
```

Collector runs mark live data from every manifest and chain head under the prefix, so sharing one bucket across multiple machines never deletes another machine's active snapshots.

<Note>
**Concurrent collection on S3-compatible stores.** Azure Blob, ADLS Gen2, Google Cloud Storage, Amazon S3, and local directories support conditional delete tokens that protect concurrent writers automatically. Some S3-compatible stores (such as MinIO) do not enforce S3's `IfMatchLastModifiedTime` precondition on delete; on those stores, run `atomic snapshots collect` when no writer is active on that prefix (or rely on your host to collect only prefixes with no active VM).
</Note>

## Test locally with an emulator

You can test cloud snapshot storage locally without a cloud account using Azurite, MinIO, or `fake-gcs-server`:

<Tabs>
  <Tab title="Azurite (Azure Blob)">
    ```bash
    docker run -d --name azurite -p 127.0.0.1:10000:10000 \
      mcr.microsoft.com/azure-storage/azurite azurite-blob --blobHost 0.0.0.0 --loose

    export AZURE_STORAGE_CONNECTION_STRING="DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;"
    az storage container create --name atomic-snapshots \
      --connection-string "$AZURE_STORAGE_CONNECTION_STRING"
    atomic snapshots on --storage az://devstoreaccount1/atomic-snapshots/dev
    atomic snapshots status --check
    ```
  </Tab>
  <Tab title="MinIO (S3-compatible)">
    ```bash
    docker run -d --name minio -p 127.0.0.1:9000:9000 \
      -e MINIO_ROOT_USER=minioadmin -e MINIO_ROOT_PASSWORD=minioadmin \
      cgr.dev/chainguard/minio server /data

    export AWS_ACCESS_KEY_ID=minioadmin AWS_SECRET_ACCESS_KEY=minioadmin AWS_REGION=us-east-1
    export AWS_ENDPOINT_URL_S3=http://127.0.0.1:9000
    aws s3 mb s3://atomic-snapshots --endpoint-url "$AWS_ENDPOINT_URL_S3"
    atomic snapshots on --storage s3://atomic-snapshots/dev
    atomic snapshots status --check
    ```
  </Tab>
  <Tab title="fake-gcs-server (GCS)">
    ```bash
    docker run -d --name fake-gcs -p 127.0.0.1:4443:4443 \
      fsouza/fake-gcs-server -scheme http -port 4443 -external-url http://127.0.0.1:4443
    curl -s -X POST "http://127.0.0.1:4443/storage/v1/b?project=local-emulator" \
      -H "content-type: application/json" -d '{"name":"atomic-snapshots"}'

    export STORAGE_EMULATOR_HOST=http://127.0.0.1:4443
    atomic snapshots on --storage gs://atomic-snapshots/dev
    atomic snapshots status --check
    ```
  </Tab>
</Tabs>

## What it costs

Because snapshots store only changed blocks and deduplicate identical content by SHA-256, typical storage usage is modest:

| Workload (approximate) | Typical stored size | Approximate cloud storage cost / month |
| --- | --- | --- |
| Individual developer (10–30 active sessions) | 100 MiB – 2 GiB | Under $0.05 |
| Small team (10 developers, shared bucket) | 5 – 25 GiB | $0.15 – $0.60 |
| Hosted fleet (100 active workspaces with build artifacts) | 100 – 500 GiB | $2 – $12 |

To keep costs low:

- **Put snapshot storage in the same cloud region as your machines.** Same-region transfers between VMs and object storage are free on Azure, AWS, and GCP; cross-region or internet egress adds per-GB transfer charges.
- **Run `atomic snapshots collect` periodically** (for example daily or weekly) to reclaim data from deleted or expired snapshots.
- **Keep the default read-through cache enabled** so repeated restores do not pay repeat read/egress costs.

## Troubleshooting and error reference

Every snapshot storage failure returns a stable error code, says what happened, and tells you how to fix it (with all credentials redacted):

| Error code | Retryable | What happened | How to fix (and what a host should do) |
| --- | --- | --- | --- |
| `no-storage` | No | Snapshots are enabled, but `snapshots.storage` is unset on every surface. | Set `snapshots.storage` to an `az://`, `s3://`, `gs://`, or `file://` URL, or set `snapshots.enabled` to `false`. Hosts: treat as a launch configuration bug. |
| `bad-storage-url` | No | `snapshots.storage` is malformed, uses an unsupported scheme (such as `postgres://` or `sqlite://`), or contains `..` segments. | Use a supported URL format from [Quick setup](#quick-setup-by-provider). |
| `credential-in-config` | No | A secret, SAS query string (`?sig=`), URL password, or credential file path was placed in `settings.json` or `snapshots.storage`. | Remove the secret from `settings.json` / the URL and use your cloud credential chain or `ATOMIC_SNAPSHOTS_CREDENTIAL_FILE`. |
| `credentials-missing` | No | No cloud credentials were found, or the host credential file does not exist (`ENOENT`). | Run `az login` / configure AWS credentials / run `gcloud auth application-default login`. Hosts: missing file means access was withdrawn—stop the session. |
| `credentials-invalid` | No | The host credential file is empty, unreadable, invalid JSON, wrong `type` for the storage URL, or has a non-ISO-8601 `expiresAt`. | Fix the host's credential writer to emit the exact JSON shape atomically. Hosts: log loudly as a host bug. |
| `credentials-expired` | Yes | The host credential remained expired after one re-read and retry. | Rotate the credential file and retry. |
| `access-denied` | No | The cloud returned HTTP 403 for the operation on this prefix. | Grant the least-privilege role shown above (for example Azure **Storage Blob Data Contributor** on the container, S3 prefix IAM policy, or GCS `roles/storage.objectUser`). Run `atomic snapshots status --check` to see whether read or write failed. |
| `throttled` | Yes | The cloud returned HTTP 429 (`SlowDown` / throttling) after automatic jittered retries. | Retry later or lower concurrent snapshot traffic. |
| `unreachable` | Yes | Network error, DNS failure, timeout, proxy refusal, or persistent HTTP 5xx after retries. | Check connectivity, firewall rules, and `HTTPS_PROXY` / `NO_PROXY`. Hosts: keep session running and retry save at next idle. |
| `chain-conflict` | No | Another machine already advanced this snapshot chain's generation. | Reload the chain head before saving again. Hosts: on wake, map to session-held retry; on save, stop the stale copy. |
| `corrupt` | No | A downloaded object, uploaded payload, or client-side decryption check failed SHA-256 or AES-GCM verification. | Check storage integrity and (if using client-side encryption) verify the encryption key matches. |
| `invalid-key` | No | An object key contained `..`, a leading `/`, a backslash, a NUL byte, or a symlink escaping local storage. | Keys must stay strictly within the configured prefix. |
| `not-found` | No | The bucket, container, or object does not exist. | Create the container or bucket named in `snapshots.storage` before enabling snapshots. |
| `precondition-failed` | No | A conditional write or delete saw a concurrent modification (`HTTP 412`). | Handled internally by dedup and garbage collection; retry if invoked directly via SDK. |
| `aborted` | No | The operation was canceled via `AbortSignal`. | Retry when ready. |

## Related pages

- [Worktree snapshots](/worktree-snapshots) — overview of workspace snapshots, platforms, and resume behavior
- [Session storage](/storage) — configure SQLite, JSONL, or PostgreSQL for conversation history
- [Settings](/settings#snapshots) — full `snapshots.*` reference
- [Environment variables](/environment-variables) — `ATOMIC_SNAPSHOTS*` and cloud credential variables
- [CLI reference](/reference/cli) — `--snapshots*` flags and `atomic snapshots` commands
