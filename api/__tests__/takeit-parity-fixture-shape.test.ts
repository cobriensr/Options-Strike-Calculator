// @vitest-environment node
/**
 * Row rules for the Take-It parity fixture, checked from the tracked file alone.
 *
 * `takeit-score.parity.test.ts` scores the fixture with the trained bundles in
 * `ml/data/takeit/`, which are gitignored, so that block skips in CI and in a
 * fresh clone. (The test's other block, on the small CI model, runs
 * everywhere.) This file needs no bundle: it holds the fixture to the rules the
 * parity test relies on, so a regenerated fixture that breaks one fails in the
 * gate and in CI. The margin checks also read the CI model's tracked fixture,
 * `takeit_ci_parity_fixture.json`: every row of every block that the parity
 * test scores holds a finite `expected_margin`, and an `expected_prob_raw` that
 * is the float32 sigmoid of it, to 1.2e-7.
 *
 * The rules come from `ml/src/takeit/generate_parity_fixture.py`, which builds
 * the rows (made-up values, scored by the real local model), and from
 * the spec: docs/superpowers/specs/2026-12-23-remove-raw-uw-data-design.md,
 * "Phase 4: synthetic rows in the Take-It parity fixture".
 *
 * The group lists below are written out by hand from the current bundles
 * (`categorical_cols` in each classifier JSON) and from the generator's null
 * groups. They cannot be read from a bundle, which is absent here. When a
 * retrain adds a categorical or a feature moves between null groups, this file
 * fails and names the column; update the list and the generator together.
 */

import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE_DIR = path.join(REPO_ROOT, 'ml', 'tests', 'fixtures');
const FIXTURE_PATH = path.join(FIXTURE_DIR, 'takeit_parity_fixture.json');
const CI_FIXTURE_PATH = path.join(FIXTURE_DIR, 'takeit_ci_parity_fixture.json');

const MIN_ROWS = 50;
const TICKER_PREFIX = 'ticker_bucket_';

// Every stem a one-hot group can carry in any Take-It bundle: the union of
// `CATEGORICAL_COLS` in ml/src/takeit/train.py. A column that starts with one
// of these stems plus `_` is a one-hot column, and its alert type must list
// the group below. `session_phase_cat` is in the trainer's list but not in the
// current bundles, so a fixture that gains its columns fails until it is listed.
const ONE_HOT_STEMS = [
  'option_type',
  'mode',
  'flow_quad',
  'tod',
  'score_tier',
  'session_phase_cat',
] as const;

interface ParityRow {
  features: Record<string, number | null>;
  expected_margin: number;
  expected_prob_raw: number;
  expected_prob_calibrated: number;
}

interface ParityBlock {
  alert_type: string;
  bundle_version: string;
  n_rows: number;
  rows: ParityRow[];
}

interface AlertRules {
  /** `categorical_cols` of the current bundle: one-hot group names. */
  groups: readonly string[];
  /** Columns that are null together, from the old fixture's missing-value pattern. */
  nullGroups: readonly (readonly string[])[];
}

const RULES: Record<'lottery' | 'silentboom', AlertRules> = {
  lottery: {
    groups: ['option_type', 'mode', 'flow_quad', 'tod'],
    nullGroups: [
      [
        'gex_strike_call_minus_put',
        'gex_strike_call_ask_minus_bid',
        'gex_strike_put_ask_minus_bid',
      ],
      ['zero_dte_diff'],
      ['spy_etf_diff', 'qqq_etf_diff'],
      [
        'mkt_tide_ncp',
        'mkt_tide_npp',
        'spx_flow_diff',
        'spx_spot_gamma_oi',
        'spx_spot_gamma_vol',
        'spx_spot_charm_oi',
        'spx_spot_vanna_oi',
        'dealer_gamma_sign',
      ],
      ['mkt_tide_diff', 'mkt_tide_otm_diff'],
      ['burst_ratio_vs_prev', 'entry_drop_pct_vs_prev'],
    ],
  },
  silentboom: {
    groups: ['option_type', 'score_tier'],
    // The old silent-boom fixture had no null. These are the lottery groups
    // whose columns silent-boom also has, so its missing-value routing is scored.
    nullGroups: [
      ['mkt_tide_diff', 'mkt_tide_otm_diff'],
      ['zero_dte_diff'],
      ['spx_spot_gamma_oi', 'dealer_gamma_sign'],
    ],
  },
};

const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Record<
  string,
  ParityBlock
>;
const ciBlock = JSON.parse(
  fs.readFileSync(CI_FIXTURE_PATH, 'utf8'),
) as ParityBlock;

// XGBoost's sigmoid on a float32 margin, 1 / (expf(min(-m, 88.7f)) + 1), each
// step rounded to float32. Written out here as this test's own oracle, not
// imported from the scorer: the scorer's version would make the check circular.
function float32Sigmoid(margin: number): number {
  const e = Math.fround(Math.exp(Math.min(-margin, Math.fround(88.7))));
  return Math.fround(1 / Math.fround(e + 1));
}

// The most `expected_prob_raw` may differ from the sigmoid of `expected_margin`:
// two float32 steps at the top of [0.5, 1), 2 * 2**-24, which is the same
// bound as the generator's DRIFT_BOUND. Below 0.5 a float32 step is smaller, so
// there it is more than two steps.
const SIGMOID_SLACK = 1.2e-7;

function columnsOf(block: ParityBlock): string[] {
  return Object.keys(block.rows[0]!.features);
}

function membersOf(columns: string[], stem: string): string[] {
  return columns.filter((c) => c.startsWith(`${stem}_`));
}

// Every block that `takeit-score.parity.test.ts` scores: the two production
// blocks and the CI model's, from the two tracked files.
const BLOCKS: ReadonlyArray<readonly [string, ParityBlock]> = [
  ['production lottery', fixture.lottery!],
  ['production silentboom', fixture.silentboom!],
  ['CI model', ciBlock],
];

describe.each(BLOCKS)('takeit parity fixture margins: %s', (_label, block) => {
  it('gives every row a finite expected_margin', () => {
    const bad: number[] = [];
    block.rows.forEach((row, i) => {
      if (
        typeof row.expected_margin !== 'number' ||
        !Number.isFinite(row.expected_margin)
      ) {
        bad.push(i);
      }
    });
    expect(bad).toEqual([]);
  });

  // A fixture whose two columns disagree is a broken generator, whatever the
  // scorer does.
  it(`holds expected_prob_raw within ${SIGMOID_SLACK} of the sigmoid of expected_margin`, () => {
    const bad: string[] = [];
    block.rows.forEach((row, i) => {
      const diff = Math.abs(
        float32Sigmoid(row.expected_margin) - row.expected_prob_raw,
      );
      // A missing or NaN margin gives a NaN diff, which `>` alone would pass.
      if (!Number.isFinite(diff) || diff > SIGMOID_SLACK) {
        bad.push(`row ${i}: Δ=${diff}`);
      }
    });
    expect(bad).toEqual([]);
  });
});

describe.each(['lottery', 'silentboom'] as const)(
  'takeit parity fixture shape: %s',
  (alertType) => {
    const block = fixture[alertType]!;
    const rules = RULES[alertType];

    it('is a block for this alert type with a version and a row count that matches', () => {
      expect(block.alert_type).toBe(alertType);
      expect(typeof block.bundle_version).toBe('string');
      expect(block.bundle_version.length).toBeGreaterThan(0);
      expect(block.n_rows).toBe(block.rows.length);
      expect(block.rows.length).toBeGreaterThanOrEqual(MIN_ROWS);
    });

    it('gives every row the same feature keys, each null or a finite number', () => {
      const keys = columnsOf(block).sort();
      expect(keys.length).toBeGreaterThan(0);
      const badRows: number[] = [];
      const badValues: string[] = [];
      block.rows.forEach((row, i) => {
        const rowKeys = Object.keys(row.features).sort();
        if (JSON.stringify(rowKeys) !== JSON.stringify(keys)) badRows.push(i);
        for (const [name, v] of Object.entries(row.features)) {
          if (v !== null && !(typeof v === 'number' && Number.isFinite(v))) {
            badValues.push(`row ${i} ${name}`);
          }
        }
      });
      expect(badRows).toEqual([]);
      expect(badValues).toEqual([]);
    });

    it('has exactly one active ticker_bucket column per row, the rest 0', () => {
      const members = membersOf(columnsOf(block), 'ticker_bucket');
      expect(members.length).toBeGreaterThan(1);
      expect(members).toContain(`${TICKER_PREFIX}OTHER`);
      const bad: string[] = [];
      block.rows.forEach((row, i) => {
        const values = members.map((c) => row.features[c]);
        const active = values.filter((v) => v === 1).length;
        const inactive = values.filter((v) => v === 0).length;
        if (active !== 1 || active + inactive !== members.length) {
          bad.push(`row ${i}: ${active} active of ${members.length}`);
        }
      });
      expect(bad).toEqual([]);
    });

    it('names no one-hot column outside the listed groups', () => {
      const orphans = columnsOf(block).filter((c) =>
        ONE_HOT_STEMS.some(
          (stem) =>
            c.startsWith(`${stem}_`) &&
            !(rules.groups as readonly string[]).includes(stem),
        ),
      );
      expect(orphans).toEqual([]);
    });

    describe.each(rules.groups)('categorical group %s', (group) => {
      const members = membersOf(columnsOf(block), group);

      it('has columns in the fixture', () => {
        expect(members.length).toBeGreaterThan(0);
      });

      it('has at most one active column per row, each a 0 or a 1', () => {
        const bad: string[] = [];
        block.rows.forEach((row, i) => {
          const values = members.map((c) => row.features[c]);
          const active = values.filter((v) => v === 1).length;
          const inactive = values.filter((v) => v === 0).length;
          if (active > 1 || active + inactive !== members.length) {
            bad.push(`row ${i}: ${active} active of ${members.length}`);
          }
        });
        expect(bad).toEqual([]);
      });

      it('has at least one row with every column 0, the shape a null category gives', () => {
        const allZero = block.rows.filter((row) =>
          members.every((c) => row.features[c] === 0),
        );
        expect(allZero.length).toBeGreaterThan(0);
      });

      it('has every column active in at least one row', () => {
        const neverActive = members.filter(
          (c) => !block.rows.some((row) => row.features[c] === 1),
        );
        expect(neverActive).toEqual([]);
      });
    });

    it('has every ticker_bucket column active in at least one row', () => {
      const members = membersOf(columnsOf(block), 'ticker_bucket');
      const neverActive = members.filter(
        (c) => !block.rows.some((row) => row.features[c] === 1),
      );
      expect(neverActive).toEqual([]);
    });

    describe('missing values', () => {
      it('has at least one null', () => {
        const nulls = block.rows.reduce(
          (n, row) =>
            n + Object.values(row.features).filter((v) => v === null).length,
          0,
        );
        expect(nulls).toBeGreaterThan(0);
      });

      it('nulls only the listed columns, each group null together', () => {
        const listed = new Set(rules.nullGroups.flat());
        const stray = new Set<string>();
        for (const row of block.rows) {
          for (const [name, v] of Object.entries(row.features)) {
            if (v === null && !listed.has(name)) stray.add(name);
          }
        }
        expect([...stray]).toEqual([]);

        const split: string[] = [];
        for (const group of rules.nullGroups) {
          block.rows.forEach((row, i) => {
            const nulls = group.filter((c) => row.features[c] === null).length;
            if (nulls !== 0 && nulls !== group.length) {
              split.push(`row ${i}: ${group.join('+')}`);
            }
          });
        }
        expect(split).toEqual([]);
      });

      it.each(rules.nullGroups.map((g) => [g.join('+'), g] as const))(
        'has rows with %s all null and rows with all present',
        (_label, group) => {
          for (const c of group) {
            expect(Object.keys(block.rows[0]!.features)).toContain(c);
          }
          const allNull = block.rows.filter((row) =>
            group.every((c) => row.features[c] === null),
          );
          const nonNull = block.rows.filter((row) =>
            group.every((c) => row.features[c] !== null),
          );
          expect(allNull.length).toBeGreaterThan(0);
          expect(nonNull.length).toBeGreaterThan(0);
        },
      );
    });

    it('holds finite expected probabilities in [0, 1]', () => {
      const bad: string[] = [];
      block.rows.forEach((row, i) => {
        for (const key of [
          'expected_prob_raw',
          'expected_prob_calibrated',
        ] as const) {
          const v = row[key];
          if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
            bad.push(`row ${i} ${key}`);
          }
        }
      });
      expect(bad).toEqual([]);
    });
  },
);
