// Markdown and JSON for one review. The sections come from the signal registry
// (each signal renders its own: count, change from the window before, three
// worst with file:line references); this file adds the header, the failure
// notices and the reading notes.
//
// Nothing here masks: reviewFiles() returns { name: content } and the one writer
// (lib/writer.mjs) masks every file on the way out. proposals.md is one of them.

import { ctDate, ctStamp } from './time.mjs';
import { failedSignals, isFailed } from './review.mjs';
import { renderProposals } from './proposals.mjs';
import { NOT_REQUESTED, renderBackups } from './backup.mjs';

const WINDOW_LABEL = {
  current: 'this window',
  previous: 'the previous window',
};

function readNotes(review) {
  const c = review.counters;
  const lines = ['## Reading notes', ''];
  lines.push(
    `Read ${c.files} transcript file(s), ${c.lines} lines, ${review.runCount} runs with events in range, in ${review.seconds}s.`,
  );
  const skipped = [];
  if (c.malformed) skipped.push(`${c.malformed} malformed line(s)`);
  if (c.badShape)
    skipped.push(`${c.badShape} record(s) with an unexpected shape`);
  if (c.noTimestamp)
    skipped.push(`${c.noTimestamp} message record(s) without a timestamp`);
  if (c.unreadable)
    skipped.push(
      `${c.unreadable} transcript file(s) that vanished or were locked while reading`,
    );
  const unknownTypes = Object.entries(c.unknownTypes);
  const unknownBlocks = Object.entries(c.unknownBlocks);
  if (unknownTypes.length)
    skipped.push(
      `unknown record types: ${unknownTypes.map(([k, v]) => `${k} x${v}`).join(', ')}`,
    );
  if (unknownBlocks.length)
    skipped.push(
      `unknown content block types: ${unknownBlocks.map(([k, v]) => `${k} x${v}`).join(', ')}`,
    );
  lines.push(
    skipped.length
      ? `Skipped and counted, not fatal: ${skipped.join('; ')}.`
      : 'Nothing skipped.',
  );
  lines.push('');
  // Canary: approval waits are proven by the permission decision on a tool result. If the
  // harness renamed that field the count drops to zero while results keep arriving.
  lines.push(
    `Tool results read: ${c.toolResults}, of which ${c.toolResultsWithDecision} carry a permission decision.`,
  );
  if (c.toolResults > 0 && c.toolResultsWithDecision === 0) {
    lines.push(
      '**Warning: no tool result carries a permission decision.** The field may have been renamed. Approval waits below are then inferred from release timing and ask-rule commands only.',
    );
  }
  lines.push('');
  return lines.join('\n');
}

function section(review, s, index) {
  const head = `## ${index + 1}. ${s.title}\n\n`;
  const failed = ['current', 'previous'].filter((w) =>
    isFailed(review[w][s.name]),
  );
  // The body was rendered, under the same protection as run(), when the review finished.
  if (failed.length === 0) return head + review.sections[s.name];
  const why = failed
    .map((w) => `${WINDOW_LABEL[w]}: ${review[w][s.name].error}`)
    .join('; ');
  return `${head}**This signal failed, so there is no count for it.** ${why}\n`;
}

export function renderReport(review) {
  const w = review.windows;
  const failures = failedSignals(review);
  const failedNames = [...new Set(failures.map((f) => f.signal))];
  const header = [
    `# Weekly review, ${ctDate(w.current.start)} to ${ctDate(w.current.end)}`,
    '',
    `This window: ${ctStamp(w.current.start)} to ${ctStamp(w.current.end)}. Compared with ${ctStamp(w.previous.start)} to ${ctStamp(w.previous.end)}. Generated ${ctStamp(review.generatedAt)}.`,
    '',
    'This file quotes session text, masked for credential-looking strings. It lives under `docs/tmp/` (gitignored): keep it there.',
    '',
    ...(review.readProblem ? [`**${review.readProblem}**`, ''] : []),
    ...(review.backupProblem ? [`**${review.backupProblem}**`, ''] : []),
    ...(failedNames.length
      ? [
          `**${failedNames.length} signal(s) failed: ${failedNames.join(', ')}.** A failed signal has no count; its section says why. This is not a quiet week.`,
          '',
        ]
      : []),
  ].join('\n');
  const sections = review.signals.map((s, i) => section(review, s, i));
  // Not a numbered signal: the backup check has no window, so it sits after them, beside the reading notes.
  const backups = `## Backups\n\n${renderBackups(review.backup ?? NOT_REQUESTED)}`;
  return [header, ...sections, backups, readNotes(review)].join('\n');
}

/**
 * A JSON-safe copy of the review, counts and examples with long lists trimmed: a record to check the report's
 * figures against. Nothing in the tool reads it (proposals are built in memory from the signal results). A failed
 * signal is recorded as { failed, error } with no count.
 */
export function summarise(review) {
  // slim() was run, under the same protection as run(), when the review finished.
  const side = (window) =>
    Object.fromEntries(
      review.signals.map((s) => [
        s.name,
        isFailed(review[window][s.name])
          ? review[window][s.name]
          : review.slimmed[window][s.name],
      ]),
    );
  return {
    generatedAt: review.generatedAt,
    windows: review.windows,
    counters: review.counters,
    ci: review.ci,
    backup: review.backup ?? NOT_REQUESTED,
    failures: failedSignals(review),
    current: side('current'),
    previous: side('previous'),
  };
}

/** The files a review produces, as { name: content } for the writer: Markdown text and a JSON value. */
export function reviewFiles(review) {
  return {
    'report.md': renderReport(review),
    'signals.json': summarise(review),
    'proposals.md': renderProposals(review.proposals, review),
  };
}
