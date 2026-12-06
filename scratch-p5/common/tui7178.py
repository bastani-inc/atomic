#!/usr/bin/env python3
"""tui7178.py MODE TARGET HOME WT OUT : drive "/tree … Restore files" and "/fork … Restore files" in the Atomic TUI.
MODE local: TARGET unused, runs `bash -c 'cd WT && atomic …'` here (Linux/macOS, shell stays inside the worktree).
MODE ssh: TARGET = Windows VM name; runs `ssh -tt … powershell: Set-Location WT; atomic …`.
Prereqs: snapshots on with storage in HOME's settings; fake model on 127.0.0.1:18996 (fakeai.mjs: "WRITE path text").
Writes a JSON report to OUT and prints the screen tail of every step."""
import json, os, re, subprocess, sys, time
import pexpect

mode, target, home, wt, out = sys.argv[1:6]
scenario = sys.argv[6] if len(sys.argv) > 6 else "linux"
report = {"mode": mode, "worktree": wt, "steps": []}
ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[=>()][0-9A-Za-z]?|\r")

if mode == "ssh":
    d = os.environ["P5_DX_INFRA"] if target.startswith("dx-win") else os.environ["P5_T5_INFRA"]
    key = f"{d}/id_dx" if target.startswith("dx-win") else f"{d}/id_t5"
    user = "dx" if target.startswith("dx-win") else "t5admin"
    ip = json.load(open(f"{d}/vm-{target}.json"))["publicIpAddress"]
    SSH = ["ssh", "-i", key, "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR"]
    CLI = r"C:\p5\npm\node_modules\@bastani\atomic\dist\cli.js"
    ENV = f"$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine'); $env:USERPROFILE='{home}'; $env:HOME='{home}'; $env:NO_COLOR='1'; "

    def shell(cmd):
        r = subprocess.run(SSH + [f"{user}@{ip}", ENV + cmd], capture_output=True, text=True, timeout=300)
        return (r.stdout + r.stderr).strip()

    def spawn(args):
        return pexpect.spawn(" ".join(SSH + ["-tt", f"{user}@{ip}", f'"{ENV} Set-Location \'{wt}\'; node {CLI} {args}; Write-Output TUI_EXIT=$LASTEXITCODE; exit"']), encoding="utf-8", timeout=300, dimensions=(50, 200))

    def read_file(name):
        return shell(f"Get-Content -Raw '{wt}\\{name}' -ErrorAction SilentlyContinue").strip()

    def gen():
        t = shell(f"node {CLI} snapshots status --worktree '{wt}' --json")
        try:
            return (json.loads(t[t.index("{"):]).get("last") or {}).get("generation")
        except Exception:
            return f"? {t[-200:]}"

    def start_watcher():
        # A background PowerShell that appends to watch.log every 300 ms, started inside the worktree.
        return shell(f"Start-Process powershell -WindowStyle Hidden -WorkingDirectory '{wt}' -ArgumentList '-NoProfile','-Command','while ($true) {{ Add-Content watch.log (Get-Date -Format o); Start-Sleep -Milliseconds 300 }}'; 'watcher started'")

    def stop_watcher():
        return shell("Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -match 'watch.log' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; 'watcher stopped'")
else:
    ENVV = dict(os.environ, HOME=home, NO_COLOR="1")

    def shell(cmd):
        r = subprocess.run(["bash", "-c", cmd], capture_output=True, text=True, timeout=300, env=ENVV, cwd=home)
        return (r.stdout + r.stderr).strip()

    def spawn(args):
        return pexpect.spawn("bash", ["-c", f"cd '{wt}' && atomic {args}; echo TUI_EXIT=$?"], encoding="utf-8", timeout=300, dimensions=(50, 200), env=ENVV)

    def read_file(name):
        try:
            return open(os.path.join(wt, name)).read().strip()
        except Exception as e:
            return f"ERR {e}"

    def gen():
        t = shell(f"atomic snapshots status --worktree '{wt}' --json")
        try:
            return (json.loads(t[t.index("{"):]).get("last") or {}).get("generation")
        except Exception:
            return f"? {t[-200:]}"

    def start_watcher():
        subprocess.Popen(["bash", "-c", f"cd '{wt}' && while true; do date +%s.%N >> watch.log; sleep 0.3; done"], env=ENVV, start_new_session=True)
        return "watcher started"

    def stop_watcher():
        return shell("pkill -f 'date +%s.%N >> watch.log' ; echo watcher stopped")


buf = []


def rpc_restore_files(generation):
    """Opens the latest session over RPC in the worktree and asks restore_files; returns the response line."""
    req = json.dumps({"id": "rf", "type": "restore_files", "generation": generation})
    if mode == "ssh":
        cmd = f"Set-Location '{wt}'; $r = '{req}' | node {CLI} --continue --mode rpc 2>&1 | Out-String; $r"
        t = shell(cmd)
    else:
        t = shell(f"cd '{wt}' && printf '%s\\n' '{req}' | atomic --continue --mode rpc 2>&1")
    for line in t.splitlines():
        if '"id":"rf"' in line.replace(" ", ""):
            return line.strip()[:2000]
    return ("NO RESPONSE: " + t[-1500:])


def run_printed(cmd):
    if mode == "ssh":
        return shell(cmd)[-1500:]
    return shell(cmd)[-1500:]


def pump(child, seconds):
    end = time.time() + seconds
    while time.time() < end:
        try:
            buf.append(child.read_nonblocking(65536, timeout=1))
        except pexpect.TIMEOUT:
            pass
        except pexpect.EOF:
            return True
    return False


def screen(n=40):
    plain = ANSI.sub("", "".join(buf))
    lines = [l.rstrip() for l in plain.split("\n") if l.strip()]
    return lines[-n:]


def send(child, text, enter=True, wait=1.0):
    child.send(text)
    time.sleep(0.5)
    if enter:
        child.send("\r")
    time.sleep(wait)


def step(name, **kw):
    rec = {"step": name, **kw}
    report["steps"].append(rec)
    print(json.dumps(rec)[:1500], flush=True)


def session(args, actions, settle=20):
    buf.clear()
    c = spawn(args)
    pump(c, settle)
    for a in actions:
        a(c)
    send(c, "/quit")
    eof = pump(c, 150)
    s = screen(60)
    return c, eof, s


def prompt_write(path, text):
    return lambda c: (send(c, f"WRITE {path} {text}"), pump(c, 25))


def snap_lines(lines):
    return [l for l in lines if re.search(r"snapshot|Restored|restore|version|watch\.log|changed some|program", l, re.I)][-12:]


# 1-2: two prompts in two sessions, each /quit saves a version.
_, eof, s = session("", [prompt_write("app.js", "v1")])
step("session1 v1 + /quit", exited=eof, gen=gen(), appjs=read_file("app.js"), lines=snap_lines(s))
_, eof, s = session("--continue", [prompt_write("app.js", "v2")])
step("session2 v2 + /quit", exited=eof, gen=gen(), appjs=read_file("app.js"), lines=snap_lines(s))


if scenario == "neg":
    def tree_no_offer(search):
        def act(c):
            send(c, "/tree", wait=3); pump(c, 3)
            send(c, search, enter=False, wait=2); pump(c, 2)
            send(c, "", enter=True, wait=3); pump(c, 6)
            scr = screen(30)
            step(f"after selecting '{search}' (no offer expected)", offered=any("Restore the files from this point" in l for l in scr), screen=scr[-15:])
            c.send("\x1b"); time.sleep(1)
        return act
    _, eof, s = session("--continue", [tree_no_offer("WRITE app.js v2")], settle=20)
    step("tree → v2 prompt (no offer expected)", exited=eof, gen=gen(), appjs=read_file("app.js"), lines=snap_lines(s))
    def fork_no_offer(c):
        send(c, "/fork", wait=3); pump(c, 3)
        send(c, "WRITE app.js v2", enter=False, wait=2)
        send(c, "", enter=True, wait=3); pump(c, 6)
        scr = screen(30)
        step("after fork selection (no offer expected)", offered=any("Restore the files from this point" in l for l in scr), screen=scr[-15:])
    _, eof, s = session("--continue", [fork_no_offer], settle=20)
    step("fork → v2 prompt (no offer expected)", exited=eof, gen=gen(), appjs=read_file("app.js"), lines=snap_lines(s))
    g0 = gen(); a0 = read_file("app.js")
    resp = rpc_restore_files(1)
    step("rpc restore_files generation 1", response=resp, genBefore=g0, genAfter=gen(), appjsBefore=a0, appjsAfter=read_file("app.js"))
    m = re.search(r"`((?:cd |Set-Location)[^`]*rollback[^`]*)`", resp)
    if m:
        out_ = run_printed(m.group(1))
        step("ran the printed rollback command", command=m.group(1), output=out_, gen=gen(), appjs=read_file("app.js"))
    else:
        step("no rollback command in the message", response=resp[:500])
    open(out, "w").write(json.dumps(report, indent=1))
    print("TUI7178_DONE")
    sys.exit(0)

# 3: watcher + shell inside, then /tree to the v2 prompt and Restore files.
step("watcher", result=start_watcher())


def tree_restore(search, choose_restore=True):
    def act(c):
        send(c, "/tree", wait=3)
        pump(c, 3)
        send(c, search, enter=False, wait=2)
        pump(c, 2)
        step(f"tree after typing '{search}'", screen=screen(25))
        send(c, "", enter=True, wait=3)
        pump(c, 5)
        step(f"after selecting '{search}'", screen=screen(20))
        if choose_restore:
            c.send("\x1b[B")  # Down: from "Keep current files" to "Restore files (…)"
            time.sleep(1)
            send(c, "", enter=True, wait=5)
            pump(c, 25)
        step(f"after restore choice for '{search}'", screen=screen(25))
    return act


_, eof, s = session("--continue", [tree_restore("WRITE app.js v2")], settle=20)
step("tree → v2 prompt → Restore files", exited=eof, gen=gen(), appjs=read_file("app.js"), lines=snap_lines(s))

_, eof, s = session("--continue", [tree_restore("done 2")], settle=20)
step("tree → last answer → Restore files", exited=eof, gen=gen(), appjs=read_file("app.js"), lines=snap_lines(s))


def fork_restore(c):
    send(c, "/fork", wait=3)
    pump(c, 3)
    step("fork list", screen=screen(25))
    send(c, "WRITE app.js v2", enter=False, wait=2)
    send(c, "", enter=True, wait=3)
    pump(c, 5)
    step("after fork selection", screen=screen(20))
    c.send("\x1b[B")
    time.sleep(1)
    send(c, "", enter=True, wait=5)
    pump(c, 25)
    step("after fork restore choice", screen=screen(25))


_, eof, s = session("--continue", [fork_restore], settle=20)
step("fork → v2 prompt → Restore files", exited=eof, gen=gen(), appjs=read_file("app.js"), lines=snap_lines(s))
step("watcher", result=stop_watcher(), watchlog_tail=read_file("watch.log")[-200:])

if scenario == "linux":
    # Kill the process part way through a big restore, reopen, then restore again.
    shell(f"cd '{wt}' && python3 -c \"import os; os.makedirs('generated', exist_ok=True); [open(f'generated/f{{i:05d}}.bin','wb').write(os.urandom(65536)) for i in range(16000)]\"")
    step("generated/ created", files=shell(f"ls '{wt}/generated' | wc -l"))
    _, eof, s = session("--continue", [prompt_write("app.js", "v3")])
    step("session v3 (+generated) + /quit", exited=eof, gen=gen(), appjs=read_file("app.js"), lines=snap_lines(s))
    shell(f"rm -rf '{wt}/generated'")
    _, eof, s = session("--continue", [prompt_write("app.js", "v4")])
    step("session v4 (generated removed) + /quit", exited=eof, gen=gen(), appjs=read_file("app.js"), generated=shell(f"ls '{wt}/generated' 2>/dev/null | wc -l"))
    buf.clear()
    c = spawn("--continue")
    pump(c, 20)
    send(c, "/tree", wait=3); pump(c, 3)
    send(c, "WRITE app.js v4", enter=False, wait=2)
    send(c, "", enter=True, wait=3); pump(c, 5)
    step("kill: offer screen", screen=screen(12))
    c.send("\x1b[B"); time.sleep(1); c.send("\r")
    time.sleep(float(os.environ.get("P5_KILL_AFTER", "2.5")))
    import signal
    try:
        os.killpg(os.getpgid(c.pid), signal.SIGKILL)
        killed = "killpg"
    except Exception as e:
        killed = f"kill failed {e}"
    time.sleep(3)
    step("killed mid-restore", how=killed, screen=screen(10), gen=gen(), appjs=read_file("app.js"), generated=shell(f"ls '{wt}/generated' 2>/dev/null | wc -l"), mount=shell(f"findmnt -no SOURCE --mountpoint '{wt}'"))
    def reopen_then_restore(c):
        step("reopen screen", screen=screen(20))
        send(c, "/tree", wait=3); pump(c, 3)
        send(c, "WRITE app.js v4", enter=False, wait=2)
        send(c, "", enter=True, wait=3); pump(c, 5)
        scr = screen(20)
        step("offer after reopen", offered=any("Restore the files from this point" in l for l in scr), screen=scr[-10:])
        c.send("\x1b[B"); time.sleep(1); send(c, "", enter=True, wait=5); pump(c, 40)
        step("restore after reopen", screen=screen(15))
    _, eof, s = session("--continue", [reopen_then_restore], settle=25)
    step("after reopen + restore", exited=eof, gen=gen(), appjs=read_file("app.js"), generated=shell(f"ls '{wt}/generated' 2>/dev/null | wc -l"), lines=snap_lines(s))

open(out, "w").write(json.dumps(report, indent=1))
print("TUI7178_DONE")
