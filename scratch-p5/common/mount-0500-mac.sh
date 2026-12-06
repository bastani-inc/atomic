#!/usr/bin/env bash
# mount-0500-mac.sh : can a user attach a disk image at a folder whose mode is 0500, and what does the bare folder allow after detach?
set -u
R=$HOME/p5mp; rm -rf $R; mkdir -p $R; cd $R
id -un; sw_vers -productVersion; uname -m
hdiutil create -size 200m -type SPARSE -fs APFS -volname p5mp img >/dev/null && echo "created img.sparseimage"
mkdir W; chmod 0500 W; echo "W before attach: $(stat -f '%Sp %Su' W)"
for opts in "-nobrowse" "-nobrowse -owners on"; do
  hdiutil attach img.sparseimage -mountpoint $R/W $opts > attach.txt 2>&1; rc=$?
  echo "[$opts] attach rc=$rc $(tail -n 1 attach.txt)"
  echo "[$opts] mounted: $(mount | grep -c " on $R/W ") W while mounted: $(stat -f '%Sp %Su' W)"
  echo hi > W/inside.txt 2>/dev/null && echo "[$opts] write inside: ok" || echo "[$opts] write inside: FAILED"
  hdiutil detach $R/W > d.txt 2>&1; echo "[$opts] detach rc=$? $(tail -n 1 d.txt)"
  echo "[$opts] W after detach: $(stat -f '%Sp %Su' W)"
  echo x > W/bare.txt 2>/dev/null && { echo "[$opts] write into the bare 0500 W: ALLOWED"; rm -f W/bare.txt; } || echo "[$opts] write into the bare 0500 W: refused"
done
echo "as root (sudo) into the bare 0500 W: $(sudo sh -c "echo x > $R/W/root.txt" 2>&1 && echo ALLOWED || echo refused)"; sudo rm -f $R/W/root.txt
echo MP0500_DONE
