#!/usr/bin/env bash
# Resolve every open review thread of a PR (.claude/skills/workflow-stable/SKILL.md §6.5).
# Call ONLY after each comment was fixed in the PR or moved to the follow-up issue, and answered.
#
#   scripts/workflow-stable/resolve.sh <PR>
set -uo pipefail
# shellcheck source=common.sh
. "$(dirname "$0")/common.sh"
PR=${1:?usage: resolve.sh <PR>}
repo=$(gh repo view --json owner,name --jq '.owner.login + " " + .name') || cook2_die "gh repo view failed"
read -r owner name <<< "$repo"
ids=$(gh api graphql -F owner="$owner" -F name="$name" -F pr="$PR" -f query='
query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){
  reviewThreads(first:100){nodes{id isResolved}}}}}' \
  --jq '.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved|not) | .id') || cook2_die "graphql query failed"
n=0
for id in $ids; do
  gh api graphql -F id="$id" -f query='mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}' >/dev/null \
    && n=$((n + 1)) || echo "could not resolve thread $id"
done
echo "PR #$PR: resolved $n thread(s)"
