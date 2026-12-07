// @vitest-environment node

import { describe, it, expect, vi } from 'vitest';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { engineerFlowFeatures } from '../_lib/build-features-flow.js';
import type { FeatureRow, FlowRow } from '../_lib/build-features-types.js';

// ── Fixtures ─────────────────────────────────────────────────
//
// 2026-04-15 is EDT (UTC-4), so the first checkpoint (t1, 600 min = 10:00 ET)
// is 14:00 UTC. The tolerance around a checkpoint is 5 minutes.

const DATE = '2026-04-15';
const T1 = '2026-04-15T14:00:00.000Z';

function flow(
  source: string,
  ncp: string | null,
  npp: string | null,
  timestamp = T1,
): FlowRow {
  return { timestamp, source, ncp, npp };
}

/** Run the engineer over `rows` and hand back the features it wrote. */
async function engineer(rows: FlowRow[]): Promise<FeatureRow> {
  const sql = vi.fn().mockResolvedValue(rows);
  const features: FeatureRow = {};
  await engineerFlowFeatures(
    sql as unknown as NeonQueryFunction<false, false>,
    DATE,
    features,
  );
  return features;
}

// ── Flow agreement ───────────────────────────────────────────

describe('flow_agreement', () => {
  it.each([
    ['a null npp', flow('spx_flow', '500', null)],
    ['a null ncp', flow('spx_flow', null, '100')],
  ])('leaves out a source with %s', async (_name, incomplete) => {
    // Without the guard the incomplete spx_flow row would count as a third
    // bullish source.
    const features = await engineer([
      incomplete,
      flow('spy_flow', '300', '100'),
      flow('qqq_flow', '200', '100'),
    ]);

    expect(features.flow_agreement_t1).toBe(2);
  });

  it('counts a zero ncp for neither side', async () => {
    const features = await engineer([
      flow('spx_flow', '0', '5'),
      flow('spy_flow', '0', '5'),
    ]);

    expect(features.flow_agreement_t1).toBe(0);
  });

  it('takes the larger of the bullish and bearish counts', async () => {
    const features = await engineer([
      flow('spx_flow', '-4', '1'),
      flow('spy_flow', '-3', '1'),
      flow('qqq_flow', '-2', '1'),
      flow('market_tide', '9', '1'),
    ]);

    expect(features.flow_agreement_t1).toBe(3);
  });
});

// ── ETF tide divergence ──────────────────────────────────────

describe('etf_tide_divergence', () => {
  it.each([
    ['net flow up, ETF tide down', '10', '-5', true],
    ['net flow down, ETF tide up', '-10', '5', true],
    ['both up', '10', '5', false],
    ['both down', '-10', '-5', false],
  ])('is %s → %s', async (_name, netNcp, etfNcp, expected) => {
    const features = await engineer([
      flow('spy_flow', netNcp, '1'),
      flow('spy_etf_tide', etfNcp, '1'),
    ]);

    expect(features.etf_tide_divergence_t1).toBe(expected);
  });

  it.each([
    [
      'the net-flow candle has a null ncp',
      [flow('spy_flow', null, '10'), flow('spy_etf_tide', '-5', '1')],
    ],
    [
      'the ETF candle has a null ncp',
      [flow('spy_flow', '10', '1'), flow('spy_etf_tide', null, '1')],
    ],
    ['the ETF candle is missing', [flow('spy_flow', '10', '1')]],
    ['the net-flow candle is missing', [flow('spy_etf_tide', '-5', '1')]],
  ])('is null when %s', async (_name, rows) => {
    // Not `false`: an unreadable side is no answer, and a row that says
    // "no divergence" would be a claim.
    const features = await engineer(rows);

    expect(features.etf_tide_divergence_t1).toBeNull();
  });
});

// ── NCP - NPP gap on SPX flow ────────────────────────────────

describe('ncp_npp_gap_spx', () => {
  it('is ncp minus npp for the spx_flow candle at the checkpoint', async () => {
    const features = await engineer([flow('spx_flow', '40', '10')]);

    expect(features.ncp_npp_gap_spx_t1).toBe(30);
    // No candle near the later checkpoints.
    expect(features.ncp_npp_gap_spx_t2).toBeNull();
  });

  it.each([
    ['no spx_flow candle at all', [flow('spy_flow', '40', '10')]],
    [
      'the only spx_flow candle 6 minutes past the checkpoint',
      [flow('spx_flow', '40', '10', '2026-04-15T14:06:00.000Z')],
    ],
  ])('is null with %s', async (_name, rows) => {
    const features = await engineer(rows);

    expect(features.ncp_npp_gap_spx_t1).toBeNull();
  });

  it('still uses a candle exactly 5 minutes from the checkpoint', async () => {
    const features = await engineer([
      flow('spx_flow', '40', '10', '2026-04-15T14:05:00.000Z'),
    ]);

    expect(features.ncp_npp_gap_spx_t1).toBe(30);
  });

  it.each([
    ['a null ncp counts as 0', null, '100', -100],
    ['a null npp counts as 0', '40', null, 40],
  ])('%s', async (_name, ncp, npp, expected) => {
    const features = await engineer([flow('spx_flow', ncp, npp)]);

    expect(features.ncp_npp_gap_spx_t1).toBe(expected);
  });
});

// ── Per-source checkpoint values ─────────────────────────────

describe('per-source checkpoint values', () => {
  it('writes ncp and npp per source, and the delta-flow pair under its own names', async () => {
    const features = await engineer([
      flow('market_tide', '7', '3'),
      flow('zero_dte_greek_flow', '11', '-2'),
    ]);

    expect(features.mt_ncp_t1).toBe(7);
    expect(features.mt_npp_t1).toBe(3);
    expect(features.delta_flow_total_t1).toBe(11);
    expect(features.delta_flow_dir_t1).toBe(-2);
    // A source with no candle is null, not 0.
    expect(features.qqq_ncp_t1).toBeNull();
    expect(features.delta_flow_total_t2).toBeNull();
  });

  it('reads the query once and rejects with the database error when it fails', async () => {
    const sql = vi.fn().mockRejectedValue(new Error('connection lost'));

    await expect(
      engineerFlowFeatures(
        sql as unknown as NeonQueryFunction<false, false>,
        DATE,
        {},
      ),
    ).rejects.toThrow('connection lost');
    expect(sql).toHaveBeenCalledTimes(1);
  });
});
