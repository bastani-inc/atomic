---
title: "Run Atomic on Windows"
sidebarTitle: "Run on Windows"
description: "Install Atomic on Windows, configure Bash and PowerShell, choose a terminal, and troubleshoot Windows or WSL."
---

This guide is for developers who run Atomic on Windows or Windows Subsystem for Linux (WSL). It tells you how to do these tasks:

- Install Atomic with PowerShell.
- Configure Git Bash and the Windows PowerShell tool.
- Select a compatible terminal.
- Troubleshoot problems that occur only on Windows.

If you run Atomic in WSL instead of native Windows, use the [macOS/Linux/WSL installer](/getting-started/installation#release-archive) in your WSL terminal.

## Install with PowerShell (recommended) {#install-with-powershell}

The native PowerShell installer verifies checksums, unpacks Atomic under `%LOCALAPPDATA%\atomic`, and adds an `atomic.cmd` launcher to your User `PATH`.

### Before you begin

Confirm you have the following prerequisites before running the installer:

- Windows PowerShell 5.1 or PowerShell 7.
- [Git for Windows](https://git-scm.com/download/win) (recommended so Atomic's `bash` tool uses Git Bash).
- [Windows Terminal](https://aka.ms/terminal) (recommended for a current `conhost`).

<Steps>
  <Step title="Run the native PowerShell installer">
    Open PowerShell and run the following command:

    ```powershell
    irm `
      https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1 `
      | iex
    ```

    Optional: To pin an exact release (`MAJOR.MINOR.PATCH` or `MAJOR.MINOR.PATCH-alpha.REVISION`), run the installer with `-Ref`:

    ```powershell
    & ([scriptblock]::Create((irm `
      https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1
    ))) -Ref VERSION
    ```

    Replace the following:

    - `VERSION`: the exact release tag to install, such as `0.10.31` or `0.11.0-alpha.1`.
  </Step>
  <Step title="Open a new terminal if prompted">
    If the installer updated User `PATH`, open a new Windows Terminal window so the updated `PATH` applies everywhere.
  </Step>
  <Step title="Confirm the installation">
    Run the following command and confirm it prints the installed Atomic version:

    ```powershell
    atomic --version
    ```

    Expected output shows the version number, for example:

    ```text
    0.10.31
    ```
  </Step>
</Steps>

By default, the installer verifies `SHA256SUMS`, stores versioned payloads under `%LOCALAPPDATA%\atomic`, and creates an ASCII-only `atomic.cmd` launcher plus an `atomic-current` junction in `%LOCALAPPDATA%\atomic\bin`. The relative shim supports Unicode install paths and custom bin directories.

You can override the defaults with these variables:

- `ATOMIC_INSTALL_DIR`.
- `ATOMIC_BIN_DIR`. The default is `ATOMIC_INSTALL_DIR\bin`. As a result, a change to `ATOMIC_INSTALL_DIR` also moves the default bin directory.
- `ATOMIC_VERSION`. `-Ref` has priority.
- The optional `GITHUB_TOKEN` or `GH_TOKEN`. The installer uses them only if release resolution uses the GitHub API as a fallback.

If you installed earlier with npm, pnpm, or Bun, see [Switch to the native installer](/getting-started/installation#switch-to-the-native-installer).

### Installer rules and edge cases

Know these installer behaviors:

- **Reruns, repair, and locking:** Concurrent installer runs serialize on an exclusive lock file under `ATOMIC_INSTALL_DIR`. Rerunning skips the download when the requested release is healthy and restores a missing User `PATH` entry; pass `-Force` or set `ATOMIC_FORCE_INSTALL=1` to reinstall anyway. A missing or mismatched `atomic.cmd` shim, invalid junction, or payload missing required startup files triggers a repair install.
- **`PATH` and `PATHEXT`:** The installer updates User `PATH` and the active PowerShell process, then prompts you to open a new terminal when User `PATH` changed. A custom `ATOMIC_BIN_DIR` that contains `;` cannot be one Windows `PATH` entry. Then the installer does not change `PATH`, and it shows a direct command for `atomic.cmd`. `PATHEXT` must include `.CMD`, so that a bare `atomic` resolves. If it does not, the installation stops with an error.
- **Existing launchers and directories:** A same-stem launcher that `PATHEXT` resolves before `atomic.cmd` (such as a stale `atomic.exe`) stops installation before download until you remove it. The installer reports and skips an unexpected regular `current` entry under `ATOMIC_INSTALL_DIR` or a regular `atomic-current` entry under `ATOMIC_BIN_DIR`.
- **Pinned versions:** The installer validates `-Ref` against `MAJOR.MINOR.PATCH` or `MAJOR.MINOR.PATCH-alpha.REVISION` and honors it literally. If GitHub returns a different release tag, installation stops before download.
- **TLS 1.2 on legacy PowerShell 5.1:** After downloading, the script enables TLS 1.2 for its own GitHub requests and restores your previous setting. If `irm` itself fails to reach GitHub on Windows PowerShell 5.1, enable TLS 1.2 in your shell before running the command.
- **Output, Intercom upgrade, and cleanup:** Setting `NO_COLOR` to any value (even empty) switches installer output to plain text (output is also plain under `CI` or redirected stdout). After installing, `install.ps1` runs `atomic intercom upgrade` to replace any older running Intercom broker and warns if that step fails (see [Updating while Intercom is running](/getting-started/installation#updating-while-intercom-is-running)). The installer removes staging directories (`atomic-install-*`) when installation finishes.

## Bash and PowerShell discovery

Atomic uses Bash for the `bash` tool and checks these locations in order:

1. Custom `shellPath` in `~/.atomic/agent/settings.json`, trusted project `.atomic/settings.json`, or legacy `~/.pi/agent/settings.json`.
2. Git Bash at `%ProgramFiles%\Git\bin\bash.exe`.
3. Git Bash at `%ProgramFiles(x86)%\Git\bin\bash.exe`.
4. `bash.exe` on `PATH` (Cygwin, MSYS2, or WSL).

Atomic accepts Windows Store app aliases (such as those in `%LOCALAPPDATA%\Microsoft\WindowsApps`) wherever it searches for a shell. Atomic uses these search rules:

- It examines only absolute directories on `PATH`, in order.
- It skips empty and relative entries.
- It never searches the current working directory first.
- It caches failed `PATH` lookups for 30 seconds.

For the `bash` tool on native Windows, install [Git for Windows](https://git-scm.com/download/win). In interactive and CLI sessions, Atomic refuses the legacy WSL `%SystemRoot%\System32\bash.exe`. Windows cannot reliably isolate legacy WSL child processes. When you want a WSL POSIX shell, run Atomic directly in WSL.

PowerShell discovery checks these locations in order:

1. `pwsh.exe` on `PATH`.
2. `%ProgramFiles%\PowerShell\7\pwsh.exe`.
3. `powershell.exe` on `PATH`.
4. `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`.

Commands get the aliases, functions, and `PATH` from your shell's startup files, read once per session. The `bash` tool reads the files Git Bash reads as a login shell, such as `~/.bash_profile`. The `powershell` tool and `!` and `!!` commands read your PowerShell `$PROFILE` scripts. See [Use your shell aliases, functions, and PATH](/shell-aliases).

<Warning>
**Leave `shellCommandPrefix` unset on native Windows.** Atomic puts `shellCommandPrefix` before the `bash` tool calls of the model (Bash), and before interactive `!` and `!!` commands (PowerShell). As a result, Bash syntax breaks the PowerShell side, and PowerShell syntax breaks the Bash side, unless you disable the other side. In WSL, both run in Bash. See [Run shell code before every command](/shell-aliases#run-shell-code-before-every-command).
</Warning>

### Set a custom Bash path

To use a custom Bash executable such as Cygwin or MSYS2, set `shellPath` in `~/.atomic/agent/settings.json` or a trusted project's `.atomic/settings.json`:

```json
{
  "shellPath": "C:\\cygwin64\\bin\\bash.exe"
}
```

If `shellPath` is a bare executable name, with no `/`, `\`, or `:`, Atomic searches the absolute `PATH` directories. If not, Atomic expands a leading `~/` or `~\` to your home directory, and examines the resolved path. If the path does not exist, Atomic stops with `Custom shell path not found: ...`. It does not use Git Bash as a fallback.

POSIX-style paths copied from Git Bash, MSYS2, Cygwin, or WSL work anywhere Atomic resolves a file path. Atomic changes `/c/...`, `/cygdrive/c/...`, and `/mnt/c/...` into `C:\...`. The single drive letter is not case-sensitive. Atomic does not change Universal Naming Convention (UNC) paths, double-slash paths (`//...`), or paths that already contain `\`.

## PowerShell tool

On native Windows, Atomic enables the `powershell` tool by default when `pwsh.exe` or `powershell.exe` resolves in the preceding discovery order. If neither is installed, Atomic does not include the tool. This tool is only for Windows. It stays disabled on Linux or macOS, also if `pwsh` is installed.

Keep the following `powershell` tool details in mind:

- **Execution flags and encoding:**
  - Atomic starts PowerShell with `-NoProfile -NonInteractive -ExecutionPolicy Bypass`. In interactive and CLI sessions, it uses `-EncodedCommand` with UTF-16LE base64. In standalone SDK calls, it uses `-Command`.
  - It sets UTF-8 console output.
  - It disables progress output (`$ProgressPreference = 'SilentlyContinue'`). As a result, progress bars, such as the bar of `Invoke-WebRequest`, do not add noise to results.
  - It wraps Windows PowerShell 5.1 (`powershell.exe`) calls, so that script errors exit with code `1`.
  - In interactive and CLI sessions, Atomic formats PowerShell `#< CLIXML` errors, warnings, verbose messages, and debug messages as console lines, for example `WARNING: ...`. They come after the other output of the command.
  - Error line numbers count from line 1 of your command. On Windows PowerShell 5.1, an error in a command built from `begin`, `process`, or `end` blocks points to the wrapper line of Atomic. See [PowerShell](/tools#powershell).
- **Your profile:** Each call still starts with `-NoProfile`. Before the command, Atomic loads the aliases, functions, filters, `PATH`, and `PSModulePath` that your `$PROFILE` scripts define. PowerShell reads them one time for each session, under your own execution policy. To run calls without them, set `loadShellStartupFiles` to `false`. See [Use your shell aliases, functions, and PATH](/shell-aliases).
- **Environment and PTY control:** Both `ATOMIC_*` and legacy `PI_*` session environment variables are available inside PowerShell calls (see [Environment variables](/environment-variables)). Setting `ATOMIC_NO_PTY=1` (legacy `PI_NO_PTY=1`, where `ATOMIC_NO_PTY=0` overrides `PI_NO_PTY=1`) disables pseudo-terminal (PTY) allocation for both `powershell` and `bash` tool calls.
- **Tool lists and output:** Add `powershell` to `defaultTools` in [Tool settings](/settings#tools) if you define a custom built-in tool allowlist. To disable all shell execution on native Windows, exclude both `bash` and `powershell` (`--exclude-tools bash,powershell`; see [No built-in sandbox](/security#no-built-in-sandbox)). PowerShell calls render with a `PS>` prompt, and truncated output spills to an `atomic-powershell-*` temporary file separate from Bash spill files.
- **Programmatic SDK usage:** For TypeScript SDK PowerShell tool factories and options, see [PowerShell tool behavior](/sdk/reference#powershell-tool-behavior).

## Choose a terminal

Windows terminals run Atomic through a console host (`conhost`). Terminals using the older built-in Windows `conhost` have rendering and input bugs that affect Atomic. Use [Windows Terminal](https://aka.ms/terminal), which ships a current `conhost` (see [Windows Terminal setup](/terminal-setup#windows-terminal) for WSL and SSH `Shift+Enter` configuration). For terminal multiplexers and Windows desktop or terminal automation with psmux and UI Automation, see [Run Atomic in Herdr](/herdr) and [Computer use](/computer-use#windows). On a fresh Windows install, `agent-desktop` exits with code `0xC0000135` until you install the Microsoft Visual C++ Redistributable for x64.

The following table compares Windows terminals and their `conhost` compatibility:

| Terminal | Conhost | Status |
| --- | --- | --- |
| [Windows Terminal](https://aka.ms/terminal) | Bundled, current | Recommended |
| [VS Code](https://code.visualstudio.com), [Tabby](https://tabby.sh), [WezTerm](https://wezterm.org) nightly | Bundled, current | Works |
| [Alacritty](https://alacritty.org) | Built-in, unless `conpty.dll` and `OpenConsole.exe` from Windows Terminal sit next to `alacritty.exe` | Works only with those files |
| WezTerm 20240203 and older | Bundled, old | [Known issues](#known-issues) |
| Classic console (`cmd.exe` or PowerShell without Windows Terminal), mintty (Git Bash), ConEmu, Cmder, [Hyper](https://hyper.is), Windows OpenSSH | Built-in | [Known issues](#known-issues) |

## Windows and WSL keybindings

Atomic adjusts several default shortcuts on native Windows and WSL to avoid terminal conflicts. WSL keybindings activate automatically on Linux whenever `WSL_DISTRO_NAME` or `WSL_INTEROP` is set.

The following table compares default shortcuts on native Windows and WSL:

| Action | Native Windows | WSL |
| --- | --- | --- |
| Queue follow-up message | `Ctrl+Q` | `Ctrl+Q` |
| Dequeue messages / move model up | `Alt+Q` | `Alt+Q` |
| Cycle scoped models backward | `Alt+P` | `Alt+P` |
| Undo in editor | `Ctrl+Z` | `Alt+Z` |
| Open interactive PowerShell subshell | `Alt+Z` | Not used (`Ctrl+Z` suspends) |
| Paste image or clipboard text | `Alt+V` or `Ctrl+V` | `Alt+V` or `Ctrl+V` |
| Jump to previous / next prompt | `Ctrl+Up` / `Ctrl+Down` | `Ctrl+Up` / `Ctrl+Down` |

On native Windows outside VS Code's integrated terminal, pressing the unmodified secondary mouse button pastes clipboard text into the focused input. See [Keybindings](/keybindings) for the complete shortcut reference.

## Shutdown and process cleanup

Atomic manages Windows shutdown hooks, child process isolation, and caches as follows:

- **Graceful shutdown:** Quitting Atomic gives the session up to 5 seconds to run `session_shutdown` handlers.
- **Console close and Windows sign-out:** These events also run `session_shutdown` handlers with `fromSignal: true`: the console window closes, or you sign out of, restart, or stop Windows. The handlers run for a maximum of approximately 4 seconds before Windows stops the process.
- **Shell process-tree cleanup:** The session automatically contains interactive and CLI `bash` and `powershell` tool calls.
  - Interactive `!` commands and standalone SDK shell calls start in their own Windows Job object. As a result, `Escape`, a timeout, or a cancel stops the shell and its child processes.
  - Git Bash can detach background processes from the job. If they still run when `bash` exits, they continue to run after it.
  - To disable native Job-object containment for `!` commands, helper processes, and standalone SDK tool calls, set `ATOMIC_HOST_SPAWN=child-process`. Atomic then uses `child_process` of Node. See [Environment variables](/environment-variables#diagnostics-and-performance).
- **Apps opened by a tool call:** When a `bash` or `powershell` tool call is complete, Atomic ends all processes that it started that still run. This includes the apps that it opened, and the `agent-browser` browser.
  - To keep an app open across calls, start it in a background call that stays open. An example is `agent-desktop launch notepad; Start-Sleep -Seconds 86400` with `wait: { kind: "background" }`.
  - When you are done, stop that task with `kill`. See [Desktop automation](/computer-use#desktop-automation-with-agent-desktop).
- **Node.js compile cache:** On Node.js, Atomic enables Node's persistent compile cache automatically and warms a cold default cache in a background helper during interactive runs. Set `NODE_COMPILE_CACHE` to use a custom directory or `NODE_DISABLE_COMPILE_CACHE=1` to disable it (see [Environment variables](/environment-variables#diagnostics-and-performance)).

## Update Atomic on Windows

Use `atomic update` to keep Atomic, packages, and model catalogs up to date:

- `atomic update` or `atomic update --self`: updates only Atomic. To install the same version again, add `--force`. For an exact release, add `--version RELEASE_TAG`. To include prereleases on release-archive installs, add `--prerelease`.
- `atomic update --all`: updates Atomic and installed packages.
- `atomic update --extensions`: updates installed packages only.
- `atomic update --models`: refreshes configured provider model catalogs.

For writable global package-manager installs on Windows, Atomic manages loaded native add-ons during a self-update. As a result, Windows file locks do not block the replacement. For custom or wrapped installations, configure `selfUpdateCommand` in the global settings, or `ATOMIC_SELF_UPDATE_COMMAND`. See [Custom update command](/reference/cli#custom-update-command).

If `atomic update` cannot update a native install, run the [PowerShell installer](#install-with-powershell) again. If another tool installed Atomic, use that tool to update it. For standalone binaries, download the latest [Atomic release](https://github.com/bastani-inc/atomic/releases/latest).

## Headless skills and file watchers

Keep two Windows-specific behaviors in mind when running headless skills or watching files:

- **Headless skill commands:** Skills such as `/skill:skill-creator` run evaluation queries in a hidden Windows console that cannot answer interactive credential prompts. Configure an API key, an environment variable, or a credential command that reads a cached token without a prompt.
- **File watcher polling:** Native file system events can be unreliable for a Windows path. Then Atomic polls: every 1,000 ms for custom theme files and Git `HEAD`, and every 250 ms for Git reftable lists. Theme reloads and Git status updates can arrive after that short interval.

## Known issues

The following display and input issues come from older versions of Windows `conhost`:

| Issue | Affects | Remedy |
| --- | --- | --- |
| Opening the external editor (`Ctrl+G`) crashes the session ([microsoft/terminal#17515](https://github.com/microsoft/terminal/issues/17515)) | Built-in `conhost` | Use a terminal with a current `conhost`. |
| Text such as `;0;rgb:0000/0000/0000` appears in the prompt, and the bell control character (BEL) opens the external editor | Built-in `conhost` behind mintty or Windows OpenSSH | Use a terminal with a current `conhost`. |
| Fragments such as `79` or `55` appear in the prompt | WezTerm 20240203 | Upgrade to WezTerm nightly. |

<Note>
**Upgrading npm installs from Atomic 0.10.4 or earlier (`EBUSY`):** Earlier Intercom brokers locked files inside the global npm install directory, causing `npm install -g @bastani/atomic` to fail with `EBUSY`. Close running Atomic sessions and wait 5 seconds (or run `atomic intercom restart`), then rerun the install. From 0.10.5 onward, the broker runs outside the install directory (see [Updating while Intercom is running](/getting-started/installation#updating-while-intercom-is-running)).
</Note>

## Next steps

Continue configuring Windows terminals, shortcuts, and built-in tools:

- [Configure your terminal](/terminal-setup#windows-terminal): add `Shift+Enter` support for WSL and SSH in Windows Terminal.
- [Keybindings](/keybindings): review and customize Windows and WSL shortcuts.
- [Built-in tools](/tools#powershell): review `powershell` and `bash` tool options.
