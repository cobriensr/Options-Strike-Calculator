#!/usr/bin/env node
/**
 * Syntax check of the Claude Code tooling: every `.sh`, `.mjs`, `.js`, `.cjs`,
 * `.py` and `.json` file under `.claude/hooks/` and `.claude/scripts/`, and
 * `.claude/settings.json`, outside any `tests/` folder, parses. The rules live
 * in scripts/_lib/tooling-syntax.mjs.
 *
 * Run from anywhere in the repo: the root is `git rev-parse --show-toplevel`,
 * so a run from a subfolder still checks every file. It checks the tracked
 * files and the untracked ones git doesn't ignore.
 *
 * Every line it prints starts with `tooling syntax: `. First
 * `checking <n> files` on stdout, then one line per failing file on stderr,
 * then `<n> files, <k> failed` (stdout when k is 0, stderr otherwise); exit 1
 * when k > 0. Anything that stops the check as a whole (no tooling file found,
 * git failing, no Git Bash) prints one line and no total, and exits 1.
 */
import { chainShell } from './_lib/chain-shell.mjs';
import { git, gitEnv } from './_lib/git-run.mjs';
import {
  checkTooling,
  formatReport,
  listToolingFiles,
} from './_lib/tooling-syntax.mjs';

function main() {
  const root = git(['rev-parse', '--show-toplevel'], gitEnv()).trim();
  const shell = chainShell();
  const files = listToolingFiles(root);
  if (files.length === 0) {
    console.error(`tooling syntax: no tooling files found under ${root}`);
    return 1;
  }
  console.log(`tooling syntax: checking ${files.length} files`);
  const result = checkTooling({ root, shell, files });
  const { out, err } = formatReport(result);
  for (const line of out) console.log(line);
  for (const line of err) console.error(line);
  return result.failures.length > 0 ? 1 : 0;
}

try {
  process.exitCode = main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const [first = ''] = message.split('\n');
  console.error(`tooling syntax: ${first.trim() || 'failed'}`);
  process.exitCode = 1;
}
