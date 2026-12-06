#!/usr/bin/env bash
# t7178-setup.sh ROOT IMAGEROOT : fresh HOME with snapshots on (file:// store), fake model, a worktree from a small base.
set -u
R=$1; I=$2; HERE=$(cd "$(dirname "$0")" && pwd)
export HOME=$R/home; W=$HOME/work/app
for m in $( (findmnt -rno TARGET 2>/dev/null || mount | awk '{print $3}') | grep "^$R" | sort -r); do sudo umount -l "$m" 2>/dev/null || hdiutil detach -force "$m" >/dev/null 2>&1; done
rm -rf "$R" "$I" 2>/dev/null || sudo rm -rf "$R" "$I"; mkdir -p "$HOME/.atomic/agent" "$I"
cat > "$HOME/.atomic/agent/models.json" <<J
{ "providers": { "fake": { "baseUrl": "http://127.0.0.1:18996/v1", "api": "openai-completions", "apiKey": "x", "models": [ { "id": "m1" } ] } } }
J
cat > "$HOME/.atomic/agent/settings.json" <<J
{ "defaultProvider": "fake", "defaultModel": "m1", "branchSummary": { "skipPrompt": true },
  "snapshots": { "on": true, "storage": "file://$R/store", "imageDir": "$I/images", "baseCacheDir": "$I/bases" } }
J
mkdir -p "$HOME/.atomic/agent/extensions" && cp "$HERE/restart-dev-server.ts" "$HOME/.atomic/agent/extensions/"
pkill -f "fakeai.mjs 18996" 2>/dev/null; if command -v setsid >/dev/null; then (setsid nohup node "$HERE/fakeai.mjs" 18996 "$R/fakeai.log" > /dev/null 2>&1 < /dev/null &); else (nohup node "$HERE/fakeai.mjs" 18996 "$R/fakeai.log" > /dev/null 2>&1 < /dev/null &); fi
sleep 1
B=$(atomic snapshots base create --repo https://github.com/sindresorhus/slugify.git --ref main --json 2>/dev/null | python3 -c 'import json,sys; s=sys.stdin.read(); d=json.loads(s[s.find("{"):]); print((d.get("base") or d)["baseId"])')
cd "$HOME" && atomic snapshots init --base "$B" --worktree "$W"
echo "SETUP_7178 home=$HOME wt=$W base=$B"
