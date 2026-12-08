---
title: "Install Atomic"
sidebarTitle: "Install Atomic"
description: "Install Atomic with the native installer, verify your setup, update or uninstall Atomic, and configure Git."
---

Use this guide to install Atomic with the native installer and to make sure that `atomic` runs from your terminal. The guide also tells you how to update Atomic, configure Git, use a package manager, and uninstall Atomic. To connect a model provider after the install, see [Authenticate a provider](/getting-started/authentication).

## Before you begin

Make sure that you have these prerequisites:

- **macOS, Linux, or Windows Subsystem for Linux (WSL):** `curl` and `tar` in your shell.
- **Windows:** PowerShell.
- **Git (recommended):** Worktrees, Git packages, and the branch indicator need Git 2.30.0 or newer. If your machine does not have a recent Git, Atomic automatically downloads a verified portable copy.

## Install with the native installer {#release-archive}

Open a terminal and run the command for your operating system. If you use WSL, run the macOS, Linux, and WSL command in your WSL terminal:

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

The installer downloads the correct GitHub release archive and verifies its SHA-256 checksum. Then it installs the archive into a directory for that version. Do not change the files in the installed directory.

The following table shows the default locations and the `PATH` behavior for each platform:

| Platform | Default install directory | Default launcher | `PATH` behavior |
| --- | --- | --- | --- |
| macOS, Linux, and WSL | `~/.local/share/atomic` | `~/.local/bin/atomic` | Does not edit shell rc files. If the launcher directory is not on `PATH`, shows an `export PATH=...` command (or a `fish_add_path` command) for you to copy. |
| Windows | `%LOCALAPPDATA%\atomic` | `ATOMIC_INSTALL_DIR\bin\atomic.cmd` (default `%LOCALAPPDATA%\atomic\bin\atomic.cmd`) | If the bin directory is not on the user `PATH`, adds it and tells you to open a new terminal. |

After the installer completes, [verify the install](#verify-the-install).

<Accordion title="Installer options, version pinning, and forced reinstalls">

To change how the native installer works, use these CLI flags or environment variables:

| Option or variable | Behavior |
| --- | --- |
| `ATOMIC_VERSION`, `--ref RELEASE_TAG`, `-r RELEASE_TAG`, `--ref=RELEASE_TAG` (Unix), `-Ref RELEASE_TAG` (Windows) | Pins an exact release tag (`MAJOR.MINOR.PATCH` or `MAJOR.MINOR.PATCH-alpha.REVISION`). The CLI flags override `ATOMIC_VERSION`. If GitHub returns a different tag, the installer stops before the download. |
| `ATOMIC_INSTALL_DIR` | Overrides the install root. The default is `~/.local/share/atomic` on macOS and Linux, and `%LOCALAPPDATA%\atomic` on Windows. A relative path starts from the current directory. The install root cannot be the launcher path or be in the launcher path. |
| `ATOMIC_BIN_DIR` | Overrides the launcher directory. The default is `~/.local/bin` on macOS and Linux, and `ATOMIC_INSTALL_DIR\bin` on Windows. On macOS and Linux, a change to `ATOMIC_INSTALL_DIR` does not change this default. The launcher directory cannot be in `current` or `versions`. The installer cannot add a path that contains `:` (Unix) or `;` (Windows) as one `PATH` entry. For such a path, it shows how to run the launcher directly. |
| `ATOMIC_FORCE_INSTALL=1`, `--force` (Unix), `-Force` (Windows) | Installs again, also when the target version is installed and healthy. Only the exact value `"1"` enables `ATOMIC_FORCE_INSTALL`. The values `true` and `yes` do not enable it. |
| `GITHUB_TOKEN`, `GH_TOKEN` | An optional token. The installer uses it for the authenticated GitHub API fallback when GitHub limits the request rate. If you set both, `GITHUB_TOKEN` has priority. `curl` and GNU `wget` read the token from a protected temporary file, not from process arguments. BusyBox `wget` works without a token, or when redirects do not use the API. |
| `NO_COLOR` | Any value, also an empty string, makes the output plain text with no colors or progress bars. Plain mode also starts when stdout is not a TTY, when `CI` is set, or when the Unix `TERM` is unset or `dumb`. |
| `ATOMIC_INSTALL_LOCK_TIMEOUT` | The number of seconds that an installer waits for a different install into the same directory. After this time, the installer fails. The default is `1800` (30 minutes). |

To pin an exact release version, run this command:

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

To install the same version again, run this command:

<Tabs>
  <Tab title="macOS, Linux, WSL">
    ```bash
    curl -fsSL \
      https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh \
      | sh -s -- --force
    ```

    You can also set `ATOMIC_FORCE_INSTALL=1`:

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

    You can also set `ATOMIC_FORCE_INSTALL=1`:

    ```powershell
    $env:ATOMIC_FORCE_INSTALL = "1"
    (irm `
      https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1
    ) | iex
    ```
  </Tab>
</Tabs>

**Runs after the first install:** If the target version is installed and healthy, the installer does not download it again. It shows the install path and the `PATH` guidance, and exits with `0`. A pinned run does not send a network request. An unpinned run checks for the latest tag. If a necessary file is missing or damaged, the installer repairs the install. The previous version stays usable until the final switch.

</Accordion>

### Verify the install

Open a new terminal and run this command:

```bash
atomic --version
```

Make sure that the command shows the installed version number. If your shell cannot find `atomic`, run the `PATH` command that the installer showed. Then open a new terminal.

<Tip>
**Clipboard on Linux and over SSH:** On Linux, `/copy` and text selection in fullscreen mode need a clipboard tool. Install `wl-clipboard` (Wayland), or `xclip` or `xsel` (X11). Over SSH or on headless Linux, Atomic sends clipboard writes automatically through OSC 52. For more information, see [Clipboard and OSC 52](/terminal-setup#clipboard-and-osc-52).
</Tip>

### Update a native install {#update-a-release-archive-install}

To update a native install to the latest stable release, run these commands. The second command shows the new version:

```bash
atomic update
atomic --version
```

A successful update shows a line such as `Updated atomic from 0.10.19-alpha.1 to 0.10.19`. The version that `atomic --version` shows is the version that new sessions use. Sessions that are open stay on the previous version. To open your latest project session on the new version, exit Atomic and run `atomic --continue`.

Use these commands for frequent update tasks:

| Goal | Command |
| --- | --- |
| Update Atomic and all installed packages | `atomic update --all` |
| Include prereleases (previews of the next stable releases) | `atomic update --prerelease` |
| Install a specific release | `atomic update --version RELEASE_TAG` |

Replace `RELEASE_TAG` with a [published version](https://github.com/bastani-inc/atomic/releases) that has an archive for your platform. Do not use a `v` prefix, for example `0.10.19-alpha.1`.

If you do not give `--version`, `atomic update` does not change a prerelease to an older stable release. To return to an older version, give `--version`, for example `atomic update --version 0.10.18`. The oldest archive that you can install is `0.8.30-alpha.1`. On Alpine and other musl-based Linux distributions, the oldest archive is `0.9.11-alpha.11`.

### Alpine and musl Linux archives {#alpine-and-musl-linux-archives}

The shell installer finds Alpine automatically through `/etc/alpine-release`. On Alpine, it downloads `atomic-linux-x64-musl.tar.gz` or `atomic-linux-arm64-musl.tar.gz`. Keep all of the extracted archive, also its `libgcc` and `libstdc++` libraries. With these libraries, Atomic runs on a standard Alpine install with no extra C++ runtime packages.

## Switch to the native installer {#switch-to-the-native-installer}

Use the native installer, not npm, pnpm, or Bun. If you installed Atomic through a package manager, do these steps to change to the native installer:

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
    Uninstall the global package with the package manager that you used for the install:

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
    Open a new terminal. Then make sure that `atomic` is the native launcher:

    - On macOS, Linux, and WSL, run `command -v atomic`. By default, it shows `~/.local/bin/atomic`.
    - In Windows PowerShell, run `(Get-Command atomic).Source`. By default, it shows `%LOCALAPPDATA%\atomic\bin\atomic.cmd`.

    If you set `ATOMIC_BIN_DIR` or `ATOMIC_INSTALL_DIR`, the command shows the launcher in that directory. Then run `atomic --version` and make sure that it shows the installed version number. Your settings and sessions in `~/.atomic/` do not change.
  </Step>
</Steps>

## Advanced installation options {#advanced-installation-options}

Use these options to install with a package manager. They also tell you which Node.js version Atomic needs.

### Package managers {#package-managers}

You can install Atomic as a global package with npm, pnpm, or Bun. The native installer is better, because Atomic starts faster and can update itself. To install with a package manager, run the command for your package manager:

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

These requirements apply to package-manager installs:

- To update a global package-manager install, run the same command again with `@latest` after `@bastani/atomic`.
- Atomic does not need the npm lifecycle scripts. You can add `--ignore-scripts`.
- Keep optional dependencies enabled. Your package manager uses them to install the native package for your platform, `@bastani/atomic-natives-PLATFORM`. An example is `@bastani/atomic-natives-linux-x64-gnu`.

### Node.js version {#nodejs-version}

By default, package-manager installs run on **Node.js 24.20.0 or newer**. This includes `bun add -g`. To run a package-manager install on Bun, use `bun --bun` with **Bun 1.4.5 or newer**. If you only install Bun, `atomic` continues to use Node.js.

<Note>
Node.js 24.20.0 fixes two upstream bugs. A SQLite WAL-reset bug in releases before 24.15.0 could corrupt Atomic's session database. An IPv6 TLS proxy bug affected releases 24.17.0 through 24.19.0.
</Note>

To check your Node.js version, run this command:

```bash
node --version
```

If the version is older than `v24.20.0`, Atomic stops at startup. Install the latest Node.js 24 LTS release from [nodejs.org](https://nodejs.org/en/download), or with a version manager: `nvm install 24`, `fnm install 24`, or `mise use -g node@24`. Then run your package-manager install command again.

### Package manager troubleshooting {#package-manager-troubleshooting}

- **The optional native package is missing:** In a project, do not disable optional dependencies with `npm install --omit=optional`, `pnpm install --no-optional`, or `bun install --omit=optional`. If the native package for your platform is missing, Atomic stops at startup and shows the name of the missing package. Install again without those flags. A global `npm install -g` still installs transitive optional native packages, also with `--omit=optional`.
- **Older Linux lockfiles:** On Linux, `npm ci` with an older lockfile that has no C-library tags can install both the glibc and the musl native packages. Atomic automatically loads the correct one.
- **The native module does not match after an update:** If the native module is from a different release, Atomic does not start. If you updated Atomic while it ran, restart it. If not, install it again. For diagnostics of the native binding, see [Diagnostics and debugging](/development).

## Runtime details

Native installs include Bun and run on Bun. Package-manager installs use [Node.js by default](#nodejs-version). To see your local session storage configuration and the SQLite version, run `atomic storage status`.

## Configure Git {#git}

Worktrees, Git packages, and the branch indicator in the footer need **Git 2.30.0 or newer**. Atomic uses the first `git` in an absolute `PATH` directory, if that `git` is 2.30.0 or newer. Atomic never uses a `git` from the working directory. If that `git` is missing or older than 2.30.0, Atomic automatically downloads a portable Git into `~/.atomic/agent/bin/git/`. Atomic verifies the SHA-256 checksum of the download.

To see or control which Git Atomic uses, do one of these steps:

- To see which Git binary is active and why, run `/tools` in Atomic.
- To stop automatic downloads, set `ATOMIC_OFFLINE=1`. A portable Git that Atomic downloaded before continues to work.

<Accordion title="Install Git manually and platform notes">

- **Version capabilities:** Git 2.33 or newer enables SDK workspace bindings. It also lets Atomic find an error immediately if a named subagent worktree is interrupted during its creation. Git 2.36 or newer can restore worktree snapshots whose paths contain line breaks.
- **Portable Git platforms:** Portable Git is available for macOS (x64, arm64), Linux with glibc 2.34 or newer (x64, arm64, armv7), and Windows (x64, arm64, x86). Atomic downloads it at interactive startup, or on the first install or update of a Git package. When a release pins a newer copy, Atomic updates it.
- **Portable Git on `PATH`:** If no `git` is on `PATH`, the `bash` tool puts portable Git first on `PATH`. Then agents can run `git`. If an older system `git` is on `PATH`, your shell continues to use it, and Atomic uses portable Git internally. Before you delete `~/.atomic/agent/bin/git/`, close all Atomic sessions.
- **HTTPS certificates with portable Git:** On Linux, portable Git uses its bundled CA file. You can override this file with `GIT_SSL_CAINFO`, which has priority over `http.sslCAInfo`. For HTTPS clones and fetches, Linux also needs the system `libcurl`, for example `apt install libcurl4`. macOS uses the system trust store. Windows uses the Windows certificate store.

If no correct Git is installed and the portable download is not available, install Git for your system. On Linux, run the package-manager commands as root:

| System | Install command |
| --- | --- |
| macOS | `xcode-select --install` |
| Windows | `winget install --id Git.Git -e --source winget` |
| Ubuntu 22.04 or newer, Debian, and derivatives | `apt-get install git` |
| Ubuntu before 22.04 | `add-apt-repository ppa:git-core/ppa && apt update && apt install git` |
| Fedora, RHEL, Rocky, Alma, Oracle Linux | `dnf install git` |
| Amazon Linux 2 or 2023 | `yum install git` (2) or `dnf install git` (2023) |
| openSUSE, SLES | `zypper install git` |
| Arch, Manjaro | `pacman -S git` |
| Alpine and other musl distributions | `apk add git` |
| Void, Gentoo, Mageia, NixOS | `xbps-install git`, `emerge --ask --verbose dev-vcs/git`, `urpmi git`, `nix-env -i git` |
| FreeBSD, OpenBSD, illumos | `pkg install git`, `pkg_add git`, `pkg install developer/versioning/git` |

For other systems, see [git-scm.com/downloads](https://git-scm.com/downloads).

</Accordion>

## Update while Intercom is running {#updating-while-intercom-is-running}

[Intercom](/intercom) lets Atomic sessions send messages to each other. The native installer and `atomic update` also update Intercom. If sessions are connected, the update does not stop them. The next session that you start on the new version takes control.

If the update shows a warning that it could not update Intercom, open a new terminal and run `atomic --version`. If the command shows the new version, run this command:

```bash
atomic intercom upgrade
```

After you update Atomic with a package manager, also run `atomic intercom upgrade`.

<Accordion title="Upgrade on Windows from 0.10.4 or earlier">

In 0.10.4 and earlier, the Intercom broker locked files in the npm installation folder. On Windows, `npm install -g @bastani/atomic` can then fail with `EBUSY` while an older broker runs. To correct this problem, do these steps:

1. Close all Atomic sessions, and wait 5 seconds. You can also run `atomic intercom restart`.
2. Run `npm install -g @bastani/atomic` again.

From 0.10.5, the broker runs outside the installation directory. As a result, npm upgrades and uninstalls succeed while sessions run.

</Accordion>

## Troubleshoot installs and updates

If an install or update fails, examine these causes and fixes:

- **The download failed, or the checksum does not match:** When a download fails, Atomic keeps your previous version. Make sure that your network connection works, and run `atomic update` again. If the checksum verification fails again and again, report the error and the release version.
- **The update cannot confirm the new version:** Run `atomic update` again. If `atomic` does not start or the update fails again, run the [native installer](#release-archive) again.
- **You cannot write to the install directory:** Run `atomic update` as the operating-system account that owns the installation.
- **Permission denied in `~/.atomic`:** Atomic can stop with "Atomic can't create", "can't open", or "can't write to" and a path in `~/.atomic`. This error means that your account cannot write to that path. A frequent cause is a run of Atomic as root with `sudo -E` or `sudo env HOME=$HOME`.
  - Run the command that the error shows, then start Atomic again. On macOS and Linux, this command is `chmod` or `sudo chown -R`. On Windows, it is `icacls` in PowerShell.
  - In some cases, Atomic does not show a command. Then ask the person who manages the folder for access. These cases are:
    - `~/.atomic` is a symlink.
    - The failed path follows a symlink outside `~/.atomic`.
    - A different account owns your home folder.
  - On a read-only file system, set the environment variable that the error names. Set it to a folder on a file system that you can write to.
- **`atomic --version` still shows the old version after an update:** Find which binary your shell uses. On macOS and Linux, run `command -v atomic`. In PowerShell, run `Get-Command atomic`. Then put the updated launcher directory earlier on `PATH`.
- **Archive updates are not supported:** This error occurs when your current version does not support archive updates, for example after a downgrade to `0.10.18`. It also occurs when you unpacked an archive manually. In these cases, run the [native installer](#release-archive) again. If a different package manager installed Atomic, update through that tool, or [configure a custom update command](/reference/cli#custom-update-command).

## Uninstall Atomic {#uninstall}

Remove the Atomic launcher and the installation directory for your installation type:

<Tabs>
  <Tab title="Native: macOS, Linux, WSL">
    Delete `~/.local/share/atomic` and `~/.local/bin/atomic`. If you set `ATOMIC_INSTALL_DIR` or `ATOMIC_BIN_DIR`, delete those locations.
  </Tab>
  <Tab title="Native: Windows">
    Delete `%LOCALAPPDATA%\atomic`, or your custom `ATOMIC_INSTALL_DIR`. If you set `ATOMIC_BIN_DIR` to a different folder, delete `atomic.cmd` and the `atomic-current` folder link from that folder. Also delete the Atomic update links with names such as `.atomic-a1b2c3`. Remove the folder from your user `PATH` only if the folder contains no other commands.
  </Tab>
  <Tab title="Package manager">
    Run the [uninstall command for your package manager](#switch-to-the-native-installer).
  </Tab>
</Tabs>

An uninstall removes only the CLI. Your settings, credentials, and installed packages stay in `~/.atomic/agent/`. Your default SQLite sessions stay in `~/.atomic/workflows/journal.sqlite`. These files stay until you delete `~/.atomic/`.

## Next steps

Continue to [Authenticate a provider](/getting-started/authentication).
