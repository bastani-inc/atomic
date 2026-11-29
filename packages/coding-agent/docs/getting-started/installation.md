---
title: "Install Atomic"
sidebarTitle: "Install Atomic"
description: "Install Atomic with the native installer, verify your setup, configure Git, and uninstall Atomic."
---

## Native install (recommended) {#release-archive}

Open a terminal and run the command for your system. If you use WSL, run the macOS/Linux/WSL command inside your WSL terminal.

<Tabs>
  <Tab title="macOS, Linux, WSL">
    ```bash
    curl -fsSL https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh | sh
    ```
  </Tab>
  <Tab title="Windows PowerShell">
    ```powershell
    irm https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1 | iex
    ```
  </Tab>
</Tabs>

After installation, [verify that `atomic` is on your `PATH`](#verify-the-install).

The installer downloads the matching GitHub release archive, verifies its SHA-256 checksum, and installs it into a versioned directory. Keep the installed directory intact.

| Platform | Default payload directory | Default launcher | PATH behavior |
| --- | --- | --- | --- |
| macOS / Linux | `~/.local/share/atomic` | `~/.local/bin/atomic` | Never edits shell rc files; prints a paste-safe `export PATH=...` (or `fish_add_path`) command if missing. |
| Windows | `%LOCALAPPDATA%\atomic` | `<ATOMIC_INSTALL_DIR>\bin\atomic.cmd` (default `%LOCALAPPDATA%\atomic\bin\atomic.cmd`) | Adds the bin directory to User PATH if missing and prompts you to open a new terminal. |

<Accordion title="Archive installer options, version pinning, and reruns">

Customize the installer with CLI flags or environment variables:

| Option or variable | Behavior |
| --- | --- |
| `ATOMIC_VERSION`, `--ref <tag>`, `-r <tag>`, `--ref=<tag>` (Unix), `-Ref <tag>` (Windows) | Pin an exact release tag (`MAJOR.MINOR.PATCH` or `MAJOR.MINOR.PATCH-alpha.REVISION`). CLI flags override `ATOMIC_VERSION`; if GitHub returns a different tag, the installer aborts before downloading. |
| `ATOMIC_INSTALL_DIR` | Override the payload root (default `~/.local/share/atomic` on macOS/Linux, `%LOCALAPPDATA%\atomic` on Windows). Relative paths resolve from the starting directory. Cannot equal or sit inside the launcher path. |
| `ATOMIC_BIN_DIR` | Override the launcher directory. Defaults to `~/.local/bin` on macOS/Linux (unchanged if `ATOMIC_INSTALL_DIR` changes) and `<ATOMIC_INSTALL_DIR>\bin` on Windows. Cannot sit inside `current` or `versions`. Paths containing `:` (Unix) or `;` (Windows) cannot be added as a single `PATH` entry, so the installer prints direct-run instructions instead. |
| `ATOMIC_FORCE_INSTALL=1`, `--force` (Unix), `-Force` (Windows) | Force a reinstall even when the target version is already installed and healthy. Only exact `"1"` enables `ATOMIC_FORCE_INSTALL` (`true` and `yes` do not). |
| `GITHUB_TOKEN`, `GH_TOKEN` | Optional token for authenticated GitHub API fallback if rate-limited (`GITHUB_TOKEN` takes precedence over `GH_TOKEN`). `curl` and GNU `wget` pass the token through a protected temporary file rather than process arguments; BusyBox `wget` works without a token or when redirects bypass the API. |
| `NO_COLOR` | Any value (including an empty string) switches output to plain text without color or progress bars. Plain mode also activates when stdout is not a TTY, `CI` is set, or Unix `TERM` is unset or `dumb`. |
| `ATOMIC_INSTALL_LOCK_TIMEOUT` | Seconds a concurrent installer waits for another install into the same directory before failing (default `1800`, 30 minutes). |

Pin an exact version:

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh | sh -s -- --ref 0.10.14
```

```powershell
# Windows PowerShell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1))) -Ref 0.10.14
```

Force a reinstall:

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh | sh -s -- --force
curl -fsSL https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh | ATOMIC_FORCE_INSTALL=1 sh
```

```powershell
# Windows PowerShell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1))) -Force
$env:ATOMIC_FORCE_INSTALL = "1"; irm https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1 | iex
```

**Reruns and atomic switches:** If the target version is already installed and healthy, the installer skips downloading, prints the install path and `PATH` guidance, and exits `0`. Pinned reruns make no network request; unpinned reruns check for the latest tag.

Health checks verify that `current` points to the target version inside the install root, the launcher resolves to `current`, and the core runtime files and bundled packages are intact. On Windows, existing-install checks inspect the `current` junction target, required payload files, the recorded `.atomic-launcher.sha256` hash, and `atomic.cmd` (without executing a potentially broken `atomic.exe`) and restore a missing User `PATH` entry; `--version` is checked on newly staged downloads before switching. Any missing or corrupted piece triggers a repair install while keeping the previous version usable until the final switch.

</Accordion>

### Update a native install {#update-a-release-archive-install}

If you used the native installer, run these commands to update to the latest stable release and check the installed version:

```bash
atomic update
atomic --version
```

A successful update prints a line like `Updated atomic from 0.10.19-alpha.1 to 0.10.19`. The second command prints the version new sessions will use. Open sessions stay on the old version. To reopen your most recent session in this project with the new version, exit Atomic and run `atomic --continue` from the project directory.

| To | Run |
| --- | --- |
| Update Atomic and your installed packages | `atomic update --all` |
| Include prereleases, which are previews of upcoming stable versions | `atomic update --prerelease` |
| Install a particular release | `atomic update --version 0.10.19-alpha.1`. Use a [published version](https://github.com/bastani-inc/atomic/releases) that has an archive for your platform, without a `v` prefix. |

Running `atomic update` without a version won't downgrade a prerelease to an older stable release. To switch back, pass the version explicitly (for example, `atomic update --version 0.10.18`). The oldest supported archive is `0.8.30-alpha.1`, or `0.9.11-alpha.11` on Alpine and other musl-based Linux systems.

- If the download fails, Atomic keeps the current version. Check your connection and try again. If Atomic keeps reporting a checksum mismatch, report the error and the release you tried to install.
- If the update can't confirm the new version, try `atomic update` again. If `atomic` no longer starts or the update fails again, rerun the [release archive installer](#release-archive).
- If Atomic says the install directory isn't writable, run the update as the account that owns the installation.
- If an update succeeds but `atomic --version` still shows the older version in a new terminal, check which command your shell is using. Run `command -v atomic` on macOS or Linux, or `Get-Command atomic` in PowerShell. Put the updated installation's launcher directory first on `PATH`.
- If your current version doesn't support archive updates (including after switching back to `0.10.18`), or you unpacked the archive by hand, rerun the [installer](#release-archive) to move to another version. If another tool installed Atomic, use that tool or [configure a custom update command](/reference/cli#custom-update-command).

### Alpine and musl Linux archives

The shell installer automatically detects Alpine (`/etc/alpine-release`) and downloads `atomic-linux-x64-musl.tar.gz` or `atomic-linux-arm64-musl.tar.gz`. Keep the complete archive intact—including its bundled `libgcc` and `libstdc++` libraries—so stock Alpine runs without extra C++ runtime packages.

## Verify the install

```bash
atomic --version
```

Run this in a new terminal. It should print the installed version. If your shell can't find `atomic`, follow the native installer's instructions to add its bin directory to your `PATH`.

<Tip>
**Linux and SSH clipboard support:** To copy text from `/copy` or fullscreen selection on Linux, install `wl-clipboard` (Wayland) or `xclip` / `xsel` (X11). Over SSH or headless Linux, Atomic automatically forwards clipboard writes via OSC 52. See [Clipboard and OSC 52](/terminal-setup#clipboard-and-osc-52).
</Tip>

## Switch to the native installer

Installing with npm, pnpm, or Bun is not recommended. If you installed Atomic with one of these package managers, switch to the native installer:

<Steps>
  <Step title="Run the native installer">
    <Tabs>
      <Tab title="macOS, Linux, WSL">
        ```bash
        curl -fsSL https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh | sh
        ```
      </Tab>
      <Tab title="Windows PowerShell">
        ```powershell
        irm https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1 | iex
        ```
      </Tab>
    </Tabs>
  </Step>
  <Step title="Remove the old global package">
    Run the command for the package manager you used:

    <Tabs>
      <Tab title="npm">
        ```bash
        npm uninstall -g @bastani/atomic
        ```
      </Tab>
      <Tab title="pnpm">
        ```bash
        pnpm remove -g @bastani/atomic
        ```
      </Tab>
      <Tab title="Bun">
        ```bash
        bun remove -g @bastani/atomic
        ```
      </Tab>
    </Tabs>
  </Step>
  <Step title="Verify the install">
    Open a new terminal and run `atomic --version`. Your settings and sessions stay in place.
  </Step>
</Steps>

## Advanced installation options

### Package managers

You can also install Atomic as a global package with npm, pnpm, or Bun. This is not recommended.

<Tabs>
  <Tab title="npm">
    ```bash
    npm install -g @bastani/atomic
    ```
  </Tab>
  <Tab title="pnpm">
    ```bash
    pnpm add -g @bastani/atomic
    ```
  </Tab>
  <Tab title="Bun">
    ```bash
    bun add -g @bastani/atomic
    ```
  </Tab>
</Tabs>

- To update a global install with your package manager, rerun the same command with `@latest` appended to the package name.
- npm lifecycle scripts aren't required. You can pass `--ignore-scripts`.
- Your package manager selects the native package for your platform (`@bastani/atomic-natives-<platform>`). Keep optional dependencies enabled.

### Node.js version

Package-manager installs, including `bun add -g`, run on **Node.js 24.20.0 or newer** by default. To run a package-manager install on Bun, use `bun --bun` with **Bun 1.4.5 or newer**. Installing Bun separately does not change which runtime `atomic` uses.

<Note>
Node.js 24.20.0 fixes both an upstream SQLite WAL-reset bug that could corrupt Atomic's session database on releases earlier than 24.15.0 and an IPv6 TLS proxy bug affecting 24.17.0 through 24.19.0.
</Note>

- Run `node --version` to check your version. If it's older than `v24.20.0`, Atomic stops at startup.
- To upgrade, install the current Node.js 24 LTS release from [nodejs.org](https://nodejs.org/en/download) or use a version manager (`nvm install 24`, `fnm install 24`, or `mise use -g node@24`). Then rerun the install command for your package manager.

### Package manager troubleshooting

- **Optional native packages:** Do not disable optional dependencies (`npm install --omit=optional`, `pnpm install --no-optional`, or `bun install --omit=optional`) in a project. Without your platform's native package, Atomic stops at startup and names the missing package. Reinstall without those flags. Global `npm install -g` still pulls transitive optional native packages even with `--omit=optional`.
- **Older Linux lockfiles:** On Linux, `npm ci` from an older lockfile lacking C-library tags can install both glibc and musl native packages. Atomic loads the matching one automatically.
- **Mismatched native module after an update:** Atomic refuses to start if its native module comes from a different release. If you updated Atomic while it was running, restart it. Otherwise, reinstall. For local native-binding diagnostics and overrides, see [Diagnostics and debugging](/development).

## Which runtime runs Atomic

Native installs bundle and run on Bun. Package-manager installs use [Node.js by default](#nodejs-version). Run `atomic storage status` to see the SQLite version used for local sessions.

## Git

Atomic requires **Git 2.30.0 or newer** for worktrees, git packages, and the footer branch indicator. It uses the first `git` found in an absolute `PATH` directory (never the working directory) when that binary is 2.30.0+; otherwise it automatically downloads a SHA-256-verified portable Git into `~/.atomic/agent/bin/git/`.

- Run `/tools` inside Atomic to inspect which Git binary is active and why.
- Set `ATOMIC_OFFLINE=1` to disable automatic downloads (an already-cached portable Git still works).

<Accordion title="Install Git manually and platform notes">

- **Version capabilities:** Git 2.33+ enables SDK workspace bindings and immediate error detection when creating a named subagent worktree is interrupted; Git 2.36+ supports restoring worktree snapshots whose paths contain line breaks.
- **Portable Git platforms and behavior:** Available for macOS (x64, arm64), Linux with glibc 2.34+ (x64, arm64, armv7), and Windows (x64, arm64, x86). Downloaded at interactive startup or on the first git package install/update, and updated automatically when a new Atomic release pins a newer copy. If no `git` is on `PATH`, the `bash` tool prepends portable Git so agents can run `git`; if an older system `git` is on `PATH`, your shell keeps it while Atomic uses portable Git internally. Close running Atomic sessions before deleting `~/.atomic/agent/bin/git/`.
- **HTTPS certificates with portable Git:** Linux uses its bundled CA file (overridable with `GIT_SSL_CAINFO`, which takes precedence over `http.sslCAInfo`) and needs system `libcurl` (for example `apt install libcurl4`) for HTTPS clones/fetches; macOS uses system trust; Windows uses the Windows certificate store.

If no suitable Git is found and portable download is unavailable, install Git for your platform:

| System | Install command |
| --- | --- |
| macOS | `xcode-select --install` |
| Windows | `winget install --id Git.Git -e --source winget` |
| Ubuntu 22.04+, Debian and derivatives | `apt-get install git` |
| Ubuntu earlier than 22.04 | `add-apt-repository ppa:git-core/ppa && apt update && apt install git` |
| Fedora, RHEL, Rocky, Alma, Oracle Linux | `dnf install git` |
| Amazon Linux 2 / 2023 | `yum install git` / `dnf install git` |
| openSUSE, SLES | `zypper install git` |
| Arch, Manjaro | `pacman -S git` |
| Alpine and other musl distributions | `apk add git` |
| Void, Gentoo, Mageia, NixOS | `xbps-install git`, `emerge --ask --verbose dev-vcs/git`, `urpmi git`, `nix-env -i git` |
| FreeBSD, OpenBSD, illumos | `pkg install git`, `pkg_add git`, `pkg install developer/versioning/git` |

Run Linux package-manager commands as root. See [git-scm.com/downloads](https://git-scm.com/downloads) for other systems.

</Accordion>

## Updating while Intercom is running

[Intercom](/intercom) lets Atomic sessions exchange messages. The release archive installer and `atomic update` normally update Intercom too. If sessions are connected, the update leaves them running. The next session you start with the new version takes over.

If the update warns that it couldn't update Intercom, check `atomic --version` in a new terminal. If it shows the version you just installed, run `atomic intercom upgrade`. Run the same command if you updated Atomic directly with a package manager.

<Accordion title="Upgrading on Windows from 0.10.4 or earlier">

Earlier Intercom brokers (0.10.4 and earlier) locked files inside the npm installation folder, which can cause `npm install -g @bastani/atomic` to fail with `EBUSY` on Windows while an older broker is running. Close running Atomic sessions and wait 5 seconds (or run `atomic intercom restart`), then rerun `npm install -g @bastani/atomic`. From 0.10.5 onward, the broker runs outside the installation directory, so npm upgrades and uninstalls succeed while sessions and the broker run.

</Accordion>

## Uninstall

<Tabs>
  <Tab title="Native: macOS, Linux, WSL">
    Delete `~/.local/share/atomic` and `~/.local/bin/atomic` (or your custom `ATOMIC_INSTALL_DIR` and `ATOMIC_BIN_DIR` launcher).
  </Tab>
  <Tab title="Native: Windows">
    Delete the Atomic install folder. By default it is `%LOCALAPPDATA%\atomic`. If you set `ATOMIC_BIN_DIR` to a separate folder, remove `atomic.cmd`, the `atomic-current` folder link, and any Atomic update folder links named like `.atomic-a1b2c3` from that folder. Remove the folder from your user `PATH` only if no other commands use it.
  </Tab>
  <Tab title="Package manager">
    Run the [uninstall command for your package manager](#switch-to-the-native-installer).
  </Tab>
</Tabs>

Uninstalling removes only the CLI. Your settings, credentials, and installed packages remain in `~/.atomic/agent/`, and your default SQLite sessions remain in `~/.atomic/workflows/journal.sqlite`, until you delete `~/.atomic/`.

## Next step

Continue to [Authenticate a provider](/getting-started/authentication).
