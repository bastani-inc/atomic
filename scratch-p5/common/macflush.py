#!/usr/bin/env python3
"""macflush.py ROOT OUT : time the flush steps of a macOS checkpoint against a mounted .sparseimage while a writer runs.
Each of 20 interleaved rounds times: sync_volume_np(mount, WAIT) [0x2], sync_volume_np(mount, WAIT|FULLSYNC) [0x3],
os.fsync(image fd, read-only), fcntl(image fd, F_FULLFSYNC=51), and `cp -c image clone` (then removes the clone)."""
import ctypes, ctypes.util, fcntl, json, os, random, shutil, subprocess, sys, threading, time

root, out = sys.argv[1], sys.argv[2]
shutil.rmtree(root, ignore_errors=True); os.makedirs(root)
img = os.path.join(root, "w.sparseimage"); mnt = os.path.join(root, "mnt"); os.makedirs(mnt)
subprocess.run(["hdiutil", "create", "-size", "4g", "-type", "SPARSE", "-fs", "APFS", "-volname", "flushp", os.path.join(root, "w")], check=True, capture_output=True)
subprocess.run(["hdiutil", "attach", img, "-mountpoint", mnt, "-nobrowse"], check=True, capture_output=True)
libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
libc.sync_volume_np.argtypes = [ctypes.c_char_p, ctypes.c_int]
stop = False
written = [0]
def writer():
    i = 0; blob = os.urandom(1 << 20)
    while not stop:
        i += 1
        with open(os.path.join(mnt, f"w-{i % 400}.txt"), "w") as f: f.write(f"w {i} {time.time()}\n")
        if i % 3 == 0:
            with open(os.path.join(mnt, f"big-{i % 50}.bin"), "wb") as f: f.write(blob)
            written[0] += len(blob)
        time.sleep(0.02)
t = threading.Thread(target=writer, daemon=True); t.start()
iostat = subprocess.Popen(["bash", "-c", f"iostat -d -w 1 | while read -r l; do echo \"$(date -u +%H:%M:%S) $l\"; done > {out}.iostat"], start_new_session=True)
time.sleep(5)
def ms(fn):
    t0 = time.perf_counter(); r = fn(); return round((time.perf_counter() - t0) * 1000, 1), r
rows = []
fd = os.open(img, os.O_RDONLY)
for r in range(1, 21):
    row = {"round": r, "at": time.strftime("%H:%M:%S", time.gmtime())}
    row["sync_volume_wait"], rc1 = ms(lambda: libc.sync_volume_np(mnt.encode(), 0x2))
    row["sync_volume_wait_fullsync"], rc2 = ms(lambda: libc.sync_volume_np(mnt.encode(), 0x3))
    row["fsync_image_ro"], _ = ms(lambda: os.fsync(fd))
    def full():
        try: return fcntl.fcntl(fd, 51)
        except OSError as e: return f"error {e.errno}"
    row["f_fullfsync_image_ro"], rc3 = ms(full)
    clone = os.path.join(root, f"clone-{r}.sparseimage")
    row["cp_c_clone"], cp = ms(lambda: subprocess.run(["cp", "-c", img, clone], capture_output=True).returncode)
    row["rc"] = {"sync_wait": rc1, "sync_full": rc2, "fullfsync": rc3, "cp": cp}
    try: os.remove(clone)
    except OSError: pass
    rows.append(row); print(json.dumps(row), flush=True)
    time.sleep(1)
stop = True; t.join(); os.close(fd)
subprocess.run(["hdiutil", "detach", mnt, "-force"], capture_output=True)
iostat.kill()
def stats(k):
    v = sorted(x[k] for x in rows); return {"min": v[0], "p50": v[len(v) // 2], "p90": v[int(len(v) * 0.9)], "max": v[-1]}
summary = {k: stats(k) for k in ("sync_volume_wait", "sync_volume_wait_fullsync", "fsync_image_ro", "f_fullfsync_image_ro", "cp_c_clone")}
summary["writer_bytes"] = written[0]
json.dump({"rows": rows, "summary": summary, "uname": os.uname().machine}, open(out, "w"), indent=1)
print("SUMMARY " + json.dumps(summary)); print("MACFLUSH_DONE")
