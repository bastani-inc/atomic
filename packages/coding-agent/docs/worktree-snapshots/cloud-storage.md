---
title: "Store snapshots in the cloud"
sidebarTitle: "Cloud snapshot storage"
description: "Configure Azure Blob Storage, Amazon S3, S3-compatible stores, Google Cloud Storage, or a local directory for Atomic worktree snapshots."
---

Use this guide if you are a developer or a host operator who configures external storage for Atomic worktree snapshots. After you read this page, you can do these tasks:

- Configure snapshot storage on a supported provider.
- Optionally, keep shared read-only prepared bases separate from the snapshots of each session.
- Rotate short-lived host credentials.
- Configure encryption.
- Find the cause of storage errors.

This page tells you how to configure snapshot storage and how to troubleshoot it. For how disk-image snapshots work, platform support, and rollback or fork workflows, see [Save and restore worktree snapshots](/worktree-snapshots). For session conversation databases (SQLite, JSONL, or PostgreSQL), see [Storage](/storage).

## How snapshot storage separates from session storage

Session storage (SQLite or PostgreSQL) stores your conversations and a small pointer to each snapshot. Snapshot storage (`snapshots.storage`) stores prepared repository bases, chunked diffs, manifests, and chain heads. Snapshot data never goes into SQLite or PostgreSQL.

Worktree snapshots are off by default on new installs and after an upgrade from Atomic 0.10.x. There is no implicit storage location. Snapshots are effectively on only when both of these conditions are true:

- You request snapshots on in `settings.json`, a CLI flag, an environment variable, the SDK, or RPC.
- You configure a valid, supported snapshot storage URL with resolvable credentials.

If you request snapshots without valid storage, Atomic does these actions:

- It writes no snapshot data to any location. It has no local fallback, it writes no temporary blobs, and it writes nothing to the session database.
- It shows one plain message. The message tells you how to configure storage on your surface, or how to turn snapshots off.
- It continues the session normally.

Configured storage can become unavailable, or refuse access, during a save. Then Atomic skips that save and shows one message. It never uses local storage as a fallback. It tries again on the next save.

The supported snapshot storage locations are these standard stores:

- **Azure Blob Storage**, including Azure Data Lake Storage Gen2 (ADLS Gen2) accounts with a hierarchical namespace.
- **Amazon S3** and S3-compatible stores (MinIO, Cloudflare R2, and Backblaze B2).
- **Google Cloud Storage**.
- An **explicit local directory** (`file://`) for single-machine use.

Never put credentials in `settings.json`, or in `snapshots.storage` or `snapshots.baseStorage` URLs. Atomic authenticates through the standard credential chain of each cloud, or through a short-lived credential file for one prefix that a host rotates.

<Note>
Two kinds of credentials work over plain HTTP with no extra packages:

- Credential files that a host rotates: Azure user-delegation Shared Access Signature (SAS), AWS session or presigned credentials, and Google Cloud downscoped tokens.
- Credentials from environment keys.

Ambient cloud sign-in chains install one optional package in the steps that follow.
</Note>

## Before you begin

Before you configure a provider, make sure that you have these items:

- Atomic 0.11.0 or later on each machine that saves or restores snapshots.
- Permission to create a bucket, container, or local directory, and to assign a least-privilege role or policy.
- Your cloud CLI (`az`, `aws`, or `gcloud`), if you plan to use the ambient credential chain of the cloud.
- To [test locally with an emulator](#test-locally-with-an-emulator): Docker. You also need the Azure CLI for Azurite, or the AWS CLI for MinIO, to create the container or bucket.

## Configure a storage provider {#quick-setup-by-provider}

For each provider, do these steps: give the least-privilege role or policy, sign in with your cloud identity, and turn snapshots on.

### Configure Azure Blob Storage and ADLS Gen2

Atomic works with flat-namespace Azure Blob accounts and ADLS Gen2 accounts. This includes accounts with shared-key access disabled (`--allow-shared-key-access false`).

1. Get your subscription ID, and the Microsoft Entra object ID for your user or the managed identity of your VM:

   ```bash
   SUBSCRIPTION_ID="$(az account show --query id -o tsv)"
   # For your signed-in user:
   ASSIGNEE_OBJECT_ID="$(az ad signed-in-user show --query id -o tsv)"
   # Or, for a VM's system-assigned managed identity:
   # ASSIGNEE_OBJECT_ID="$(az vm show -g RESOURCE_GROUP -n VM_NAME \
   #   --query identity.principalId -o tsv)"
   ```

   Replace `RESOURCE_GROUP` with your Azure resource group name. If you assign the managed identity of a VM, replace `VM_NAME` with your Azure VM name.

2. Create the storage account with shared-key access disabled:

   ```bash
   az storage account create \
     --name ACCOUNT_NAME \
     --resource-group RESOURCE_GROUP \
     --location REGION \
     --sku Standard_LRS \
     --allow-shared-key-access false
   ```

   Replace these values:

   - `ACCOUNT_NAME`: a globally unique storage account name, with 3–24 lowercase letters and digits.
   - `RESOURCE_GROUP`: your resource group name.
   - `REGION`: an Azure region near your machines, such as `eastus2`.

   Optional: If the policy of your organization needs a storage firewall, do these steps:

   1. Add `--default-action Deny` to `az storage account create`.
   2. Allow the IP address of your machine, or your VM subnet, with `az storage account network-rule add --account-name ACCOUNT_NAME --resource-group RESOURCE_GROUP --ip-address CLIENT_IP`. Replace `CLIENT_IP` with your outbound IP address, or use `--subnet SUBNET_ID`.

3. Create the `atomic-snapshots` container through Azure Resource Manager. `container-rm` does not need data-plane roles before you run it:

   ```bash
   az storage container-rm create \
     --storage-account ACCOUNT_NAME \
     --resource-group RESOURCE_GROUP \
     --name atomic-snapshots
   ```

4. Give **Storage Blob Data Contributor** with the scope of that container:

   ```bash
   STORAGE_ACCOUNT_SCOPE="/subscriptions/${SUBSCRIPTION_ID}"
   STORAGE_ACCOUNT_SCOPE+="/resourceGroups/RESOURCE_GROUP"
   STORAGE_ACCOUNT_SCOPE+="/providers/Microsoft.Storage/storageAccounts/ACCOUNT_NAME"
   CONTAINER_SCOPE="${STORAGE_ACCOUNT_SCOPE}/blobServices/default/containers/atomic-snapshots"

   az role assignment create \
     --assignee "$ASSIGNEE_OBJECT_ID" \
     --role "Storage Blob Data Contributor" \
     --scope "$CONTAINER_SCOPE"
   ```

5. Install Azure sign-in support. You do not need it when you use a SAS credential file that a host rotates:

   ```bash
   atomic install npm:@azure/identity@4.14.1
   ```

6. Optional: Sign in with your Azure account. Do this step if your VM or container does not use one of these: Managed Identity, AKS Workload Identity, or `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and `AZURE_CLIENT_SECRET`:

   ```bash
   az login
   ```

   `HTTPS_PROXY` can be set on an Azure VM that uses Managed Identity. Then add the Instance Metadata Service address to `NO_PROXY` (`NO_PROXY=169.254.169.254`, and any private identity endpoint). As a result, Managed Identity token requests do not use the proxy.

7. Turn snapshots on, and verify the read and write access:

   ```bash
   # Flat-namespace Blob Storage:
   atomic snapshots on --storage az://ACCOUNT_NAME/atomic-snapshots/team-a
   # Alternative HTTPS URL:
   # atomic snapshots on \
   #   --storage https://ACCOUNT_NAME.blob.core.windows.net/atomic-snapshots/team-a

   # ADLS Gen2 (hierarchical namespace):
   # atomic snapshots on \
   #   --storage abfss://atomic-snapshots@ACCOUNT_NAME.dfs.core.windows.net/team-a
   # atomic snapshots on \
   #   --storage https://ACCOUNT_NAME.dfs.core.windows.net/atomic-snapshots/team-a

   atomic snapshots status --check
   ```

   Make sure that `atomic snapshots status --check` shows `Check: ok` and exits with `0`.

### Configure Amazon S3

By default, Amazon S3 uses AES-256 server-side encryption (SSE-S3) for all buckets.

1. Create a bucket. Attach this minimal Identity and Access Management (IAM) policy, with the scope of your prefix (`atomic-snapshots/*`). With `s3:AbortMultipartUpload` and `s3:ListMultipartUploadParts`, Atomic can remove interrupted multipart uploads:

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
         "Resource": "arn:aws:s3:::BUCKET_NAME/atomic-snapshots/*"
       }
     ]
   }
   ```

   Replace `BUCKET_NAME` with your S3 bucket name.

   Optional: For an operator identity that runs `atomic snapshots cleanup`, attach a policy that adds `s3:DeleteObject` on the prefix, and `s3:ListBucket` limited to the prefix:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "AtomicSnapshotsCollectObjects",
         "Effect": "Allow",
         "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
         "Resource": "arn:aws:s3:::BUCKET_NAME/atomic-snapshots/*"
       },
       {
         "Sid": "AtomicSnapshotsCollectList",
         "Effect": "Allow",
         "Action": ["s3:ListBucket"],
         "Resource": "arn:aws:s3:::BUCKET_NAME",
         "Condition": {
           "StringLike": {
             "s3:prefix": ["atomic-snapshots/*"]
           }
         }
       }
     ]
   }
   ```

2. Install AWS sign-in support. You do not need it when you use a credential file that a host rotates, or `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` directly:

   ```bash
   atomic install npm:@aws-sdk/credential-providers@3.1184.0
   ```

3. Optional: Select your AWS profile and region, or sign in with `aws sso login`. Do this step if you do not use an attached IAM role, IRSA, an ECS task role, or EC2 IMDSv2:

   ```bash
   export AWS_PROFILE=PROFILE_NAME
   export AWS_REGION=AWS_REGION_CODE
   ```

   Replace `PROFILE_NAME` with your AWS CLI profile name. Replace `AWS_REGION_CODE` with the region of your bucket, such as `us-east-1`.

4. Turn snapshots on, and verify the connection:

   ```bash
   atomic snapshots on --storage s3://BUCKET_NAME/atomic-snapshots
   atomic snapshots status --check
   ```

   Make sure that `atomic snapshots status --check` shows `Check: ok` and exits with `0`.

### Configure S3-compatible stores

Use an `s3://BUCKET_NAME/PREFIX` URL with `snapshots.s3` endpoint settings in `~/.atomic/agent/settings.json`, or with `AWS_ENDPOINT_URL_S3`.

<Tabs>
  <Tab title="Cloudflare R2">
    1. Set the endpoint and `"region": "auto"` in `~/.atomic/agent/settings.json`:

       ```json
       {
         "snapshots": {
           "on": true,
           "storage": "s3://BUCKET_NAME/atomic-snapshots",
           "s3": {
             "endpoint": "https://ACCOUNT_ID.r2.cloudflarestorage.com",
             "region": "auto"
           }
         }
       }
       ```

       Replace `BUCKET_NAME` with your R2 bucket name, and `ACCOUNT_ID` with your Cloudflare account ID.

    2. Export your R2 S3 API token with `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, or configure a named profile in `~/.aws/credentials`. Then verify the access:

       ```bash
       atomic snapshots status --check
       ```
  </Tab>
  <Tab title="Backblaze B2">
    1. Set the S3-compatible endpoint and region of your bucket in `~/.atomic/agent/settings.json`:

       ```json
       {
         "snapshots": {
           "on": true,
           "storage": "s3://BUCKET_NAME/atomic-snapshots",
           "s3": {
             "endpoint": "https://s3.B2_REGION.backblazeb2.com",
             "region": "B2_REGION"
           }
         }
       }
       ```

       Replace `BUCKET_NAME` with your B2 bucket name, and `B2_REGION` with your bucket region, such as `us-west-004`.

    2. Put your B2 Application Key ID and Application Key in `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, or in `~/.aws/credentials`. Then verify the access:

       ```bash
       atomic snapshots status --check
       ```
  </Tab>
  <Tab title="MinIO">
    MinIO does not publish community binaries now. Its downloads answer `410 Gone`. To run a MinIO server yourself, use its container image, as [Test locally with an emulator](#test-locally-with-an-emulator) shows.

    1. Set `"forcePathStyle": true` for MinIO in `~/.atomic/agent/settings.json`:

       ```json
       {
         "snapshots": {
           "on": true,
           "storage": "s3://BUCKET_NAME/atomic-snapshots",
           "s3": {
             "endpoint": "https://MINIO_HOST:9000",
             "region": "us-east-1",
             "forcePathStyle": true
           }
         }
       }
       ```

       Replace `BUCKET_NAME` with your MinIO bucket name, and `MINIO_HOST` with the hostname of your MinIO server.

    2. Export `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. Then verify the access:

       ```bash
       atomic snapshots status --check
       ```
  </Tab>
</Tabs>

### Configure Google Cloud Storage

By default, Google Cloud Storage uses Google-managed AES-256 server-side encryption on all buckets.

1. Create the bucket with uniform bucket-level access:

   ```bash
   gcloud storage buckets create gs://BUCKET_NAME \
     --location=US \
     --uniform-bucket-level-access
   ```

   Replace `BUCKET_NAME` with your Google Cloud Storage bucket name.

2. Give `roles/storage.objectUser`, with an IAM condition that limits it to your prefix. For machines that run `atomic snapshots cleanup`, give `roles/storage.objectAdmin`:

   ```bash
   PREFIX_EXPR="resource.name.startsWith("
   PREFIX_EXPR+="'projects/_/buckets/BUCKET_NAME/objects/atomic-snapshots/')"
   gcloud storage buckets add-iam-policy-binding gs://BUCKET_NAME \
     --member="serviceAccount:SERVICE_ACCOUNT_EMAIL" \
     --role="roles/storage.objectUser" \
     --condition="expression=${PREFIX_EXPR},title=atomic-snapshots-prefix"
   ```

   Replace `SERVICE_ACCOUNT_EMAIL` with the service account email address.

3. Install Google Cloud sign-in support. You do not need it when you use a downscoped token file that a host rotates:

   ```bash
   atomic install npm:google-auth-library@11.3.4
   ```

4. Optional: Sign in with Application Default Credentials (ADC). Do this step if you do not use Workload Identity Federation, an attached service account, or `GOOGLE_APPLICATION_CREDENTIALS`:

   ```bash
   gcloud auth application-default login
   ```

5. Turn snapshots on, and verify the connection:

   ```bash
   atomic snapshots on --storage gs://BUCKET_NAME/atomic-snapshots
   atomic snapshots status --check
   ```

   Make sure that `atomic snapshots status --check` shows `Check: ok` and exits with `0`.

### Configure a local directory (`file://`)

You can work on one machine, with local snapshot storage and no cloud account. Then configure an explicit absolute directory path that your user can write:

```bash
atomic snapshots on --storage "file://$HOME/atomic-snapshots"
atomic snapshots status --check
```

On Windows, use `file:///C:/Users/USERNAME/atomic-snapshots`. Replace `USERNAME` with your Windows user name.

- When an object store is available, do not put a local snapshot directory in a cloud-synced folder or on a slow network share.
- Snapshot storage can be on a network share, such as an NFS or SMB mount that you use through `file://`.
- Only `snapshots.imageDir` must be on a local disk. This folder holds the active worktree images and their markers.

## Configure snapshot storage across every surface

All surfaces read the same settings, with one precedence order. The highest precedence is first:

1. **RPC** (`set_snapshots`)
2. **SDK** (`createAgentSession({ snapshots })`)
3. **CLI flag**: `--snapshots` or `--no-snapshots` on an `atomic` run. On an `atomic snapshots` command, also `--storage URL`, `--base-storage URL`, `--credential-file PATH`, `--base-credential-file PATH`, and `--chain CHAIN_ID`.
4. **Environment variable** (`ATOMIC_SNAPSHOTS`, `ATOMIC_SNAPSHOTS_STORAGE`, `ATOMIC_SNAPSHOTS_BASE_STORAGE`, `ATOMIC_SNAPSHOTS_CREDENTIAL_FILE`, `ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE`, `ATOMIC_SNAPSHOTS_CHAIN`)
5. **Project settings** (`.atomic/settings.json`, only in a trusted project)
6. **Global settings** (`~/.atomic/agent/settings.json`)
7. **Default** (snapshots off, no storage set)

To see the requested state, the effective state (`on` or `off`), and the configuration layer that set each value, run `atomic snapshots status` at any time. In the following examples, replace `ACCOUNT_NAME` with your Azure storage account name, and `BUCKET_NAME` with your S3 bucket name.

<Tabs>
  <Tab title="settings.json">
    Add `snapshots.on` and `snapshots.storage` to `~/.atomic/agent/settings.json`, or to `.atomic/settings.json` in a trusted project:

    ```json
    {
      "snapshots": {
        "on": true,
        "storage": "az://ACCOUNT_NAME/atomic-snapshots/team-a"
      }
    }
    ```
  </Tab>
  <Tab title="CLI">
    Save snapshot settings, or override them for one run:

    ```bash
    # Persist globally (add --project for .atomic/settings.json)
    atomic snapshots on --storage az://ACCOUNT_NAME/atomic-snapshots/team-a
    atomic snapshots status --check
    atomic snapshots off

    # Override for one run without editing settings.json
    ATOMIC_SNAPSHOTS_STORAGE=s3://BUCKET_NAME/atomic-snapshots atomic --snapshots
    atomic --no-snapshots
    ```
  </Tab>
  <Tab title="Environment">
    Export the snapshot variables before you start Atomic:

    ```bash
    export ATOMIC_SNAPSHOTS=1
    export ATOMIC_SNAPSHOTS_STORAGE="az://ACCOUNT_NAME/atomic-snapshots/team-a"
    ```
  </Tab>
  <Tab title="TypeScript SDK">
    Give `snapshots` to `createAgentSession`, or examine the effective snapshot status directly with `snapshotStatus`:

    ```typescript
    import { createAgentSession, snapshotStatus } from "@bastani/atomic";

    const { session, snapshotRestore } = await createAgentSession({
      snapshots: {
        on: true,
        storage: "az://ACCOUNT_NAME/atomic-snapshots/team-a",
      },
    });

    const status = await snapshotStatus({
      cwd: "/work/repo",
      snapshots: {
        on: true,
        storage: "az://ACCOUNT_NAME/atomic-snapshots/team-a",
      },
    });
    ```

    Atomic loads the cloud sign-in package (`@azure/identity`, `@aws-sdk/credential-providers`, or `google-auth-library`) from the `node_modules` of your program, if you installed it there. If not, it loads the package from `AGENT_DIR/npm`, where `atomic install` installs it. `AGENT_DIR` is the `agentDir` option that you give to `createAgentSession` or to a snapshot function. Without that option, Atomic uses `ATOMIC_CODING_AGENT_DIR`, then `~/.atomic/agent`.
  </Tab>
  <Tab title="RPC">
    Send `set_snapshots`, and examine the effective state with `get_state`:

    ```json
    {
      "id": "1",
      "type": "set_snapshots",
      "on": true,
      "storage": "az://ACCOUNT_NAME/atomic-snapshots/team-a"
    }
    { "id": "2", "type": "get_state" }
    ```

    - By default, `set_snapshots` applies to the session only. It reports `source: "rpc"`, and does not edit `settings.json`. To save it, add `"persist": true`, and optionally `"scope": "global"` or `"project"`.
    - When snapshots are active after the call, `set_snapshots` also runs a storage write and read check, for a maximum of 15 seconds. It returns `check` (`{ ok, code?, message, latencyMs? }`) and `lastCheck`. A failed check does not change `active`.
    - `get_state` includes `data.snapshots` with these fields:
      - `on`: the requested state.
      - `active`: the effective state. It is `true` only when `on` is `true` and valid storage is configured.
      - `source`, `storage`, `storageType`, `storageSource`, and `chain`.
      - `credential`: metadata that is not secret (`type`, `expiresAt`, `source`).
      - `lastCheck`: `{ ok, code?, message, at }`, the last storage check or save of the session.
      - `configError`: present when the configuration is not correct.
    - Atomic never returns secrets. See [RPC protocol](/rpc/protocol#set_snapshots).
  </Tab>
</Tabs>

## Isolate settings and issue per-prefix credentials on a host

A host can put sessions to sleep and wake them on new machines. Such a host must not give a worker VM wide access to a full bucket or container. It also must not let untrusted files in a workspace change the snapshot storage.

### Restrict configuration sources

Set `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags` on processes that the host starts. Then Atomic fully ignores the project `.atomic/settings.json` and the user `~/.atomic/agent/settings.json`. It reads only environment variables and CLI flags.

- The value is a comma-separated list of these tokens: `env`, `flags` (or `cli`), `sdk`, `rpc`, `project`, and `user` (or `global`).
- With `env,flags`, `atomic snapshots on`, `off`, and `storage` change no `settings.json` file. They exit with `1`, and show the `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` value that adds the file.
- Give settings to processes that the host starts as environment variables or flags.

### Share read-only prepared bases separately (`snapshots.baseStorage`)

Sessions for the same repository and OS share prepared repository bases. The diffs of each session belong to one tenant or workspace prefix. To prevent copies of prepared bases in the prefix of each session, configure a separate read-only base store:

- **URL:** `snapshots.baseStorage`, `ATOMIC_SNAPSHOTS_BASE_STORAGE`, `--base-storage URL` on an `atomic snapshots` command, or the SDK `snapshots.baseStorage`.
- **Optional separate credential (host only, not allowed in `settings.json`):** `ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE`, `--base-credential-file PATH` on an `atomic snapshots` command, or the SDK `snapshots.baseCredentialFile` or `snapshots.baseCredential`.

When `snapshots.baseStorage` is set, Atomic downloads and verifies prepared bases from `baseStorage`. It writes session chunks, manifests, and chain heads to `snapshots.storage`. With client-side encryption enabled (`snapshots.encryption.mode: "aes-256-gcm"`), Atomic reads `snapshots.baseStorage` with the same encryption key as the snapshots. Prepare its bases with that key, because sessions with different keys cannot share one base store. See [What stays visible with client-side encryption](#what-stays-visible-with-client-side-encryption).

### Trust model for storage write access

As in other object-store snapshot tools, such as restic and kopia, snapshot storage has no separate trusted monotonic counter. A person with write access to a snapshot storage location has full control of its snapshots. For example, that person can write a different chain head, and roll a new machine back to an earlier generation.

- A machine that already saved on that chain finds the divergence. It refuses its next save with `head-advanced`.
- A new machine with no local history trusts the head in the prefix. The exception is when an external coordinator pins the expected generation, or verifies signed expectations through `--expect` and `snapshots.mountHelper`.

Obey these access boundaries:

- Give write access only to the machines that save snapshots to that prefix.
- Limit the write credential of each machine to its own tenant or workspace prefix.
- Use read-only credentials for shared prepared-base stores (`snapshots.baseStorage`).

### What stays visible with client-side encryption

When `snapshots.encryption.mode` is `"aes-256-gcm"`, Atomic encrypts snapshot data chunks, manifests, and prepared base descriptors (`bases/BASE_ID.json`) before the upload. It refuses plaintext base descriptors, with no fallback. It also stores each data chunk with a name that it calculates from the key (`data/keyed/...`). As a result, the name of an object does not show the content that it holds.

Chain heads (`heads/CHAIN_ID.json`) stay plaintext. As a result, cloud conditional compare-and-swap fencing works directly, without a separate coordinator. Other encrypted object-store snapshot tools, such as restic and kopia, document the same limit. A person who can read the storage location can still see these items:

- **Head metadata:** For each chain head, the `generation` and the opaque `writerId`, with no hostname or username. Also the snapshot and manifest IDs, SHA-256 hashes, the base fingerprint, and timestamps.
- **Object keys:** Prefix paths and object names in `bases/`, `data/keyed/...`, `manifests/`, `heads/`, and `locks/`. The names of data chunks come from the key, so they do not show the SHA-256 hashes of the chunks.
- **Object sizes and timestamps:** The byte lengths and the last-modified times of stored objects.
- **Chain and generation structure:** The chains that exist, the number of generations in each chain, and the times of the saves.

Client-side encryption applies only to the objects in snapshot storage. It does not apply to these local items:

- The local mounted worktree.
- Active disk images (`snapshots.imageDir`).
- Cached prepared base images (`snapshots.baseCacheDir`).
- The local read-through object cache (`snapshots.cacheDir`), which stores plaintext verified objects.

Protect the local storage of the machine with full-disk encryption and OS permissions. To disable the local object cache, set `snapshots.cacheMaxBytes` to `0`.

Atomic reads a separate base store (`snapshots.baseStorage`) with the client-side encryption key of the snapshots, unless you give the base store its own key. To give it its own key, use the SDK `baseEncryption`, or the host flag `--base-encryption-key-file`. There is no equivalent in the settings file. With its own key, one base store can serve sessions that have different storage keys.

- Atomic refuses a base that was prepared without client-side encryption, and never reads it as plaintext. The message tells you to prepare it again with `atomic snapshots base create`, or to use a base store prepared with that key.
- Atomic refuses a base that was prepared with a different key, with `invalid-setting`. See [Encryption that cannot be applied stops the save or restore](#encryption-that-cant-be-applied-stops-the-save-or-restore).

### Rotate prefix-scoped credential files

Give the credential file path with `ATOMIC_SNAPSHOTS_CREDENTIAL_FILE`, or with `--credential-file PATH` on an `atomic snapshots` command. Never put it in `settings.json`. The host writes one JSON object atomically (`write`, `fsync`, `rename`), with an ISO-8601 UTC `expiresAt`.

Azure SAS credential file:

```json
{
  "type": "azure-sas",
  "sas": "sv=2025-01-05&sr=d&sdd=2&sp=rcw&se=2026-12-05T13:00:00Z&sig=SIGNATURE",
  "expiresAt": "2026-12-05T13:00:00Z"
}
```

AWS session credential file:

```json
{
  "type": "aws-session",
  "accessKeyId": "ACCESS_KEY_ID",
  "secretAccessKey": "SECRET_ACCESS_KEY",
  "sessionToken": "SESSION_TOKEN",
  "expiresAt": "2026-12-05T13:00:00Z"
}
```

Google Cloud downscoped OAuth token file:

```json
{
  "type": "gcs-token",
  "accessToken": "OAUTH_ACCESS_TOKEN",
  "expiresAt": "2026-12-05T13:00:00Z"
}
```

Replace `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `SESSION_TOKEN`, `SIGNATURE`, and `OAUTH_ACCESS_TOKEN` with the short-lived values for one prefix that your host issues.

Atomic uses these rules for credentials that a host supplies:

- **No silent increase of access:** When a host credential is configured, Atomic fully disables the ambient cloud credential chain of the machine. Isolation between tenants comes from the prefix scope of the cloud credential.
- **Proactive rotation:** Atomic reads the file again when `expiresAt` is less than five minutes away. If the cloud returns `401` or `403` for an expired credential, Atomic reads the file again one time, and tries the request again one time.
- **Immediate withdrawal:** If the host deletes the credential file, Atomic fails immediately with `credentials-missing`, and does not try again.
- **Least privilege on the hot path:** Saves and restores need only read, create, and write on keys in the prefix, for example an Azure user-delegation SAS with `sp=rcw`. On the hot path, Atomic never calls `list`, `delete`, container creation, or account APIs.
- **Minimal health check:** `atomic snapshots status --check` writes one fixed `.atomic-probe` object in the prefix, and reads it back. It does no `list` and no `delete`. If it fails, it reports the missing permission.
- **Shared-worktree chains:** When many sessions share one workspace, set `snapshots.chain`, `ATOMIC_SNAPSHOTS_CHAIN`, or `--chain` on an `atomic snapshots` command. Atomic applies single-writer fencing with conditional writes. As a result, two VMs that wake the same chain cannot overwrite the saves of the other VM. The second writer gets `chain-conflict`.

Hosts that embed the SDK can also give a `credential: () => Promise<SnapshotCredential>` callback, and `baseCredential` for `baseStorage`. They can also send a rotated credential over RPC with `set_snapshots`.

## Configure encryption

Server-side encryption (SSE) is on by default on all cloud providers:

- **Azure Blob and ADLS Gen2:** AES-256 Storage Service Encryption. An optional custom scope is available with `snapshots.azure.encryptionScope`.
- **Amazon S3:** SSE-S3 AES-256. An optional Key Management Service (KMS) key is available with `snapshots.s3.kmsKeyId`.
- **Google Cloud Storage:** Google-managed AES-256. An optional Customer-Managed Encryption Key (CMEK) is available with `snapshots.gcs.kmsKeyName`.

### Opt in to client-side encryption

To encrypt snapshot data chunks, manifests, and prepared base descriptors (`bases/BASE_ID.json`) before they leave the machine, opt in to AES-256-GCM client-side encryption. When it is enabled, Atomic refuses plaintext base descriptors, with no fallback. Chain heads stay plaintext. See [What stays visible with client-side encryption](#what-stays-visible-with-client-side-encryption).

1. Make a 256-bit key, and save it with permissions for the owner only.
   - On Linux and macOS, Atomic reads the key file only when it is a regular file that you own with mode `0600`. It must not be a link.
   - Atomic checks the mode and the owner, not ACLs. On macOS, an ACL can still let other users read a `0600` file. Use `ls -le` to make sure that the file has no ACLs. Remove ACLs with `chmod -N`:

   ```bash
   mkdir -p ~/.atomic/agent
   openssl rand -base64 32 > ~/.atomic/agent/snapshot.key
   chmod 600 ~/.atomic/agent/snapshot.key
   ```

2. Set the key file in `snapshots.encryption` in `~/.atomic/agent/settings.json`. You can also give the base64 or hex 32-byte key in `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`:

   ```json
   {
     "snapshots": {
       "on": true,
       "storage": "s3://BUCKET_NAME/atomic-snapshots",
       "encryption": {
         "mode": "aes-256-gcm",
         "keyFile": "/home/USERNAME/.atomic/agent/snapshot.key"
       }
     }
   }
   ```

   Replace `BUCKET_NAME` with your bucket name, and `USERNAME` with your local username. `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY` alone turns client-side encryption on (`aes-256-gcm`), also with no `snapshots.encryption` setting.

Hosts that embed the SDK give the 32 bytes of the key directly, instead of a file:

```ts
import { createAgentSession } from "@bastani/atomic";

const { session } = await createAgentSession({
  cwd: "/home/USERNAME/work/REPO_NAME",
  snapshots: {
    on: true,
    storage: "s3://BUCKET_NAME/atomic-snapshots",
    encryption: { mode: "aes-256-gcm", key: KEY_BYTES },
  },
});
```

Replace the following:

- `USERNAME`: your local username.
- `REPO_NAME`: your worktree folder name.
- `BUCKET_NAME`: your S3 bucket name.
- `KEY_BYTES`: a `Uint8Array` that holds the 32-byte key from your secret manager.

RPC clients cannot send an encryption key. `set_snapshots` refuses an `encryption` field. It does not ignore it. Before the session starts, configure encryption with `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`, `snapshots.encryption` in `settings.json`, or the SDK.

#### Encryption that cannot be applied stops the save or restore {#encryption-that-cant-be-applied-stops-the-save-or-restore}

When you request client-side encryption and Atomic cannot apply it, Atomic stores nothing. It reports `invalid-setting`, and names the setting. It never uses unencrypted storage as a fallback. Each of these conditions stops the save before Atomic mounts or writes anything:

- `snapshots.encryption.mode` is missing, or it is not `"aes-256-gcm"` or `"sse"`.
- `"aes-256-gcm"` is set, with no key from the SDK, `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`, or `snapshots.encryption.keyFile`.
- The key does not decode to exactly 32 bytes, or Atomic cannot read the key file. Use the key that encrypted the storage. With a key file, put the key in the file, and give only the path of the file.
- On Linux and macOS, the key file is a symbolic link or not a regular file. Or its mode is not `0600`, or a different user owns it. The message names the file and the `chmod` or `chown` command that corrects it.
- A key is set while the mode is `"sse"`. Atomic does not use the key in this mode.
- A key file from the SDK (`encryption.keyFile`) or from a host flag (`--encryption-key-file`, `--base-encryption-key-file`) is set together with `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`. Give keys in one way only.
- The own key of the base store (`--base-encryption-key-file`, or the SDK `baseEncryption`) is set, and the base store is the storage itself. The objects of one store are under one key. This also applies in these cases:
  - The two URLs are different spellings of the same store.
  - Two `file://` stores are the same folder through a link or a bind mount.
  - A `file://` folder does not exist yet, because Atomic cannot tell the folders apart. Create both folders first.
  - A `file://` folder is already open under one key in the same program. Atomic cannot open it under a different key.

Atomic cannot read a store with client-side encryption if its base descriptors or snapshots were written without client-side encryption. It refuses those plaintext objects, with no fallback. When you turn client-side encryption on, use a new storage prefix. For the data that stays readable in storage and on the local disk, see [What stays visible with client-side encryption](#what-stays-visible-with-client-side-encryption).

A read of an encrypted store with the wrong encryption setting also stops with `invalid-setting`, and nothing in storage changes. This applies to all reads of the store. Examples are a restore, rollback, fork, `list`, `head`, `save`, `init` from a base, and collection. It also applies to the SDK and RPC calls that do the same. The message never says that the storage is damaged, and it never suggests a new chain:

- **A different key:** The message names the key ID of the object, the store that Atomic read it from, and the key ID of your key. An example is `was encrypted with the key whose key ID is 3f9c2a7b1e4d8c06, but az://ACCOUNT/CONTAINER was opened with the key whose key ID is a1b2c3d4e5f60718`. A key ID identifies a key, but it does not show the key.
  - Set the key that wrote the storage.
  - The storage key can come from the SDK or from a host flag. A separate base store with its own key can open without its key. Then the base store uses the storage key. The message says so, and names `baseEncryption.keyFile` or `--base-encryption-key-file`.
- **No key:** The message says that client-side encryption protects the storage, names its key ID, and says that snapshot encryption is not on.
  - Set the key that wrote the storage in `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`, which alone turns client-side encryption on. You can also set `snapshots.encryption.mode` to `"aes-256-gcm"` with `snapshots.encryption.keyFile`. From the SDK, give it as `snapshots.encryption.key`.
  - A separate base store with its own key can open without that key while the storage is unencrypted. Then the message names the base store, and it names `--base-encryption-key-file` or `baseEncryption.keyFile`. If you set the key of the storage, Atomic would also encrypt the storage.

With the key that wrote the storage, an object that fails to decrypt, or that does not match its recorded checksum, is damage. That is `corrupt`, as for unencrypted storage.
- **Storage that an earlier Atomic build wrote:** The message says so, and nothing in the storage changes. Start again on a new storage location, and stop the use of the old worktree. Its chain and base are in the old storage, so a save there fails with `chain-conflict`.

  1. Set `snapshots.storage` to a new, empty location. This keeps your encryption settings:

     ```bash
     atomic snapshots on --storage NEW_STORAGE_URL
     ```

  2. Prepare the base again in the new location:

     ```bash
     atomic snapshots base create --repo REPOSITORY_URL
     ```

  3. Start a worktree from that base in a new folder:

     ```bash
     atomic snapshots init --base BASE_ID --worktree NEW_FOLDER
     ```

  4. Make the files of the new folder the same as the files of the old worktree, except `.git`. Copy all files, and delete the files that you deleted in the old worktree. Only the files of the old worktree come to the new folder, not its Git history. For this reason, push the commits that you want to keep first. Nothing in the old worktree changes. On Linux or macOS, run this command:

     ```bash
     rsync -a --delete --exclude /.git --exclude /.fseventsd --exclude /.Spotlight-V100 \
       --exclude /.Trashes --exclude /.TemporaryItems OLD_FOLDER/ NEW_FOLDER/
     ```

     The other excluded folders are the folders that macOS keeps on each volume.

  5. Save the new worktree. Until you save it, the new storage holds the base, but none of your files:

     ```bash
     atomic snapshots save --worktree NEW_FOLDER
     ```

  Replace these values:

  - `NEW_STORAGE_URL`: the new location, for example `s3://BUCKET_NAME/atomic-snapshots-new`.
  - `REPOSITORY_URL`: the URL of your repository.
  - `BASE_ID`: the base ID that `base create` showed.
  - `OLD_FOLDER`: the old worktree.
  - `NEW_FOLDER`: an empty folder for the new worktree.

  Make sure that the save showed `restore elsewhere with: atomic snapshots restore --chain CHAIN_ID --into <empty-folder>`. Run that command with an empty folder instead of `<empty-folder>`. It puts your files there.

<Warning>
If you lose the client-side encryption key, nobody can decrypt the encrypted snapshots. Before you enable `aes-256-gcm`, keep a copy of the key in a secret manager.
</Warning>

## Manage the local cache and run garbage collection

For cloud snapshot storage, Atomic keeps two local caches:

- **Prepared base cache (`snapshots.baseCacheDir`, default `~/.atomic/agent/snapshot-bases`):** Stores verified read-only (`0444`) sparse base images and stat stamps. As a result, wakes do not download base images again. Put `baseCacheDir` on the same reflink-capable file system as `snapshots.imageDir`.
- **Object read-through cache (`snapshots.cacheDir`, default `~/.atomic/agent/snapshot-cache`, limit `snapshots.cacheMaxBytes`, default `512 MiB`):**
  - After Atomic verifies their SHA-256 checksums, it caches downloaded chunk objects for each storage location. Each location is isolated by storage type, canonical URL, endpoint, and encryption key.
  - Objects larger than `snapshots.cacheMaxBytes` download through a temporary staging file. They do not remove cached entries.
  - To disable disk caching, set `snapshots.cacheMaxBytes` to `0`.

Upgrade each machine that runs snapshot cleanup on a shared snapshot storage to 0.11.0, before 0.11.0 machines save to that storage. The cleanup of an older prerelease can remove older saved points of a chain that a later build saved. It keeps the latest saved point and its data, which 0.11.0 restores.

To remove unreferenced data objects and superseded manifests from your bucket or container, run garbage collection. Use an operator identity with list and delete permissions on the prefix:

```bash
# Preview what would be deleted without modifying storage
atomic snapshots cleanup --dry-run

# Delete unreferenced objects and superseded manifests older than 1 hour (default 3600 s)
atomic snapshots cleanup

# Use a shorter grace window (values under 1800 s require --no-active-writers)
atomic snapshots cleanup --grace 600 --no-active-writers
```

Garbage collection obeys these safety rules:

- **Marks all live references:** Collection scans all chain heads, all kept generations in the history of each chain, and all published prepared bases (`bases/BASE_ID.json`). It keeps all referenced chunks and compact base objects.
- **Keeps all layers of a kept generation:** A generation can be its base with many `.bdiff` layers applied in order, one for each save. See [How saves stack](/worktree-snapshots#how-saves-stack).
  - A layer stays stored while a kept generation of a chain needs it. This also applies after `snapshots.keepGenerations` removes the generation whose save wrote it.
  - To let collection free the older layers of a chain, run `atomic snapshots save --full`. It stores the worktree as one `.bdiff` against the base, and starts the stack again. Set `snapshots.keepGenerations` low enough to remove the generations before it.
- **Removes superseded manifests:** Collection removes superseded version-3 and version-4 manifests after the grace window, when the live head of their chain is newer. It keeps the manifest of each active generation.
- **Uses server clocks and the grace window:** Object ages, re-stamps, and collection locks use the clock of the storage service, not the clock of the local machine.
  - A `--grace` of less than `1800` seconds, also `0`, needs `--no-active-writers` (SDK `noActiveWriters: true`). `1800` is half of the default of 3600 seconds.
  - With `--no-active-writers`, the caller asserts that no snapshot save runs against this storage during collection.
  - `--dry-run` does not need `--no-active-writers`.
- **Retire unused prepared bases:** Collection keeps published bases in `bases/`, also before a snapshot uses them. To retire an old prepared base, delete its `bases/BASE_ID.json` metadata object. Replace `BASE_ID` with the base identifier. After no manifest refers to the base, the next `cleanup` run removes its compact data object.

### Stores that cannot refuse a stale delete {#stores-that-cant-refuse-a-stale-delete}

Garbage collection deletes snapshot data only when the storage can refuse some deletes. These are deletes of objects that a running save used again a short time before. When the storage cannot do this, `atomic snapshots cleanup` does these actions:

- It deletes nothing.
- It shows `Nothing was deleted.`, the reason, and the exact `atomic snapshots cleanup ... --no-active-writers` command with your options.
- It exits with `3`. As a result, a scheduled job can tell this safe refusal from a failure (exit `1`).

When `--grace` is less than `1800` seconds without `--dry-run`, the command also deletes nothing and exits with `1`. It names `--grace 1800` and the same command. Use `--no-active-writers` (SDK `noActiveWriters: true`) only after you stop all writers that save snapshots to that storage.

The following table shows which stores support cleanup while sessions save:

| Store | Collects while sessions save | What to do |
| --- | --- | --- |
| Azure Blob Storage and ADLS Gen2 (all tiers) | Yes | Nothing. |
| Local folder (`file://`) | Yes | Nothing. |
| Amazon S3 directory buckets | Yes | Nothing. |
| Amazon S3 general-purpose buckets | No. S3 does not support the delete condition. | Run `atomic snapshots cleanup --no-active-writers` while nothing saves. |
| MinIO | No | Run `atomic snapshots cleanup --no-active-writers` while nothing saves. |
| Google Cloud Storage | Yes, when the check of Atomic passes | If `cleanup` refuses, run `atomic snapshots cleanup --no-active-writers` while nothing saves. |
| `fake-gcs-server` (testing) | No | Run `atomic snapshots cleanup --no-active-writers` while nothing saves. |

A host that puts sessions to sleep and wakes them on new machines runs collection while no machine saves to that storage. It uses `--no-active-writers` only then. No setting or environment variable turns it on.

## Test locally with an emulator

To test cloud snapshot storage locally without a cloud account, run Azurite, MinIO, or `fake-gcs-server`.

<Tabs>
  <Tab title="Azurite (Azure Blob)">
    This tab creates the container with the Azure CLI (`az`). See [Install the Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli).

    Start Azurite, create the container, and verify the access:

    ```bash
    docker run -d --name azurite -p 127.0.0.1:10000:10000 \
      mcr.microsoft.com/azure-storage/azurite \
      azurite-blob --blobHost 0.0.0.0 --loose

    export AZURE_STORAGE_CONNECTION_STRING="DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;"
    az storage container create --name atomic-snapshots \
      --connection-string "$AZURE_STORAGE_CONNECTION_STRING"
    atomic snapshots on --storage az://devstoreaccount1/atomic-snapshots/dev
    atomic snapshots status --check
    ```
  </Tab>
  <Tab title="MinIO (S3-compatible)">
    MinIO does not publish community binaries now. Its downloads answer `410 Gone`. For this reason, this tab runs MinIO from a container image. A machine can have no container runtime, such as the macOS runners of GitHub or a Windows VM without Docker. On such a machine, test with a cloud bucket or with `file://` storage.

    This tab creates the bucket with the AWS CLI. Install it first:

    - macOS: `brew install awscli`.
    - Windows: `winget install -e --id Amazon.AWSCLI`.
    - Linux: the installer of AWS:

    ```bash
    curl -o awscliv2.zip https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip
    unzip awscliv2.zip && sudo ./aws/install
    ```

    On Linux, you can run the AWS CLI from its container image, and not install it. Replace the `aws s3 mb` line in the MinIO startup block with this `docker run` command:

    ```bash
    docker run --rm --network host -e AWS_ACCESS_KEY_ID=minioadmin -e AWS_SECRET_ACCESS_KEY=minioadmin \
      -e AWS_REGION=us-east-1 amazon/aws-cli s3 mb s3://atomic-snapshots --endpoint-url http://127.0.0.1:9000
    ```

    Start MinIO, create the bucket, and verify the access:

    ```bash
    docker run -d --name minio -p 127.0.0.1:9000:9000 \
      -e MINIO_ROOT_USER=minioadmin -e MINIO_ROOT_PASSWORD=minioadmin \
      cgr.dev/chainguard/minio server /data

    export AWS_ACCESS_KEY_ID=minioadmin AWS_SECRET_ACCESS_KEY=minioadmin
    export AWS_REGION=us-east-1
    export AWS_ENDPOINT_URL_S3=http://127.0.0.1:9000
    aws s3 mb s3://atomic-snapshots --endpoint-url "$AWS_ENDPOINT_URL_S3"
    atomic snapshots on --storage s3://atomic-snapshots/dev
    atomic snapshots status --check
    ```
  </Tab>
  <Tab title="fake-gcs-server (GCS)">
    Start `fake-gcs-server`, create the bucket, and verify the access:

    ```bash
    docker run -d --name fake-gcs -p 127.0.0.1:4443:4443 \
      fsouza/fake-gcs-server \
      -scheme http -port 4443 -external-url http://127.0.0.1:4443
    curl -s -X POST "http://127.0.0.1:4443/storage/v1/b?project=local-emulator" \
      -H "content-type: application/json" -d '{"name":"atomic-snapshots"}'

    export STORAGE_EMULATOR_HOST=http://127.0.0.1:4443
    atomic snapshots on --storage gs://atomic-snapshots/dev
    atomic snapshots status --check
    ```
  </Tab>
</Tabs>

## Cost estimates

Snapshots store only changed chunks, compressed with zstd. By default, a chunk is 8 MiB of the image, or 64 MiB for a layer of writes that are spread thinly across the image. Snapshots also deduplicate identical content by SHA-256. As a result, storage usage stays in proportion to the changed blocks, not to the full virtual disk sizes.

On Linux and macOS, with the own mount of Atomic, a later save stores only the blocks changed since the last save, as a layer. After a small number of saves, one save stores all data that is different from the base again. See [How saves stack](/worktree-snapshots#how-saves-stack).

The following table gives the approximate monthly cloud storage sizes:

| Workload | Typical stored size | Approximate cloud storage cost per month |
| --- | --- | --- |
| Individual developer (10–30 active sessions) | 100 MiB–2 GiB | Under $0.05 |
| Small team (10 developers, shared bucket) | 5–25 GiB | $0.15–$0.60 |
| Hosted fleet (100 active workspaces with build artifacts) | 100–500 GiB | $2–$12 |

Use these practices to keep storage and transfer costs low:

- **Put snapshot storage in the same cloud region as your machines.** On Azure, AWS, and Google Cloud, transfers between VMs and object storage in the same region are free. Egress across regions or to the internet has transfer charges for each GB.
- **Run `atomic snapshots cleanup` regularly**, for example each day or each week. To limit the number of kept generations for each chain, set `snapshots.keepGenerations`.
- **Keep `snapshots.baseCacheDir` and `snapshots.cacheDir` enabled.** Then wakes use verified local copies again, and do not download objects again.

## Troubleshoot storage errors

Each snapshot storage failure returns a stable error code. It tells you what occurred and names the correction. Atomic removes all credentials from the message. The following table shows all snapshot storage error codes:

| Error code | Retryable | What happened | How to fix (and host action) |
| --- | --- | --- | --- |
| `no-storage` | No | Snapshots are requested on, but `snapshots.storage` is unset on every layer. | Set `snapshots.storage` to an `az://`, `s3://`, `gs://`, or `file://` URL, or run `atomic snapshots off` (setting `snapshots.on` to `false`). Hosts: treat as a launch configuration error. |
| `bad-storage-url` | No | `snapshots.storage` or `snapshots.baseStorage` is malformed, uses an unsupported scheme (such as `postgres://` or `sqlite://`), or contains `..` segments. | Use a supported URL format; see [Configure a storage provider](#quick-setup-by-provider). |
| `credential-in-config` | No | A secret, SAS query string (`?sig=`), URL password, or credential file key was placed in `settings.json` or a storage URL. | Remove the secret from `settings.json` or the URL and use your cloud credential chain or `ATOMIC_SNAPSHOTS_CREDENTIAL_FILE`. |
| `invalid-setting` | No | A `snapshots.*` setting, environment variable, encryption key, or runtime option (`concurrency`, `graceSeconds`, `AZURE_STORAGE_CONNECTION_STRING` account mismatch) has an invalid value. | Fix the named setting or option to match the accepted type and bounds in [Settings](/settings#snapshots). |
| `size-limit-exceeded` | No | A single object upload exceeded a backend or credential-mode size limit (for example, S3 `aws-presigned`'s 5 GiB single-PUT limit). | Use `aws-session` credentials (which support multipart upload), lower `snapshots.maxDiffBytes`, or reduce large generated files inside the image. |
| `credentials-missing` | No | No cloud credentials were found, an optional cloud auth SDK is not installed, or the host credential file does not exist (`ENOENT`). | Sign in (`az login`, AWS credentials, or `gcloud auth application-default login`) or install the optional auth package named in the error. Hosts: a missing file means access was withdrawn; stop the session. |
| `credentials-invalid` | No | The host credential file is empty, unreadable, invalid JSON, wrong `type` for the storage URL, or has a non-ISO-8601 `expiresAt`. | Fix the host's credential writer to emit the exact JSON shape atomically. Hosts: treat as a host bug. |
| `credentials-expired` | Yes | The host credential remained expired after one reread and retry. | Rotate the credential file and retry. |
| `access-denied` | No | The cloud returned HTTP `403` for the operation on this prefix. | Grant the least-privilege role in [Configure a storage provider](#quick-setup-by-provider) and run `atomic snapshots status --check` to see whether read or write failed. |
| `throttled` | Yes | The cloud kept answering HTTP `429` or `503` (such as S3 `503 SlowDown` or Azure `503 ServerBusy`) until Atomic gave up retrying, or the identity endpoint (Azure managed identity, AWS instance metadata, or the Google metadata server) throttled the request for a token. The CLI says what the command had done, such as "Nothing was saved." | Wait a minute, then run the command again. When the error says Atomic cannot tell whether the storage took a head update, first run the `atomic snapshots list --chain CHAIN_ID --worktree WORKTREE_DIR` it prints. If it keeps happening, reduce concurrent snapshot traffic. |
| `unreachable` | Yes | Network error, DNS failure, timeout, proxy refusal, or persistent HTTP `5xx` (other than `507`) after retries, or the request for a cloud identity token timed out or failed on the identity endpoint's side (the message names the token request). | Check connectivity, firewall rules, and `HTTPS_PROXY` / `NO_PROXY`. On a cloud VM with `HTTPS_PROXY` set, add `169.254.169.254` to `NO_PROXY` so token requests reach the instance metadata endpoint directly. Hosts: keep the session running and retry save at the next idle point. |
| `chain-conflict` | No | Another machine already advanced this snapshot chain's generation, or the expected head is missing from storage. | Run `atomic snapshots status` to compare generations, pull from outside the worktree with `atomic snapshots restore --into WORKTREE_DIR`, or branch local work with `atomic snapshots fork --new-chain --worktree WORKTREE_DIR`. A restore refused because a worktree at the head has unsaved changes also offers `atomic snapshots save --worktree WORKTREE_DIR`, which keeps them in the chain. |
| `corrupt` | No | A downloaded object, uploaded payload, manifest, base record, or client-side decryption check failed SHA-256 or AES-GCM verification. | Check storage integrity and (if using client-side encryption) verify that every machine uses the same 32-byte key. |
| `invalid-key` | No | An object key or identifier contained `..`, a leading `/`, a backslash, a NUL byte, or a symlink escaping local storage. | Keep keys and chain or base IDs strictly within allowed identifier characters and the configured prefix. |
| `storage-not-found` | No | The configured bucket or container does not exist in the storage service. | Create the bucket or container named in `snapshots.storage` before turning snapshots on. |
| `no-space` | No | The disk that holds `file://` snapshot storage is full, or a cloud store answered that it is full or over its quota: HTTP `507` (Insufficient Storage) from any provider, or an S3-compatible server's `XMinioStorageFull`, `XMinioAdminBucketQuotaExceeded` (MinIO), `InsufficientCapacity` or `QuotaExceeded` (Ceph). The message names the storage. Nothing was saved, but a save that stopped partway leaves the chunks it already stored. | Free space on that disk or in that storage, or raise its quota, then save again; Atomic does not retry, because the same request fails until then. `atomic snapshots cleanup` deletes a stopped save's chunks after they are older than the grace period (1 hour by default), or right away with `atomic snapshots cleanup --grace 0 --no-active-writers` while nothing else saves to this storage. |
| `request-rejected` | No | The storage service rejected the request as malformed or disallowed by bucket or container configuration (HTTP `501` or another `4xx` not covered by a more specific code), or because this machine's clock is too far from the storage server's (S3 `RequestTimeTooSkewed`, more than 15 minutes; Azure "Request date header too old"). | Check bucket configuration, custom endpoint settings, and request parameters, then run `atomic snapshots status --check`. When the message names the clock, set this machine's clock right or turn on its time sync (NTP), then run the command again. |
| `not-found` | No | The requested snapshot object does not exist in storage. | Verify the chain ID, base ID, and storage prefix; if a base was retired or deleted, recreate it with `atomic snapshots base create`. |
| `precondition-failed` | No | A conditional write or delete encountered a concurrent modification (`HTTP 412`). | Handled internally by deduplication and garbage collection; retry if invoked directly through the SDK. |
| `conditional-delete-unsupported` | No | The storage backend cannot refuse a stale-precondition delete (such as Amazon S3 general-purpose buckets, MinIO, or `fake-gcs-server`), so `cleanup` deleted nothing. | Stop all active writers saving to this storage, then run `atomic snapshots cleanup --no-active-writers` (SDK `noActiveWriters: true`); see [Stores that cannot refuse a stale delete](#stores-that-cant-refuse-a-stale-delete). |
| `gc-active` | Yes | Another collector holds a non-expired garbage collection lock on this prefix. | Wait for the active `atomic snapshots cleanup` run to finish before starting another. |
| `writer-expired` | No | A writer lease expired before commit. | Refresh the writer session and retry the save. |
| `aborted` | No | The operation was canceled through an `AbortSignal`. | Retry when ready. |

## Next steps

- [Save and restore worktree snapshots](/worktree-snapshots): how disk-image snapshots work, platform support, and rollback and fork workflows.
- [Worktree snapshots reference](/worktree-snapshots/reference): SDK functions, the mount-helper protocol, RPC commands, and `SnapshotError` codes.
- [Settings](/settings#snapshots): the complete `snapshots.*` reference.
- [CLI reference](/reference/cli#snapshots-commands): `--snapshots*` flags and `atomic snapshots` subcommands.
- [Environment variables](/environment-variables): `ATOMIC_SNAPSHOTS*` and cloud credential variables.
