---
title: "Built-in tools"
sidebarTitle: "Built-in tools"
description: "Reference for Atomic's built-in coding tools, path and resource selectors, background shell execution, task tracking, output persistence, and error codes."
---

For developers configuring Atomic's built-in tools and extension or SDK authors checking exact tool contracts, this reference covers default tools, path selectors, shell observation, output caps, and typed error codes. Atomic enables 10 core tools by default on macOS and Linux (11 on native Windows when PowerShell is installed), while `ls` and `tool_search` stay off until you enable them. For script composition, external tool servers, and web tools, see [Codemode](/codemode), [MCP servers](/mcp-servers), and [Web access](/web-access).

The following table lists every built-in tool and its default state:

| Tool | Default | Purpose |
| --- | --- | --- |
| [`read`](#read-and-path-selectors) | Enabled | Reads files, directories, images, documents, archives, SQLite databases, internal resources, and public URLs. |
| [`edit`](#edit) | Enabled | Applies exact-text replacements to an existing file. |
| [`write`](#write) | Enabled | Creates or overwrites files, archive members, SQLite rows, and merge-conflict resolutions. |
| [`bash`](#bash) | Enabled | Runs shell commands and observes background shell tasks. |
| [`powershell`](#powershell) | Windows only | Runs PowerShell commands on native Windows when PowerShell 7 or Windows PowerShell 5.1 is installed. |
| [`kill`](#kill) | Enabled | Stops a running background shell or history task started in the current session. |
| [`find`](#find-and-search) | Enabled | Locates filesystem paths by glob. |
| [`search`](#find-and-search) | Enabled | Searches file and resource contents with a regular expression. |
| [`todo`](#todo) | Enabled | Manages file-based tasks in `.atomic/todos`. |
| [`ask_user_question`](#ask_user_question) | Enabled | Shows interactive multiple-choice or confirmation prompts in the terminal UI. |
| [`codemode`](#codemode) | Enabled | Runs sandboxed JavaScript to compose tool calls and return filtered output. |
| [`ls`](#ls) | Off | Lists directory entries alphabetically. |
| [`tool_search`](#tool_search) | Off | Activates deferred tools on demand for direct calls. |

`codemode` and `tool_search` come from built-in extensions: `--no-builtin-extensions` leaves them out, while `--no-extensions` keeps them (see [Resource options](/reference/cli#resource-options)). Bundled integrations also add [`code_search`](#code_search), web search and fetching, MCP servers, subagents, and Intercom:

<Columns cols={2}>
  <Card title="Codemode" href="/codemode">
    Sandbox globals, return shapes, branch storage, classifiers, image generation, and limits.
  </Card>
  <Card title="Background tasks" href="/background-tasks">
    Observe, steer, and stop long-running shells, subagents, and slow history reads.
  </Card>
  <Card title="Web access" href="/web-access">
    Search the web, fetch webpages, PDFs, GitHub repos, and videos, and query DeepWiki.
  </Card>
  <Card title="MCP servers" href="/mcp-servers">
    Connect external stdio and streamable HTTP tools, resources, and OAuth logins.
  </Card>
</Columns>

## Execution rules and diagnostics

Within a single assistant turn, Atomic schedules tool calls using the following rules:

- **Tool concurrency:** Built-in tools run in two scheduling modes:
  - **Exclusive:** `codemode`, `edit`, `write`, `todo`, `ask_user_question`, and `bash` or `powershell` with `pty: true` (pseudo-terminal mode) each wait for earlier calls in the same turn to finish and block later calls until they complete.
  - **Parallel:** `read`, `find`, `search`, `ls`, `kill`, `tool_search`, non-PTY shell commands, Model Context Protocol (MCP) tools, and web-access tools can run in parallel between exclusive calls.
- **Stuck tool cancellation:** When you interrupt a turn (for example with `Esc`), Atomic waits up to 10 seconds for a tool call that ignores cancellation to stop before abandoning it with an `Operation aborted` error and discarding any late return. Override this grace period in milliseconds with `ATOMIC_TOOL_ABORT_GRACE_MS` (`0` skips waiting).
- **Active tool inspection:** Run `/tools` to see active tools, why inactive tools are off, and any unrecognized names in `defaultTools`. Its **Git** section reports which `git` binary Atomic uses (`system`, `provisioned` portable Git, or `unavailable` with an install command) and any failed portable Git update. See [Git](/getting-started/installation#git). SDK and remote procedure call (RPC) clients get the same report from [`session.getToolStatus()`](/sdk/reference#checking-tool-status) and [`get_tools`](/rpc/protocol#get_tools).
- **Malformed tool arguments:** If a model produces invalid or truncated JSON arguments, Atomic rejects the call without running a partial request and returns the original arguments so the model can retry.

## Enable and restrict tools

Control which tools a session exposes from the CLI, settings, SDK, or extensions.

The following table shows where to configure active tools:

| Where | How to configure | Reference |
| --- | --- | --- |
| CLI (single run) | `--tools`, `--exclude-tools`, `--no-builtin-tools`, `--no-tools`; `--no-builtin-extensions` keeps the built-in extensions' tools from registering at all | [CLI tool options](/reference/cli#tool-options) |
| Settings (persistent) | `defaultTools` in `~/.atomic/agent/settings.json` or trusted `.atomic/settings.json` | [Tool settings](/settings#tools) |
| SDK (`createAgentSession`) | `tools`, `excludedTools`, `noTools`, `customTools`, and `builtins` (`subagents`, `mcp`, `web-access`, `intercom`) | [SDK tools](/sdk/reference#tools) and [Custom tools](/sdk/reference#custom-tools) |
| Extensions | Register or override tools with `atomic.registerTool()` and `defineTool()` | [Authoring custom tools](/extensions/authoring#custom-tools) |

## `read` and path selectors

`read` reads files, directories, images, documents, archives, SQLite databases, internal Atomic resources, and public HTTP(S) URLs through one `path` parameter. When reading past sessions through `history://`, it also supports background observation using the same `wait` and `action: "wait"` model as `bash`.

`read` supports two mutually exclusive call modes:

- **Read a target:** Pass `path` (required), plus optional `wait` (used only for `history://` URLs; ignored for local files, directories, archives, SQLite, and web URLs).
- **Wait on a background history read:** Pass `action: "wait"`, `id` (the task ID returned earlier, such as `"history-3"`), and optional `budgetMs` (milliseconds; omit for the default 10-second wait, or pass `0` to check immediately). A wait ignores `path` and `wait`. This wait observes only `history-N` tasks from a `history://` read or search that continued in the background. To wait for a shell command use [`bash`](#bash), and to wait for a subagent use [`subagent`](/subagents).

`read` tells the two modes apart the way [`bash`](#bash) does. A task ID that isn't a `history-N` ID never turns a read into a wait.

The following call reads lines 10 through 40 of a local file:

```json
{ "path": "src/example.ts:10-40" }
```

The following call reads past session entries with a 30-second foreground wait budget:

```json
{
  "path": "history://sessions/019f6a2e:1-50",
  "wait": { "kind": "foreground", "budgetMs": 30000 }
}
```

The following call starts a background history read and returns a task ID immediately:

```json
{ "path": "history://sessions/019f6a2e", "wait": { "kind": "background" } }
```

The following call waits up to 15 seconds on a running history task. Replace `TASK_ID` with the task ID the read returned, such as `history-3`:

```json
{ "action": "wait", "id": "TASK_ID", "budgetMs": 15000 }
```

When you read a past session, leaving out `wait` or using `wait: { kind: "foreground" }` waits up to 10 seconds by default. If the read takes longer, it keeps running and returns a task ID. Use `wait: { kind: "background" }` to get a task ID right away, or `wait: { budgetMs: 5000 }` to wait up to five seconds (string decimals such as `"5000"` also work). Passing `null` for optional fields is the same as leaving them out.

<Note>
Background `history-N` tasks are process-local: they don't appear in `/tasks`, and they cancel without a completion notice if the session closes or `/reload` runs. Background shells are different: they appear in `/tasks` and keep running across `/reload`. See [Slow history searches](/sessions#slow-history-searches) and [Background tasks](/background-tasks).
</Note>

Reading a directory returns a depth-2 tree sorted by most-recent modification time (with sizes and ages). It prunes `.git` and `node_modules` and caps each child directory at 12 entries while preserving the oldest shown entry with an elision marker.

### Lines and local resources

For local text files, `read` returns plain text with line feed (LF) line endings, no per-line numbers, and no trailing newline. Existing file or directory names take priority over selector parsing (so `notes:0` or `build:12` reads that literal file when it exists). Otherwise, Atomic parses a trailing `:...` as a selector:

- **Line selectors:** Supported forms are `file.ts:5-16`, `file.ts:L5-L16`, `file.ts:5..16`, `file.ts:5+3` (start plus count), `file.ts:5-` or `file.ts:5` (line 5 to end of file without widening), `file.ts:5:16` (colon range or grep-style `file:<line>:<col>`), comma-separated ranges (`file.ts:5-16,960-973`), and URL line ranges (`https://example.test/page:5-8`). Line numbers are 1-indexed (`:0` fails with an error), and adjacent or overlapping ranges sort and merge automatically. Bounded reads add one leading and three trailing context lines, prefix each slice with `[Lines 9-14 of 40]`, and end limited reads with the continuation selector. Append `:raw` for exact bytes, carriage return and line feed (CRLF) endings, or raw notebook JSON without labels. Out-of-range selectors report beyond end of file (EOF). On `history://sessions/<id>:A-B`, numbers select 1-indexed session entries rather than lines.
- **Oversized reads (blocking compared with truncation):** Local text reads—both unselected whole-file reads and explicit line ranges—stop with an error when the output exceeds 50,000 characters, asking for a narrower line range or byte slice instead of silently truncating. Head truncation at 3,000 lines or 50 KiB applies only when the read stays within 50,000 characters (for example, more than 3,000 short lines or multi-byte UTF-8 exceeding 50 KiB inside 50,000 characters). Archive, SQLite, document, and internal-URL reads also stop with an error whenever the unselected or selected text exceeds 50,000 characters or 50 KiB. Only unselected HTTP(S) URL reads truncate automatically (see [Documents and URLs](#documents-and-urls)).
- **Images:** `read` detects supported image files, resizes them automatically by default to match the active model's resize profile, and returns an image block. If the active model doesn't accept images, Atomic warns you and sends a placeholder instead.
- **Archives (`read`, `search`, `write`):** Supports `.zip`, `.jar`, `.tar`, `.tgz`, `.tar.gz`, and `.gz` (gzipped tar archives only—not standalone single-file `.gz` streams) without Python. Limits are 256 MiB per tar archive, 64 MiB per member, and 500 entries per directory listing. ZIP reading supports stored and deflate entries; ZIP selective writes reject entries with data descriptors. Tar rejects sparse files and base-256 numeric fields, and tar writes preserve other members and file modes while refusing to overwrite links, directories, duplicate members, or damaged headers. Member names can contain `raw`, `conflicts`, `1`, `L1`, or `raw:notes.txt`. Archive writes reject directory targets ending in `/`.
- **SQLite (`read`, `search`, `write`):** Supports `.sqlite`, `.sqlite3`, `.db`, and `.db3` files (including Windows drive paths). Non-SQLite files with those extensions are treated as plain files. See [SQLite limits and writes](#sqlite-limits-and-writes) for syntax and examples.
- **Atomic's own open database:** On Linux and macOS, while Atomic's process has a SQLite database open, such as its session store `journal.sqlite`, `read`, `write`, and `edit` refuse a file that process holds open, under any name, including through SQLite and archive selectors, `local://`, and a `search` of one file's line range. Those files include the database file and its `-shm` file, and reading or writing them in Atomic's process would release the locks Atomic's own connection holds on the database. When Atomic can't read the list of files its process holds open, it refuses every file. The output files of Atomic's own running commands read as usual. The check uses a snapshot of the files Atomic's process holds open and of the file the requested path resolves to at the time of the check. Nothing holds them fixed until the tool opens the file, so if the requested path, a link or folder on its way, or the process's open files change in that interval, the tool can open a file the check would have refused. Don't change paths or links that a running tool call uses. To read the database, use `history://` for sessions, or query it from another process, such as `sqlite3 -readonly` through the `bash` tool on the path `atomic storage status` shows. Folder searches don't open files in Atomic's process then either (see [`find` and `search`](#find-and-search)).

<Note>
**Workspace containment:** Archive selectors (`archive.zip:member`) and SQLite selectors (`app.db:users`)—like `local://`—must stay inside the current working directory and reject any path outside it, even through symlinks. Ordinary file paths in `read`, `write`, and `search` aren't restricted to the working directory.
</Note>

### Internal URLs and web schemes

The following table lists every supported URL scheme, which tools accept it, and its permissions:

| Scheme | Supported tools | Access | Purpose |
| --- | --- | --- | --- |
| `local://` | `read`, `search`, `write`, `find`, `bash` | Read and write | Workspace-relative local resources mapped to their underlying filesystem paths. |
| `skill://` | `read`, `search`, `find`, `bash` | Read-only | Loaded skills by name: `skill://tdd` reads the skill's `SKILL.md`, `skill://tdd/references/guide.md` reads a bundled file, and `skill://tdd:10-40` selects lines. A plain name resolves the winning skill; `skill://tdd@user` picks a specific scope. Whole reads of `skill://<name>` (no subpath, range, or `:raw`) prepend `Base directory for this skill: skill://<name>/`. See [Skill addresses](/skills#skill-addresses). |
| `artifact://<id>` | `read`, `search`, `find`, `bash` | Read-only | Saved tool output artifacts (such as full text from truncated URL reads). |
| `conflict://` | `read`, `search`, `write` | Read and write | Inspect and resolve Git merge conflicts under the working directory (individual sides are read-only; rejected by `find`; stays literal in `bash`). |
| `history://` | `read`, `search` | Read-only | Past sessions for this project ([Recalling earlier work](/sessions#recalling-earlier-work); rejected by `find` and `write`; stays literal in `bash`). |
| `tool-output://<sha256>` | `read`, `search` | Read-only | Persisted tool output stored in a blob-capable session store, including line ranges like `tool-output://<sha256>:1-200` (rejected by `find` and `write`; stays literal in `bash`). |
| `http://`, `https://` | `read` | Read-only | Public web pages (rejected by `search` and `write`; stays literal in `bash`). |

Any other `scheme://` is rejected by `read`, `search`, and `write`, and stays literal text in `bash`. `local://` paths can't leave the workspace (even through symlinks), and `skill://` paths can't leave the skill's folder.

### SQLite limits and writes

Use colon and query selectors to inspect tables, filter rows, run read-only SQL, or write individual rows.

The following call filters and sorts rows from a table:

```json
{ "path": "data/app.db:users?where=active=1&order=created_at:desc&limit=10" }
```

The following call runs a read-only `SELECT` query:

```json
{
  "path": "data/app.db?q=SELECT id, email FROM users WHERE active = 1 LIMIT 20"
}
```

The following call reads a single row by primary key:

```json
{ "path": "data/app.db:users:42" }
```

SQLite selectors enforce the following rules and limits:

- **Read limits:** Reading a table (`app.db:users`) returns its schema plus five sample rows by default. Supported query parameters are `limit` (max `500`), `offset`, `where`, `order` (`col:asc,col2:desc`, defaulting to `asc`), `schema=true` (or `1`), `sampleRows` or `sample_rows` (clamped `0` to `100`), and `id` (aliases `:rowId`). Query reads default to 20 rows (max `500`). Table listings cap at 500 (excluding `sqlite_%`); row counts probe up to 50,001 rows.
- **Query and filter safety:** Raw `?q=` accepts a single `SELECT` statement (max 1,000 rows). Both `?q=` and `where=` block `sqlite_%`, `pragma_*`, `ATTACH`, `DETACH`, `UNION`, `INTERSECT`, `EXCEPT`, `load_extension`, comments (`--`, `/*`, `*/`), and `;`. Raw `?q=` also blocks mutating schema and data statements (`INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `CREATE`, `REPLACE`, `VACUUM`, `REINDEX`), and `where=` also blocks `SELECT`, `LIMIT`, `OFFSET`, and `PRAGMA`.
- **Writes:** Table writes (`write` to `app.db:users`) accept `{}` (`INSERT DEFAULT VALUES`) or a JSON5 object (unquoted keys, single quotes, comments, trailing commas, `+`, and hex numbers) with valid column names and scalar values. On table inserts, a JSON `"id"` key maps automatically to a single primary key column of another name. Row writes (`app.db:users:42`) update that row; empty content deletes the row only when a row ID is specified. SQLite writes reply `Inserted row into <table>`, `Updated row ...`, or `Deleted row ...`.
- **Row addressing:** Target a row by primary key (`data.sqlite:users:42`), `rowid` (tables without a primary key), or a JSON array for composite keys (`data.sqlite:members:["acme",2]`; partial keys are rejected). Row IDs are never misread as line ranges (`data.sqlite:events:2024-01-05`), untyped key columns match numeric IDs numerically, and Atomic stops any update or delete affecting more than one row.

### Conflict resolution and file writes

Use `conflict://` selectors to inspect and resolve Git merge conflicts in place:

- **Conflict reads:** `conflict://*` lists up to 100 conflict regions across up to 10,000 scanned files under the working directory (skipping `.git`, `node_modules`, and `.gitignore` or `.ignore` paths; files previously read with `:conflicts` appear first in read order). Conflict IDs are 1-indexed (`conflict://1`, never `conflict://0`). `conflict://<id>` shows `ours`, `theirs`, and `base`; `conflict://<id>/ours`, `theirs`, or `base` returns one read-only side.
- **Marker matching:** Matches exact Git 7-character markers (`<<<<<<<`, `|||||||`, `=======`, `>>>>>>>`, alone or followed by a space and label) in order. Longer runs such as Markdown `==========` stay untouched, and malformed regions are skipped.
- **Conflict writes:** Write to `conflict://<id>` or `conflict://*` using literal text or `@ours`, `@theirs`, and `@base` (preserving that side's exact bytes). Other text writes as UTF-8 using the region's line endings while keeping the rest of the file byte-identical. Atomic refuses stale conflicts that changed on disk since reading.

### Documents and URLs

When `read` opens documents or HTTP(S) URLs, the following rules apply:

- **Formats:** Extracts readable text from HTML URLs, Jupyter notebooks (0-based `cell:N` IDs, preserving unknown fields), and PDF, `.doc`, `.docx`, `.ppt`, `.pptx`, `.xls`, `.xlsx`, `.rtf`, and `.epub` documents (including extensionless downloads identified by `Content-Type`).
- **URL normalization and fetching:** `read` accepts `http://`, `https://`, bare `www.*` URLs (defaulting to `https://`), and repairs collapsed single-slash schemes (`https:/example.com`). Fetches use a 10-second timeout, follow up to five redirects, cap response bodies at 10 MiB, and keep a session-scoped cache of 100 entries.
- **Markdown discovery:** For HTML pages, `read` checks for a native Markdown representation through an alternate `<link>` tag, a `.md` URL suffix, or `Accept: text/markdown` content negotiation. Otherwise it converts the HTML to Markdown; only if conversion yields 100 characters or fewer or looks low-quality does it probe `llms.txt` and `llms.md` endpoints (including `/.well-known/llms.txt` and parent path segments).
- **Output caps and line ranges on URLs:** Unselected HTTP(S) URL reads cap at 300 rendered lines or 50 KiB and truncate instead of blocking, saving the full output as an artifact (`Full output: artifact://<id>`). Passing a line range on a URL (`https://example.com/page:5-20`) bypasses the session cache, Markdown discovery, and HTML-to-Markdown conversion (falling back to plain HTML stripping), and blocks with an error if the selected range exceeds 50,000 characters or 50 KiB.

<Warning>
**Network safety:** `read` blocks private, `localhost`, `.localhost`, cloud-metadata, multicast, and reserved IP targets (including alternate numeric IPv4 and IPv6 forms and redirects). Set `ATOMIC_ALLOW_PRIVATE_URL_READS=1` only when a workflow must read private URLs. By contrast, [`fetch_content`](/web-access#fetch-pages-and-media) lets you fetch local and private HTTP URLs directly while keeping private URLs out of third-party fallbacks.
</Warning>

## `edit`

Use `edit` to replace part of an existing file without rewriting the whole file. Copy the text you want to change from the file so it matches in exactly one place. You don't have to call `read` first if you already know what's in the file.

Suppose `example.js` contains the following function:

```js
function run() {
  if (ready) {
    start();
  }
}
```

The following request adds `prepare();` before `start();`, even though `oldText` is less indented than the file:

```json
{
  "path": "example.js",
  "edits": [
    {
      "oldText": "if (ready) {\n  start();\n}",
      "newText": "if (ready) {\n  prepare();\n  start();\n}"
    }
  ]
}
```

The `edit` call accepts the following parameters:

- `path`: the file to change, either an absolute path or one relative to the working directory.
- `edits`: the list of replacements to make in that file.
- `oldText`: the text to find. In JSON, `\n` starts a new line.
- `newText`: the replacement text. Use `""` to delete the matched text.

All replacements match against the file before any edits apply. If two replacements overlap, combine them into one. If any replacement fails, `edit` leaves the whole file unchanged. For integrations that send an edit in another form, `edit` also accepts a single object in `edits`, an array or object encoded as a JSON string, or `oldText` and `newText` next to `path`.

### How `edit` finds the text

`edit` tries three matching stages in order and stops with an ambiguity error if any stage finds multiple matches:

1. Exact character-for-character match.
2. Fuzzy match that ignores trailing spaces on a line, curly versus straight quotes, and similar equivalent characters.
3. Whole-line indentation-flexible match. The block can be indented more or less than the file as long as the lines nest in the same way. If one block matches and the indentation converts consistently, `edit` adjusts the replacement to match the file's tabs or spaces. It never ignores differences in spaces between words.

In the preceding example, the `if` block has the same nesting in the request and the file, so `edit` preserves the file's indentation:

```js
function run() {
  if (ready) {
    prepare();
    start();
  }
}
```

In interactive mode, review the file preview to see the exact indentation `edit` writes to disk.

### When an edit fails

If the text appears more than once, add nearby lines to `oldText` so it matches only one place, and keep those lines in `newText`. If nothing matches in a nonempty file, `edit` points to the closest lines and shows where the text differs. For example, if you copy the block with its indentation but write `halt();` where the file has `start();`, `edit` returns the following error:

```text
Could not find the exact text in example.js. Closest match: lines 2–4. Line 3: oldText has "halt();", file has "start();".
```

To fix it:

1. Reopen the file and copy the exact lines, including their indentation, into `oldText`.
2. Give `newText` the same indentation.

Extensions and SDK integrations can branch on the [edit error codes](#edit-and-write-errors) instead of parsing message text.

`edit` works on UTF-8 text and keeps the file's line endings and byte order mark if present. To edit a Jupyter notebook (`.ipynb`), use the `# %% [code] cell:N` format shown by `read`; `edit` preserves cell metadata, outputs, and execution counts and shows the notebook preview with the result.

## `write`

`write` creates a file or replaces its full content (`path` and `content`), creating missing parent directories automatically and returning `Successfully wrote to <path>`. No prior `read` is required. Use `edit` for targeted changes to existing files.

`write` also supports archive members, SQLite table and row selectors, `conflict://` resolutions, and `local://` resources (see [Lines and local resources](#lines-and-local-resources) and [Edit and write errors](#edit-and-write-errors)).

## `bash`

`bash` runs shell commands in the workspace and observes or waits on background shell tasks. It supports two mutually exclusive call modes:

- **Run a command:** Pass `command` (required) with optional `cwd`, `env`, `timeout`, `wait`, `pty`, and `heartbeatMs`.
- **Wait on a command that continued in the background:** Pass `action: "wait"`, `id` (the shell task ID, such as `"task-1-0-3"`), and optional `budgetMs`. A wait ignores `timeout`, `wait`, and the other command fields.

Atomic tells the two modes apart by what a call names, not by `action` alone:

- A call with `command` and no task ID runs the command. Atomic ignores a stray `action: "wait"`, an empty `id`, and a valid `budgetMs`, which some models send because their provider makes every field required. Any other `action`, an `id` that isn't a string, or an invalid `budgetMs` refuses the call, and the error shows the call to send.
- A call with a task ID and no `command` waits, even without `action`. A call with `action: "wait"` and a task ID also waits when it carries `command` or other command fields, and Atomic ignores those fields.
- A call with both `command` and a task ID but no `action: "wait"` is refused. The error shows the corrected call for each mode, using the call's own values, such as `bash({ command: "npm test" })` and `bash({ action: "wait", id: "task-1-0-3" })`.

The following call runs a test suite and waits up to 30 seconds before yielding:

```json
{ "command": "npm test", "wait": { "kind": "foreground", "budgetMs": 30000 } }
```

The following call starts a dev server in the background immediately:

```json
{ "command": "npm run dev", "wait": { "kind": "background" } }
```

The following call waits up to 15 seconds for more output from a background shell task. Replace `TASK_ID` with the task ID the command returned, such as `task-1-0-3`:

```json
{ "action": "wait", "id": "TASK_ID", "budgetMs": 15000 }
```

Keep the following execution, observation, and output rules in mind:

- **Observation and background yield (`wait`, `action: "wait"`):** `wait` controls how long the tool observes output and never changes the execution `timeout`. When `wait` is omitted (or `wait: { kind: "foreground" }` omits `budgetMs`) in interactive and standard sessions, Atomic yields automatically after 10 seconds while the command keeps running in the background. Pass `wait: { kind: "background" }` (without `budgetMs`) to return immediately with the task ID after the command starts, or `wait: { kind: "foreground", budgetMs }` to wait up to `budgetMs` milliseconds before yielding. Passing `null` for optional fields works the same as omitting them; non-null conflicting fields or invalid values are rejected. Background mode and task waits require a session with background task support (standalone SDK sessions without a task supervisor wait until the command finishes).
- **Incremental paging on `action: "wait"`:** Calling `{ action: "wait", id, budgetMs? }` (`0` checks immediately) on a running task reads incremental output from the last observed byte offset in 8 KiB pages (printing `[Additional output not shown; wait again to retrieve retained output.]` if more output is already buffered). After the task finishes, waiting reads the full retained output from byte 0.
- **`cwd` and leading `cd`:** Sets the working directory for the command. If `cwd` is omitted, a leading `cd <path> && ...` or `cd <path>; ...` sets the working directory when `<path>` is a single literal word (optionally single- or double-quoted, with no variables, globs, or leading `-`). Unquoted `~` and `~/` expand to your home directory. Atomic skips stripping when `CDPATH` applies to a non-dot relative path or the local directory can't be entered. If your shell's startup files define `cd` as an alias or function, such as nvm's `cdnvm`, the command still starts in that directory, then returns to the original one and runs as written, so your `cd` gets the same argument, starting directory, and previous directory as in a terminal.
- **`env` and session variables:** Adds or overrides environment variables for the command. Every key must match `^[A-Za-z_][A-Za-z0-9_]*$`; invalid names fail before spawning. Atomic automatically sets `ATOMIC_SESSION_ID`, `ATOMIC_PROVIDER`, `ATOMIC_MODEL`, and `ATOMIC_REASONING_LEVEL` (and legacy `PI_*` aliases) and strips caller-supplied overrides for those keys plus `ATOMIC_SESSION_FILE` and `PI_SESSION_FILE`.
- **Shell command slots:** Atomic runs a limited number of shell commands at once across its sessions and their subagents (four per CPU by default, at least 32; see [`tasks.maxShellCommands`](/settings#tasks)). A command launched while every slot is taken returns its task ID at once with `Command is queued (task ...)`, waits in a queue, and starts by itself when a running command ends. `wait` and `kill` work on it as on any task, and its `timeout` counts from its start. See [Shell command slots](/background-tasks#shell-command-slots).
- **Standard input:** A command run without `pty: true` gets no input. Its standard input is empty, as `/dev/null` would be, so a command that reads it, such as `cat`, `grep pattern` with no file, or `read`, gets end of input and goes on at once instead of waiting. To type into a command from [`/tasks`](/background-tasks), run it with `pty: true`, select or open it in `/tasks`, and press `i` ([`app.tasks.input`](/keybindings#navigation)) to send it a line. This also applies to `powershell`.
- **`pty: true`:** Runs the command in the bundled native PTY. In interactive and standard sessions, native PTY errors fail the call instead of silently falling back to pipes; unbound standalone SDK sessions fall back to pipes if the native PTY is unavailable. Set `ATOMIC_NO_PTY=1` to force pipes (see [Environment variables](/environment-variables)). On Windows with a WSL stdin-transport bash shell, supervised execution fails with `ContainmentUnavailable: run Atomic inside WSL to supervise Linux guest commands`.
- **`heartbeatMs`:** Background task heartbeat interval in milliseconds (defaults to `tasks.heartbeatMs` or 15 minutes; `0` disables; minimum `60000`). See [Background tasks reference](/background-tasks/reference).
- **Terminal formatting:** With `pty: true`, Atomic removes color and cursor codes from the initial result sent to the model (this also applies to `powershell`). Those codes stay available in the full-output file (when present), structured output returned to codemode, or output retrieved in a later `action: "wait"` call. For ordinary pipe output, omit `pty` or set it to `false`.
- **Tail truncation:** Model-facing output keeps the last 3,000 lines or 50 KiB (truncating an oversized trailing line to its final 50 KiB) and writes `[Showing lines ... Full output: <path>]`. Structured output returned to codemode keeps up to 1 MiB (first and last 512 KiB around an omission marker if longer).

Execution `timeout` sets an optional hard deadline in seconds. Commands have no time limit by default and run until they finish, someone stops them (`kill` or `/tasks`), or the session closes. `wait` never stops a command.

The following table describes `timeout` values:

| `timeout` | Behavior |
| --- | --- |
| Omitted | No time limit. Runs until completion, `kill` or `/tasks`, or session close. |
| Positive number (for example `7200`) | Stops the command after that many seconds. No upper limit. |
| `0` or negative number | Refused before starting (`Invalid timeout ...`). Omit `timeout` for no limit. |

### Background servers and watchers {#long-running-servers-and-watchers}

Start dev servers, file watchers, local databases, or tunnels with `wait: { kind: "background" }`. They run with no timeout until you stop them with `kill({ id })` or `/tasks`, they exit, or the session closes (resuming a session doesn't restart prior servers). Each one holds a [shell command slot](/background-tasks#shell-command-slots) while it runs. See [Background tasks](/background-tasks) for day-to-day management and `/tasks` controls.

Internal URL expansion for `skill://`, `local://`, and `artifact://` follows these rules:

- Only unquoted URLs starting a plain shell word expand to shell-quoted filesystem paths (for example `bash skill://my-skill/scripts/check.sh` or `printf %s local://notes.txt`). Other schemes (`conflict://`, `history://`, `tool-output://`, `http://`, `https://`) stay literal text.
- URLs inside quotes, heredocs, comments, escapes, command substitutions, or directly after `$`, `[`, or quotes stay verbatim. Expansion also stops after the first `((`, `=(`, or non-test `[`. In PowerShell, typographic single quotes (`U+2018`–`U+201B`), typographic double quotes (`U+201C`–`U+201E`), `<#...#>` block comments, and anything after `--%` aren't expanded.
- Structured `cwd` and `env` values always expand supported URLs. When using custom command prefixes or spawn wrappers, pass URLs in `cwd` or `env` instead of relying on inline command expansion.

### PowerShell

On native Windows, Atomic enables `powershell` automatically when PowerShell 7 (`pwsh.exe` on `PATH` or `%ProgramFiles%\PowerShell\7\pwsh.exe`) or Windows PowerShell 5.1 (`powershell.exe` on `PATH` or `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`) is available, preferring PowerShell 7. It takes the same parameters, wait modes, optional `timeout`, and [shell command slots](/background-tasks#shell-command-slots) as `bash`.

Keep the following PowerShell-specific details in mind:

- Resolved paths use PowerShell single-quoted literals (doubling ASCII apostrophes and `U+2018`–`U+201B` smart single quotes). `bash` always uses POSIX quoting, even on Windows.
- PowerShell commands force UTF-8 console output (`[Console]::OutputEncoding`) and turn off progress output (`$ProgressPreference = 'SilentlyContinue'`). Errors and warnings that PowerShell writes as `#< CLIXML` appear as the console shows them, after the command's other output. Redirected stderr on a successful native command (such as `git push 2>&1 | Select-Object -Last 3`) still reports success.
- Errors in the result are plain text without color codes. Their line numbers count from the command's own first line, not from the lines Atomic runs before it, such as the ones that load your profile.
- On Windows PowerShell 5.1, an error from a command made of named blocks (`begin`, `process`, or `end`) points at Atomic's own line instead of your command. The error repeats your command with `$__atomicOk = $?` added, and its `At line:1` excerpt shows Atomic's script. The command's own output appears as usual. For example, `begin { 'start' } process { 'each' } end { Write-Error 'late' }` exits with code `1` and shows the following (the character number depends on the command):

  ```text
  start
  each
  begin { 'start' } process { 'each' } end { Write-Error 'late'
  $__atomicOk = $?
  } : late
  At line:1 char:1698
  + ... Scope -ScriptBlock $__atomicRun[0] } else { . $__atomicRun[0] }; if ( ...
  +                                                 ~~~~~~~~~~~~~~~~~
      + CategoryInfo          : NotSpecified: (:) [Write-Error], WriteErrorException
      + FullyQualifiedErrorId : Microsoft.PowerShell.Commands.WriteErrorException
  ```

  PowerShell 7 shows the same error as `Write-Error: late`, with no line of Atomic's own. To get errors that point into your command, install PowerShell 7, which Atomic uses whenever it's available.
- Unlike `bash`, standalone SDK PowerShell sessions don't fall back to pipes if the native PTY fails.

## `kill`

`kill({ id: taskId })` stops a background task started in the current session:

- A shell command started by `bash` or `powershell`, including one that yielded to the background after the default wait.
- A slow `history://` `read` or `search` task (with an ID such as `history-3`).

Pass the task ID returned by the tool, not an OS process ID. `kill` never stops subagents or another session's tasks. Stopping a history task replies `History search <id> was stopped; its result won't be delivered.` and sends no completion notice. A search stuck on a store that stopped answering may go on waiting for it after that, but nothing it finds is delivered.

For a shell task, `kill` returns the cancellation decision plus execution and cleanup state. A cancellation request doesn't guarantee immediate exit; repeated calls preserve the first decision, finished tasks keep their outcome, and cleanup errors are reported explicitly. See [Background tasks](/background-tasks).

## `find` and `search`

Use `find` to locate paths by glob and `search` to match file and resource contents by regular expression.

On Linux and macOS, while Atomic's process has a SQLite database open, such as its session store, `search` runs ripgrep (`rg`) and `find` runs `fd` to walk folders, each in a separate process, so no folder walk opens a file in Atomic's own process and releases the database's locks. Atomic uses the `rg` and `fd` on `PATH`, or downloads them on first use. When one isn't available, for example in offline mode, that search runs Atomic's built-in search engine in a child process instead. A `search` of one file's line range still reads that file in Atomic's process, after the same check as `read`. With no database open, both search in Atomic's own process with the built-in engine.

### Find paths

`find` requires a non-empty `paths` string array (unlike `search`, it doesn't accept a bare string), plus optional `hidden` (default `true`), `gitignore` (default `true`), `limit` (default `200`, clamped `1`–`200`), and `timeout` (default 5 seconds, clamped `0.5`–`60`).

Entries in `paths` can be files, directories (including filesystem roots), globs, or `local://`, `skill://`, and `artifact://` selectors. A `skill://<name>` selector with a glob (such as `skill://tmux/**/*.sh`) searches the skill folder instead of `SKILL.md`. `find` rejects virtual schemes (`history://`, `conflict://`, `tool-output://`) with an error directing you to `read` or `search`.

`find` applies the following matching and output rules:

- **Anchoring and case:** Relative globs start at `cwd` (`src/**/*.ts` searches `src/`; `**/src/**/*.ts` searches any nested `src/`). Rooted globs (`/**/*.ts`, `C:\**\*.ts`, `\\server\share\**\*.ts`) search that root. Glob matching is case-sensitive on every platform (`*.ts` never matches `A.TS`).
- **Defaults and pruning:** Includes hidden files and respects nested `.gitignore` rules by default. Prunes `.git` and `node_modules` even with `gitignore: false` (name `node_modules` explicitly to scan it).
- **Literal glob characters:** If a path exists verbatim on disk (such as `app/[id]/page.tsx`), it matches literally. Otherwise escape `[`, `]`, `*`, `?`, `{`, or `}` with `\` (`app/\[id\]/*.tsx`); on Windows and Universal Naming Convention (UNC) paths, `\` is always a separator, so only the exact-path rule applies.
- **Path splitting and missing paths:** Strips surrounding quotes. Existing paths with spaces, commas, or semicolons stay intact; otherwise comma or semicolon lists split if any part resolves, and whitespace lists split only if every part resolves. When multiple targets are passed, missing paths are skipped and noted instead of failing the call; a single missing target returns an error.
- **Output and sorting:** Formats results as a Markdown heading tree with collapsed single-child directories (`# a/b/\nfile.ts`), sorts native results by most-recent modification time before applying `limit`, and caps output at 50 KiB.

### Search contents

`search` searches file and resource contents with a regular expression and can observe background `history://` searches using the same `wait` and `action: "wait"` model as `bash` and `read`. It supports two mutually exclusive call modes:

- **Search contents:** Pass `pattern` (required), plus optional `paths` (string or string array; omitted or empty searches `.`), `i` (boolean; `true` matches regardless of case), `gitignore` (default `true`), `skip` (non-negative integer or `null`, floored; ignored in single-file mode), and `wait` (used when `paths` includes a `history://` URL). Atomic searches hidden files by default.
- **Wait on a background history search:** Pass `action: "wait"`, `id` (such as `"history-3"`), and optional `budgetMs` (omit for the default 10-second wait, or pass `0` to check immediately). A wait ignores the search fields (`pattern`, `paths`, `i`, `gitignore`, `skip`, and `wait`). Like a `read` wait, it observes only `history-N` tasks.

`search` tells the two modes apart the way [`bash`](#bash) does: `pattern` with no `history-N` task ID searches, and a task ID with no `pattern` (or with `action: "wait"`) waits. A call with `pattern` and a task ID but no `action: "wait"` is refused with both corrected calls.

The following call searches past sessions for a pattern with the default 10-second wait:

```json
{ "pattern": "connection refused", "paths": "history://sessions" }
```

The following call starts a background history search immediately:

```json
{
  "pattern": "connection refused",
  "paths": "history://sessions",
  "wait": { "kind": "background" }
}
```

The following call waits up to 15 seconds on a running history search. Replace `TASK_ID` with the task ID the search returned:

```json
{ "action": "wait", "id": "TASK_ID", "budgetMs": 15000 }
```

Keep the following `search` limits and matching rules in mind:

- **Slow history searches and reads:** On `history://` targets, `wait` works the same as in `bash` and `read`: omitting `wait` waits 10 seconds before yielding, `wait: { kind: "background" }` returns a task ID immediately, and `wait: { kind: "foreground", budgetMs }` waits up to `budgetMs` milliseconds. A history task runs for at most 2 minutes in all from the call, across every `history://` URL the call names, stops with a `continue with` URL for each URL it hasn't finished by then, and returns a completion notice when it ends. You can wait through either `search({ action: "wait", id })` or `read({ action: "wait", id })` (both share the session's history tasks, retaining the 16 most recently finished tasks for late waits) or stop one with `kill({ id })`. A session runs at most four active history searches or reads at once (separate from the [shell command slots](/background-tasks#shell-command-slots)), and an Atomic process runs 16 history searches at once across its sessions at first, then between 4 and 64 depending on how long they take: a later search waits for a place before it starts, and the wait counts toward its 2 minutes. A search that gets no place within them doesn't run, and ends with the message that it ran past its time limit. A place frees when a search ends, or when a search is stopped or runs 10 seconds past its limit, for at most as many such searches still ending as run at once (see [Slow history searches](/sessions#slow-history-searches)). History tasks are process-local, don't appear in `/tasks`, and cancel without completion notices on session close or `/reload`. See [Slow history searches](/sessions#slow-history-searches).
- **Targets and path splitting:** Searches files, directories, globs, archive members, SQLite selectors (`.sqlite`, `.sqlite3`, `.db`, `.db3`), and supported internal URLs (`local://`, `skill://`, `artifact://`, `conflict://`, `history://`, `tool-output://`). Rejects `http://` and `https://`. String `paths` values use the same comma, semicolon, and whitespace splitting rules as `find`; missing paths are skipped when multiple targets are supplied (a single missing target returns an error).
- **Patterns and case sensitivity:** Whitespace-only patterns are rejected; all other patterns pass verbatim, including inline `(?i)`, `(?m)`, `(?s)`, and `(?x)` flags at the start of patterns on resource-backed selectors. Setting `i: true` or `case: false` enables case-insensitive matching (if both `i: true` and `case: true` are passed, case-insensitive matching wins).
- **Line selectors:** Line-range selectors work on single files only (directories and globs fail with an error) and restrict matches before adding context lines. Unlike `read`, `search` supports only `:N` (matches only line `N`, not `N`-to-EOF), `:A-B`, `:A..B`, `:A+C`, and comma-separated combinations; open-ended `:N-`, `L`-prefixed `:L5-L10`, and colon `:5:10` forms are rejected.
- **Paging, caps, and context:** Multi-file searches return 20 files per page (up to 20 matches per file), and `skip` paginates files in multi-file mode. Single-file searches return up to 200 matches. Regular filesystem searches collect at most 2,000 matches before `skip` pagination (refine the pattern or path if that cap is hit). Archive, SQLite, and internal-URL searches don't use the 2,000-match cap (SQLite tables default to 1,000 rows; `history://` uses its own byte, row, scan, and time budgets and cursor pagination). Context defaults to one line before and three after (`search.contextBefore` and `search.contextAfter`).
- **Limits and format:** Local files cap at 4 MiB, lines truncate at 512 characters, combined output caps at 50 KiB, and native filesystem grep uses a 30-second timeout. Output is plain text (`<path>:<line>: <text>` for matches, `<path>-<line>- <text>` for context).

## `ls`

`ls` is a built-in directory listing tool that stays off by default. To enable it for one run, pass `atomic --tools +ls`; to enable it permanently, add `"defaultTools": ["+ls"]` to settings.

The following parameters and output rules apply to `ls`:

- **Parameters:** Optional `path` (defaults to the current directory) and optional `limit` (maximum entries to return, default `500`).
- **Output:** Lists directory entries sorted alphabetically, appends `/` to directories, includes dotfiles, and truncates at `limit` entries or 50 KiB (whichever comes first).

## `todo`

`todo` manages file-based task lists stored in `.atomic/todos` (override the directory with `ATOMIC_TODO_PATH`). Each task is a standalone `<hex>.md` file starting with a JSON frontmatter object (`id`, `title`, `tags`, `status`, `created_at`, and optional `assigned_to_session`) followed by optional Markdown notes.

The `todo` tool uses the following IDs, statuses, locks, and actions:

- **IDs:** Task IDs are eight lowercase hex characters (`^[a-f0-9]{8}$`, matched case-insensitively). Tasks display as `TODO-<hex>`, and `id` accepts `TODO-<hex>`, `#<hex>`, or the raw 8-hex string.
- **Statuses and ordering:** New tasks default to `"open"`. Only `"closed"` and `"done"` (case-insensitive) count as closed; updating a task to `"closed"` or `"done"` clears `assigned_to_session` automatically. `list` returns open tasks sorted with assigned tasks first, then unassigned tasks by `created_at` ascending. `list-all` returns every task including closed ones.
- **Locking:** While a session edits a task, Atomic creates a `<hex>.lock` file with a 30-minute lifetime. Within 30 minutes, conflicting writes fail immediately. After 30 minutes, interactive mode prompts to take over the stale lock while non-interactive mode fails with an error.
- **Actions and parameters:** Required `action` is one of `list`, `list-all`, `get`, `create`, `update` (replaces `body` and updates fields), `append` (appends to `body`), `delete`, `claim` (assigns an open task to the current session—fails on closed tasks; pass `force: true` to override another session's assignment), or `release` (clears assignment; pass `force: true` to release another session's assignment). Optional parameters are `id`, `title`, `body`, `status`, `tags`, and `force`. Validation and lock errors return plain-text error messages in the tool result instead of throwing.

## `ask_user_question`

When `ask_user_question` is enabled, the agent displays interactive multiple-choice and free-text prompts in the terminal UI for clarifications, preferences, and explicit confirmations instead of asking in plain chat text. `ask_user_question` is model-only and can't be called inside codemode scripts.

The `ask_user_question` tool enforces the following rules and options:

- **Limits and validation:** Each call accepts 1 to 4 questions with 2 to 4 options per question, `header` up to 16 characters (a longer header is shortened with `…` rather than rejected), and option `label` up to 60 characters. The tool rejects duplicate questions, duplicate option labels, and reserved labels (`"Other"`, `"Type something."`, `"Chat about this"`, and `"Next"`) even on `multiSelect: true`.
- **Multi-select and previews:** Pass `multiSelect: true` to let you choose multiple options (this hides the custom `"Type something."` choice). On single-select questions, options can include a Markdown `preview` rendered side by side (which also hides `"Type something."` while keeping `"Chat about this"`). See [Dialog controls](/keybindings#transcript-scrolling-and-mouse) for keyboard controls.
- **Custom prompt guidance:** Machine-level overrides in `~/.config/rpiv-ask-user-question/config.json` can customize `guidance.promptSnippet` and `guidance.promptGuidelines`.
- **Decision context:** Each question and option list states what you're deciding, the facts you need, and what happens for each choice, without relying on earlier progress updates.
- **Scoped approvals:** Confirmation questions name the exact action, identify the target PRs or resources, and offer explicit proceed and decline choices.

The following example shows a scoped merge-approval call:

```json
{
  "questions": [{
    "header": "Merge approval",
    "question": "Remove the stack grouping for PRs #101–#107 in acme/widgets, then admin-merge them in dependency order without changing repository protections?",
    "options": [
      { "label": "Proceed", "description": "Remove the grouping and admin-merge the seven listed PRs in dependency order. Leave repository protections unchanged." },
      { "label": "Do not proceed", "description": "Leave the grouping and PRs unchanged." }
    ]
  }]
}
```

A cancelled or unanswered question is not approval. When no interactive question tool is available (for example in non-interactive runs or with `--exclude-tools ask_user_question`), the agent continues autonomously while respecting safety and approval gates.

## `codemode`

`codemode` lets the model run JavaScript in a sandboxed worker (256 MiB memory cap) to compose permitted tool calls and return only filtered output. It is enabled by default.

To disable `codemode` permanently, add the following to `~/.atomic/agent/settings.json` or trusted `.atomic/settings.json`:

```json
{ "defaultTools": ["-codemode"] }
```

To disable it for one run, pass `atomic --tools -codemode`. Explicit allowlists must name every desired tool (for example `atomic --tools read,search,find,codemode`). MCP servers configured for codemode exposure activate `codemode` if `defaultTools` omits it, but not after an explicit `-codemode`.

The following example reads two files in parallel with custom output and timeout limits:

```javascript
// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}
const files = await Promise.all([
  tools.read({ path: "README.md" }),
  tools.read({ path: "package.json" }),
]);
return files.map((text) => text.slice(0, 1000));
```

Keep the following `codemode` properties in mind:

- **Provider support:** Works with every provider. Models supporting OpenAI grammar tools receive JavaScript-constrained input; other models see a regular tool. Confirm status with `/tools`.
- **Sandbox and permissions:** Runs with no Node, filesystem, network, timer, or credential globals. Tool calls run with the session's permissions, and side effects aren't rolled back if a script fails.
- **Settings and MCP:** Configure `codemode.inlineBudget` (default `3000` estimated tokens) and `codemode.mode` in [tool settings](/settings#tools). Atomic's [MCP host](/mcp-servers) remains the sole MCP connection owner.

See [Codemode](/codemode) for globals, return shapes, `store()` and `load()`, `models.classify()`, `models.generateImages()`, subagent and Intercom access, and limits.

## `tool_search`

Deferred tools and namespaces stay out of codemode's inline catalog. Scripts discover them with `await searchTools()`, `await describeNamespace()`, or `ALL_TOOLS`; for direct tool calls, enable `tool_search`.

`tool_search` is off by default. To enable it, add `"defaultTools": ["+tool_search"]` to settings or pass `--tools +tool_search`. It accepts a required non-empty `query` string and an optional positive integer `limit` (default `8`).

`tool_search` behaves as follows:

- Searches only registered `codemode` and `deferred` tools that aren't already active, then activates matches for the next model turn.
- Normalizes punctuation to `_`, ignores case, and accepts dotted `mcp.<server>.<tool>` names, `mcp__<server>__<tool>`, and `__` suffixes (such as `thread_read` for `mcp__app__thread_read`). Exact names and `__` suffixes rank first.
- Is model-only (codemode scripts use `await searchTools()`), respects session tool restrictions, and doesn't replace MCP server discovery.

## `code_search`

Provided by the bundled [web access](/web-access#code_search) integration, `code_search` answers code, architecture, and API questions about public GitHub repositories through DeepWiki MCP (`https://mcp.deepwiki.com/mcp`) with no API key or MCP setup.

The following example queries `facebook/react`:

```typescript
code_search({
  repoName: "facebook/react",
  query: "How does useEffect cleanup work?",
})
```

The `code_search` tool uses the following parameters and limits:

- **Parameters:** `repoName` (`owner/repo`, single repository, not a URL) and non-empty `query` (sent verbatim to DeepWiki's `ask_question`) are required. Optional `maxTokens` defaults to `5000` (range `1000` to `50000`, best-effort output cap of about 4 characters per token plus a truncation notice).
- **Limits and fallback:** Uses a 60-second deadline with cancellation support. Results depend on DeepWiki indexing; errors and empty responses don't fall back to Exa. Use `web_search` for broader discovery or unindexed repositories.

## Persisted tool output

Text tool results over 50,000 characters save automatically and appear inline as a 2,000-byte head preview inside `<persisted-output>` tags referencing `Full output saved to: <path>`. Tool results containing images aren't redirected. `bash` and `read` opt out of `<persisted-output>` (`bash` applies its own tail truncation with `Full output: <path>`, and `read` blocks oversized local and resource reads or saves URL reads as `artifact://<id>`).

The following table shows where Atomic saves persisted output and how to read it:

| Where it ran | Saved location | How to read it |
| --- | --- | --- |
| Local session with a session directory | `<sessionDir>/tool-results/` (content-addressed by SHA-256) | Call `read` or `search` on the printed path. |
| Background subagent or detached tool result on SQLite, PostgreSQL, or in-memory session storage | Saved as a session blob (`tool-output://<sha256>`) | Call `read` (including line ranges like `tool-output://<sha256>:1-200`) or `search`. Blobs share across hosts and branches, export with the session, and delete with the session. |
| `bash` overflow, spill files, custom stores without blobs, or sessions without a session directory | `<tmpdir>/atomic-<uid>/<session-id>/` (POSIX `0700` dirs and `0600` files; account-scoped on Windows; unsafe shared or symlinked temp paths are refused) | Call `read` or `search` on the printed path. |

Each persisted file caps at 64 MiB; excess bytes are replaced with `[Output truncated: persisted-output cap of 67108864 bytes reached]` without splitting UTF-8 characters.

<Note>
**30-day automatic cleanup:** Ten seconds after startup (at most once every 24 hours), Atomic deletes temp trees and `tool-results/` directories (including custom `--session-dir` and `ATOMIC_CODING_AGENT_SESSION_DIR` roots) whose newest file is more than 30 days old. Active sessions stay protected, session `.jsonl` transcripts are never deleted, and symlinks are never followed. Copy output you need long-term elsewhere.
</Note>

## Edit and write errors

For extension and SDK integrations, `edit` and `write` failures are typed. Branch on the error class or `code` instead of message text. Every error sets `hint` (next step) and `retryable: false`.

The following table lists every typed `edit` and `write` error code:

| Class | `code` | When | Fields | What to do |
| --- | --- | --- | --- | --- |
| `EditInputError` | `edits-empty` | `edits` is empty or missing | `path`, `totalEdits` | Pass at least one replacement. |
| `EditInputError` | `old-text-empty` | An `oldText` is empty | `path`, `editIndex`, `totalEdits` | Provide at least one character from the file in `oldText`. |
| `EditInputError` | `text-splits-character` | `oldText` or `newText` splits a surrogate pair (for example half an emoji) | `path`, `editIndex`, `totalEdits` | Copy complete characters. |
| `EditMatchError` | `text-not-found` | `oldText` doesn't match, or its indentation can't be applied safely | `path`, `editIndex`, `totalEdits` | Check the lines in the error and copy `oldText` verbatim. |
| `EditMatchError` | `text-not-unique` | `oldText` matches more than once | `path`, `editIndex`, `totalEdits`, `occurrences` | Include more surrounding lines. |
| `EditMatchError` | `edits-overlap` | Two edits touch the same region | `path`, `editIndex`, `overlapsEditIndex`, `totalEdits` | Merge them into one edit. |
| `EditMatchError` | `no-change` | Resulting file is identical | `path`, `totalEdits` | Make `newText` differ from `oldText`. |
| `EditTargetError` | `target-inaccessible` | File can't be read and written | `path`, optional `errnoCode`, `cause` | Check file existence and permissions. |
| `EditTargetError` | `target-not-utf8` | File isn't valid UTF-8 (left unchanged) | `path` | Convert to UTF-8 or use an encoding-aware tool. |
| `WriteSelectorError` | `sqlite-query-parameters` | SQLite write selector contains `?` query parameters | `path` | Target a table or row selector instead. |
| `WriteSelectorError` | `sqlite-not-found` | Database doesn't exist or isn't SQLite | `path` | Verify the database path. |
| `WriteSelectorError` | `conflict-target-required` | `conflict://` omits the conflict target | `path` | Write to `conflict://<id>` or `conflict://*`. |
| `WriteSelectorError` | `conflict-side-read-only` | Target is a side (such as `conflict://1/ours`) | `path` | Write the resolution to `conflict://<id>`. |
| `WriteSelectorError` | `conflict-markers-not-found` | No conflict markers exist under the working directory | `path` | Read `conflict://*` to list conflicts. |
| `WriteSelectorError` | `conflict-target-invalid` | Conflict ID isn't a number | `path`, `conflictId` | Use an ID from `conflict://*`. |
| `WriteSelectorError` | `conflict-id-not-found` | No conflict has that ID | `path`, `conflictId` | Read `conflict://*` again. |
| `WriteSelectorError` | `conflict-stale` | Conflict markers or sides changed since read | `path`, optional `conflictId` | Re-read `conflict://*` or `:conflicts` first. |
| `WriteSelectorError` | `conflict-not-utf8` | Conflict region isn't valid UTF-8 | `path` | Resolve with an encoding-aware tool or convert to UTF-8. |
| `WriteSelectorError` | `unsupported-scheme` | Path uses a non-Atomic URL scheme | `path` | Use a file path or supported selector. |

Extension and SDK integrations can also rely on the following helpers and details:

- **Inheritance and cross-process helpers:** `EditInputError`, `EditMatchError`, and `EditTargetError` extend `EditToolError`. Type guards (`isEditToolError`, `isEditInputError`, `isEditMatchError`, `isEditTargetError`, and `isWriteSelectorError`) also match cross-process copies by `name` and `code`. Use `serializeFileToolError` (which strips URL credentials from causes) with `rehydrateEditToolError` and `rehydrateWriteSelectorError` across process boundaries.
- **Aborts and OS errors:** Cancelling `read`, `find`, `edit`, or `write` throws `FileToolAbortedError` (`name: "AbortError"`, `code: "aborted"`, `cause` set to the abort reason). OS write errors (`EACCES`, `EISDIR`, and similar) propagate directly.
- **SDK tool details:** Extension hooks and SDK consumers can inspect structured `details` returned by built-in tools: `read` populates `meta` (`source`, `sourcePath`, `truncation`, `limits`) and `imageUnsupportedByModel`; `edit` returns `diff`, unified `patch`, and `firstChangedLine`; `bash` returns `wallTimeMs`, non-zero `exitCode`, `timeoutSeconds` (and `requestedTimeoutSeconds` when a fractional timeout was rounded to milliseconds), and `fullOutputPath`; `find` returns `scopePath`, `fileCount`, and `files`; `search` sets `fileLimitReached` and `meta.limits.fileLimit`.

## Troubleshooting

Use the following checks when a built-in tool rejects a call or fails:

- **`read` stops with an oversized-read error:** Pass a narrower line range such as `src/app.ts:1-200`, or use `search` to locate matching lines first.
- **`read` blocks a `localhost` or private-network URL:** Use [`fetch_content`](/web-access#fetch-pages-and-media) for local development servers, or set `ATOMIC_ALLOW_PRIVATE_URL_READS=1` if your workflow requires `read`.
- **`bash` says `Command is queued (task ...)` and the command doesn't start:** Atomic already runs as many shell commands as it allows. The command starts by itself when one ends. To start it sooner, open `/tasks` or call `kill({ id })` to stop background servers and watchers you no longer need. See [Shell command slots](/background-tasks#shell-command-slots).
- **`bash` fails on native Windows with `ContainmentUnavailable`:** Install [Git for Windows](https://git-scm.com/download/win) so Atomic uses Git Bash instead of legacy WSL `bash.exe`, or run Atomic inside WSL. See [Run Atomic on Windows](/windows).
- **`powershell` isn't listed in `/tools`:** Confirm you're on native Windows and that PowerShell 7 or Windows PowerShell 5.1 is installed. If you use a custom `defaultTools` allowlist, include `"powershell"`.
