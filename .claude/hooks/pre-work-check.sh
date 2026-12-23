#!/usr/bin/env bash
# UserPromptSubmit hook — emits a one-line pre-work reminder on every prompt.
# Keep it short: the full rules are in ~/.claude/CLAUDE.md (the owner's user-level
# file, not published) and the project CLAUDE.md, which every session already loads.

cat <<'EOF'
Substantial work requests only: load a matching skill first, run independent read-only agents in parallel, and run implementers one at a time. Questions and conversation need none of this.
EOF
