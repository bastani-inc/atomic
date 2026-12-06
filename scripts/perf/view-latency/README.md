# View latency benchmark

Use this benchmark when you change how Atomic draws its terminal views and want to know whether keys still feel fast with many background subagents running. It measures how long a key takes to change what the terminal shows in the main chat, the agent panel, `/tasks`, and a subagent's chat, while 10 to 200 subagents stream. It runs a built Atomic CLI in a real pseudo-terminal against a loopback model server, so it measures the host process, the engine process, and the frames between them. It doesn't measure a real model provider's latency, and its numbers hold only for the machine that produced them.

## Before you begin

You need:

- The tools that [Atomic development setup](../../../DEV_SETUP.md#before-you-begin) lists: Node.js, Bun, and Rust.
- A checkout with its dependencies installed and Atomic built. The benchmark runs that checkout's `packages/coding-agent/dist/cli.js`.
- A machine where nothing else competes for the CPU cores the benchmark uses: a 200-subagent run keeps several cores busy for a few minutes. The results on this page come from Linux.

## Run the benchmark

1. In the checkout you want to measure, install the dependencies and build Atomic:

   ```sh
   npm ci --ignore-scripts
   npm run build
   ```

2. From any checkout that has this script and its dependencies installed, run the benchmark against the built checkout:

   ```sh
   bun run scripts/perf/view-latency/benchmark.ts --repo ATOMIC_CHECKOUT --scroll --subagents 100 --shells 0 \
     --entries 800 --cols 160 --rows 28 --keys 40 --key-interval-ms 35 --delta-interval-ms 120 \
     --deltas-per-turn 30 --warmup-ms 3500 --label after-100 --out /tmp/viewlat-after-100.json
   ```

   Replace `ATOMIC_CHECKOUT` with the path of the built checkout from step 1. Change `--subagents` to measure another load.

3. Confirm that the run succeeded: it exits with status 0 and prints one line that starts with `VIEWLAT-RESULT`. In that line, and in the file that `--out` names, `missed` is 0 for each view's `keystroke`.

A short run with 2 subagents, `--entries 100`, and `--keys 10` checks that your setup works. A 100- or 200-subagent run takes 2 to 4 minutes.

To see every option, run the following command:

```sh
bun run scripts/perf/view-latency/benchmark.ts --help
```

The script refuses an unknown option or view name, and a `--repo` without a built CLI, with exit status 2 and the usage text.

## Compare two builds

1. Build the base and the change in two checkouts, as in step 1 of the previous section.
2. Run the same command against each checkout. Change only `--repo`, `--label`, and `--out`.
3. On Linux, pin both runs to the same CPUs, for example by starting each command with `taskset -c 4-9`.
4. Compare the `p50` and `p95` of each view's `keystroke` between the two result files.

## What the benchmark does

The script seeds a session of `--entries` entries, resumes it, and asks the main agent to launch `--subagents` background subagents and `--shells` background shells. Each subagent forks the main session and streams without end: `--deltas-per-turn` text deltas a turn, one every `--delta-interval-ms`, then a `read` tool call that starts its next turn. When every subagent has sent its first request, the main agent streams too.

`--views` picks the views to measure, in order. With `--scroll`, the default is `main,panel-list,tasks,subagent`:

| View | What the keys do |
| --- | --- |
| `main` | Page Up and Page Down through the main chat, with the agent panel collapsed |
| `panel-list` | Down and Up through the focused agent panel's rows |
| `tasks` | Down and Up through the `/tasks` list |
| `subagent` | Page Up and Page Down through a subagent's chat, opened from `/tasks` |

A sample counts only when the selected row or the visible history changes after the key. A key whose change doesn't appear within 5 seconds counts as missed. Without `--scroll`, the chat views type into the prompt instead.

## Read the results

For each view, the result reports these fields:

| Field | Meaning |
| --- | --- |
| `keystroke` | Key-to-paint latency in milliseconds: sample count, missed keys, `p50`, `p90`, `p95`, `p99`, and `max` |
| `stream` | Latency from a model delta to its paint, for the view's live stream; absent for the list views |
| `loop` | For each Atomic process, such as the host and the engine, during the view's window: its event-loop delay (`p50`, `p99`, `max`, `mean`), the share of the window its main thread was busy (`busy`, 0 to 1), and the CPU time it used (`cpuMs`) |
| `paints` | Frames the terminal finished while the keys ran |
| `emittedDeltas` | Model deltas the server sent while the keys ran |

`--profile-dir` also writes a CPU profile of each process for each view's window. Profiling slows the processes, so take latencies from a run without it.

`--memory-file FILE` records each process's memory at the end of every window, including the `-leave` windows, as one JSON line per process and window. Each line has the process's `pid`, `role` and `window`, then `heapUsed`, `rss`, `arrayBuffers` and `external` in bytes, read before a forced full garbage collection, and the same four after it as `heapUsedAfterGc`, `rssAfterGc`, `arrayBuffersAfterGc` and `externalAfterGc`. The benchmark empties the file when it starts, and refuses a `--memory-file` that is the `--out` file under another name. To compare what two builds keep, read the after-collection fields of the engine's last window, `<label>-subagent-leave` with the default `--scroll` views. The forced collections slow the processes, so take latencies from a run without it:

```sh
bun run scripts/perf/view-latency/benchmark.ts --scroll --subagents 200 --shells 0 --label after \
  --out /tmp/viewlat-after.json --memory-file /tmp/viewlat-after-memory.jsonl
jq -c 'select(.role == "engine" and .window == "after-subagent-leave") | {pid, heapUsedAfterGc, rssAfterGc}' \
  /tmp/viewlat-after-memory.jsonl
```

## Results

The following table shows key-to-paint latency in milliseconds, as p50 / p95 of 40 keys for each view, from the command in [Run the benchmark](#run-the-benchmark) with `--subagents` set to each count. The runs used a Linux x86-64 virtual machine (Intel Xeon 6973P-C), with the benchmark and both Atomic processes pinned to the same 6 CPUs, Node.js 24.22.0, and Bun 1.4.5. `before` is `origin/main` at commit `870d42cbd7`, and `after` adds the changes of [pull request #7120](https://github.com/bastani-inc/atomic/pull/7120). Every key of every run painted; none was missed.

| Subagents | Build | Main chat | Agent panel | `/tasks` | Subagent chat |
| ---: | --- | ---: | ---: | ---: | ---: |
| 10 | before | 5.0 / 15.1 | 1.5 / 2.1 | 2.0 / 5.8 | 9.7 / 25.3 |
| 10 | after | 2.5 / 13.6 | 1.6 / 2.0 | 2.2 / 6.3 | 10.7 / 26.3 |
| 50 | before | 3.4 / 13.8 | 1.5 / 8.0 | 2.6 / 12.3 | 10.7 / 24.5 |
| 50 | after | 2.1 / 13.7 | 1.6 / 2.0 | 2.1 / 8.4 | 11.0 / 25.1 |
| 100 | before | 10.1 / 15.5 | 13.8 / 32.5 | 10.2 / 33.3 | 25.1 / 48.4 |
| 100 | after | 2.5 / 14.6 | 2.2 / 12.4 | 2.3 / 15.5 | 10.7 / 25.5 |
| 200 | before | 9.9 / 14.7 | 65.9 / 113.7 | 48.5 / 171.2 | 39.4 / 71.8 |
| 200 | after | 10.8 / 15.1 | 15.8 / 122.6 | 21.4 / 116.8 | 24.4 / 108.6 |

The host process draws the main chat and answers its keys itself, so the main chat's numbers stay flat. The engine process draws the agent panel, `/tasks`, and a subagent's chat, and it also runs every subagent. With 100 subagents, the agent panel and `/tasks` answer as fast as the main chat, and a subagent's chat answers as fast as it does with 10 subagents, because its keys make a round trip to the engine at any load.

At 200 subagents, the engine spends nearly all its time on the subagents' own work, such as building each turn's request from the forked session. Its event-loop delay p99 stays near 70 to 90 ms in both builds, so the slowest keys still wait that long. The `after` build also handled 2.6 to 4.4 times as many model deltas in the same windows, for example 3,263 against 846 in the agent panel's window, so the 200-subagent rows don't compare like for like.
