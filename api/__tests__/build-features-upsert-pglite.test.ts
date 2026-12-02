// @vitest-environment node

/**
 * REAL-SQL test for upsertFeatures' conflict clause.
 *
 * build-features.test.ts reads the statement's text, so it can say which
 * columns are written as `EXCLUDED.col` and which as COALESCE, but not what
 * Postgres then stores. This file sends upsertFeatures' ACTUAL statement to
 * pglite, over a training_features built from the real migrations, and reads
 * the row back: a default rebuild must keep a stored value its NULL cannot
 * replace, and an overwrite must replace it, NULL included.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { applyMigration, neonOverPglite } from './pglite-migrations';

let pg: PGlite;

vi.mock('../_lib/db.js', () => ({
  getDb: () => neonOverPglite(pg),
}));

import {
  computeCompleteness,
  DP_10CT_COLUMNS,
  DP_COLUMNS,
  upsertFeatures,
} from '../_lib/build-features-upsert.js';
import type { FeatureRow } from '../_lib/build-features-types.js';

// Every migration that creates training_features (#9) or adds a column the
// INSERT writes. Each stands alone, so they apply in order. Add the id of any
// migration that adds a training_features column the INSERT writes; until then
// this file's INSERT fails on the missing column. #214's 23 columns are all
// written (the PCR four, the realized-vol and iv_rank four, the dark-pool
// seven and the strike-ladder eight), and the table has all of them, as in
// production.
const TRAINING_FEATURES_MIGRATIONS = [
  9, 11, 21, 22, 24, 26, 29, 31, 33, 61, 213, 214,
];

beforeAll(async () => {
  pg = await PGlite.create();
  for (const id of TRAINING_FEATURES_MIGRATIONS) await applyMigration(pg, id);
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.query('TRUNCATE training_features');
});

const DATE = '2026-04-07';

/** A rebuild that read every dark-pool value and VIX. */
const FIRST: FeatureRow = {
  date: DATE,
  vix: 18.5,
  dp_total_premium: 1500000,
  dp_cluster_count: 3,
  dp_top_cluster_dist: -12.5,
  dp_support_premium: 900000,
  dp_resistance_premium: 600000,
  dp_support_resistance_ratio: 1.5,
  dp_concentration: 0.4,
};

/**
 * A later rebuild: a new premium, a NULL ratio, the rest of the dark-pool
 * keys unset (no levels came back), and no VIX.
 */
const SECOND: FeatureRow = {
  date: DATE,
  dp_total_premium: 2500000,
  dp_support_resistance_ratio: null,
};

/** The stored row, every NUMERIC read as a number. */
async function stored(): Promise<Record<string, number | null>> {
  const selected = ['vix', ...DP_COLUMNS]
    .map((c) => c + '::float8 AS ' + c)
    .join(', ');
  const { rows } = await pg.query<Record<string, number | null>>(
    `SELECT ${selected} FROM training_features WHERE date = $1`,
    [DATE],
  );
  return rows[0]!;
}

const FIRST_STORED = {
  vix: 18.5,
  dp_total_premium: 1500000,
  dp_cluster_count: 3,
  dp_top_cluster_dist: -12.5,
  dp_support_premium: 900000,
  dp_resistance_premium: 600000,
  dp_support_resistance_ratio: 1.5,
  dp_concentration: 0.4,
};

describe('upsertFeatures real SQL', () => {
  it('stores a first row', async () => {
    await upsertFeatures(FIRST);

    expect(await stored()).toEqual(FIRST_STORED);
  });

  it('keeps every stored value a later NULL cannot replace, by default', async () => {
    await upsertFeatures(FIRST);
    await upsertFeatures(SECOND);

    // Only the one new value landed.
    expect(await stored()).toEqual({
      ...FIRST_STORED,
      dp_total_premium: 2500000,
    });
  });

  it('replaces the stored dark-pool values, NULL and unset included, with DP_COLUMNS', async () => {
    await upsertFeatures(FIRST);
    await upsertFeatures(SECOND, { overwrite: DP_COLUMNS });

    expect(await stored()).toEqual({
      vix: 18.5, // not in the list: still kept
      dp_total_premium: 2500000,
      dp_cluster_count: null,
      dp_top_cluster_dist: null,
      dp_support_premium: null,
      dp_resistance_premium: null,
      dp_support_resistance_ratio: null,
      dp_concentration: null,
    });
  });

  it('replaces only the columns it is given', async () => {
    await upsertFeatures(FIRST);
    await upsertFeatures(SECOND, { overwrite: ['vix'] });

    expect(await stored()).toEqual({
      ...FIRST_STORED,
      vix: null, // overwritten by the unset VIX
      dp_total_premium: 2500000, // new value, kept by COALESCE as before
    });
  });

  it('writes the same row for an empty overwrite list as for none', async () => {
    await upsertFeatures(FIRST);
    await upsertFeatures(SECOND, { overwrite: [] });

    expect(await stored()).toEqual({
      ...FIRST_STORED,
      dp_total_premium: 2500000,
    });
  });
});

describe('DP_COLUMNS against the real table', () => {
  /** The three of migration #21 that nothing writes: the upsert has no column. */
  const NOT_WRITTEN = [
    'dp_buyer_initiated',
    'dp_seller_initiated',
    'dp_net_bias',
  ];

  it('are columns of training_features, in table order', async () => {
    const { rows } = await pg.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'training_features' AND column_name LIKE 'dp\\_%'
        ORDER BY ordinal_position`,
    );
    const tableDp = rows.map((r) => r.column_name);

    expect(tableDp.filter((c) => DP_COLUMNS.includes(c))).toEqual(DP_COLUMNS);
    expect(tableDp.filter((c) => DP_10CT_COLUMNS.includes(c))).toEqual(
      DP_10CT_COLUMNS,
    );
    // Every dp_ column of the table is one the cron may overwrite, or one of
    // the three nothing writes: a new dp_ column that is in neither list
    // fails here.
    expect(
      tableDp.filter(
        (c) => !DP_COLUMNS.includes(c) && !DP_10CT_COLUMNS.includes(c),
      ),
    ).toEqual(NOT_WRITTEN);
  });
});

describe('the dark-pool columns as of 10:00 CT against the real table', () => {
  /** A row whose 14 dark-pool values differ from each other. */
  const FIRST_14: FeatureRow = {
    date: DATE,
    dp_total_premium: 1500000,
    dp_cluster_count: 3,
    dp_top_cluster_dist: -12.5,
    dp_support_premium: 900000,
    dp_resistance_premium: 600000,
    dp_support_resistance_ratio: 1.5,
    dp_concentration: 0.4,
    dp_total_premium_10ct: 400000,
    dp_cluster_count_10ct: 2,
    dp_top_cluster_dist_10ct: -7.5,
    dp_support_premium_10ct: 250000,
    dp_resistance_premium_10ct: 150000,
    dp_support_resistance_ratio_10ct: 1.6667,
    dp_concentration_10ct: 0.55,
  };

  /** Every dark-pool column of the row, NUMERIC read as a number. */
  async function storedDp(): Promise<Record<string, number | null>> {
    const selected = [...DP_COLUMNS, ...DP_10CT_COLUMNS]
      .map((c) => c + '::float8 AS ' + c)
      .join(', ');
    const { rows } = await pg.query<Record<string, number | null>>(
      `SELECT ${selected} FROM training_features WHERE date = $1`,
      [DATE],
    );
    return rows[0]!;
  }

  /** What `storedDp` reads back for it: the row without its date. */
  const FIRST_14_STORED = Object.fromEntries(
    Object.entries(FIRST_14).filter(([column]) => column !== 'date'),
  );

  it('stores each value in its own column, and its twin in the twin', async () => {
    await upsertFeatures(FIRST_14);

    expect(await storedDp()).toEqual(FIRST_14_STORED);
  });

  it('keeps the stored values when a later rebuild has none', async () => {
    await upsertFeatures(FIRST_14);
    // A rebuild whose dark-pool reads failed, or found no levels: all NULL.
    await upsertFeatures({ date: DATE });

    expect(await storedDp()).toEqual(FIRST_14_STORED);
  });

  it('replaces only the seven as-of-10:00 values, NULL and unset included, with DP_10CT_COLUMNS', async () => {
    await upsertFeatures(FIRST_14);
    await upsertFeatures(
      { date: DATE, dp_total_premium: 2500000, dp_total_premium_10ct: 450000 },
      { overwrite: DP_10CT_COLUMNS },
    );

    const stored = await storedDp();
    expect(stored.dp_total_premium_10ct).toBe(450000);
    // The six unset ones are replaced with NULL.
    for (const column of DP_10CT_COLUMNS.filter(
      (c) => c !== 'dp_total_premium_10ct',
    )) {
      expect(stored[column], column).toBeNull();
    }
    // The end-of-day ones are not in the list: the new total lands (it is a
    // value), and the others are kept.
    expect(stored).toMatchObject({
      dp_total_premium: 2500000,
      dp_cluster_count: 3,
      dp_concentration: 0.4,
    });
  });

  it('replaces all 14 with both lists', async () => {
    await upsertFeatures(FIRST_14);
    await upsertFeatures(
      { date: DATE },
      { overwrite: [...DP_COLUMNS, ...DP_10CT_COLUMNS] },
    );

    expect(Object.values(await storedDp())).toEqual(Array(14).fill(null));
  });

  it('does not count any of the seven toward feature_completeness', () => {
    // One filled feature and the seven left null: if a key counted, the
    // fraction would be 1 of 8.
    const nulls = Object.fromEntries(DP_10CT_COLUMNS.map((c) => [c, null]));
    expect(computeCompleteness({ vix: 18, ...nulls })).toBe(1);
  });
});

describe('the PCR columns as of 10:00 CT against the real table', () => {
  const PCR_10CT = [
    'pcr_max_10ct',
    'pcr_min_10ct',
    'pcr_range_10ct',
    'pcr_spike_count_10ct',
  ];

  /** Every PCR column of the row, NUMERIC read as a number. */
  async function storedPcr(): Promise<Record<string, number | null>> {
    const selected = ['pcr_open', 'pcr_max', 'pcr_spike_count', ...PCR_10CT]
      .map((c) => c + '::float8 AS ' + c)
      .join(', ');
    const { rows } = await pg.query<Record<string, number | null>>(
      `SELECT ${selected} FROM training_features WHERE date = $1`,
      [DATE],
    );
    return rows[0]!;
  }

  it('stores each value in its own column, and its twin in the twin', async () => {
    await upsertFeatures({
      date: DATE,
      pcr_open: 0.85,
      pcr_max: 1.9,
      pcr_spike_count: 7,
      pcr_max_10ct: 1.2,
      pcr_min_10ct: 0.7,
      pcr_range_10ct: 0.5,
      pcr_spike_count_10ct: 3,
    });

    expect(await storedPcr()).toEqual({
      pcr_open: 0.85,
      pcr_max: 1.9,
      pcr_spike_count: 7,
      pcr_max_10ct: 1.2,
      pcr_min_10ct: 0.7,
      pcr_range_10ct: 0.5,
      pcr_spike_count_10ct: 3,
    });
  });

  it('keeps the stored values when a later rebuild has none', async () => {
    await upsertFeatures({
      date: DATE,
      pcr_max_10ct: 1.2,
      pcr_min_10ct: 0.7,
      pcr_range_10ct: 0.5,
      pcr_spike_count_10ct: 3,
    });
    // A later rebuild whose PCR read failed, or whose morning had under 30
    // readings: all four are NULL.
    await upsertFeatures({
      date: DATE,
      pcr_max_10ct: null,
      pcr_min_10ct: null,
      pcr_range_10ct: null,
      pcr_spike_count_10ct: null,
    });

    expect(await storedPcr()).toMatchObject({
      pcr_max_10ct: 1.2,
      pcr_min_10ct: 0.7,
      pcr_range_10ct: 0.5,
      pcr_spike_count_10ct: 3,
    });
  });
});

describe('the strike-ladder columns as of 10:00 CT against the real table', () => {
  /** Each numeric twin and its `_10ct` column; the two text ones follow. */
  const NUMERIC_COLUMNS = [
    'charm_slope',
    'gamma_wall_above_dist',
    'gamma_wall_below_dist',
    'neg_gamma_nearest_dist',
    'gamma_asymmetry',
    'charm_max_pos_dist',
    'charm_max_neg_dist',
  ].flatMap((twin) => [twin, `${twin}_10ct`]);

  async function storedStrike(): Promise<
    Record<string, number | string | null>
  > {
    const selected = [
      ...NUMERIC_COLUMNS.map((c) => c + '::float8 AS ' + c),
      'charm_pattern',
      'charm_pattern_10ct',
    ].join(', ');
    const { rows } = await pg.query<Record<string, number | string | null>>(
      `SELECT ${selected} FROM training_features WHERE date = $1`,
      [DATE],
    );
    return rows[0]!;
  }

  /** Sixteen values that differ from each other: the stored row, read back. */
  const VALUES: Record<string, number | string> = {
    charm_slope: 12.5,
    gamma_wall_above_dist: 35,
    gamma_wall_below_dist: 20,
    neg_gamma_nearest_dist: 15,
    gamma_asymmetry: 1.25,
    charm_max_pos_dist: 40,
    charm_max_neg_dist: -30,
    charm_pattern: 'mixed',
    // Too wide for a DECIMAL(10,x): it needs the NUMERIC(20,4) of its twin.
    charm_slope_10ct: -1234567890123.45,
    gamma_wall_above_dist_10ct: 45,
    gamma_wall_below_dist_10ct: 25,
    neg_gamma_nearest_dist_10ct: 10,
    gamma_asymmetry_10ct: 0.8,
    charm_max_pos_dist_10ct: 55,
    charm_max_neg_dist_10ct: -35,
    charm_pattern_10ct: 'all_negative',
  };

  it('stores each value in its own column, and its twin in the twin', async () => {
    await upsertFeatures({ date: DATE, ...VALUES });

    expect(await storedStrike()).toEqual(VALUES);
  });

  it('keeps the stored values when a later rebuild has none', async () => {
    await upsertFeatures({ date: DATE, ...VALUES });
    // A later rebuild with no snapshot in the window, or a failed read: the
    // eight are unset or NULL.
    await upsertFeatures({
      date: DATE,
      charm_slope_10ct: null,
      gamma_wall_above_dist_10ct: null,
      charm_pattern_10ct: null,
    });

    expect(await storedStrike()).toEqual(VALUES);
  });
});
