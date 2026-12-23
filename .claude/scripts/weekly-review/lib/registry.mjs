// The signal registry: one entry per signal, in report order. This is the only
// place a new signal is wired in. Add the module under signals/, export a
// `signal` from it, and add one line below; nothing else changes.
//
// An entry is { name, title, run, render, slim }:
//   name    key in the results and in signals.json; unique
//   title   section heading in the report
//   run     (runs, window, ctx) -> result, or a promise of one. The result has a
//           numeric `count`.
//           ctx = { now, ci, results, root, projectName, repoDir, claudeDir, memo }:
//           `results` holds the results of the entries above this one for the same
//           window, so a signal can build on an earlier one (model-use reads the
//           stalls result). If that earlier entry failed, reading its result
//           throws, and so this entry fails too. `root` / `projectName` locate the
//           transcripts (and the project's memory folder, `<root>/<projectName>/memory`,
//           read-only); `repoDir` is the checkout, or null; `claudeDir` is the folder that holds
//           the .claude/ to read (the main checkout; repoDir when none was named; null with neither;
//           a worktree's .claude/ has no skills but periscope's, so list what is in it from here); `memo` is a Map shared
//           by this entry's two window computations, for work that does not depend
//           on the window (rule-efficacy and skill-use read older transcripts once).
//           Throwing, or returning no numeric `count`, marks the entry as failed for
//           that window: the run still writes all three files, the section says so, and
//           run.mjs exits non-zero (see lib/review.mjs). The same goes for render
//           (throws, or returns something that is not text) and slim (throws,
//           returns no object, or returns something JSON cannot serialise).
//   render  (current, previous, review) -> Markdown body (the heading is added)
//   slim    (result) -> JSON-safe copy for signals.json, long lists trimmed
//   note    optional. (result) -> a short string shown in brackets after the count on the
//           console line (rule-efficacy says how many rules are confident and how many
//           inconclusive). Empty or missing adds nothing; a throw fails the signal, as render does.
//   propose optional. (current, previous, review, ctx) -> { proposals, notes }, called once a signal
//           has finished in both windows (never on a failed one). `proposals` are objects for
//           makeProposal() in lib/proposal.mjs; `notes` say what it looked at and did not propose, and
//           why. ctx = { read(relPath), readMemory(file), memoryPath(file) }: read-only access to the
//           checkout and the memory folder. It builds text; it applies nothing. A throw fails the
//           proposals (recorded, run exits 3), not the signal. See lib/proposals.mjs.
//
// Runs carry what a matcher needs: `events` (use / result / assistant / user),
// and `texts` (assistant text), all capped. See lib/transcripts.mjs.

import { signal as stalls } from '../signals/stalls.mjs';
import { signal as corrections } from '../signals/corrections.mjs';
import { signal as repeats } from '../signals/repeats.mjs';
import { signal as flaky } from '../signals/flaky.mjs';
import { signal as modelUse } from '../signals/model-use.mjs';
import { signal as ruleEfficacy } from '../signals/rule-efficacy.mjs';
import { signal as skillUse } from '../signals/skill-use.mjs';

export const SIGNALS = [
  stalls,
  corrections,
  repeats,
  flaky,
  modelUse,
  ruleEfficacy,
  skillUse,
];

/** Throws on a malformed registry, so a bad entry fails loudly rather than as a blank section. */
export function checkRegistry(signals) {
  const names = new Set();
  for (const s of signals) {
    for (const key of ['run', 'render', 'slim']) {
      if (typeof s?.[key] !== 'function')
        throw new Error(`signal "${s?.name}" is missing ${key}()`);
    }
    if (
      typeof s.name !== 'string' ||
      !s.name ||
      typeof s.title !== 'string' ||
      !s.title
    )
      throw new Error('every signal needs a name and a title');
    if (names.has(s.name))
      throw new Error(`two signals are called "${s.name}"`);
    names.add(s.name);
  }
  return signals;
}
