#!/usr/bin/env bash
# mountcheck-mac.sh : `snapshots status --check` and `snapshots on` make, mount, detach and delete a test image in imageDir.
set -u
R=$HOME/p5mc; rm -rf $R; mkdir -p $R/home/.atomic/agent; export HOME=$R/home; cd $R
ST="file://$HOME/atomic-snapshots"; IMG=$HOME/.atomic/agent/snapshot-images
echo "version: $(atomic --version) $(sw_vers -productVersion) $(uname -m) user=$(id -un)"
echo "== status --check --storage $ST"; atomic snapshots status --check --storage "$ST" 2>&1; echo "[exit=$?]"
echo "== status --check --storage $ST --json: mountCheck"; atomic snapshots status --check --storage "$ST" --json 2>/dev/null > $R/st.json; echo "[exit=$?]"
python3 -c 'import json,sys; s=open(sys.argv[1]).read(); d=json.loads(s[s.find("{"):]); print(json.dumps(d.get("mountCheck"))); print("keys:", sorted(d.keys()))' $R/st.json
echo "== on --storage $ST"; atomic snapshots on --storage "$ST" 2>&1; echo "[exit=$?]"
echo "== status --check (settings)"; atomic snapshots status --check 2>&1 | grep -i "check"; echo "[exit=${PIPESTATUS[0]}]"
echo "== leftovers in $IMG:"; ls -la "$IMG" 2>&1 | grep -v "^total"; ls -a "$IMG" 2>/dev/null | grep -c "^\.atomic-mount-check" | sed 's/^/mount-check entries: /'
echo "== hdiutil info images from $HOME:"; hdiutil info | grep -i "image-path" | grep -c "$HOME" | sed 's/^/attached: /'
echo MOUNTCHECK_DONE
