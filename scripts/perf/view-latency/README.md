# View latency benchmark

Measures how long a key takes to change what the terminal shows, in the main chat and in the views of background subagents, while many subagents stream. It drives the built CLI in a real pseudo-terminal against a loopback model server, so it measures the whole path: the host process, the engine process, and the frames between them.

```sh
bun run scripts/perf/view-latency/benchmark.ts --repo "$ATOMIC_CHECKOUT" --scroll --subagents 100 --shells 0 \
  --entries 800 --cols 160 --rows 28 --keys 40 --key-interval-ms 35 --delta-interval-ms 120 \
  --deltas-per-turn 30 --warmup-ms 3500 --label after-100 --out /tmp/viewlat-after-100.json
```

`--repo` names a built checkout (`npm run build`); the script runs that checkout's `packages/coding-agent/dist/cli.js`. Build the base and the change in two checkouts and run the same command on each. Pin both runs to the same CPUs (for example with `taskset -c 4-9`) on an otherwise idle machine, and run the large counts on a machine where nothing else competes for those CPUs.

## Load

The script seeds a session of `--entries` entries, resumes it, and asks the main agent to launch `--subagents` background subagents and `--shells` background shells. Each subagent forks the main session and streams without end: `--deltas-per-turn` text deltas a turn, one every `--delta-interval-ms`, then a `read` tool call that starts its next turn. Once every subagent has sent its first request, the main agent streams too.

## Views and keys

`--views` picks the views, in order. With `--scroll` the default is `main,panel-list,tasks,subagent`:

| View | What the keys do |
| --- | --- |
| `main` | Page Up and Page Down through the main chat, with the agent panel collapsed |
| `panel-list` | Down and Up through the focused agent panel's rows |
| `tasks` | Down and Up through the `/tasks` list |
| `subagent` | Page Up and Page Down through a subagent's chat, opened from `/tasks` |

A sample counts only when the selected row or the visible history changes after the key; a key whose change does not appear within 5 seconds counts as missed. Without `--scroll`, the chat views type into the prompt instead.

## Output

The script prints `VIEWLAT-RESULT {...}` and writes the same JSON to `--out`. For each view it reports key-to-paint percentiles (`keystroke`), stream-to-paint percentiles for the view's live stream (`stream`), the event-loop delay of the host and the engine during the view's window (`loop`), the frames the terminal finished (`paints`) and the model deltas the server sent while the keys ran (`emittedDeltas`). `--profile-dir` also writes a CPU profile of each process per window; take latencies from a run without it.

## Results

Key-to-paint latency in milliseconds, p50 / p95 of 40 keys per view, with the command above and `--subagents` set to each count. Linux x86-64 virtual machine (Intel Xeon 6973P-C), the benchmark and both Atomic processes pinned to the same 6 CPUs, Node.js 24.22.0, Bun 1.4.5. `before` is `origin/main` at `870d42cbd7`, `after` adds the changes of the pull request that added this page. Every key of every run painted; none was missed.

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

The host draws the main chat and answers its keys itself, so its numbers stay flat. The agent panel, `/tasks` and a subagent's chat are drawn by the engine process, which also runs every subagent. With 100 subagents the panel and `/tasks` now answer as fast as the main chat, and a subagent's chat as fast as it does with 10 subagents: its keys make a round trip to the engine at any load. Before, every progress report of one subagent made the engine look up and list every subagent, redraw every row of the launch card, and read the open chat's status several times.

At 200 subagents the engine is busy with the subagents' own work, such as building each turn's request from the forked session, for nearly all of the time: its event-loop delay p99 stays near 70 to 90 ms with and without these changes, so the slowest keys still wait that long. With these changes the engine kept up with 2.6 to 4.4 times as many model deltas in the same windows (3,263 against 846 in the agent panel's), which is why the 200-subagent rows do not compare like for like.
