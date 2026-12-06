#!/bin/bash
# macOS fast-path probe (no Atomic needed). Prints one "RESULT key=value" line per measurement.
# 1) Can a mounted .sparseimage be copied at a point in time without detaching (APFS clonefile), how long it takes,
#    and is the copy a clean APFS volume (fsck_apfs -n) while a writer keeps writing?
# 2) Do a clone and its source share physical blocks (F_LOG2PHYS_EXT), so a metadata-only diff could find changed bands?
# 3) What does reading the whole image cost (the content engine's lower bound)?
set -u
W=$(mktemp -d /tmp/fastpath.XXXX); cd "$W"
echo "RESULT os=$(sw_vers -productVersion) arch=$(uname -m) fs=$(diskutil info / | awk -F: '/Type \(Bundle\)/{gsub(/ /,"",$2);print $2}')"
t() { python3 -c 'import time;print(int(time.time()*1000))'; }
hdiutil create -quiet -type SPARSE -fs "Case-sensitive APFS" -volname wt -size 20g img.sparseimage
mkdir -p mnt; hdiutil attach -quiet -nobrowse -mountpoint "$W/mnt" img.sparseimage
DEV=$(hdiutil info | awk -v m="$W/mnt" '$0 ~ m {print $1}' | tail -1)
echo "RESULT attached_dev=$DEV"
# 1 GiB of mixed data: 2000 files of text-like data + 8 x 64 MiB random.
python3 - "$W/mnt" <<'PY'
import os, random, sys
root = sys.argv[1]; rng = random.Random(1)
words = [bytes(rng.choice(b"abcdefghij") for _ in range(6)) for _ in range(500)]
for i in range(2000):
    os.makedirs(f"{root}/src/d{i//100}", exist_ok=True)
    with open(f"{root}/src/d{i//100}/f{i}.txt", "wb") as f: f.write(b" ".join(rng.choices(words, k=40000)))
for j in range(8):
    with open(f"{root}/bin{j}.dat", "wb") as f: f.write(os.urandom(64 << 20))
PY
sync
echo "RESULT image_bytes=$(stat -f %z img.sparseimage) allocated_kb=$(du -k img.sparseimage | cut -f1)"
# 3) content-engine lower bound: read the whole image once (cold-ish).
s=$(t); shasum -a 256 img.sparseimage >/dev/null; e=$(t); echo "RESULT read_whole_image_ms=$((e-s))"
# 1) clone while mounted and idle.
s=$(t); cp -c img.sparseimage idle-clone.sparseimage; rc=$?; e=$(t); echo "RESULT clone_idle_rc=$rc clone_idle_ms=$((e-s))"
# 2) shared-extent check with F_LOG2PHYS_EXT: write 1 MiB into the mounted volume, sync, then compare 1 MiB windows.
dd if=/dev/urandom of="$W/mnt/after-clone.bin" bs=1m count=4 2>/dev/null; sync
python3 - img.sparseimage idle-clone.sparseimage <<'PY'
import ctypes, fcntl, os, struct, sys
F_LOG2PHYS_EXT = 65
def phys(path):
    fd = os.open(path, os.O_RDONLY); size = os.fstat(fd).st_size; out = []
    off = 0; step = 1 << 20
    while off < size:
        buf = struct.pack("=Iqq", 0, step, off)  # l2p_flags, l2p_contigbytes (in: length), l2p_devoffset (in: file offset)
        try:
            res = fcntl.fcntl(fd, F_LOG2PHYS_EXT, buf)
            _, contig, dev = struct.unpack("=Iqq", res); out.append(dev)
        except OSError as e:
            out.append(None)
        off += step
    os.close(fd); return out
a, b = phys(sys.argv[1]), phys(sys.argv[2])
n = min(len(a), len(b)); same = sum(1 for i in range(n) if a[i] is not None and a[i] == b[i]); none = sum(1 for x in a if x is None)
print(f"RESULT log2phys_windows={n} shared={same} differ={n-same} unmapped_src={none}")
PY
# 1) clones under a concurrent writer: 5 clones, each after `sync`, checked with fsck_apfs -n on a read-only attach.
( i=0; while [ -f "$W/keepwriting" ]; do dd if=/dev/urandom of="$W/mnt/w$((i%50)).bin" bs=256k count=8 2>/dev/null; i=$((i+1)); done ) &
touch "$W/keepwriting"; WP=$!
ok=0; bad=0; ms=0
for k in 1 2 3 4 5; do
  sleep 1; sync
  s=$(t); cp -c img.sparseimage "busy-$k.sparseimage"; e=$(t); ms=$((ms + e - s))
  D=$(hdiutil attach -readonly -nomount -noverify -noautofsck "busy-$k.sparseimage" 2>/dev/null | awk '/Apple_APFS/{print $1}' | head -1)
  if [ -n "$D" ]; then
    VOL=$(diskutil apfs list "$D" 2>/dev/null | awk '/APFS Volume Disk/{print $NF}' | head -1)
    if fsck_apfs -n "${VOL:-$D}" > "fsck-$k.log" 2>&1 || fsck_apfs -n "$D" >> "fsck-$k.log" 2>&1; then ok=$((ok+1)); else bad=$((bad+1)); tail -3 "fsck-$k.log" | sed 's/^/FSCK /'; fi
    hdiutil detach -quiet "$D" 2>/dev/null || hdiutil detach -force -quiet "$D"
  else bad=$((bad+1)); echo "FSCK attach of busy-$k failed"; fi
done
rm -f "$W/keepwriting"; wait $WP 2>/dev/null
echo "RESULT busy_clones=5 fsck_clean=$ok fsck_dirty=$bad avg_clone_ms=$((ms/5))"
# Detach cost (what a session-end save pays today) for comparison.
s=$(t); hdiutil detach -quiet "$W/mnt"; rc=$?; e=$(t); echo "RESULT detach_rc=$rc detach_ms=$((e-s))"
s=$(t); hdiutil attach -quiet -nobrowse -mountpoint "$W/mnt" img.sparseimage; e=$(t); echo "RESULT reattach_ms=$((e-s))"
hdiutil detach -quiet "$W/mnt" || hdiutil detach -force -quiet "$W/mnt"
hdiutil help 2>&1 | grep -i -E "shadow|freeze" | head -3 | sed 's/^/HDIUTIL /'
cd /; rm -rf "$W"; echo "RESULT done=1"
