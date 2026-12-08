---
title: "Manage sessions"
sidebarTitle: "Manage sessions"
description: "Resume, search, name, branch, fork, export, share, and recall conversation sessions in Atomic."
---

This guide is for all persons who work in Atomic sessions. It tells you how to do these tasks:

- Resume saved conversations and search past sessions.
- Try different directions with `/tree`, `/fork`, and `/clone`.
- Recall earlier project history with `history://`.
- Select where Atomic stores sessions.

Atomic saves each conversation as an append-only tree. By default, the tree is in a local SQLite database, `~/.atomic/workflows/journal.sqlite`. As a result, you can return to an earlier turn, and you keep the earlier work.

<Columns cols={2}>
  <Card title="Worktree snapshots" href="/worktree-snapshots">
    Save and restore the state of a Git checkout together with the session history.
  </Card>
  <Card title="Resume on any machine" href="/guides/resume-on-any-machine">
    Share PostgreSQL session storage across hosts, and build dependencies again with `.atomic/blueprint.yaml`.
  </Card>
  <Card title="Manage context and compaction" href="/compaction">
    Keep long sessions in the limits with [memory compaction](/compaction/memory-compaction) or [branch summaries](/compaction/branch-summaries).
  </Card>
  <Card title="Session storage and file format" href="/storage">
    Change between local SQLite, JSONL, and PostgreSQL for conversations. You can also read about the [session file format](/session-format) and [SDK session storage](/sdk/storage).
  </Card>
</Columns>

## Use session commands {#session-commands}

To start, resume, fork, export, or import sessions from the command line, use these commands:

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

- `SESSION_ID`: an exact session ID, or a unique prefix of 8 hexadecimal characters.
- `CUSTOM_ID`: a custom project session ID.
- `EXPORT_FILE`: the path to an exported `.jsonl` session file.
- `OUT`: an optional path for the output HTML file. The default is `atomic-session-EXPORT_NAME.html` in the current directory. `EXPORT_NAME` is the name of the input file without `.jsonl`.

When you import a damaged file, Atomic automatically repairs broken parent links and duplicate entry IDs. It tells you what it repaired, and it does not change the source file. If you open a damaged session directly without an import, Atomic shows a warning and does not change the saved history.

In interactive mode, use these slash commands. For the full catalog, see [Slash commands](/slash-commands).

| Command | Action |
| --- | --- |
| `/resume [SESSION_ID]` | Opens the session picker. With an exact ID or a unique 8-hex UUID prefix, it resumes that session directly. |
| `/new` | Starts a new session. |
| `/name [SESSION_NAME]` | Sets the display name. With no name, it shows the current name. If the session has no name, it shows the usage. |
| `/session [snapshot]` | Shows the session ID, message counts, tokens, and cost. With `snapshot`, it shows the worktree snapshots and diffs. |
| `/tree` | Shows the session tree, where you can branch. |
| `/fork` | Starts a new session that branches from a user message that you select. |
| `/clone` | Copies the active branch into a new session. |
| `/compact [INSTRUCTIONS]` | Clears the context, or compacts it with a configured compactor model ([Manage context and compaction](/compaction)). |
| `/export [OUTPUT_PATH]` | Exports to HTML by default. When `OUTPUT_PATH` ends in `.jsonl` (not case-sensitive), it exports the **active branch** to JSONL. Put quotes around paths with spaces. For full backups of all branches, use `atomic storage export`. |
| `/import EXPORT_FILE` | Imports a session from a `.jsonl` export and resumes it. |
| `/share` | Exports the session as `session.jsonl` and uploads it as a secret GitHub gist (`gh gist create --public=false`). The export does not contain worktree snapshots or large blobs of tool output. `gh` must be installed and signed in (`gh auth login`). |

## Resume and delete sessions {#resuming-and-deleting-sessions}

To continue your most recent conversation in the current folder, run `atomic -c`. A session with messages, a name, or a summary has priority over a newer empty session. If all saved sessions are empty, Atomic opens the newest one. If no session exists, Atomic starts a new session.

To select a specific session, run `/resume` or `atomic -r`, or use `atomic --session SESSION_ID`. If you change sessions before you quit, the resume command that Atomic shows at exit points to the session that you changed to.

Each session stays bound to its original working directory. As a result, tools, `@path` references, and project settings use that directory. The following table shows the working directory for each way to open a session:

| How you open it | Working directory |
| --- | --- |
| `--continue` (`-c`) | The current directory. |
| `--resume` (`-r`), `/resume`, `--session` | The directory that the session recorded. |
| `--fork`, or **Fork** on a `--session` from a different directory | The current directory (new session). |

Know these resume rules:

- **IDs and 8-hex prefixes:** `--session` and `--fork` first try to find an exact, case-sensitive ID match.
  - If there is no exact match, a prefix of 8 hexadecimal characters (for example `019f6a2e`) matches sessions with UUIDs. This match is not case-sensitive. Atomic looks in the current project first, then in all projects.
  - If more than one session matches, Atomic lists them.
  - Atomic refuses other fragments of hexadecimal characters and hyphens, for example 6 or 12 characters, as malformed.
- **Custom IDs and flag rules:**
  - `--session-id CUSTOM_ID` opens an existing project session with that exact ID. If no such session exists, it creates a new one and shows a notice on stderr.
  - An ID uses ASCII letters, digits, `.`, `_`, and `-`. It must start and end with a letter or a digit.
  - `--fork` with `--session-id` gives the forked session that ID. The command fails if the ID already exists.
  - Session flags that conflict make Atomic exit with `1`.
  - `--import` with `--no-session` examines the export and does not save it.
- **Snapshots on resume:** [Worktree snapshots](/worktree-snapshots) are opt-in. They are off by default on new installs and after an upgrade from 0.10.x.
  - When snapshots are on with a valid `snapshots.storage`, opening or resuming a session restores its disk-image snapshot on the same OS. Atomic keeps unsaved local edits, unless you give `--force` on an explicit restore or rollback.
  - When snapshots are off, not configured, or from a different OS, resume opens only the conversation and shows a plain notice.
  - To see the snapshot status, use `atomic snapshots status` or `/session snapshot` ([Save and inspect snapshots](/worktree-snapshots#inspecting-snapshots)).
- **Missing working directory:** The recorded directory can be gone, and Atomic can be unable to restore it from a snapshot. Then open the session from the directory that you want to use.
  - In interactive mode, select one of these options:
    - **Continue:** use the current folder. The saved path does not change.
    - **Fork:** start a separate session here.
    - **Cancel:** do not open the session.
  - Non-interactive runs (`-p`, RPC) and SDK calls report a missing-directory error. They do not ask you.
- **Fast resume:** Compacted sessions open from the latest compaction boundary. Atomic does not load the full history first. Commands that examine older turns load older history when they need it: `/tree`, `/fork`, `/clone`, `/export`, `/share`, and `/session`. For a static loading indicator, set `ATOMIC_REDUCED_MOTION=1`.
- **Draft preservation:** Text that you type before a startup picker or prompt appears waits as a draft. It never confirms pickers automatically, and it never answers `Fork this session? [y/N]`.
- **Tool restoration:** A resume restores the saved tool selection of the session, and adds extension tools that are now available.
  - Tools that you disabled between turns stay off. This also applies to MCP tools whose server connects later.
  - `--tools +name,-name` changes the restored set.
  - Tools that you uninstalled appear under **Missing** in `/tools`.

### Resume interrupted work

Atomic can exit unexpectedly, or you can change sessions while work runs. When you open the interactive session again (`--session`, `-c`, `-r`, or `/resume`), Atomic first shows the transcript. Then it recovers pending work, and you can see what it recovers:

- **Running background subagents:** They start again and connect to Intercom again.
  - The crash-loop guard can stop this. The guard trips when an earlier recovery ended uncleanly less than 2 minutes after it started. It also trips immediately when Atomic cannot save the marker for the start of the recovery.
  - When the guard trips, Atomic marks the subagents `paused · awaiting resume`. It does not start them again automatically. Instead, it shows the explicit `subagent({ action: "resume", id: "CHILD_ID", message: "..." })` calls, with the child ID of each subagent.
  - Queued subagents that did not start also stay paused and wait for a resume.
  - Paused, quit, completed, and failed children do not change.
  - Forked sessions never start the original children again. For more information, see [Automatic restore and session storage](/subagents#automatic-restore-and-session-storage).
- **Interrupted background shells and detached subagent tool calls:** They never run again automatically on resume. Instead, they report that they were interrupted by a restart. Then you or the agent can decide what to start again.
- **Outstanding Intercom questions:** They also do not run again. They time out locally, or continue to wait on multi-node databases.
- **Undelivered messages from users or peers:** They replay in a turn (`Replaying N interrupted deliveries`). Messages from peers that no longer exist post one notice and do not start a turn. Messages that cannot be delivered yet wait until the next resume.
- **Unseen completions of background tasks:** They appear for this session without a turn.
  - One recent completion appears normally.
  - More than one completion, or items older than 24 hours, combine into **one** summary message. This message lists a maximum of the **10** newest completions from the last **24 hours**, and points to `/tasks` for earlier ones.
  - Some items never replay into the resumed parent chat:
    - Completed foreground shells.
    - Results that a `wait` call already returned.
    - Shell notices that a child started.
    - Notices from the source session on `--fork` copies.
- **Non-interactive runs (`atomic -p`):** They leave interrupted work pending until the next interactive resume.

### Show your own loading indicator {#show-your-own-loading-indicator}

When Atomic opens, changes, forks, imports, or reloads a session, it sends loading updates on its event streams. It sends one `session_load_started`, zero or more `session_load_progress` updates, and one terminal `session_load_finished` or `session_load_failed`.

- Use `loadId` to tell overlapping loads apart.
- Use `target` to see what loads.
- Show `message` without changes.
- When `historyEntries` is present, it is the number of saved entries that Atomic plans to read. It is not the number that Atomic already read.

**TypeScript SDK:** `runtime.subscribe()` follows the active session across changes and sends the updates of the initial open. To see an initial open live, also failures before a session exists, subscribe with `subscribeToSessionLoads(listener)` before you create the runtime. On an existing session, `session.subscribe()` also gets reload events:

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

**RPC:** Listen on the usual event stream. When a command has an `id`, its load events have the same `id`. Then the usual command response follows:

```json
{"id":"open-task","type":"switch_session","sessionId":"my-task"}
```

Atomic replies with these events:

```jsonl
{"id":"open-task","type":"session_load_started","loadId":"load-1","target":"my-task"}
{"id":"open-task","type":"session_load_progress","loadId":"load-1","target":"my-task","message":"Reading session history"}
{"id":"open-task","type":"session_load_progress","loadId":"load-1","target":"my-task","message":"Reading 450 history entries","historyEntries":450}
{"id":"open-task","type":"session_load_progress","loadId":"load-1","target":"my-task","message":"Preparing session"}
{"id":"open-task","type":"session_load_finished","loadId":"load-1","target":"my-task","cancelled":false}
```

**CLI scripts:** `atomic --mode json --session my-task` sends the same events, without an `id`, before the session header. Read one [JSON line](/json) at a time, and check `type`. Do not expect the header on line 1.

Clear your indicator on one of the terminal events (`session_load_finished` or `session_load_failed`), or when the connection closes unexpectedly. `cancelled: true` means that the load stopped and did not open its target. `session_load_failed` gives a reason. The SDK, RPC, and CLI still report their usual errors.

### Search and manage sessions in the picker

Each row in the **Resume** picker shows the session name or the first message, the age, and the message count. It also shows the folder (in the all-folders scope) and the summary.

To filter sessions, use one of three query modes:

- **Word tokens (default):** Words separated by spaces must all match. The match is not case-sensitive. Atomic searches for each word as a substring in the name, title, ID, detail, summary, message text, and folder. If there is no substring match, Atomic uses fuzzy matching on the metadata fields only.
- **Exact phrases:** Put words in double quotes, for example `"auth token refresh"`. Atomic matches the phrase without case sensitivity, with normalized white space. If a quote is not closed, Atomic uses word tokens.
- **Regular expressions:** Start the query with `re:`, for example `re:error\s+50[23]`. Atomic uses JavaScript regex matching that is not case-sensitive. An invalid regex returns no matches.

To change the sort mode, press `Ctrl+S`. The sort modes are:

- **Threaded (default):** Shows forks under their parent, sorted by recent activity.
- **Recent:** A flat list, sorted by modification time.
- **Relevance:** Name matches first, then text matches, then fuzzy matches.

The following keys control the session picker:

| Key | Action |
| --- | --- |
| `↑` or `↓` | Move the selection. |
| `Enter`, or `→` when the search is empty | Resume the selected session. |
| Type, or `Esc` | Filter the list, or clear the search. A second `Esc` closes the picker. |
| `Space` | Toggle the preview when the search is empty. |
| `Tab` | Toggle between the current folder and all folders. |
| `Ctrl+P`, `Ctrl+S`, or `Ctrl+N` | Toggle the paths, the sort mode, or the filter for named sessions. |
| `Ctrl+R` | Rename the session. To clear the display name, submit an empty value. |
| `Ctrl+D`, then `Enter` | Delete the session after a confirmation. For JSONL, Atomic uses the `trash` CLI when it is available. For database stores, it deletes the record. You cannot delete the active session. |
| `Ctrl+Backspace` | Delete the selected session when the search box is empty. |
| `Ctrl+C` | Close the picker from any state. |

### Automatic session summaries

After the agent becomes idle, Atomic makes a one-line summary with the active model. It does this for saved interactive and RPC sessions. It skips `--no-session`, `-p`, JSON mode, internal sessions, and sessions with fewer than 4 entries on the active branch.

These rules apply to summaries:

- A summary reads a maximum of 4,000 tokens of the recent conversation.
- The saved line has a maximum of 160 characters. Atomic truncates a longer line with `…`.
- Summaries count toward the session usage.
- New input or an exit cancels a summary. A later branch summary replaces it.
- If the account has no quota or reaches the [retry limit](/settings#retries-outside-chat), Atomic skips the summary. You can still resume the session.

To disable summaries, set `"sessionSummary": { "enabled": false }` in `settings.json`.

### Internal and subagent sessions

Sessions marked **internal** do not appear in `/resume`, `atomic -r`, `-c`, and `history://sessions`. You can still open them by exact session ID. All subagent sessions are internal, new or forked. A subagent session is in the same session store as its parent session, whatever its working directory or worktree is:

- `history://sessions/SESSION_ID` reads the session of a subagent from any session that shares that store. This also works after a resume on a different machine. If the subagent ran in a different folder, add `?project=PROJECT_DIR`.
- `/tasks` and `subagent({ action: "status" })` read transcripts from the store of the parent session.
- If an 8-hex prefix matches a usual session and internal sessions, `--session` and `--fork` select the usual session.

## Name sessions

To set a display name in Atomic, run `/name SESSION_NAME`. To see the current name, run `/name` with no argument. From the shell, use `--name` (`-n`):

```bash
atomic --name "Refactor auth module"
atomic --name "CI audit" -p "Review this build failure"
```

To clear a display name, select the session in `/resume`, press `Ctrl+R`, and submit an empty value.

## Branch with `/tree` {#branching-with-tree}

Each entry in a session links to its parent, so the entries make a tree. Run `/tree` to return to an earlier turn and try a different approach. The original path stays:

```text
├─ user: "Hello, can you help..."
│  └─ assistant: "Of course! I can..."
│     ├─ user: "Let's try approach A..."
│     │  └─ assistant: "For approach A..."
│     │     └─ user: "That worked..."  ← active
│     └─ user: "Actually, approach B..."
│        └─ assistant: "For approach B..."
```

To filter entries with the inline search bar, type anywhere in `/tree`. The following keys control `/tree`:

| Key | Action |
| --- | --- |
| `↑` or `↓` | Move the selection. |
| `←` or `→` | Page up or down. |
| `Ctrl+←` or `Ctrl+→`, or `Alt+←` or `Alt+→` | Fold or unfold branches, or move between branches. |
| `Shift+L` or `Shift+T` | Set or clear a bookmark label, or toggle the label timestamps. |
| `Ctrl+O` or `Shift+Ctrl+O` | Change the filter: `default`, `no-tools`, `user-only`, `labeled-only`, or `all`. `treeFilterMode` sets the default. |
| `Ctrl+D`, `Ctrl+T`, `Ctrl+U`, `Ctrl+L`, or `Ctrl+A` | Go directly to `default`, `no-tools`, `user-only`, `labeled-only`, or `all`. |
| `Enter` or `Esc` | Select the entry, or cancel. |

When you select an entry in `/tree`, Atomic does one of these actions:

- **A user or extension message:** Atomic moves your active position to its parent, and loads its text into the editor. Then you can edit it and branch. If you select the first user message, the conversation becomes empty, and that prompt is in the editor.
- **An assistant, tool, or compaction entry:** Atomic moves your active position to that entry, and the editor is empty. Then you can continue from there.

Atomic saves the navigation immediately. As a result, your selected branch stays after you quit and resume. If you press `Esc` while Atomic makes a branch summary, Atomic cancels the summary and opens `/tree` again.

## Compare `/tree`, `/fork`, and `/clone` {#tree-fork-and-clone}

The following table compares the three branching commands of Atomic:

| Feature | `/tree` | `/fork` | `/clone` |
| --- | --- | --- | --- |
| Output | The same session | A new session | A new session |
| View | The full tree | A picker of user messages (`Fork from message`) | The active branch |
| Use it to | Try alternatives in place | Start a new session from an earlier prompt | Copy the current path before you continue |
| Summary | An optional branch summary | None | None |

`/fork` and `/clone` start a new session from the active path, with its worktree snapshots. `atomic --fork SESSION_ID`, and **Fork** on a missing directory, copy all branches in the same store. A fork across different stores carries only the current context window. To copy all branches between stores, use `atomic storage export` and `atomic storage import`.

### Shared-history forks {#forks-share-history}

In SQLite and PostgreSQL stores, a fork shares the earlier history with the original session. It does not copy each row. As a result, a fork of a long session is as fast as a fork of a short session.

The fork still behaves as an independent copy. Later edits do not change the fork, and a delete of the original does not change it. Exports always write complete copies. JSONL and in-memory stores always copy. For more information, see [Shared-history forks](/storage#shared-history-forks).

## Summarize abandoned branches

When `/tree` leaves a branch, Atomic can make a summary of that branch. You can select no summary, the default summary, or custom focus instructions. To skip this question and use no summary by default, set `"branchSummary": { "skipPrompt": true }` in `settings.json`. For more information, see [Summarize branches](/compaction/branch-summaries).

## Recall earlier work {#recalling-earlier-work}

From each session or subagent, Atomic can read and search past project sessions through read-only `history://` URLs. This works on SQLite, PostgreSQL, JSONL, memory, and custom stores. The following table shows the URLs:

| URL | What it returns |
| --- | --- |
| `history://` | When you read it, an overview of the history sources. When you search it, a search of recent project sessions. |
| `history://sessions` | Recent sessions of this project, newest first. Use `?limit=N` (maximum 200, default 25) and `?offset=N`. Add `?project=all` or `?project=PROJECT_DIR` only to check other projects. |
| `history://sessions/SESSION_ID` | The full transcript. For large sessions, a structured outline with `:N-M` entry ranges. Large sessions have more than 2,000 entries, bodies that are too large, or cold JSONL files. |
| `history://sessions/SESSION_ID:N-M` | **Entry** ranges that start at 1: `:N`, `:N-M`, `:N+C`, or ranges separated by commas, such as `:1-20,90-120`. To remove the header, add `:raw`. |

Know these `history://` rules:

- **Project isolation:** A read or a search of a session from a different project fails with a project-isolation error. To prevent this error, give `?project=PROJECT_DIR` or `?project=all`.
- **What history search covers:**
  - A search across sessions covers 25 sessions on each page, newest activity first. It skips the current session, unless you give `history://sessions/SESSION_ID` directly. It shows a maximum of 10 matches for each session. For more matches, it shows a `[+N more in this session; search history://sessions/SESSION_ID?cursor=… for them]` note. On SQLite and PostgreSQL, sessions that the [search index](#searches-across-sessions) rules out do not count toward the 25.
  - A search of one session (`history://sessions/SESSION_ID`) returns as many matches as fit in the byte budget. The budget can end in the middle of the matches of one entry. Then the page shows a cursor URL to read the other lines, and a `continue with` URL on line 1 to resume the search.
  - History search skips metadata that is not conversation: thinking blocks, model changes, usage records, labels, context edits, internal extension state, and worktree snapshots. After compaction, the boundary message shows the exact session URL and range to recover earlier details ([Use memory compaction](/compaction/memory-compaction)).
- **Clean terminal text:** Reads and searches automatically remove terminal color and escape codes from tool output. Saved sessions do not change. User and assistant text do not change.
- **Output limits and continuations:**
  - Each `history://` call returns a maximum of **40,000 bytes** of output. It scans a maximum of **250,000 entries**. A search stops after it matches **32 MiB** of entry text. Entries that the search index rules out do not count.
  - Multi-line regex patterns match across a maximum of 16,384 characters or 256 entries.
  - When a call reaches a limit, it stops and gives a `continue with` URL. Continuations of lists across sessions expire after 60 seconds.
  - Searches of one session also report which entries they searched, for example `searched entries 1-480 of 9000`, `searched entries 1-479 of 9000 and part of entry 480`, or `searched no entries from entry 1 of 9000`.
- **Responsive matching:** History reads yield to other work, so the terminal stays responsive. On SQLite or PostgreSQL, searches with single-line patterns run the pattern matching in background worker threads. As a result, the UI stays smooth.
  - If a worker cannot load the native search engine, Atomic matches on the main thread. It shows a warning one time. For more information, see [Fix history searches that match on the engine's thread](#history-searches-on-the-engine-thread).
  - For the internal details of thread slicing and worker routing, see [`docs/history-search-design.md`](https://github.com/bastani-inc/atomic/blob/main/docs/history-search-design.md).

### Slow history searches {#slow-history-searches}

A `history://` read or search can run longer than 10 seconds, for example against a large or remote PostgreSQL database. Then Atomic automatically moves it to the background. It shows a live status line, such as `Search(history-3) · continues in background`. When the search is complete, Atomic sends a completion notice. These limits apply:

- **Adaptive process concurrency:**
  - An Atomic process starts with **16** concurrent history searches across all sessions and subagents. When searches stay fast and busy, the limit increases automatically, to a maximum of **64**. When searches become slow, the limit decreases to a minimum of **4**.
  - More searches wait in a queue, in the order of arrival. Reads never wait behind searches.
  - `kill` can stop a search. A search can also run more than 10 seconds past its 2-minute limit, for example against a store that does not respond. In these cases, the search can release its caller early and drop late output. This occurs only while fewer such searches are in progress than the current concurrency limit. Past that limit, the search keeps its slot until it completes.
- **Two-minute budget:**
  - Each background history task runs for a maximum of **2 minutes** from the call. This time includes the wait in the queue. All `history://` URLs in that call share the time.
  - When the time is over, Atomic returns what it found, with a `continue with` URL for each URL that is not complete. Atomic marks URLs that did not start with `the time budget ran out before this search started`.
  - A task ends sooner when it is complete, when it reaches an output or scan limit, on `kill`, or when the session closes or reloads.
- **Pool for each session:** Each session runs a maximum of **4** active history tasks at the same time. This pool is separate from [shell command slots](/background-tasks#shell-command-slots). Each session keeps the 16 most recent results for late waits.

For the `wait` options of the tool and `kill({ id })`, see [Background history searches](/background-tasks#background-history-searches) and the [Background tasks reference](/background-tasks/reference).

### Fix history searches that match on the engine's thread {#history-searches-on-the-engine-thread}

A pattern worker can be unable to load the native search engine. Then, for the rest of the process, Atomic matches history searches on the thread of the engine. This makes the terminal slow while many searches run. Atomic shows this warning one time:

```text
History searches match on the engine's own thread: a pattern worker could not load the native search engine from PATH_FROM_WARNING.
```

`PATH_FROM_WARNING` is the path from which the pattern worker tried to load the engine. In a native install, it is the `node_modules/@bastani/atomic-natives` folder next to the `atomic` executable, or a file in that folder.

To correct the problem, do these steps:

1. Make sure that the path in the warning exists. Replace `PATH_FROM_WARNING` with the path from the warning:

   ```bash
   ls -- 'PATH_FROM_WARNING'
   ```

   In PowerShell, run `Test-Path -LiteralPath 'PATH_FROM_WARNING'`. The quotes keep a path with spaces together. `-LiteralPath` makes brackets in the path literal.

2. If the path is missing or its folder is empty, repair the install:
   - Run the [native installer](/getting-started/installation#release-archive) again. It replaces missing or damaged files.
   - If you unpacked a release archive manually, unpack the full archive again.
   - If a package manager installed Atomic, install it again with that package manager.
3. Restart Atomic in each terminal where it runs. A running engine continues to match on its own thread until its process ends, also after you repair the install.

If the path exists and the warning appears again after a restart, report the problem. Include the warning text and the output of `atomic --version`.

### The history search index {#history-search-index}

On SQLite and PostgreSQL storage, Atomic keeps a search index of your session history. As a result, `history://` searches read only entries that can match, for sessions of all lengths. JSONL and in-memory storage keep no index, and scan entries directly.

A search still scans each entry that the index does not cover yet. As a result, incomplete coverage only makes searches slower. It never misses matches. Output limits, time limits, and `continue with` URLs work the same in both cases.

#### How the index stays current {#how-the-index-stays-current}

- **New entries:** Interactive sessions automatically index newly saved entries. On quiet stores, this takes less than a second. During large bursts of writes, for example large batches of subagents, Atomic paces the index writes. As a result, saves and searches stay responsive.
  - Scripted sessions (`atomic -p`, RPC, or SDK) do not index entries immediately. The background catch-up indexes them later. You can also run `atomic storage index` immediately after a scripted batch.
- **Older sessions:** One interactive session at a time holds a store lease to catch up on unindexed sessions, newest modified first. After a restart, it continues where it stopped. It checks again every 10 minutes for newly imported or scripted sessions.
- **Prioritized sessions:** Some actions move a session to the front of the catch-up. These actions are a resume, a continue, a fork, or a scan of 256 or more unindexed entries.
  - On PostgreSQL, this request is shared for 1 hour. As a result, the lease holder on a different machine finds it too.
  - Sessions that are far behind get indexed in batches together with active saves. They do not wait for older sessions in the backlog.
- **PostgreSQL roles and failures:** On PostgreSQL, the owner role creates the lease table on open, or through `atomic storage migrate`. Until then, sessions of the runtime role index only the entries that they save.
  - If indexing fails, your session continues normally. Searches scan the unindexed entries.
  - [Debug mode](/development#debugging) logs each kind of error one time.

#### How searches across sessions use the index {#searches-across-sessions}

On SQLite and PostgreSQL, `history://sessions` searches query the index first. As a result, Atomic does not read the sessions that the index rules out. These sessions do not count toward the page of 25 sessions:

- **Up to 2,048 sessions:** Atomic reads the order, newest first, from the index of the sessions table. It keeps that order across `&o=` continuation URLs.
- **More than 2,048 sessions:** Atomic pages directly through the index. It does not list the full project. If the modification time of a session changes between pages, Atomic can skip the session or see it again. It searches unchanged sessions one time.
- **Fallback listing:** Some stores list all sessions of the project, and still filter covered sessions through the index. These are stores with timestamps that are not ISO, legacy JSONL sessions that were not imported, and custom adapters without `listPage`.
- **Coverage line and one-time index setup:** The results contain a coverage note, for example `searched sessions 1-180 of 6308 (172 ruled out by the search index, 3 not fully indexed)`.
  - On writable SQLite stores and PostgreSQL owner connections, the first read or search of `history://sessions` adds three indexes to the sessions table. This occurs one time. It takes from less than a second to about 5 seconds on 75,000 sessions.
  - Read-only stores and PostgreSQL roles that are not the owner use the existing indexes, if present. If not, they scan the sessions table. They do not create the indexes. An owner creates them when it runs `atomic storage migrate` or reads `history://sessions`.

#### How the catch-up stays out of your way {#catch-up-pacing}

The background catch-up runs at a low priority. It slows down automatically when your session saves entries or when your machine is busy. It prefers idle periods, after 30 seconds without saves. The catch-up does not slow down the immediate indexing of your active session.

While the coverage is below 100%, run `atomic storage index status` from time to time to monitor the catch-up:

- **`Background indexing: an Atomic session is indexing the rest now.`** The catch-up continues. Small histories are complete in seconds.
- **`Background indexing: paused`** The session that holds the lease saves entries now. It continues the catch-up after the saves stop.

For the exact pacing constants and the backoff schedule, see [`docs/history-search-design.md`](https://github.com/bastani-inc/atomic/blob/main/docs/history-search-design.md).

#### What a search tells you {#search-index-notes}

A search adds one `:0:` note line when the index could not narrow the results. Atomic does not show the line when there are no matches across full coverage, or when the byte budget is too small. The note can tell you about these conditions:

- **Unindexed entries:** The note appears when a search scans 256 or more unindexed entries. It tells you if Atomic indexes the current session now. If not, it points to `atomic storage index` and `atomic storage index status`.
- **Patterns that the index cannot use:** The note appears when one or more alternatives of the pattern do not contain a required literal substring of 3 or more characters. Examples are `q\d{4}`, `(?:invoice)?q\d{4}`, and `invoice|q\d{4}`. The pattern `invoice|receipt` can narrow. The note tells you to add literal text, so that the index can narrow the candidates.

#### Check and complete the index {#check-the-index}

To see how much of your history the index covers, run this command:

```sh
atomic storage index status
```

The command shows the coverage of sessions and entries, for example `Search index: 348 of 71,201 sessions complete, 2,060,590 of 19,036,033 entries indexed (10.8%).` It also shows the state of background indexing: `running`, `paused`, or `idle`. `atomic storage status` shows the same coverage on its `search index:` line.

To index all other sessions immediately at full speed, do these steps:

1. Run the indexer:

   ```sh
   atomic storage index
   ```

   Atomic indexes each session up to its current last entry. It shows progress on stderr, a maximum of one time every 10 seconds. You can continue to use your sessions.
2. Optional: To stop early, press `Ctrl+C`. The next run continues where you stopped.
3. Make sure that `atomic storage index status` shows `100%`.

For all options, the JSON output, and the exit codes, see [Storage commands](/reference/cli#storage-commands) in the CLI reference.

## Session storage {#session-storage}

By default, Atomic automatically saves sessions in `~/.atomic/workflows/journal.sqlite`. To change the session storage, to share PostgreSQL across machines, or to move sessions between stores, see [Session storage](/storage). For repository snapshots, see [Worktree snapshots](/worktree-snapshots).

Know these session storage behaviors:

- **Sessions from older releases:** With the default SQLite store, legacy JSONL sessions in `~/.atomic/agent/sessions` still appear in `/resume` and `--continue`. When you open one, Atomic imports a copy into SQLite. The original file does not change.
- **Project settings:** Project session storage settings apply after you [trust the project](/security). New sessions use the project store. Resumed sessions stay in their original store.
- **Importing exports:** `--import EXPORT_FILE` or `/import EXPORT_FILE` imports a `.jsonl` export. Atomic upgrades older formats automatically. It refuses duplicate session IDs.
- **Temporary runs (`--no-session`):** Atomic writes nothing to a resumable store. During a `--no-session` run, Atomic can release an idle subagent from memory. Then the history of that subagent stays in a temporary file, which Atomic deletes at exit.

### Choose a store {#choosing-a-store}

In `settings.json`, set `sessions.storage` for session storage only. To set the session storage and Intercom together, set the top-level `storage`:

```json
{
  "sessions": {
    "storage": { "path": "sessions.sqlite" }
  }
}
```

The following table shows the supported forms of a session storage object:

| Value | Session storage |
| --- | --- |
| `{ "path": "sessions.sqlite" }` | A [local SQLite](/storage/sqlite) file. |
| `{ "dir": "sessions" }` | A [JSONL directory](/storage/jsonl). This form is valid only in `sessions.storage` and `ATOMIC_SESSIONS_STORAGE`. |
| `{ "memory": true }` | Memory only. Atomic loses the sessions at exit. |
| `{}` | The default SQLite file. In the top-level `storage`, this file is `~/.atomic/storage.sqlite`. |
| `{ "adapter": "...", "options": {}, "secrets": {} }` | [PostgreSQL](/storage/postgres) or a [custom adapter](/storage/custom-adapters#selecting-an-adapter). |

A selection with a higher precedence replaces a lower one as a full object. Atomic does not merge their fields. For more information, see [Which selection wins](/storage#which-selection-wins). Relative paths in settings start from the [storage home](/storage#storage-home). Relative paths in `--session-dir`, `--session-store`, and `ATOMIC_CODING_AGENT_SESSION_DIR` start from your current directory.

Session storage flags obey these rules:

- You cannot use `--session-store` together with `--session-dir` or `--no-session`.
- You cannot use `ATOMIC_CODING_AGENT_SESSION_DIR` together with `ATOMIC_SESSIONS_STORAGE`, `--storage`, or `--storage-file`.
- `--session-prefix` applies only with `--session-store` on a local SQLite file. The prefix must match `[A-Za-z_][A-Za-z0-9_]*`, and it must not start with `sqlite_`. For PostgreSQL, use a lowercase prefix of a maximum of 24 characters in `storage.prefix` or `atomic storage join --prefix`.
- If the storage configuration is invalid or a store cannot be reached, Atomic always fails with an error. It never uses memory instead.

## Troubleshoot sessions

If Atomic cannot open, resume, or read a session, examine these problems:

- **The session is already open (`exit 75`):** A different live Atomic process holds that session. Close the other window, or wait for it to exit. You can also branch from it with `atomic --fork SESSION_ID`.
- **The 8-hex prefix is ambiguous:** Give the full session ID from the list of matches.
- **A project-isolation error when you read `history://`:** The target session is in a different folder. To read across projects, give `?project=PROJECT_DIR` or `?project=all`.
- **The directory is missing when you resume:** Do these steps:
  1. Go to the directory where you want to work.
  2. Run `atomic --session SESSION_ID`.
  3. At the prompt, select **Continue** or **Fork**.

## Next steps

- For the selection of a store in code, `SessionStore` implementations, and the rules to close stores in Node.js and TypeScript, see [SDK session storage](/sdk/storage).
- For JSONL schemas, entry types, and `SessionManager` methods, see [Session file format](/session-format).
- To save and restore the repository state with sessions, see [Worktree snapshots](/worktree-snapshots).
