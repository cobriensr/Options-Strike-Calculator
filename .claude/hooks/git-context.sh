#!/bin/bash
# UserPromptSubmit hook — injects a fresh git snapshot before every prompt.
#
# The session-start git status goes stale fast, especially with parallel agents.
# This replaces that stale snapshot with live data so Claude always knows
# exactly what's been touched.

set -euo pipefail

# Read-only: never take index.lock, so this can't collide with a parallel
# session's commit (status and diff otherwise rewrite the index opportunistically).
export GIT_OPTIONAL_LOCKS=0

STATUS=$(git status --short 2>/dev/null) || exit 0
[ -z "$STATUS" ] && exit 0

echo "## Live git state (refreshed this prompt)"
echo ""
echo '```'
echo "$STATUS"
echo '```'

DIFF_STAT=$(git diff --stat HEAD 2>/dev/null || true)
if [ -n "$DIFF_STAT" ]; then
  echo ""
  echo '```'
  echo "$DIFF_STAT"
  echo '```'
fi

echo ""
echo "**Recent commits:**"
echo '```'
git log --oneline -7
echo '```'

exit 0
