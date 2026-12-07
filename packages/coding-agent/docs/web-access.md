---
title: "Web access"
sidebarTitle: "Web access"
description: "Search the web, fetch webpages, PDFs, GitHub repos, and videos, query public repos with DeepWiki, and configure ~/.atomic/web-search.json."
---

For developers searching the web or extracting content from pages, PDFs, GitHub repositories, and videos in Atomic, this guide and reference covers the bundled web-access tools and `~/.atomic/web-search.json`. Atomic enables four tools by default—`web_search`, `fetch_content`, `get_search_content`, and `code_search`—and both `web_search` and `code_search` work with no API key setup. For local file and `read` URL fetching, see [Built-in tools](/tools#documents-and-urls).

The following table summarizes Atomic's four bundled web-access tools:

| Tool | What it does | Auth required |
| --- | --- | --- |
| [`web_search`](#search-the-web) | Searches the web with Exa, Perplexity, Gemini API, or Gemini Web. | None by default (uses keyless Exa); optional API keys or browser cookies. |
| [`fetch_content`](#fetch-pages-and-media) | Reads webpages as Markdown, PDFs, GitHub repos, YouTube videos, and local videos. | None for webpages and PDFs; optional `gh` for private or large repos; Gemini or Perplexity for video analysis. |
| [`get_search_content`](#retrieve-stored-results) | Retrieves full stored content from a prior `fetch_content` or `web_search` call. | None. |
| [`code_search`](#code_search) | Queries code and architecture of public GitHub repositories through DeepWiki. | None. |

In interactive sessions, run `/websearch react useEffect cleanup` to search in your browser curator directly, `/curator on` to review search results before the agent reads them, or `/search` to inspect stored session results.

## Search the web (`web_search`) {#search-the-web}

Pass `query` for a single search, or `queries` (an array of 2 to 4 varied angles) for broader research. If you supply both, `queries` takes precedence and Atomic ignores `query`. Multiple queries run sequentially.

Optional parameters are `numResults` (default `5`), `includeContent` (boolean; fetches full page text), `recencyFilter` (`"day"`, `"week"`, `"month"`, or `"year"`), `domainFilter` (array of domains; prefix with `-` to exclude), and `provider` (`"auto"`, `"exa"`, `"perplexity"`, or `"gemini"`).

### Provider order and parameter support

With `provider: "auto"` (the default), Atomic tries providers in order: **Exa → Perplexity → Gemini API → Gemini Web**.

The following table compares timeouts, parameter support, and limits across providers:

| Provider | Per-query timeout | `numResults` | `recencyFilter` and `domainFilter` | `includeContent: true` | Notes |
| --- | --- | --- | --- | --- | --- |
| **Exa (API key)** | 60 s | Passed through (not clamped to 20) | Supported | Returns full page text inline synchronously | Local counter in `~/.atomic/exa-usage.json` warns at 800 and stops at 1,000 requests per month. Explicit `provider: "exa"` fails directly on error. |
| **Exa (keyless MCP)** | 60 s | Passed through (not clamped to 20) | Supported | Returns full page text inline synchronously | Uses Model Context Protocol (MCP) at `mcp.exa.ai` with no local monthly cap. Falls back to Perplexity or Gemini on failure. |
| **Perplexity** | None | Clamped to `20` | Supported (invalid domains ignored) | Fetches full pages in the background | Client-side rate limit of 10 requests per 60 seconds. |
| **Gemini API** | 60 s | Ignored | Ignored | Fetches full pages in the background | Uses `searchModel` (default `"gemini-3-flash-preview"`). |
| **Gemini Web** | 60 s | Ignored | Added to search prompt | Fetches full pages in the background | Always uses `"gemini-3-flash-preview"` (ignores `searchModel`). Disabled by default; macOS and Linux only. |

**Gemini Web browser cookies** stay off by default. To enable them, set `"allowBrowserCookies": true` in `~/.atomic/web-search.json` or export `ATOMIC_ALLOW_BROWSER_COOKIES=1` (exact string `1`; `true` doesn't enable it). On macOS, Atomic checks Helium, Chrome, and Arc in order; on Linux, Chromium and Chrome. Atomic doesn't support Gemini Web cookies on Windows and doesn't check Edge, Brave, Vivaldi, or Opera. Override the `"Default"` profile directory with `chromeProfile`.

Environment variables override fields in `~/.atomic/web-search.json`. JSON keys use camelCase (`geminiApiKey`, not `GEMINI_API_KEY`).

The following table maps each search provider to its environment variable and JSON key:

| Provider | Environment variable | `web-search.json` field |
| --- | --- | --- |
| Exa | `EXA_API_KEY` | `exaApiKey` |
| Perplexity | `PERPLEXITY_API_KEY` | `perplexityApiKey` |
| Gemini API | `GEMINI_API_KEY` | `geminiApiKey` |

Add your provider API keys to `~/.atomic/web-search.json`:

```json
{
  "exaApiKey": "EXA_KEY",
  "geminiApiKey": "GEMINI_KEY",
  "provider": "auto"
}
```

Replace the following:

- `EXA_KEY`: your Exa API key.
- `GEMINI_KEY`: your Google Gemini API key.

When no provider can be reached, the error lists the relevant environment variables, JSON config fields, and cookie opt-in setting.

### The search curator

By default (`workflow: "none"`), `web_search` returns raw results. To review results in an interactive browser window and approve a summary draft before the agent sees them, run `/curator on` or `/curator summary-review` (or set `"workflow": "summary-review"` in `~/.atomic/web-search.json`). To return to raw results, run `/curator off` or `/curator none`, or run `/curator` alone to switch between them. Switching providers inside the curator saves `provider` and updates active search settings immediately.

On macOS, if optional `glimpseui` is installed locally or globally, the curator opens in a native Glimpse window instead of your default browser. The curator's query-rewrite button uses the first available of `anthropic/claude-haiku-4-5`, `google/gemini-2.5-flash`, or `openai/gpt-4.1-mini`.

The curator requires an interactive session with a browser. Subagents and non-interactive runs skip it and return raw results; on headless machines where a browser can't open, `web_search` falls back to raw results with a note pointing to `/curator off`.

## Fetch pages and media (`fetch_content`) {#fetch-pages-and-media}

`fetch_content` reads webpages as Markdown, PDFs, GitHub repositories, YouTube videos, and local video files. Always pass lowercase `urls` as a non-empty array of strings, even for one URL (singular `url` belongs to `get_search_content`).

Fetch a single webpage with the following call:

```json
{ "urls": ["https://example.com/article"] }
```

Fetch multiple webpages in parallel with the following call:

```json
{ "urls": ["https://example.com/one", "https://example.com/two"] }
```

Analyze a local video recording with the following call:

```json
{ "urls": ["VIDEO_PATH"], "prompt": "What error appears on screen?" }
```

Replace the following:

- `VIDEO_PATH`: the path to a local video file, such as `./recordings/bug-repro.mp4`.

### Webpages, PDFs, and fallbacks

`fetch_content` handles web pages and PDFs with the following limits and fallback chain:

- **Inline output versus batches:** Single-URL fetches return up to 30,000 characters inline and store full text for `get_search_content`. Multi-URL batches (fetched up to three concurrently) return titles and character counts inline only—read full text per URL with `get_search_content`.
- **HTTP limits:** Direct fetches use a 30-second timeout, up to 20 redirects, a 5 MiB limit for HTML and text, and a 20 MiB limit for PDFs. `fetch_content` rejects binary MIME types (`application/octet-stream`, `image/*`, `audio/*`, `video/*`, `application/zip`). Non-HTML text responses return verbatim without a minimum character threshold.
- **Public webpage fallbacks:** On HTML pages where Readability fails, `fetch_content` tries Next.js React Server Components (RSC) extraction first. When a direct fetch of a public URL fails or extracts fewer than 500 characters, `fetch_content` falls back to Jina Reader (`https://r.jina.ai/`), then Gemini URL Context API, then Gemini Web. `Unsupported content type` and `Response too large` errors never trigger fallbacks.
- **Local and private URLs:** Unlike [`read`](/tools#documents-and-urls) (which blocks localhost and private IPs by default), `fetch_content` lets you fetch localhost and private-network HTTP URLs directly, while skipping third-party Jina Reader and Gemini fallbacks whenever the URL or any redirect hop is private, single-label, `.localhost`, `.local`, `.internal`, `.lan`, `.home.arpa`, or carries embedded credentials.

<Note>
**PDF side effect:** Fetching a PDF URL downloads up to 20 MiB, extracts up to 100 pages, writes the extracted Markdown into `~/Downloads` (never overwriting existing files—collisions append `-2.md`, `-3.md`, and incrementing numbers), and returns the saved file path, page count, and character count.
</Note>

### GitHub repositories

`fetch_content` handles GitHub URLs based on URL type, size, and `gh` authentication:

- **Cloning versus GitHub API:** `fetch_content` shallow-clones code repository URLs unless the repository exceeds `githubClone.maxRepoSizeMB` (default `350` MB) or targets a full 40-character hexadecimal commit SHA URL:
  - **Oversized repos:** Uses the GitHub API by default; pass `forceClone: true` to force a shallow clone anyway.
  - **Full 40-hex commit SHA URLs:** Always use the GitHub API and never clone, even when `forceClone: true` is passed.
  - **Private repos and `gh` CLI:** When an authenticated `gh` CLI is available, cloning and GitHub API access work on private repositories as well as public ones. Without `gh`, Atomic can't check repo size or call the GitHub API, so `maxRepoSizeMB` enforcement and API fallback don't run.
  - **Non-code GitHub URLs:** Paths such as `issues`, `pull`, `discussions`, `releases`, `wiki`, `actions`, `commits`, and `compare` bypass repository cloning and go through standard HTTP extraction.
- **Limits and cache cleanup:** Skips binary files and dependency or build directories (such as `node_modules`, `vendor`, `dist`, and `build`), caps inline files at 100,000 characters, and caps directory listings at 200 entries. Atomic clears every Atomic-marked clone directory created during the session on session start, branch switch (`/tree`), and session shutdown—including under a custom `githubClone.clonePath`.

### Videos and frame extraction

Use `fetch_content` to analyze video content or extract frames from YouTube and local files:

- **Local videos:** Accepts absolute paths (including Windows drive and Universal Naming Convention (UNC) paths—escape backslashes in JSON), `./` or `../` relative paths, and `file://` URLs for `.mp4`, `.mov`, `.webm`, `.avi`, `.mpeg`, `.mpg`, `.wmv`, `.flv`, `.3gp`, and `.3gpp`. Analysis tries Gemini API first, then Gemini Web (with browser cookies enabled). `video.maxSizeMB` (`50` by default) uses binary MiB. Setting `"video": { "enabled": false }` rejects local video paths for both analysis and frame extraction.
- **YouTube videos:** Analysis tries Gemini Web first, then Gemini API, then Perplexity. `/playlist` URLs aren't treated as videos. Setting `"youtube": { "enabled": false }` disables both YouTube analysis and frame extraction.
- **Thumbnails, `prompt`, and `model`:** `prompt` and `model` apply only to video analysis (not webpages). Single-video analysis automatically attaches a thumbnail (`ffmpeg` frame at 1 second for local videos, or YouTube's thumbnail).
- **Frame extraction (`frames` and `timestamp`):** Extracts images from YouTube or local videos only (omit both for text or transcripts). `frames` accepts `1`–`12`; `timestamp` accepts seconds (`"85"`), `MM:SS` (`"1:25"`), `H:MM:SS`, or a `start-end` range (`"1:25-2:00"`):
  - `frames` alone samples evenly across the whole video (requires `ffprobe` for local files).
  - Single `timestamp` alone extracts one frame; single `timestamp` plus `frames` extracts `N` frames at 5-second intervals.
  - Range `timestamp` alone extracts six frames; range `timestamp` plus `frames` extracts up to `N` frames with at least 5-second spacing.
  - Requires `ffmpeg` (and `ffprobe` for whole-video local sampling), plus `yt-dlp` for YouTube.

The following example extracts three frames between `1:25` and `2:00` from a local video:

```json
{ "urls": ["VIDEO_PATH"], "timestamp": "1:25-2:00", "frames": 3 }
```

Replace the following:

- `VIDEO_PATH`: the path to your local video file.

<Warning>
**Fetch videos one URL at a time for frames.** Extracted frames and thumbnails attach only when `urls` contains a single entry. In a multi-URL batch (`urls` with 2 or more entries), `fetch_content` strips extracted frames and thumbnails, and `get_search_content` can't recover them.
</Warning>

## Retrieve stored results (`get_search_content`) {#retrieve-stored-results}

`fetch_content` prints a `responseId` whenever single-URL output exceeds 30,000 characters or when fetching multiple URLs. `web_search` prints full summaries inline without truncating and prints a `[fetchId]` when `includeContent: true` stores page content (retrieve those pages with `url` or `urlIndex`). Stored `web_search` summaries are browsable in `/search` and accessible programmatically through `query` or `queryIndex`.

Pass `responseId` plus at least one selector (`url` or `urlIndex` for fetched pages; `query` or `queryIndex` for search results). Omitting selectors returns an error listing available queries or URLs. `query` and `url` take precedence over indices and match exact, case-sensitive strings.

The following table lists every `get_search_content` parameter:

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `responseId` | string | Yes | ID returned by `fetch_content` or `web_search`. |
| `query` | string | One of `query` or `queryIndex` (search) | Exact case-sensitive search query from a stored `web_search` entry. |
| `queryIndex` | number | One of `query` or `queryIndex` (search) | Zero-based query index in a stored `web_search` entry. |
| `url` | string | One of `url` or `urlIndex` (fetch) | Exact case-sensitive URL from a stored fetch entry. |
| `urlIndex` | number | One of `url` or `urlIndex` (fetch) | Zero-based URL index in a stored fetch entry. |

<Note>
**1-hour retention on session resume:** When resuming a session or switching branches, `get_search_content` and `/search` restore only entries newer than 1 hour. Older `responseId` values return `No stored results`.
</Note>

## Query GitHub repositories (`code_search`) {#code_search}

`code_search` asks DeepWiki (`https://mcp.deepwiki.com/mcp`) about code, architecture, and APIs in a public GitHub repository. It requires no API key or MCP setup and doesn't fall back to web search. Requests have a 60-second deadline. See [`code_search` in Built-in tools](/tools#code_search) for a call example.

The following table lists every `code_search` parameter:

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `repoName` | string | Yes | Public GitHub repository in `owner/repo` format (not a URL). |
| `query` | string | Yes | Question sent verbatim to DeepWiki. |
| `maxTokens` | integer | No | Best-effort output limit (`1000`–`50000`, default `5000`, about 4 chars per token). |

## Slash commands and shortcuts {#slash-commands-and-shortcuts}

The following table lists interactive slash commands provided by the bundled web-access extension:

| Command | Action |
| --- | --- |
| `/curator [on\|off\|none\|summary-review]` | Sets the search curator workflow and saves it to `~/.atomic/web-search.json`. Omitting the argument switches between `none` and `summary-review`. |
| `/websearch [QUERY_1, QUERY_2, ...]` | Opens the interactive search curator directly without an agent round-trip. Splits arguments on commas into separate queries. Closing or cancelling sends nothing; timing out submits collected results as a summary-review follow-up. |
| `/search` | Browses, inspects, or deletes stored `web_search` and `fetch_content` results from the current session. |
| `/google-account` | Prints the active Google account used for Gemini Web when browser cookie access is enabled, without starting a model turn. |

The following table lists keyboard shortcuts for web access (customize them under `"shortcuts"` in `~/.atomic/web-search.json` and restart Atomic to apply):

| Shortcut | Config key | Action |
| --- | --- | --- |
| `Ctrl+Shift+S` | `shortcuts.curate` | Opens the curator while a `workflow: "summary-review"` search is running (where the curator already opens automatically on start). Has no effect under the default `workflow: "none"`; use `/curator on` or `/websearch` instead. |
| `Ctrl+Shift+W` | `shortcuts.activity` | Shows or hides the web search activity widget. |

## Configure `web-search.json`

All fields in `~/.atomic/web-search.json` are optional. If `~/.atomic/web-search.json` doesn't exist, Atomic falls back to `~/.pi/web-search.json` without merging the two files; interactive saves always write `~/.atomic/web-search.json`. (Legacy `searchProvider` is still accepted as a fallback for `provider`.)

The following table lists every supported field in `web-search.json`:

| Field | Type | Default | Applies | Description |
| --- | --- | --- | --- | --- |
| `provider` | `"auto" \| "exa" \| "perplexity" \| "gemini"` | `"auto"` | `/reload` (curator switch is immediate) | Default `web_search` provider. |
| `workflow` | `"none" \| "summary-review"` | `"none"` | Immediate | `"none"` returns raw results; `"summary-review"` opens the browser curator. |
| `curatorTimeoutSeconds` | number (`1`–`600`) | `20` | Immediate | Curator wait timeout in seconds (floored; `< 1` falls back to `20`; `> 600` clamps to `600`). |
| `summaryModel` | string | auto | Immediate | `"provider/model"` for curator summary drafts (prefers `anthropic/claude-haiku-4-5` or `openai-codex/gpt-6.1-sol`). |
| `searchModel` | string | `"gemini-3-flash-preview"` | `/reload` | Gemini API model used for Gemini search queries (ignored by Gemini Web). |
| `shortcuts` | `{ curate?, activity? }` | `ctrl+shift+s` and `ctrl+shift+w` | Restart | Keyboard shortcuts for the curator and activity widget. |
| `exaApiKey` | string | Unset | `/reload` | Exa API key (overridden by `EXA_API_KEY`). |
| `perplexityApiKey` | string | Unset | `/reload` | Perplexity API key (overridden by `PERPLEXITY_API_KEY`). |
| `geminiApiKey` | string | Unset | `/reload` | Gemini API key (overridden by `GEMINI_API_KEY`). |
| `allowBrowserCookies` | boolean | `false` | `/reload` | Enables Gemini Web cookie reading on macOS and Linux (overridden by `ATOMIC_ALLOW_BROWSER_COOKIES=1`). |
| `chromeProfile` | string | `"Default"` | `/reload` | Browser profile directory name for Gemini Web cookies. |
| `githubClone` | object | `enabled: true`, `maxRepoSizeMB: 350`, `cloneTimeoutSeconds: 30` | `/reload` | GitHub clone settings and optional `clonePath` (account-private temp folder by default; Atomic-marked clones under any `clonePath` clear on session switch or shutdown). |
| `youtube` | object | `enabled: true`, `preferredModel: "gemini-3-flash-preview"` | `/reload` | YouTube analysis and frame extraction settings (`enabled: false` disables both). |
| `video` | object | `enabled: true`, `preferredModel: "gemini-3-flash-preview"`, `maxSizeMB: 50` | `/reload` | Local video settings (`enabled: false` disables both analysis and frame extraction; `maxSizeMB` is binary MiB). |

The following complete example shows `~/.atomic/web-search.json` with default values:

```json
{
  "provider": "auto",
  "workflow": "none",
  "curatorTimeoutSeconds": 20,
  "summaryModel": "anthropic/claude-haiku-4-5",
  "searchModel": "gemini-3-flash-preview",
  "shortcuts": {
    "curate": "ctrl+shift+s",
    "activity": "ctrl+shift+w"
  },
  "allowBrowserCookies": false,
  "githubClone": {
    "enabled": true,
    "maxRepoSizeMB": 350,
    "cloneTimeoutSeconds": 30
  },
  "youtube": {
    "enabled": true,
    "preferredModel": "gemini-3-flash-preview"
  },
  "video": {
    "enabled": true,
    "preferredModel": "gemini-3-flash-preview",
    "maxSizeMB": 50
  }
}
```

<Note>
**Helper binary lookup:** Helper binaries (`gh`, `git`, `ffmpeg`, `ffprobe`, `yt-dlp`, `npm`, browser openers, and OS keychain helpers) resolve only from absolute directories in `PATH`. The current project directory is searched only when `PATH` explicitly lists it.
</Note>

## Enable and disable web access

Web access is enabled by default in both the CLI and the SDK.

Run the following command to disable web-access tools for one CLI session:

```bash
atomic --exclude-tools web_search,fetch_content,get_search_content,code_search
```

Pass `builtins: { "web-access": false }` to disable the bundled `web-access` integration completely in the SDK:

```typescript
import { createAgentSession } from "@bastani/atomic";

const { session } = await createAgentSession({
  builtins: { "web-access": false },
});
```

## Troubleshoot web access {#troubleshooting}

Use the following checks when web search, content fetching, or the curator fails:

- **`fetch_content` fails argument validation:** Confirm the field is lowercase `urls`, its value is a non-empty string array, and no unknown fields are present.
- **Every URL in a `fetch_content` batch failed:** Check the per-URL errors in the response and retry transient failures individually with `fetch_content({ urls: ["URL"] })`, or switch to an alternate URL or `web_search`. `get_search_content` can't recover failed fetches.
- **`get_search_content` returns `No stored results` after resume:** Entries older than 1 hour aren't restored across session resume or branch switches. Rerun the search or fetch.
- **Video frames are missing:** Fetch videos one URL at a time, and confirm `ffmpeg`, `ffprobe` (for whole-video local sampling), and `yt-dlp` (for YouTube) are installed on `PATH`.
- **Browser curator doesn't open on a remote or headless machine:** Run `/curator off` to keep raw search results without waiting for a browser window.

## Related docs

<Columns cols={2}>
  <Card title="Built-in tools" href="/tools">
    Compare `read` URL fetching and `code_search`, and configure default tools.
  </Card>
  <Card title="Environment variables" href="/environment-variables">
    Atomic environment variables, browser cookie opt-in, and provider credentials.
  </Card>
  <Card title="CLI reference" href="/reference/cli#tool-options">
    Filter tools with `--tools`, `--exclude-tools`, and `--no-tools`.
  </Card>
  <Card title="SDK tools" href="/sdk/reference#tools">
    Configure `builtins`, `tools`, and `excludedTools` programmatically.
  </Card>
</Columns>
