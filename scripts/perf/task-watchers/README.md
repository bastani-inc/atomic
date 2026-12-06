# Task watcher benchmark

Measures what idle sessions' task watchers cost while another session keeps the native task supervisor busy. Use it
to check a change to how task watchers wake and drain: the native `watchOwnerTaskChanges`, `watchOwnerTasks`,
`drainOwnerTasks`, and `ownerTasksChanged`, and `TaskSubscription` in
`packages/coding-agent/src/core/tasks/supervisor.ts`.

## Before you begin

- Use a checkout of this repository on Linux or macOS, with Bun 1.4.5 or later on your `PATH`.
- Build it with `npm run build`, which also builds the native module the benchmark loads.
- To compare with another build, such as `main`, have a second checkout of that build, built with `npm run build` too.

## Run the benchmark

1. From the repository root, run:

   ```sh
   bun run scripts/perf/task-watchers/benchmark.ts --watchers 10,100,400 --seconds 5 --events-per-second 2000
   ```

2. To measure the other build, copy the benchmark into its checkout, where it loads that checkout's code and native
   module (OTHER_CHECKOUT is that checkout's root):

   ```sh
   mkdir -p OTHER_CHECKOUT/scripts/perf/task-watchers
   cp scripts/perf/task-watchers/benchmark.ts OTHER_CHECKOUT/scripts/perf/task-watchers/
   ```

3. From OTHER_CHECKOUT, run the command of step 1, and compare the rows with the same number of idle sessions.

Confirm that each run prints a `busy session alone` line, then a table with one row for each `--watchers` count, and
exits with status 0. A wrong or unknown option exits with status 2 and prints the usage, which `--help` also prints. A build
without `ownerTasksChanged`, such as `main` before this benchmark, reports `checks/s` as 0.

| Option | Default | What it sets |
| --- | ---: | --- |
| `--watchers LIST` | `10,100,400` | Idle sessions to open, one row each. Each session's task host keeps its own watchers |
| `--seconds N` | `5` | Length of each measured window, in seconds |
| `--events-per-second N` | `2000` | Tasks the busy session admits per second, one event each |

## What it reports

The busy session runs alone first; its CPU time is the baseline. Each row then reports:

| Column | Meaning |
| --- | --- |
| `idle sessions` | Idle sessions open in the measured window |
| `drains/s` | Drains the idle sessions' watchers ran, though none of them has anything new |
| `checks/s` | "Anything new?" checks they ran instead |
| `main thread in drains and checks` | Share of wall time the main thread spent in those calls |
| `CPU over the busy session alone` | The process's extra CPU time on all threads, native wake loops included |

## Results

32-vCPU Linux VM (Azure D32ads_v6), `main` at 441b9bbfdf and the change that wakes watchers only on news
([#7133](https://github.com/bastani-inc/atomic/issues/7133)), 2,000 busy events per second:

| Idle sessions | `main` drains/s | `main` main thread | Change drains/s | Change checks/s | Change main thread |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 794 | 0.3% | 0 | 20 | 0.0% |
| 100 | 7,486 | 2.5% | 0 | 200 | 0.0% |
| 400 | 28,699 | 13.2% | 0 | 800 | 0.1% |

## What's next

Read [#7133](https://github.com/bastani-inc/atomic/issues/7133) for the engine profile behind this benchmark and the
other changes that make subagent starts independent of load.
