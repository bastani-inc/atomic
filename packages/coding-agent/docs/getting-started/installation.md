---
title: "Install Atomic"
sidebarTitle: "Install Atomic"
description: "Install Atomic with the native installer, verify your setup, update or uninstall Atomic, and configure Git."
---

This guide installs Atomic with the native installer, verifies that `atomic` runs from your terminal, and covers updates, Git setup, package-manager alternatives, and uninstallation. To connect a model provider after installing, see [Authenticate a provider](/getting-started/authentication).

## Before you begin

Confirm the following prerequisites before installing Atomic:

- **macOS, Linux, or Windows Subsystem for Linux (WSL):** `curl` and `tar` available in your shell.
- **Windows:** PowerShell.
- **Git (recommended):** Git 2.30.0 or newer is required for worktrees, Git packages, and the branch indicator. If your machine lacks a recent Git, Atomic downloads a verified portable copy automatically.

## Install with the native installer {#release-archive}

Open a terminal and run the command for your operating system. If you use WSL, run the macOS, Linux, and WSL command inside your WSL terminal:

<Tabs>
  <Tab title="macOS, Linux, WSL">
    ```bash
    curl -fsSL \
      https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh \
      | sh
    ```
  </Tab>
  <Tab title="Windows PowerShell">
    ```powershell
    (irm `
      https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1
    ) | iex
    ```
  </Tab>
</Tabs>

The installer downloads the matching GitHub release archive, verifies its SHA-256 checksum, and installs it into a versioned directory. Keep the installed directory intact.

The following table shows the default locations and `PATH` behavior per platform:

| Platform | Default install directory | Default launcher | `PATH` behavior |
| --- | --- | --- | --- |
| macOS / Linux / WSL | `~/.local/share/atomic` | `~/.local/bin/atomic` | Never edits shell rc files; prints a copy-paste `export PATH=...` (or `fish_add_path`) command if missing. |
| Windows | `%LOCALAPPDATA%\atomic` | `ATOMIC_INSTALL_DIR\bin\atomic.cmd` (default `%LOCALAPPDATA%\atomic\bin\atomic.cmd`) | Adds the bin directory to User `PATH` if missing and prompts you to open a new terminal. |

After the installer finishes, [verify the install](#verify-the-install).

<Accordion title="Installer options, version pinning, and forced reinstalls">

Customize the native installer with CLI flags or environment variables:

| Option or variable | Behavior |
| --- | --- |
| `ATOMIC_VERSION`, `--ref RELEASE_TAG`, `-r RELEASE_TAG`, `--ref=RELEASE_TAG` (Unix), `-Ref RELEASE_TAG` (Windows) | Pin an exact release tag (`MAJOR.MINOR.PATCH` or `MAJOR.MINOR.PATCH-alpha.REVISION`). CLI flags override `ATOMIC_VERSION`; if GitHub returns a different tag, the installer stops before downloading. |
| `ATOMIC_INSTALL_DIR` | Override the install root (default `~/.local/share/atomic` on macOS and Linux, `%LOCALAPPDATA%\atomic` on Windows). Relative paths resolve from the starting directory and can't equal or sit inside the launcher path. |
| `ATOMIC_BIN_DIR` | Override the launcher directory. Defaults to `~/.local/bin` on macOS and Linux (unchanged if `ATOMIC_INSTALL_DIR` changes) and `ATOMIC_INSTALL_DIR\bin` on Windows. Can't sit inside `current` or `versions`. Paths containing `:` (Unix) or `;` (Windows) can't be added as one `PATH` entry, so the installer prints direct-run instructions instead. |
| `ATOMIC_FORCE_INSTALL=1`, `--force` (Unix), `-Force` (Windows) | Reinstall even when the target version is already installed and healthy. Only exact `"1"` enables `ATOMIC_FORCE_INSTALL` (`true` and `yes` don't). |
| `GITHUB_TOKEN`, `GH_TOKEN` | Optional token for authenticated GitHub API fallback if rate-limited (`GITHUB_TOKEN` wins over `GH_TOKEN`). `curl` and GNU `wget` pass the token through a protected temporary file rather than process arguments; BusyBox `wget` works without a token or when redirects bypass the API. |
| `NO_COLOR` | Any value (including an empty string) switches output to plain text without color or progress bars. Plain mode also activates when stdout isn't a TTY, `CI` is set, or Unix `TERM` is unset or `dumb`. |
| `ATOMIC_INSTALL_LOCK_TIMEOUT` | Seconds a concurrent installer waits for another install into the same directory before failing (default `1800`, 30 minutes). |

To pin an exact release version, run:

<Tabs>
  <Tab title="macOS, Linux, WSL">
    ```bash
    curl -fsSL \
      https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh \
      | sh -s -- --ref 0.10.14
    ```
  </Tab>
  <Tab title="Windows PowerShell">
    ```powershell
    & ([scriptblock]::Create((irm `
      https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1
    ))) -Ref 0.10.14
    ```
  </Tab>
</Tabs>

To force a reinstall, run:

<Tabs>
  <Tab title="macOS, Linux, WSL">
    ```bash
    curl -fsSL \
      https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh \
      | sh -s -- --force
    ```

    Or set `ATOMIC_FORCE_INSTALL=1`:

    ```bash
    curl -fsSL \
      https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh \
      | ATOMIC_FORCE_INSTALL=1 sh
    ```
  </Tab>
  <Tab title="Windows PowerShell">
    ```powershell
    & ([scriptblock]::Create((irm `
      https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1
    ))) -Force
    ```

    Or set `ATOMIC_FORCE_INSTALL=1`:

    ```powershell
    $env:ATOMIC_FORCE_INSTALL = "1"
    (irm `
      https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1
    ) | iex
    ```
  </Tab>
</Tabs>

**Reruns and safe switches:** If the target version is already installed and healthy, the installer skips downloading, prints the install path and `PATH` guidance, and exits `0`. Pinned reruns make no network request; unpinned reruns check for the latest tag. If any required file is missing or damaged, the installer runs a repair install while keeping the previous version usable until the final switch.

</Accordion>

### Verify the install

Open a new terminal and run:

```bash
atomic --version
```

Confirm that it prints the installed version number. If your shell can't find `atomic`, run the `PATH` command printed by the installer and open a new terminal.

<Tip>
**Linux and SSH clipboard support:** To copy text with `/copy` or fullscreen selection on Linux, install `wl-clipboard` (Wayland) or `xclip` / `xsel` (X11). Over SSH or headless Linux, Atomic forwards clipboard writes automatically using OSC 52. See [Clipboard and OSC 52](/terminal-setup#clipboard-and-osc-52).
</Tip>

### Update a native install {#update-a-release-archive-install}

To update a native install to the latest stable release and confirm the new version, run:

```bash
atomic update
atomic --version
```

A successful update prints a line like `Updated atomic from 0.10.19-alpha.1 to 0.10.19`. The second command shows the version new sessions use. Already-open sessions stay on the previous version; to reopen your latest project session on the new version, exit Atomic and run `atomic --continue`.

The following commands handle common update tasks:

| Goal | Command |
| --- | --- |
| Update Atomic and all installed packages | `atomic update --all` |
| Include prereleases (previews of upcoming stable releases) | `atomic update --prerelease` |
| Install a specific release | `atomic update --version RELEASE_TAG` (replace `RELEASE_TAG` with a [published version](https://github.com/bastani-inc/atomic/releases) that has an archive for your platform, without a `v` prefix, for example `0.10.19-alpha.1`) |

Running `atomic update` without `--version` never downgrades a prerelease to an older stable release. To switch back, pass `--version` explicitly (for example `atomic update --version 0.10.18`). The oldest supported archive is `0.8.30-alpha.1`, or `0.9.11-alpha.11` on Alpine and other musl-based Linux distributions.

### Alpine and musl Linux archives {#alpine-and-musl-linux-archives}

The shell installer detects Alpine (`/etc/alpine-release`) automatically and downloads `atomic-linux-x64-musl.tar.gz` or `atomic-linux-arm64-musl.tar.gz`. Keep the complete extracted archive intact—including its bundled `libgcc` and `libstdc++` libraries—so stock Alpine runs without extra C++ runtime packages.

## Switch to the native installer {#switch-to-the-native-installer}

Installing with npm, pnpm, or Bun isn't recommended. If you installed Atomic through a package manager, move to the native installer:

<Steps>
  <Step title="Run the native installer">
    Run the installer command for your operating system:

    <Tabs>
      <Tab title="macOS, Linux, WSL">
        ```bash
        curl -fsSL \
          https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh \
          | sh
        ```
      </Tab>
      <Tab title="Windows PowerShell">
        ```powershell
        (irm `
          https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1
        ) | iex
        ```
      </Tab>
    </Tabs>
  </Step>
  <Step title="Remove the old global package">
    Uninstall the global package with the manager you originally used:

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
  <Step title="Verify the switch">
    Open a new terminal and confirm that `atomic` resolves to the native launcher—`command -v atomic` on macOS, Linux, and WSL prints `~/.local/bin/atomic` by default, and `(Get-Command atomic).Source` in Windows PowerShell prints `%LOCALAPPDATA%\atomic\bin\atomic.cmd` by default (or the launcher inside your custom `ATOMIC_BIN_DIR` / `ATOMIC_INSTALL_DIR` override). Then run `atomic --version` and confirm that it prints the installed version number. Your settings and sessions in `~/.atomic/` stay in place.
  </Step>
</Steps>

## Advanced installation options {#advanced-installation-options}

Use these options if you need a package-manager installation or want to verify your Node.js runtime requirements.

### Package managers {#package-managers}

You can install Atomic as a global package with npm, pnpm, or Bun, though the native installer is recommended for faster startup and self-updates:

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

Keep these package-manager requirements in mind:

- To update a global package-manager install, rerun the same command with `@latest` appended to `@bastani/atomic`.
- npm lifecycle scripts aren't required; you can pass `--ignore-scripts`.
- Keep optional dependencies enabled so your package manager installs the native package for your platform (`@bastani/atomic-natives-PLATFORM`, for example `@bastani/atomic-natives-linux-x64-gnu`).

### Node.js version {#nodejs-version}

Package-manager installs (including `bun add -g`) run on **Node.js 24.20.0 or newer** by default. To run a package-manager install on Bun instead, use `bun --bun` with **Bun 1.4.5 or newer**. Installing Bun on its own doesn't change which runtime `atomic` uses.

<Note>
Node.js 24.20.0 fixes both an upstream SQLite WAL-reset bug that could corrupt Atomic's session database on releases earlier than 24.15.0 and an IPv6 TLS proxy bug affecting 24.17.0 through 24.19.0.
</Note>

To check your Node.js version, run:

```bash
node --version
```

If it is older than `v24.20.0`, Atomic stops at startup. Install the latest Node.js 24 LTS release from [nodejs.org](https://nodejs.org/en/download) or a version manager (`nvm install 24`, `fnm install 24`, or `mise use -g node@24`), then rerun your package-manager install command.

### Package manager troubleshooting {#package-manager-troubleshooting}

- **Missing optional native package:** Don't disable optional dependencies (`npm install --omit=optional`, `pnpm install --no-optional`, or `bun install --omit=optional`) in a project. Without your platform's native package, Atomic stops at startup and names the missing package. Reinstall without those flags. Global `npm install -g` still pulls transitive optional native packages even with `--omit=optional`.
- **Older Linux lockfiles:** On Linux, `npm ci` from an older lockfile lacking C-library tags can install both glibc and musl native packages. Atomic loads the matching one automatically.
- **Mismatched native module after an update:** Atomic refuses to start if its native module comes from a different release. If you updated Atomic while it was running, restart it; otherwise, reinstall. For native-binding diagnostics, see [Diagnostics and debugging](/development).

## Runtime details

Native installs bundle and run on Bun. Package-manager installs use [Node.js by default](#nodejs-version). Run `atomic storage status` to inspect your local session storage setup and SQLite version.

## Configure Git {#git}

Atomic requires **Git 2.30.0 or newer** for worktrees, Git packages, and the footer branch indicator. Atomic uses the first `git` found in an absolute `PATH` directory (never the working directory) when that binary is 2.30.0 or newer. Otherwise, Atomic downloads a SHA-256-verified portable Git into `~/.atomic/agent/bin/git/` automatically.

To inspect or control Git selection:

- Run `/tools` inside Atomic to see which Git binary is active and why.
- Set `ATOMIC_OFFLINE=1` to disable automatic downloads (an already-cached portable Git still works).

<Accordion title="Install Git manually and platform notes">

- **Version capabilities:** Git 2.33+ enables SDK workspace bindings and immediate error detection if creating a named subagent worktree is interrupted. Git 2.36+ supports restoring worktree snapshots whose paths contain line breaks.
- **Portable Git platforms:** Portable Git is available for macOS (x64, arm64), Linux with glibc 2.34+ (x64, arm64, armv7), and Windows (x64, arm64, x86). Atomic downloads it at interactive startup or on the first Git package install or update, and updates it when a release pins a newer copy.
- **Portable Git on `PATH`:** If no `git` is on `PATH`, the `bash` tool prepends portable Git so agents can run `git`. If an older system `git` is on `PATH`, your shell keeps it while Atomic uses portable Git internally. Close running Atomic sessions before deleting `~/.atomic/agent/bin/git/`.
- **HTTPS certificates with portable Git:** Linux uses its bundled CA file (overridable with `GIT_SSL_CAINFO`, which wins over `http.sslCAInfo`) and requires system `libcurl` (for example `apt install libcurl4`) for HTTPS clones and fetches. macOS uses system trust, and Windows uses the Windows certificate store.

If no suitable Git is installed and portable download is unavailable, install Git for your system (run Linux package-manager commands as root):

| System | Install command |
| --- | --- |
| macOS | `xcode-select --install` |
| Windows | `winget install --id Git.Git -e --source winget` |
| Ubuntu 22.04+, Debian, and derivatives | `apt-get install git` |
| Ubuntu earlier than 22.04 | `add-apt-repository ppa:git-core/ppa && apt update && apt install git` |
| Fedora, RHEL, Rocky, Alma, Oracle Linux | `dnf install git` |
| Amazon Linux 2 / 2023 | `yum install git` / `dnf install git` |
| openSUSE, SLES | `zypper install git` |
| Arch, Manjaro | `pacman -S git` |
| Alpine and other musl distributions | `apk add git` |
| Void, Gentoo, Mageia, NixOS | `xbps-install git`, `emerge --ask --verbose dev-vcs/git`, `urpmi git`, `nix-env -i git` |
| FreeBSD, OpenBSD, illumos | `pkg install git`, `pkg_add git`, `pkg install developer/versioning/git` |

See [git-scm.com/downloads](https://git-scm.com/downloads) for other systems.

</Accordion>

## Update while Intercom is running {#updating-while-intercom-is-running}

[Intercom](/intercom) lets Atomic sessions exchange messages. Both the native installer and `atomic update` update Intercom too. If sessions are connected, the update leaves them running and the next session you start on the new version takes over.

If the update warns that it couldn't update Intercom, open a new terminal and run `atomic --version`. If it shows the new version, run:

```bash
atomic intercom upgrade
```

Run `atomic intercom upgrade` after updating Atomic with a package manager too.

<Accordion title="Upgrade on Windows from 0.10.4 or earlier">

Intercom brokers from 0.10.4 and earlier locked files inside the npm installation folder, which can cause `npm install -g @bastani/atomic` to fail with `EBUSY` on Windows while an older broker runs. Close running Atomic sessions and wait 5 seconds (or run `atomic intercom restart`), then rerun `npm install -g @bastani/atomic`. From 0.10.5 onward, the broker runs outside the installation directory so npm upgrades and uninstalls succeed while sessions run.

</Accordion>

## Troubleshoot installs and updates

Check these fixes if an install or update fails:

- **Download failed or checksum mismatch:** Atomic keeps your previous version when a download fails. Check your network connection and retry `atomic update`. If checksum verification fails repeatedly, report the error and the release version.
- **Update can't confirm the new version:** Retry `atomic update`. If `atomic` no longer starts or fails again, rerun the [native installer](#release-archive).
- **Install directory isn't writable:** Run `atomic update` as the operating-system account that owns the installation.
- **Permission denied in `~/.atomic`:** If Atomic exits with "Atomic can't create", "can't open", or "can't write to" a path in `~/.atomic`, your account lacks write access (for example after running Atomic as root with `sudo -E` or `sudo env HOME=$HOME`).
  - Run the command printed in the error (for example `chmod` or `sudo chown -R` on macOS and Linux, or `icacls` in PowerShell on Windows), then start Atomic again.
  - Atomic doesn't print a command if `~/.atomic` is a symlink, the failing path follows a symlink outside `~/.atomic`, or another account owns your home folder; ask whoever manages that folder for access.
  - On a read-only file system, set the environment variable named in the error to a folder on a writable file system.
- **`atomic --version` still prints the old version after updating:** Check which binary your shell resolves (`command -v atomic` on macOS/Linux, or `Get-Command atomic` in PowerShell) and put the updated launcher directory earlier on `PATH`.
- **Archive update unsupported:** If your current version doesn't support archive updates (including after downgrading to `0.10.18`) or you unpacked an archive manually, rerun the [native installer](#release-archive). If another package manager installed Atomic, update through that tool or [configure a custom update command](/reference/cli#custom-update-command).

## Uninstall Atomic {#uninstall}

Remove the Atomic launcher and installation directory for your setup:

<Tabs>
  <Tab title="Native: macOS, Linux, WSL">
    Delete `~/.local/share/atomic` and `~/.local/bin/atomic` (or your custom `ATOMIC_INSTALL_DIR` and `ATOMIC_BIN_DIR` launcher).
  </Tab>
  <Tab title="Native: Windows">
    Delete `%LOCALAPPDATA%\atomic` (or your custom `ATOMIC_INSTALL_DIR`). If you set `ATOMIC_BIN_DIR` to a separate folder, remove `atomic.cmd`, the `atomic-current` folder link, and any Atomic update links named like `.atomic-a1b2c3` from that folder. Remove the folder from your user `PATH` only if no other commands live there.
  </Tab>
  <Tab title="Package manager">
    Run the [uninstall command for your package manager](#switch-to-the-native-installer).
  </Tab>
</Tabs>

Uninstalling removes only the CLI. Your settings, credentials, and installed packages stay in `~/.atomic/agent/`, and your default SQLite sessions stay in `~/.atomic/workflows/journal.sqlite`, until you delete `~/.atomic/`.

## Next steps

Continue to [Authenticate a provider](/getting-started/authentication).
