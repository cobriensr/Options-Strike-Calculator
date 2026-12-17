// @vitest-environment node

import { describe, it, expect, vi } from 'vitest';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import {
  computeETFDivergence,
  computeFlowAgreement,
  countFlowSides,
  engineerFlowFeatures,
  flowCheckpointValues,
  flowSide,
  flowWasDirectional,
} from '../_lib/build-features-flow.js';
import {
  AGREEMENT_SOURCES,
  CHECKPOINTS,
  FLOW_SOURCES,
  type FeatureRow,
  type FlowRow,
} from '../_lib/build-features-types.js';

// ── Fixtures ─────────────────────────────────────────────────
//
// 2026-04-15 is EDT (UTC-4), so the first checkpoint (t1, 600 min = 10:00 ET)
// is 14:00 UTC, and the label's checkpoint (630 min = 10:30 ET) is 14:30 UTC.
// The tolerance around a checkpoint is 5 minutes.

const DATE = '2026-04-15';
const T1 = '2026-04-15T14:00:00.000Z';
const T2 = '2026-04-15T14:30:00.000Z';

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

/** The sources whose NCP and NPP are premium, so their side is NCP - NPP. */
const PREMIUM_SOURCES = AGREEMENT_SOURCES.filter(
  (source) => source !== 'zero_dte_greek_flow',
);

// ── The side of one source ───────────────────────────────────

describe('flowSide', () => {
  it('has eight premium sources next to the one delta source', () => {
    // Pins the filter above: an empty PREMIUM_SOURCES would pass the each below
    // with no case.
    expect(PREMIUM_SOURCES).toHaveLength(8);
    expect(AGREEMENT_SOURCES).toContain('zero_dte_greek_flow');
  });

  it.each([
    ['NCP +100 with NPP +300: puts were bought harder', '100', '300', 'bear'],
    ['NCP -50 with NPP -200: puts were sold harder', '-50', '-200', 'bull'],
    ['NCP +300 with NPP +100', '300', '100', 'bull'],
    ['NCP -100 with NPP +100', '-100', '100', 'bear'],
    ['NCP 0 with NPP +5: 0 - 5 is below zero', '0', '5', 'bear'],
    ['NCP +40 with NPP +40: a zero difference', '40', '40', null],
    ['NCP 0 with NPP 0', '0', '0', null],
    ['a null NPP', '100', null, null],
    ['a null NCP', null, '100', null],
    ['both null', null, null, null],
  ])('reads a premium source as NCP minus NPP: %s', (_name, ncp, npp, want) => {
    expect(flowSide('market_tide', flow('market_tide', ncp, npp))).toBe(want);
  });

  it.each(PREMIUM_SOURCES)('reads %s as NCP minus NPP', (source) => {
    // NCP alone would say bull.
    expect(flowSide(source, flow(source, '100', '300'))).toBe('bear');
  });

  it.each([
    ['NCP +100 with NPP +300', '100', '300', 'bull'],
    ['NCP +100 with a null NPP', '100', null, 'bull'],
    // NCP - NPP would be +200, a bull.
    ['NCP -100 with NPP -300', '-100', '-300', 'bear'],
    ['NCP -100 with a null NPP', '-100', null, 'bear'],
    ['NCP 0 with NPP +300', '0', '300', null],
    ['a null NCP', null, '300', null],
  ])(
    'reads zero_dte_greek_flow on its NCP alone, total delta flow: %s',
    (_name, ncp, npp, want) => {
      expect(
        flowSide('zero_dte_greek_flow', flow('zero_dte_greek_flow', ncp, npp)),
      ).toBe(want);
    },
  );
});

describe('countFlowSides', () => {
  it('counts each side over the agreement sources at the checkpoint', () => {
    const rows = [
      flow('market_tide', '100', '300'), // bear
      flow('market_tide_otm', '-50', '-200'), // bull
      flow('spx_flow', '40', '40'), // zero difference: neither side
      flow('spy_flow', '500', null), // null NPP: left out
      flow('qqq_flow', '10', '-10'), // bull
      flow('zero_dte_greek_flow', '100', null), // delta: NCP alone, bull
      flow('not_an_agreement_source', '900', '0'), // not counted
      // 6 minutes past the checkpoint: no candle, not counted.
      flow('spy_etf_tide', '100', '0', '2026-04-15T14:06:00.000Z'),
    ];

    expect(countFlowSides(rows, 600, DATE)).toEqual({
      bullish: 3,
      bearish: 1,
    });
  });

  it('is zero on both sides with no rows, and for a checkpoint with no candle', () => {
    expect(countFlowSides([], 600, DATE)).toEqual({ bullish: 0, bearish: 0 });
    expect(
      countFlowSides([flow('market_tide', '100', '-100')], 630, DATE),
    ).toEqual({ bullish: 0, bearish: 0 });
  });
});

// ── Flow agreement ───────────────────────────────────────────

/**
 * Three sources whose NCP is positive but whose NCP - NPP is negative, and two
 * whose NCP and NCP - NPP are both positive. NCP alone would count 5 bullish.
 */
function splitRows(timestamp = T1): FlowRow[] {
  return [
    flow('market_tide', '100', '300', timestamp),
    flow('spx_flow', '50', '200', timestamp),
    flow('spy_flow', '10', '20', timestamp),
    flow('qqq_flow', '300', '100', timestamp),
    flow('zero_dte_index', '70', '10', timestamp),
  ];
}

describe('computeFlowAgreement', () => {
  it('counts sources whose NCP is positive but NCP - NPP negative as bearish', () => {
    const rows = splitRows();

    expect(countFlowSides(rows, 600, DATE)).toEqual({
      bullish: 2,
      bearish: 3,
    });
    // NCP alone would have been 5.
    expect(computeFlowAgreement(rows, 600, DATE)).toBe(3);
  });

  it('is zero with no rows', () => {
    expect(computeFlowAgreement([], 600, DATE)).toBe(0);
  });
});

describe('flow_agreement', () => {
  it('leaves out a source with a null npp', async () => {
    // Without the guard the spx_flow row (ncp 500, no npp) would count as a
    // third bullish source.
    const features = await engineer([
      flow('spx_flow', '500', null),
      flow('spy_flow', '300', '100'),
      flow('qqq_flow', '200', '100'),
    ]);

    expect(features.flow_agreement_t1).toBe(2);
  });

  it('writes the larger side of NCP - NPP, not of NCP', async () => {
    const features = await engineer(splitRows());

    expect(features.flow_agreement_t1).toBe(3);
  });

  it('counts a zero difference for neither side', async () => {
    const features = await engineer([
      flow('spx_flow', '5', '5'),
      flow('spy_flow', '0', '0'),
    ]);

    expect(features.flow_agreement_t1).toBe(0);
  });

  it('reads a zero ncp with a positive npp as bearish, since 0 - 5 is below zero', async () => {
    const features = await engineer([
      flow('spx_flow', '0', '5'),
      flow('spy_flow', '0', '5'),
    ]);

    expect(features.flow_agreement_t1).toBe(2);
  });

  it('counts the delta source on its NCP when its NPP is null', async () => {
    // Left out before: the old guard wanted both values from every source.
    const features = await engineer([flow('zero_dte_greek_flow', '100', null)]);

    expect(features.flow_agreement_t1).toBe(1);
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
      'both NCPs positive, the net flow bearish by NCP - NPP and the ETF tide bullish',
      [flow('spy_flow', '100', '300'), flow('spy_etf_tide', '50', '10')],
      true,
    ],
    [
      'both NCPs positive, the net flow bullish by NCP - NPP and the ETF tide bearish',
      [flow('spy_flow', '100', '10'), flow('spy_etf_tide', '50', '300')],
      true,
    ],
    [
      'opposite NCPs, both bullish by NCP - NPP',
      [flow('spy_flow', '10', '-100'), flow('spy_etf_tide', '-5', '-50')],
      false,
    ],
    [
      'the net flow at a zero difference',
      [flow('spy_flow', '10', '10'), flow('spy_etf_tide', '-5', '1')],
      false,
    ],
    [
      'the ETF tide at a zero difference',
      [flow('spy_flow', '-10', '1'), flow('spy_etf_tide', '5', '5')],
      false,
    ],
  ])('reads NCP - NPP on each side: %s', async (_name, rows, expected) => {
    const features = await engineer(rows);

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
    [
      'the net-flow candle has a null npp',
      [flow('spy_flow', '10', null), flow('spy_etf_tide', '-5', '1')],
    ],
    [
      'the ETF candle has a null npp',
      [flow('spy_flow', '10', '1'), flow('spy_etf_tide', '-5', null)],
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

describe('computeETFDivergence', () => {
  it('reads the checkpoint it is given', () => {
    const rows = [
      flow('spy_flow', '100', '300', T2),
      flow('spy_etf_tide', '50', '10', T2),
    ];

    expect(computeETFDivergence(rows, 630, DATE)).toBe(true);
    // No candle near 10:00 ET.
    expect(computeETFDivergence(rows, 600, DATE)).toBeNull();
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

// ── The checkpoint lookup the build and the ETF repair share ──

describe('flowCheckpointValues', () => {
  const ETF = 'spy_etf_tide';

  it.each([
    [
      'a candle on the checkpoint',
      [flow(ETF, '7.25', '3.50')],
      { ncp: 7.25, npp: 3.5 },
    ],
    [
      'a stored zero is a zero, not a missing value',
      [flow(ETF, '0.00', '0.00')],
      { ncp: 0, npp: 0 },
    ],
    [
      'a null NPP stays null beside the NCP',
      [flow(ETF, '7', null)],
      { ncp: 7, npp: null },
    ],
    [
      'an empty-string NCP reads as null',
      [flow(ETF, '', '3')],
      { ncp: null, npp: 3 },
    ],
    [
      'a candle with no premium at all is still a candle',
      [flow(ETF, null, null)],
      { ncp: null, npp: null },
    ],
    ['no row at all', [], null],
    [
      'only other sources have a row',
      [flow('qqq_etf_tide', '9', '9'), flow('market_tide', '8', '8')],
      null,
    ],
    [
      'the nearest of two candles within the tolerance (2 minutes beats 3)',
      [
        flow(ETF, '1', '1', '2026-04-15T14:03:00.000Z'),
        flow(ETF, '2', '2', '2026-04-15T13:58:00.000Z'),
      ],
      { ncp: 2, npp: 2 },
    ],
    [
      'a candle exactly 5 minutes away is in range',
      [flow(ETF, '4', '4', '2026-04-15T14:05:00.000Z')],
      { ncp: 4, npp: 4 },
    ],
    [
      'a candle 6 minutes away is out of range',
      [flow(ETF, '4', '4', '2026-04-15T14:06:00.000Z')],
      null,
    ],
    [
      'a candle on another ET date is not the day’s (the wrong-day copy)',
      [flow(ETF, '4', '4', '2026-04-14T14:00:00.000Z')],
      null,
    ],
  ])('%s', (_name, rows, want) => {
    expect(flowCheckpointValues(rows, DATE, ETF, 600)).toEqual(want);
  });

  it('keeps the earlier of two candles that are equally near', () => {
    const rows = [
      flow(ETF, '1', '1', '2026-04-15T13:55:00.000Z'),
      flow(ETF, '2', '2', '2026-04-15T14:05:00.000Z'),
    ];

    expect(flowCheckpointValues(rows, DATE, ETF, 600)).toEqual({
      ncp: 1,
      npp: 1,
    });
  });

  it('is what engineerFlowFeatures stores, for every source at every checkpoint', async () => {
    // One candle on each checkpoint (10:00 ET is 14:00Z in April), each with
    // its own values, so a swapped source or checkpoint shows.
    const t1Ms = Date.parse(T1);
    const rows = FLOW_SOURCES.flatMap((fs, i) =>
      CHECKPOINTS.map((cp, j) => {
        const ncp = 100 * (i + 1) + j;
        const at = new Date(t1Ms + (cp.minutes - 600) * 60_000).toISOString();
        return flow(fs.source, String(ncp), String(-ncp - 0.5), at);
      }),
    );

    const features = await engineer(rows);

    expect(rows).toHaveLength(FLOW_SOURCES.length * CHECKPOINTS.length);
    for (const cp of CHECKPOINTS) {
      for (const fs of FLOW_SOURCES) {
        const want = flowCheckpointValues(rows, DATE, fs.source, cp.minutes);
        expect(want).not.toBeNull();
        const [ncpKey, nppKey] =
          fs.prefix === 'delta_flow'
            ? [`delta_flow_total_${cp.label}`, `delta_flow_dir_${cp.label}`]
            : [`${fs.prefix}_ncp_${cp.label}`, `${fs.prefix}_npp_${cp.label}`];
        expect(features[ncpKey]).toBe(want?.ncp);
        expect(features[nppKey]).toBe(want?.npp);
      }
    }
  });
});

// ── Was the flow directional? ────────────────────────────────

/** Three sources bullish by NCP - NPP. */
const BULL_ROWS = [
  flow('market_tide', '300', '100', T2),
  flow('spx_flow', '200', '100', T2),
  flow('spy_flow', '100', '-50', T2),
];

/** Three sources with a positive NCP and a negative NCP - NPP: bearish. */
const BEAR_ROWS = [
  flow('market_tide', '100', '300', T2),
  flow('spx_flow', '50', '200', T2),
  flow('spy_flow', '10', '20', T2),
];

describe('flowWasDirectional', () => {
  it.each([
    ['true for bullish rows on an UP day', BULL_ROWS, 'UP', true],
    ['true for bearish rows on a DOWN day', BEAR_ROWS, 'DOWN', true],
    ['false for bullish rows on a DOWN day', BULL_ROWS, 'DOWN', false],
    ['false for bearish rows on an UP day', BEAR_ROWS, 'UP', false],
    ['false for bullish rows on a FLAT day', BULL_ROWS, 'FLAT', false],
    ['false for bearish rows on a FLAT day', BEAR_ROWS, 'FLAT', false],
  ])('is %s', (_name, rows, settlement, want) => {
    expect(flowWasDirectional(rows, DATE, settlement)).toBe(want);
  });

  it('is true on a settlement-down day when every NCP is positive but NCP - NPP is negative', () => {
    // NCP alone read these three as bullish, so a down day gave false.
    expect(flowWasDirectional(BEAR_ROWS, DATE, 'DOWN')).toBe(true);
  });

  it('is null on a tie, whatever the settlement', () => {
    const tie = [
      flow('market_tide', '300', '100', T2),
      flow('spx_flow', '100', '300', T2),
    ];

    expect(flowWasDirectional(tie, DATE, 'UP')).toBeNull();
    expect(flowWasDirectional(tie, DATE, 'DOWN')).toBeNull();
  });

  it('is null with no rows, and when every source is at a zero difference', () => {
    expect(flowWasDirectional([], DATE, 'UP')).toBeNull();
    expect(
      flowWasDirectional([flow('spx_flow', '40', '40', T2)], DATE, 'UP'),
    ).toBeNull();
  });

  it('reads the 10:30 ET checkpoint, not 10:00 ET', () => {
    const atTen = BULL_ROWS.map((r) => ({ ...r, timestamp: T1 }));

    expect(flowWasDirectional(atTen, DATE, 'UP')).toBeNull();
  });

  it('leaves out a premium source with a null NPP', () => {
    // The label query never selected NPP, so this row used to count as bullish.
    expect(
      flowWasDirectional([flow('market_tide', '100', null, T2)], DATE, 'UP'),
    ).toBeNull();
  });

  it('counts the delta source on its NCP when its NPP is null', () => {
    expect(
      flowWasDirectional(
        [flow('zero_dte_greek_flow', '100', null, T2)],
        DATE,
        'UP',
      ),
    ).toBe(true);
  });
});
