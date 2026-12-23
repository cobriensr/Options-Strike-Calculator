// CI history for the flaky-test signal: `gh run list`, only if it answers in
// under a minute. Never throws: a missing or slow gh becomes a note in the report.
//
// It asks for every run created since the start of the comparison window (the previous one), not for the
// latest N: a fixed N reached back only half of the two windows on a busy fortnight, and the report compared
// the weeks as if both were whole. The date goes to `gh run list --created ">=YYYY-MM-DD"` (a GitHub search
// qualifier; `gh run list --help` documents `--created date`). Checked 2026-11-06: that form returned all 662
// runs of a fortnight in about 15 s. The result carries `oldest` (when the oldest run was created) and
// `truncated` (the limit was reached, so older runs may be missing) so the report can say what it covers.

import { spawnSync } from 'node:child_process';

const CI_TIMEOUT_MS = 60_000;
const FIELDS =
  'attempt,conclusion,createdAt,databaseId,headSha,workflowName,event,status';
// GitHub cuts a `--created` search at 1,000 results whatever `--limit` says: measured 2026-11-06, `--limit 2000 --created
// ">=2026-05-19"` returned exactly 1,000 runs where the unfiltered list had 1,987 in that range. A higher limit is never
// reached, so `truncated` could never be true and the report would print an incomplete fortnight as a whole one.
export const CI_LIMIT = 1000;

/** The arguments for `gh run list`: everything created on or after the UTC date of `since` (epoch ms), up to `limit`. */
export function ghArgs({ since = null, limit = CI_LIMIT } = {}) {
  const args = ['run', 'list', '--limit', String(limit)];
  if (since !== null)
    args.push('--created', `>=${new Date(since).toISOString().slice(0, 10)}`);
  return [...args, '--json', FIELDS];
}

/** The runs in gh's JSON, when the oldest was created (epoch ms, or null for none) and whether the limit was reached. Throws on anything that is not a list. */
export function readRuns(stdout, limit = CI_LIMIT) {
  const runs = JSON.parse(stdout);
  if (!Array.isArray(runs)) throw new Error('not a list');
  const times = runs
    .map((r) => Date.parse(r?.createdAt))
    .filter(Number.isFinite);
  return {
    runs,
    oldest: times.length ? Math.min(...times) : null,
    truncated: runs.length >= limit,
  };
}

/**
 * @param since  epoch ms: the start of the previous window; runs created before its UTC date are not asked for
 * @returns {{ available: boolean, note: string|null, runs: object[], seconds: number, oldest: number|null, truncated: boolean }}
 */
export function fetchCiRuns({
  cwd,
  since = null,
  timeoutMs = CI_TIMEOUT_MS,
} = {}) {
  const t0 = Date.now();
  const r = spawnSync('gh', ghArgs({ since }), {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  const seconds = Math.round((Date.now() - t0) / 100) / 10;
  const none = (note) => ({
    available: false,
    note,
    runs: [],
    seconds,
    oldest: null,
    truncated: false,
  });
  if (r.error) {
    const why =
      r.error.code === 'ENOENT'
        ? 'gh is not installed'
        : r.error.code === 'ETIMEDOUT'
          ? `gh run list took longer than ${timeoutMs / 1000}s`
          : `gh failed to start (${r.error.code ?? r.error.message})`;
    return none(`CI history skipped: ${why}`);
  }
  if (r.status !== 0)
    return none(`CI history skipped: gh run list exited ${r.status}`);
  try {
    return { available: true, note: null, seconds, ...readRuns(r.stdout) };
  } catch {
    return none('CI history skipped: gh run list did not return JSON');
  }
}
