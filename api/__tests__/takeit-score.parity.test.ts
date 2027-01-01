// @vitest-environment node
/**
 * Take-It scorer parity test — the TS margin must match XGBoost's exactly, and
 * the raw and calibrated predictions Python's to 1.2e-7 and 1e-5.
 *
 * Spec: docs/superpowers/specs/takeit-phase3-production-scoring-2026-05-16.md
 *
 * Two models run the same checks (`registerParityTests`):
 *
 * - The CI model: a small model trained on random numbers, with made-up feature
 *   names, and its expected scores. Both are tracked in git
 *   (`ml/tests/fixtures/takeit_ci_model.json` and
 *   `takeit_ci_parity_fixture.json`), so this block runs in CI and in every
 *   fresh worktree and never skips; a missing file fails it. It covers the
 *   walk, the base score, the sigmoid, the isotonic interpolation and the
 *   one-hot rebuild. It cannot cover what only the production bundles have,
 *   such as their feature names and their 300 trees. Regenerate it with
 *   `ml/.venv/bin/python -m ml.src.takeit.generate_ci_parity_model` (`Scripts`
 *   for `bin` on Windows) from the repo root, in the same commit that moves the
 *   `xgboost==` pin in `ml/requirements.txt`.
 * - The real models: `ml/tests/fixtures/takeit_parity_fixture.json` holds
 *   synthetic feature rows per alert type (made up, not real alerts) plus the
 *   Python model's margin, raw and calibrated predictions. The rows sit on
 *   the model's split thresholds and near the calibrator's knots, and
 *   `takeit-parity-fixture-shape.test.ts` holds their row rules (it needs no
 *   bundle, so it runs in CI). Scoring them needs the trained bundles in the
 *   gitignored `ml/data/takeit/`, so this block skips wherever they are absent
 *   and the run stays local. Regenerate the fixture with
 *   `ml/.venv/bin/python -m ml.src.takeit.generate_parity_fixture`
 *   (`ml/.venv/Scripts/python` on Windows), from the repo root, with the
 *   bundle in `ml/data/takeit/`.
 *
 * This is the gate that any future bundle-format change must survive.
 * If parity slips, suspect (in order): isotonic interpolation drift, NaN
 * routing, base_score parsing, tree direction (< vs <=).
 */

import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { expandOneHotCategoricals } from '../_lib/takeit-features.js';
import {
  type TakeitBundle,
  assertBundleCompat,
  featuresFromRow,
  predictTakeitMargin,
  predictTakeitScore,
} from '../_lib/takeit-score.js';

// The margin is held exactly, with no tolerance: this scorer adds in float32 as
// XGBoost does, and the generator checks the same recipe against XGBoost's
// margin on every row it picks.
// Raw-prob parity is held to 1.2e-7, two float32 steps at the top of [0.5, 1).
// The margin is exact, so prob_raw differs only where XGBoost's C-runtime expf
// differs from Math.exp rounded to float32, a float32 step or two on a small
// share of inputs.
// Calibrated parity is gated looser because the isotonic slope can amplify
// that step into a larger output diff: a riser with a slope of 6000 turns
// 1.2e-7 into 7e-4. The generator keeps a row on a steep riser only where its
// prob_raw equals XGBoost's exactly, so 1e-5 holds here and still flags any
// meaningful algorithmic divergence; a 0.001% probability drift is well below
// any trading-decision threshold.
const PARITY_TOLERANCE_RAW = 1.2e-7;
const PARITY_TOLERANCE_CAL = 1e-5;
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE_DIR = path.join(REPO_ROOT, 'ml', 'tests', 'fixtures');
const FIXTURE_PATH = path.join(FIXTURE_DIR, 'takeit_parity_fixture.json');
const CI_MODEL_PATH = path.join(FIXTURE_DIR, 'takeit_ci_model.json');
const CI_FIXTURE_PATH = path.join(FIXTURE_DIR, 'takeit_ci_parity_fixture.json');
const BUNDLE_DIR = path.join(REPO_ROOT, 'ml', 'data', 'takeit');

// Remedies shown in the skip title. Forward slashes so a command pastes
// into Git Bash as well as PowerShell; the venv's interpreter lives in
// bin/ on POSIX and Scripts/ on Windows.
const VENV_PYTHON = `ml/.venv/${process.platform === 'win32' ? 'Scripts' : 'bin'}/python`;
// The fixture is tracked, so a missing one was deleted.
const FIXTURE_FIX =
  'restore it with `git checkout -- ml/tests/fixtures/takeit_parity_fixture.json`';
// `train` alone can't recreate the bundle the fixture was generated from:
// it reads the gitignored training parquet (built from the prod DB) and
// stamps today's version. So copy the bundle, or rebuild every step and
// commit the regenerated fixture.
const BUNDLE_FIX =
  "copy ml/data/takeit/ from a checkout that has the fixture's bundle " +
  `version, or run ${VENV_PYTHON} -m ml.src.takeit.build_training_set, ` +
  `${VENV_PYTHON} -m ml.src.takeit.train and ` +
  `${VENV_PYTHON} -m ml.src.takeit.generate_parity_fixture, then commit ` +
  'the new fixture';
// Both CI-model files are tracked, so a missing one was deleted.
const CI_FIX =
  'restore it with `git checkout -- ml/tests/fixtures/takeit_ci_model.json ' +
  'ml/tests/fixtures/takeit_ci_parity_fixture.json` or regenerate the pair ' +
  `with ${VENV_PYTHON} -m ml.src.takeit.generate_ci_parity_model`;

interface ParityRow {
  features: Record<string, number | null>;
  expected_margin: number;
  expected_prob_raw: number;
  expected_prob_calibrated: number;
}

interface ParityBlock {
  alert_type: 'lottery' | 'silentboom';
  bundle_version: string;
  n_rows: number;
  rows: ParityRow[];
}

interface ParityFixture {
  lottery: ParityBlock;
  silentboom: ParityBlock;
}

function bundlePath(alertType: 'lottery' | 'silentboom'): string {
  return path.join(BUNDLE_DIR, `${alertType}_classifier.json`);
}

// Called only after missingArtifact() found every file.
function loadFixture(): ParityFixture {
  return JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as ParityFixture;
}

function loadBundle(alertType: 'lottery' | 'silentboom'): TakeitBundle {
  return JSON.parse(
    fs.readFileSync(bundlePath(alertType), 'utf8'),
  ) as TakeitBundle;
}

// Skip the real-model parity tests wherever the artifacts are absent.
// `ml/data/` is gitignored, so CI and every fresh clone or worktree lack the
// bundles. takeit-score.test.ts unit-tests the scorer without them, and the
// CI-model block below scores a committed model, so the skip loses only the
// check against the production bundles, which matters whenever a bundle or the
// scorer changes; the skip title says how to get the artifacts back.
function missingArtifact(): { what: string; fix: string } | null {
  if (!fs.existsSync(FIXTURE_PATH)) {
    return { what: `parity fixture ${FIXTURE_PATH}`, fix: FIXTURE_FIX };
  }
  for (const alertType of ['lottery', 'silentboom'] as const) {
    const p = bundlePath(alertType);
    if (!fs.existsSync(p)) {
      return { what: `${alertType} bundle ${p}`, fix: BUNDLE_FIX };
    }
  }
  return null;
}

const missing = missingArtifact();

// Registers the parity tests for one model inside the describe it is called
// from. `label` names the model in a failure message.
function registerParityTests(
  bundle: TakeitBundle,
  block: ParityBlock,
  label: string,
): void {
  it('bundle schema is supported', () => {
    expect(() => assertBundleCompat(bundle)).not.toThrow();
  });

  it('bundle version matches fixture version', () => {
    expect(block.bundle_version).toBe(bundle.version);
  });

  // featuresFromRow reads an absent key as null, and the model routes a
  // null down its default branch, so a row that lost a column would still
  // score without an error. Hold every row to the bundle's exact columns.
  it('every fixture row carries exactly the bundle feature_cols, in order', () => {
    for (let i = 0; i < block.rows.length; i++) {
      expect(
        Object.keys(block.rows[i]!.features),
        `${label} row ${i} feature keys`,
      ).toEqual(bundle.feature_cols);
    }
  });

  it(`margin matches XGBoost exactly for all ${block.n_rows} rows`, () => {
    const diffs: { idx: number; ts: number; py: number }[] = [];
    for (let i = 0; i < block.rows.length; i++) {
      const row = block.rows[i]!;
      const features = featuresFromRow(bundle, row.features);
      const margin = predictTakeitMargin(bundle, features);
      if (margin !== row.expected_margin) {
        diffs.push({ idx: i, ts: margin, py: row.expected_margin });
      }
    }
    if (diffs.length > 0) {
      const summary = diffs
        .slice(0, 5)
        .map(
          (d) =>
            `  row ${d.idx}: ts=${d.ts} py=${d.py} Δ=${Math.abs(d.ts - d.py).toExponential(3)}`,
        )
        .join('\n');
      throw new Error(
        `${label}: ${diffs.length}/${block.rows.length} rows differ in margin:\n${summary}`,
      );
    }
  });

  it(`raw prob matches Python within ${PARITY_TOLERANCE_RAW} for all ${block.n_rows} rows`, () => {
    const diffs: {
      idx: number;
      ts: number;
      py: number;
      absdiff: number;
    }[] = [];
    for (let i = 0; i < block.rows.length; i++) {
      const row = block.rows[i]!;
      const features = featuresFromRow(bundle, row.features);
      const result = predictTakeitScore(bundle, features);
      const diff = Math.abs(result.prob_raw - row.expected_prob_raw);
      if (diff > PARITY_TOLERANCE_RAW) {
        diffs.push({
          idx: i,
          ts: result.prob_raw,
          py: row.expected_prob_raw,
          absdiff: diff,
        });
      }
    }
    if (diffs.length > 0) {
      const summary = diffs
        .slice(0, 5)
        .map(
          (d) =>
            `  row ${d.idx}: ts=${d.ts.toFixed(10)} py=${d.py.toFixed(10)} Δ=${d.absdiff.toExponential(3)}`,
        )
        .join('\n');
      throw new Error(
        `${label}: ${diffs.length}/${block.rows.length} rows exceed raw tolerance ${PARITY_TOLERANCE_RAW}:\n${summary}`,
      );
    }
  });

  it(`calibrated prob matches Python within ${PARITY_TOLERANCE_CAL} for all ${block.n_rows} rows`, () => {
    const diffs: {
      idx: number;
      ts: number;
      py: number;
      absdiff: number;
    }[] = [];
    for (let i = 0; i < block.rows.length; i++) {
      const row = block.rows[i]!;
      const features = featuresFromRow(bundle, row.features);
      const result = predictTakeitScore(bundle, features);
      const diff = Math.abs(
        result.prob_calibrated - row.expected_prob_calibrated,
      );
      if (diff > PARITY_TOLERANCE_CAL) {
        diffs.push({
          idx: i,
          ts: result.prob_calibrated,
          py: row.expected_prob_calibrated,
          absdiff: diff,
        });
      }
    }
    if (diffs.length > 0) {
      const summary = diffs
        .slice(0, 5)
        .map(
          (d) =>
            `  row ${d.idx}: ts=${d.ts.toFixed(10)} py=${d.py.toFixed(10)} Δ=${d.absdiff.toExponential(3)}`,
        )
        .join('\n');
      throw new Error(
        `${label}: ${diffs.length}/${block.rows.length} rows exceed calibrated tolerance ${PARITY_TOLERANCE_CAL}:\n${summary}`,
      );
    }
  });

  it('scores a fixture row identically when inactive one-hots arrive via expandOneHotCategoricals', () => {
    const prefixes = [
      ...bundle.categorical_cols.map((c) => `${c}_`),
      'ticker_bucket_',
    ];
    const isOneHot = (name: string) => prefixes.some((p) => name.startsWith(p));
    for (const row of block.rows) {
      // Recover the raw categorical values from the active (1.0) columns.
      const raw: Record<string, string> = {};
      let ticker = 'NOT_A_TOP_TICKER';
      for (const [name, v] of Object.entries(row.features)) {
        if (v !== 1) continue;
        if (name.startsWith('ticker_bucket_')) {
          const bucket = name.slice('ticker_bucket_'.length);
          if (bucket !== 'OTHER') ticker = bucket;
          continue;
        }
        const col = bundle.categorical_cols.find((c) =>
          name.startsWith(`${c}_`),
        );
        if (col) raw[col] = name.slice(col.length + 1);
      }
      // Live shape: numeric features only, one-hot block rebuilt.
      const live: Record<string, number | null> = {};
      for (const [name, v] of Object.entries(row.features)) {
        if (!isOneHot(name)) live[name] = v;
      }
      Object.assign(live, expandOneHotCategoricals(bundle, raw, ticker));
      const rebuilt = featuresFromRow(bundle, live);
      // The difference, not the two margins, so a failure prints no model value.
      expect(
        Math.abs(predictTakeitMargin(bundle, rebuilt) - row.expected_margin),
      ).toBe(0);
      const result = predictTakeitScore(bundle, rebuilt);
      expect(
        Math.abs(result.prob_raw - row.expected_prob_raw),
      ).toBeLessThanOrEqual(PARITY_TOLERANCE_RAW);
      expect(
        Math.abs(result.prob_calibrated - row.expected_prob_calibrated),
      ).toBeLessThanOrEqual(PARITY_TOLERANCE_CAL);
    }
  });

  it('probabilities are in [0, 1]', () => {
    for (let i = 0; i < block.rows.length; i++) {
      const features = featuresFromRow(bundle, block.rows[i]!.features);
      const r = predictTakeitScore(bundle, features);
      expect(r.prob_raw).toBeGreaterThanOrEqual(0);
      expect(r.prob_raw).toBeLessThanOrEqual(1);
      expect(r.prob_calibrated).toBeGreaterThanOrEqual(0);
      expect(r.prob_calibrated).toBeLessThanOrEqual(1);
    }
  });
}

describe('takeit-score TS↔Python parity on the CI model', () => {
  // Never skips: both files are tracked, so one that is missing was deleted.
  const absent = [CI_MODEL_PATH, CI_FIXTURE_PATH].find(
    (p) => !fs.existsSync(p),
  );
  if (absent !== undefined) {
    it(`has its tracked file ${absent}`, () => {
      throw new Error(`${absent} is tracked in git and is missing; ${CI_FIX}`);
    });
    return;
  }

  registerParityTests(
    JSON.parse(fs.readFileSync(CI_MODEL_PATH, 'utf8')) as TakeitBundle,
    JSON.parse(fs.readFileSync(CI_FIXTURE_PATH, 'utf8')) as ParityBlock,
    'CI model',
  );
});

describe('takeit-score TS↔Python parity', () => {
  if (missing) {
    // A deliberate marker: its title says what is absent and how to get it.
    // With no test at all here, Vitest would fail the suite.
    // CI and fresh worktrees lack the gitignored bundles (see missingArtifact).
    it.skip(`skipped: ${missing.what} is absent; ${missing.fix}`, () => {});
    return;
  }

  const fixture = loadFixture();

  for (const alertType of ['lottery', 'silentboom'] as const) {
    describe(alertType, () => {
      registerParityTests(loadBundle(alertType), fixture[alertType], alertType);
    });
  }
});
