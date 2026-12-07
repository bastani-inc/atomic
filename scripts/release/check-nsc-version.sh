#!/usr/bin/env bash
# Verify the `nsc` binary selected by namespace-actions/download-artifact meets
# a minimum semantic version (fail closed) and pin its directory via GITHUB_ENV
# so subsequent action steps invoke that exact verified binary.
#
# Usage: check-nsc-version.sh MIN_VERSION
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 MIN_VERSION" >&2
  exit 2
fi

min_version=$1
semver_re='^v?([0-9]+)\.([0-9]+)\.([0-9]+)$'
if [[ ! "$min_version" =~ $semver_re ]]; then
  echo "Invalid minimum nsc version: $min_version" >&2
  exit 2
fi
min_major=$((10#${BASH_REMATCH[1]}))
min_minor=$((10#${BASH_REMATCH[2]}))
min_patch=$((10#${BASH_REMATCH[3]}))

# Match namespace-actions/download-artifact's findNscBinary() search order:
# NSC_BIN_PATH, then PATH entries, then standard Namespace runner paths.
candidates=()
if [[ -n "${NSC_BIN_PATH:-}" ]]; then
  candidates+=("${NSC_BIN_PATH%/}/nsc")
fi

path_rest="${PATH:-}"
while [[ -n "$path_rest" ]]; do
  if [[ "$path_rest" == *:* ]]; then
    dir=${path_rest%%:*}
    path_rest=${path_rest#*:}
  else
    dir=$path_rest
    path_rest=""
  fi
  if [[ -n "$dir" ]]; then
    candidates+=("${dir%/}/nsc")
  fi
done

if [[ "$(uname -s)" == "Darwin" ]]; then
  candidates+=("/opt/nsc/bin/nsc" "/nsc/bin/nsc")
else
  candidates+=("/nsc/bin/nsc")
fi

nsc_bin=""
for candidate in "${candidates[@]}"; do
  if [[ -f "$candidate" && -x "$candidate" ]]; then
    nsc_bin=$candidate
    break
  fi
done

if [[ -z "$nsc_bin" ]]; then
  echo "Unable to locate executable 'nsc' binary in NSC_BIN_PATH, PATH, or standard Namespace locations." >&2
  exit 1
fi

raw_version=$(NS_DO_NOT_UPDATE=1 "$nsc_bin" version --short) || {
  echo "Failed to query version from nsc binary at $nsc_bin." >&2
  exit 1
}
raw_version=${raw_version%$'\r'}

if [[ "$raw_version" == *$'\n'* || ! "$raw_version" =~ $semver_re ]]; then
  echo "Refusing unparseable or non-release nsc version '$raw_version' from $nsc_bin (need >= v${min_major}.${min_minor}.${min_patch})." >&2
  exit 1
fi

cur_major=$((10#${BASH_REMATCH[1]}))
cur_minor=$((10#${BASH_REMATCH[2]}))
cur_patch=$((10#${BASH_REMATCH[3]}))

if (( cur_major < min_major )) ||
  (( cur_major == min_major && cur_minor < min_minor )) ||
  (( cur_major == min_major && cur_minor == min_minor && cur_patch < min_patch )); then
  echo "nsc binary at $nsc_bin is version $raw_version, below required minimum v${min_major}.${min_minor}.${min_patch}." >&2
  exit 1
fi

if [[ -n "${GITHUB_ENV:-}" ]]; then
  nsc_dir=$(cd -- "$(dirname -- "$nsc_bin")" && pwd -P)
  if [[ "$nsc_dir" == *$'\n'* ]]; then
    echo "Refusing nsc directory containing newline: $nsc_dir" >&2
    exit 1
  fi
  printf 'NSC_BIN_PATH=%s\n' "$nsc_dir" >>"$GITHUB_ENV"
fi

echo "Verified nsc $raw_version at $nsc_bin (>= v${min_major}.${min_minor}.${min_patch})"
