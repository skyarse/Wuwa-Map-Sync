#!/usr/bin/env bash
set -euo pipefail

[[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
tag="refs/tags/v$1"
if [[ "$GITHUB_REF" == "$tag" ]]; then
  if ! git merge-base --is-ancestor HEAD refs/remotes/origin/main; then
    echo "::error::Release tag must point to a commit on main." >&2
    exit 1
  fi
elif [[ "$GITHUB_REF" != refs/heads/main ]]; then
  echo "::error::Signing requires main or the matching version tag." >&2
  exit 1
fi

sha=$(git rev-parse HEAD)
target=$(git ls-remote --tags origin "$tag" "$tag^{}" | awk 'END {print $1}')
if [[ "$target" != "$sha" && ( -n "$target" || "$GITHUB_REF" == "$tag" ) ]]; then
  echo "::error::Release tag is missing or points to a different commit." >&2
  exit 1
fi
