#!/bin/sh
# Push scan for private content (scripts/_lib/private-content.mjs --push): the
# command of the config hook `private-content-push`, which runs before the
# hooks folder's own pre-push on every push, from the main folder or any
# worktree. Git passes the remote's name as $1 and the ref lines on stdin;
# exec passes them through to the node script. This file's name matches no git
# hook, so the hooks folder never runs it on its own.
# Register once per clone: the three lines under "Push scan setup" in
# scripts/README.md.
#
# Unlike .githooks/pre-push and the pre-commit step, a missing node refuses the
# push, with one line on stderr: a push is the last check before content goes
# public, so a scan that cannot run must not pass.
command -v node >/dev/null 2>&1 || { echo 'pre-push: node not found, private-content push scan cannot run, push refused' >&2; exit 1; }
exec node "$(dirname "$0")/../scripts/_lib/private-content.mjs" --push "$1"
