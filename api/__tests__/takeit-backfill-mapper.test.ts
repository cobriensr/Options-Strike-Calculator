// @vitest-environment node

import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

import type { LotteryMode, TimeOfDay } from '../_lib/lottery-finder.js';
import {
  computeLotteryScore,
  LOTTERY_PRICE_THRESHOLDS,
  LOTTERY_TICKER_WEIGHTS,
} from '../_lib/lottery-score-weights.js';
import { TimeOfDaySchema } from '../_lib/lottery-weights-schema.js';
import {
  dbRowToLotteryAlertRow,
  isoDateKey,
  selectPriorWinRateForDate,
  STRICT_CLEAN_WHERE,
  type LotteryFireDbRow,
  type PerDateWinRateMap,
} from '../_lib/takeit-backfill-mapper.js';

/**
 * The V1 score of `makeRow()` with no overrides, worked by hand: QQQ is not in
 * the ticker table (0) + 0DTE mode 5 + $1.23 entry 0 + PM 0 + put 0 = 5. A
 * hard-coded number on purpose: the tests below must not recompute it with the
 * function under test.
 */
const SCORE_OF_DEFAULT_ROW = 5;

/**
 * Representative strict-clean DB row, mirroring the shape neon returns from
 * `SELECT * FROM lottery_finder_fires WHERE <STRICT_CLEAN_WHERE>`:
 * - NUMERIC columns come back as strings
 * - INTEGER / SMALLINT come back as numbers
 * - TIMESTAMPTZ / DATE come back as JS Dates
 * - BOOLEAN comes back as boolean
 */
function makeRow(overrides: Partial<LotteryFireDbRow> = {}): LotteryFireDbRow {
  return {
    trigger_time_ct: new Date('2026-05-05T20:02:17.900Z'),
    date: new Date('2026-05-05T00:00:00.000Z'),
    option_chain_id: 'QQQ260505P00681000',
    underlying_symbol: 'QQQ',
    option_type: 'P',
    strike: '681.0000',
    dte: 0,

    trigger_vol_to_oi_window: '30.502958579881657',
    trigger_vol_to_oi_cum: '5.123',
    trigger_iv: '0.412',
    trigger_delta: '-0.5',
    trigger_ask_pct: '0.5440729483282675',
    trigger_window_size: 1500,
    trigger_window_prints: 42,

    entry_price: '1.2300',
    open_interest: 2500,
    spot_at_first: '680.9900',
    spot_at_trigger: null,
    alert_seq: 1,
    minutes_since_prev_fire: '0',

    flow_quad: 'put_ask',
    tod: 'PM',
    mode: 'A_intraday_0DTE',
    reload_tagged: false,
    cheap_call_pm_tagged: false,
    burst_ratio_vs_prev: null,
    entry_drop_pct_vs_prev: null,

    mkt_tide_ncp: '224809430.5',
    mkt_tide_npp: '-1234567.89',
    mkt_tide_diff: '226044000.0',
    mkt_tide_otm_diff: '100000000.0',
    spx_flow_diff: '50000000.0',
    spy_etf_diff: '25000000.0',
    qqq_etf_diff: '12000000.0',
    zero_dte_diff: '8000000.0',
    spx_spot_gamma_oi: '72773655916.12',
    spx_spot_gamma_vol: '12000000.0',
    spx_spot_charm_oi: '500000.0',
    spx_spot_vanna_oi: '700000.0',
    gex_strike_call_minus_put: '159215347.41',
    gex_strike_call_ask_minus_bid: '10000.0',
    gex_strike_put_ask_minus_bid: '20000.0',

    direction_gated: false,

    ...overrides,
  };
}

describe('dbRowToLotteryAlertRow', () => {
  it('produces a LotteryAlertRow with coerced numerics + passthrough metadata', () => {
    const out = dbRowToLotteryAlertRow(makeRow());

    // Identity passthrough
    expect(out.option_chain_id).toBe('QQQ260505P00681000');
    expect(out.underlying_symbol).toBe('QQQ');
    expect(out.option_type).toBe('P');

    // Date passthrough (NOT converted to string)
    expect(out.fire_time).toBeInstanceOf(Date);
    expect(out.fire_time.toISOString()).toBe('2026-05-05T20:02:17.900Z');
    expect(out.date).toBeInstanceOf(Date);

    // NUMERIC string → number coercion
    expect(out.strike).toBe(681);
    expect(out.trigger_vol_to_oi_window).toBeCloseTo(30.502958579881657, 10);
    expect(out.mkt_tide_ncp).toBe(224809430.5);
    expect(out.spx_spot_gamma_oi).toBe(72773655916.12);
    expect(out.gex_strike_call_minus_put).toBe(159215347.41);

    // INTEGER passthrough
    expect(out.trigger_window_size).toBe(1500);
    expect(out.open_interest).toBe(2500);
    expect(out.alert_seq).toBe(1);

    // BOOLEAN passthrough
    expect(out.reload_tagged).toBe(false);
    expect(out.cheap_call_pm_tagged).toBe(false);
    expect(out.direction_gated).toBe(false);

    // Optional nullables stay null
    expect(out.spot_at_trigger).toBeNull();
    expect(out.burst_ratio_vs_prev).toBeNull();
    expect(out.score).toBe(SCORE_OF_DEFAULT_ROW);
    // Retired classifier columns are not carried through.
    expect(out).not.toHaveProperty('inferred_structure');
    expect(out).not.toHaveProperty('is_isolated_leg');
    expect(out).not.toHaveProperty('match_confidence');
  });

  it('coerces optional NUMERIC strings to numbers, keeps explicit nulls', () => {
    const out = dbRowToLotteryAlertRow(
      makeRow({
        mkt_tide_npp: '-99.5',
        spx_spot_charm_oi: null,
        gex_strike_call_ask_minus_bid: '1234.5678',
      }),
    );

    expect(out.mkt_tide_npp).toBe(-99.5);
    expect(out.spx_spot_charm_oi).toBeNull();
    expect(out.gex_strike_call_ask_minus_bid).toBeCloseTo(1234.5678, 6);
  });

  it('throws when a strict-clean required macro field is missing', () => {
    // mkt_tide_ncp is part of STRICT_CLEAN_WHERE — must not be null.
    expect(() =>
      dbRowToLotteryAlertRow(
        // @ts-expect-error — test that the runtime guard fires on bad input
        makeRow({ mkt_tide_ncp: null }),
      ),
    ).toThrow(/mkt_tide_ncp.*is null/);

    expect(() =>
      dbRowToLotteryAlertRow(
        // @ts-expect-error — test that the runtime guard fires on bad input
        makeRow({ spx_spot_gamma_oi: null }),
      ),
    ).toThrow(/spx_spot_gamma_oi.*is null/);

    expect(() =>
      dbRowToLotteryAlertRow(
        // @ts-expect-error — test that the runtime guard fires on bad input
        makeRow({ gex_strike_call_minus_put: null }),
      ),
    ).toThrow(/gex_strike_call_minus_put.*is null/);
  });

  it.each(['Infinity', '-Infinity', '', 'NaN', 'not-a-number'])(
    'throws on non-finite numeric string %j (Number.parseFloat contract)',
    (badValue) => {
      expect(() =>
        dbRowToLotteryAlertRow(makeRow({ trigger_iv: badValue })),
      ).toThrow(/trigger_iv.*non-finite/);
    },
  );

  // DbNumeric is `string | number` on purpose: a driver that returns NUMERIC
  // as a JS number must pass through unchanged, and a non-finite one must
  // still stop the row.
  it('passes JS numbers through instead of re-parsing them', () => {
    const out = dbRowToLotteryAlertRow(
      makeRow({
        trigger_iv: 0.412,
        mkt_tide_npp: -99.5,
        entry_price: 0.4,
      }),
    );

    expect(out.trigger_iv).toBe(0.412);
    expect(out.mkt_tide_npp).toBe(-99.5);
    expect(out.entry_price).toBe(0.4);
    // The formula reads the same number: $0.40 adds 5 to the default row's 5.
    expect(out.score).toBe(SCORE_OF_DEFAULT_ROW + 5);
  });

  it.each([Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN])(
    'throws on a non-finite JS number %j',
    (badValue) => {
      expect(() =>
        dbRowToLotteryAlertRow(makeRow({ trigger_iv: badValue })),
      ).toThrow(/trigger_iv.*non-finite/);
    },
  );

  it.each(['X', 'c', '', null])(
    'throws when option_type is %j, not C or P',
    (badType) => {
      expect(() =>
        dbRowToLotteryAlertRow(
          // @ts-expect-error — exercise the option_type guard
          makeRow({ option_type: badType }),
        ),
      ).toThrow(
        new RegExp(
          `option_type must be 'C' or 'P', got ${JSON.stringify(badType)}`,
        ),
      );
    },
  );

  it('throws when trigger_time_ct or date is not a Date instance', () => {
    expect(() =>
      dbRowToLotteryAlertRow(
        // @ts-expect-error — exercise the Date guard
        makeRow({ trigger_time_ct: '2026-05-05T20:02:17Z' }),
      ),
    ).toThrow(/trigger_time_ct must be a Date/);

    expect(() =>
      dbRowToLotteryAlertRow(
        // @ts-expect-error — exercise the Date guard
        makeRow({ date: '2026-05-05' }),
      ),
    ).toThrow(/date must be a Date/);
  });

  // A tod or mode the formula has no weight for would silently score 0, so the
  // mapper stops the row instead.
  it('throws when tod is not a time-of-day bucket', () => {
    expect(() => dbRowToLotteryAlertRow(makeRow({ tod: 'CLOSE' }))).toThrow(
      /tod must be one of AM_open, MID, LUNCH, PM, got "CLOSE"/,
    );
  });

  it.each(['legacy_mode', 'a_intraday_0dte', ''])(
    'throws when mode is %j, not a lottery mode',
    (badMode) => {
      expect(() => dbRowToLotteryAlertRow(makeRow({ mode: badMode }))).toThrow(
        `mode must be one of A_intraday_0DTE, B_multi_day_DTE1_3, OUT_OF_UNIVERSE, got ${JSON.stringify(badMode)}`,
      );
    },
  );

  it('exports STRICT_CLEAN_WHERE matching the three macro guards', () => {
    expect(STRICT_CLEAN_WHERE).toEqual([
      'takeit_prob IS NULL',
      'mkt_tide_ncp IS NOT NULL',
      'spx_spot_gamma_oi IS NOT NULL',
      'gex_strike_call_minus_put IS NOT NULL',
    ]);
  });
});

describe('the Take-It input score: the formula the model was trained on', () => {
  type FixtureCase = [
    ticker: string,
    mode: LotteryMode,
    entryPrice: number,
    tod: TimeOfDay,
    optionType: 'C' | 'P',
    score: number,
  ];

  // Made-up fires and their scores, written by a script that did not import
  // the code under test. ml/tests/test_takeit_build_training_set.py reads the
  // same file, so TypeScript and Python hold each other.
  const fixture = JSON.parse(
    readFileSync(
      new URL('./fixtures/takeit-lottery-score.json', import.meta.url),
      'utf8',
    ),
  ) as {
    ticker_weights: Record<string, number>;
    price_thresholds: [threshold: number, points: number][];
    cases: FixtureCase[];
  };

  const MODEL_DEPENDS_ON_IT =
    'The live Take-It lottery model was trained on this formula: change it only together with a new model.';

  const wrongScores = (
    scoreOf: (fire: FixtureCase) => number | null,
  ): unknown[] =>
    fixture.cases.flatMap((fire) => {
      const got = scoreOf(fire);
      return got === fire[5] ? [] : [{ fire, got }];
    });

  it('keeps the ticker table the fixture was written from', () => {
    expect(LOTTERY_TICKER_WEIGHTS, MODEL_DEPENDS_ON_IT).toEqual(
      fixture.ticker_weights,
    );
  });

  it('keeps the price steps the fixture was written from', () => {
    expect(LOTTERY_PRICE_THRESHOLDS, MODEL_DEPENDS_ON_IT).toEqual(
      fixture.price_thresholds,
    );
  });

  it('has a fixture that covers every branch of the formula', () => {
    const combos = new Set(
      fixture.cases.map(([, mode, price, tod, type]) =>
        [mode, price, tod, type].join(),
      ),
    );
    const missing: string[] = [];
    for (const mode of [
      'A_intraday_0DTE',
      'B_multi_day_DTE1_3',
      'OUT_OF_UNIVERSE',
    ]) {
      // Either side of $0.50 and $1.00, and exactly on them.
      for (const price of [0.49, 0.5, 0.51, 0.99, 1, 1.01]) {
        for (const tod of TimeOfDaySchema.options) {
          for (const type of ['C', 'P']) {
            const combo = [mode, price, tod, type].join();
            if (!combos.has(combo)) missing.push(combo);
          }
        }
      }
    }
    expect(missing).toEqual([]);

    // The cheapest and the dearest fire sit far outside the two steps, so a
    // step added at either end of the price range moves one of their scores.
    const prices = fixture.cases.map(([, , price]) => price);
    expect(Math.min(...prices)).toBeLessThanOrEqual(0.01);
    expect(Math.max(...prices)).toBeGreaterThanOrEqual(50);

    const tickers = new Set(fixture.cases.map(([ticker]) => ticker));
    const inTable = Object.keys(fixture.ticker_weights);
    expect(inTable).toHaveLength(15);
    expect(inTable.filter((ticker) => !tickers.has(ticker))).toEqual([]);
    expect([...tickers].some((ticker) => !inTable.includes(ticker))).toBe(true);
  });

  it('computeLotteryScore gives every fixture score', () => {
    const wrong = wrongScores(([ticker, mode, entryPrice, tod, optionType]) =>
      computeLotteryScore({ ticker, mode, entryPrice, tod, optionType }),
    );

    expect(wrong, MODEL_DEPENDS_ON_IT).toEqual([]);
  });

  it('the backfill mapper gives every fixture score', () => {
    const wrong = wrongScores(
      ([ticker, mode, entryPrice, tod, optionType]) =>
        dbRowToLotteryAlertRow(
          makeRow({
            underlying_symbol: ticker,
            mode,
            entry_price: entryPrice.toFixed(4),
            tod,
            option_type: optionType,
          }),
        ).score,
    );

    expect(wrong, MODEL_DEPENDS_ON_IT).toEqual([]);
  });

  // The stored `score` column is the feed's V2 score: another scale, and null
  // for a fire against the flow. The model's input is never read from it, and
  // is never empty.
  it.each([99, null])(
    'computes it from the row columns, not the stored score (stored %j)',
    (stored) => {
      const row = Object.assign(makeRow({ dte: 4 }), { score: stored });

      expect(dbRowToLotteryAlertRow(row).score).toBe(SCORE_OF_DEFAULT_ROW);
    },
  );
});

describe('isoDateKey', () => {
  it('returns YYYY-MM-DD slice of toISOString', () => {
    expect(isoDateKey(new Date('2026-05-05T00:00:00.000Z'))).toBe('2026-05-05');
    expect(isoDateKey(new Date('2026-05-26T23:59:59.999Z'))).toBe('2026-05-26');
  });

  it('throws on non-Date input', () => {
    expect(() =>
      // @ts-expect-error — exercising runtime guard
      isoDateKey('2026-05-05'),
    ).toThrow(/expects a Date/);
  });
});

describe('selectPriorWinRateForDate', () => {
  /**
   * Fixture that captures the PIT-correctness contract: the May-5 map sees
   * NO prior sessions, the May-12 map sees only sessions strictly earlier
   * (so it has a different size and different values from May-26). A
   * global map (the prior buggy shape) would have produced one map keyed
   * "global" that every row pulled from, leaking late-session data into
   * early rows.
   */
  function makePerDateMap(): PerDateWinRateMap {
    return new Map<string, ReadonlyMap<string, number | null>>([
      // First session of the backfill window has no prior history.
      ['2026-05-05', new Map<string, number | null>()],
      // Mid-window: a handful of tickers with rates computed only from
      // pre-May-12 sessions.
      [
        '2026-05-12',
        new Map<string, number | null>([
          ['SPY', 0.4],
          ['QQQ', 0.5],
        ]),
      ],
      // Late window: rates have evolved as more sessions enrich. A row
      // dated May-26 looking up here must see THESE rates, not the May-12
      // ones.
      [
        '2026-05-26',
        new Map<string, number | null>([
          ['SPY', 0.55],
          ['QQQ', 0.6],
          ['NVDA', 0.7],
        ]),
      ],
    ]);
  }

  it('selects the per-row session map (NOT a global one)', () => {
    const perDateMap = makePerDateMap();

    // The May-5 row sees an empty map — no prior sessions exist yet.
    const may5 = selectPriorWinRateForDate(
      perDateMap,
      new Date('2026-05-05T00:00:00.000Z'),
    );
    expect(may5.size).toBe(0);
    expect(may5.get('SPY')).toBeUndefined();

    // The May-12 row sees the mid-window map.
    const may12 = selectPriorWinRateForDate(
      perDateMap,
      new Date('2026-05-12T00:00:00.000Z'),
    );
    expect(may12.size).toBe(2);
    expect(may12.get('SPY')).toBe(0.4);
    expect(may12.get('NVDA')).toBeUndefined(); // NVDA wasn't yet in the universe

    // The May-26 row sees the late-window map — bigger AND with different
    // SPY rate than May-12 saw (this asymmetry is the PIT contract).
    const may26 = selectPriorWinRateForDate(
      perDateMap,
      new Date('2026-05-26T00:00:00.000Z'),
    );
    expect(may26.size).toBe(3);
    expect(may26.get('SPY')).toBe(0.55);
    expect(may26.get('SPY')).not.toBe(may12.get('SPY'));
    expect(may26.get('NVDA')).toBe(0.7);
  });

  it('returns an empty map for dates with no entry (defensive)', () => {
    const perDateMap = makePerDateMap();
    const orphan = selectPriorWinRateForDate(
      perDateMap,
      new Date('2026-05-19T00:00:00.000Z'),
    );
    expect(orphan.size).toBe(0);
    expect(orphan.get('SPY')).toBeUndefined();
  });

  it('keys by UTC date slice — fire_time-of-day does not change lookup', () => {
    const perDateMap = makePerDateMap();
    const earlyTick = selectPriorWinRateForDate(
      perDateMap,
      new Date('2026-05-12T00:00:00.000Z'),
    );
    const lateTick = selectPriorWinRateForDate(
      perDateMap,
      new Date('2026-05-12T23:59:59.999Z'),
    );
    expect(lateTick).toBe(earlyTick);
    expect(lateTick.get('SPY')).toBe(0.4);
  });
});
