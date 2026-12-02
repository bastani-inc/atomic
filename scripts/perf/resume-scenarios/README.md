# Resume scenarios benchmark

Resumes one session again and again on one machine and reports how long each step of each resume took. It runs one
scenario per row of the matrix below. The first resume of a scenario is reported apart from the later ("warm") ones,
because a step that takes as long on a warm resume as on the first one is redoing work that nothing changed.

## Run

Build the checkout (`npm run build`), then run:

```sh
bun run scripts/perf/resume-scenarios/benchmark.ts --atomic packages/coding-agent/dist/cli.js --runs 6 \
  --out /tmp/resume-scenarios.md
```

| Option | What it does |
| --- | --- |
| `--runs N` | Resumes per scenario, the first one included (default 5). |
| `--pause-ms MS` | Waits this long between two resumes of a scenario (default 0). Atomic keeps a comparison only when nothing it relies on changed in the 2 seconds before it, so resumes spaced as people resume (`--pause-ms 2500`) show what a later resume saves. |
| `--baseline CLI` | Also measures another build, such as the base branch's `dist/cli.js`, on fixtures of its own, just before this one in each scenario. |
| `--scenario a,b` | Runs only the named scenarios. |
| `--postgres-url URL` | Runs the `postgres` scenario against this server. The URL has no password. Put the password in `ATOMIC_BENCH_POSTGRES_PASSWORD`. Without a URL, that scenario is skipped. |
| `--work DIR` | Where the fixtures are built. The default is a directory under the system temp directory. |
| `--keep` | Keeps the fixtures afterwards. |
| `--out FILE` | Also writes the report to this file. |

A loopback provider answers each prompt at once, so the time measured is Atomic's own. Run on an otherwise idle
machine, or at low priority (`nice -n 19`) and with more runs on a busy one. When a step's warm median and its first
time differ by less than the step's spread across warm runs (p90 minus median), treat the difference as noise.

## Scenarios

`base` is `atomic --session <id> -p hello` in a project of 300 files. That project is the session's only checkout,
and it is exactly as the session's snapshot recorded it. The session has 60 history entries, no subagents and no
blueprint, and is stored in SQLite. Every other scenario changes one dimension of `base`, or a few where the
combination matters.

| Scenario | Changes |
| --- | --- |
| `continue` | `atomic --continue -p hello` |
| `interactive` | `atomic --session <id>` in a terminal, until the editor takes input (`ATOMIC_STARTUP_BENCHMARK=1`); its engine's steps show as `E:`. The terminal is util-linux `script`, so this scenario and the others named `interactive-` run on Linux only |
| `switch` | `switch_session` to the session from a running RPC process after a `new_session`, as `/resume` does |
| `fork-child` | Resumes a fork of the session, which shares its history and snapshots as a fork-context subagent's session does |
| `edited` | A tracked file and an untracked one change in the project before each resume after the first |
| `missing` | The project is gone before the first resume: the first resume restores it into a worktree of its own, and later resumes find that worktree |
| `pooled` | Another session with the same snapshots restores them first and closes, leaving its worktrees idle in the pool |
| `large-repo` | 50,000 files |
| `lfs` | 200 files tracked with Git LFS |
| `long-history` | 50,000 history entries |
| `4-checkouts` | The project and 3 linked worktrees |
| `6-subagents` | 6 subagent children recorded as running |
| `postgres` | The session is stored in PostgreSQL |
| `blueprint` | `.atomic/blueprint.yaml` with an `npm install` maintenance step, and an unchanged lockfile |
| `large-4-checkouts`, `large-missing`, `blueprint-missing`, `interactive-large-4` | Combinations of the above |

## Steps

The steps come from the `ATOMIC_TIMING` records that `ATOMIC_STARTUP_TRACE` collects from the resuming process
(`H:`) and from an interactive start's engine (`E:`). A row marked `@` is a point in time measured from process start.

| Step | What it times |
| --- | --- |
| `resume/store`, `resume/claim`, `resume/session read` | Opening the session store, claiming the session, and reading its recent history |
| `resume/prepare` | Everything the resume does to the session's checkouts before the session starts |
| `resume/snapshot records` | Reading which snapshot each checkout was last recorded at |
| `resume/compare own checkout`, `resume/compare others`, `resume/compare` | Comparing the checkout the session works in, the others, and every comparison summed |
| `resume/compare recorded` | Checking whether a comparison an earlier resume recorded still holds, summed over checkouts |
| `resume/verify locate`, `resume/verify tree`, `resume/verify env` | Inside each comparison: finding the checkout, writing its working tree to a tree, and reading its remotes and environment hash |
| `resume/restore` | Restoring checkouts that are gone or changed into worktrees |
| `resume/reopen session` | Reading the session again in the directory a restore moved it to |
| `resume/blueprints` | Building or describing the checkouts' blueprints |
| `resume/subagent restore` | Restoring the subagents a restart interrupted |
| `main/createAgentSessionRuntime`, `extensions/session_start` | The session's runtime and its extensions' start |
