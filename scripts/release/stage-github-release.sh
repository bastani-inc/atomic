#!/usr/bin/env bash
# Stage the release's draft GitHub Release; publish.yml's stage-github-release job runs this.
#
# Usage: stage-github-release.sh TAG ASSET_DIR
# ASSET_DIR holds the eight release archives and RELEASE_NOTES.md. The script
# writes SHA256SUMS beside them, shortens notes longer than GitHub accepts,
# replaces an earlier draft for TAG, creates the draft with every asset, and
# verifies the uploaded asset set. It refuses to
# touch a release that is already published.
#
# Transient GitHub API failures are retried. A draft this script could not
# complete is deleted, so a failed staging never leaves a partial draft; once
# staging succeeds, nothing in the workflow deletes the draft again.
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/release/lib.sh
source "$script_dir/lib.sh"

[[ $# -eq 2 ]] || {
  echo "Usage: stage-github-release.sh TAG ASSET_DIR" >&2
  exit 2
}
tag=$1
asset_dir=$2
while [[ "$asset_dir" == */ && "$asset_dir" != "/" ]]; do
  asset_dir=${asset_dir%/}
done
if [[ -L "$asset_dir" || ! -d "$asset_dir" ]]; then
  echo "Asset directory $asset_dir must be a regular, non-symlink directory." >&2
  exit 1
fi
cd "$asset_dir"

archive_assets=(
  atomic-darwin-arm64.tar.gz
  atomic-darwin-x64.tar.gz
  atomic-linux-arm64-musl.tar.gz
  atomic-linux-arm64.tar.gz
  atomic-linux-x64-musl.tar.gz
  atomic-linux-x64.tar.gz
  atomic-windows-arm64.zip
  atomic-windows-x64.zip
)
for input in "${archive_assets[@]}" RELEASE_NOTES.md; do
  if [[ -L "$input" || ! -f "$input" ]]; then
    echo "Release input $input must be a regular, non-symlink file." >&2
    exit 1
  fi
done
if [[ -L SHA256SUMS || (-e SHA256SUMS && ! -f SHA256SUMS) ]]; then
  echo "SHA256SUMS must not be a symlink or non-regular file." >&2
  exit 1
fi

sha256sum "${archive_assets[@]}" >SHA256SUMS
fit_release_notes RELEASE_NOTES.md "$tag" "${GH_REPO:?GH_REPO is required}"
# Assigned first so that a release state GitHub could not report stops the script.
state=$(release_state "$tag")
case $state in
published)
  echo "GitHub Release $tag is already published. Refusing to mutate a public release." >&2
  exit 1
  ;;
draft) delete_release "$tag" ;;
esac

# Delete the draft an attempt could not complete. Fails when GitHub cannot say
# whether that draft exists: GitHub allows several drafts with one tag, so
# creating again then could leave a second draft beside the first.
delete_incomplete_draft() {
  local current
  current=$(release_state "$tag") || return 1
  if [[ "$current" == draft ]]; then
    echo "Deleting the incomplete draft GitHub Release $tag." >&2
    delete_release "$tag"
  fi
}

assets=("${archive_assets[@]}" SHA256SUMS)
for ((attempt = 1; ; attempt++)); do
  err=$(mktemp)
  if gh release create "$tag" --verify-tag --draft --title "$tag" --notes-file RELEASE_NOTES.md "${assets[@]}" 2>"$err"; then
    rm -f "$err"
    break
  else
    status=$?
  fi
  cat "$err" >&2
  if ! delete_incomplete_draft; then
    echo "Cannot tell whether the failed attempt left a draft GitHub Release $tag; not retrying. A re-run replaces any draft it finds." >&2
    rm -f "$err"
    exit "$status"
  fi
  if ((attempt >= GH_ATTEMPTS)) || ! gh_error_is_transient "$err"; then
    rm -f "$err"
    exit "$status"
  fi
  rm -f "$err"
  delay=$(retry_delay "$attempt" "$GH_RETRY_BASE_SECONDS")
  echo "::warning::Creating the draft GitHub Release $tag failed transiently (attempt $attempt of $GH_ATTEMPTS); retrying in ${delay}s."
  sleep "$delay"
done

expected=$(printf '%s\n' "${assets[@]}" | sort)
actual=$(gh_retry release view "$tag" --json assets --jq '.assets[].name' | sort)
[[ "$actual" == "$expected" ]] || {
  echo "Draft release asset set mismatch" >&2
  delete_incomplete_draft || true
  exit 1
}
