#!/usr/bin/env bash
# openover.sh ROOT OUTFILE : a session opened in a released worktree folder that holds files must not mount over them.
set -u
R=$1; OUT=$2; HERE=$(cd "$(dirname "$0")" && pwd)
mnt() { if [ "$(uname)" = Darwin ]; then mount | grep -E " on (/private)?$1 \(" | cut -d' ' -f1; else findmnt -no SOURCE --mountpoint "$1"; fi; }
{
rm -rf "$R" 2>/dev/null; mkdir -p "$R"; cd "$R"
export HOME=$R/home; mkdir -p $HOME/.atomic/agent
node "$HERE/fakeai.mjs" 18990 "$R/fakeai.log" & FA=$!; sleep 1
echo '{ "providers": { "fake": { "baseUrl": "http://127.0.0.1:18990/v1", "api": "openai-completions", "apiKey": "x", "models": [ { "id": "m1" } ] } } }' > $HOME/.atomic/agent/models.json
echo "{ \"defaultProvider\": \"fake\", \"defaultModel\": \"m1\", \"snapshots\": { \"on\": true, \"storage\": \"file://$R/store\", \"imageDir\": \"$R/images\", \"baseCacheDir\": \"$R/bases\" } }" > $HOME/.atomic/agent/settings.json
B=$(atomic snapshots base create --repo https://github.com/sindresorhus/slugify.git --ref main --json 2>/dev/null | python3 -c 'import json,sys; s=sys.stdin.read(); d=json.loads(s[s.find("{"):]); print((d.get("base") or d)["baseId"])')
atomic snapshots init --base $B --worktree $R/wt
echo "1. after init: mount=$(mnt $R/wt)"
node --input-type=module -e '
const { saveSnapshot } = await import(process.argv[1]);
const r = await saveSnapshot({ cwd: process.argv[2], reason: "release" });
console.log("2. release save:", JSON.stringify({ saved: r.saved, generation: r.generation, code: r.error?.code }));
' "file://$(npm root -g)/@bastani/atomic/dist/index.js" $R/wt
echo "   after release save: mount=$(mnt $R/wt) entries=$(ls -A $R/wt | wc -l)"
echo "my unsaved notes" > $R/wt/notes.txt
echo "3. atomic snapshots save --worktree on the released folder:"; atomic snapshots save --worktree $R/wt 2>&1 | head -3
cd $R/wt; atomic -p "write a file" > $R/p.out 2> $R/p.err; echo "4. atomic -p in the folder: exit=$?"; cd $R
echo "   stderr: $(tr '\n' ' ' < $R/p.err | cut -c1-600)"
echo "   after the session: mount=$(mnt $R/wt); notes.txt visible: $(test -f $R/wt/notes.txt && echo yes || echo NO)"
echo "5. restore --chain --into as the message says (expect refusal; then with --force):"
C=$(atomic snapshots status --worktree $R/wt --json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin).get("chain") or "")')
atomic snapshots restore --chain "$C" --into $R/wt 2>&1 | head -3
echo "   mount=$(mnt $R/wt) notes visible: $(test -f $R/wt/notes.txt && echo yes || echo NO)"
kill $FA
echo OPENOVER_DONE
} > "$OUT" 2>&1
cat "$OUT"
