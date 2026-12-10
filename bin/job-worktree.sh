#!/bin/sh
# W-1018: an isolated job worktree beside the sandbox clone, detached at the head the brief names. It never changes the
# clone's branches or their upstreams, and puts the clone's git config back if anything did, even when setup fails.
#   sh /tmp/briefs/job-worktree.sh <name> <sha> [branch to fetch]   then work in the printed path; push with HEAD:<branch>
set -eu
name=${1:?usage: job-worktree.sh <name> <sha> [branch]} sha=${2:?usage: job-worktree.sh <name> <sha> [branch]} branch=${3:-}
common=$(git rev-parse --path-format=absolute --git-common-dir)
base=$(dirname "$common") dest=$(dirname "$base")/$name
saved=$(mktemp)
cp "$common/config" "$saved"
finish() {
  if ! cmp -s "$saved" "$common/config"; then cp "$saved" "$common/config"; echo "job-worktree: restored $base/.git/config" >&2; fi
  rm -f "$saved"
}
trap finish EXIT
case "$name" in */*|.*) echo "job-worktree: name a folder, not a path: $name" >&2; exit 2 ;; esac
[ -e "$dest" ] && { echo "job-worktree: $dest already exists" >&2; exit 1; }
git -C "$base" fetch --quiet origin ${branch:+"$branch"}
git -C "$base" cat-file -e "$sha^{commit}" || { echo "job-worktree: $sha is not a fetched commit" >&2; exit 1; }
git -C "$base" worktree add --quiet --detach "$dest" "$sha"
echo "$dest"
