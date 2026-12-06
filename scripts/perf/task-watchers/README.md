# Task watcher benchmark

Measures what idle sessions' task watchers cost while another session keeps the native task supervisor busy. Use it
to check a change to how task watchers wake and drain (the native `watchOwnerTaskChanges`, `watchOwnerTasks`,
`drainOwnerTasks` and `ownerTasksChanged`, and `TaskSubscription` in `packages/coding-agent/src/core/tasks/supervisor.ts`).

## Run the benchmark

Build the checkout (`npm run build`), then run:

```sh
bun run scripts/perf/task-watchers/benchmark.ts --watchers 10,100,400 --seconds 5 --events-per-second 2000
```

| Option | Default | What it sets |
| --- | ---: | --- |
| `--watchers LIST` | `10,100,400` | Idle sessions to open, one row each. Each session's task host keeps its own watchers |
| `--seconds N` | `5` | Length of each measured window |
| `--events-per-second N` | `2000` | Tasks the busy session admits per second, one event each |

## What it reports

The busy session runs alone first; its CPU time is the baseline. For each row:

| Column | Meaning |
| --- | --- |
| `drains/s` | Drains the idle sessions' watchers ran: none of them has anything new |
| `checks/s` | "Anything new?" checks they ran instead |
| `main thread in drains and checks` | Share of wall time the main thread spent in those calls |
| `CPU over the busy session alone` | The process's extra CPU time, all threads, native wake loops included |

## Results

32-vCPU Linux VM (Azure D32ads_v6), `main` at 441b9bbfdf and the change that wakes watchers only on news
([#7133](https://github.com/bastani-inc/atomic/issues/7133)), 2,000 busy events per second:

| Idle sessions | `main` drains/s | `main` main thread | Change drains/s | Change checks/s | Change main thread |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 794 | 0.3% | 0 | 20 | 0.0% |
| 100 | 7,486 | 2.5% | 0 | 200 | 0.0% |
| 400 | 28,699 | 13.2% | 0 | 800 | 0.1% |
