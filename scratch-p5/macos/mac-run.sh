#!/usr/bin/env bash
# mac-run.sh HEAD STEP [args] : PRB-P5 macOS cells on a GitHub Actions runner. Results: $P5_OUT (default ./p5-out).
# STEPS: setup PKGDIR | r1 | r2 SURFACES | sw sleep|wake|wake2 | d8 | full | end | newuser
set -u
HEAD=$1; STEP=$2; shift 2
S=$(cd "$(dirname "$0")/../common" && pwd)
OUT=${P5_OUT:-$PWD/p5-out}; mkdir -p "$OUT"
REPO=https://github.com/sindresorhus/slugify.git
B=/tmp/p5; mkdir -p $B
export P5_GLOBAL_ROOT=${P5_GLOBAL_ROOT:-$(npm root -g)}
case $STEP in
setup)
  PKG=$1; arch=$(uname -m); [ "$arch" = arm64 ] && nat=darwin-arm64 || nat=darwin-x64
  ( cd "$PKG" && npm install -g --no-fund --no-audit $(ls *.tgz | grep -v -E 'natives-(linux|win32)' | grep -v -E "natives-darwin" ) ./bastani-atomic-natives-$nat-0.0.0.tgz 2>&1 | tail -n 2 )
  echo "new: $(atomic --version)"
  mkdir -p $B/old && npm install --prefix $B/old --no-fund --no-audit @bastani/atomic@0.10.31 > $B/old-install.log 2>&1; echo "old: $(node $B/old/node_modules/@bastani/atomic/dist/cli.js --version)"
  sw_vers; diskutil info / | grep -E "File System Personality" ;;
r1)
  R=$B/r1; rm -rf $R; mkdir -p $R
  echo "{ \"label\": \"macos-$(uname -m)\", \"root\": \"$R\", \"out\": \"$OUT\", \"port\": 18998, \"oldCli\": \"$B/old/node_modules/@bastani/atomic/dist/cli.js\" }" > $R/cfg.json
  node $S/r1.mjs $R/cfg.json ;;
r2)
  R=$B/r2; rm -rf $R; mkdir -p $R/store
  GOOD="file://$R/store"
  cat > $R/cfg.json <<J
{ "label": "macos-$(uname -m)-$1", "root": "$R", "out": "$OUT", "port": 18999, "turns": 2, "surfaces": [$(echo "$1" | sed 's/[^,][^,]*/"&"/g')],
  "goodStorage": "$GOOD", "goodSettings": { "imageDir": "$R/images", "baseCacheDir": "$R/bases" }, "goodEnv": {}, "baseRepo": "$REPO", "baseRef": "main",
  "block": { "on": ["chmod","000","$R/store"], "off": ["chmod","755","$R/store"] },
  "storageCount": ["sh","-c","find $R/store -type f 2>/dev/null | wc -l"],
  "variants": [
    { "id": "none", "cwd": "plain", "storage": null }, { "id": "none-wt", "cwd": "wt", "storage": null },
    { "id": "invalid-ftp", "cwd": "plain", "storage": "ftp://example.invalid/x" }, { "id": "invalid-garbage", "cwd": "plain", "storage": "not a url" },
    { "id": "invalid-relfile", "cwd": "plain", "storage": "file://relative/dir" }, { "id": "unreach-dns", "cwd": "plain", "storage": "az://nonexistp5zz0/snapshots/p" },
    { "id": "unauth-nocreds", "cwd": "plain", "storage": "az://p5acct0000/snap/p5" },
    { "id": "unauth-perm-wt", "cwd": "wt", "storage": "$GOOD", "block": true }
  ] }
J
  node $S/r2.mjs $R/cfg.json ;;
sw)
  PH=$1; R=$B/sw; [ "$PH" = sleep ] && rm -rf $R; mkdir -p $R
  hm=A; [ "$PH" = wake ] && hm=B
  echo "{ \"label\": \"macos-$(uname -m)\", \"root\": \"$R\", \"out\": \"$OUT\", \"storage\": \"file://$B/swstore\", \"settings\": { \"imageDir\": \"$R/images-$PH\", \"baseCacheDir\": \"$R/bases-$PH\" }, \"env\": {}, \"repo\": \"$REPO\", \"ref\": \"main\", \"home\": \"$R/home-$hm\" }" > $R/cfg-$PH.json
  node $S/sw.mjs $PH $R/cfg-$PH.json ;;
d8)
  R=$B/d8; rm -rf $R; mkdir -p $R
  cat > $R/cfg.json <<J
{ "label": "macos-$(uname -m)", "root": "$R", "out": "$OUT", "storage": "file://$R/store", "settings": { "imageDir": "$R/images", "baseCacheDir": "$R/bases" },
  "settingsB": { "imageDir": "$R/images-B", "baseCacheDir": "$R/bases-B" }, "repo": "$REPO", "ref": "main", "stepSeconds": 45,
  "stepBack": "sudo date -u -f %s {EPOCH} >/dev/null", "restoreClock": "sudo sntp -sS time.apple.com >/dev/null 2>&1 || sudo date -u -f %s \$(( \$(date -u +%s) + {SECONDS} )) >/dev/null" }
J
  node $S/d8.mjs $R/cfg.json ;;
full)
  R=$B/full; rm -rf $R; mkdir -p $R
  for v in small store; do hdiutil detach -force $B/$v >/dev/null 2>&1; rm -f $B/$v.dmg; done
  hdiutil create -quiet -size 6g -fs APFS -volname p5small $B/small.dmg && hdiutil attach -quiet -nobrowse -mountpoint $B/small $B/small.dmg
  hdiutil create -quiet -size 700m -fs APFS -volname p5store $B/store.dmg && hdiutil attach -quiet -nobrowse -mountpoint $B/store $B/store.dmg
  cat > $R/cfg.json <<J
{ "label": "macos-$(uname -m)", "root": "$R", "out": "$OUT", "storage": "file://$R/store", "settings": { "imageDir": "$R/images", "baseCacheDir": "$R/bases" },
  "settingsB": { "imageDir": "$R/images-B", "baseCacheDir": "$R/bases-B" }, "repo": "$REPO", "ref": "main", "reserveMB": 32,
  "cells": { "hostFull": { "smallDir": "$B/small" }, "wtFull": { "imageSizeBytes": 2147483648 }, "storeFull": { "storeDir": "$B/store" } } }
J
  node $S/full.mjs $R/cfg.json ;;
end)
  R=$B/end; rm -rf $R; mkdir -p $R
  echo "{ \"label\": \"macos-$(uname -m)\", \"root\": \"$R\", \"out\": \"$OUT\", \"port\": 18997, \"storage\": \"file://$R/store\", \"settings\": { \"imageDir\": \"$R/images\", \"baseCacheDir\": \"$R/bases\" }, \"env\": {}, \"repo\": \"$REPO\", \"ref\": \"main\", \"bigGiB\": 2 }" > $R/cfg.json
  node $S/end.mjs $R/cfg.json ;;
t7178)
  python3 -m pip install --quiet --user pexpect 2>/dev/null || python3 -m pip install --quiet --break-system-packages pexpect
  command -v tmux >/dev/null || brew install tmux >/dev/null 2>&1
  bash "$S/t7178-setup.sh" $B/t7178 $HOME/p5t7178-img
  python3 "$S/tui7178b.py" local x $B/t7178/home $B/t7178/home/work/app "$OUT/t7178-macos-$(uname -m).json" neg > "$OUT/t7178-macos-$(uname -m).log" 2>&1; tail -5 "$OUT/t7178-macos-$(uname -m).log" ;;
snapfid) bash "$(dirname "$0")/macos-probe.sh" 2>&1 | tee "$OUT/macos-probe-$(uname -m).txt" ;;
t7187)
  arch=$(uname -m); [ "$arch" = arm64 ] && nat=darwin-arm64 || nat=darwin-x64
  for v in before:$PWD/pkgs after:$PWD/pkgs2; do n=${v%%:*}; d=${v#*:}; mkdir -p $HOME/b-$n; ( cd $d && npm install --prefix $HOME/b-$n --no-fund --no-audit $(ls *.tgz | grep -v -E 'natives-(linux|win32|darwin)') ./bastani-atomic-natives-$nat-0.0.0.tgz 2>&1 | tail -n 1 ); done
  node "$S/t7187.mjs" $HOME/p5t7187 "$OUT/t7187-macos-$(uname -m).json" before=$HOME/b-before/node_modules/@bastani/atomic/dist/cli.js after=$HOME/b-after/node_modules/@bastani/atomic/dist/cli.js ;;
h009)
  R=$HOME/p5h009; rm -rf $R; mkdir -p $R/home/.atomic/agent
  echo "{ \"snapshots\": { \"on\": true, \"storage\": \"file://$R/store\", \"imageDir\": \"$R/images\", \"baseCacheDir\": \"$R/bases\", \"maxDiffBytes\": 536870912 } }" > $R/home/.atomic/agent/settings.json
  W=$R/wt; A() { HOME=$R/home atomic "$@" 2>&1 | tail -n 6; echo "  [exit=${PIPESTATUS[0]}]"; }
  freemb() { df -m "$R" | awk 'NR==2{print $4}'; }
  { echo "version: $(atomic --version)"; sw_vers -productVersion; uname -m
  B=$(HOME=$R/home atomic snapshots base create --repo $REPO --ref main --json 2>/dev/null | python3 -c 'import json,sys; s=sys.stdin.read(); d=json.loads(s[s.find("{"):]); print((d.get("base") or d)["baseId"])')
  cd $R && A snapshots init --base $B --worktree $W
  for i in 1 2 3 4; do head -c 52428800 /dev/urandom > $W/data$i.bin; done
  echo "(a) save with room (free $(freemb) MB):"; cd $R && A snapshots save --worktree $W
  F=$(( $(freemb) - 700 )); echo "filling ${F} MB…"; dd if=/dev/zero of=$R/p5-filler.bin bs=1048576 count=$F 2>&1 | tail -n 1; echo "filled: free now $(freemb) MB"
  for k in 1 2 3 4 5 6; do [ "$(freemb)" -le 1000 ] && break; F=$(( $(freemb) - 700 )); echo "free still $(freemb) MB (APFS released purgeable space): filling ${F} MB more"; dd if=/dev/zero of=$R/p5-filler-$k.bin bs=1048576 count=$F 2>&1 | tail -n 1; done; echo "free before (b): $(freemb) MB"
  head -c 52428800 /dev/urandom > $W/data5.bin
  echo "(b) save with too little room:"; A snapshots save --worktree $W
  echo "mounted after: $(mount | grep " on $W (" | cut -d' ' -f1)"; echo ok > $W/probe-after-refusal.txt && echo "writable after: $(cat $W/probe-after-refusal.txt)"
  echo "status after:"; A snapshots status --worktree $W
  rm -f $R/p5-filler*.bin; echo "filler removed: free $(freemb) MB"
  echo "(c) save after freeing space:"; A snapshots save --worktree $W; } 2>&1 | tee "$OUT/h009-macos-$(uname -m).txt" ;;
t7218)
  command -v tmux >/dev/null || brew install tmux >/dev/null 2>&1
  bash "$S/t7178-setup.sh" $B/t7218 $HOME/p5t7218-img
  P5_FINAL_WAIT=300 python3 "$S/tui7218.py" local x $B/t7218/home $B/t7218/home/work/app "$OUT/t7218-macos-$(uname -m).json" > "$OUT/t7218-macos-$(uname -m).log" 2>&1; tail -5 "$OUT/t7218-macos-$(uname -m).log" ;;
macflush) python3 "$S/macflush.py" $HOME/p5flush "$OUT/macflush-$(uname -m).jsonl" 2>&1 | tee "$OUT/macflush-$(uname -m).log" ;;
d2) node "$S/d2-mac.mjs" "$HOME/p5d2" "$OUT/d2-macos-$(uname -m).jsonl" 55 2>&1 | tail -n 20 | tee "$OUT/d2-macos-$(uname -m)-summary.txt" ;;
t7271) node "$S/t7271.mjs" $HOME/p5t7271 "$OUT/t7271-macos-$(uname -m).json" "$(npm root -g)/@bastani/atomic/dist/cli.js" 2>&1 | tail -n 30 ;;
wprobe) WPROBE_ROOT=$HOME bash "$S/probe-writer-save-mac-p5.sh" 2>&1 | tee "$OUT/wprobe-macos-$(uname -m).txt"
  echo "== same script with its root under TMPDIR=$TMPDIR (first run's layout): base create only" | tee -a "$OUT/wprobe-macos-$(uname -m).txt"
  ( R=${TMPDIR:-/tmp}/wprobe-tmp; mkdir -p $R/home/.atomic/agent; printf '{ "snapshots": { "on": true, "storage": "file://%s/store", "imageDir": "%s/images", "baseCacheDir": "%s/bases" } }' $R $R $R > $R/home/.atomic/agent/settings.json; cat $R/home/.atomic/agent/settings.json; echo; cd $R && HOME=$R/home atomic snapshots base create --repo https://github.com/sindresorhus/slugify.git --ref main --json 2>&1 | tail -n 8 ) 2>&1 | tee -a "$OUT/wprobe-macos-$(uname -m).txt" ;;
mountcheck) bash "$S/mountcheck-mac.sh" 2>&1 | tee "$OUT/mountcheck-macos-$(uname -m).txt" ;;
mp0500) bash "$S/mount-0500-mac.sh" 2>&1 | tee "$OUT/mp0500-macos-$(uname -m).txt" ;;
openover) bash "$S/openover.sh" $B/openover "$OUT/openover-macos-$(uname -m).txt" ;;
newuser) P5_OUTDIR=$OUT bash "$(dirname "$0")/../linux/newuser.sh" "$HEAD" ;;
*) echo "unknown step $STEP"; exit 2 ;;
esac
