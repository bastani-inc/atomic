#!/usr/bin/env python3
"""tui7218.py MODE TARGET HOME WT OUT
In-place "Restore files" on macOS (MODE local: tmux) and Windows (MODE ssh: `ssh -tt` rendered with pyte):
/tree and /fork restores, programs holding the worktree, kill part way + reopen, and on Windows a junction swapped
in for a folder while the restore runs (nothing outside the worktree may change).
Prereqs: snapshots on in HOME's settings, branchSummary.skipPrompt, fake model on 127.0.0.1:18996 ("WRITE path text")."""
import base64, json, os, re, shlex, subprocess, sys, time

mode, target, home, wt, out = sys.argv[1:6]
WIN = mode == "ssh"
report = {"mode": mode, "target": target, "worktree": wt, "steps": []}


def step(name, **kw):
    rec = {"step": name, **kw}
    report["steps"].append(rec)
    print(json.dumps(rec)[:3000], flush=True)
    open(out, "w").write(json.dumps(report, indent=1))


if WIN:
    import pexpect, pyte
    d = os.environ["P5_DX_INFRA"] if target.startswith("dx-win") else os.environ["P5_T5_INFRA"]
    key = f"{d}/id_dx" if target.startswith("dx-win") else f"{d}/id_t5"
    user = "dx" if target.startswith("dx-win") else "t5admin"
    ip = json.load(open(f"{d}/vm-{target}.json"))["publicIpAddress"]
    SSH = ["ssh", "-i", key, "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR"]
    CLI = r"C:\p5\npm\node_modules\@bastani\atomic\dist\cli.js"
    ENV = f"$ProgressPreference = 'SilentlyContinue'; $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine'); $env:USERPROFILE='{home}'; $env:HOME='{home}'; "
    OUTSIDE = home + "-outside"
    tags = {}

    def enc(ps):
        return base64.b64encode(ps.encode("utf-16-le")).decode()

    def shell(cmd, timeout=900):
        # The VM's ssh shell is PowerShell and drops double quotes from a plain command line: send it encoded.
        r = subprocess.run(SSH + [f"{user}@{ip}", f"powershell -NoProfile -NonInteractive -EncodedCommand {enc(ENV + cmd)}"], capture_output=True, text=True, timeout=timeout)
        return "\n".join(l for l in (r.stdout + r.stderr).splitlines() if not l.startswith(("#< CLIXML", "<Objs"))).strip()

    def atomic_cmd(args):
        return shell(f"Set-Location '{wt}'; node {CLI} {args} 2>&1 | Out-String")

    def read_file(name):
        return shell(f"Get-Content -Raw '{wt}\\{name}' -ErrorAction SilentlyContinue").strip()

    def count(rel):
        return shell(f"(Get-ChildItem -Force '{wt}\\{rel}' -ErrorAction SilentlyContinue | Measure-Object).Count")

    def bg(marker, ps, cwd=None):
        # A process started from an ssh session doesn't outlive it here, so background programs run as SYSTEM scheduled tasks.
        wd = f" -WorkingDirectory '{cwd}'" if cwd else ""
        return shell(f"New-Item -ItemType Directory -Force C:\\p5\\bg | Out-Null; Set-Content C:\\p5\\bg\\{marker}.ps1 @'\n{ps}\n'@\n"
                     f"$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -ExecutionPolicy Bypass -File C:\\p5\\bg\\{marker}.ps1'{wd}\n"
                     f"Unregister-ScheduledTask -TaskName 'p5bg-{marker}' -Confirm:$false -ErrorAction SilentlyContinue; Register-ScheduledTask -TaskName 'p5bg-{marker}' -Action $a -User SYSTEM -RunLevel Highest -Force | Out-Null; Start-ScheduledTask -TaskName 'p5bg-{marker}'; Start-Sleep 2\n"
                     f"'started {marker}: ' + @(Get-CimInstance Win32_Process | Where-Object {{ $_.CommandLine -and $_.CommandLine.Contains('{marker}.ps1') }}).Count + ' process'")

    def bg_stop(marker):
        return shell(f"Stop-ScheduledTask -TaskName 'p5bg-{marker}' -ErrorAction SilentlyContinue; Get-CimInstance Win32_Process | Where-Object {{ $_.CommandLine -and $_.CommandLine.Contains('{marker}.ps1') }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force }}; Unregister-ScheduledTask -TaskName 'p5bg-{marker}' -Confirm:$false -ErrorAction SilentlyContinue; 'stopped {marker}'")

    def start_watcher():
        return bg("p5watch", f"while ($true) {{ Add-Content '{wt}\\watch.log' (Get-Date -Format o); Start-Sleep -Milliseconds 300 }}", home)

    def stop_watcher():
        return bg_stop("p5watch")

    def make_files(rel, n, size):
        return shell(f"$d = '{wt}\\{rel}'; New-Item -ItemType Directory -Force $d | Out-Null; $b = New-Object byte[] {size}; $r = [Random]::new(); for ($i = 0; $i -lt {n}; $i++) {{ $r.NextBytes($b); [IO.File]::WriteAllBytes(('{{0}}\\f{{1:D5}}.bin' -f $d, $i), $b) }}; 'made'", timeout=1800)

    def remove(rel):
        return shell(f"Remove-Item -Recurse -Force '{wt}\\{rel}' -ErrorAction SilentlyContinue; 'removed'")

    def kill_atomic():
        return shell("Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'atomic\\\\dist\\\\cli\\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; 'killed'")

    class Term:
        def __init__(self, args):
            self.scr = pyte.Screen(200, 50)
            self.st = pyte.Stream(self.scr)
            self.c = pexpect.spawn(" ".join(SSH + ["-tt", f"{user}@{ip}", f'"{ENV} Set-Location \'{wt}\'; node {CLI} {args}; Write-Output TUI_EXIT=$LASTEXITCODE; exit"']), encoding="utf-8", timeout=300, dimensions=(50, 200))

        def pump(self, sec):
            end = time.time() + sec
            while time.time() < end:
                try:
                    self.st.feed(self.c.read_nonblocking(65536, timeout=1))
                except pexpect.TIMEOUT:
                    pass
                except pexpect.EOF:
                    return True
            return False

        def keys(self, s):
            self.c.send(s)

        def screen(self):
            return [l.rstrip() for l in self.scr.display if l.strip()]

        def kill(self):
            kill_atomic()
            self.c.terminate(force=True)
else:
    ENVV = dict(os.environ, HOME=home)
    holders = {}

    def shell(cmd, timeout=900):
        r = subprocess.run(["bash", "-c", cmd], capture_output=True, text=True, timeout=timeout, env=ENVV, cwd=home)
        return (r.stdout + r.stderr).strip()

    def atomic_cmd(args):
        return shell(f"cd {shlex.quote(wt)} && atomic {args} 2>&1")

    def read_file(name):
        try:
            return open(os.path.join(wt, name)).read().strip()
        except Exception as e:
            return f"ERR {e}"

    def count(rel):
        return shell(f"ls -A {shlex.quote(os.path.join(wt, rel))} 2>/dev/null | wc -l").strip()

    def start_watcher():
        subprocess.Popen(["bash", "-c", f"cd {shlex.quote(home)} && while true; do date +%s >> {shlex.quote(os.path.join(wt, 'watch.log'))}; sleep 0.3; done # p5watch"], env=ENVV, start_new_session=True)
        return "watcher started"

    def stop_watcher():
        return shell("pkill -f 'p5watc[h]'; sleep 1; echo watcher stopped, left: $(pgrep -fc 'p5watc[h]')")

    def make_files(rel, n, size):
        return shell(f"cd {shlex.quote(wt)} && python3 -c \"import os; os.makedirs('{rel}', exist_ok=True); [open(f'{rel}/f{{i:05d}}.bin','wb').write(os.urandom({size})) for i in range({n})]\" && echo made", timeout=1800)

    def remove(rel):
        return shell(f"rm -rf {shlex.quote(os.path.join(wt, rel))}; echo removed")

    def kill_atomic():
        subprocess.run(["pkill", "-KILL", "-f", "atomic/dist/cli.js"], capture_output=True)
        subprocess.run(["pkill", "-KILL", "-f", "bin/atomic"], capture_output=True)
        return "killed"

    class Term:
        n = 0

        def __init__(self, args):
            Term.n += 1
            self.s = f"p5t{os.getpid()}{Term.n}"
            subprocess.run(["tmux", "kill-session", "-t", self.s], capture_output=True)
            cmd = f"cd {shlex.quote(wt)} && HOME={shlex.quote(home)} atomic {args}; echo TUI_EXIT=$?; sleep 600"
            subprocess.run(["tmux", "new-session", "-d", "-x", "200", "-y", "50", "-s", self.s, cmd], env=ENVV, check=True)

        def pump(self, sec):
            time.sleep(sec)
            return any("TUI_EXIT=" in l for l in self.screen())

        def keys(self, s):
            m = {"\r": "Enter", "\x1b[B": "Down", "\x1b[A": "Up", "\x1b": "Escape", "\x03": "C-c"}
            if s in m:
                subprocess.run(["tmux", "send-keys", "-t", self.s, m[s]])
            else:
                subprocess.run(["tmux", "send-keys", "-t", self.s, "-l", s])

        def screen(self):
            r = subprocess.run(["tmux", "capture-pane", "-p", "-t", self.s], capture_output=True, text=True)
            return [l.rstrip() for l in r.stdout.split("\n") if l.strip()]

        def kill(self):
            kill_atomic()
            time.sleep(1)
            subprocess.run(["tmux", "kill-session", "-t", self.s], capture_output=True)


def gen():
    t = atomic_cmd(f"snapshots status --worktree '{wt}' --json")
    try:
        return (json.loads(t[t.index("{"):]).get("last") or {}).get("generation")
    except Exception:
        return f"? {t[-160:]}"


def interesting(lines):
    return [l.strip() for l in lines if re.search(r"Restore|restor|version|watch\.log|changed some|program|holds|using|snapshot|Saved|saved|Error|Warning|stopped part|link|junction|kept|couldn", l)][-16:]


def type_line(t, text, wait=2):
    # A navigation can leave the prompt it went to in the editor: clear it first (Ctrl+C clears non-empty input).
    if any(l.strip().startswith("❯ ") and len(l.strip()) > 2 for l in t.screen()):
        t.keys("\x03")
        t.pump(1)
    t.keys(text)
    time.sleep(0.6)
    t.keys("\r")
    t.pump(wait)


SLOW = 2 if WIN else 1


def tree_select(t, cmd, search):
    if any("Session tree" in l for l in t.screen()):
        t.keys("\x1b")
        t.pump(1)
    type_line(t, cmd, 3 * SLOW)
    if not any("Session tree" in l or "⌕" in l for l in t.screen()):
        t.pump(3 * SLOW)
    t.keys(search)
    t.pump(2 * SLOW)
    shown = t.screen()
    t.keys("\r")
    t.pump(4 * SLOW)
    scr = t.screen()
    if not any("Restore the files from this point" in l for l in scr):
        t.pump(4 * SLOW)
        scr = t.screen()
    offered = any("Restore the files from this point" in l for l in scr)
    if not offered and any("Session tree" in l or "No entries match" in l for l in scr):
        t.keys("\x1b")
        t.pump(1)
    return shown, scr, offered


def choose_restore(t, wait=25):
    t.keys("\x1b[B")
    time.sleep(0.8)
    t.keys("\r")
    t.pump(wait)
    return t.screen()


def leave(t):
    # Escape closes a menu or the tree; it never asks to exit the way Ctrl+C does.
    t.keys("\x1b")
    t.pump(1 * SLOW)
    t.keys("\x1b")
    t.pump(1 * SLOW)


def restore_to(t, label, search, expect, wait=25):
    shown, scr, offered = tree_select(t, "/tree", search)
    rec = {"offered": offered}
    if offered:
        scr = choose_restore(t, wait)
        rec.update(appjs=read_file("app.js"), gen=gen(), messages=interesting(scr), screen=scr[-14:])
    else:
        rec.update(screen=scr[-12:])
    step(f"{label} (expect {expect})", **rec)
    leave(t)
    return rec


# Versions 1 and 2 through print-mode runs (each saves when it ends).
r1 = atomic_cmd('-p "WRITE app.js v1"')
step("print run v1", gen=gen(), appjs=read_file("app.js"), out=r1[-300:])
r2 = atomic_cmd('--continue -p "WRITE app.js v2"')
step("print run v2", gen=gen(), appjs=read_file("app.js"), out=r2[-300:])
step("watcher", result=start_watcher() if os.environ.get("P5_WATCHER", "1") == "1" else "skipped (P5_WATCHER=0)")

t = Term("--continue")
t.pump(25)
step("#7164 session_start resume on open (extension writes devserver.marker)", marker=read_file("devserver.marker"), notified=any("Started the dev server again" in l for l in t.screen()), screen=t.screen()[-6:])
restore_to(t, "/tree v2 prompt → Restore files", "write app.js v2", "app.js v1, watch.log named")
restore_to(t, "/tree last answer → Restore files", "done 2", "app.js v2")

# Programs holding the worktree.
if WIN:
    step("holder A: PowerShell whose current folder is the worktree", result=bg("p5holdcwd", "Start-Sleep 900", wt))
    time.sleep(2)
    restore_to(t, "holder A: /tree v2 prompt → Restore files", "write app.js v2", "refused naming powershell, or restored")
    step("holder A stopped", result=bg_stop("p5holdcwd"))
    restore_to(t, "reset: /tree last answer → Restore files", "done 2", "app.js v2")
    step("holder B: PowerShell holding app.js open without delete sharing", result=bg("p5holdlock", f"$f = [IO.File]::Open('{wt}\\app.js', 'Open', 'Read', 'Read'); Start-Sleep 900"))
    time.sleep(3)
    restore_to(t, "holder B: /tree v2 prompt → Restore files", "write app.js v2", "app.js kept (v2) and listed, or refused naming powershell")
    step("holder B stopped", result=bg_stop("p5holdlock"))
    restore_to(t, "holder B stopped: /tree v2 prompt → Restore files", "write app.js v2", "app.js v1")
    restore_to(t, "reset: /tree last answer → Restore files", "done 2", "app.js v2")
    shell(f"Set-Content '{wt}\\notes.txt' 'notes'")
    step("holder C: Notepad opened on notes.txt", result=shell(f"Start-Process notepad.exe '{wt}\\notes.txt'; Start-Sleep 3; (Get-Process notepad -ErrorAction SilentlyContinue | Select-Object -First 3 | ForEach-Object {{ \"$($_.Id) $($_.Path)\" }}) -join '; '"))
    restore_to(t, "holder C: /tree v2 prompt → Restore files", "write app.js v2", "app.js v1 (Notepad keeps no handle) or notes.txt listed")
    step("holder C stopped", result=shell("Get-Process notepad -ErrorAction SilentlyContinue | Stop-Process -Force; 'stopped'"))
    restore_to(t, "reset: /tree last answer → Restore files", "done 2", "app.js v2")
else:
    holder = subprocess.Popen(["sleep", "600"], cwd=wt)
    step("holder: `sleep 600` whose current folder is the worktree", pid=holder.pid)
    restore_to(t, "holder: /tree v2 prompt → Restore files", "write app.js v2", "refused naming sleep, files unchanged (v2)", 20)
    holder.kill()
    restore_to(t, "holder stopped: /tree v2 prompt → Restore files", "write app.js v2", "app.js v1")
    restore_to(t, "reset: /tree last answer → Restore files", "done 2", "app.js v2")

shown, scr, offered = tree_select(t, "/fork", "write app.js v2")
step("/fork from the v2 prompt", offered=offered, screen=scr[-12:])
if offered:
    scr = choose_restore(t)
    step("fork Restore files (expect app.js v1 in the new session)", appjs=read_file("app.js"), gen=gen(), messages=interesting(scr))
t.kill()
step("watcher", result=stop_watcher() if os.environ.get("P5_WATCHER", "1") == "1" else "skipped", watchlog=len(read_file("watch.log").splitlines()))

# Kill part way through a big restore, reopen, restore again.
step("make generated/ (16000 x 64 KiB)", result=make_files("generated", 16000, 65536))
r3 = atomic_cmd('--continue -p "WRITE app.js v3"')
step("print run v3 (+16000 files in generated/)", gen=gen(), appjs=read_file("app.js"), generated=count("generated"))
remove("generated")
r4 = atomic_cmd('--continue -p "WRITE app.js v4"')
step("print run v4 (generated/ removed)", gen=gen(), appjs=read_file("app.js"), generated=count("generated"))
t = Term("--continue")
t.pump(25)
shown, scr, offered = tree_select(t, "/tree", "write app.js v4")
step("/tree to the v4 prompt (files of v3)", offered=offered, screen=scr[-10:])
if offered:
    t.keys("\x1b[B")
    time.sleep(0.8)
    t.keys("\r")
    time.sleep(float(os.environ.get("P5_KILL_AFTER", "3")))
    t.kill()
    time.sleep(3)
    step("killed part way", appjs=read_file("app.js"), generated=count("generated"), gen=gen())
t = Term("--continue")
t.pump(30)
step("reopen notice (expect a read-only copy detached if the kill hit after the attach)", messages=interesting(t.screen()), screen=t.screen()[-12:])
step("snapshots status in the worktree after reopen", out=atomic_cmd("snapshots status")[-1500:])
shown, scr, offered = tree_select(t, "/tree", "write app.js v4")
step("/tree to the v4 prompt again", offered=offered, screen=scr[-10:])
if offered:
    scr = choose_restore(t, int(os.environ.get("P5_FINAL_WAIT", "90")))
    step("Restore files after reopen (expect app.js v3 + 16000 in generated/)", appjs=read_file("app.js"), generated=count("generated"), gen=gen(), messages=interesting(scr))
t.kill()

if WIN:
    # A junction to a folder outside the worktree swapped in for jx\ while the restore runs.
    shell(f"$o = '{OUTSIDE}'; Remove-Item -Recurse -Force $o -ErrorAction SilentlyContinue; New-Item -ItemType Directory -Force $o | Out-Null; 0..299 | ForEach-Object {{ Set-Content ('{{0}}\\f{{1:D3}}.txt' -f $o, $_) \"OUTSIDE $_\" }}")
    manifest = f"(Get-ChildItem -Recurse -Force '{OUTSIDE}' | ForEach-Object {{ $_.FullName + ' ' + $(if ($_.PSIsContainer) {{ 'dir' }} else {{ (Get-FileHash $_.FullName).Hash }}) }}) -join \"`n\""
    before = shell(manifest)
    shell(f"$d = '{wt}\\jx'; New-Item -ItemType Directory -Force $d | Out-Null; 0..299 | ForEach-Object {{ Set-Content ('{{0}}\\f{{1:D3}}.txt' -f $d, $_) \"A $_\" }}")
    atomic_cmd('--continue -p "WRITE app.js v5"')
    step("print run v5 (jx\\ = 300 files 'A')", gen=gen(), jx=read_file("jx\\f007.txt"))
    shell(f"0..299 | ForEach-Object {{ Set-Content ('{wt}\\jx\\f{{0:D3}}.txt' -f $_) \"B $_\" }}")
    atomic_cmd('--continue -p "WRITE app.js v6"')
    step("print run v6 (jx\\ = 'B')", gen=gen(), jx=read_file("jx\\f007.txt"))
    t = Term("--continue")
    t.pump(25)
    shown, scr, offered = tree_select(t, "/tree", "write app.js v6")
    step("/tree to the v6 prompt (files of v5)", offered=offered, screen=scr[-10:])
    if offered:
        swap = (f"$w = '{wt}'; $n = 0; $end = (Get-Date).AddSeconds(90); while ((Get-Date) -lt $end) {{ try {{ $i = Get-Item -Force \"$w\\jx\" -ErrorAction Stop; "
                f"if (-not ($i.Attributes -band [IO.FileAttributes]::ReparsePoint)) {{ $n++; Rename-Item -LiteralPath \"$w\\jx\" -NewName \"jx-moved-$n\" -ErrorAction Stop; New-Item -ItemType Junction -Path \"$w\\jx\" -Target '{OUTSIDE}' -ErrorAction Stop | Out-Null; Add-Content C:\\p5\\logs\\jswap.log \"$(Get-Date -Format o) swap $n\" }} }} catch {{ Add-Content C:\\p5\\logs\\jswap.log \"$(Get-Date -Format o) $($_.Exception.Message)\" }}; Start-Sleep -Milliseconds 20 }}")
        shell("Remove-Item C:\\p5\\logs\\jswap.log -ErrorAction SilentlyContinue")
        t.keys("\x1b[B")
        time.sleep(0.8)
        t.keys("\r")
        bg("p5jswap", swap)
        t.pump(60)
        scr = t.screen()
        bg_stop("p5jswap")
        after = shell(manifest)
        jx = shell(f"$i = Get-Item -Force '{wt}\\jx' -ErrorAction SilentlyContinue; if ($i) {{ \"$($i.Attributes) target=$($i.Target)\" }} else {{ 'missing' }}")
        moved = shell(f"(Get-ChildItem -Force '{wt}' -Filter 'jx-moved-*' | ForEach-Object {{ $_.Name + ':' + (Get-ChildItem -Force $_.FullName -ErrorAction SilentlyContinue | Measure-Object).Count }}) -join ' '")
        swaplog = shell("Get-Content C:\\p5\\logs\\jswap.log -ErrorAction SilentlyContinue | Select-Object -First 12 | Out-String")
        step("junction swap during Restore files", outsideUnchanged=before == after, outsideFiles=before.count("\n") + 1, outsideDiff=[l for l in after.splitlines() if l not in before.splitlines()][:10],
             jx=jx, jxSample=read_file("jx\\f007.txt"), moved=moved, swaps=swaplog[-1500:], appjs=read_file("app.js"), gen=gen(), messages=interesting(scr), screen=scr[-14:])
    t.kill()
print("TUI7218_DONE")
