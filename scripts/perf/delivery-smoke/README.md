# Delivery smoke

Use this smoke to check that a built Atomic binary still keeps its delivery and memory guarantees under load, before you release it. It runs the binary for 10 minutes with 20 background subagents against a scripted loopback model whose 65,536-token context window the main session fills, so Atomic compacts it as it would with a real model. Then it checks that shell notices, steers, and Intercom messages arrive once and in order, that the engine's memory stays flat, and that history searches stay off the engine's own thread. It exits with status 1 when any check fails.

The [Delivery smoke workflow](../../../.github/workflows/delivery-smoke.yml) runs it every night on `main` (see the [CI guide](../../../docs/ci.md#delivery-smoke)). Run it yourself to test a fix for one of these guarantees, or to change the smoke. It doesn't measure a real model provider's latency, and it doesn't replace a long load test with 100 or more subagents. It runs on Linux, macOS, and Windows with the same checks and bounds; see [What each platform reports](#what-each-platform-reports).

## Before you begin

You need:

- A Linux x64, macOS arm64, or Windows x64 machine with the tools that [Atomic development setup](../../../DEV_SETUP.md#before-you-begin) lists: Node.js, Bun, and Rust. On macOS, you also need the Xcode command line tools, because the build compiles the SQLite library that the macOS archive ships. On Windows, you also need Git for Windows: run every command below in Git Bash, which Atomic also runs its shells in. On a fresh Windows machine, also exclude the checkout, the npm, Bun, Cargo, and rustup caches, and your temp folder from Microsoft Defender's real-time scanning, or keep them on a Dev Drive: the scanning can slow `npm ci` from about a minute to 18, and its CPU use during the run can move `D5`.
- A checkout with its dependencies installed and Atomic built, as in [Build](../../../DEV_SETUP.md#build).
- About 8 CPU cores that nothing else uses for 11 minutes. The `D5` check measures how much of one core the engine's own thread uses, so a busy machine can fail it.

## Run the smoke

These steps use the Linux archive. On macOS, replace `linux-x64` with `darwin-arm64`; on Windows, follow [Run the smoke on Windows](#run-the-smoke-on-windows) instead.

1. Build the release archive from your built checkout:

   ```sh
   ./scripts/build-binaries.sh --skip-deps --skip-install --offline-model-data --platform linux-x64
   ```

   The archive is `packages/coding-agent/binaries/atomic-linux-x64.tar.gz`.

2. Unpack the archive into a new folder:

   ```sh
   mkdir -p /tmp/atomic-smoke-binary
   tar -xzf packages/coding-agent/binaries/atomic-linux-x64.tar.gz -C /tmp/atomic-smoke-binary
   ```

3. Run the smoke on the unpacked binary:

   ```sh
   bun run scripts/perf/delivery-smoke/smoke.ts --bin /tmp/atomic-smoke-binary/atomic/atomic \
     --out /tmp/atomic-smoke-out
   ```

   The run takes about 11 minutes. It prints a progress line each minute, then one line for each check.

4. Confirm that the smoke passed:

   - The command exits with status 0, and its last line starts with `delivery smoke PASS`.
   - `/tmp/atomic-smoke-out/summary.md` shows `✅ PASS` in every row, except a check that fails as expected (see [Checks expected to fail](#checks-expected-to-fail)), which shows `🟡 FAIL, expected`.

### Run the smoke on Windows

In Git Bash, from your built checkout:

1. Build the Windows release archive:

   ```sh
   ./scripts/build-binaries.sh --skip-deps --skip-install --offline-model-data --platform windows-x64
   ```

   The archive is `packages/coding-agent/binaries/atomic-windows-x64.zip`.

2. Unpack the archive into a new folder with PowerShell's `Expand-Archive`:

   ```sh
   mkdir -p /tmp/atomic-smoke-binary
   powershell.exe -NoProfile -Command "Expand-Archive -Force packages/coding-agent/binaries/atomic-windows-x64.zip '$(cygpath -w /tmp/atomic-smoke-binary)'"
   ```

3. Run the smoke on the unpacked binary:

   ```sh
   bun run scripts/perf/delivery-smoke/smoke.ts --bin /tmp/atomic-smoke-binary/atomic.exe --out /tmp/atomic-smoke-out
   ```

4. Confirm that the smoke passed, as in step 4 of [Run the smoke](#run-the-smoke).

### See every option

To see every option, run the following command:

```sh
bun run scripts/perf/delivery-smoke/smoke.ts --help
```

The smoke refuses an unknown option, a number out of range, a `--bin` that doesn't run, or an `--out` folder that holds other files, with exit status 2 and the usage text. An `--out` folder from an earlier smoke is emptied before the run starts.

## Run the release gate

Before a release, the gate measures the engine's memory at release scale: 100 background subagents for 90 minutes with a 200,000-token window, with `D4` judged from minute 30. A second run with a 1,000,000-token window, where the main session never compacts, is reported but doesn't gate the release. You need the machine that [Before you begin](#before-you-begin) describes, free for about 3 hours for both runs.

1. Run the gate on the release candidate's binary, built and unpacked as in [Run the smoke](#run-the-smoke):

   ```sh
   bun run scripts/perf/delivery-smoke/smoke.ts --bin /tmp/atomic-smoke-binary/atomic/atomic \
     --out /tmp/atomic-gate-out --children 100 --minutes 90 --context-window 200000
   ```

2. Run the report run on the same binary:

   ```sh
   bun run scripts/perf/delivery-smoke/smoke.ts --bin /tmp/atomic-smoke-binary/atomic/atomic \
     --out /tmp/atomic-gate-report-out --children 100 --minutes 90 --context-window 1000000
   ```

   Each run takes about 92 minutes. To run them in CI instead, see [Delivery smoke](../../../docs/ci.md#delivery-smoke) in the CI guide.

3. Confirm that the gate passed: the first run exits with status 0, and its `D4` row in `/tmp/atomic-gate-out/summary.md` shows growth from minute 30 of at most 3.5 MB a minute.

## What each check means

Each run reports seven checks. A check that doesn't have the data to decide fails, so a run that did no work never passes.

| Check | Passes when | Bound |
| --- | --- | --- |
| `run` | Atomic keeps running until the run ends, every saved session imports, and the subagents launch and run shells. With a context window of 200,000 tokens or fewer, the main session also compacts at least once, so the run measures it releasing history. | At least 1 compaction |
| `engine` | One engine process serves the whole run. A second engine start means the first one stopped, and every subagent it ran restarted. | Exactly 1 start |
| `D1` | Every background shell's completion notice reaches the subagent that started it: none missing, none duplicated, none for a shell that no subagent started, and none out of the order the shells ended in. Every acknowledgement in the main session has its matching intent. | 0 of each |
| `D2` | Three steers typed into the main chat during a foreground tool call arrive once each, in the order typed, at the next tool boundary. A steer counts as arrived once any request to the model shows it, because a compaction can clear it from the context afterwards. | `STEER-1` within 2,000 ms of the tool's result |
| `D3` | The main session's broadcasts reach each subagent, and the subagents' progress messages reach the main session: none missing, none duplicated, and none out of order. A message counts as arrived once any of its recipient's requests to the model shows it, because a compaction can clear it from the context afterwards. | 0 of each |
| `D4` | The engine's heap after a full garbage collection, sampled once a minute, doesn't grow. A run shorter than an hour is judged from minute 3; a run of an hour or more from minute 30, after the engine's code has warmed up. The growth is fitted between the main session's compactions, so the memory a compaction frees doesn't hide growth. With `--heap-history`, as in the nightly job, it also fails a run that grows faster than the larger of 150% of the median of the last 7 recorded runs and that median plus 0.5 MB a minute. | 3.5 MB a minute per 100 subagents, and at least 3.5: 3.5 at 20 or 100 subagents, 7 at 200 |
| `D5` | History searches finish, and their matching leaves the engine's own thread mostly free. | At most 50% of one core |

## What each platform reports

Every platform runs the same seven checks with the same bounds. They differ only in how the smoke reads the engine's threads for `D5` and finds the run's processes to stop at the end, because each platform has its own tools for that.

| | Linux | macOS | Windows |
| --- | --- | --- | --- |
| `run`, `engine`, `D1` to `D4` | Reported | Reported | Reported |
| `D5`: the engine's own thread | Reported, from `/proc`: the thread whose ID is the process ID | Reported, from `ps -M`: the first thread it lists | Reported, from PowerShell's `Get-Process`: the thread that started first |
| `D5`: the engine's other threads | By name, with the worker threads that match history as `worker threads` | Together as `other threads`, because macOS doesn't name them | Together as `other threads`, because Windows doesn't name them |
| The run's processes at the end | The smoke stops every process whose home folder is the run's own, reading it again just before each signal | The smoke stops none: macOS can't stop a process only while it is still the one found, so the run's processes, found by the home folder in their environment, end on their own once Atomic is stopped | The smoke stops the Atomic processes that logged their start in the run's own event-loop log, and every process they started, each only while its creation time is still the one found. Windows can't read another process's home folder |

When the platform's tool can't read the engine's threads, `D5` fails and its row says why, instead of showing a share it didn't measure.

Some outcomes are reported but don't fail a check:

- `D1` doesn't count a notice as missing when its shell started within the last 2 minutes of the run, or when its subagent finished before the notice arrived.
- `D1` leaves out a launch that the per-session command limit refused, because that shell never ran.
- `D3` expects a broadcast only at a subagent that started at least 10 seconds before it and still sent a request 60 seconds or more after it. It expects a progress message only when the main session sent a request 60 seconds or more after it.
- `D3` accepts a send whose sender was told that it wasn't delivered.

With 100 subagents or more and the default 65,536-token window, the main session can compact more than once a minute. Then no two of `D4`'s heap samples fall between the same compactions, so `D4` has no growth to judge and fails, saying so. To measure the heap at that scale, start with `--context-window 200000`, as the release gate does, and raise it if `D4` still says so. Run for an hour or more, too: a shorter run is judged from minute 3, which at 100 subagents includes the heap's warm-up, and a run of an hour or more is judged from minute 30.

Each bound sits about halfway between what good and broken builds measured on the CI runner, with 20 subagents for 10 minutes. Builds without a heap leak grew their heap by 1.4 to 2.1 MB a minute, and builds with a known leak by 4.8 to 5.3 MB a minute. With compaction at its default and a 65,536-token window, a build without the leak grew 1.5 MB a minute while its main session compacted twice. Builds that match history off the engine's thread used 21% to 27% of a core on it, and builds that match on it used 80% to 83%. The bounds were set on Linux; with the same build, the macOS and Windows runners measured heap growth of 1.7 and 1.0 MB a minute and 11% and 28% of a core on the engine's own thread. A smaller machine or another `--children` value can move these numbers.

## Compare a run with earlier runs

The 3.5 MB a minute bound leaves room for a slow leak to grow under it. To catch one, pass `--heap-history FILE`. The file holds one JSON line for each earlier run, with its `D4` growth in MB a minute, and a run whose `D4` passes adds its own line. Once the file holds 7 runs, `D4` also fails a run that grows faster than its limit: the larger of 150% of the median of the last 7 and that median plus 0.5 MB a minute, so a median near zero doesn't fail a run on noise. A run at the limit passes. The summary names the limit and the median, for example `+2.5 MB/min is above the limit the last 7 nights set, +2.3 MB/min: the larger of 150% of their median, +1.5 MB/min, and that median plus 0.5`. A failing run isn't recorded, so a leak can't raise the median it is judged against.

Compare only runs of the same size on the same platform: each platform's nightly job keeps its own file, as the [CI guide](../../../docs/ci.md#delivery-smoke) describes.

## Checks expected to fail

A check that fails on `main` because of a known bug, while the change that fixes it is still open, is listed in `EXPECTED_FAILURES` in `checks.ts` with the bug and its fix. A run passes when each listed check fails and every other check passes. The job summary shows a listed check that fails as `🟡 FAIL, expected`, and the last line reads, for example, `delivery smoke PASS, with D3 failing as expected`.

A listed check that passes fails the run, and the summary says to remove it from `EXPECTED_FAILURES`. This happens when you run the smoke on the fix, or on `main` after the fix merges. In the change that fixes the bug, remove its entry, so a later regression of that guarantee turns the job red again.

To list a check while a known bug's fix is open, add an entry with the bug and the pull request that fixes it:

```ts
export const EXPECTED_FAILURES: ExpectedFailures = {
	D3: "progress updates that arrive in a burst never reach the main session's model (fixed by #PULL_REQUEST)",
};
```

Replace `PULL_REQUEST` with the fix's pull request number. Keep the list empty while every check passes on `main`.

## Read a failed run

The `--out` folder holds the verdict and the records behind it:

| File | What it holds |
| --- | --- |
| `summary.md` | One row for each check, with its verdict and numbers |
| `report.json` | The same results, the options, and all the evidence the checks read |
| `smoke.log` | The progress lines and the check lines that the smoke printed |
| `minutes.jsonl` | One line a minute: live subagents, requests, notice and search latencies, and tool errors with samples |
| `probe.jsonl` | One line a minute for each Atomic process: event-loop delay, memory, and, for the engine, the heap after a full collection |
| `threads.jsonl` | The engine's CPU seconds for each thread, every 5 seconds: by thread name on Linux, and as `MAIN` and `other` on macOS and Windows |
| `event-loop-blocks.jsonl` | Atomic's own event-loop log: each process's start, and any stall of 50 ms or longer, or of `--block-ms`. With `--stacks`, each stall also lists its busiest sampled frames as `hotFrames`: few or none for a stall with few samples, and none when a process's start record says `stacks` is `unavailable`. With `--profile`, each process also logs a `profile` line for each window of profiler samples, up to 5 seconds long, with the frames it spent the most time in, by self time and inclusive |
| `screens.txt` | The terminal at launch, after the steers, and at the end |
| `import.log` | The output of each saved-session import |
| `events.jsonl` | Launches and errors of the scripted model server |

To keep the Atomic home folder and the imported sessions for a closer look, run the smoke again with `--keep`. The smoke prints where it kept them.

## How the smoke runs

The smoke writes 60 saved sessions of 40 turns each and imports them, so the subagents have history to search. Then it starts the binary in a pseudo-terminal with a home folder of its own and a scripted model on a loopback port. The home folder is in a new folder in the system's temp folder, or in `/tmp` on macOS, where a path in the per-user temp folder is too long for Atomic's Intercom socket. Atomic gets only `PATH`, `SHELL`, `LANG`, `USER`, and `LOGNAME` from your environment, so no provider key or token reaches it. On Windows, it gets `PATH` and the system variables that a program needs to start and to find Git Bash, such as `SystemRoot` and `ProgramFiles`, and its `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TEMP`, and `TMP` point into the run's own folder.

The model's context window is `--context-window` tokens, and it reports about one prompt token for every 4 bytes of each request, as a real model's usage grows with the conversation. Atomic's compaction runs at its default, so a session whose context nears the window compacts, and the smoke recognises a subagent whose context a compaction cleared by the session that each request names.

The main session launches `--children` background subagents and relaunches each one when it finishes, after 1.5 to 3 minutes. Each subagent's turn streams five text deltas over 5 seconds, then calls tools:

- A background `bash` command every second turn that prints a marker when it ends.
- A `contact_supervisor` progress message every 12th turn.
- A background `history://` search every 6th turn: about half search for two words, and the rest for a pattern such as `word\d+ \w*word`.
- A `read` otherwise.

The main session broadcasts to every subagent once a minute. At minute 2, it starts a turn that runs `sleep 8` in the foreground, and the smoke types `STEER-1`, `STEER-2`, and `STEER-3` while it runs.

When the run ends, the smoke stops the run's processes, as [What each platform reports](#what-each-platform-reports) describes, reads the session store, and judges the run. It never stops another Atomic process on the machine, even one that runs the same binary. It waits up to 30 seconds for the run's processes to end, logs how many it stopped, and logs any that still run then, with their process IDs, without stopping them.

## What's next

- To change a check or a bound, edit `checks.ts` and run its tests with `npm run test:unit -- test/unit/delivery-smoke-checks.test.ts`.
- When your change fixes a bug listed in `EXPECTED_FAILURES`, remove its entry in the same change. Then run the smoke on your branch, and confirm that the fixed check passes and the run exits with status 0.
- To run the smoke on a branch in CI, see [Delivery smoke](../../../docs/ci.md#delivery-smoke) in the CI guide.
