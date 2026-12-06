# Subagent start benchmark

Measures how long a new subagent, a forked subagent, and a resumed subagent take to start while other subagents keep the
engine busy. Use it to check a change to subagent startup, session storage or the engine's event loop under load.

Each probe is timed from the end of the parent's model response that carries the `subagent` call to the child's first
model request. The run uses the built CLI in RPC mode and a scripted loopback model, so the time is Atomic's own.

## Before you begin

- Build the CLI: `npm run build`, then `npm run build:binary --workspace=@bastani/atomic`, or use any `atomic`
  executable.
- Use a Linux or macOS machine with Git and at least 8 CPU cores. A run with 100 busy subagents keeps about 2 cores busy.

## Run the benchmark

1. Run one cell of the matrix:

   ```sh
   bun run scripts/perf/subagent-start/run.ts --bin packages/coding-agent/dist/atomic --label main-b100 \
     --busy 100 --rounds 4 --root /tmp/subagent-start/main-b100 --out /tmp/subagent-start-results/main-b100
   ```

2. Run the same cell with the other build, and compare the medians the two runs print last.

| Option | Default | What it sets |
| --- | ---: | --- |
| `--bin PATH` | required | The `atomic` executable to measure |
| `--label NAME` | `run` | The name each result line carries |
| `--busy N` | `0` | Busy subagents. Each turn streams 3 deltas `--busy-interval` ms apart, then runs a background `bash` every second turn, sends a progress message every 10 turns, and otherwise reads a file |
| `--busy-interval MS` | `300` | Time between a busy subagent's deltas |
| `--busy-deltas N` | `3` | Deltas per busy turn |
| `--big-turns N` | `300` | Turns of the child that resume probes resume. Each turn runs a `bash` command that prints `--big-bytes` bytes |
| `--big-bytes N` | `24000` | Output of each of those turns |
| `--files N` | `2000` | Files in the project's Git repository |
| `--worktrees N` | `0` | Linked worktrees of the project |
| `--rounds N` | `5` | Probes of each kind |
| `--kinds LIST` | `new,fork,resume` | Probe kinds, in the order each round runs them |
| `--root DIR` | required | Where the run's home, project, and session store go |
| `--out DIR` | required | Where the results go |
| `--env LIST` | none | Extra environment variables for the CLI, as `NAME=VALUE` pairs separated by commas |

Confirm that the run's last line names a median for each kind and that it exits with status 0. A `null` median means no
probe of that kind reached its child, and the run exits with status 1; `driver.log` and `stderr.log` in `--out` say why.
A missing `--bin`, `--root`, or `--out` exits with status 2 before anything starts.

## Results it writes

| File | Holds |
| --- | --- |
| `probes.jsonl` | One line per probe: `kind`, `round`, `busy`, `emitToFirstRequestMs`, `emitToToolResultMs` |
| `summary.json` | The run's options, the request counts, the median per kind, and every probe |
| `events.jsonl` | When each probe was emitted, answered, and first requested, as the model server saw it |
| `driver.log` | Progress of the run |
| `rpc.jsonl` | The CLI's RPC responses, agent start and end events, and errors |
| `stderr.log` | The CLI's standard error, when it wrote any |

## Results

32-vCPU Linux VM (Azure D32ads_v6), the CLI built from `main` at 36a88a9a3f, 300 turns of 24 KB output for the resumed
child, a 20,000-file repository with 4 worktrees, median of 4 probes, in milliseconds
([#7133](https://github.com/bastani-inc/atomic/issues/7133)):

| Busy subagents | New | Fork | Resume |
| ---: | ---: | ---: | ---: |
| 0 | 130 | 164 | 248 |
| 50 | 821 | 1,547 | 1,068 |
| 100 | 1,088 to 1,547 | 2,301 to 2,474 | 1,188 to 1,352 |
| 100, with 5 s turns | 207 | 483 | 380 |
| 200 | 1,293 | 2,160 | 1,578 |

## What's next

The unit test `test/unit/subagent-start-cost.test.ts` checks the work a start does that grows with load and history:
reads of the child's history and the saves it waits for before its first request.
