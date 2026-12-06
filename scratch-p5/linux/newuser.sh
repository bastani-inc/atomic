#!/usr/bin/env bash
# newuser.sh HEAD : a new user on a fresh Linux VM following the worktree snapshot docs at HEAD, command by command.
# Prints every command and its output; a reviewer reads the log for stumbles. Model calls go to the local fake server.
set -u
HEAD=$1
export PATH=/opt/node/bin:$PATH
HERE=$(cd "$(dirname "$0")" && pwd)
OUT=${P5_OUTDIR:-/p5/out/$HEAD}; mkdir -p "$OUT"; LOG=$OUT/newuser-$(uname -s | tr A-Z a-z)-$(uname -m).log
NH=/p5/newuser-home; [ "$(uname)" = Darwin ] && NH=$HOME/p5nu
export HOME=$NH; rm -rf "$HOME"; mkdir -p "$HOME"; cd "$HOME"
node "$HERE/../common/fakeai.mjs" 18996 "$OUT/fakeai-newuser.log" & FA=$!
sleep 1
mkdir -p ~/.atomic/agent; cat > ~/.atomic/agent/models.json <<'J'
{ "providers": { "fake": { "baseUrl": "http://127.0.0.1:18996/v1", "api": "openai-completions", "apiKey": "x", "models": [ { "id": "m1" } ] } } }
J
echo '{ "defaultProvider": "fake", "defaultModel": "m1" }' > ~/.atomic/agent/settings.json
step() { printf '\n### %s\n' "$*"; }
now() { python3 -c 'import time; print(time.time())'; }
mnt() { if [ "$(uname)" = Darwin ]; then mount | grep " on $1 (" ; else findmnt -no SOURCE,FSTYPE --mountpoint "$1"; fi; }
run() { printf '$ %s\n' "$*"; local t0; t0=$(now); "$@"; local rc=$?; printf '[exit=%s, %ss]\n' "$rc" "$(awk -v a="$t0" -v b="$(now)" 'BEGIN{printf "%.1f", b-a}')"; return $rc; }
{
step "versions"; atomic --version; uname -a; df -h "$HOME" | tail -1
step "fresh status (docs: off by default)"; run atomic snapshots status; run atomic snapshots --help
step "turn on with a local folder (docs CLI tab)"; run atomic snapshots on --storage "file://$HOME/atomic-snapshots"; run atomic snapshots status --check
if [ "$(uname)" = Linux ]; then
step "turn on with Azure Blob (cloud-storage page: install sign-in support, then on + check)"
run atomic install npm:@azure/identity@4.14.1
run atomic snapshots on --storage "az://t5w2snap924be5/snap/p5/$HEAD/newuser"
AZURE_CLIENT_ID=27a7c0af-dd9b-4c30-8528-61dee309510e run atomic snapshots status --check
export AZURE_CLIENT_ID=27a7c0af-dd9b-4c30-8528-61dee309510e
fi
step "Prepare a base (step 1), twice: the docs say repeating reuses the base record"
run atomic snapshots base create --repo https://github.com/sindresorhus/slugify.git --ref main
run atomic snapshots base create --repo https://github.com/sindresorhus/slugify.git --ref main
BASE_ID=$(atomic snapshots base create --repo https://github.com/sindresorhus/slugify.git --ref main --json 2>/dev/null | python3 -c 'import json,sys; s=sys.stdin.read(); d=json.loads(s[s.find("{"):]); print((d.get("base") or d)["baseId"])')
echo "BASE_ID=$BASE_ID"
step "step 2: base ensure / verify"; run atomic snapshots base ensure "$BASE_ID"; run atomic snapshots base verify
step "step 3: init from outside, then cd"; run atomic snapshots init --base "$BASE_ID" --worktree "$HOME/work/slugify"; cd "$HOME/work/slugify"; run atomic snapshots status; ls | head; git log --oneline -1
step "edit, then save inside the worktree (docs: on XFS/btrfs run save inside; elsewhere refused with the exact command)"
echo "new-user edit" >> readme.md; echo untracked > untracked.txt; mkdir -p node_modules/x && echo out > node_modules/x/out.js; chmod +x untracked.txt; ln -sf readme.md link.md
run atomic snapshots save
cd "$HOME"; step "save from outside with --worktree"; run atomic snapshots save --worktree "$HOME/work/slugify"
echo "still mounted after save: $(mnt "$HOME/work/slugify")"; ls "$HOME/work/slugify" | head -3
step "save again with nothing changed (docs: unchanged: true, zero bytes, same generation)"; run atomic snapshots save --worktree "$HOME/work/slugify"
cd "$HOME/work/slugify"; step "inspect"; run atomic snapshots status; run atomic snapshots status --check; run atomic snapshots status --json; run atomic snapshots head
CHAIN_ID=$(atomic snapshots status --json | python3 -c 'import json,sys; print(json.load(sys.stdin).get("chain") or "")'); echo "CHAIN_ID=$CHAIN_ID"
step "a print-mode session in the worktree (docs: an atomic -p run inside a worktree saves at the end and keeps it mounted)"
run atomic -p "Write a file named from-session.txt"; ls p5-turn-* 2>/dev/null; cd "$HOME"; run atomic snapshots status --worktree "$HOME/work/slugify"
if command -v tmux >/dev/null; then
step "interactive session started from a shell inside the worktree, one prompt, then /quit (docs: /quit saves and keeps it mounted)"
G0=$(atomic snapshots status --worktree "$HOME/work/slugify" --json 2>/dev/null | python3 -c 'import json,sys; print((json.load(sys.stdin).get("last") or {}).get("generation"))')
tmux kill-session -t p5nu 2>/dev/null; tmux new-session -d -x 200 -y 50 -s p5nu -c "$HOME/work/slugify" "HOME=$HOME NO_COLOR=1 atomic; echo TUI_EXIT=\$?; sleep 600"
sleep 10; tmux send-keys -t p5nu -l "write a file"; tmux send-keys -t p5nu Enter; sleep 12; tmux send-keys -t p5nu -l "/quit"; tmux send-keys -t p5nu Enter
for i in $(seq 1 90); do sleep 2; tmux capture-pane -p -t p5nu -S -200 | grep -q TUI_EXIT= && break; done
tmux capture-pane -p -t p5nu -S -200 | grep -v "^\s*$" | tail -8; tmux kill-session -t p5nu
G1=$(atomic snapshots status --worktree "$HOME/work/slugify" --json 2>/dev/null | python3 -c 'import json,sys; print((json.load(sys.stdin).get("last") or {}).get("generation"))')
echo "generation before the TUI session: $G0, after /quit: $G1; still mounted: $(mnt "$HOME/work/slugify")"
fi
step "Restore safely: into another folder, then cd"; run atomic snapshots restore --chain "$CHAIN_ID" --into "$HOME/work/slugify-restored"; cd "$HOME/work/slugify-restored" && { git status --short | head; tail -n 1 readme.md; cat untracked.txt node_modules/x/out.js; ls -l untracked.txt link.md; ls p5-turn-* 2>/dev/null; }; cd "$HOME"
step "list + roll back to generation 1 (docs: from outside the worktree)"; cd "$HOME"; run atomic snapshots list --worktree "$HOME/work/slugify"; run atomic snapshots rollback --generation 1 --worktree "$HOME/work/slugify"; echo "readme tail after rollback: $(tail -1 "$HOME/work/slugify/readme.md")"
step "fork an experiment"; run atomic snapshots fork --from-chain "$CHAIN_ID" --generation 1 --chain wt-experiment-1
step "turn off"; run atomic snapshots off; run atomic snapshots status
} > "$LOG" 2>&1
kill $FA 2>/dev/null
echo NEWUSER_DONE >> "$LOG"
