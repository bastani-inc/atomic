# CI guide

This guide is for maintainers who change or debug Atomic's GitHub Actions workflows: what each one runs, on which runners, and how releases publish. Pull requests reach `main` through the [merge queue](#merge-queue), which requires `test (all platforms)`. Releases use a separate workflow that starts when a release tag is pushed.

## Workflow overview

The repository has the following workflows:

- [Tests](../.github/workflows/test.yml) runs on pushes to `main`, for each [merge queue](#merge-queue) entry, and when a pull request opens, gets a push, reopens or changes draft status. It runs tests and archive smoke checks on Linux and Windows, and the root unit and integration suites on macOS. On merge queue entries it runs `approvals (exact head)` first and fails fast when the pull request lacks exact-head approval.
- [Cancel closed pull request runs](../.github/workflows/cancel-closed-pr-runs.yml) runs when a pull request closes, including after a merge. The `cancel` job stops queued and running `test.yml` runs for that PR without checking out its code.
- [CodeQL](../.github/workflows/codeql.yml) runs once a week and on manual dispatch, not on pull requests. The `analyze` job runs the `security-and-quality` query suite across GitHub Actions, JavaScript and TypeScript, Python, and Rust. Keep both GitHub's CodeQL default setup and GitHub Code Quality default setup disabled so neither runs dynamic scans on pull requests or conflicts with this workflow's uploads.
- [macOS tests](../.github/workflows/macos-tests.yml) runs selected root, coding-agent or native test files on a branch a maintainer dispatches. It is not a required check.
- [Delivery smoke](../.github/workflows/delivery-smoke.yml) runs every night on `main` and on manual dispatch, never on pull requests. It builds the Linux release archive and checks its binary's delivery and memory guarantees under load. It is not a required check. See [Delivery smoke](#delivery-smoke).
- [Warm toolchain cache](../.github/workflows/warm-toolchain-cache.yml) warms Linux and Windows release caches on pushes to `main` or a manual dispatch on `main`.
- [Warm macOS release cache](../.github/workflows/warm-macos-release-cache.yml) warms the macOS release cache on pushes to `main` or a manual dispatch on `main`.
- [Nightly release dry run](../.github/workflows/nightly-release-dry-run.yml) runs every night on `main` and on manual dispatch, never on pull requests. It starts a [dry run](#dry-run) of `publish.yml` on `main`'s head and fails when the dry run fails. It is not a required check. See [Nightly release dry run](#nightly-release-dry-run).
- [Publish](../.github/workflows/publish.yml) runs on release tag pushes. Use manual dispatch only for [recovery](#direct-release-trigger-and-recovery).

## Tests

`test.yml` runs the following work jobs:

- `unit-tests` and `integration-tests` run the root suites on Linux, Windows and macOS (Apple silicon). The Linux unit job on the newest Node.js also runs the release's in-place update check on the build (see [Release pipeline](#release-pipeline)). The Linux and macOS unit jobs install a pinned PowerShell 7, checked against its SHA-256, so the tests that run the Windows worktree image scripts and mount controller against a stand-in for Windows' storage commands run there too; Windows uses its own PowerShell 7. In each integration shard, the files that pack and install builds (the `integration-packing` project in `vitest.config.ts`) run after the shard's other files: run beside them, the timing tests of other files ran 30-50% slower on Windows, and most of that platform's Intercom timing failures came while one of them ran. In the unit shard that draws it, the file that builds a 1 GiB snapshot base image (the `unit-large-images` project) runs after that shard's other files: on Windows it holds the disk at its throughput limit, and the snapshot tests beside it ran several times slower and timed out.
- `agent-suite` runs the coding-agent suite on Linux and Windows.
- `packages-suite` runs the AI and other compiled workspace packages' suites on Linux and Windows.
- `storage-conformance` runs the database-backed suites on Linux.
- `release-archive` builds and smoke tests the Linux and Windows archives without publishing them.
- `static-checks` runs `npm run check`, documentation checks, script and CI contract tests, installer smoke tests, Rust formatting and lints (`cargo fmt --all --check` and `cargo clippy --locked --workspace --all-targets -- -D warnings`), and the native module's panic output tests (`cargo test --locked -p atomic-natives --lib panic_output`). The Windows `unit-tests` job runs those tests too when `crates/atomic-natives` or `Cargo.lock` changed since the base commit, because Windows ends a destructor's panic during unwinding in the C++ runtime instead of in Rust. The other native Rust tests run only through the [macOS test dispatch](#macos-test-dispatch). `rust-toolchain.toml` pins one Rust release, which CI and the release build use whenever they run Rust, and rustup installs locally the first time `cargo` runs in the checkout, so rustfmt and clippy give the same results locally and in CI. To move to a newer release, change `channel` in `rust-toolchain.toml` and the toolchain the Rust install step of `.atomic/blueprint.yaml` names; a CI contract test fails while the two differ.
- `blockdiff-xfs` runs on GitHub-hosted `ubuntu-24.04` (where VM loop devices are available), waits for `model-data` so it can build `@bastani/atomic`, mounts a loopback XFS filesystem (`mkfs.xfs -m reflink=1`), and runs the `blockdiff` crate tests, the Rust and Node tests of the `atomic-natives` blockdiff bindings, `test/unit/worktree-snapshots-blockdiff.test.ts` (including loop-mounted XFS save and wake tests), and the snapshot tests that need a file system that makes quick copies or loop-mounted XFS images (`snapshot-image-platform.test.ts`, `snapshot-quiesce-freeze.test.ts`, `snapshot-stacked-saves.test.ts`, `snapshot-release-holders.test.ts`, `snapshot-oneshot-cli.test.ts`, `snapshot-host-disk-space.test.ts`, `snapshot-idle-release.test.ts`, `snapshot-linux-mount-controller.test.ts`, `snapshot-linux-restore-fence.test.ts`, `snapshot-linux-wake-skip-walk.test.ts`, `snapshot-restore-steps-linux.test.ts`, `snapshot-image-check-linux.test.ts`, `snapshot-restore-files.test.ts`, and `snapshot-restore-files-session.test.ts`, all in `test/unit/`) against it. The job runs only the test files it lists, and other jobs skip a test that needs its folder (`ATOMIC_BLOCKDIFF_XFS_DIR`), so add a new file with such a test to that list in `test.yml`.

The `test (all platforms)` check requires every work job to pass. Keep `always()` so the gate reports failures. If you rename a required check, add its replacement and update the ruleset before removing the old name.

### Draft pull requests

Draft PRs skip the work jobs and do not report `test (all platforms)`. Keep the result gate's separate draft name so the skipped job cannot satisfy the required check. Mark a PR ready for review to start a full run. A new run cancels any in-progress run for the same PR. Each push to `main` and each merge queue entry runs in its own concurrency group: a run that waits for a busy runner never holds back, replaces or cancels the run of a later commit.

### Merge queue

The `main` ruleset requires the merge queue. The queue squash merges pull requests in groups of up to five. For each pull request it builds a commit on a `gh-readonly-queue/main/*` branch that holds `main`, the pull requests ahead of it and this pull request: the exact tree `main` gets if they merge. A group merges only when every one of its commits passes the required `test (all platforms)` check: `approvals (exact head)` followed by every work job of `test.yml`, run on the queue commit with the same runners as a pull request.

The `approvals (exact head)` job in [Tests](../.github/workflows/test.yml) runs only on `merge_group`, never on pull requests, so a pull request awaiting review never shows a failing approvals check. When a pull request enters the queue, `approvals (exact head)` runs before `model-data` and the test suites; if the pull request isn't approved at its exact head commit, the work jobs are skipped, `test (all platforms)` fails immediately, and the merge queue ejects the entry. Once all work jobs succeed on `merge_group`, `test (all platforms)` re-checks `scripts/exact-head-approvals.mjs` from `merge_group.base_sha` before passing, so a review dismissed or replaced with `Changes requested` while the suites ran also ejects the entry. It counts a review only from an account in the `REVIEWERS` list of `scripts/exact-head-approvals.mjs`, and only when the review's first line names the full head commit:

- A code review verdict starts with `**Code review: APPROVE**` or `**Code review: Changes requested**`, for example ``**Code review: APPROVE** at `HEAD_SHA`.``, where `HEAD_SHA` is the full head commit. The latest one must be an approval. Headings without the `Code review:` prefix (such as bare `**APPROVE**`, `**Changes requested**`, or `**Docs review: APPROVE**`) do not count as a code review verdict.
- A security review verdict starts with `**Security review: Clean**` or `**Security review: Changes requested**`, for example ``**Security review: Clean** at `HEAD_SHA`.``. The earlier heading form `Security review: **Clean**` still counts. A pull request is in security review scope when it has the `security` label, has any security verdict, or changes a file under `.github/` or `scripts/exact-head-approvals.mjs`, because those files control what CI checks run. It is also in scope when GitHub's comparison of its base and head doesn't list all its changed files (it lists at most 300), because a change to those files can't be ruled out then. In scope, the latest security verdict must be Clean.
- An approval of an earlier commit doesn't count after a push or a rebase. The reviewer posts a new verdict on the new head.

The `approvals (exact head)` job checks out `scripts/exact-head-approvals.mjs` from `merge_group.base_sha` with read-only permissions, never from the queued commit, so a pull request can't weaken how its own approval is checked without editing `.github/workflows/test.yml`. Because the `main` ruleset has no native required approving reviewers and enforces the GitHub Actions `test (all platforms)` check by name only, the automatic `merge_group` check is not an independent gate for workflow-changing pull requests: manual pre-queue verification of reviews on GitHub is mandatory for any pull request that changes `.github/` or `scripts/exact-head-approvals.mjs`. The queue removes an entry whose pull request gets a new commit.

To land an approved pull request, add it to the queue:

1. Check that the pull request's head passed `test (all platforms)`, and verify its exact-head reviews before queueing. Always run `scripts/exact-head-approvals.mjs` from a clean, up-to-date, trusted `main` checkout, never from the pull request's branch or worktree, so you never execute untrusted candidate code with `GH_TOKEN`:

   ```sh
   git checkout main && git pull --ff-only && git diff --quiet HEAD -- scripts/exact-head-approvals.mjs && \
     GH_TOKEN="$(gh auth token)" node scripts/exact-head-approvals.mjs --pr PR_NUMBER
   ```

   Replace `PR_NUMBER` with the pull request number. For any pull request that changes `.github/` or `scripts/exact-head-approvals.mjs`, you must also read its exact-head code and security reviews directly on GitHub before queueing, because the automatic check isn't independent when a pull request changes the workflow that runs it.
2. Add the pull request to the queue:

   ```sh
   gh pr merge PR_NUMBER --match-head-commit HEAD_SHA
   ```

   Replace `PR_NUMBER` with the pull request number and `HEAD_SHA` with the full head commit that was approved, so a later push can't enter the queue unreviewed. The queue sets the merge method, so no `--squash` is needed. Run it only after step 1: while checks are still pending, `gh pr merge` turns on auto-merge instead of queueing.

Confirm that the pull request shows **Merged** once its group passes. If a commit of the group fails, the queue removes that pull request and builds the ones after it again without it.

Administrators can merge outside the queue, pinned to the head they read, with `gh pr merge PR_NUMBER --squash --admin --match-head-commit HEAD_SHA`. Use it only to repair a broken `main` when the queue can't.

### Release gate tests

The release gate tests build, pack, install and update Atomic. [`test/helpers/release-gate-tests.json`](../test/helpers/release-gate-tests.json) lists them in `tests`. It also lists the paths that make a pull request run them in `triggers`.

The `model-data` job decides whether a run includes the release gate tests:

- A merge queue entry includes them, so the queue merges no commit that they did not check. A push to `main` includes them too. Thus they also check a commit that an administrator merges outside the queue, after the merge.
- A pull request run includes them when its head branch starts with `release/` or `prerelease/`.
- A pull request run includes them when one of its changed files is a release gate test or matches a path in `triggers`. A renamed file counts at its old path and at its new path.
- If the job cannot read the changed files, the run includes them.

Other pull request runs exclude them. In these runs, the `unit-tests`, `integration-tests` and `agent-suite` jobs set `ATOMIC_TEST_SKIP_RELEASE_GATES=1`, and the Vitest configurations exclude the listed files. Only a `pull_request` run can set this variable. A run on your computer includes them. To run one release gate test on your computer, give its path:

```sh
npx vitest --run test/integration/package-split-build.test.ts
```

If you add a test that builds, packs, installs or updates Atomic, add its path to `tests`. If a release gate test reads a new helper or fixture, add its path to `triggers`. [`scripts/release-gate-tests.test.mjs`](../scripts/release-gate-tests.test.mjs) checks that each listed path exists, and that each helper or fixture that a release gate test imports or names is in `triggers`.

### Test suites and durations

Each suite runs on one runner per covered OS, plus the [Node.js floor jobs](#nodejs-version). The machines are the same size, but each PR uses fewer of them. That leaves capacity for other PRs and releases. Vitest runs files in parallel: eight workers on Linux and Windows, six on macOS.

Use the [development setup commands](../DEV_SETUP.md#test) to run a suite locally. To match CI, add its worker count, for example `npm run test:unit -- --maxWorkers=8`. Leave file isolation enabled.

Vitest starts longer files first using `test/helpers/test-file-durations.json`. To refresh the record, download diagnostics from several recent runs, then update the weights:

```sh
gh run download RUN_ID -p 'test-diagnostics-*-linux-x64*' -p 'test-diagnostics-*-windows-x64*' -D /tmp/test-reports/RUN_ID
bun run scripts/test-file-durations.ts /tmp/test-reports/*/*/*.json
```

Replace `RUN_ID` with the ID of a recent `test.yml` run, and repeat the download for each run before you update the weights.

### Per-job time limits

Read the job's `timeout-minutes` in the workflow. It covers setup, tests and teardown, not runner queue time. Check the job log to find the blocked step. For a test failure, look at `.ci-diagnostics/` in the `test-diagnostics-*` artifact. Duration warnings are diagnostic. Actual test timeouts fail the suite.

The limits are based on recent CI test times, checked against per-file duration records, with room for setup and cold caches. See [PR #6748](https://github.com/bastani-inc/atomic/pull/6748) for the baseline measurements.

### Storage backend matrix

`storage-conformance` runs the [storage matrix](../test/integration/storage-conformance-matrix.test.ts) with a PostgreSQL service container, in addition to SQLite, together with the multi-node resume tests that need PostgreSQL. A PgBouncer container in transaction mode sits in front of PostgreSQL at `ATOMIC_TEST_PGBOUNCER_URL`. The Intercom outbox claim order and race tests run through it as well as directly. `ATOMIC_TEST_STORAGE_BACKENDS_REQUIRED=1` makes missing server configuration fail instead of skipping coverage. See [`test/helpers/storage-backends.ts`](../test/helpers/storage-backends.ts) for local configuration.

The same job starts Azurite, MinIO, and `fake-gcs-server` for the snapshot storage suites. The step that starts them waits until each one gives a complete HTTP answer with a status from 200 to 499, not just until its port accepts a connection: Docker accepts connections on a published port before the server in the container listens, Azurite can take several seconds to start on a runner that has just booted, and MinIO answers 503 until it has initialized. No probe starts after 90 seconds, and each probe gives up after 2 seconds. If an emulator still isn't ready, the step fails and prints the emulators' logs. [`snapshot-storage-emulators-step.test.ts`](../test/ci/snapshot-storage-emulators-step.test.ts) runs the step against local servers that stand in for the emulators. The conformance suite runs in the `Storage conformance and PostgreSQL tests` step. The fault-injection suite runs alone in the next step, `Snapshot storage fault-injection tests`, whenever the first step ran, whether it passed or failed. Its 1 GiB round trips load the runner's disk and CPU for about two minutes. Some PostgreSQL tests measure tight transaction and lock timings, such as [`storage-postgres-session-locks-and-resume.test.ts`](../test/integration/storage-postgres-session-locks-and-resume.test.ts), so the two steps keep that load out of those measurements.

### macOS test dispatch

Every pull request runs the root unit and integration suites on macOS. The coding-agent suite and the native Rust tests do not run there, so a maintainer can run specific tests on the chosen branch. Pick `unit`, `integration`, or `agent` and provide space-separated `.test.ts` paths from that project's directory: `test/unit/`, `test/integration/`, or `packages/coding-agent/test/`. For example, to run one root unit test file, run the following command:

```sh
gh workflow run macos-tests.yml --ref BRANCH \
  -f project=unit \
  -f tests="test/unit/changelog.test.ts"
```

Replace `BRANCH` with the branch to test.

For Rust unit tests in `atomic-natives`, set `project=native` and pass one Cargo test name filter:

```sh
gh workflow run macos-tests.yml --ref BRANCH \
  -f project=native \
  -f tests=externally_terminated_group
```

Link the run from the PR if the change depends on macOS validation.

### Delivery smoke

The `delivery-smoke (linux-x64)`, `delivery-smoke (windows-x64)`, and `delivery-smoke (darwin-arm64)` jobs each build their platform's release archive with the same steps as `release-archive`, then run [the delivery smoke](../scripts/perf/delivery-smoke/README.md) on the archive's binary: 20 background subagents for 10 minutes against a scripted loopback model with a 65,536-token context window, which the main session fills and compacts. The job fails when a shell notice, steer, or Intercom message is lost, duplicated, or out of order, when the engine restarts, when the main session never compacts, when the engine's memory grows more than 3.5 MB a minute, or when history matching takes more than 50% of the engine's own thread. Each job's summary shows each check's verdict and numbers, and its `delivery-smoke-out-PLATFORM` artifact, such as `delivery-smoke-out-windows-x64`, holds the run's records for 14 days.

Every platform reports every check with the same bounds. Only `D5` reads the engine's threads with each platform's own tools: on Linux the worker threads that match history show by name, and on macOS and Windows the engine's other threads show together as `other threads`. See [What each platform reports](../scripts/perf/delivery-smoke/README.md#what-each-platform-reports).

Each platform's nightly job also keeps its `D4` heap growth from night to night, in the Actions cache under keys that start with `delivery-smoke-heap-history-PLATFORM-`, such as `delivery-smoke-heap-history-linux-x64-`, so each platform is compared only with its own earlier nights. Once 7 nights are recorded, a night whose growth is above the larger of 150% of the median of the last 7 and that median plus 0.5 MB a minute fails, and its summary names the limit and the median. Dispatched runs neither read nor add to this history. When a change raises the heap growth on purpose, start a new history on every platform by deleting the cache entries:

```sh
gh cache list --repo bastani-inc/atomic --key delivery-smoke-heap-history- --limit 100 --json key --jq '.[].key' \
  | xargs -r -n1 gh cache delete --repo bastani-inc/atomic
```

A check that fails on `main` because of a known bug with an open fix is listed in `EXPECTED_FAILURES` in [`checks.ts`](../scripts/perf/delivery-smoke/checks.ts). The job passes while each listed check fails, and fails when one of them passes. The change that fixes the bug removes its entry: see [Checks expected to fail](../scripts/perf/delivery-smoke/README.md#checks-expected-to-fail).

The job runs at 03:23 UTC every night on `main` and when a maintainer dispatches it. It never runs as a pull request check. The jobs run at the same time, on `namespace-profile-atomic-ci-linux-amd64-8x16`, `namespace-profile-atomic-ci-windows-amd64-8x16`, and `namespace-profile-atomic-ci-macos-arm64-6x14`, and each takes about 15 minutes. A failed nightly run means that a guarantee broke on `main`, or that a listed bug was fixed without removing its entry: read the run's job summary, then reproduce the failure with the README's steps on the commit it ran.

To run the smoke on a branch, for example before you merge a change that could affect these guarantees or a change to the smoke itself, dispatch it:

```sh
gh workflow run delivery-smoke.yml --ref BRANCH_NAME -f children=20 -f minutes=10 -f context_window=65536 -f platform=all
```

Replace `BRANCH_NAME` with your branch. `children` takes 1 to 200, `minutes` takes 6 to 120, so that the build and the run finish within the job's 150-minute limit, and `context_window` takes 32,768 to 10,000,000 tokens. With 100 subagents or more, a smaller window can make the main session compact so often that `D4` can't measure the heap's growth: start with `-f context_window=200000`, as the release gate does, and raise it if `D4` still says the main session compacted between every two heap samples. For a heap verdict at that scale, also run for 60 minutes or more, so that `D4` is judged from minute 30, after the heap's warm-up. `platform` takes `all`, `linux-x64`, `windows-x64`, or `darwin-arm64`. To see what the engine's thread is busy with, set `block_ms` (10 to 1000, default 50) to log shorter event-loop stalls, and `stacks=true` to sample each stall's stack, for example `-f block_ms=10 -f stacks=true`. To see where the engine spends its time even when nothing stalls, also set `profile=true`: each Atomic process then logs the frames its CPU profiler sampled most, by self time and inclusive, as a `profile` line in `event-loop-blocks.jsonl` for each window of samples, which lasts up to 5 seconds and ends sooner when a stall is recorded. It turns on `stacks` too, and needs an Atomic that writes these lines; an older one writes none. The nightly runs with the defaults, 50 ms and no stacks, because sampling slows Atomic a little. The frames come from Atomic's CPU profiler, which samples every 2 ms, so a short stall can list few frames or none, and a process whose start record says `stacks` is `unavailable` has no profiler and lists none. To download a run's records, run `gh run download RUN_ID -n delivery-smoke-out-PLATFORM`, replacing `RUN_ID` with the run's ID and `PLATFORM` with one of the platforms.

To test a published release's binaries instead of building them, add its tag, for example `-f release=0.11.0`. Each job then downloads that release's archive for its platform, checks it against the release's `SHA256SUMS`, and skips the build. Atomic's release tags have no leading `v`, and the job refuses `v0.11.0` with the tag to use instead.

Before a release, dispatch the [release gate](../scripts/perf/delivery-smoke/README.md#run-the-release-gate) on the release candidate's ref: 100 subagents for 90 minutes with a 200,000-token window, whose `D4` row gates the release, and the same run with a 1,000,000-token window, which is reported only:

```sh
gh workflow run delivery-smoke.yml --ref RELEASE_REF -f children=100 -f minutes=90 -f context_window=200000 -f platform=linux-x64
gh workflow run delivery-smoke.yml --ref RELEASE_REF -f children=100 -f minutes=90 -f context_window=1000000 -f platform=linux-x64
```

Replace `RELEASE_REF` with the release candidate's branch or tag. The gate runs on Linux, where its bound was measured. Each run takes about 100 minutes, and the second starts when the first ends, because the workflow runs one run at a time for each ref.

### Nightly release dry run

The `Publish dry run` job starts a [dry run](#dry-run) of `main`'s `publish.yml` on the commit at the head of `main`, waits for it, and fails when the dry run does. The dry run builds every native binding and release archive as a release does, then smokes each binary on its own platform: the macOS archives run on a Mac, Apple silicon natively and Intel under Rosetta (`scripts/smoke-macos-archive.sh`). A regression in a release archive then shows up within a day of the change that caused it, instead of when a release is cut. The dry run stages and publishes nothing.

The job runs at 02:41 UTC every night and when a maintainer dispatches it on `main`. Dispatched on any other branch, it fails at once and prints the command that dry-runs that branch. It never runs as a pull request check. It runs on GitHub-hosted `ubuntu-24.04`, because it only calls the GitHub API and waits. The dry run takes 12 to 14 minutes. The job waits for it for up to 50 minutes, which leaves room for it to wait behind another dry run. The job summary links the dry run as soon as it starts, then says whether it passed, failed, or was still running when the wait ended, and lists each failed job.

A failed nightly run has one of three causes. The dry run failed, so a release built from that commit would fail. The dry run was still running when the wait ended, after 50 minutes or because the wait itself hit an error. Or the job couldn't start the dry run, as when a GitHub API call fails. The job summary says which of the first two happened. In the third case it links no dry run, and the job's log shows the error. When the dry run failed, open it from the job summary and read its failed job's log. When it was still running, open it and wait for its result. To check a fix before you merge it, start a dry run of your branch with the branch's own `publish.yml`:

```sh
gh workflow run publish.yml --ref BRANCH_NAME -f tag=0.0.0 -f source_ref=BRANCH_NAME -f dry_run=true
```

Replace `BRANCH_NAME` with your branch. `tag` is the branch's package version, `0.0.0` on a branch of `main`. Confirm that the run's `Smoke macOS binaries` job and every other job pass.

## Runners

`test.yml` and `codeql.yml` use repository-specific `namespace-profile-atomic-ci-*` profiles, including `namespace-profile-atomic-ci-macos-arm64-6x14` for the macOS suites. In the [Namespace profile editor](https://cloud.namespace.so/workspace/actions/profiles), set their Access Level to Restricted. The one exception in `test.yml` is `blockdiff-xfs`, which runs on GitHub-hosted `ubuntu-24.04` with `permissions: contents: read`, no secrets, and no Namespace cache because loopback XFS mounts require a VM kernel with `/dev/loop*` devices rather than a non-privileged container. For the exact job mapping, see `runs-on` in each workflow. If a job stays queued, check that its profile exists and that Namespace has capacity.

Most release jobs use inline `nscloud-*` labels. Both macOS release targets use `namespace-profile-atomic-release-macos-arm64-6x14`. The Intel build runs its smoke test under Rosetta. Keep `publish-npm` on GitHub-hosted `ubuntu-latest`. npm requires a GitHub-hosted runner for trusted publishing and provenance.

### Sizing

The test suites use `8x16` profiles on Linux and Windows and `6x14` on macOS. Smaller jobs use `4x8`. Namespace limits concurrent vCPU and memory by OS, not just the number of runners. Run `nsc workspace concurrency` to check shared capacity before resizing. Set up the new profile with the same access and cache rules before changing `runs-on`.

### Checkout and cache trust model

Use `actions/checkout`, not the Namespace git mirror. CI and release jobs use separate cache volumes. Only `main` can persist updates to the CI volumes. PRs can read them, but their changes are discarded.

In `test.yml`, each job that mounts a cache volume also gets the `nscloud-cache-exp-do-not-commit` label when the run is not a push to `main`. As a result, the workflow itself shows that pull request runs and merge queue runs do not write a volume back. Release consumers with `nscloud-cache-exp-do-not-commit` do not write back, including on recovery dispatches.

[Namespace cache volumes](https://namespace.so/docs/architecture/storage/cache-volumes#cache-hits-and-misses) are local to each node and replicate in the background. A job can land on a node with an older copy or no copy, even after a warmer succeeds. Jobs must repopulate missing data locally and proceed without a cache hit. Jobs that install npm dependencies still run `npm ci --ignore-scripts` on a cache hit.

### Vitest module cache

The `test.yml` jobs that run Vitest keep the modules that Vitest transforms between runs. Each of these jobs sets `VITEST_FS_MODULE_CACHE_PATH` to a `modules` folder on the job's Namespace cache volume, outside the checkout. Vitest keeps its module cache (`fsModuleCache`) in that folder. As a result, a run transforms only the files that changed since the last saved run.

The volume follows the [checkout and cache trust model](#checkout-and-cache-trust-model): only a push to `main` saves it. Vitest makes the key of each cached module from the module's path and content and from the Vitest configuration. The `tsconfigCacheKey` plugin of [`test/helpers/tsconfig-cache-key.ts`](../test/helpers/tsconfig-cache-key.ts) adds the TypeScript settings of the module to the key, also for JavaScript and JSX modules. It gets the settings from `resolveTsconfig`, the function that Vite's transform uses, after `extends` and `references`. Each Vitest configuration in the repository uses this plugin, and [`test/unit/tsconfig-cache-key.test.ts`](../test/unit/tsconfig-cache-key.test.ts) checks that.

When `package-lock.json` changes, Vitest removes the folder and makes a new one, so the folder does not grow without a limit. The folder is one level below the mount of the volume, because Vitest removes the folder itself.

### Approving fork workflow runs

Open the PR's **Files changed** tab before approving each run from a fork. If it touches `.github/`, wait for maintainer review. Check `runs-on`, label suffixes, triggers and permissions. The committed `blockdiff-xfs` job on GitHub-hosted `ubuntu-24.04` is approved (`permissions: contents: read`, no secrets, no Namespace cache); do not approve a fork run that modifies `blockdiff-xfs`, adds another hosted job, adds a PR workflow, or picks a runner outside the approved Restricted profiles. Restricted access protects the committed configuration, not a workflow that the PR changes to select another runner.

### One model catalog snapshot per test run

In `test.yml`, `model-data` restores a verified snapshot from `main` for pull requests. It fetches the catalogs once if there is no valid snapshot, and on pushes to `main`. The other jobs download the same run artifact, including its validation manifest, and build offline. A failed job can rerun against the same artifact without checking upstream again.

All work jobs wait for this short catalog-only job. It installs no dependencies and prevents typecheck and the suites from testing different catalogs. A warm pull-request run can use older data until `main` refreshes the cache. The manual macOS workflow still restores or hydrates independently, and releases fetch live data.

Transport and session tests use model inputs from `test/helpers/catalog-model-fixtures.ts`. Add only the entries a test needs to `test/fixtures/model-catalog.json`; do not refresh this fixture as part of catalog hydration. Tests of catalog generation should run the generator on fixed upstream inputs. Tests that need the generated catalog should use an untyped lookup such as `builtinModels().getModel(provider, id)` and skip with a reason if the upstream entry is absent. The CI contract rejects typed lookups of literal IDs, since removing one upstream should not break typecheck.

### Warming the release toolchain caches

`release-linux-cache` warms npm downloads and verified Zig tarballs. `release-windows-cache` warms Windows npm downloads. `msvc-crt` runs after the Linux warmer because both jobs write to the Linux x64 volume. The macOS warmer's `dependencies` job caches downloads for arm64 and x64. Warmers do not publish releases.

To warm the volumes by hand, dispatch the cache workflows on `main`, not `publish.yml`:

```sh
gh workflow run warm-toolchain-cache.yml --ref main
gh workflow run warm-macos-release-cache.yml --ref main
```

### MSVC CRT cache epoch

The Windows cross-builds use `$HOME/.cache/cargo-xwin/v1-17` for the CRT and Windows SDK. To refresh them deliberately, bump the epoch in both `publish.yml` and `warm-toolchain-cache.yml`. Keep the fallback that repopulates a missing or incomplete cache. The warmer fills both architectures in one call.

## Release pipeline

Pull requests add changelog entries as `packages/<package>/changelog.d/*.md` fragments; `static-checks` validates them with `bun run scripts/changelog-fragments.ts check` and warns about a pull request that changes a package's `src/` without one. Before a release, one pull request runs `bun run scripts/changelog-fragments.ts collect` to move them into `## [Unreleased]`. Follow the [publish-release skill](../.agents/skills/publish-release/SKILL.md) to prepare a changelog-only PR, check the exact head, and merge it. Keep `main` and other protected release bases at `0.0.0`. After the release gates pass, cut the release from the verified base. For example, to cut a release from `main`, run:

```sh
bun run scripts/cut-release.ts VERSION --base main --base-sha BASE_SHA \
  --push --yes
```

Replace `VERSION` with the release version and `BASE_SHA` with the full `baseSha` from `merge-exact-head`. If the base moved, the script stops before creating a worktree or tag. Otherwise, the script stamps a detached `Release <version>` commit and pushes only its tag. Check the resulting `Publish <version>` run. Do not dispatch a second run during normal publication.

1. `integrity` checks that the source resolves to the tag commit, the subject is `Release <tag>` and `packages/coding-agent/package.json` matches the tag. Build jobs use that verified commit.
2. `native-artifacts` builds the native bindings. Its macOS legs also build the SQLite library the macOS archives ship (`scripts/build-macos-sqlite.sh`). `build` packs the npm tarballs and builds release archives and notes. It then checks that people who update in place from an earlier release keep a working installation. It compares the packed packages with the releases recorded in `packages/coding-agent/in-place-update/`, the newest release on npm before this one and the newest stable release on npm. The newest release is often a prerelease, while most people update from the newest stable one. The check downloads the releases from npm and fails if npm cannot be reached. `linux-binary-smoke`, `windows-binary-smoke`, `alpine-binary-smoke` and `macos-binary-smoke` test release binaries. The Windows smoke job also produces the Windows archives. The macOS smoke job runs both macOS archives from `build` on a Mac (Intel under Rosetta) and checks that `atomic storage status` reports the SQLite version pinned in `scripts/bundled-sqlite.json`.
3. `stage-github-release` waits for the build and smoke jobs. It stages the archives and `SHA256SUMS` in a verified draft. It does not change a public release.
4. `publish-npm` uses OIDC and provenance. It publishes the native leaves before their dependents and `@bastani/atomic` last. It skips versions already on npm.
5. `publish-github-release` makes the draft public only after npm succeeds. `register-published-version` then records the published version using a tag-scoped OIDC token.

Tags have no `v` prefix. A stable tag such as `0.9.10` publishes to npm `latest` and becomes the latest GitHub Release. An alpha tag such as `0.9.10-alpha.1` publishes to npm `next` and becomes a GitHub prerelease.

### Docs site changelog

Update the [docs site changelog](https://docs.bastani.ai/changelog) in the same pull request as the release notes. Write the summary in `packages/coding-agent/CHANGELOG.md`. Then run these commands at the repository root:

```sh
bun run scripts/sync-changelog-docs.ts
npm run docs:check --workspace=@bastani/atomic
```

The first command updates `packages/coding-agent/docs/changelog.mdx`. Review and commit it with the notes. Release pull requests may change package changelogs and this generated page, but no other files.

When the page is current, `docs:check` prints `changelog.mdx matches CHANGELOG.md.`, checks the site's links, and checks that the docs name only settings, commands, and variables the code has (see [Check docs against the code](../CONTRIBUTING.md#check-docs-against-the-code)). If the page is out of date, run the first command again instead of editing it by hand. Do the same if a docs change moves or removes a page that a release summary links to, and commit the regenerated page if it changes.

The site uses the files on `main`, so new notes can appear before the release is available on npm and GitHub. If publication fails, follow the [release recovery steps](#recovering-a-failed-publication). If the release is abandoned, open a pull request to revert both the notes and the generated page. Do not move or delete a release tag.

### Registering a new package name

A maintainer must publish the first version of a new public package by hand. Run `npm publish --access public` from the prepared package directory. Then set its npm trusted publisher to repository `bastani-inc/atomic`, workflow `publish.yml` and environment `npm-publish`. Do not add a static npm token. See `packages` and `requires_registered_name` in the `publish-npm` job for the payload and names the workflow may skip until registered.

## Direct release trigger and recovery

A tag push starts `publish.yml` directly. Recover a failed release before cutting another on the same channel. Retrying an older release after a newer one has shipped can move `latest` or `next` backwards. Never delete, recreate or move a release tag.

### Dry run

A dry run builds and smokes every release archive from a branch, without a tag, and stages or publishes nothing. It runs the native artifacts (with the macOS SQLite library), the payload build and every smoke job, including `macos-binary-smoke`, then stops before `stage-github-release`. It does not wait for a publication or hold one up. Pass the branch as `source_ref` and its package version as `tag`. That version is `0.0.0` on `main`, so the dry run skips the release notes and the in-place update checks, which need a released version. To start a dry run from `main`, run the following command:

```sh
gh workflow run publish.yml --ref main -f tag=0.0.0 -f source_ref=main -f dry_run=true
```

### Recovering a failed publication

1. Start with **Re-run failed jobs** on the failed run. A successfully staged draft stays in place, and npm skips versions it already serves. To rerun the failed jobs from a terminal, run the following command:

   ```sh
   gh run rerun RUN_ID --failed
   ```

   Replace `RUN_ID` with the ID of the failed `publish.yml` run.

2. If GitHub has no draft or public release and the workflow needs no fix, dispatch a full run at the original tag. It rebuilds and stages the draft again. Run the following command:

   ```sh
   gh workflow run publish.yml --ref TAG -f tag=TAG
   ```

   Replace `TAG` with the release tag, such as `0.9.10`.

3. If recovery needs a workflow fix, dispatch from the reviewed branch with the fix and pass the original tag. `--ref` selects the workflow definition. Leave `source_ref` unset so the original tag selects the source. An explicit `source_ref` must resolve to the same tag commit. Run the following command:

   ```sh
   gh workflow run publish.yml --ref FIXED_BRANCH -f tag=TAG
   ```

   Replace `FIXED_BRANCH` with the reviewed branch that has the workflow fix, and `TAG` with the original release tag.

   If this dispatch stages a new draft, continue from that run instead of rerunning an older one.

The version registry accepts only tag-ref runs. A branch dispatch can publish to npm and GitHub but cannot register the version. If only `register-published-version` fails, rerun it on a run at the tag. If the registration workflow at the tag is broken, fix it in a later tagged release. Do not change the tag or loosen the OIDC check.

## Maintaining CI

Keep third-party actions pinned to full commit SHAs. Validate workflow changes with YAML parsing, actionlint, maintainer review and a hosted run on the exact PR head. Do not write tests that duplicate workflow YAML. Keep product and release-tooling tests.

### Node.js version

The root `package.json` `engines.node` is the one source for the Node.js version. Every `actions/setup-node` step and `.atomic/blueprint.yaml` read it with `node-version-file`. Jobs with a sparse `release-tooling` checkout read `release-tooling/package.json`. CI therefore runs the newest Node.js release that satisfies the floor. The root and every published package declare the same `engines.node`. The only exception is the Mintlify step in `static-checks`, which switches to the newest Node 24 release because Mintlify refuses Node 25 and later.

`test/ci/node-version-source.test.ts` enforces these rules.

### Dependabot

[Dependabot](../.github/dependabot.yml) and the committed [`.npmrc`](../.npmrc) hold back versions younger than two days: `cooldown.default-days: 2` on every ecosystem and `min-release-age=2`. Security updates are not delayed. To install a fix younger than that by hand, pass `--min-release-age=0` to that one `npm install`. Scripts that fetch Atomic's own published releases, such as `scripts/in-place-update-exports.mjs`, which checks a build against the release published minutes earlier, pass it too. Dependabot ignores only the packages that a root `package.json` `overrides` entry pins (`@types/node`, `brace-expansion`, `semver` and `typebox`), because the override decides the version that installs. Move those by editing the override. `test/ci/dependabot-policy-contract.test.ts` enforces both rules.
