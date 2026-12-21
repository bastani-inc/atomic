---
title: "Built-in tools"
sidebarTitle: "Built-in tools"
description: "Reference for Atomic's built-in coding tools, path and resource selectors, background shell execution, task tracking, output persistence, and error codes."
---

This reference is for developers who configure the built-in tools of Atomic, and for extension or SDK authors who need the exact tool contracts. It tells you about default tools, path selectors, shell observation, output limits, and typed error codes.

By default, Atomic enables 10 core tools on macOS and Linux. On native Windows with PowerShell installed, it enables 11. `ls` and `tool_search` stay off until you enable them. For script composition, external tool servers, and web tools, see [Codemode](/codemode), [MCP servers](/mcp-servers), and [Web access](/web-access).

The following table shows each built-in tool and its default state:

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

`codemode` and `tool_search` come from built-in extensions. `--no-builtin-extensions` removes them, and `--no-extensions` keeps them. See [Resource options](/reference/cli#resource-options). Bundled integrations also add [`code_search`](#code_search), web search and fetching, MCP servers, subagents, and Intercom:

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

In one assistant turn, Atomic schedules tool calls with these rules:

- **Tool concurrency:** Built-in tools run in two scheduling modes:
  - **Exclusive:** `codemode`, `edit`, `write`, `todo`, `ask_user_question`, and `bash` or `powershell` with `pty: true` (pseudo-terminal mode). Each of them waits until earlier calls in the same turn are complete. It blocks later calls until it is complete.
  - **Parallel:** `read`, `find`, `search`, `ls`, `kill`, `tool_search`, shell commands without PTY, Model Context Protocol (MCP) tools, and web-access tools. They can run in parallel between exclusive calls.
- **Stuck tool cancellation:** When you interrupt a turn, for example with `Esc`, a tool call can ignore the cancellation. Atomic waits a maximum of 10 seconds for it to stop. Then Atomic abandons it with an `Operation aborted` error, and discards a late return. To override this grace period in milliseconds, use `ATOMIC_TOOL_ABORT_GRACE_MS`. `0` skips the wait.
- **Active tool inspection:** Run `/tools` to see the active tools, why inactive tools are off, and the names in `defaultTools` that Atomic does not recognize.
  - Its **Git** section reports the `git` binary that Atomic uses: `system`, `provisioned` portable Git, or `unavailable` with an install command. It also reports a failed update of portable Git. See [Git](/getting-started/installation#git).
  - SDK and remote procedure call (RPC) clients get the same report from [`session.getToolStatus()`](/sdk/reference#checking-tool-status) and [`get_tools`](/rpc/protocol#get_tools).
- **Malformed tool arguments:** If a model makes JSON arguments that are not valid or are truncated, Atomic refuses the call. It does not run a partial request. It returns the original arguments, so that the model can try again.

## Enable and restrict tools

You can control the tools that a session makes available from the CLI, settings, SDK, or extensions.

The following table shows where to configure active tools:

| Where | How to configure | Reference |
| --- | --- | --- |
| CLI (single run) | `--tools`, `--exclude-tools`, `--no-builtin-tools`, `--no-tools`; `--no-builtin-extensions` keeps the built-in extensions' tools from registering at all | [CLI tool options](/reference/cli#tool-options) |
| Settings (persistent) | `defaultTools` in `~/.atomic/agent/settings.json` or trusted `.atomic/settings.json` | [Tool settings](/settings#tools) |
| SDK (`createAgentSession`) | `tools`, `excludedTools`, `noTools`, `customTools`, and `builtins` (`subagents`, `mcp`, `web-access`, `intercom`) | [SDK tools](/sdk/reference#tools) and [Custom tools](/sdk/reference#custom-tools) |
| Extensions | Register or override tools with `atomic.registerTool()` and `defineTool()` | [Authoring custom tools](/extensions/authoring#custom-tools) |

## `read` and path selectors

`read` reads files, directories, images, documents, archives, SQLite databases, internal Atomic resources, and public HTTP(S) URLs through one `path` parameter. When it reads past sessions through `history://`, it also supports background observation. It uses the same `wait` and `action: "wait"` model as `bash`.

`read` supports two call modes. You can use only one of them in a call:

- **Read a target:** Give `path` (necessary), and an optional `wait`. Atomic uses `wait` only for `history://` URLs. It ignores it for local files, directories, archives, SQLite, and web URLs.
- **Wait on a background history read:** Give `action: "wait"`, `id`, and an optional `budgetMs`.
  - `id` is the task ID that a read returned before, such as `"history-3"`.
  - `budgetMs` is in milliseconds. Without it, the wait is the default of 10 seconds. To check immediately, give `0`.
  - A wait ignores `path` and `wait`. It observes only `history-N` tasks from a `history://` read or search that continued in the background. To wait for a shell command, use [`bash`](#bash). To wait for a subagent, use [`subagent`](/subagents).

`read` tells the two modes apart in the same way as [`bash`](#bash). A task ID that is not a `history-N` ID never changes a read into a wait.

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

The following call waits a maximum of 15 seconds on a running history task. Replace `TASK_ID` with the task ID that the read returned, such as `history-3`:

```json
{ "action": "wait", "id": "TASK_ID", "budgetMs": 15000 }
```

When you read a past session without `wait`, or with `wait: { kind: "foreground" }`, the read waits a maximum of 10 seconds by default. If the read takes longer, it continues to run, and returns a task ID.

- To get a task ID immediately, use `wait: { kind: "background" }`.
- To wait a maximum of five seconds, use `wait: { budgetMs: 5000 }`. String decimals such as `"5000"` also work.
- `null` for optional fields is the same as no value.

<Note>
Background `history-N` tasks are local to the process. They do not show in `/tasks`. If the session closes or `/reload` runs, they cancel without a completion notice. Background shells are different. They show in `/tasks`, and they continue to run across `/reload`. See [Slow history searches](/sessions#slow-history-searches) and [Background tasks](/background-tasks).
</Note>

A read of a directory returns a tree with a depth of 2, sorted by the most recent modification time, with sizes and ages. It removes `.git` and `node_modules`. It limits each child directory to 12 entries. It keeps the oldest shown entry, with an elision marker.

### Lines and local resources

For local text files, `read` returns plain text with line feed (LF) line endings, no line numbers, and no trailing newline. Names of existing files or directories have priority over selector parsing. As a result, `notes:0` or `build:12` reads that literal file when it exists. If not, Atomic parses a trailing `:...` as a selector:

- **Line selectors:** These forms are supported:
  - `file.ts:5-16`, `file.ts:L5-L16`, and `file.ts:5..16`.
  - `file.ts:5+3`: the start line and a count.
  - `file.ts:5-` or `file.ts:5`: from line 5 to the end of the file, without widening.
  - `file.ts:5:16`: a colon range, or the grep style `file:<line>:<col>`.
  - Comma-separated ranges, such as `file.ts:5-16,960-973`.
  - URL line ranges, such as `https://example.test/page:5-8`.

  Line numbers start at 1, so `:0` fails. Atomic sorts and merges adjacent or overlapping ranges automatically. On `history://sessions/<id>:A-B`, the numbers select session entries, starting at 1.
- **Context and raw reads:** Bounded reads add one context line before the slice and three after it. They put `[Lines 9-14 of 40]` before each slice. Limited reads end with the continuation selector. For exact bytes, carriage return and line feed (CRLF) endings, or raw notebook JSON without labels, add `:raw`. Selectors out of range report that they are beyond the end of the file (EOF).
- **Oversized reads:**
  - Local text reads, of full files and explicit line ranges, stop with an error after 50,000 characters. They ask for a smaller slice, and do not truncate silently.
  - Head truncation at 3,000 lines or 50 KiB applies only when a read stays in 50,000 characters. Examples are more than 3,000 short lines, or multi-byte UTF-8.
  - Archive, SQLite, document, and internal-URL reads also stop after 50,000 characters or 50 KiB.
  - Only HTTP(S) URL reads without a selector truncate automatically. See [Documents and URLs](#documents-and-urls).
- **Images:** `read` finds supported image files. By default, it resizes them automatically to agree with the resize profile of the active model, and returns an image block. If the active model does not accept images, Atomic shows a warning, and sends a placeholder.
- **Archives (`read`, `search`, `write`):** Supports `.zip`, `.jar`, `.tar`, `.tgz`, `.tar.gz`, and `.gz`, without Python. `.gz` must be a gzipped tar archive, not a standalone `.gz` stream.
  - The limits are 256 MiB for each tar archive, 64 MiB for each member, and 500 entries for each directory listing.
  - ZIP reads support stored and deflate entries. Selective ZIP writes refuse data descriptors.
  - Tar refuses sparse files and base-256 numeric fields. Tar writes keep other members and modes. They refuse links, directories, duplicate members, or damaged headers.
  - Member names can contain `raw`, `conflicts`, `1`, `L1`, or `raw:notes.txt`. Archive writes refuse targets that end in `/`.
- **SQLite (`read`, `search`, `write`):** Supports `.sqlite`, `.sqlite3`, `.db`, and `.db3` files, also Windows drive paths. Atomic uses files with those extensions that are not SQLite as plain files. See [SQLite limits and writes](#sqlite-limits-and-writes) for syntax and examples.

#### Atomic's own open database

On Linux and macOS, the process of Atomic can hold a SQLite database open, such as its session store `journal.sqlite`. While it does, `read`, `write`, and `edit` refuse all files that this process holds open, with any name. This includes the database file and its `-shm` file, through SQLite selectors, archive selectors, `local://`, and line-range `search` calls on one file. If Atomic opened and closed such a file in its process, it would release the locks that its own connection holds on the database.

Know these boundaries:

- **Fail-closed check:** If Atomic cannot read its list of open files, it refuses all files. Output files of the running commands of Atomic read as usual.
- **Point-in-time check:** Before the tool opens the file, the check records the open descriptors and the resolved path. Nothing keeps them fixed until the open is complete. A path, symlink, folder, or the set of open files can change during that time. Then the tool can open a file that the check would refuse. Do not change paths or links that a running tool call uses.
- **How to read the database:** For sessions, use `history://`. You can also query the path that `atomic storage status` shows from a different process, for example with `sqlite3 -readonly` through `bash`. Folder searches run in a child process, and they also do not open files in the process of Atomic. See [`find` and `search`](#find-and-search).

<Note>
**Workspace containment:** Archive selectors (`archive.zip:member`) and SQLite selectors (`app.db:users`) must stay in the current working directory, as `local://` must. They refuse all paths outside it, also through symlinks. Usual file paths in `read`, `write`, and `search` are not limited to the working directory.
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

`read`, `search`, and `write` refuse all other `scheme://` values. In `bash`, they stay literal text. `local://` paths cannot leave the workspace, also through symlinks. `skill://` paths cannot leave the folder of the skill.

### SQLite limits and writes

Use colon and query selectors to examine tables, filter rows, run read-only SQL, or write individual rows.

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

SQLite selectors apply these rules and limits:

- **Read limits:** By default, a read of a table (`app.db:users`) returns its schema and five sample rows.
  - The supported query parameters are `limit` (maximum `500`), `offset`, `where`, and `order` (`col:asc,col2:desc`, default `asc`).
  - Also `schema=true` (or `1`), `sampleRows` or `sample_rows` (limited to `0` through `100`), and `id` (alias of `:rowId`).
  - Query reads return 20 rows by default, with a maximum of `500`.
  - Table listings show a maximum of 500 tables, without `sqlite_%`. Row counts examine a maximum of 50,001 rows.
- **Query and filter safety:**
  - A raw `?q=` accepts one `SELECT` statement, with a maximum of 1,000 rows.
  - `?q=` and `where=` both block `sqlite_%`, `pragma_*`, `ATTACH`, `DETACH`, `UNION`, `INTERSECT`, `EXCEPT`, `load_extension`, comments (`--`, `/*`, `*/`), and `;`.
  - A raw `?q=` also blocks statements that change the schema or the data: `INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `CREATE`, `REPLACE`, `VACUUM`, and `REINDEX`.
  - `where=` also blocks `SELECT`, `LIMIT`, `OFFSET`, and `PRAGMA`.
- **Writes:**
  - Table writes (`write` to `app.db:users`) accept `{}` (`INSERT DEFAULT VALUES`), or a JSON5 object with valid column names and scalar values. JSON5 allows unquoted keys, single quotes, comments, trailing commas, `+`, and hex numbers.
  - On table inserts, a JSON `"id"` key maps automatically to a single primary key column with a different name.
  - Row writes (`app.db:users:42`) update that row. Empty content deletes the row, but only when you specify a row ID.
  - SQLite writes reply `Inserted row into <table>`, `Updated row ...`, or `Deleted row ...`.
- **Row addressing:** Select a row by primary key (`data.sqlite:users:42`), by `rowid` (for tables without a primary key), or by a JSON array for composite keys (`data.sqlite:members:["acme",2]`). Atomic refuses partial keys.
  - Atomic never reads row IDs as line ranges (`data.sqlite:events:2024-01-05`).
  - Key columns without a type match numeric IDs as numbers.
  - Atomic stops all updates or deletes that change more than one row.

### Conflict resolution and file writes

Use `conflict://` selectors to examine and resolve Git merge conflicts in place:

- **Conflict reads:** `conflict://*` lists a maximum of 100 conflict regions, across a maximum of 10,000 scanned files in the working directory.
  - It skips `.git`, `node_modules`, and paths in `.gitignore` or `.ignore`. Files that you read before with `:conflicts` are first, in read order.
  - Conflict IDs start at 1 (`conflict://1`, never `conflict://0`).
  - `conflict://<id>` shows `ours`, `theirs`, and `base`. `conflict://<id>/ours`, `theirs`, or `base` returns one read-only side.
- **Marker matching:** Matches exact 7-character Git markers in order: `<<<<<<<`, `|||||||`, `=======`, and `>>>>>>>`, alone or with a space and a label after them. Longer runs, such as Markdown `==========`, do not change. Atomic skips malformed regions.
- **Conflict writes:** Write to `conflict://<id>` or `conflict://*` with literal text, or with `@ours`, `@theirs`, and `@base`. These keep the exact bytes of that side.
  - Atomic writes other text as UTF-8, with the line endings of the region. The remainder of the file stays identical, byte for byte.
  - Atomic refuses stale conflicts that changed on disk after the read.

### Documents and URLs

When `read` opens documents or HTTP(S) URLs, these rules apply:

- **Formats:** Extracts readable text from these sources:
  - HTML URLs.
  - Jupyter notebooks, with `cell:N` IDs that start at 0. Atomic keeps unknown fields.
  - PDF, `.doc`, `.docx`, `.ppt`, `.pptx`, `.xls`, `.xlsx`, `.rtf`, and `.epub` documents. This includes downloads without an extension that `Content-Type` identifies.
- **URL normalization and fetching:** `read` accepts `http://`, `https://`, and bare `www.*` URLs, which use `https://` by default. It repairs collapsed single-slash schemes (`https:/example.com`). Fetches have a 10-second timeout, and follow a maximum of five redirects. They limit response bodies to 10 MiB, and keep a cache of 100 entries for the session.
- **Markdown discovery:** For HTML pages, `read` looks for a native Markdown version through an alternate `<link>` tag, a `.md` URL suffix, or `Accept: text/markdown` content negotiation. If it finds none, it converts the HTML to Markdown. Only if the conversion gives 100 characters or fewer, or the result looks low-quality, does it try the `llms.txt` and `llms.md` endpoints. This includes `/.well-known/llms.txt` and parent path segments.
- **Output limits and line ranges on URLs:**
  - HTTP(S) URL reads without a selector stop at 300 rendered lines or 50 KiB. They truncate and do not block. They save the full output as an artifact (`Full output: artifact://<id>`).
  - A line range on a URL (`https://example.com/page:5-20`) skips the session cache, Markdown discovery, and HTML-to-Markdown conversion. Atomic then uses plain HTML stripping. If the selected range is larger than 50,000 characters or 50 KiB, the read blocks with an error.

<Warning>
**Network safety:** `read` blocks private, `localhost`, `.localhost`, cloud-metadata, multicast, and reserved IP targets. This includes alternate numeric IPv4 and IPv6 forms, and redirects. Set `ATOMIC_ALLOW_PRIVATE_URL_READS=1` only when a workflow must read private URLs. [`fetch_content`](/web-access#fetch-pages-and-media) is different. It lets you fetch local and private HTTP URLs directly, and it keeps private URLs out of third-party fallbacks.
</Warning>

## `edit`

Use `edit` to replace a part of an existing file, without a new write of the full file. Copy the text that you want to change from the file, so that it matches in exactly one location. If you already know the content of the file, you do not have to call `read` first.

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

All replacements match against the file before an edit applies. If two replacements overlap, combine them into one. If one replacement fails, `edit` does not change the file. Some integrations send an edit in a different form. For them, `edit` also accepts one object in `edits`, an array or object as a JSON string, or `oldText` and `newText` next to `path`.

### How `edit` finds the text

`edit` tries three matching stages in order. If a stage finds more than one match, it stops with an ambiguity error:

1. Exact character-for-character match.
2. Fuzzy match that ignores trailing spaces on a line, curly versus straight quotes, and similar equivalent characters.
3. A full-line match with flexible indentation. The block can have more or less indentation than the file, if the lines nest in the same way. If one block matches with consistent indentation, `edit` uses the tabs or spaces of the file in the replacement. It never ignores differences in spaces between words.

In the preceding example, the `if` block has the same nesting in the request and in the file. As a result, `edit` keeps the indentation of the file:

```js
function run() {
  if (ready) {
    prepare();
    start();
  }
}
```

In interactive mode, examine the file preview to see the exact indentation that `edit` writes to disk.

### When an edit fails

If the text occurs more than one time, add nearby lines to `oldText`, so that it matches only one location. Keep those lines in `newText`. If nothing matches in a file that is not empty, `edit` points to the nearest lines and shows where the text is different. For example, you can copy the block with its indentation, but write `halt();` where the file has `start();`. Then `edit` returns this error:

```text
Could not find the exact text in example.js. Closest match: lines 2–4. Line 3: oldText has "halt();", file has "start();".
```

To correct it, do these steps:

1. Open the file again, and copy the exact lines, with their indentation, into `oldText`.
2. Give `newText` the same indentation.

Extensions and SDK integrations can use the [edit error codes](#edit-and-write-errors), and do not have to parse the message text.

`edit` works on UTF-8 text. It keeps the line endings of the file, and the byte order mark if there is one. To edit a Jupyter notebook (`.ipynb`), use the `# %% [code] cell:N` format that `read` shows. `edit` keeps cell metadata, outputs, and execution counts. It shows the notebook preview with the result.

## `write`

`write` creates a file, or replaces its full content (`path` and `content`). It creates missing parent directories automatically, and returns `Successfully wrote to <path>`. A `read` before it is not necessary. For targeted changes to existing files, use `edit`.

`write` also supports archive members, SQLite table and row selectors, `conflict://` resolutions, and `local://` resources. See [Lines and local resources](#lines-and-local-resources) and [Edit and write errors](#edit-and-write-errors).

## `bash`

`bash` runs shell commands in the workspace, and observes or waits on background shell tasks. It supports two call modes. You can use only one of them in a call:

- **Run a command:** Give `command` (necessary), with the optional `cwd`, `env`, `timeout`, `wait`, `pty`, and `heartbeatMs`.
- **Wait on a command that continued in the background:** Give `action: "wait"`, `id`, and the optional `budgetMs`. `id` is the shell task ID, such as `"task-1-0-3"`. A wait ignores `timeout`, `wait`, and the other command fields.

Atomic tells the two modes apart by the fields that a call names, not by `action` alone:

- A call with `command` and no task ID runs the command.
  - Atomic ignores a stray `action: "wait"`, an empty `id`, and a valid `budgetMs`. Some models send them, because their provider makes all fields necessary.
  - A different `action`, an `id` that is not a string, or a `budgetMs` that is not valid refuses the call. The error shows the call to send.
- A call with a task ID and no `command` waits, also without `action`. A call with `action: "wait"` and a task ID also waits when it has `command` or other command fields. Atomic ignores those fields.
- Atomic refuses a call with `command` and a task ID, but no `action: "wait"`. The error shows the corrected call for each mode, with the own values of the call, such as `bash({ command: "npm test" })` and `bash({ action: "wait", id: "task-1-0-3" })`.

The following call runs a test suite, and waits a maximum of 30 seconds before it yields:

```json
{ "command": "npm test", "wait": { "kind": "foreground", "budgetMs": 30000 } }
```

The following call starts a dev server in the background immediately:

```json
{ "command": "npm run dev", "wait": { "kind": "background" } }
```

The following call waits a maximum of 15 seconds for more output from a background shell task. Replace `TASK_ID` with the task ID that the command returned, such as `task-1-0-3`:

```json
{ "action": "wait", "id": "TASK_ID", "budgetMs": 15000 }
```

Know these execution, observation, and output rules:

- **Observation and background yield (`wait`, `action: "wait"`):** `wait` controls the observation time. It never changes the execution `timeout`.
  - In interactive and standard sessions, without `wait`, or without `budgetMs` on a foreground `wait`, the call yields after 10 seconds. The command continues to run.
  - A message for the session makes the call yield at once. See [A message ends a wait](/background-tasks#message-ends-wait).
  - To return a task ID immediately, give `wait: { kind: "background" }`, without `budgetMs`. For a custom wait, give `wait: { kind: "foreground", budgetMs }`.
  - `null` is the same as no value for an optional field. Atomic refuses values that conflict or that are not valid.
  - Background mode and task waits need a task supervisor. Standalone SDK sessions without one wait until the command is complete.
- **Incremental paging on `action: "wait"`:** A call of `{ action: "wait", id, budgetMs? }` on a running task reads new output from the last observed byte offset, in pages of 8 KiB. `0` checks immediately. If more output is already in the buffer, it shows `[Additional output not shown; wait again to retrieve retained output.]`. After the task is complete, a wait reads the full retained output from byte 0.
- **`cwd` and leading `cd`:** Sets the working directory of the command.
  - Without `cwd`, a leading `cd <path> && ...` or `cd <path>; ...` sets it when `<path>` is one literal word. The word can have quotes. It cannot have variables, globs, or a leading `-`. An unquoted `~` or `~/` expands to the home directory.
  - Atomic keeps the `cd` when `CDPATH` applies to a relative path without a leading dot. It also keeps it when it cannot go into the directory.
  - If shell startup defines `cd` as an alias or function, such as `cdnvm` of nvm, the command starts there. It goes back to the original directory, and runs as you wrote it. As a result, your `cd` gets the same argument and directories.
- **`env` and session variables:** Adds or overrides environment variables for the command. Each key must match `^[A-Za-z_][A-Za-z0-9_]*$`. Names that are not valid fail before the process starts. Atomic automatically sets `ATOMIC_SESSION_ID`, `ATOMIC_PROVIDER`, `ATOMIC_MODEL`, and `ATOMIC_REASONING_LEVEL`, and the legacy `PI_*` aliases. It removes overrides from the caller for those keys, and for `ATOMIC_SESSION_FILE` and `PI_SESSION_FILE`.
- **Shell command slots:** Atomic starts a limited number of shell commands at the same time across its sessions and their subagents. A command holds its slot only while it starts: until its first output, or 10 seconds without output. Commands that never end hold none. By default, the limit is four for each CPU, with a minimum of 32. See [`tasks.maxShellCommands`](/settings#tasks).
  - A command launched while all slots are in use returns its task ID immediately with `Command is queued (task ...)`. It waits in a queue, and starts automatically as soon as one of the starting commands has started.
  - `wait` and `kill` work on it as on all tasks. Its `timeout` counts from its start. See [Shell command slots](/background-tasks#shell-command-slots).
- **Standard input:** A command that runs without `pty: true` gets no input. Its standard input is empty, as with `/dev/null`. As a result, a command that reads it, such as `cat`, `grep pattern` with no file, or `read`, gets the end of input and continues immediately. It does not wait.

  To type into a command from [`/tasks`](/background-tasks), run it with `pty: true`. Select or open it in `/tasks`, and press `i` ([`app.tasks.input`](/keybindings#navigation)) to send it a line. This also applies to `powershell`.
- **`pty: true`:** Runs the command in the bundled native PTY.
  - In interactive and standard sessions, native PTY errors fail the call. Atomic does not silently use pipes as a fallback.
  - Unbound standalone SDK sessions use pipes if the native PTY is not available.
  - To force pipes, set `ATOMIC_NO_PTY=1`. See [Environment variables](/environment-variables).
  - On Windows with a WSL stdin-transport bash shell, supervised execution fails with `ContainmentUnavailable: run Atomic inside WSL to supervise Linux guest commands`.
- **`heartbeatMs`:** The heartbeat interval of a background task, in milliseconds. The default is `tasks.heartbeatMs`, or 15 minutes. `0` disables it. The minimum is `60000`. See [Background tasks reference](/background-tasks/reference).
- **Terminal formatting:** With `pty: true`, Atomic removes color and cursor codes from the first result that it sends to the model. This also applies to `powershell`. Those codes stay available in the full-output file when it exists, in structured output returned to codemode, or in output from a later `action: "wait"` call. For usual pipe output, do not give `pty`, or set it to `false`.
- **Tail truncation:** Output for the model keeps the last 3,000 lines or 50 KiB. A trailing line that is too large keeps only its last 50 KiB. Atomic writes `[Showing lines ... Full output: <path>]`. Structured output returned to codemode keeps a maximum of 1 MiB. If the output is longer, it keeps the first and the last 512 KiB around an omission marker.

The execution `timeout` sets an optional hard deadline in seconds. By default, commands have no time limit. They run until they are complete, until something stops them (`kill` or `/tasks`), or until the session closes. `wait` never stops a command.

The following table describes `timeout` values:

| `timeout` | Behavior |
| --- | --- |
| Not given | No time limit. Runs until it is complete, until `kill` or `/tasks`, or until the session closes. |
| Positive number (for example `7200`) | Stops the command after that many seconds. No upper limit. |
| `0` or negative number | Refused before the start (`Invalid timeout ...`). For no limit, do not give `timeout`. |

### Background servers and watchers {#long-running-servers-and-watchers}

Start dev servers, file watchers, local databases, or tunnels with `wait: { kind: "background" }`. They run with no timeout until you stop them with `kill({ id })` or `/tasks`, until they exit, or until the session closes. A session resume does not start earlier servers again. Each one holds a [shell command slot](/background-tasks#shell-command-slots) only while it starts. For daily management and `/tasks` controls, see [Background tasks](/background-tasks).

The expansion of the internal URLs `skill://`, `local://`, and `artifact://` obeys these rules:

- Only unquoted URLs that start a plain shell word expand to shell-quoted file system paths. Examples are `bash skill://my-skill/scripts/check.sh` or `printf %s local://notes.txt`. Other schemes (`conflict://`, `history://`, `tool-output://`, `http://`, `https://`) stay literal text.
- These URLs stay as they are:
  - URLs in quotes, heredocs, comments, escapes, or command substitutions.
  - URLs directly after `$`, `[`, or quotes.
  - URLs after the first `((`, `=(`, or a `[` that is not a test.
  - In PowerShell: typographic single quotes (`U+2018`–`U+201B`), typographic double quotes (`U+201C`–`U+201E`), `<#...#>` block comments, and all text after `--%`.
- Structured `cwd` and `env` values always expand supported URLs. When you use custom command prefixes or spawn wrappers, give URLs in `cwd` or `env`. Do not use inline command expansion for them.

### PowerShell

On native Windows, Atomic enables `powershell` automatically when one of these is available. It prefers PowerShell 7:

- PowerShell 7: `pwsh.exe` on `PATH`, or `%ProgramFiles%\PowerShell\7\pwsh.exe`.
- Windows PowerShell 5.1: `powershell.exe` on `PATH`, or `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`.

It uses the same parameters, wait modes, optional `timeout`, and [shell command slots](/background-tasks#shell-command-slots) as `bash`.

Know these details that apply only to PowerShell:

- Resolved paths use PowerShell single-quoted literals. Atomic doubles ASCII apostrophes and `U+2018`–`U+201B` smart single quotes. `bash` always uses POSIX quoting, also on Windows.
- PowerShell commands force UTF-8 console output (`[Console]::OutputEncoding`), and disable progress output (`$ProgressPreference = 'SilentlyContinue'`).
  - Errors and warnings that PowerShell writes as `#< CLIXML` show as the console shows them, after the other output of the command.
  - Redirected stderr on a successful native command, such as `git push 2>&1 | Select-Object -Last 3`, still reports success.
- Errors in the result are plain text without color codes. Their line numbers count from the first line of the command itself. They do not count the lines that Atomic runs before it, such as the lines that load your profile.
- On Windows PowerShell 5.1, a command can have named blocks (`begin`, `process`, or `end`). Its errors point to the own line of Atomic, not to your command.
  - The error repeats your command with `$__atomicOk = $?` added. Its `At line:1` excerpt shows the script of Atomic.
  - The output of the command shows as usual.

  For example, `begin { 'start' } process { 'each' } end { Write-Error 'late' }` exits with code `1`, and shows this output. The character number depends on the command:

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

  PowerShell 7 shows the same error as `Write-Error: late`, with no line from Atomic. To get errors that point into your command, install PowerShell 7. Atomic uses it when it is available.
- Standalone SDK PowerShell sessions do not use pipes as a fallback if the native PTY fails. This is different from `bash`.

## `kill`

`kill({ id: taskId })` stops a background task started in the current session:

- A shell command started by `bash` or `powershell`, including one that yielded to the background after the default wait.
- A slow `history://` `read` or `search` task, with an ID such as `history-3`.

Give the task ID that the tool returned, not an OS process ID. `kill` never stops subagents or the tasks of a different session. When it stops a history task, it replies `History search <id> was stopped; its result won't be delivered.`, and sends no completion notice. A search on a store that does not respond can continue to wait for the store after that. But Atomic does not deliver what it finds.

For a shell task, `kill` returns the cancellation decision, and the execution and cleanup state.

- A cancellation request does not guarantee an immediate exit.
- Repeated calls keep the first decision.
- Tasks that are complete keep their outcome.
- Atomic reports cleanup errors explicitly. See [Background tasks](/background-tasks).

## `find` and `search`

Use `find` to find paths by glob. Use `search` to match file and resource contents by regular expression.

On Linux and macOS, Atomic can hold a SQLite database open, such as its session store. While it does, `search` runs ripgrep (`rg`) and `find` runs `fd` in separate processes. As a result, folder walks never open files in the process of Atomic, and do not release database locks. Atomic uses `rg` and `fd` from `PATH`, or downloads them on first use.

When `rg` or `fd` is not available, for example in offline mode, Atomic runs its built-in search engine in a child process. A line-range `search` on one file still reads in the process, after the same open-database check as `read`. With no open database, both tools search in the process with the built-in engine.

### Find paths

`find` needs a `paths` string array that is not empty. It does not accept a bare string, as `search` does. Its optional parameters are `hidden` (default `true`), `gitignore` (default `true`), `limit` (default `200`, limited to `1`–`200`), and `timeout` (default 5 seconds, limited to `0.5`–`60`).

Entries in `paths` can be files, directories (also file system roots), globs, or `local://`, `skill://`, and `artifact://` selectors. A `skill://<name>` selector with a glob, such as `skill://tmux/**/*.sh`, searches the skill folder instead of `SKILL.md`. `find` refuses virtual schemes (`history://`, `conflict://`, `tool-output://`), with an error that tells you to use `read` or `search`.

`find` applies these matching and output rules:

- **Anchoring and case:**
  - Relative globs start at `cwd`. `src/**/*.ts` searches `src/`. `**/src/**/*.ts` searches all nested `src/` folders.
  - Rooted globs (`/**/*.ts`, `C:\**\*.ts`, `\\server\share\**\*.ts`) search that root.
  - Glob matching is case-sensitive on all platforms. `*.ts` never matches `A.TS`.
- **Defaults and pruning:** By default, includes hidden files and obeys nested `.gitignore` rules. Removes `.git` and `node_modules`, also with `gitignore: false`. To scan `node_modules`, name it explicitly.
- **Literal glob characters:** If a path exists exactly as written on disk, such as `app/[id]/page.tsx`, it matches literally. If not, escape `[`, `]`, `*`, `?`, `{`, or `}` with `\` (`app/\[id\]/*.tsx`). On Windows and Universal Naming Convention (UNC) paths, `\` is always a separator. As a result, only the exact-path rule applies.
- **Path splitting and missing paths:** Removes surrounding quotes.
  - Existing paths with spaces, commas, or semicolons stay as they are.
  - If not, comma or semicolon lists split if one part resolves. Whitespace lists split only if all parts resolve.
  - With more than one target, Atomic skips missing paths and notes them. It does not fail the call. One missing target returns an error.
- **Output and sorting:** Formats results as a Markdown heading tree, with collapsed directories that have only one child (`# a/b/\nfile.ts`). Sorts native results by the most recent modification time before it applies `limit`. Limits the output to 50 KiB.

### Search contents

`search` searches file and resource contents with a regular expression. It can also observe background `history://` searches, with the same `wait` and `action: "wait"` model as `bash` and `read`. It supports two call modes. You can use only one of them in a call:

- **Search contents:** Give `pattern` (necessary), and these optional parameters:
  - `paths`: a string or a string array. Without it, or when it is empty, Atomic searches `.`.
  - `i`: a boolean. `true` matches without case sensitivity.
  - `gitignore`: default `true`.
  - `limit`: the number of matching files on each page (default `20`), or the number of matches when `paths` names one file (default `200`). Atomic rounds it down and limits it to `1`–`200`.
  - `skip`: an integer that is not negative, or `null`. Atomic rounds it down. It ignores `skip` in single-file mode.
  - `wait`: used when `paths` includes a `history://` URL.

  By default, Atomic searches hidden files.
- **Wait on a background history search:** Give `action: "wait"`, `id` (such as `"history-3"`), and the optional `budgetMs`. Without `budgetMs`, the wait is the default of 10 seconds. To check immediately, give `0`. A wait ignores the search fields (`pattern`, `paths`, `i`, `gitignore`, `limit`, `skip`, and `wait`). As a `read` wait does, it observes only `history-N` tasks.

`search` tells the two modes apart in the same way as [`bash`](#bash). `pattern` with no `history-N` task ID searches. A task ID with no `pattern`, or with `action: "wait"`, waits. Atomic refuses a call with `pattern` and a task ID but no `action: "wait"`, and shows both corrected calls.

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

The following call waits a maximum of 15 seconds on a running history search. Replace `TASK_ID` with the task ID that the search returned:

```json
{ "action": "wait", "id": "TASK_ID", "budgetMs": 15000 }
```

Know these `search` limits and matching rules:

- **History wait and time budget:** On `history://` targets, `wait` works as in `bash` and `read`. The default is 10 seconds before the yield. `background` gives an immediate task ID, and `foreground` uses `budgetMs`.
  - Each history task runs for a maximum of two minutes from the call, across all `history://` URLs that it names. It returns a `continue with` URL for targets that are not complete. It sends a completion notice when it ends.
  - Wait through `search({ action: "wait", id })` or `read({ action: "wait", id })`. The 16 most recent completed tasks stay available for late waits. To stop a task, use `kill({ id })`.
- **History concurrency and lifetime:**
  - A session runs a maximum of four active history tasks at the same time. This limit is separate from [shell command slots](/background-tasks#shell-command-slots).
  - Across sessions, an Atomic process starts at 16 searches at the same time. It changes this number between 4 and 64, based on the duration of the searches.
  - Later searches wait for a slot. The wait counts toward the two-minute limit. A search that times out in the queue returns a `continue with` URL, and reads nothing.
  - A slot becomes free when a search ends, stops, or runs 10 seconds past its limit. The number of such slots is limited to the active concurrency count for searches that are still not complete.
  - History tasks are local to the process. They do not show in `/tasks`. They cancel silently on session close or `/reload`. See [Slow history searches](/sessions#slow-history-searches).
- **Targets and path splitting:** Searches files, directories, globs, archive members, SQLite selectors (`.sqlite`, `.sqlite3`, `.db`, `.db3`), and supported internal URLs (`local://`, `skill://`, `artifact://`, `conflict://`, `history://`, `tool-output://`). Refuses `http://` and `https://`. String `paths` values use the same comma, semicolon, and whitespace splitting rules as `find`. With more than one target, Atomic skips missing paths. One missing target returns an error.
- **Patterns and case sensitivity:** Atomic refuses patterns that contain only whitespace. All other patterns go to the search as they are. This includes inline `(?i)`, `(?m)`, `(?s)`, and `(?x)` flags at the start of patterns on resource-backed selectors. `i: true` or `case: false` enables matching without case sensitivity. If you give both `i: true` and `case: true`, matching without case sensitivity has priority.
- **Line selectors:** Line-range selectors work only on single files. Directories and globs fail with an error. The selectors limit matches before Atomic adds context lines. `search` supports fewer forms than `read`:
  - Supported: `:N` (only line `N`, not `N` to the end of the file), `:A-B`, `:A..B`, `:A+C`, and comma-separated combinations.
  - Refused: open-ended `:N-`, `:L5-L10` with an `L` prefix, and the colon form `:5:10`.
- **Paging, limits, and context:**
  - Searches of many files return 20 files on each page, with a maximum of 20 matches for each file. `skip` pages through files in this mode.
  - Searches of one file return a maximum of 200 matches.
  - Usual file system searches collect a maximum of 2,000 matches before `skip` pagination. If a search reaches that limit, make the pattern or path more specific.
  - Archive, SQLite, and internal-URL searches do not use the 2,000-match limit. SQLite tables use 1,000 rows by default. `history://` uses its own byte, row, scan, and time budgets, and cursor pagination.
  - By default, context is one line before and three lines after (`search.contextBefore` and `search.contextAfter`).
- **Limits and format:** Local files are limited to 4 MiB. Lines truncate at 512 characters. The combined output is limited to 50 KiB. Native file system grep has a 30-second timeout. The output is plain text: `<path>:<line>: <text>` for matches, and `<path>-<line>- <text>` for context.

## `ls`

`ls` is a built-in directory listing tool. It is off by default. To enable it for one run, use `atomic --tools +ls`. To enable it permanently, add `"defaultTools": ["+ls"]` to settings.

These parameters and output rules apply to `ls`:

- **Parameters:** The optional `path`, which is the current directory by default. The optional `limit`, which is the maximum number of entries to return. The default is `500`.
- **Output:** Lists directory entries in alphabetical order. Adds `/` to directories, and includes dotfiles. Truncates at `limit` entries or at 50 KiB, whichever occurs first.

## `todo`

`todo` manages file-based task lists in `.atomic/todos`. To use a different directory, set `ATOMIC_TODO_PATH`. Each task is a standalone `<hex>.md` file. It starts with a JSON frontmatter object (`id`, `title`, `tags`, `status`, `created_at`, and the optional `assigned_to_session`), and optional Markdown notes follow it.

The `todo` tool uses these IDs, statuses, locks, and actions:

- **IDs:** Task IDs are eight lowercase hex characters (`^[a-f0-9]{8}$`). They match without case sensitivity. Tasks show as `TODO-<hex>`. `id` accepts `TODO-<hex>`, `#<hex>`, or the raw 8-hex string.
- **Statuses and ordering:** New tasks are `"open"` by default.
  - Only `"closed"` and `"done"` count as closed. They are not case-sensitive. When you update a task to `"closed"` or `"done"`, Atomic clears `assigned_to_session` automatically.
  - `list` returns open tasks. Assigned tasks are first. Then unassigned tasks follow, sorted by `created_at`, oldest first.
  - `list-all` returns all tasks, also closed tasks.
- **Locking:** While a session edits a task, Atomic creates a `<hex>.lock` file with a life of 30 minutes. In those 30 minutes, writes that conflict fail immediately. After 30 minutes, interactive mode asks if you want to take the stale lock. Non-interactive mode fails with an error.
- **Actions and parameters:** The necessary `action` is one of these values:
  - `list`, `list-all`, `get`, `create`, and `delete`.
  - `update`: replaces `body` and updates fields.
  - `append`: adds text to the end of `body`.
  - `claim`: assigns an open task to the current session. It fails on closed tasks. To override the assignment of a different session, give `force: true`.
  - `release`: clears the assignment. To release the assignment of a different session, give `force: true`.

  The optional parameters are `id`, `title`, `body`, `status`, `tags`, and `force`. Validation and lock errors return plain-text error messages in the tool result. They do not throw.

## `ask_user_question`

When `ask_user_question` is enabled, the agent shows interactive multiple-choice and free-text prompts in the terminal UI. It uses them for clarifications, preferences, and explicit confirmations, instead of questions in plain chat text. Only the model can call `ask_user_question`. Codemode scripts cannot call it.

The `ask_user_question` tool applies these rules and options:

- **Limits and validation:**
  - Each call accepts 1 to 4 questions, with 2 to 4 options for each question.
  - `header` can have a maximum of 16 characters. Atomic shortens a longer header with `…`. It does not refuse it.
  - An option `label` can have a maximum of 60 characters.
  - The tool refuses duplicate questions, duplicate option labels, and reserved labels (`"Other"`, `"Type something."`, `"Chat about this"`, and `"Next"`), also with `multiSelect: true`.
- **Multi-select and previews:** To let you select more than one option, give `multiSelect: true`. This hides the custom `"Type something."` choice. On single-select questions, options can include a Markdown `preview` that shows side by side. This also hides `"Type something."`, and keeps `"Chat about this"`. For keyboard controls, see [Dialog controls](/keybindings#transcript-scrolling-and-mouse).
- **Custom prompt guidance:** Overrides for the machine in `~/.config/rpiv-ask-user-question/config.json` can customize `guidance.promptSnippet` and `guidance.promptGuidelines`.
- **Decision context:** Each question and option list tells you what you decide, the facts that you need, and the result of each choice. It does not depend on earlier progress updates.
- **Scoped approvals:** Confirmation questions name the exact action, and identify the target PRs or resources. They offer explicit proceed and decline choices.

The following example shows a scoped merge-approval call:

```json
{
  "questions": [
    {
      "header": "Merge approval",
      "question": "Remove the stack grouping for PRs #101–#107 in acme/widgets, then admin-merge them in dependency order without changing repository protections?",
      "options": [
        {
          "label": "Proceed",
          "description": "Remove the grouping and admin-merge the seven listed PRs in dependency order. Leave repository protections unchanged."
        },
        {
          "label": "Do not proceed",
          "description": "Leave the grouping and PRs unchanged."
        }
      ]
    }
  ]
}
```

A cancelled question, or a question with no answer, is not an approval. When no interactive question tool is available, the agent continues autonomously, and it obeys safety and approval gates. This occurs, for example, in non-interactive runs or with `--exclude-tools ask_user_question`.

## `codemode`

`codemode` lets the model run JavaScript in a sandboxed worker, with a memory limit of 256 MiB. The model uses it to compose permitted tool calls and return only filtered output. It is enabled by default.

To disable `codemode` permanently, add this setting to `~/.atomic/agent/settings.json`, or to a trusted `.atomic/settings.json`:

```json
{ "defaultTools": ["-codemode"] }
```

To disable it for one run, use `atomic --tools -codemode`. Explicit allowlists must name all tools that you want, for example `atomic --tools read,search,find,codemode`. MCP servers that are configured for codemode activate `codemode` if `defaultTools` does not include it. They do not activate it after an explicit `-codemode`.

The following example reads two files in parallel with custom output and timeout limits:

```javascript
// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}
const files = await Promise.all([
  tools.read({ path: "README.md" }),
  tools.read({ path: "package.json" }),
]);
return files.map((text) => text.slice(0, 1000));
```

Know these `codemode` properties:

- **Provider support:** Works with all providers. Models that support OpenAI grammar tools get input that JavaScript constrains. Other models see a usual tool. To see the status, use `/tools`.
- **Sandbox and permissions:** Runs with no Node, file system, network, timer, or credential globals. Tool calls run with the permissions of the session. If a script fails, Atomic does not roll back side effects.
- **Settings and MCP:** Configure `codemode.inlineBudget` (default `3000` estimated tokens) and `codemode.mode` in [tool settings](/settings#tools). The [MCP host](/mcp-servers) of Atomic stays the only owner of MCP connections.

For globals, return shapes, `store()` and `load()`, `models.classify()`, `models.generateImages()`, subagent and Intercom access, and limits, see [Codemode](/codemode).

## `tool_search`

Deferred tools and namespaces stay out of the inline catalog of codemode. Scripts find them with `await searchTools()`, `await describeNamespace()`, or `ALL_TOOLS`. For direct tool calls, enable `tool_search`.

`tool_search` is off by default. To enable it, add `"defaultTools": ["+tool_search"]` to settings, or use `--tools +tool_search`. It accepts a necessary `query` string that is not empty, and an optional positive integer `limit` (default `8`).

`tool_search` works in these ways:

- It searches only registered `codemode` and `deferred` tools that are not already active. Then it activates the matches for the next model turn.
- It changes punctuation to `_`, and ignores case. It accepts dotted `mcp.<server>.<tool>` names, `mcp__<server>__<tool>`, and `__` suffixes, such as `thread_read` for `mcp__app__thread_read`. Exact names and `__` suffixes are first in the results.
- Only the model can call it. Codemode scripts use `await searchTools()`. It obeys the tool limits of the session. It does not replace MCP server discovery.

## `code_search`

The bundled [web access](/web-access#code_search) integration supplies `code_search`. It answers code, architecture, and API questions about public GitHub repositories through DeepWiki MCP (`https://mcp.deepwiki.com/mcp`). It needs no API key or MCP setup.

The following example queries `facebook/react`:

```typescript
code_search({
  repoName: "facebook/react",
  query: "How does useEffect cleanup work?",
})
```

The `code_search` tool uses these parameters and limits:

- **Parameters:**
  - `repoName` (necessary): `owner/repo`, one repository, not a URL.
  - `query` (necessary): a string that is not empty. Atomic sends it as it is to `ask_question` of DeepWiki.
  - `maxTokens` (optional): default `5000`, range `1000` to `50000`. It is an approximate output limit of about 4 characters for each token, with a truncation notice.
- **Limits and fallback:** Has a 60-second deadline, and supports cancellation. The results depend on the DeepWiki index. Errors and empty responses do not use Exa as a fallback. For wider discovery, or for repositories that DeepWiki did not index, use `web_search`.

## Persisted tool output

Atomic saves text tool results of more than 50,000 characters automatically. They show inline as a 2,000-byte head preview in `<persisted-output>` tags that refer to `Full output saved to: <path>`. Atomic does not redirect tool results that contain images. `bash` and `read` do not use `<persisted-output>`:

- `bash` applies its own tail truncation, with `Full output: <path>`.
- `read` blocks local and resource reads that are too large, or saves URL reads as `artifact://<id>`.

The following table shows where Atomic saves persisted output and how to read it:

| Where it ran | Saved location | How to read it |
| --- | --- | --- |
| Local session with a session directory | `<sessionDir>/tool-results/`, addressed by the SHA-256 of the content | Call `read` or `search` on the path that Atomic shows. |
| Background subagent or detached tool result on SQLite, PostgreSQL, or in-memory session storage | A session blob (`tool-output://<sha256>`) | Call `read`, also with line ranges such as `tool-output://<sha256>:1-200`, or `search`. Hosts and branches share blobs. Blobs export and delete with the session. |
| `bash` overflow, spill files, custom stores without blobs, or sessions without a session directory | `<tmpdir>/atomic-<uid>/<session-id>/`. POSIX uses `0700` directories and `0600` files. Windows limits it to the account. Atomic refuses unsafe shared or symlinked temp paths. | Call `read` or `search` on the path that Atomic shows. |

Each persisted file is limited to 64 MiB. Atomic replaces the extra bytes with `[Output truncated: persisted-output cap of 67108864 bytes reached]`. It does not split UTF-8 characters.

<Note>
**30-day automatic cleanup:** Ten seconds after startup, Atomic deletes temp trees and `tool-results/` directories whose newest file is more than 30 days old. It does this at most one time every 24 hours. This includes custom `--session-dir` and `ATOMIC_CODING_AGENT_SESSION_DIR` roots.
- Active sessions stay protected.
- Atomic never deletes session `.jsonl` transcripts.
- Atomic never follows symlinks.

Copy the output that you need for a long time to a different location.
</Note>

## Edit and write errors

For extension and SDK integrations, `edit` and `write` failures are typed. Use the error class or `code`, not the message text. Each error sets `hint` (the next step) and `retryable: false`.

The following table shows all typed `edit` and `write` error codes:

| Class | `code` | When | Fields | What to do |
| --- | --- | --- | --- | --- |
| `EditInputError` | `edits-empty` | `edits` is empty or missing | `path`, `totalEdits` | Pass at least one replacement. |
| `EditInputError` | `old-text-empty` | An `oldText` is empty | `path`, `editIndex`, `totalEdits` | Provide at least one character from the file in `oldText`. |
| `EditInputError` | `text-splits-character` | `oldText` or `newText` splits a surrogate pair (for example half an emoji) | `path`, `editIndex`, `totalEdits` | Copy complete characters. |
| `EditMatchError` | `text-not-found` | `oldText` does not match, or its indentation cannot be applied safely | `path`, `editIndex`, `totalEdits` | Check the lines in the error and copy `oldText` verbatim. |
| `EditMatchError` | `text-not-unique` | `oldText` matches more than once | `path`, `editIndex`, `totalEdits`, `occurrences` | Include more surrounding lines. |
| `EditMatchError` | `edits-overlap` | Two edits touch the same region | `path`, `editIndex`, `overlapsEditIndex`, `totalEdits` | Merge them into one edit. |
| `EditMatchError` | `no-change` | Resulting file is identical | `path`, `totalEdits` | Make `newText` differ from `oldText`. |
| `EditTargetError` | `target-inaccessible` | File cannot be read and written | `path`, optional `errnoCode`, `cause` | Check file existence and permissions. |
| `EditTargetError` | `target-not-utf8` | File is not valid UTF-8 (left unchanged) | `path` | Convert to UTF-8 or use an encoding-aware tool. |
| `WriteSelectorError` | `sqlite-query-parameters` | SQLite write selector contains `?` query parameters | `path` | Target a table or row selector instead. |
| `WriteSelectorError` | `sqlite-not-found` | Database does not exist or is not SQLite | `path` | Verify the database path. |
| `WriteSelectorError` | `conflict-target-required` | `conflict://` omits the conflict target | `path` | Write to `conflict://<id>` or `conflict://*`. |
| `WriteSelectorError` | `conflict-side-read-only` | Target is a side (such as `conflict://1/ours`) | `path` | Write the resolution to `conflict://<id>`. |
| `WriteSelectorError` | `conflict-markers-not-found` | No conflict markers exist under the working directory | `path` | Read `conflict://*` to list conflicts. |
| `WriteSelectorError` | `conflict-target-invalid` | Conflict ID is not a number | `path`, `conflictId` | Use an ID from `conflict://*`. |
| `WriteSelectorError` | `conflict-id-not-found` | No conflict has that ID | `path`, `conflictId` | Read `conflict://*` again. |
| `WriteSelectorError` | `conflict-stale` | Conflict markers or sides changed since read | `path`, optional `conflictId` | Re-read `conflict://*` or `:conflicts` first. |
| `WriteSelectorError` | `conflict-not-utf8` | Conflict region is not valid UTF-8 | `path` | Resolve with an encoding-aware tool or convert to UTF-8. |
| `WriteSelectorError` | `unsupported-scheme` | Path uses a non-Atomic URL scheme | `path` | Use a file path or supported selector. |

Extension and SDK integrations can also use these helpers and details:

- **Inheritance and cross-process helpers:** `EditInputError`, `EditMatchError`, and `EditTargetError` extend `EditToolError`.
  - The type guards `isEditToolError`, `isEditInputError`, `isEditMatchError`, `isEditTargetError`, and `isWriteSelectorError` also match copies from other processes by `name` and `code`.
  - Across process boundaries, use `serializeFileToolError` with `rehydrateEditToolError` and `rehydrateWriteSelectorError`. `serializeFileToolError` removes URL credentials from causes.
- **Aborts and OS errors:** When you cancel `read`, `find`, `edit`, or `write`, it throws `FileToolAbortedError` (`name: "AbortError"`, `code: "aborted"`, and `cause` set to the abort reason). Match it with `isFileToolAbortedError`. OS write errors (`EACCES`, `EISDIR`, and similar errors) go directly to the caller.
- **SDK tool details:** Extension hooks and SDK consumers can examine the structured `details` that built-in tools return:
  - `read`: `meta` (`source`, `sourcePath`, `truncation`, `limits`) and `imageUnsupportedByModel`.
  - `edit`: `diff`, the unified `patch`, and `firstChangedLine`.
  - `bash`: `wallTimeMs`, a non-zero `exitCode`, `timeoutSeconds`, and `fullOutputPath`. When Atomic rounded a fractional timeout to milliseconds, it also returns `requestedTimeoutSeconds`.
  - `find`: `scopePath`, `fileCount`, and `files`.
  - `search`: `fileLimitReached` and `meta.limits.fileLimit`.

## Troubleshoot tool errors {#troubleshooting}

Use these checks when a built-in tool refuses a call or fails:

- **`read` stops with an oversized-read error:** Give a smaller line range, such as `src/app.ts:1-200`. You can also use `search` to find the matching lines first.
- **`read` blocks a `localhost` or private-network URL:** For local development servers, use [`fetch_content`](/web-access#fetch-pages-and-media). If your workflow must use `read`, set `ATOMIC_ALLOW_PRIVATE_URL_READS=1`.
- **`bash` says `Command is queued (task ...)`, and the command does not start:** Atomic is already starting the maximum number of shell commands. The command starts automatically as soon as one of them has started, within about 10 seconds. See [Shell command slots](/background-tasks#shell-command-slots).
- **`bash` fails on native Windows with `ContainmentUnavailable`:** Install [Git for Windows](https://git-scm.com/download/win), so that Atomic uses Git Bash instead of the legacy WSL `bash.exe`. You can also run Atomic in WSL. See [Run Atomic on Windows](/windows).
- **`powershell` is not in `/tools`:** Make sure that you are on native Windows, and that PowerShell 7 or Windows PowerShell 5.1 is installed. If you use a custom `defaultTools` allowlist, include `"powershell"`.
