#!/usr/bin/env node
// PreToolUse hook (Bash and PowerShell): a command that pipes a git or gate step and
// then chains on with && is DENIED. The chain sees the exit code of the last command in
// the pipe, so `npm run review | tail -3 && git commit ...` commits after a failed review.
//
// It asks the same matcher the weekly review counts with (pipeHidesExitCode), so the
// hook and the report agree on what a hidden exit code is.
// Fails open: if the matcher cannot be loaded or the payload cannot be read, the command
// runs. Register pipe-exit-guard.sh, not this file: it starts Node only for a command that
// holds a pipe and then &&. Register it with "onFailure": "continue" (see no-verify-guard.sh
// for why).
//
// Deny, not ask: auto mode may settle an "ask" without showing a prompt.

import { readFileSync } from 'node:fs';

const REASON =
  "pipe-exit-guard: this command pipes a git or gate step and then chains on with &&, so the pipe hides the step's exit code and the chain carries on after a failure. Run the step bare, or use set -o pipefail, or check ${PIPESTATUS[0]}.";

try {
  const payload = JSON.parse(readFileSync(0, 'utf8'));
  const command = payload?.tool_input?.command;
  if (typeof command === 'string' && command.includes('|')) {
    const { pipeHidesExitCode } = await import(
      new URL('../scripts/weekly-review/lib/matchers.mjs', import.meta.url)
    );
    if (pipeHidesExitCode(command)) {
      process.stdout.write(
        `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: REASON } })}\n`,
      );
    }
  }
} catch {
  // fail open
}
process.exit(0);
