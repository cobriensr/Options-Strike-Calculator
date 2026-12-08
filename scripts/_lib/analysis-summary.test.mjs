// @vitest-environment node

/**
 * Tests for scripts/_lib/analysis-summary.mjs: the text the backfill script
 * (scripts/backfill-analysis-embeddings.mjs) embeds for an `analyses` row. It
 * must read the same as the text the app embeds for the same day
 * (buildAnalysisSummary in api/_lib/embeddings.ts, fed by the fetch-outcomes
 * cron), or a re-embedded day lands somewhere else in the vector space than
 * one analysed live. The two copies drifted once: Neon returns the DECIMAL
 * columns as strings with their trailing zeros ('18.50'), the app passes
 * numbers (18.5), and the script printed what it was given.
 */

import { describe, expect, it, vi } from 'vitest';

// embeddings.ts reaches the database, the logger and Sentry (whose module
// initialises the SDK on import); the summary builder uses none of them.
vi.mock('../../api/_lib/db.js', () => ({ getDb: vi.fn() }));
vi.mock('../../api/_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../api/_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn(), captureMessage: vi.fn() },
  metrics: { increment: vi.fn() },
}));

import { buildAnalysisSummary } from '../../api/_lib/embeddings.js';
import { buildSummary } from './analysis-summary.mjs';

/**
 * An `analyses` row as the script's SELECT returns it through the Neon
 * driver: DECIMAL columns (`spx`, `vix`, `vix1d`, `settlement`) as strings,
 * the INTEGER `suggested_delta` as a number, `date` already a string
 * (`TO_CHAR`), and the joined columns null when there is no join row.
 */
function dbRow(overrides = {}) {
  return {
    id: 7,
    date: '2026-03-24',
    mode: 'entry',
    structure: 'IRON CONDOR',
    confidence: 'HIGH',
    suggested_delta: 8,
    spx: '5700.00',
    vix: '18.50',
    vix1d: '15.00',
    hedge: 'NO HEDGE',
    entry_time: '9:05 AM',
    vix_term_signal: 'contango',
    regime_zone: 'positive',
    dow_label: 'Tuesday',
    settlement: '5730.00',
    was_correct: false,
    ...overrides,
  };
}

/**
 * What the app embeds for the same row: the fetch-outcomes cron's mapping in
 * enrichAnalysisEmbeddings, which coerces each DECIMAL with Number() before
 * buildAnalysisSummary sees it.
 */
function appSummary(row) {
  return buildAnalysisSummary({
    date: row.date,
    mode: row.mode,
    vix: row.vix == null ? null : Number(row.vix),
    vix1d: row.vix1d == null ? null : Number(row.vix1d),
    spx: row.spx == null ? null : Number(row.spx),
    structure: row.structure,
    confidence: row.confidence,
    suggestedDelta:
      row.suggested_delta == null ? null : Number(row.suggested_delta),
    hedge: row.hedge ?? null,
    vixTermShape: row.vix_term_signal ?? null,
    gexRegime: row.regime_zone ?? null,
    dayOfWeek: row.dow_label ?? null,
    settlement: row.settlement == null ? null : Number(row.settlement),
    wasCorrect: row.was_correct == null ? null : Boolean(row.was_correct),
  });
}

describe('buildSummary', () => {
  it('prints the DECIMAL strings without their trailing zeros, as the app does', () => {
    const row = dbRow();

    expect(buildSummary(row)).toBe(
      'date:2026-03-24 | mode:entry | VIX:18.5 | VIX1D:15 | SPX:5700 | term:contango | GEX:positive | dow:Tuesday | structure:IRON CONDOR | delta:8 | confidence:HIGH | hedge:NO HEDGE | settlement:5730 | correct:no',
    );
    expect(buildSummary(row)).toBe(appSummary(row));
  });

  it('reads a row of all nulls like the app: only the always-present fields', () => {
    const row = dbRow({
      suggested_delta: null,
      spx: null,
      vix: null,
      vix1d: null,
      hedge: null,
      vix_term_signal: null,
      regime_zone: null,
      dow_label: null,
      settlement: null,
      was_correct: null,
    });

    expect(buildSummary(row)).toBe(
      'date:2026-03-24 | mode:entry | structure:IRON CONDOR | confidence:HIGH',
    );
    expect(buildSummary(row)).toBe(appSummary(row));
  });

  it('leaves out an empty hedge, like the app', () => {
    const row = dbRow({ hedge: '' });

    expect(buildSummary(row)).not.toContain('hedge:');
    expect(buildSummary(row)).toBe(appSummary(row));
  });

  it('keeps a zero figure and a true was_correct, like the app', () => {
    // 0 is not null: the VIX1D, delta and settlement fields stay, and the
    // "not truthy" fields (term, GEX, dow, hedge) are the only ones an empty
    // value drops. VIX1D is a number 0 here (a driver that parses DECIMAL
    // would send one), since the string '0.00' is truthy either way.
    const row = dbRow({
      vix1d: 0,
      suggested_delta: 0,
      settlement: '0.00',
      was_correct: true,
    });

    expect(buildSummary(row)).toContain('VIX1D:0 | ');
    expect(buildSummary(row)).toContain('delta:0 | ');
    expect(buildSummary(row)).toContain('settlement:0 | correct:yes');
    expect(buildSummary(row)).toBe(appSummary(row));
  });

  it('agrees with the app when the DECIMAL strings carry no trailing zeros', () => {
    const row = dbRow({
      vix: '18.5',
      vix1d: '15',
      spx: '5700.25',
      settlement: '5730.5',
    });

    expect(buildSummary(row)).toContain('VIX:18.5 | VIX1D:15 | SPX:5700.25 | ');
    expect(buildSummary(row)).toBe(appSummary(row));
  });
});
