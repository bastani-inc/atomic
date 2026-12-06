#!/usr/bin/env python3
"""tui7178b.py MODE TARGET HOME WT OUT SCENARIO
Drives /tree and /fork "Restore files" in the Atomic TUI with a rendered screen.
MODE local: tmux session on this machine (Linux, macOS); MODE ssh: `ssh -tt` to a Windows VM rendered with pyte.
SCENARIO linux: offers expected (restore in place, kill part way, reopen); SCENARIO neg: no offer, RPC restore_files
must refuse with os-mismatch, and the printed rollback command must land the version.
Prereqs: snapshots on in HOME's settings, branchSummary.skipPrompt, fake model on 127.0.0.1:18996 ("WRITE path text")."""
import json, os, re, shlex, signal, subprocess, sys, time

mode, target, home, wt, out, scenario = sys.argv[1:7]
report = {"mode": mode, "worktree": wt, "scenario": scenario, "steps": []}


def step(name, **kw):
    rec = {"step": name, **kw}
    report["steps"].append(rec)
    print(json.dumps(rec)[:2500], flush=True)
    open(out, "w").write(json.dumps(report, indent=1))


if mode == "ssh":
    import pexpect, pyte
    d = os.environ["P5_DX_INFRA"] if target.startswith("dx-win") else os.environ["P5_T5_INFRA"]
    key = f"{d}/id_dx" if target.startswith("dx-win") else f"{d}/id_t5"
    user = "dx" if target.startswith("dx-win") else "t5admin"
    ip = json.load(open(f"{d}/vm-{target}.json"))["publicIpAddress"]
    SSH = ["ssh", "-i", key, "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR"]
    CLI = r"C:\p5\npm\node_modules\@bastani\atomic\dist\cli.js"
    ENV = f"$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine'); $env:USERPROFILE='{home}'; $env:HOME='{home}'; "

    def shell(cmd, timeout=600):
        r = subprocess.run(SSH + [f"{user}@{ip}", ENV + cmd], capture_output=True, text=True, timeout=timeout)
        return (r.stdout + r.stderr).strip()

    def atomic_cmd(args):
        return shell(f"Set-Location '{wt}'; node {CLI} {args} 2>&1 | Out-String")

    def read_file(name):
        return shell(f"Get-Content -Raw '{wt}\\{name}' -ErrorAction SilentlyContinue").strip()

    def start_watcher():
        return shell(f"Start-Process powershell -WindowStyle Hidden -WorkingDirectory '{wt}' -ArgumentList '-NoProfile','-Command','while ($true) {{ Add-Content watch.log (Get-Date -Format o); Start-Sleep -Milliseconds 300 }}'; 'watcher started'")

    def stop_watcher():
        return shell("Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -match 'watch.log' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; 'watcher stopped'")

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
            self.c.terminate(force=True)
else:
    ENVV = dict(os.environ, HOME=home)

    def shell(cmd, timeout=600):
        r = subprocess.run(["bash", "-c", cmd], capture_output=True, text=True, timeout=timeout, env=ENVV, cwd=home)
        return (r.stdout + r.stderr).strip()

    def atomic_cmd(args):
        return shell(f"cd {shlex.quote(wt)} && atomic {args} 2>&1")

    def read_file(name):
        try:
            return open(os.path.join(wt, name)).read().strip()
        except Exception as e:
            return f"ERR {e}"

    def start_watcher():
        subprocess.Popen(["bash", "-c", f"cd {shlex.quote(home)} && while true; do date +%s.%N >> {shlex.quote(os.path.join(wt, 'watch.log'))}; sleep 0.3; done # p5watch"], env=ENVV, start_new_session=True)
        return "watcher started"

    def stop_watcher():
        return shell("pkill -f 'p5watc[h]'; sleep 1; echo watcher stopped, left: $(pgrep -fc 'p5watc[h]')")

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
            subprocess.run(["pkill", "-KILL", "-f", "atomic/dist/cli.js"], capture_output=True)
            subprocess.run(["pkill", "-KILL", "-f", "bin/atomic"], capture_output=True)
            time.sleep(1)
            subprocess.run(["tmux", "kill-session", "-t", self.s], capture_output=True)


def gen():
    t = atomic_cmd(f"snapshots status --worktree {wt!r} --json" if mode == "local" else f"snapshots status --worktree '{wt}' --json")
    try:
        return (json.loads(t[t.index("{"):]).get("last") or {}).get("generation")
    except Exception:
        return f"? {t[-160:]}"


def interesting(lines):
    return [l.strip() for l in lines if re.search(r"Restore|restor|version|watch\.log|changed some|program|snapshot|Saved|saved|Error|Warning|stopped part", l)][-14:]


def type_line(t, text, wait=2):
    t.keys(text)
    time.sleep(0.6)
    t.keys("\r")
    t.pump(wait)


def tree_select(t, cmd, search):
    if any("Session tree" in l for l in t.screen()):
        t.keys("\x1b")
        t.pump(1)
    type_line(t, cmd, 3)
    t.keys(search)
    t.pump(2)
    shown = t.screen()
    t.keys("\r")
    t.pump(4)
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


# Versions 1 and 2 through print-mode runs (each saves when it ends).
r1 = atomic_cmd('-p "WRITE app.js v1"')
step("print run v1", gen=gen(), appjs=read_file("app.js"), out=r1[-300:])
r2 = atomic_cmd('--continue -p "WRITE app.js v2"')
step("print run v2", gen=gen(), appjs=read_file("app.js"), out=r2[-300:])
step("watcher", result=start_watcher())

t = Term("--continue")
t.pump(20)
step("#7164 session_start resume on open (extension writes devserver.marker)", marker=read_file("devserver.marker"), notified=any("Started the dev server again" in l for l in t.screen()), screen=t.screen()[-6:])
shown, scr, offered = tree_select(t, "/tree", "write app.js v2")
step("/tree select the v2 prompt", offered=offered, filtered=shown[-12:], screen=scr[-16:])
if scenario == "linux":
    if offered:
        scr = choose_restore(t)
        step("Restore files (expect app.js v1, watch.log named)", appjs=read_file("app.js"), gen=gen(), messages=interesting(scr), screen=scr[-14:])
    t.keys("\x03")
    t.pump(2)
    shown, scr, offered = tree_select(t, "/tree", "done 2")
    step("/tree back to the last answer", offered=offered, screen=scr[-14:])
    if offered:
        scr = choose_restore(t)
        step("Restore files (expect app.js v2)", appjs=read_file("app.js"), gen=gen(), messages=interesting(scr))
    t.keys("\x03")
    t.pump(2)
    if os.environ.get("P5_HOLDER", "1") == "1":
        holder = subprocess.Popen(["sleep", "600"], cwd=wt)
        shown, scr, offered = tree_select(t, "/tree", "write app.js v2")
        step("holder: /tree v2 prompt with `sleep 600` inside", offered=offered, screen=scr[-8:])
        if offered:
            scr = choose_restore(t, 20)
            step("holder: Restore files (expect a refusal naming sleep)", appjs=read_file("app.js"), gen=gen(), messages=interesting(scr))
        holder.kill()
        t.keys("\x03")
        t.pump(2)
        shown, scr, offered = tree_select(t, "/tree", "write app.js v2")
        step("holder stopped: /tree v2 prompt again", offered=offered, screen=scr[-8:])
        if offered:
            scr = choose_restore(t)
            step("holder stopped: Restore files (expect app.js v1)", appjs=read_file("app.js"), gen=gen(), messages=interesting(scr))
        t.keys("\x03")
        t.pump(2)
    shown, scr, offered = tree_select(t, "/fork", "write app.js v2")
    step("/fork from the v2 prompt", offered=offered, filtered=shown[-12:], screen=scr[-14:])
    if offered:
        scr = choose_restore(t)
        step("fork Restore files (expect app.js v1 in the new session)", appjs=read_file("app.js"), gen=gen(), messages=interesting(scr))
    t.kill()
    step("watcher", result=stop_watcher(), watchlog_lines=read_file("watch.log").count("\n"))
    # Kill part way through a big restore, reopen, restore again.
    shell(f"cd {shlex.quote(wt)} && python3 -c \"import os; os.makedirs('generated', exist_ok=True); [open(f'generated/f{{i:05d}}.bin','wb').write(os.urandom(65536)) for i in range(16000)]\"", timeout=900)
    r3 = atomic_cmd('--continue -p "WRITE app.js v3"')
    step("print run v3 (+16000 files in generated/)", gen=gen(), appjs=read_file("app.js"), generated=shell(f"ls {shlex.quote(wt)}/generated | wc -l"))
    shell(f"rm -rf {shlex.quote(wt)}/generated")
    r4 = atomic_cmd('--continue -p "WRITE app.js v4"')
    step("print run v4 (generated/ removed)", gen=gen(), appjs=read_file("app.js"), generated=shell(f"ls {shlex.quote(wt)}/generated 2>/dev/null | wc -l"))
    t = Term("--continue")
    t.pump(20)
    shown, scr, offered = tree_select(t, "/tree", "write app.js v4")
    step("/tree to the v4 prompt (files of v3)", offered=offered, screen=scr[-10:])
    if offered:
        t.keys("\x1b[B"); time.sleep(0.8); t.keys("\r")
        time.sleep(float(os.environ.get("P5_KILL_AFTER", "3")))
        t.kill()
        time.sleep(3)
        step("killed part way", appjs=read_file("app.js"), generated=shell(f"ls {shlex.quote(wt)}/generated 2>/dev/null | wc -l"), gen=gen())
    t = Term("--continue")
    t.pump(25)
    step("reopen notice", messages=interesting(t.screen()), screen=t.screen()[-12:])
    shown, scr, offered = tree_select(t, "/tree", "write app.js v4")
    step("/tree to the v4 prompt again", offered=offered, screen=scr[-10:])
    if offered:
        scr = choose_restore(t, 60)
        step("Restore files after reopen (expect app.js v3 + generated/)", appjs=read_file("app.js"), generated=shell(f"ls {shlex.quote(wt)}/generated 2>/dev/null | wc -l"), gen=gen(), messages=interesting(scr))
    t.kill()
else:
    t.keys("\x03")
    t.pump(2)
    shown, scr, offered = tree_select(t, "/fork", "write app.js v2")
    step("/fork from the v2 prompt (no offer expected)", offered=offered, screen=scr[-14:])
    t.kill()
    step("watcher", result=stop_watcher())
    g0, a0 = gen(), read_file("app.js")
    req = json.dumps({"id": "rf", "type": "restore_files", "generation": 1})
    if mode == "ssh":
        raw = shell(f"Set-Location '{wt}'; '{req}' | node {CLI} --continue --mode rpc 2>&1 | Out-String")
    else:
        raw = shell(f"cd {shlex.quote(wt)} && printf '%s\\n' {shlex.quote(req)} | atomic --continue --mode rpc 2>&1")
    resp = next((json.loads(l) for l in raw.splitlines() if l.strip().startswith("{") and '"rf"' in l), {"raw": raw[-800:]})
    step("RPC restore_files generation 1", success=resp.get("success"), error=resp.get("error"), errorDetails=resp.get("errorDetails"), genBefore=g0, genAfter=gen(), appjsBefore=a0, appjsAfter=read_file("app.js"))
    m = re.search(r"`((?:cd |Set-Location)[^`]*rollback[^`]*)`", resp.get("error") or "")
    if m:
        cmd = m.group(1)
        if mode == "ssh":
            o = shell(cmd.replace("atomic snapshots", f"node {CLI} snapshots"))
        else:
            o = shell(cmd)
        step("ran the printed rollback command", command=cmd, output=o[-400:], gen=gen(), appjs=read_file("app.js"))
print("TUI7178B_DONE")
