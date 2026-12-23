// Runs every registered signal over this window and the one before it.
// Pure orchestration: transcripts in, one result object out. output.mjs writes
// and summarises; report.mjs renders.
//
// A signal that throws, or returns something without a numeric `count`, does not
// stop the run. Its result becomes { failed: true, error }, the run still writes
// all three files, the section says the signal failed, and publish() exits non-zero so a
// broken signal is never mistaken for a quiet week. A signal that reads the
// result of one that failed fails too (reading it throws), rather than reporting
// zeros. A run that read no session in the window, or whose records are mostly of
// types the reader does not know, is also not a quiet week: review.readProblem says
// so, and publish() exits 3 for it as well. So is a failed backup check (lib/backup.mjs;
// it has no window, so it is not a signal): review.backupProblem.
//
// When the signals are done, finish() asks each one that finished for its proposals
// (lib/proposals.mjs). A failed signal is skipped; a proposer that throws is recorded.

import { loadRuns } from './transcripts.mjs';
import { reviewWindows } from './time.mjs';
import { excerpt } from './redact.mjs';
import { SIGNALS, checkRegistry } from './registry.mjs';
import { buildProposals } from './proposals.mjs';
import { NOT_REQUESTED, backupProblemOf } from './backup.mjs';

export const isFailed = (result) => result?.failed === true;

/** `results` as seen by a signal: reading the result of an entry that failed throws. */
function guarded(results) {
  return new Proxy(results, {
    get(target, prop) {
      const value = target[prop];
      if (isFailed(value))
        throw new Error(
          `needs the result of "${String(prop)}", which failed: ${value.error}`,
        );
      return value;
    },
  });
}

async function runSignal(signal, runs, window, ctx) {
  try {
    const result = await signal.run(runs, window, ctx);
    if (
      !result ||
      typeof result !== 'object' ||
      typeof result.count !== 'number' ||
      !Number.isFinite(result.count)
    ) {
      throw new Error('the result has no numeric count');
    }
    return result;
  } catch (err) {
    return failure('run', err);
  }
}

const failure = (stage, err) => ({
  failed: true,
  error: excerpt(
    `${stage} failed: ${err instanceof Error ? err.message : String(err)}`,
    300,
  ),
});

/**
 * Render and slim are signal code too, so they run under
 * the same protection as run(): a throw, or output the writer could not handle,
 * marks the signal failed instead of losing the whole report.
 *   slim   is per window: a throw (or a result that is not an object, or cannot be
 *          serialised, such as a circular one) fails that window.
 *   render takes both windows: a throw (or non-text) fails both, the error saying so.
 * The text and slimmed copies are kept on the review for report.mjs to use.
 */
function finish(review) {
  review.sections = {};
  review.slimmed = { current: {}, previous: {} };
  review.notes = {};
  for (const s of review.signals) {
    for (const window of ['current', 'previous']) {
      const result = review[window][s.name];
      if (isFailed(result)) continue;
      try {
        const slim = s.slim(result);
        if (!slim || typeof slim !== 'object')
          throw new Error('slim returned no object');
        JSON.stringify(slim); // throws on a circular value or a BigInt
        review.slimmed[window][s.name] = slim;
      } catch (err) {
        review[window][s.name] = failure('slim', err);
      }
    }
    if (isFailed(review.current[s.name]) || isFailed(review.previous[s.name]))
      continue;
    try {
      const body = s.render(
        review.current[s.name],
        review.previous[s.name],
        review,
      );
      if (typeof body !== 'string') throw new Error('render returned no text');
      review.sections[s.name] = body;
    } catch (err) {
      review.current[s.name] = failure('render', err);
      review.previous[s.name] = failure('render', err);
      continue;
    }
    // An optional note for the console line, beside the count. Same protection: a throw fails the signal.
    if (typeof s.note !== 'function') continue;
    try {
      // The console line is read by a model: a note is masked and cut to 120 characters whatever the signal put in it.
      const raw = s.note(review.current[s.name]);
      const note = typeof raw === 'string' ? excerpt(raw, 120) : '';
      if (note) review.notes[s.name] = note;
    } catch (err) {
      review.current[s.name] = failure('note', err);
    }
  }
  // Last, so a signal that failed at any stage above is skipped rather than proposed from.
  review.proposals = buildProposals(review);
}

const TAIL = 'Do not read this as a quiet week.';
const sum = (bag) => Object.values(bag).reduce((n, v) => n + v, 0);

/**
 * Whether the transcripts were read at all, as a sentence, or null. A run that read nothing looks exactly like a
 * week with nothing wrong in it (every count is zero), and a change in the transcript format, the likeliest way this
 * tool breaks, would look the same. So it is said, loudly, and the run exits 3 like a failed signal:
 *   no run has an event in the current window: either nothing ran, or the transcripts could not be read;
 *   records of unknown types outnumber the ones the reader understands: the format may have changed.
 */
export function readProblemOf({ runs, windows, counters }) {
  const problems = [];
  const inWindow = (ev) =>
    ev.ts >= windows.current.start && ev.ts < windows.current.end;
  if (!runs.some((run) => run.events.some(inWindow)))
    problems.push(
      'No session in this window was read: either nothing ran, or the transcripts could not be read.',
    );
  const unknown = sum(counters.unknownTypes);
  const understood = counters.understood + sum(counters.ignored);
  if (unknown > understood)
    problems.push(
      `Records of types this reader does not know outnumber the ones it does (${unknown} unknown, ${understood} understood): the transcript format may have changed.`,
    );
  return problems.length ? `${problems.join(' ')} ${TAIL}` : null;
}

/** Every { signal, window, error } that failed, in report order. */
export function failedSignals(review) {
  const failures = [];
  for (const s of review.signals) {
    for (const window of ['current', 'previous']) {
      const result = review[window][s.name];
      if (isFailed(result))
        failures.push({ signal: s.name, window, error: result.error });
    }
  }
  return failures;
}

/**
 * @param opts.root         the ~/.claude/projects folder
 * @param opts.projectName  project folder name (worktree siblings are included)
 * @param opts.since        YYYY-MM-DD (CT) or null for "the last 7 days"
 * @param opts.until        YYYY-MM-DD (CT) or null
 * @param opts.now          epoch ms
 * @param opts.ci           result of lib/ci.mjs fetchCiRuns(), or null
 * @param opts.backup       result of lib/backup.mjs fetchBackupStatus() (a result, or NOT_RUN inside the keep-clear
 *                          window), or null for "not requested". Not a signal: it has no window. A failed one is
 *                          review.backupProblem, which exits 3 like readProblem; not requested and not run do not.
 * @param opts.repoDir      the checkout whose CLAUDE.md rules are dated, or null
 * @param opts.claudeDir    the folder that holds the .claude/ a proposer reads (the main checkout), or null to use repoDir
 * @param opts.signals      the registry; defaults to lib/registry.mjs
 *
 * A signal gets { now, ci, results, root, projectName, repoDir, claudeDir, memo }. `claudeDir` is the
 * folder that holds the .claude/ to read (the option, else repoDir, else null: a worktree's .claude/ has no
 * skills but periscope's, so a signal that lists what is in it, such as the skills, reads it from here and not
 * from repoDir).
 * `memo` is a Map shared by the signal's two window computations, so work that does not depend
 * on the window (a wide read of older transcripts) is done once.
 */
export async function runReview({
  root,
  projectName,
  since = null,
  until = null,
  now,
  ci = null,
  backup = null,
  repoDir = null,
  claudeDir = null,
  signals = SIGNALS,
}) {
  const t0 = Date.now();
  checkRegistry(signals);
  const windows = reviewWindows({ since, until, now });
  const { runs, counters } = await loadRuns({
    root,
    projectName,
    fromMs: windows.previous.start,
    toMs: now,
  });
  const memo = new Map();
  const compute = async (window) => {
    const results = {};
    for (const s of signals)
      results[s.name] = await runSignal(s, runs, window, {
        now,
        ci,
        results: guarded(results),
        root,
        projectName,
        repoDir,
        claudeDir: claudeDir ?? repoDir,
        memo,
      });
    return results;
  };
  const current = await compute(windows.current);
  const previous = await compute(windows.previous);
  const review = {
    generatedAt: now,
    windows,
    runCount: runs.length,
    readProblem: readProblemOf({ runs, windows, counters }),
    counters,
    ci: ci
      ? {
          available: ci.available,
          note: ci.note,
          seconds: ci.seconds ?? null,
          runs: ci.runs.length,
          oldest: ci.oldest ?? null,
          truncated: ci.truncated === true,
        }
      : null,
    backup: backup ?? NOT_REQUESTED,
    backupProblem: backupProblemOf(backup),
    repoDir,
    claudeDir,
    root,
    projectName,
    signals,
    current,
    previous,
    seconds: 0,
  };
  finish(review);
  review.seconds = Math.round((Date.now() - t0) / 100) / 10;
  return review;
}
