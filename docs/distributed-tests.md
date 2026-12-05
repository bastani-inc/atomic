# Distributed tests on PostgreSQL

This guide is for Atomic contributors testing multi-node session and Intercom behavior against a shared PostgreSQL database. By the end of this page, you can run the full distributed test suite or targeted fault scenarios, read the generated reports, and clean up Docker resources.

The harness in [`test/distributed/`](../test/distributed/) runs several Atomic nodes against one shared PostgreSQL database and checks Intercom messages between nodes, sessions moving across nodes, broker failures, wake-ups, forks, and database faults. Run it when a change affects how nodes share sessions or Intercom through PostgreSQL. It isn't part of `npm test` or CI. For changes to the harness itself, start with [Unit tests](#unit-tests).

## What the harness starts

Docker Compose ([`compose.yaml`](../test/distributed/compose.yaml)) starts the following database services:

- **PostgreSQL 16 primary.** Its data lives on its own disk image, so disk faults can throttle or fill it.
- **PgBouncer** in transaction mode, configured as in the [PgBouncer guide](../packages/coding-agent/docs/storage/postgres/pgbouncer.md), with prepared statements enabled.
- **A streaming replica** of the primary, unless you pass `--no-replica`.

Every server uses Transport Layer Security (TLS) with a certificate generated for the run, and Salted Challenge Response Authentication Mechanism (SCRAM) passwords generated for the run. Atomic's runtime role has no permission to change the schema; the owner role runs `atomic storage migrate`. Only PostgreSQL and PgBouncer are reachable from the host, on `127.0.0.1`, and the superuser can't sign in over the network.

The Atomic nodes run as separate processes on the host from your checkout. Each node has its own home directory, agent directory, and Intercom broker. Its queries go through PgBouncer, and its wake-up connection (`listenUrl`) goes directly to the primary. Each node reaches the database through its own small proxy, which the harness can cut or slow to simulate a network fault.

The following diagram shows the network path from each Atomic node through its proxy to PgBouncer and PostgreSQL:

```text
node a ─┐                        ┌─> PgBouncer :6432 ──> primary :5432 ──> replica
node b ─┼─ per-node proxy ───────┤
node c ─┘                        └─> primary :5432 (wake-ups)
```

## Before you begin

Before you run the distributed tests, confirm you have:

- Linux or macOS with Docker and Docker Compose v2. The PostgreSQL containers run privileged so each one can loop-mount its data disk and throttle disk throughput.
- Node.js, Bun, `git`, and `openssl` on `PATH`.
- A built checkout: run `npm ci --ignore-scripts` and `npm run build` first.

The first run builds a small PostgreSQL image (PostgreSQL 16 plus `mkfs.ext4`) and pulls PgBouncer, so it requires network access.

## Run the distributed tests

Run all suites from the repository root:

```bash
node test/distributed/run.mjs
```

The command starts the database stack, runs the `security` gate, runs every remaining suite, writes the report, and removes every container, volume, and network it started. A full run takes 15 to 30 minutes. After the run finishes, confirm that `report.md` in the run directory lists every selected suite as passed.

To run selected suites or faults, pass `--suite` or `--faults`:

```bash
node test/distributed/run.mjs --suite intercom-routing,resume
node test/distributed/run.mjs --suite database-faults \
  --faults primary-restart,disk-full
```

To inspect what a run does without starting containers or writing a report, pass `--plan-only`. Pass `--help` to list every option.

The `security` suite always runs first. If it fails, no other suite runs and the database stack is removed, even when `--keep` is set.

## Suites

The following table lists every suite and what it verifies:

| Suite | What it checks |
| --- | --- |
| `security` | TLS and SCRAM on every server; no plaintext connections, wrong certificate authority (CA), wrong password, or superuser sign-in over the network; the runtime role can't change the schema; PgBouncer runs in transaction mode. |
| `intercom-routing` | Messages between brokers on different nodes arrive once and in order. Wake-ups arrive through `LISTEN`/`NOTIFY` on the primary, not through PgBouncer. A node whose wake-up connection drops still gets its messages, and listens again after it heals. |
| `broker-failover` | A stopped broker's messages queue and arrive after it restarts. A frozen broker doesn't stop the other nodes. A node cut off from the database catches up after the partition heals. |
| `session-handoff` | An Intercom session that moves to another node keeps its ID. One whose node stops answering gets a replacement ID first, then reclaims its own ID after the old node's hold lapses. Messages arrive once throughout. |
| `resume` | A session stopped on node A resumes on node B in a byte-identical tree, including after node B stops mid-restore. A cut-off node fails with a typed, retryable error. A node without Git opens the session without its checkout, or downloads Git and restores it. |
| `fork` | A session recorded on node A forks and continues on node B, while node C continues the original. Each keeps only its own continuation. |
| `wake-ups` | A released session and a released subagent wake on another node in their restored checkouts. Intercom wakes released subagents for messages from other nodes and delivers each message once, in order. |
| `replica` | The replica streams over TLS. A node reading from the replica sees every entry the other nodes wrote, and can't write there. |
| `database-faults` | Runs the faults in [Faults](#faults) one at a time while every node sends messages and node A writes a session. |

## Faults

`database-faults` injects each fault for about 12 seconds while the nodes keep working, undoes it, and waits for the database and the brokers to recover. It then checks that every message a broker accepted arrived once and in order, that no refused message arrived, that no message arrived twice, and that the session writer makes progress again. A send whose outcome stays uncertain—because the recipient didn't confirm it in time or the connection dropped—might arrive or not, but never twice. Each send retries with the same message ID, matching live session behavior. At the end, the suite reads the session from another node and checks that every entry the store confirmed is present in order.

The following table lists the faults that `database-faults` injects:

| Fault | What happens |
| --- | --- |
| `pgbouncer-restart` | PgBouncer stops and restarts, dropping every client and pooled connection. |
| `primary-restart` | The primary restarts, dropping every connection, including wake-up connections. |
| `primary-pause` | The primary freezes: connections stay open, but nothing answers. |
| `node-partition` | Node B is cut off from PgBouncer and the primary. |
| `link-latency` | Node B's links to the database add 250 ms each way. |
| `broker-sigkill` | Node C's broker terminates with `SIGKILL`, then restarts. |
| `broker-sigstop` | Node A's broker freezes with `SIGSTOP`, then resumes. |
| `clock-skew` | Node B's broker restarts with its clock 45 seconds fast. |
| `disk-throttle` | The primary's data disk slows to 256 KB/s. |
| `disk-full` | The primary's data disk fills up, then frees space. |

The run's seed sets the fault order. Pass `--faults none` to skip this suite, or pass a comma-separated list to select specific faults.

## Read the report

Each run writes its output under `$XDG_STATE_HOME/atomic-distributed-test/runs/RUN_ID/`, or under the directory you pass to `--out` (`RUN_ID` is the generated run identifier, such as `20261126-101500-ab12`). When `XDG_STATE_HOME` is unset, the base directory is `~/.local/state`. The run directory contains the following files:

- `report.md`: whether the run passed, each suite's result, each failed test with its message, and the faults with their durations.
- `report.json`: the same results, plus the options and seed for `--replay`.
- `events.jsonl`: timestamped scenario events, including when each fault started and ended, and delivery times.
- `nodes/SUITE/NODE/`: each node's broker log and stderr output, where `SUITE` is the suite name and `NODE` is the node label.
- `vitest-*.json`: raw Vitest results.

If no report exists, start with the terminal output. A suite marked `not-run` didn't start because an earlier failure stopped the run; check the `error` field in `report.json`.

Passwords and keys stay in the run's `secrets/` and `tls/` directories. Reports redact passwords. Don't share those two directories.

## Keep, reuse, and replay runs

Use these flags to keep the database stack running or repeat an earlier run:

- `--keep`: leaves the database running after the run. The report prints the reuse command.
- `--reuse RUN_ID`: runs suites against the database left by an earlier `--keep` run. Pass the same `--out` directory if you set one.
- `--replay REPORT_PATH`: repeats the suites, faults, node count, and seed recorded in `REPORT_PATH` (a `report.json` file). The seed repeats the harness's deterministic choices, such as fault order, but not process timing.

## Run on a cloud virtual machine

The harness requires nothing beyond the prerequisites in [Before you begin](#before-you-begin), so it runs the same way on any Linux virtual machine (VM) with Docker. Clone the repository, build it, and run the same commands. Every started service listens on `127.0.0.1` only, so the VM doesn't need any inbound port open. Use a VM with at least 4 CPUs and 8 GB of memory for the default three nodes.

## Clean up leftover containers

A normal run removes everything it started and checks that no container, volume, or network remains. If a run couldn't clean up or stopped unexpectedly, run the sweeper:

```bash
node test/distributed/sweep.mjs --dry-run
node test/distributed/sweep.mjs
node test/distributed/sweep.mjs --run-id RUN_ID --force
```

Replace `RUN_ID` with the run identifier (without the `adt-` Compose project prefix). Each command runs a different cleanup mode:

- `--dry-run` lists what the sweeper would remove without deleting anything.
- Running without flags removes runs older than six hours (`--ttl-hours` overrides this limit) and runs that have only volumes or networks left.
- `--run-id RUN_ID --force` removes one run immediately regardless of age.

The sweeper touches only Compose projects whose names start with `adt-`.

## Unit tests

Run the harness's own unit tests without Docker:

```bash
npm run test:unit -- test/unit/distributed-
```

## Harness layout

The distributed test harness is organized into the following files and directories:

- [`run.mjs`](../test/distributed/run.mjs) and [`sweep.mjs`](../test/distributed/sweep.mjs): CLI entrypoints.
- [`harness/`](../test/distributed/harness/): options and planning, Docker Compose stack management, reporting, per-node proxy, and the cluster helper used to start nodes and brokers.
- [`scenarios/`](../test/distributed/scenarios/): one test file per suite, run by [`vitest.config.ts`](../test/distributed/vitest.config.ts) one file at a time.
- [`postgres/`](../test/distributed/postgres/) and [`pgbouncer/`](../test/distributed/pgbouncer/): server setup, `pg_hba.conf`, and the disk fault script.
- [`node/`](../test/distributed/node/): node processes run with Bun. Scenarios also use [`test/fixtures/multinode-resume-node.ts`](../test/fixtures/multinode-resume-node.ts) and the released-session fixtures beside it.
