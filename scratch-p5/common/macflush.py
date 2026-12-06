#!/usr/bin/env python3
"""macflush.py ROOT OUT : time the flush steps of a macOS checkpoint against a mounted .sparseimage while a writer runs.
10 interleaved rounds; each call runs in its own child process with a 150 s limit (a stuck call is recorded as a timeout):
sync_volume_np(mount, WAIT) [0x2], sync_volume_np(mount, WAIT|FULLSYNC) [0x3], os.fsync(image fd, read-only),
fcntl(image fd, F_FULLFSYNC=51), and `cp -c image clone`. Every row is appended to OUT as one JSON line when it is done."""
import json, os, shutil, subprocess, sys, threading, time

root, out = sys.argv[1], sys.argv[2]
shutil.rmtree(root, ignore_errors=True); os.makedirs(root)
img = os.path.join(root, "w.sparseimage"); mnt = os.path.join(root, "mnt"); os.makedirs(mnt)
subprocess.run(["hdiutil", "create", "-size", "4g", "-type", "SPARSE", "-fs", "APFS", "-volname", "flushp", os.path.join(root, "w")], check=True, capture_output=True)
subprocess.run(["hdiutil", "attach", img, "-mountpoint", mnt, "-nobrowse"], check=True, capture_output=True)
open(out, "w").close()
stop = threading.Event()
def writer():
    i = 0; blob = os.urandom(1 << 20)
    while not stop.is_set():
        i += 1
        try:
            with open(os.path.join(mnt, f"w-{i % 400}.txt"), "w") as f: f.write(f"w {i} {time.time()}\n")
            if i % 3 == 0:
                with open(os.path.join(mnt, f"big-{i % 50}.bin"), "wb") as f: f.write(blob)
        except OSError:
            pass
        time.sleep(0.02)
t = threading.Thread(target=writer, daemon=True); t.start()
iostat = subprocess.Popen(["bash", "-c", f"iostat -d -w 1 | while read -r l; do echo \"$(date -u +%H:%M:%S) $l\"; done > {out}.iostat"], start_new_session=True)
time.sleep(5)
CALLS = {
    "sync_volume_wait": f"import ctypes,ctypes.util; c=ctypes.CDLL(ctypes.util.find_library('c')); print(c.sync_volume_np({mnt!r}.encode(), 2))",
    "sync_volume_wait_fullsync": f"import ctypes,ctypes.util; c=ctypes.CDLL(ctypes.util.find_library('c')); print(c.sync_volume_np({mnt!r}.encode(), 3))",
    "fsync_image_ro": f"import os; fd=os.open({img!r}, os.O_RDONLY); os.fsync(fd); print(0)",
    "f_fullfsync_image_ro": f"import os,fcntl; fd=os.open({img!r}, os.O_RDONLY); print(fcntl.fcntl(fd, 51))",
}
def timed(code=None, argv=None, limit=150):
    t0 = time.perf_counter()
    try:
        r = subprocess.run(argv or [sys.executable, "-c", code], capture_output=True, text=True, timeout=limit)
        res = (r.stdout + r.stderr).strip()[-120:] or f"rc {r.returncode}"
    except subprocess.TimeoutExpired:
        res = f"TIMEOUT after {limit} s"
    return round((time.perf_counter() - t0) * 1000, 1), res
# Baseline: one child process that does nothing, so the per-call spawn cost can be subtracted.
spawn_ms, _ = timed("print(0)")
with open(out, "a") as f: f.write(json.dumps({"spawn_ms": spawn_ms, "arch": os.uname().machine}) + "\n")
print(f"spawn {spawn_ms} ms", flush=True)
for r in range(1, 11):
    row = {"round": r, "at": time.strftime("%H:%M:%S", time.gmtime())}
    for name, code in CALLS.items():
        row[name], row[name + "_out"] = timed(code)
    clone = os.path.join(root, f"clone-{r}.sparseimage")
    row["cp_c_clone"], row["cp_c_clone_out"] = timed(argv=["cp", "-c", img, clone])
    try: os.remove(clone)
    except OSError: pass
    with open(out, "a") as f: f.write(json.dumps(row) + "\n")
    print(json.dumps(row), flush=True)
    time.sleep(1)
stop.set(); t.join(5)
subprocess.run(["hdiutil", "detach", mnt, "-force"], capture_output=True, timeout=120)
iostat.kill()
print("MACFLUSH_DONE")
