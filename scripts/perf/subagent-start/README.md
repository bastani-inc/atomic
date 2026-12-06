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

2. Run the same cell with the other build, with its own `--root` and `--out` (OTHER_CHECKOUT is that build's
   repository):

   ```sh
   bun run scripts/perf/subagent-start/run.ts --bin OTHER_CHECKOUT/packages/coding-agent/dist/atomic --label other-b100 \
     --busy 100 --rounds 4 --root /tmp/subagent-start/other-b100 --out /tmp/subagent-start-results/other-b100
   ```

3. Compare the medians the two runs print last.

| Option | Default | What it sets |
| --- | ---: | --- |
| `--bin PATH` | required | The `atomic` executable to measure |
| `--label NAME` | `run` | The name each result line carries |
| `--busy N` | `0` | Busy subagents. Each turn streams 3 deltas `--busy-interval` ms apart, then runs a background `bash` every second turn, sends a progress message every 10 turns, and otherwise reads a file |
| `--busy-interval MS` | `300` | Time between a busy subagent's deltas |
| `--busy-deltas N` | `3` | Deltas per busy turn |
| `--big-turns N` | `300` | Turns of the child that resume probes resume. Each turn runs a `bash` command that prints `--big-bytes` bytes |
| `--big-bytes N` | `24000` | Output of each of those turns |
| `--files N` | `2000` | Source files in the project's Git repository, besides the two text files the agents read |
| `--worktrees N` | `0` | Linked worktrees of the project |
| `--rounds N` | `5` | Probes of each kind |
| `--kinds LIST` | `new,fork,resume` | Probe kinds, in the order each round runs them |
| `--root DIR` | required | Where the run's home, project, and session store go |
| `--out DIR` | required | Where the results go |
| `--env LIST` | none | Extra environment variables for the CLI, as `NAME=VALUE` pairs separated by commas |

Confirm that the run's last line names a median for each kind and that it exits with status 0. A median is the middle
probe time, or the mean of the two middle times when a kind has an even number of probes.

The run takes no probe until every busy subagent is running and the long-history child has finished its turns, which
the resume probes then resume. Before and during every probe it checks that every busy subagent still made a model
request in the last 30 seconds, and it stops at the first probe that fails. It exits with status 1, and `driver.log`
names the reason, when:

- the load does not come up within 15 minutes, or drops while the run takes its probes;
- a probe's child makes no model request within 15 minutes;
- `atomic` exits or cannot start.

`stderr.log` holds what `atomic` printed. A missing `--bin`, `--root`, or `--out` exits with status 2 before anything
starts.

## Results it writes

| File | Holds |
| --- | --- |
| `probes.jsonl` | One line per probe: `kind`, `round`, `busy`, `emitToFirstRequestMs`, `emitToToolResultMs` |
| `summary.json` | The run's options, the request counts, `complete` (and `failure` when it is `false`), the median per kind, and every probe |
| `events.jsonl` | When each probe was emitted, answered, and first requested, as the model server saw it |
| `driver.log` | Progress of the run |
| `rpc.jsonl` | The CLI's RPC responses, agent start and end events, and errors |
| `stderr.log` | The CLI's standard error, when it wrote any |

## Results

32-vCPU Linux VM (Azure D32ads_v6), 300 turns of 24 KB output for the resumed child, a 20,000-file repository with 4
worktrees, median of 4 probes of each kind, in milliseconds
([#7133](https://github.com/bastani-inc/atomic/issues/7133)). `main` is the CLI built from `main` at 36a88a9a3f;
"timed" is the same commit with log lines added that time each phase of a start.

| Busy subagents | Build | New | Fork | Resume |
| ---: | --- | ---: | ---: | ---: |
| 0 | timed | 130 | 164 | 248 |
| 50 | timed | 821 | 1,547 | 1,068 |
| 100 | `main` | 1,412 | 2,474 | 1,188 |
| 100 | timed, 2 runs | 1,088 and 1,314 | 2,326 and 2,470 | 1,300 and 1,392 |
| 100, with 5 s turns | timed | 207 | 483 | 380 |
| 200 | timed | 1,293 | 2,160 | 1,578 (3 probes) |

## What's next

The unit test `test/unit/subagent-start-cost.test.ts` checks the work a start does that grows with load and history:
the reads of the child's history that start, and the saves of its session that complete, before its first request.
