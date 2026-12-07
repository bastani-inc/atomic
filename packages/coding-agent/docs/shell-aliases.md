---
title: "Use your shell aliases, functions, and PATH"
sidebarTitle: "Shell aliases"
description: "Commands that Atomic runs get the aliases, functions, and PATH from your bash, zsh, or PowerShell startup files, with no setup."
---

This page is for developers who run Atomic on macOS, Linux, Windows Subsystem for Linux (WSL), or Windows. It explains how commands that Atomic runs get the aliases, functions, and `PATH` from your shell's startup files, how to turn that off, and how to fix a startup file that doesn't load. It covers the model's `bash` and `powershell` tools and the `!` and `!!` commands you type. To run other shell code before every command, see [Run shell code before every command](#run-shell-code-before-every-command).

## How Atomic loads your startup files

Atomic runs each command in a new non-interactive shell, which doesn't read your interactive startup files on its own (a zsh that runs commands still reads `.zshenv`; see [zsh definitions in bash commands](#zsh-definitions-in-bash-commands)). On the first command of a session, Atomic starts your shell once the way your terminal does, lets it read its startup files, and records what they define. Every later command in that session loads the record first, which adds a few milliseconds.

For example, with `alias python=python3` in `~/.bash_aliases`, the following command runs `python3`, as it does in your terminal:

```bash
python - <<'PY'
print("hello")
PY
```

Once a model turn has run for a quarter of a second, your shell starts reading its startup files, if it hasn't already this session, so they usually load while the model answers. A command that runs before they finish waits for the rest. PowerShell profiles are the exception: PowerShell reads them at the session's first PowerShell command, whether the model uses the `powershell` tool or you run `!` or `!!` on native Windows. On Windows an antivirus can make starting PowerShell hold the answer for a second. If your shell takes longer than 10 seconds, Atomic stops it and runs commands without your definitions. Atomic reads the files once per session, so a change to a startup file applies after you start a new session with `/new` or restart Atomic.

### Sessions that start together

Sessions that start together, such as a session and the subagents it starts at once, share one read of your bash or zsh startup files. A session uses what another session's read recorded, instead of starting your shell again, when all of the following are true:

- Both run in the same Atomic process, with the same shell and working directory.
- Both have the same environment, apart from the variables that name one session, such as `ATOMIC_SESSION_ID` and `PI_SESSION_ID`. Atomic also sets the session's provider, model, and reasoning level in the environment (see [Bash and PowerShell session environment](/environment-variables#bash-and-powershell-session-environment)), so sessions that use different models read the files separately.
- The other session started reading less than 30 seconds earlier.

Closing one session doesn't affect the others.

A change to one of the startup files in [Which startup files Atomic reads](#which-startup-files-atomic-reads), or to the system-wide files that those shells read, reaches the next session right away, because a session never uses a read of the older files. A change to another file that they source, such as a version manager's script, can take up to 30 seconds to reach a new session.

While your shell reads its startup files for sessions that can share the read, those variables hold an ID that the sessions have in common, not each session's own. A check that `ATOMIC_SESSION_ID` is set works as before, and commands get these variables exactly as they would without a shared read. When something your startup files define contains that ID, for example with `export LOG_FILE="/tmp/$ATOMIC_SESSION_ID.log"`, each session reads the files again with its own ID.

Each session also reads the startup files itself in these cases:

- The read it would use failed, or stopped because its session closed. The session then gets the full 10 seconds for its own read.
- One of the startup files is larger than 1 MiB, or isn't a regular file.
- The startup files are PowerShell profiles.

### What commands get

Commands get the following definitions from your startup files:

- **Aliases and functions:** every alias and function your startup files define, except aliases that would prompt (see [An alias would prompt or behaves differently than you expect](#an-alias-would-prompt-or-behaves-differently-than-you-expect)) and Tab completion's own functions, the ones `complete -F` names, when no other function or alias names them. Functions whose names start with `_` that no alias and no function without a leading `_` calls by name, such as completion and prompt helpers, are defined on their first call, unless they read the call stack (`FUNCNAME`, `caller`) or call a function that does; until then `type` and `declare -f` show a short stub for them. A function that reads the call stack and is reached only by a computed name (`"_${name}_helper"`) can see one extra frame on that first call.
- **Shell options:** options that change how bash reads a command, such as `extglob`, `globstar`, or `nullglob`, and builtins turned off with `enable -n`. From zsh, every option your startup files change, except options about how the shell started, job control, line editing, and tracing (`xtrace`, `verbose`). bash commands don't get a `set -x` from your startup files either.
- **`PATH`:** the directories your startup files put on `PATH` come first, followed by the directories already on the command's `PATH`, so Atomic's own tools stay reachable. In PowerShell, `PSModulePath` is merged the same way.
- **Environment variables:** variables your startup files set, change, or remove, such as `NVM_DIR` or `JAVA_HOME`, so functions that need them work as in your terminal. On native Windows, the `bash` tool takes only `PATH` from Git Bash.
- **Removed PowerShell aliases:** aliases and functions your profile removes stay removed, such as the built-in `curl` alias of Windows PowerShell 5.1.

Commands don't get the following:

- **Atomic's own variables and per-shell variables:** variables that start with `ATOMIC_` or `PI_` keep Atomic's values. Variables that describe one interactive shell, such as `PWD`, `SHLVL`, `PS1`, `PROMPT_COMMAND`, `HISTFILE`, `COLUMNS`, and `TERM`, keep the command's values.
- **Model provider credentials:** variables with the names model providers' credentials use, such as `OPENAI_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `HF_TOKEN`, `AWS_SECRET_ACCESS_KEY`, or `AWS_WEB_IDENTITY_TOKEN_FILE`, that your startup files export. A command has only the ones Atomic itself started with. Atomic matches these by name, so a key that a custom provider reads from a variable with another name is carried like any other variable.
- **Shell variables that aren't exported:** a variable that a startup file sets without `export`, or that a PowerShell profile sets with `$script:` or `$global:`, stays in your terminal. A function that reads one sees it empty.
- **Prompt and editing setup:** prompts, completions, key bindings, and history settings.

A variable that the model passes with a command still wins, and so does a command that sets its own `PATH`, such as `PATH=/opt/tools/bin:$PATH make`, because both apply after the record loads.

## Which startup files Atomic reads

Atomic reads the startup files of the shell you use in your terminal. The following table shows which shell reads its files for each kind of command:

| Commands | Shell that reads its startup files | Files it reads |
| --- | --- | --- |
| `bash` tool and `!`/`!!` on macOS, Linux, and WSL, when your login shell (`$SHELL`) is zsh | `zsh -i -l` | `~/.zshenv`, `~/.zprofile`, `~/.zshrc`, and `~/.zlogin` |
| `bash` tool and `!`/`!!` on Linux and WSL, when `$SHELL` is bash | `bash -i` | `~/.bashrc`, and the files it sources, such as `~/.bash_aliases` |
| `bash` tool and `!`/`!!` on macOS, when `$SHELL` is bash | `bash -i -l` | `~/.bash_profile`, or `~/.bash_login` or `~/.profile` when it's missing |
| `bash` tool and `!`/`!!` when `$SHELL` is another shell, such as fish | The bash that runs the commands | The same files as bash on that system |
| `bash` tool on native Windows (Git Bash) | `bash -i -l` | `~/.bash_profile`, or `~/.bash_login` or `~/.profile` when it's missing |
| `powershell` tool and `!`/`!!` on native Windows | PowerShell | Your `$PROFILE` scripts, in the order PowerShell loads them: `AllUsersAllHosts`, `AllUsersCurrentHost`, `CurrentUserAllHosts`, and `CurrentUserCurrentHost` |

Each shell also reads the system-wide files it reads before yours, such as `/etc/profile` for a login shell. A login shell's `~/.bash_profile` usually sources `~/.bashrc`; if your aliases are in `~/.bashrc` and commands on macOS or Git Bash don't see them, make `~/.bash_profile` source it.

PowerShell profiles run under your own execution policy, as in your terminal: a profile that your policy blocks there doesn't run for Atomic either, and the first command says so (see [Your PowerShell profile doesn't load](#your-powershell-profile-doesnt-load)).

### zsh definitions in bash commands

Commands run in bash by default. When your login shell is zsh, Atomic carries your zsh definitions over:

- **Aliases:** zsh aliases become bash aliases. zsh's `nocorrect`, `noglob`, and `-` are dropped, so `alias cp='nocorrect cp'` runs `cp`. bash still expands patterns in the arguments of a `noglob` alias, which only matters when a pattern matches files. An alias for a command only zsh has, such as `whence` or `print`, runs through zsh. If you turned off zsh's `ALIASES` option, bash gets no aliases either.
- **Functions:** each zsh function becomes a bash function that starts zsh, loads your definitions there, and runs the function with its arguments. A zsh function runs in its own zsh, so it can't change the command's folder or variables: `mkcd build` makes the folder, but the next command still runs where it was. Completion functions that zsh hasn't loaded yet are left out.
- **Names bash keeps:** a zsh function named after one of bash's builtins or keywords, such as a `cd` wrapper, isn't carried over, and neither is an alias with such a name that leads to a zsh function, such as `alias cd=z`. bash's own `cd` runs, so `cd build && rm -rf out` runs in `build`.
- **`NO_UNSET`:** your `setopt NO_UNSET` stays in your terminal, because a variable your `.zshrc` sets without `export` isn't carried: a command that reads one gets an empty value instead of stopping with "parameter not set".
- **Global and suffix aliases:** global aliases (`alias -g`) and suffix aliases (`alias -s`) stay with zsh. When a command fails because of one, the result says which program to run instead.

If you set [`shellPath`](/settings#shell) to zsh, commands run in zsh itself and get every definition, global and suffix aliases included. zsh also reads your `.zshenv` before each of those commands, as it does for every zsh command, so anything `.zshenv` prints appears in each command's output.

## Confirm that your aliases load

To check that commands get your definitions, run a command that lists them:

1. In Atomic, type `!alias` and press `Enter`. The output lists the aliases from your startup files, such as `alias python='python3'`.
2. To check a function, type `!type FUNCTION_NAME` and press `Enter`. The output starts with `FUNCTION_NAME is a function`.

Replace `FUNCTION_NAME` with the name of a function that one of your startup files defines.

On native Windows, `!` runs PowerShell. Type `!Get-Command NAME` instead, where `NAME` is an alias or function from your profile; the output lists it with the type `Alias` or `Function`.

## Turn off loading

To run every command without your startup files, turn off the `loadShellStartupFiles` setting:

1. Open `~/.atomic/agent/settings.json`, or a trusted project's `.atomic/settings.json`, and add the following setting:

   ```json
   {
     "loadShellStartupFiles": false
   }
   ```

2. In Atomic, run `/reload`.
3. Type `!alias` and press `Enter`. Confirm that the output is empty. On native Windows, where `!` runs PowerShell, type `!Get-Command NAME` for a function from your profile instead, and confirm that PowerShell reports it isn't recognized.

With the setting off, Atomic doesn't start your shell to read its startup files, and commands run as a plain non-interactive shell runs them.

### Skip part of a startup file

To keep loading your startup files but skip some lines for Atomic, check `ATOMIC_SESSION_ID`. Atomic sets it while your shell reads its startup files, and your terminal doesn't. The following `~/.bashrc` or `~/.zshrc` lines run only in your terminal:

```bash
if [ -z "$ATOMIC_SESSION_ID" ]; then
  alias rm='rm -i'
  alias ls='eza'
fi
```

In a PowerShell profile, the same check looks like this:

```powershell
if (-not $env:ATOMIC_SESSION_ID) {
  Set-Alias ls eza
}
```

## When a command can't find a name

Aliases and functions apply only where your shell reads a command. They don't apply after `sudo`, `xargs`, `timeout`, `env`, or `nohup`, or in a new shell such as `bash -c`. When a command fails because a name isn't found, and your terminal defines that name, Atomic adds a line to the result that says what the name is. For example, `timeout 5 python script.py` with `alias python=python3` adds this line:

```text
`python` is an alias for `python3` in your interactive shell; aliases expand only at the start of a command the shell reads, not after `sudo`, `xargs` or `timeout`, or in a new shell, so run `python3` there instead.
```

Atomic adds at most three such lines to a command's result. For a function, the line names the function without its body. For a program on your terminal's `PATH`, it gives the program's full path. In PowerShell, the line follows a `The term 'NAME' is not recognized` error.

## Privacy and security

Atomic treats your startup files as yours, the same way your terminal does, and keeps what they produce private:

- **What startup files print:** anything a startup file prints while Atomic reads it is discarded. It never reaches a command's output, the session, or a log. The one file that can still print into commands is `.zshenv` when [`shellPath`](/settings#shell) runs commands in zsh, because zsh reads it before every command.
- **Where the record lives:** Atomic keeps its record of your aliases, functions, and options in files only your account can read, in the session's private temporary folder, and deletes them when the session closes. It reads the variables your startup files export from a private file that it deletes right away, and keeps them in memory only.
- **What commands can see:** your aliases, functions, and exported variables are visible to commands, as in your terminal: `alias`, `type`, and `env` print them, and the model can run those commands. Keep secrets out of startup files, or set them only when `ATOMIC_SESSION_ID` is unset (see [Skip part of a startup file](#skip-part-of-a-startup-file)).
- **What the not-found line shows:** it never prints a function's body or your `PATH`. It shows an alias's value only when the value is one plain command word, such as `python3`; otherwise it tells you to run `alias NAME` to see it.

## Run shell code before every command

The `shellCommandPrefix` setting runs shell code before every model `bash` tool call and every `!` and `!!` command. It runs after your startup files load, so it can change what they define. Use it for setup that isn't in your startup files, such as activating a project's Python virtual environment. The following setting activates `.venv` before each command:

```json
{
  "shellCommandPrefix": "source .venv/bin/activate"
}
```

Each command runs in this order: your startup files' record, then `shellCommandPrefix`, then the [blueprint environment](/guides/resume-on-any-machine#set-the-environment-up-with-a-blueprint) when the session's worktree has one, and then the command.

<Warning>
**Don't set `shellCommandPrefix` on native Windows** unless you turn off one of the two shells, for example by excluding the `bash` tool. On native Windows, Atomic adds `shellCommandPrefix` to both model `bash` tool calls, which run in Bash, and `!` and `!!` commands, which run in PowerShell, while the model `powershell` tool ignores it. Bash and PowerShell syntax don't mix, so a prefix breaks one side. Inside WSL, both run in Bash.
</Warning>

Keep `shellCommandPrefix` silent and error-free. A syntax error or `exit` in it stops every command, and anything it prints appears at the top of every command's output.

## Troubleshooting

Use the following checks when commands don't get your definitions or behave differently than in your terminal.

### A note says commands run without your startup files

When your startup files don't load, commands run without them, and the first command after the failure ends with one note that names the reason, such as:

```text
Note: commands run without the aliases, functions and PATH from your bash startup files because bash took longer than 10 seconds to start. To fix this, see https://docs.bastani.ai/shell-aliases#troubleshooting.
```

The note appears once per session for each shell. Find the reason in the following list:

- **"took longer than 10 seconds to start":** a startup file waits on something, such as a network call, a prompt, or `tmux attach`. Make it faster, or skip it for Atomic with an `ATOMIC_SESSION_ID` check (see [Skip part of a startup file](#skip-part-of-a-startup-file)).
- **"exited while starting":** a startup file runs `exit`, or starts another program with `exec`, such as `exec tmux` or `exec fish`. Skip that line for Atomic with an `ATOMIC_SESSION_ID` check.
- **"Atomic couldn't read what SHELL recorded" or "SHELL couldn't load what SHELL defines", with `bash`, `zsh`, `pwsh`, or `powershell` for each `SHELL`:** a definition doesn't load back in the shell that runs commands. Atomic already retried each definition on its own. Skip the definitions commands don't need with an `ATOMIC_SESSION_ID` check, or [turn off loading](#turn-off-loading).
- **"couldn't be started" or "Atomic couldn't save its private copy":** Atomic couldn't start your shell, or couldn't write to the session's temporary folder. Check that your shell runs from a terminal and that your temporary folder has free space.
- **"they run in sh" (or another shell), "they run through the legacy WSL launcher", or "Atomic couldn't find the shell that runs commands":** the shell that runs commands is one whose startup files Atomic doesn't load, or the `shellPath` setting names a shell that doesn't exist. Point `shellPath` at bash or zsh, or remove it.
- **"this session has closed":** a command ran after its session closed. Start a new session.

To stop the note without fixing the startup file, set `"loadShellStartupFiles": false` (see [Turn off loading](#turn-off-loading)).

### The first command of a session is slow

Your shell starts reading its startup files during the first model turn that runs for a quarter of a second. The first command waits for whatever is left, for at most 10 seconds in all. The session's first PowerShell command, from the model's `powershell` tool or a `!` or `!!` command on native Windows, waits for all of PowerShell's profiles, which are read only then. A `!` command you run before that turn waits for all of it. Tools that set themselves up at shell start, such as version managers, can take seconds. Skip the parts commands don't need with an `ATOMIC_SESSION_ID` check.

### An alias would prompt or behaves differently than you expect

A command can't answer a prompt, so Atomic leaves out aliases that would ask: aliases that add `-i`, `-I`, or `--interactive` to `rm`, `cp`, `mv`, or `ln`, such as RHEL's `alias rm='rm -i'`, however the words are quoted (`r'm' -i` runs `rm -i` too), and aliases that run `read`. The first command of the session ends with one note that lists them:

```text
Note: Atomic skipped these aliases from your bash startup files because they would prompt and commands can't answer: cp='cp -i', mv='mv -i', rm='rm -i'.
```

Every other alias applies to Atomic's commands, as in your terminal. For example, with `alias ls=eza`, `ls` prints `eza`'s format. To run the command itself instead of an alias or function, put `command` in front of it, such as `command ls -la`, or define the alias only for your terminal with an `ATOMIC_SESSION_ID` check.

### Your PowerShell profile doesn't load

Windows PowerShell's default execution policy, `Restricted`, runs no scripts, your profile included. Atomic runs your profile under the same policy as your terminal, so when the policy refuses it, the first command ends with a note that says so. To let your own scripts run:

1. Open PowerShell and run:

   ```powershell
   Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
   ```

2. Open a new PowerShell window and confirm that your profile loads without an error.
3. Start a new Atomic session with `/new`, and run `!Get-Command NAME` with an alias or function from your profile. Replace `NAME` with its name. The output lists it with the type `Alias` or `Function`.

`RemoteSigned` runs scripts you wrote on this computer and refuses unsigned scripts downloaded from the internet. If your organization sets the policy, PowerShell reports that a setting at a more specific scope overrides yours; ask your administrator.

### A name works in your terminal but not in commands

Check the following:

- **The command uses the name where aliases don't apply:** after `sudo`, `xargs`, or `timeout`, or in `bash -c`. Run the alias's value, or the function's full command, there instead.
- **Your definitions live in a file the shell doesn't read:** see [Which startup files Atomic reads](#which-startup-files-atomic-reads).
- **You changed a startup file during the session:** start a new session with `/new`.
- **An extension runs `!` commands for you:** when an extension's [`user_bash`](/extensions/events#user_bash) handler returns its own `operations`, for example to run commands over SSH, those commands don't get your startup files.

## Next steps

Explore related shell configuration guides:

- [Settings: Shell](/settings#shell): configure `shellPath`, `loadShellStartupFiles`, and `shellCommandPrefix`.
- [Run Atomic on Windows](/windows): set up Git Bash and PowerShell on Windows.
