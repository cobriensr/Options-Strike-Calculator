#!/bin/bash
# PreToolUse hook (Bash, PowerShell, Monitor and Agent tools): the screen in front of readonly-agent-guard.mjs,
# which denies a read-only agent's shell writes (git, npm, gh, deploy and file writes) so a reviewer can't change
# what it reviews. Most calls never start Node (about 90 ms quiet, several hundred under load): this script exits
# for an Agent call with no "name" key, a call with no agent_type, an agent_type that isn't [A-Za-z0-9_-]+, an
# agent with no file in $CLAUDE_PROJECT_DIR/.claude/agents, and an agent that has every tool (no tools: line,
# `tools: *`, or Edit or Write named) and no disallowedTools: line. Everything else goes to the .mjs on stdin,
# which decides; the screen is looser than the .mjs and never denies.
# Register it in .claude/settings.json: matcher "Bash|PowerShell|Monitor|Agent", no "if" filter, timeout 30,
# "onFailure": "continue".
#
# Fails open, and always exits 0 (the .mjs prints the deny JSON itself): under heavy load, starting Git Bash took
# longer than the 30 s timeout, and a failing hook then blocked every shell call in every session (see
# no-verify-guard.sh). The project folder is $CLAUDE_PROJECT_DIR, or two folders up from this script.
#
# Spec: docs/superpowers/specs/2026-12-09-readonly-agent-guard-design.md ("Scope as built: the lighter version").

INPUT=$(cat)

re_agent_tool='"tool_name"[[:space:]]*:[[:space:]]*"Agent"'
re_name_key='"name"[[:space:]]*:'
re_agent_type='"agent_type"[[:space:]]*:[[:space:]]*"([A-Za-z0-9_-]+)"'

go() {
  printf '%s' "$INPUT" | node "$(dirname "$0")/readonly-agent-guard.mjs" 2>/dev/null
  exit 0
}

if [[ "$INPUT" =~ $re_agent_tool ]]; then
  [[ "$INPUT" =~ $re_name_key ]] || exit 0
  go
fi

[[ "$INPUT" =~ $re_agent_type ]] || exit 0
AGENT="${BASH_REMATCH[1]}"

PROJECT="${CLAUDE_PROJECT_DIR:-}"
[[ -n "$PROJECT" ]] || PROJECT=$(cd "$(dirname "$0")/../.." 2>/dev/null && pwd)
PROJECT="${PROJECT//\\//}"
FILE="$PROJECT/.claude/agents/$AGENT.md"
[[ -f "$FILE" ]] || exit 0

# The frontmatter only: from the first line, which must be ---, to the next --- line.
has_disallowed=0
has_tools=0
grants_writes=0 # `*` or Edit or Write named in the tools: line (whole names: TodoWrite is not Write)
started=0
while IFS= read -r line || [[ -n "$line" ]]; do
  line="${line%$'\r'}"
  if (( ! started )); then
    [[ "$line" == '---' ]] || exit 0
    started=1
    continue
  fi
  [[ "$line" == '---' ]] && break
  case "$line" in
    disallowedTools:*) has_disallowed=1 ;;
    tools:*)
      has_tools=1
      IFS=',' read -ra names <<< "${line#tools:}"
      for name in "${names[@]}"; do
        name="${name//[[:space:]]/}"
        name="${name//\[/}"
        name="${name//\]/}"
        name="${name//\"/}"
        name="${name//\'/}"
        [[ "$name" == Edit || "$name" == Write || "$name" == '*' ]] && grants_writes=1
      done
      ;;
  esac
done < "$FILE"

# A disallowedTools: line may take the writers away, and a block-list tools: line is not read here: the .mjs decides.
(( has_disallowed )) && go
(( ! has_tools || grants_writes )) && exit 0
go
