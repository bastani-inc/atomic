---
title: "Manage sessions"
sidebarTitle: "Manage sessions"
description: "Resume, search, name, branch, fork, export, share, and recall conversation sessions in Atomic."
---

This guide is for anyone who works in Atomic sessions. It shows how to resume saved conversations, search past sessions, explore alternative directions with `/tree`, `/fork`, and `/clone`, recall earlier project history with `history://`, and choose where Atomic stores sessions.

Atomic saves every conversation as an append-only tree in a local SQLite database (`~/.atomic/workflows/journal.sqlite` by default), so you can jump back to any earlier turn without losing prior work.

<Columns cols={2}>
  <Card title="Worktree snapshots" href="/worktree-snapshots">
    Save and restore Git checkout state alongside session history.
  </Card>
  <Card title="Resume on any machine" href="/guides/resume-on-any-machine">
    Share PostgreSQL session storage across hosts and rebuild dependencies with `.atomic/blueprint.yaml`.
  </Card>
  <Card title="Manage context and compaction" href="/compaction">
    Keep long sessions within limits with [memory compaction](/compaction/memory-compaction) or [branch summaries](/compaction/branch-summaries).
  </Card>
  <Card title="Session storage and file format" href="/storage">
    Switch between local SQLite, JSONL, and PostgreSQL for conversations, or inspect the [session file format](/session-format) and [SDK session storage](/sdk/storage).
  </Card>
</Columns>

## Use session commands {#session-commands}

Start, resume, fork, export, or import sessions from the command line:

```bash
atomic -c                         # Continue the latest session in this folder
atomic -r                         # Open the interactive session picker
atomic --no-session               # Run without saving a resumable session
atomic --name "my task"           # Set a display name at startup
atomic --session SESSION_ID       # Open by exact ID or 8-hex UUID prefix
atomic --session-id CUSTOM_ID     # Open or create project session CUSTOM_ID
atomic --fork SESSION_ID          # Fork by exact ID or 8-hex UUID prefix
atomic --import EXPORT_FILE       # Import a .jsonl export into storage
atomic --export EXPORT_FILE [OUT] # Convert a .jsonl file on disk to HTML
```

Replace the following:

- `SESSION_ID`: an exact session ID or unique 8-character hexadecimal prefix.
- `CUSTOM_ID`: a custom project session ID.
- `EXPORT_FILE`: the path to an exported `.jsonl` session file.
- `OUT`: optional output HTML path. Defaults to `atomic-session-<name>.html` in the current directory, where `<name>` is the input file's name without `.jsonl`.

When importing a damaged file, Atomic repairs broken parent links and duplicate entry IDs automatically and reports what it fixed without modifying the source file. Opening a damaged session directly without importing shows a warning and leaves saved history unchanged.

Inside interactive mode, use these slash commands (see [Slash commands](/slash-commands) for the full catalog):

| Command | Action |
| --- | --- |
| `/resume [session-id]` | Open the session picker, or resume directly by exact ID or unique 8-hex UUID prefix |
| `/new` | Start a fresh session |
| `/name [<name>]` | Set the display name, or show the current name when omitted (prints usage if unnamed) |
| `/session [snapshot]` | Show session ID, message counts, tokens, and cost; pass `snapshot` to inspect worktree snapshots and diffs |
| `/tree` | Browse and branch inside the session tree |
| `/fork` | Start a new session branching from a chosen user message |
| `/clone` | Duplicate the active branch into a new session |
| `/compact [instructions]` | Clear context, or compact with a configured compactor model ([Manage context and compaction](/compaction)) |
| `/export [<path>]` | Export to HTML by default, or export the **active branch** to `.jsonl` when `<path>` ends in `.jsonl` (case-insensitive). Quote paths with spaces. Use `atomic storage export` for full multi-branch backups. |
| `/import <path.jsonl>` | Import and resume a session from a JSONL export |
| `/share` | Export the session as `session.jsonl` (stripping worktree snapshot and large tool-output blobs) and upload it as a secret GitHub gist (`gh gist create --public=false`). Requires `gh` installed and signed in (`gh auth login`). |

## Resume and delete sessions {#resuming-and-deleting-sessions}

Run `atomic -c` to pick up your most recent conversation in the current folder. A session with messages, a name, or a summary takes priority over a newer empty session. If every saved session is empty, Atomic opens the newest one; if none exist, it starts a new session.

To pick a specific session, run `/resume` or `atomic -r`, or pass `atomic --session <id|prefix>`. If you switch sessions before quitting, the resume command printed on exit points to the session you switched to.

Every session stays bound to its original working directory so tools, `@path` references, and project settings resolve there:

| How you open it | Working directory |
| --- | --- |
| `--continue` (`-c`) | Current directory |
| `--resume` (`-r`), `/resume`, `--session` | Session's recorded directory |
| `--fork`, or choosing **Fork** on a cross-directory `--session` | Current directory (new session) |

Key resume rules:

- **IDs and 8-hex prefixes:** `--session` and `--fork` check for an exact, case-sensitive ID match first. Otherwise, a case-insensitive 8-character hex prefix (for example `019f6a2e`) matches UUID-backed sessions (current project first, then all projects), listing collisions if more than one matches. Atomic rejects other hex-and-hyphen fragments (such as 6 or 12 characters) as malformed.
- **Custom IDs and flag rules:** `--session-id <id>` opens an existing project session with that exact ID or creates a new one (printing a notice on stderr). IDs use ASCII letters, digits, `.`, `_`, and `-`, starting and ending with a letter or digit. Combining `--fork` with `--session-id` names the forked session and fails if that ID already exists. Conflicting session flags exit `1`. Combining `--import` with `--no-session` inspects the export without saving it.
- **Snapshots on resume:** [Worktree snapshots](/worktree-snapshots) are opt-in and off by default on fresh installs and after upgrading from 0.10.x. When requested on with valid `snapshots.storage`, opening or resuming restores the session's disk-image snapshot on the same OS (keeping unsaved local edits unless `--force` is passed on explicit restore or rollback). When snapshots are off, unconfigured, or from another OS, resume opens the conversation only with a plain notice. Inspect snapshot status with `atomic snapshots status` or `/session snapshot` ([Save and inspect snapshots](/worktree-snapshots#inspecting-snapshots)).
- **Missing working directory:** If the recorded directory no longer exists and Atomic can't restore it from a snapshot, open the session from the directory you want to use. In interactive mode, choose **Continue** (use the current folder without changing the saved path), **Fork** (start a separate session here), or **Cancel**. Non-interactive runs (`-p`, RPC) and SDK calls report a missing-directory error instead of prompting.
- **Fast resume:** Compacted sessions open from the latest compaction boundary instead of loading full history upfront. Commands that inspect older turns (`/tree`, `/fork`, `/clone`, `/export`, `/share`, and `/session`) page older history on demand. Set `ATOMIC_REDUCED_MOTION=1` for a static loading indicator.
- **Draft preservation:** Text typed before a startup picker or prompt appears waits as a draft and never auto-confirms pickers or `Fork this session? [y/N]`.
- **Tool restoration:** Resuming restores the session's saved tool selection plus newly available extension tools. Tools you disabled between turns stay off (including MCP tools whose server connects later), `--tools +name,-name` adjusts the restored set, and uninstalled tools appear under **Missing** in `/tools`.

### Resume interrupted work

When you reopen an interactive session (`--session`, `-c`, `-r`, or `/resume`) after an unexpected exit or switch, Atomic renders the transcript first and visibly recovers pending work:

- Running background subagents relaunch and reconnect to Intercom. Paused, quit, completed, and failed children stay as they were, and forked sessions never relaunch original children (see [Run control](/subagents#run-control)).
- Undelivered user or peer messages replay in a turn (`Replaying N interrupted deliveries`). Messages from gone peers post one notice without starting a turn, and messages that can't deliver yet wait until the next resume.
- Unseen background task results render as cards without starting a turn, followed by a recovery summary line.
- Non-interactive runs (`atomic -p`) leave interrupted work pending until the next interactive resume.

### Show your own loading indicator {#show-your-own-loading-indicator}

When opening, switching, forking, importing, or reloading a session, Atomic emits loading updates on its event streams: one `session_load_started`, zero or more `session_load_progress` updates, and one terminal `session_load_finished` or `session_load_failed`. Use `loadId` to distinguish overlapping loads, `target` to see what is loading, and render `message` as-is. When `historyEntries` is present, it is the number of saved entries Atomic plans to read, not how many it has already read.

**TypeScript SDK:** `runtime.subscribe()` follows the active session across swaps and emits initial open updates. To observe an initial open live—including failures before a session exists—subscribe with `subscribeToSessionLoads(listener)` before creating the runtime. On an existing session, `session.subscribe()` also receives reload events:

```typescript
const stop = runtime.subscribe((event) => {
  if (event.type === "session_load_progress") console.log(event.message);
});
await runtime.switchSession("my-task");
// Reading session history
// Reading 450 history entries
// Preparing session
stop();
```

**RPC:** Listen on the normal event stream. When a command carries an `id`, its load events carry that same `id`, followed by the normal command response:

```json
{"id":"open-task","type":"switch_session","sessionId":"my-task"}
```

Atomic replies with:

```jsonl
{"id":"open-task","type":"session_load_started","loadId":"load-1","target":"my-task"}
{"id":"open-task","type":"session_load_progress","loadId":"load-1","target":"my-task","message":"Reading session history"}
{"id":"open-task","type":"session_load_progress","loadId":"load-1","target":"my-task","message":"Reading 450 history entries","historyEntries":450}
{"id":"open-task","type":"session_load_progress","loadId":"load-1","target":"my-task","message":"Preparing session"}
{"id":"open-task","type":"session_load_finished","loadId":"load-1","target":"my-task","cancelled":false}
```

**CLI scripts:** `atomic --mode json --session my-task` emits the same events (without an `id`) before the session header. Read one [JSON line](/json) at a time and check `type` instead of assuming the header is line 1.

Clear your indicator on either terminal event (`session_load_finished` or `session_load_failed`), or when the connection closes unexpectedly. `cancelled: true` means the load stopped without opening its target; `session_load_failed` includes a reason while the SDK, RPC, and CLI still report their normal errors.

### Search and manage sessions in the picker

Each row in the **Resume** picker shows the session name or opening message, age, message count, folder (in all-folders scope), and summary.

Filter sessions using three query modes:

- **Word tokens (default):** Space-separated words match with logical AND (case-insensitive). Each word checks for a substring match across name, title, ID, detail, summary, message text, and folder, falling back to fuzzy matching on metadata fields only.
- **Exact phrases:** Wrap words in double quotes (`"auth token refresh"`) for case-insensitive phrase matching with normalized whitespace. An unclosed quote falls back to word tokens.
- **Regular expressions:** Prefix a query with `re:` (for example `re:error\s+50[23]`) for case-insensitive JavaScript regex matching. An invalid regex returns no matches.

Press `Ctrl+S` to cycle sort modes: **Threaded** (default; groups forks under their parent by recent activity), **Recent** (flat list by modification time), and **Relevance** (name matches, then text matches, then fuzzy matches).

The following keys control the session picker:

| Key | Action |
| --- | --- |
| `↑` / `↓` | Move selection |
| `Enter`, or `→` when search is empty | Resume selected session |
| Type / `Esc` | Filter list or clear search; a second `Esc` closes the picker |
| `Space` | Toggle preview when search is empty |
| `Tab` | Toggle current folder or all folders |
| `Ctrl+P` / `Ctrl+S` / `Ctrl+N` | Toggle paths, sort mode, or named-only filter |
| `Ctrl+R` | Rename session (submit empty to clear the display name) |
| `Ctrl+D`, then `Enter` | Delete session with confirmation (`trash` CLI for JSONL when available, record delete for database stores; you can't delete the active session) |
| `Ctrl+Backspace` | Delete selected session when the search box is empty |
| `Ctrl+C` | Close picker from any state |

### Automatic session summaries

After the agent goes idle, Atomic generates a one-line summary using the active model for saved interactive and RPC sessions (skipping `--no-session`, `-p`, JSON mode, internal sessions, and sessions with fewer than 4 entries on the active branch).

Summaries read up to 4,000 tokens of recent conversation, cap the saved line at 160 characters (truncated with `…`), count toward session usage, cancel on new input or exit, and retire after a later branch summary. If the account is out of quota or hits the [retry limit](/settings#retries-outside-chat), Atomic skips that summary while keeping the session resumable. To disable summaries, set `"sessionSummary": { "enabled": false }` in `settings.json`.

### Internal and subagent sessions

Sessions marked **internal** stay hidden from `/resume`, `atomic -r`, `-c`, and `history://sessions`, while remaining openable by exact session ID. Every subagent session is internal (whether fresh or forked) and lives in the same session store as its parent session regardless of working directory or worktree:

- `history://sessions/<id>` reads a subagent's session from any session sharing that store, including after resuming on another machine. Add `?project=<dir>` if the subagent ran in another folder.
- `/tasks` and `subagent({ action: "status" })` read transcripts from the parent session's store.
- If an 8-hex prefix matches both a regular session and internal sessions, `--session` and `--fork` choose the regular session.

## Name sessions

Set a display name inside Atomic with `/name <name>`, view the current name with bare `/name`, or pass `--name` (`-n`) from the shell:

```bash
atomic --name "Refactor auth module"
atomic --name "CI audit" -p "Review this build failure"
```

To clear a display name, press `Ctrl+R` on that session in `/resume` and submit an empty value.

## Branch with `/tree` {#branching-with-tree}

Every entry in a session links to its parent, forming a tree. Run `/tree` to jump back to any earlier turn and try another approach without erasing the original path:

```text
├─ user: "Hello, can you help..."
│  └─ assistant: "Of course! I can..."
│     ├─ user: "Let's try approach A..."
│     │  └─ assistant: "For approach A..."
│     │     └─ user: "That worked..."  ← active
│     └─ user: "Actually, approach B..."
│        └─ assistant: "For approach B..."
```

Type anywhere inside `/tree` to filter entries with the inline search bar:

| Key | Action |
| --- | --- |
| `↑` / `↓` | Move selection |
| `←` / `→` | Page up or down |
| `Ctrl+←` / `Ctrl+→` or `Alt+←` / `Alt+→` | Fold, unfold, or jump between branches |
| `Shift+L` / `Shift+T` | Set or clear a bookmark label, or toggle label timestamps |
| `Ctrl+O` / `Shift+Ctrl+O` | Cycle filter (`default`, `no-tools`, `user-only`, `labeled-only`, `all`; default set by `treeFilterMode`) |
| `Ctrl+D` / `Ctrl+T` / `Ctrl+U` / `Ctrl+L` / `Ctrl+A` | Jump straight to `default`, `no-tools`, `user-only`, `labeled-only`, or `all` |
| `Enter` / `Esc` | Select entry or cancel |

Selecting an entry in `/tree` behaves as follows:

- **Selecting a user or extension message:** Moves your active position to its parent and loads its text into the editor so you can edit and branch. Selecting the first user message resets to an empty conversation with that prompt loaded.
- **Selecting an assistant, tool, or compaction entry:** Moves your active position to that entry with an empty editor so you can continue from there.
- Navigation saves immediately, so quitting and resuming keeps your chosen branch. Pressing `Esc` during branch-summary generation cancels it and reopens `/tree`.

## Compare `/tree`, `/fork`, and `/clone` {#tree-fork-and-clone}

The following table compares Atomic's three branching commands:

| Feature | `/tree` | `/fork` | `/clone` |
| --- | --- | --- | --- |
| Output | Same session | New session | New session |
| View | Full tree | User-message picker (`Fork from message`) | Active branch |
| Best for | Exploring alternatives in place | Starting a new session from an earlier prompt | Copying the current path before continuing |
| Summary | Optional branch summary | None | None |

`/fork` and `/clone` start a new session from the active path, including its worktree snapshots. `atomic --fork <id|prefix>` and choosing **Fork** on a missing directory copy every branch in the same store. Forking across different stores carries only the current context window; to copy every branch between stores, use `atomic storage export` and `atomic storage import`.

### Shared-history forks {#forks-share-history}

In SQLite and PostgreSQL stores, a fork shares prior history with the original session instead of duplicating every row, so forking a long session is as fast as forking a short one. The fork still behaves like an independent copy: later edits or deleting the original never affect the fork, and exports always write complete copies. JSONL and in-memory stores always copy. See [Shared-history forks](/storage#shared-history-forks).

## Summarize abandoned branches

When `/tree` leaves a branch, Atomic can optionally summarize the abandoned branch (no summary, default summary, or custom focus instructions). Set `"branchSummary": { "skipPrompt": true }` in `settings.json` to skip the prompt and default to no summary. See [Summarize branches](/compaction/branch-summaries).

## Recall earlier work {#recalling-earlier-work}

From any session or subagent, Atomic can read and search past project sessions through read-only `history://` URLs across SQLite, PostgreSQL, JSONL, memory, and custom stores:

| URL | What it returns |
| --- | --- |
| `history://` | Overview of history sources (when read), or searches recent project sessions (when searched) |
| `history://sessions` | Recent sessions for this project, newest first (`?limit=N` up to 200, default 25; `?offset=N`; add `?project=all` or `?project=<dir>` only when checking other projects) |
| `history://sessions/<id>` | Full transcript, or a structured outline with `:N-M` entry ranges for large sessions (over 2,000 entries, oversized bodies, or cold JSONL files) |
| `history://sessions/<id>:N-M` | 1-based **entry** ranges: `:N`, `:N-M`, `:N+C`, or comma-separated ranges such as `:1-20,90-120` (append `:raw` to omit the header) |

Key `history://` rules:

- **Project isolation:** Reading or searching a session from another project fails with a project-isolation error unless you pass `?project=<dir>` or `?project=all`.
- **What history search covers:** History search covers one page of 25 sessions at a time, newest activity first, skips the current session unless you target `history://sessions/<id>` directly, and shows at most 10 matches per session, with a `[+N more in this session; search history://sessions/<id>?cursor=… for them]` note when a session has more. On SQLite and PostgreSQL storage, a page passes over the sessions that the [search index](#searches-across-sessions) shows can't match, and they don't count toward the 25. A search of one session, `history://sessions/<id>`, shows as many matches as fit in the call's byte budget. When the budget runs out among one entry's matching lines, the page ends with `[+N more in entry <seq>; read history://sessions/<id>?cursor=<seq>.<line>:<seq>-<seq> for them]`. That URL reads the entry from the first matching line the page didn't show. The `continue with` URL in the first line continues the search from the same match. History search omits non-conversation metadata (thinking blocks, model changes, usage records, labels, context edits, internal extension state, and worktree snapshots). After compaction, the boundary message prints the exact session URL and range to recover earlier details ([Use memory compaction](/compaction/memory-compaction)).
- **Clean terminal text:** Reads and searches strip terminal color and escape codes from tool output automatically without modifying saved sessions, while leaving user and assistant text unchanged.
- **Output caps and continuations:** Every `history://` call caps output at **40,000 bytes** and scans at most **250,000 entries**, and a search stops after it has matched **32 MiB** of entry text in one call, after it finishes the page or index match it is on (entries the search index rules out cost nothing). A call that reaches any of these limits stops with a `continue with` URL (multi-session list continuations expire after 60 seconds). A single-session search's stop line names the entries it searched, such as `searched entries 1-480 of 9000`, `searched entries 1-479 of 9000 and part of entry 480` when it stopped among one entry's matches, or `searched no entries from entry 1 of 9000` when the store didn't answer in time. Multi-line regex patterns match across up to 16,384 characters or 256 entries.
- **Shared engine thread:** History reads and searches run on the engine's main thread in slices of about 2 ms. A call that has used its slice, or whose store read has returned, waits in one first-come line with every other history call in the process, and one waiting call goes on per event-loop turn. The terminal and other sessions get a turn between any two of those slices, however many history calls run. Three kinds of work run outside the line: a store decoding the page it answers, the step a call takes when a pattern worker answers it, and the first slice of a call that has just started.
- **Pattern worker:** A single-line search of a SQLite or PostgreSQL session store sends each page of entries to a pattern worker as stored JSON. The worker turns the entries into text lines and matches them. Searches share up to four pattern workers: two fewer than the CPU cores Atomic can use, and at least one. A worker starts only when the others are busy. The engine's thread receives only the numbers of the matching lines and the text of the entries the search may show. A search of an indexed session sends each page of the index's candidates to the worker the same way. The engine's thread still turns entries into lines and matches them itself for a page with an entry over 256 KB, a multi-line pattern, another store, or a worker that can't load the native search engine. In that last case Atomic shows one warning that names the path the worker tried: see [Fix history searches that match on the engine's thread](#history-searches-on-the-engine-thread). When a search's time runs out while the worker is matching lines that start in one entry, the search reports that entry as not searched and continues after it, as it does on the engine's thread. When the time runs out before the worker starts on the page, or after it has matched every line, the search reports no entry and continues from the start of the page.
- **Pattern matching:** The native search engine keeps the last 32 regex patterns it built, so a search builds its pattern once rather than for every page, candidate, or session it matches. When the engine's thread matches lines itself and one 64 KB batch takes it more than 0.5 ms, for example a word boundary (`\b`) on text that isn't all ASCII, the search sends its later batches to a pattern worker. After the matching of all searches together has taken a tenth of the engine's thread in the current second, every batch goes to a pattern worker for the rest of that second. A batch that no pattern worker can take is matched on the engine's thread.

### Slow history searches {#slow-history-searches}

When a `history://` read or search runs longer than 10 seconds (for example against a large or remote PostgreSQL database), Atomic moves it to the background automatically, shows a live status line such as `Search(history-3) · continues in background`, and delivers a completion notice when finished:

- **Searches at once:** An Atomic process runs at most **16** history searches at once at first, across all of its sessions and subagents, and then adjusts that number to how long searches take: up to **64** while they take about as long as usual and keep more than half the places busy, and down to **4** as they take longer. A search past that number waits until an earlier one ends, in the order they came; its tool call moves to the background after its wait as any slow call does. A search you stop with `kill`, or one still running 10 seconds after its 2-minute limit, such as one waiting on a store that stopped answering, stops counting then, even before it ends. It ends for you then: a stopped search as stopped, an overdue one with a message that says it ran past its limit, and anything it finds later is dropped. At most as many searches as run at once stop counting this way while they end; past that, a stopped or overdue search keeps its place until it ends. Reads don't wait for searches.
- **Two-minute limit:** A background history task runs for at most **2 minutes** from when it's called, shared by every `history://` URL that call names. It then returns what it found, with a `continue with` URL for each URL it didn't finish. Atomic doesn't read a URL that the call reaches after the limit: its line says `the time budget ran out before this search started` and gives its `continue with` URL. It ends sooner when it finishes, when it reaches one of the caps that **Output caps and continuations** lists (also returning a `continue with` URL), when you stop it with `kill`, or when the session closes or reloads. The 2 minutes of a search start when it's called, so time it spends waiting for its turn among the searches at once counts toward them. A search that doesn't get its turn within its 2 minutes reads nothing from history and says `the time budget ran out before this search started`, with its `continue with` URL.
- **Separate concurrency pool:** A session runs up to **4** active history tasks at once (separate from the [shell command slots](/background-tasks#shell-command-slots)) and retains the 16 most recently finished history results for late waits.

For tool `wait` options and `kill({ id })`, see [Background history searches](/background-tasks#background-history-searches) and [Background tasks reference](/background-tasks/reference).

### Fix history searches that match on the engine's thread {#history-searches-on-the-engine-thread}

When a pattern worker can't load the native search engine, Atomic matches history searches on the engine's own thread for the rest of the process, which slows the terminal while many searches run. Atomic shows this warning once:

```text
History searches match on the engine's own thread: a pattern worker could not load the native search engine from PATH_FROM_WARNING.
```

`PATH_FROM_WARNING` is where the pattern worker tried to load the engine from. In a native install it's the `node_modules/@bastani/atomic-natives` folder next to the `atomic` executable, or a file in that folder.

To fix it:

1. Check that the path the warning names exists, where `PATH_FROM_WARNING` is the path from the warning:

   ```bash
   ls -- 'PATH_FROM_WARNING'
   ```

   In PowerShell, run `Test-Path -LiteralPath 'PATH_FROM_WARNING'`. The quotes keep a path with spaces whole, and `-LiteralPath` keeps brackets in it literal.

2. If the path is missing or its folder is empty, repair the install: rerun the [native installer](/getting-started/installation#release-archive), which replaces missing or damaged files. If you unpacked a release archive yourself, unpack the whole archive again. If a package manager installed Atomic, reinstall it with that package manager.
3. Restart Atomic in every terminal where it runs. A running engine keeps matching on its own thread until its process ends, even after the install is repaired.

If the path exists and the warning appears again after a restart, report it with the warning text and the output of `atomic --version`.

### The history search index {#history-search-index}

On SQLite and PostgreSQL storage, Atomic keeps a search index of your session history, so a `history://` search reads only the entries that can match, however long the session is. This section explains how the index stays current, how the catch-up of older sessions stays out of your way, and how you check or complete the index. JSONL and in-memory storage keep no index, so their searches read every entry.

A search also reads the entries that the index doesn't cover yet, so a lack of coverage never leaves a match out; it only makes the search slower. The search's output, scan, and time limits, and its `continue with` URL, work the same either way.

Where the index names more than a tenth of a stretch of entries as possible matches, as for a word that most tool outputs contain, the search reads that stretch in order instead: reading so many entries one by one would cost more than reading them all. It asks the index again after 1,024 entries. The results are the same either way.

#### How the index stays current {#how-the-index-stays-current}

- **New entries:** On a store that isn't busy, an interactive Atomic session indexes each entry it saves about a tenth of a second after it saves it. Each Atomic process paces its own index writes of what it saved: after each one, it waits seven times as long as the write took before the next (a wait under a millisecond is skipped), which leaves more of the store's time to saves and searches. During a burst of saves, as when many subagents save their results at the same time, index writes take longer to commit, the waits get longer, and new entries can take seconds to be indexed. When 32 or more of the process's sessions wait for their turn after a write, as when many subagents start at once, Atomic skips that wait to help indexing catch up. Because it checks the queue after each write, it doesn't cut short a wait already in progress, and under sustained load the queue can still grow. Meanwhile, searches read the entries that the index doesn't cover yet. When many sessions save at once, as subagents do, it indexes them in turns: each turn indexes what one session held when its turn started, so a session that keeps saving doesn't hold up the others. A session's first turn comes ahead of the others, but at most every other turn, so a new session is indexed soon even while many others save, and a session far behind still goes on every second turn. One exception: when the session next in line is the one that just had its first turn, as a session far behind is, another new session goes first, so two first turns can come in a row. Sessions that `atomic -p`, RPC, or the SDK run don't index what they save: the catch-up in an interactive session indexes those entries later, or run `atomic storage index` after a batch of scripted runs.
- **Older sessions:** One interactive Atomic session at a time catches up the sessions that the index doesn't cover yet, the most recently modified first. A lease in the store decides which session does this, so on a shared PostgreSQL database one session across all machines does it. After a restart, the catch-up continues where it stopped. After it has caught up, it looks again every 10 minutes, so sessions that another program saves meanwhile, such as sessions you import, are indexed within about 10 minutes. To index one sooner, search or open it, or run `atomic storage index`.
- **Your session, far behind:** When a session that saves entries is far behind in the index, as an old session you resume is, it's indexed 4,096 entries per turn, in turn with the other sessions that save, until it catches up. It doesn't wait for the catch-up of older sessions.
- **Sessions you open or search:** When you resume, continue, or fork a session that the index doesn't fully cover, the catch-up indexes that session next. A search that reads 256 or more entries of a session that the index doesn't cover yet does the same. The catch-up takes these sessions before other older sessions. It indexes them even while your session keeps saving entries, resting four times as long as each write took (not at all after your session has saved nothing for 30 seconds), while other older sessions wait for a second without saves. A session asked for while the catch-up waits for such a second, or works on an older session, goes first right away: the catch-up checks after each write and each second of waiting, and every 5 seconds for requests from other sessions. The request is kept in the store for an hour, so the session that holds the lease takes it, on this machine or another. While a request stands, asking for the session again changes nothing, and the session keeps its place. The catch-up withdraws the request when the session is indexed. If it couldn't finish the session, for example because another session took over the lease or kept indexing it too, the request stays, and the catch-up tries again in its next pass, until the hour runs out.
- **PostgreSQL roles:** The owner role creates the lease's table when it opens the database or runs `atomic storage migrate`. Until then, sessions that connect with a runtime role index only the entries they save.
- **Failures:** If the store fails while Atomic indexes, your session goes on, and searches read the entries that the index doesn't cover. In [debug mode](/development#debugging), the debug log that `/debug` shows records each kind of failure once.

#### How searches across sessions use the index {#searches-across-sessions}

On a SQLite or PostgreSQL store, a search of `history://sessions` uses the index to find the sessions that can hold a match before it reads any of them. It reads only those sessions, newest activity first, and the sessions that the index rules out don't count toward the page's 25. How the search finds the sessions of a page depends on how many sessions the project has:

- **Up to 2,048 sessions:** The search reads every session's place in the newest-first order from an index of the sessions table, without reading the sessions themselves.
- **More than 2,048 sessions:** The search reads one page of sessions at a time from that index, starting after the last session the previous page covered, and never lists the whole project.
- **When the search lists every session:** A store that holds a session whose times aren't in the form `2026-11-01T09:30:00.000Z`, or a default store with [legacy JSONL sessions](#session-storage) that Atomic hasn't imported yet, still lists every session of the project, as JSONL, in-memory, and custom stores without `listPage` always do. The index still rules out the sessions it covers.

What you see and what it costs:

- **Coverage line:** It says how many sessions the index ruled out and how many the search read without the index, for example `searched sessions 1-180 of 6308 (172 ruled out by the search index, 3 not fully indexed)`. A session isn't fully indexed while the index doesn't reach its last entry; the search reads those entries within the 32 MiB per-call limit. The numbers count the sessions as they are when each page is read, so they shift when sessions are added between pages; the `continue with` URL still starts after the right session.
- **Sessions that change while you follow a chain:** A `continue with` URL starts after the last session its page covered. If a session's newest message time changes before you follow the URL, the session can move across that point: the chain then skips it, or, if its time moved back, searches it again. Sessions that don't change are each searched once. In a project of up to 2,048 sessions, a URL that carries the first page's order (`&o=`) keeps that order instead.
- **Sessions table index:** The first `history://sessions` read or search on a store adds three indexes to its sessions table, once. On a store of 75,000 sessions this takes from under a second to about 5 seconds, depending on how much of the table is in memory, and other writes to the store wait meanwhile. A store opened read-only doesn't add them, but it uses them if they exist; without them, its searches read the sessions table, more slowly.
- **PostgreSQL roles:** Only the owner role adds those indexes, when it runs `atomic storage migrate` or reads `history://sessions`. Until then, `history://sessions` reads the sessions table without them, more slowly.

#### How the catch-up stays out of your way {#catch-up-pacing}

The catch-up of older sessions runs at low priority, and slows down further while your session or the machine is busy, so it doesn't slow your work. Indexing the entries that your interactive session saves isn't slowed down.

The catch-up paces itself by cost, as PostgreSQL's autovacuum does. It adds up the cost of each write it makes, and each time the total reaches 200, it sleeps. Listing a page of the sessions it has yet to index costs a full 200. The following constants in `history-catch-up-pacing.ts` set the pace:

| Constant | Value | Meaning |
| --- | --- | --- |
| `CATCH_UP_COST_PER_ENTRY` | 1 | What indexing one entry costs. |
| `CATCH_UP_COST_PER_KIB` | 1 | What indexing 1,024 characters of search text costs. |
| `CATCH_UP_COST_LIMIT` | 200 | How much the catch-up spends before it sleeps. |
| `CATCH_UP_COST_DELAY_MS` | 200 | How long it sleeps each time, in milliseconds. |
| `CATCH_UP_IDLE_COST_DELAY_MS` | 50 | How long it sleeps each time while your session has saved nothing for 30 seconds, in milliseconds: the catch-up prefers idle moments. |
| `CATCH_UP_LATE_MS` | 20 | A sleep that ends this many milliseconds late means your session's event loop is busy. |
| `CATCH_UP_BUSY_LOAD` | 0.75 | A one-minute load average per CPU at or above this means the machine is busy. Windows reports no load average. |
| `CATCH_UP_MAX_BACKOFF` | 32 | The most the catch-up multiplies its sleeps by while your session or the machine is busy. |

Each write adds about 262,144 characters of search text, and one part of a long entry with its 512-character overlap can make it 262,656. That's a target for the size of one write, not a limit on what the index holds.

While your session or the machine is busy, the catch-up doubles its sleeps after each one, up to 32 times as long. After each sleep that ends on time on a quieter machine, it halves them again. It also waits until your session has saved nothing for a second.

To watch the catch-up, run `atomic storage index status` a few seconds apart while it reports less than 100% (a few minutes apart on a large history). While a session catches up, the second line reads `Background indexing: an Atomic session is indexing the rest now.`, and the count of entries indexed goes up. On a history of a few thousand entries the catch-up can finish in seconds. If it reads `Background indexing: paused`, the session that catches up is busy saving entries, and the catch-up goes on when that session pauses.

#### What a search tells you {#search-index-notes}

A search adds one line, labeled `:0:`, when the index didn't help it. The two kinds of line are:

- **Entries the index doesn't cover yet:** A search that reads 256 or more such entries says how many it read. A search of one session that this session is catching up says so: `this session is being indexed now, so the same search will be faster in a minute or two`. Otherwise, the line suggests running `atomic storage index`, and `atomic storage index status` to check coverage. The few entries that a session saved a moment ago and hasn't indexed yet don't bring the line.
- **Patterns the index can't narrow:** A pattern without text of 3 or more characters that every match contains, such as `q\d{4}`, makes a search read every entry. The line suggests adding such text to the pattern.

Neither line appears when the search covered everything and found nothing, so the search tool reports no matches. Neither line appears when the byte budget is too small for it beside the results.

#### Check and complete the index {#check-the-index}

To see how much of your history the index covers, run the following command:

```sh
atomic storage index status
```

It prints the coverage, for example `Search index: 348 of 71,201 sessions complete, 2,060,590 of 19,036,033 entries indexed (10.8%).`, and whether an interactive session is catching up the rest right now. `atomic storage status` shows the same coverage on its `search index:` line, under Sessions. `Background indexing: paused` means the session that catches up waits until it has a second without saves, as it does while it runs many subagents; it goes on by itself when that session pauses. `Background indexing: idle` means no session is catching up right now: either the index covers everything, or the catch-up looks again within 10 minutes.

To index everything that's left at full speed:

1. Run the following command:

   ```sh
   atomic storage index
   ```

   It indexes each session up to the last entry it held when the command started, then exits; entries saved while it runs are indexed by interactive sessions, or by the next run. It prints its progress on stderr, at most every 10 seconds. Your sessions stay usable while it runs. On a test machine, a store of 20 million entries took about an hour and a half.
2. Optional: To stop it, press Ctrl+C. The next run continues where this one stopped.
3. Confirm that `atomic storage index status` reports 100%.

For every option, the JSON output, and the exit codes, see [Storage commands](/reference/cli#storage-commands) in the CLI reference.

## Session storage {#session-storage}

Atomic saves sessions automatically in `~/.atomic/workflows/journal.sqlite` by default. See [Session storage](/storage) to switch session storage options, share PostgreSQL across machines, or migrate sessions between stores, and see [Worktree snapshots](/worktree-snapshots) for repository snapshots.

Keep these session storage behaviors in mind:

- **Sessions from older releases:** With the default SQLite store, legacy JSONL sessions in `~/.atomic/agent/sessions` still appear in `/resume` and `--continue`. Opening one imports a copy into SQLite and leaves the original file untouched.
- **Project settings:** Project session storage settings apply after you [trust the project](/security). New sessions use the project store, while resumed sessions remain in their original store.
- **Importing exports:** `--import <file>` or `/import <path.jsonl>` imports a JSONL export, upgrades older formats automatically, and refuses duplicate session IDs.
- **Temporary runs (`--no-session`):** Atomic writes nothing to a resumable store. If Atomic releases an idle subagent from memory during a `--no-session` run, its history stays in a temporary file deleted on exit.

### Choose a store {#choosing-a-store}

Set `sessions.storage` for session storage only, or top-level `storage` for session storage and Intercom together, in `settings.json`:

```json
{
  "sessions": {
    "storage": { "path": "sessions.sqlite" }
  }
}
```

The following table lists the supported session storage object shapes:

| Value | Session storage |
| --- | --- |
| `{ "path": "sessions.sqlite" }` | A [local SQLite](/storage/sqlite) file |
| `{ "dir": "sessions" }` | A [JSONL directory](/storage/jsonl) (valid in `sessions.storage` and `ATOMIC_SESSIONS_STORAGE` only) |
| `{ "memory": true }` | Memory only (lost on exit) |
| `{}` | The default SQLite file (`~/.atomic/storage.sqlite` in top-level `storage`) |
| `{ "adapter": "...", "options": {}, "secrets": {} }` | [PostgreSQL](/storage/postgres) or a [custom adapter](/storage/custom-adapters#selecting-an-adapter) |

A higher-precedence selection replaces any lower one as a whole object without merging fields (see [Which selection wins](/storage#which-selection-wins)). Relative paths in settings resolve against the [storage home](/storage#storage-home), whereas relative paths in `--session-dir`, `--session-store`, and `ATOMIC_CODING_AGENT_SESSION_DIR` resolve against your current directory.

Session storage flags follow these rules:

- You can't combine `--session-store` with `--session-dir` or `--no-session`, or `ATOMIC_CODING_AGENT_SESSION_DIR` with `ATOMIC_SESSIONS_STORAGE`, `--storage`, or `--storage-file`.
- `--session-prefix` applies only with `--session-store` on a local SQLite file (matching `[A-Za-z_][A-Za-z0-9_]*`, never starting with `sqlite_`). For PostgreSQL, use a lowercase prefix up to 24 characters in `storage.prefix` or `atomic storage join --prefix`.
- Invalid storage configuration or unreachable stores always fail with an error rather than falling back to memory.

## Troubleshoot sessions

Check these fixes if opening, resuming, or reading a session fails:

- **Session is already open (`exit 75`):** Another live Atomic process holds that session. Close the other window, wait for it to exit, or branch from it with `atomic --fork <id|prefix>`.
- **Ambiguous 8-hex prefix:** Pass the full session ID shown in the collision list.
- **Project-isolation error when reading `history://`:** The target session belongs to another folder. To read across projects, pass `?project=<dir>` or `?project=all`.
- **Missing directory when resuming:**
  1. Change into the directory where you want to work.
  2. Run `atomic --session <id|prefix>`.
  3. At the prompt, pick **Continue** or **Fork**.

## Next steps

- For programmatic store selection, `SessionStore` implementations, and store-closing rules in Node.js and TypeScript, see [SDK session storage](/sdk/storage).
- For JSONL schemas, entry types, and `SessionManager` methods, see [Session file format](/session-format).
- For capturing and restoring repository state with sessions, see [Worktree snapshots](/worktree-snapshots).
