#!/usr/bin/env bash
# pingpong.sh ROOT : save on A, wake + save on B, then pull B's work back into A's own worktree (docs: two machines, one chain).
set -u
R=$1; mnt() { if [ "$(uname)" = Darwin ]; then mount | grep -E " on (/private)?$1 \(" | cut -d' ' -f1; else findmnt -no SOURCE --mountpoint "$1"; fi; }
for m in $(findmnt -rno TARGET 2>/dev/null | grep "^$R" | sort -r); do sudo umount -l "$m"; done; rm -rf "$R" 2>/dev/null || sudo rm -rf "$R"; mkdir -p "$R"; cd "$R"
mk() { mkdir -p $R/$1/.atomic/agent; echo "{ \"snapshots\": { \"on\": true, \"storage\": \"file://$R/store\", \"imageDir\": \"$R/images-$1\", \"baseCacheDir\": \"$R/bases-$1\" } }" > $R/$1/.atomic/agent/settings.json; }
mk A; mk B
A() { HOME=$R/A atomic "$@"; }; B() { HOME=$R/B atomic "$@"; }
BID=$(A snapshots base create --repo https://github.com/sindresorhus/slugify.git --ref main --json 2>/dev/null | python3 -c 'import json,sys; s=sys.stdin.read(); d=json.loads(s[s.find("{"):]); print((d.get("base") or d)["baseId"])')
A snapshots init --base $BID --worktree $R/wa
echo "edit on A" >> $R/wa/readme.md
echo "1. A save:"; A snapshots save --worktree $R/wa 2>&1 | tail -1
C=$(A snapshots status --worktree $R/wa --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["chain"])')
echo "2. A head right after the save:"; A snapshots head --worktree $R/wa 2>&1 | tail -1; cat $R/wa/readme.md > /dev/null; echo "2b. after reading readme.md on A: $(A snapshots head --worktree $R/wa 2>&1 | tail -1)"; findmnt -no OPTIONS --mountpoint $R/wa
echo "3. B wakes, edits, saves:"; B snapshots restore --chain $C --into $R/wb 2>&1 | tail -1; echo "edit on B" >> $R/wb/readme.md; B snapshots save --worktree $R/wb 2>&1 | tail -1
echo "4. A status (should warn behind):"; A snapshots status --worktree $R/wa 2>&1 | grep -iE "behind|generation" | head -3
echo "5. A head:"; A snapshots head --worktree $R/wa 2>&1 | tail -1
echo "6. A pulls B's work as the docs say (restore, no --force: A has no edits):"; A snapshots restore --chain $C --into $R/wa 2>&1 | tail -2
echo "   readme tail on A: $(tail -1 $R/wa/readme.md)  mount=$(mnt $R/wa)"
echo PINGPONG_DONE
