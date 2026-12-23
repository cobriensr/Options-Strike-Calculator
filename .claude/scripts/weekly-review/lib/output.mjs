// Turns a finished review into files on disk and a console summary. run.mjs is
// the thin CLI around this; keeping it a function is what lets a test see the
// exit code a failed signal produces.

import { join } from 'node:path';
import { failedSignals, isFailed } from './review.mjs';
import { reviewFiles } from './report.mjs';
import { writeOutputs } from './writer.mjs';
import { backupLabel } from './backup.mjs';

export const EXIT_SIGNAL_FAILED = 3;

/**
 * Write report.md, signals.json and proposals.md to `outDir` through the one writer.
 * A signal that failed, a proposer that failed, a run that read no session (review.readProblem) or a failed backup check
 * (review.backupProblem) exits 3 after the files are written.
 * @returns {{ exitCode: number, out: string[], err: string[] }} lines for stdout and stderr
 */
export function publish(review, outDir) {
  writeOutputs(outDir, reviewFiles(review));
  const { proposals } = review;
  const out = [
    `weekly review written to ${join(outDir, 'report.md')} in ${review.seconds}s`,
    review.signals
      .map((s) =>
        isFailed(review.current[s.name])
          ? `${s.name} FAILED`
          : `${s.name} ${review.current[s.name].count}${review.notes[s.name] ? ` (${review.notes[s.name]})` : ''}`,
      )
      .join(' | '),
    `${proposals.proposals.length} proposal(s) in ${join(outDir, 'proposals.md')}${proposals.skipped.length ? `; ${proposals.skipped.length} signal(s) skipped because they failed` : ''}`,
    `backups ${backupLabel(review.backup)}`,
  ];
  const failures = failedSignals(review);
  const err = [
    ...(review.readProblem ? [review.readProblem] : []),
    ...(review.backupProblem ? [review.backupProblem] : []),
    ...failures.map(
      (f) =>
        `signal "${f.signal}" failed for ${f.window === 'current' ? 'this window' : 'the previous window'}: ${f.error}`,
    ),
    ...proposals.failed.map(
      (f) => `proposals from "${f.signal}" failed: ${f.error}`,
    ),
  ];
  return { exitCode: err.length ? EXIT_SIGNAL_FAILED : 0, out, err };
}
