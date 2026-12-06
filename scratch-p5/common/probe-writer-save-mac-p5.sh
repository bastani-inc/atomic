#!/usr/bin/env bash
# probe-writer-save-mac-p5.sh : (copy with WPROBE_ROOT and the base-create output shown on failure)
# macOS version of the background-writer check. A program keeps writing into the worktree
# (by absolute path, from outside it) while `atomic snapshots save` runs. Afterwards, every write the writer saw succeed
# must still be in the worktree. Uses file:// storage. Prints PASS/FAIL per round.
set -u
R=${WPROBE_ROOT:-${TMPDIR:-/tmp}}/wprobe-$$; mkdir -p $R
export HOME=$R/home; mkdir -p $HOME/.atomic/agent
cat > $HOME/.atomic/agent/settings.json <<J
{ "snapshots": { "on": true, "storage": "file://$R/store", "imageDir": "$R/images", "baseCacheDir": "$R/bases" } }
J
cd $R
atomic snapshots base create --repo https://github.com/sindresorhus/slugify.git --ref main --json > $R/base.json 2>&1
B=$(python3 -c 'import json,sys; s=open(sys.argv[1]).read(); d=json.loads(s[s.find("{"):]); print((d.get("base") or d)["baseId"])' $R/base.json) || { echo "BASE_CREATE_FAILED root=$R"; cat $R/base.json; exit 1; }
atomic snapshots init --base $B --worktree $R/wt --json >/dev/null || { echo INIT_FAILED; exit 1; }
echo one > $R/wt/one.txt; atomic snapshots save --worktree $R/wt --json | grep -o '"generation": *[0-9]*'
fails=0
for round in 1 2 3; do
  head -c 120000000 /dev/urandom > $R/wt/big-$round.bin
  rm -f $R/ok-$round.txt
  ( i=0; while [ ! -f $R/stop ]; do i=$((i+1)); if echo "w $round $i" > $R/wt/w-$round-$i.txt 2>/dev/null; then echo $i >> $R/ok-$round.txt; fi; sleep 0.02; done ) &
  WP=$!
  ( for k in $(seq 1 300); do echo "$(mount | grep -c " on $R/wt ")"; sleep 0.05; done ) > $R/mounts-$round.txt &
  MP=$!
  atomic snapshots save --worktree $R/wt --json > $R/save-$round.json 2>&1; rc=$?
  touch $R/stop; wait $WP; rm -f $R/stop; kill $MP 2>/dev/null
  n=$(wc -l < $R/ok-$round.txt | tr -d ' '); miss=0
  for i in $(cat $R/ok-$round.txt); do [ -f $R/wt/w-$round-$i.txt ] || miss=$((miss+1)); done
  unmounted=$(grep -c '^0$' $R/mounts-$round.txt)
  echo "round $round: save rc=$rc $(grep -o '"code": *"[a-z-]*"' $R/save-$round.json | head -1) writer ok=$n missing=$miss samples-with-W-unmounted=$unmounted"
  grep -i "written into\|while the save had it detached" $R/save-$round.json | head -n 2 | cut -c1-600 | sed 's/^/    /'
  python3 -c 'import json,sys; s=open(sys.argv[1]).read(); d=json.loads(s[s.find("{"):]); print("    json writtenWhileDetached:", json.dumps(d.get("writtenWhileDetached")))' $R/save-$round.json 2>/dev/null || echo "    (save output not JSON)"
  echo "    beside W: $(ls -d $R/.wt.written-while-detached-* 2>/dev/null | xargs -n1 basename 2>/dev/null | tr '\n' ' ')"
  [ $miss = 0 ] || fails=$((fails+1))
done
[ $fails = 0 ] && echo "WRITER_PROBE PASS" || echo "WRITER_PROBE FAIL ($fails rounds lost writes)"
echo "stat W (dev ino) while mounted: $(node -e "const s=require('fs').statSync(process.argv[1]); console.log(s.dev, s.ino)" $R/wt 2>&1)"
hdiutil detach "$R/wt" >/dev/null 2>&1 || hdiutil detach "$R/wt" -force >/dev/null 2>&1
echo "stat W (dev ino) right after the detach: $(node -e "const s=require('fs').statSync(process.argv[1]); console.log(s.dev, s.ino)" $R/wt 2>&1)"
echo "after detach: bare W mode $(stat -f '%Sp' $R/wt), entries under the mount point: $(ls -A $R/wt | wc -l | tr -d ' ')"; true
