// Proposals for one review: what each signal suggests changing, and the file that
// says so. Reads (the signal results, and a few target files to see whether a rule
// is already written down); writes nothing. proposals.md goes out through the one
// writer like the other files, and nothing the tool runs edits memory, CLAUDE.md,
// hooks, settings or skills: a proposal is text for the owner to approve.
//
// A signal may define propose(current, previous, review, ctx) -> { proposals, notes }:
//   proposals  objects for makeProposal() (lib/proposal.mjs); the signal name is filled in
//   notes      lines saying what it looked at and did not propose, and why
//   ctx        { read(relPath) -> text | null (CLAUDE.md from the checkout `--repo` names; a `.claude/` path from
//              the main checkout that holds this tool, see checkoutReader), readMemory(file) -> text | null
//              (in the memory folder), memoryPath(file) -> the path to print }. Both readers are read-only.
// A signal with no propose() proposes nothing. A signal that failed in either window
// is skipped: nothing is built from a count that does not exist. A propose() that
// throws, or returns the wrong shape, is recorded as failed, none of its proposals
// are kept, and the run exits non-zero like a failed signal.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { excerpt } from './redact.mjs';
import { ref } from './format.mjs';
import { ctDate, ctStamp } from './time.mjs';
import { makeProposal, mergeProposals } from './proposal.mjs';

const failedResult = (r) => r?.failed === true;

/** A reader of text files under `dir`: the text, or null for no folder or an unreadable file. Read-only. */
function reader(dir) {
  return (rel) => {
    if (!dir) return null;
    try {
      return readFileSync(join(dir, rel), 'utf8');
    } catch {
      return null;
    }
  };
}

/**
 * Where a proposer's files come from. A worktree holds only the tracked part of `.claude/` (no skills but
 * periscope's), and a checkout older than that tracking has none at all: a `--repo <checkout>` can have CLAUDE.md
 * and git history but not the agent definitions or hooks, and a proposal built from its missing files said
 * "the implementer definition does not forbid them" as fact. So a `.claude/*` path is always read from the folder that
 * holds this tool's own `.claude/` (review.claudeDir, the main checkout), and everything else (CLAUDE.md) from the
 * checkout `--repo` names. With no claudeDir (a caller that only gave a checkout) both come from the checkout.
 */
function checkoutReader(review) {
  const fromRepo = reader(review.repoDir);
  const fromClaude = reader(review.claudeDir ?? review.repoDir);
  return (rel) =>
    rel.startsWith('.claude/') ? fromClaude(rel) : fromRepo(rel);
}

/** @returns {{ proposals: object[], skipped: {signal, reason}[], failed: {signal, error}[], notes: Record<string, string[]> }} */
export function buildProposals(review) {
  const ctx = {
    read: checkoutReader(review),
    readMemory: reader(
      review.root && review.projectName
        ? join(review.root, review.projectName, 'memory')
        : null,
    ),
    memoryPath: (file) =>
      `~/.claude/projects/${review.projectName}/memory/${file}`,
  };
  const collected = [];
  const skipped = [];
  const failed = [];
  const notes = {};
  for (const s of review.signals) {
    const windows = ['current', 'previous'].filter((w) =>
      failedResult(review[w][s.name]),
    );
    if (windows.length) {
      skipped.push({
        signal: s.name,
        reason: `the signal failed (${windows.map((w) => (w === 'current' ? 'this window' : 'the previous window')).join(' and ')}), so nothing was built from it`,
      });
      continue;
    }
    if (typeof s.propose !== 'function') {
      notes[s.name] = ['this signal has no proposer'];
      continue;
    }
    try {
      const out = s.propose(
        review.current[s.name],
        review.previous[s.name],
        review,
        ctx,
      );
      if (!out || !Array.isArray(out.proposals) || !Array.isArray(out.notes))
        throw new Error('propose() must return { proposals: [], notes: [] }');
      const made = out.proposals.map((p) =>
        makeProposal({ signal: s.name, ...p }),
      );
      collected.push(...made);
      notes[s.name] = out.notes.map((n) => excerpt(n, 400));
    } catch (err) {
      failed.push({
        signal: s.name,
        error: excerpt(
          `propose failed: ${err instanceof Error ? err.message : String(err)}`,
          300,
        ),
      });
    }
  }
  return { proposals: mergeProposals(collected), skipped, failed, notes };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function renderOne(p, index) {
  const lines = [`## P${index + 1}. ${p.title}`, ''];
  lines.push(
    `- **Change:** ${p.kind}, ${p.action === 'create' ? 'new file' : 'edit'} \`${p.target}\``,
  );
  lines.push(`- **From:** ${p.signals.join(', ')}`);
  lines.push('');
  lines.push(`**Why.** ${p.why}`);
  lines.push('');
  lines.push('**Evidence.**');
  for (const e of p.evidence) lines.push(`- ${e}`);
  // A reference with and without the project folder prefix is one reference once it is printed.
  if (p.refs.length)
    lines.push(
      `- References: ${[...new Set(p.refs.map((r) => ref(r)))].join(', ')}`,
    );
  lines.push('');
  lines.push('```diff', p.diff, '```', '');
  if (p.register) lines.push(`**Register it.** ${p.register}`, '');
  if (p.followUp.length)
    lines.push('**Goes with it.**', ...p.followUp.map((f) => `- ${f}`), '');
  if (p.caveats.length)
    lines.push(
      '**Read before approving.**',
      ...p.caveats.map((c) => `- ${c}`),
      '',
    );
  return lines.join('\n');
}

export function renderProposals(set, review) {
  const w = review.windows;
  const out = [
    `# Weekly review proposals, ${ctDate(w.current.start)} to ${ctDate(w.current.end)}`,
    '',
    `Generated ${ctStamp(review.generatedAt)} from the signals in \`report.md\`, in the same folder. **Nothing in this file has been applied.** Each proposal is a diff or a stub to approve, edit or reject. An approved one is applied in a normal session, through the usual review loop. A proposal is built only from a signal that finished: a failed signal is listed as skipped. This file quotes session text, masked for credential-looking strings; it lives under \`docs/tmp/\` (gitignored): keep it there.`,
    '',
  ];
  const considered =
    review.signals.length - set.skipped.length - set.failed.length;
  if (review.readProblem && set.proposals.length === 0) {
    // Not "no proposals this week": nothing was read, so nothing was looked at.
    out.push(`**${review.readProblem}**`, '');
  } else if (set.proposals.length === 0) {
    out.push(
      `**No proposals this week.** ${considered} of ${review.signals.length} signals were looked at, and none gave a confident reason to change anything; the last section says what each found and why it was not turned into a proposal. A short file is the right result when the evidence is thin: a proposal is never added to fill the page.`,
      '',
    );
  } else {
    if (review.readProblem) out.push(`**${review.readProblem}**`, '');
    out.push(
      `**${plural(set.proposals.length, 'proposal')}** from ${considered} of ${review.signals.length} signals. The last section says what the other signals found and why they did not become proposals.`,
      '',
    );
  }
  // The backup check proposes nothing, but a failed one is not a quiet week, whatever the proposals say.
  if (review.backupProblem) out.push(`**${review.backupProblem}**`, '');
  if (set.skipped.length)
    out.push(
      `**${plural(set.skipped.length, 'signal')} skipped because ${set.skipped.length === 1 ? 'it' : 'they'} failed: ${set.skipped.map((s) => s.signal).join(', ')}.** Nothing was proposed from ${set.skipped.length === 1 ? 'it' : 'them'}. This is not a quiet week.`,
      '',
    );
  if (set.failed.length)
    out.push(
      `**${plural(set.failed.length, 'proposer')} failed: ${set.failed.map((f) => f.signal).join(', ')}.** None of ${set.failed.length === 1 ? 'its' : 'their'} proposals are in this file. This is not a quiet week.`,
      '',
    );
  set.proposals.forEach((p, i) => out.push(renderOne(p, i)));

  out.push('## Where each signal landed', '');
  for (const s of review.signals) {
    const skip = set.skipped.find((x) => x.signal === s.name);
    const fail = set.failed.find((x) => x.signal === s.name);
    if (skip) {
      out.push(`- **${s.title}**: skipped. ${skip.reason}.`);
      continue;
    }
    if (fail) {
      out.push(`- **${s.title}**: the proposer failed. ${fail.error}`);
      continue;
    }
    const made = set.proposals
      .map((p, i) => (p.signals.includes(s.name) ? `P${i + 1}` : null))
      .filter(Boolean);
    const lead = made.length
      ? `${made.join(', ')} proposed.`
      : 'nothing to propose.';
    out.push(
      `- **${s.title}**: ${[lead, ...(set.notes[s.name] ?? [])].join(' ')}`,
    );
  }
  out.push('');
  return out.join('\n');
}
