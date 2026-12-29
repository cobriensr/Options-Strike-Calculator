/**
 * The shell npm runs the `review:steps` chain under, for the code that has to
 * run a command the way the chain does: the gate's own tests (through
 * review-gate.fixtures.mjs and gate-runner.test.mjs) and the syntax check of
 * the Claude Code tooling (tooling-syntax.mjs), which runs `bash -n` and Python
 * through it, so it finds the same bash and `python3` the hooks do. Never
 * PowerShell's `bash`, which is WSL.
 *
 * Node builtins only, like the other gate modules.
 */
import { existsSync } from 'node:fs';

/** The shell npm runs `review:steps` under: Git Bash on Windows, as npm uses. */
export function chainShell() {
  const fromNpm = process.env.npm_config_script_shell;
  if (fromNpm) return fromNpm;
  const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
  if (process.platform !== 'win32') return '/bin/bash';
  if (!existsSync(gitBash)) throw new Error(`no Git Bash at ${gitBash}`);
  return gitBash;
}
