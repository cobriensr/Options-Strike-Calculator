// Weekly review entry point.
//   node .claude/scripts/weekly-review/run.mjs [--since YYYY-MM-DD] [--until YYYY-MM-DD]
//                                              [--out <dir>] [--repo <checkout>] [--no-ci] [--no-backup]
// Default: the 7 days ending now, compared with the 7 days before.
// Writes <out>/report.md, <out>/signals.json and <out>/proposals.md; default <out> is
// docs/tmp/weekly-review/<date>/ under the main checkout (gitignored: they quote
// session text). Reads ~/.claude/projects; never writes there, and refuses an --out
// inside it. A proposal is text in proposals.md: nothing else is written, edited or applied.
//
// --repo <checkout>: the checkout whose git history dates the CLAUDE.md rules (`git log -L`),
// whose CLAUDE.md a proposal reads, and which a `git stash` is compared with; default is the
// main checkout this file lives in. It does not need a complete .claude/ (a worktree holds only the
// tracked part: no skills but periscope's, no local state): the agent definitions and hooks a
// proposal reads always come from the main checkout.
//
// --no-backup: skip the backup freshness check. By default the run asks the strike_exposures backup script for its
// read-only `status` (about a minute) and exits 3 if a trading day in the table has no file in R2 (lib/backup.mjs).
// On a weekday between 13:00 and 23:00 UTC it is not run at all (production reads are kept clear): exit 0, said so.
//
// Hidden test flags: --root <projects dir>, --project <folder name>, --now <ISO>,
// --claude-root <folder whose .claude/ proposals read; default the main checkout>,
// --backup-stub <node script run instead of the backup script's status>.

import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runReview } from './lib/review.mjs';
import { publish } from './lib/output.mjs';
import { fetchBackupStatus } from './lib/backup.mjs';
import { fetchCiRuns } from './lib/ci.mjs';
import { assertNotUnder } from './lib/paths.mjs';
import { excerpt } from './lib/redact.mjs';
import { ctDate, reviewWindows } from './lib/time.mjs';

// What this prints is read by a model, so any line that carries text it did not write itself (an argument, an
// error message, a signal's note) is masked and cut. The lines publish() returns are masked at their source.
const say = (text) => excerpt(text, 300);

const here = dirname(fileURLToPath(import.meta.url));
const checkout = resolve(here, '..', '..', '..'); // .claude/scripts/weekly-review -> checkout root

const { values } = parseArgs({
  options: {
    since: { type: 'string' },
    until: { type: 'string' },
    out: { type: 'string' },
    'no-ci': { type: 'boolean', default: false },
    'no-backup': { type: 'boolean', default: false },
    'backup-stub': { type: 'string' },
    root: { type: 'string' },
    project: { type: 'string' },
    now: { type: 'string' },
    repo: { type: 'string' },
    'claude-root': { type: 'string' },
  },
});

const now = values.now ? Date.parse(values.now) : Date.now();
if (!Number.isFinite(now)) {
  console.error(say(`bad --now "${values.now}"`));
  process.exit(2);
}

const projectsDir = join(homedir(), '.claude', 'projects');
const root = values.root ?? projectsDir;
if (values.out) {
  try {
    assertNotUnder(values.out, [root, projectsDir]);
  } catch (err) {
    console.error(say(err.message));
    process.exit(2);
  }
}

try {
  // CI history is asked for from the start of the previous window, so both windows of the comparison are covered.
  const ci = values['no-ci']
    ? null
    : fetchCiRuns({
        cwd: checkout,
        since: reviewWindows({
          since: values.since ?? null,
          until: values.until ?? null,
          now,
        }).previous.start,
      });
  // The backup check runs from the main checkout: the venv, the script and its .env.local are there. It is held back
  // (not run, exit 0) on weekdays 13:00-23:00 UTC. That is judged on the clock as the check starts: the CI fetch above
  // can take a minute, so the `now` captured at startup may already be stale. --now stays the only override.
  const stub = values['backup-stub']
    ? { command: process.execPath, args: [resolve(values['backup-stub'])] }
    : {};
  const backup = values['no-backup']
    ? null
    : fetchBackupStatus({
        cwd: checkout,
        now: values.now ? now : Date.now(),
        ...stub,
      });
  const review = await runReview({
    root,
    projectName: values.project ?? 'F--dev-strike-calculator',
    since: values.since ?? null,
    until: values.until ?? null,
    now,
    ci,
    backup,
    repoDir: values.repo ? resolve(values.repo) : checkout,
    claudeDir: values['claude-root']
      ? resolve(values['claude-root'])
      : checkout,
  });
  const outDir = resolve(
    values.out ??
      join(
        checkout,
        'docs',
        'tmp',
        'weekly-review',
        ctDate(review.windows.current.end),
      ),
  );
  const { exitCode, out, err } = publish(review, outDir);
  for (const line of out) console.log(line);
  for (const line of err) console.error(line);
  // All three files are written even when a signal failed; the exit code says it was not a quiet week.
  if (exitCode !== 0) process.exit(exitCode);
} catch (err) {
  console.error(
    say(
      `weekly review failed: ${err instanceof Error ? err.message : String(err)}`,
    ),
  );
  process.exit(1);
}
