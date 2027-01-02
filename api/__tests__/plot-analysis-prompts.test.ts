// @vitest-environment node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, vi } from 'vitest';

// Mock the calibration module so we can control calibration values
vi.mock('../_lib/plot-analysis-calibration.js', () => ({
  PLOT_CALIBRATIONS: {
    correlations: '',
    range_by_regime: '',
    flow_reliability: '',
    gex_vs_range: '',
    timeline: '',
    day_of_week: '',
    stationarity: '',
    dark_pool_vs_range: '',
    cone_consumption: '',
    prev_day_transition: '',
    clusters_pca: '',
    clusters_heatmap: '',
    pin_settlement: '',
    pin_time_decay: '',
    pin_composite: '',
    flow_by_vix: '',
    cluster_transitions: '',
  } satisfies Record<MLPlotName, string>,
}));

import { ALERT_THRESHOLDS } from '../_lib/alert-thresholds.js';
import { PLOT_ANALYSIS_SYSTEM_PROMPT } from '../_lib/plot-analysis-prompts.js';
import {
  PUBLIC_ML_PLOT_NAMES,
  type MLPlotName,
} from '../../src/data/ml-plot-groups.js';

/** One feature group's text: its heading line to the blank line after it. */
function featureGroup(name: string): string {
  const start = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(`\n${name} (`);
  expect(start, name).toBeGreaterThan(-1);
  const end = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf('\n\n', start + 1);
  expect(end).toBeGreaterThan(start);
  return PLOT_ANALYSIS_SYSTEM_PROMPT.slice(start, end);
}

/** Whether `column` is named in `text`, not just as the tail of another name. */
function names(text: string, column: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_])${column}(?![A-Za-z0-9_])`).test(text);
}

/** One plot_reference block: its opening tag to its closing tag. */
function plotBlock(name: string): string {
  const start = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
    `<plot_reference name="${name}">`,
  );
  expect(start, name).toBeGreaterThan(-1);
  const end = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf('</plot_reference>', start);
  return PLOT_ANALYSIS_SYSTEM_PROMPT.slice(start, end);
}

/** The text of one XML-style tag inside a plot block. */
function tagText(block: string, tag: string): string {
  const open = block.indexOf(`<${tag}>`);
  const close = block.indexOf(`</${tag}>`);
  expect(open, tag).toBeGreaterThan(-1);
  return block.slice(open + tag.length + 2, close);
}

/** A plot's source code with each wrapped comment line joined to the one before. */
function sourceText(name: string): string {
  return tagText(plotBlock(name), 'source_code').replace(/\s*\n\s*#?\s*/g, ' ');
}

/** Every match of `pattern` in `text`, sorted, so a repeat shows as a repeat. */
function tokens(text: string, pattern: RegExp): string[] {
  return (text.match(pattern) ?? []).sort();
}

/** The 8 plots built on the review grade, pulled on 2026-12-04. */
const PULLED_PLOTS = [
  'structure_by_vix',
  'rolling_accuracy',
  'structure_confidence',
  'failure_heatmap',
  'confidence_over_time',
  'feature_importance_comparison',
  'backtest_equity',
  'pnl_distribution',
];

/** The 5 plots that kept their place after the grade was stripped from them. */
const STRIPPED_PLOTS = [
  'gex_vs_range',
  'timeline',
  'dark_pool_vs_range',
  'cone_consumption',
  'prev_day_transition',
];

/** T4: the baseline bullet of section 1, which names the coin flip only for a call with two outcomes. */
const BASELINE_BULLET =
  "- Always compare against the relevant baseline: the up-day rate when a direction call is shown, break-even (90% win rate at 9:1) when a credit spread's win rate is at issue, and the coin flip (50%) only for a call with two outcomes, such as up or down. A hit rate inside a band, such as within 10 pts of settlement, has neither baseline: do not test it against 50% or set it against the 9:1 break-even, and compare it only with other methods' rates over the same days";

describe('plot-analysis-prompts.ts', () => {
  // ============================================================
  // PLOT_ANALYSIS_SYSTEM_PROMPT — structural checks
  // ============================================================
  describe('PLOT_ANALYSIS_SYSTEM_PROMPT', () => {
    it('is a non-empty string', () => {
      expect(typeof PLOT_ANALYSIS_SYSTEM_PROMPT).toBe('string');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT.length).toBeGreaterThan(0);
    });

    it('starts with the ML pipeline analyst role', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain(
        'You are an ML pipeline analyst',
      );
    });

    it('contains the current_date tag', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toMatch(
        /<current_date>\d{4}-\d{2}-\d{2}<\/current_date>/,
      );
    });

    it('contains the important_context section', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('<important_context>');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('The current year is 2026');
    });

    it('contains the deduplication_directive', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain(
        '<deduplication_directive>',
      );
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain(
        'Each plot analysis should be self-contained',
      );
    });

    it('contains the trading_system_context section', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('<trading_system_context>');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('PUT CREDIT SPREAD (PCS)');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('CALL CREDIT SPREAD (CCS)');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('IRON CONDOR (IC)');
    });

    it('contains the analysis_framework with 3 questions', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('<analysis_framework>');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('WHAT DOES THE DATA MEAN?');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain(
        'HOW SHOULD I APPLY THIS TO MY TRADING?',
      );
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain(
        'WHAT SHOULD I WATCH OUT FOR?',
      );
    });

    it('contains the uncertainty_directive', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('<uncertainty_directive>');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain(
        'The source code and underlying data are ground truth',
      );
    });

    it('contains feature_groups definitions', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('<feature_groups>');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('VOLATILITY_FEATURES');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('GEX_FEATURES_T1T2');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('DARK_POOL_FEATURES');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('OPTIONS_VOLUME_FEATURES');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('IV_PCR_FEATURES');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('MAX_PAIN_FEATURES');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('OI_CHANGE_FEATURES');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('VOL_SURFACE_FEATURES');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('GREEK_FEATURES_CORE');
    });

    it('contains the output_format with required JSON fields', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('<output_format>');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('"what_it_means"');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('"how_to_apply"');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('"watch_out_for"');
    });
  });

  // ============================================================
  // The review grade carries hindsight, so no chart, description or number
  // in the prompt is built on it
  // (docs/superpowers/specs/2026-12-04-ml-pull-hindsight-grade-outputs-design.md)
  // ============================================================
  describe('review grade is out of the prompt', () => {
    // analyze-plots.ts sends PLOT_ANALYSIS_SYSTEM_PROMPT as the `system` text of
    // every call, so this is the whole text Claude reads about the grade.
    it.each([
      'structure_correct',
      'recommended_structure',
      'label_confidence',
      'structure correctness',
      'Overall accuracy',
      'majority class',
    ])('the assembled system prompt never says "%s"', (term) => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT.toLowerCase()).not.toContain(
        term.toLowerCase(),
      );
    });

    it('says in the trading context that the review grades are not used, and why', () => {
      const start = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
        '<trading_system_context>',
      );
      const end = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
        '</trading_system_context>',
      );
      const context = PLOT_ANALYSIS_SYSTEM_PROMPT.slice(start, end);

      expect(context).toContain('The review grades are not used.');
      expect(context).toContain(
        'with perfect hindsight of how the day settled',
      );
      expect(context).toContain(
        'If the underlying data still holds such a figure, do not quote it',
      );
    });

    it('takes the day count from the data, and names no fixed day count', () => {
      const start = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
        '<trading_system_context>',
      );
      const end = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
        '</trading_system_context>',
      );

      expect(PLOT_ANALYSIS_SYSTEM_PROMPT.slice(start, end)).toContain(
        'dataset.total_days',
      );
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toMatch(
        /\b(?:36|39|40)\+? (?:total |trading |labeled )?days\b/,
      );
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain('n=36');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain('/36');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain('~39');
    });

    it('gives the significance cut as a function of n, not at one stale n', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain(
        '|r| must exceed about 2/sqrt(n) for p<0.05',
      );
    });

    it('lists no majority-class baseline, and names the up-day rate and the coin flip', () => {
      const line = PLOT_ANALYSIS_SYSTEM_PROMPT.split('\n').find((l) =>
        l.startsWith('- Always compare against the relevant baseline'),
      );

      expect(line).toBeDefined();
      expect(line).not.toMatch(/majority/i);
      expect(line).toContain('up-day rate');
      expect(line).toContain('coin flip (50%)');
    });

    // T4: the coin flip is for a call with two outcomes. A hit rate inside a
    // band (within 10 pts of settlement) has neither baseline: it is not tested
    // against 50% or set against the 9:1 break-even.
    it('gives the coin flip only to a two-outcome call, and a band hit rate neither the 50% nor the 9:1 baseline', () => {
      const line = PLOT_ANALYSIS_SYSTEM_PROMPT.split('\n').find((l) =>
        l.startsWith('- Always compare against the relevant baseline'),
      );

      expect(line).toContain('only for a call with two outcomes');
      expect(line).toContain('do not test it against 50%');
      expect(line).toContain('set it against the 9:1 break-even');
      expect(line).toBe(BASELINE_BULLET);
    });

    it('gives the deduplication example without the gamma_asymmetry figure', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain('gamma_asymmetry r=');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain('-0.997');
    });

    // Compared as sorted arrays, not sets, so a duplicated block fails too. The
    // calibration map is held to the same list in plot-analysis-calibration.test.ts,
    // which this file can't do because it mocks that module.
    it('holds a plot_reference block for exactly the plots the carousel lists, each once', () => {
      const names = [
        ...PLOT_ANALYSIS_SYSTEM_PROMPT.matchAll(
          /<plot_reference name="([^"]+)">/g,
        ),
      ].map((m) => m[1]);

      expect([...names].sort()).toEqual([...PUBLIC_ML_PLOT_NAMES].sort());
      expect(names).toHaveLength(PUBLIC_ML_PLOT_NAMES.size);
    });

    it.each(PULLED_PLOTS)(
      '%s, a pulled plot, has no plot_reference block',
      (name) => {
        expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(
          `<plot_reference name="${name}">`,
        );
      },
    );

    it.each([
      'def plot_structure_by_vix',
      'def plot_rolling_accuracy',
      'def plot_structure_confidence',
      'def plot_failure_heatmap',
      'def plot_confidence_over_time',
      'def plot_feature_importance_comparison',
      'def plot_equity_curves',
      'def plot_pnl_distribution',
      'plot_structure_by_vix',
    ])('carries no source code for the pulled chart: %s', (code) => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(code);
    });

    it('names no backtest, and no Claude Analysis equity curve', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toMatch(/\bbacktest\b/i);
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain('Claude Analysis');
    });

    it.each(STRIPPED_PLOTS)(
      '%s, a stripped chart, says nothing of correctness, misses or accuracy',
      (name) => {
        expect(plotBlock(name)).not.toMatch(
          /correct|accura|\bmiss|fail|wrong/i,
        );
      },
    );

    it('sends clusters_pca to the timeline’s wide-range bars, not to failure days', () => {
      const g = tagText(plotBlock('clusters_pca'), 'analysis_guidance');

      expect(g).not.toMatch(/fail/i);
      expect(g).toContain(
        'whether any cluster is dominated by wide-range days (check by cross-referencing dates with the orange bars of the timeline plot, ranges of 100 pts or more)',
      );
    });

    it('leaves the flow_by_vix block without the pulled chart’s name, and describes its real layout', () => {
      const block = plotBlock('flow_by_vix');
      const context = tagText(block, 'feature_context');

      expect(block).not.toContain('structure_by_vix');
      expect(block).toContain(
        'Bar colors: one per VIX regime (green <15, blue 15-20, orange 20-25, red 25+)',
      );
      expect(block).toContain('X-axis: one group per flow source');
      expect(context).toContain(
        'Each flow source is a group of 4 bars, one per VIX regime',
      );
    });
  });

  // ============================================================
  // The five charts that carried the grade are drawn without it
  // (ml/src/visualize.py, pulled 2026-12-04)
  // ============================================================
  describe('the five stripped charts track visualize.py', () => {
    describe('gex_vs_range', () => {
      it('is one scatter colored by charm pattern, with no correctness panel', () => {
        const block = plotBlock('gex_vs_range');
        const context = tagText(block, 'feature_context');

        expect(block).toContain(
          'subset = df[["gex_oi_t1", "day_range_pts", "charm_pattern"]].dropna()',
        );
        expect(block).toContain('fig, ax = plt.subplots(figsize=(8, 6))');
        expect(block).not.toContain('plt.subplots(1, 2');
        expect(block).toContain('# One scatter, colored by charm pattern');
        expect(context.startsWith('Scatter plot of GEX OI at T1')).toBe(true);
        expect(context).not.toMatch(/dual|right panel|left panel/i);
      });
    });

    describe('timeline', () => {
      it('colors a bar orange from day_range_pts of 100 or more, not from a grade or range_category', () => {
        const block = plotBlock('timeline');
        const context = tagText(block, 'feature_context');

        expect(block).toContain(
          'Orange = day_range_pts >= EXTREME_RANGE_PTS (100), blue otherwise',
        );
        expect(block).toContain('not from range_category');
        expect(context).toContain(
          'orange when the day range was 100 pts or more and blue otherwise',
        );
        expect(block).not.toMatch(/PCS\/CCS\/IC|red shading|shading/i);
      });

      it('copies the footer of visualize.py: days, average range and the orange rule', () => {
        expect(plotBlock('timeline')).toContain(
          '# Footer: "N days  |  avg range X pts  |  orange bar = range of 100 pts or more"',
        );
      });
    });

    describe('dark_pool_vs_range', () => {
      it('is one scatter colored by the S/R ratio, with no correctness panel', () => {
        const block = plotBlock('dark_pool_vs_range');
        const context = tagText(block, 'feature_context');

        expect(block).toContain('fig, ax = plt.subplots(figsize=(8, 6))');
        expect(block).not.toContain('plt.subplots(1, 2');
        expect(block).toContain('# One scatter, colored by support/resistance');
        expect(block).toContain(
          'ax.set_title("DP Premium (EOD) vs Range, by S/R Ratio")',
        );
        expect(block).not.toContain('by Correctness');
        expect(
          context.startsWith('Scatter plot of dark pool total premium'),
        ).toBe(true);
        expect(context).not.toMatch(/dual|right panel|left panel/i);
      });
    });

    describe('cone_consumption', () => {
      it('is one histogram of every day with the figure, with no outcome split', () => {
        const block = plotBlock('cone_consumption');
        const context = tagText(block, 'feature_context');
        const g = tagText(block, 'analysis_guidance');

        expect(block).toContain('fig, ax = plt.subplots(figsize=(8, 5))');
        expect(block).toContain('label=f"All days (n={len(has_data)})"');
        expect(block).toContain('label="65% consumed"');
        expect(block).toContain(
          'ax.set_title("Cone Consumption Distribution")',
        );
        expect(block).toContain(
          'fig.suptitle("How Much of the Opening Cone Is Used at Entry")',
        );
        expect(block).not.toContain('bucket');
        expect(context.startsWith('Histogram of the opening range cone')).toBe(
          true,
        );
        expect(context).toContain('over every day that has the figure');
        expect(g).toContain(
          'this chart carries no outcome, so it cannot say whether entering late helps or hurts',
        );
      });

      // The bins are np.arange(0, 1.1, 0.1) and the line is at x=0.65, so the
      // line splits the 0.6-0.7 bin: no bar edge sits on it, and no bar count
      // gives an exact share past it.
      it('says the 65% line falls inside the 60-70% bin, and asks for a lower and an upper bound on the share past it', () => {
        const block = plotBlock('cone_consumption');
        const context = tagText(block, 'feature_context');
        const g = tagText(block, 'analysis_guidance');

        expect(block).toContain('ax.axvline(x=0.65');
        expect(context).toContain(
          'The 65% line falls inside the 60-70% bin, so no bar boundary matches it.',
        );
        expect(g).toContain(
          'give the share of days at or above 70% (the bars wholly right of the line) as a lower bound and the share at or above 60% (adding the 60-70% bin) as an upper bound that also adds any days the legend counts but no bar shows (n minus the bar total)',
        );
        expect(g).toContain('not one exact share past the line');
        expect(g).not.toContain('count the bars past it');
        expect(g).not.toContain('the share of days right of the 65% line');
      });
    });

    describe('prev_day_transition', () => {
      it('is two plain scatters, with no marker for a day’s outcome', () => {
        const block = plotBlock('prev_day_transition');
        const context = tagText(block, 'feature_context');

        expect(block).toContain('# Blue dots');
        expect(block).toContain(
          '# Red dots = positive VIX change (vol rising)',
        );
        expect(block).toContain(
          '# Green dots = negative VIX change (vol falling)',
        );
        expect(context).toContain('blue dots');
      });
    });
  });

  // ============================================================
  // Max-pain feature group: what max_pain_0dte actually holds
  // ============================================================
  describe('max-pain feature group', () => {
    // max_pain_0dte is the max pain of the nearest monthly SPX expiry on or
    // after the day (UW lists SPX monthlies only), and max_pain_dist is
    // measured from the SPX open. The old text called the first the level
    // settlement gravitates to and the second a distance from current price.
    const MAX_PAIN_0DTE_LINE =
      "  max_pain_0dte — Despite its name, the max pain of the nearest monthly SPX expiry on or after the day (Unusual Whales lists SPX monthlies only), not the day's 0DTE expiry. Fetched by the after-close feature build; whether Unusual Whales computes it from that morning's or that evening's open interest is undocumented.";
    const MAX_PAIN_DIST_LINE =
      '  max_pain_dist — max_pain_0dte minus the SPX open (pts). Negative = the open was above that max pain.';

    /** The MAX_PAIN_FEATURES group: its heading line to the blank line after it. */
    function maxPainGroup(): string {
      const heading = '\nMAX_PAIN_FEATURES:\n';
      const start = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(heading);
      expect(start).toBeGreaterThan(-1);
      const end = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf('\n\n', start + 1);
      expect(end).toBeGreaterThan(start);
      return PLOT_ANALYSIS_SYSTEM_PROMPT.slice(start, end);
    }

    it('gives max_pain_0dte and max_pain_dist as two lines, verbatim, under the MAX_PAIN_FEATURES heading', () => {
      const lines = maxPainGroup().split('\n');

      expect(lines).toContain(MAX_PAIN_0DTE_LINE);
      expect(lines).toContain(MAX_PAIN_DIST_LINE);
    });

    it('no longer says settlement gravitates to max_pain_0dte, or that max_pain_dist is from the current price', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(
        'Settlement gravitates here in the final 2 hours',
      );
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(
        'Distance from current price to max pain',
      );
    });
  });

  // ============================================================
  // Options-volume feature groups: what a 10:00 CT model may read
  // ============================================================
  describe('options-volume feature groups', () => {
    const MORNING_SAFE = [
      'opt_call_oi',
      'opt_put_oi',
      'opt_oi_pcr',
      'prev_day_opt_call_volume',
      'prev_day_opt_put_volume',
      'prev_day_opt_call_premium',
      'prev_day_opt_put_premium',
      'prev_day_opt_bullish_premium',
      'prev_day_opt_bearish_premium',
      'prev_day_opt_call_vol_ask',
      'prev_day_opt_put_vol_bid',
      'prev_day_opt_vol_pcr',
      'prev_day_opt_premium_ratio',
      'prev_day_opt_call_vol_vs_avg30',
      'prev_day_opt_put_vol_vs_avg30',
    ];
    const END_OF_DAY = [
      'opt_call_volume',
      'opt_put_volume',
      'opt_call_premium',
      'opt_put_premium',
      'opt_bullish_premium',
      'opt_bearish_premium',
      'opt_call_vol_ask',
      'opt_put_vol_bid',
      'opt_vol_pcr',
      'opt_premium_ratio',
      'opt_call_vol_vs_avg30',
      'opt_put_vol_vs_avg30',
    ];

    it('names both groups, each once as a heading', () => {
      for (const group of [
        'OPTIONS_VOLUME_FEATURES',
        'OPTIONS_VOLUME_EOD_FEATURES',
      ]) {
        expect(PLOT_ANALYSIS_SYSTEM_PROMPT.split(`\n${group} (`)).toHaveLength(
          2,
        );
      }
    });

    /** Every options-volume column named in a group's text, in order. */
    function optionsVolumeTokens(group: string): string[] {
      return group.match(/(?<!\w)(?:prev_day_)?opt_[a-z0-9_]+/g) ?? [];
    }

    it('names exactly the 15 morning-safe columns in their group and exactly the 12 end-of-day columns in theirs, each once', () => {
      expect(
        optionsVolumeTokens(featureGroup('OPTIONS_VOLUME_FEATURES')).sort(),
      ).toEqual([...MORNING_SAFE].sort());
      expect(
        optionsVolumeTokens(featureGroup('OPTIONS_VOLUME_EOD_FEATURES')).sort(),
      ).toEqual([...END_OF_DAY].sort());
    });

    it('leaves the previous day’s open interest out of both groups', () => {
      for (const group of [
        featureGroup('OPTIONS_VOLUME_FEATURES'),
        featureGroup('OPTIONS_VOLUME_EOD_FEATURES'),
      ]) {
        for (const column of [
          'prev_day_opt_call_oi',
          'prev_day_opt_put_oi',
          'prev_day_opt_oi_pcr',
        ]) {
          expect(names(group, column), column).toBe(false);
        }
      }
    });

    it('puts today’s open interest and the previous day’s twelve in the morning-safe group, known at 10:00 CT', () => {
      const group = featureGroup('OPTIONS_VOLUME_FEATURES');

      expect(group).toContain('all known at 10:00 CT');
      expect(group).toContain(
        'the only options-volume features the ML models read',
      );
      for (const column of MORNING_SAFE) {
        expect(names(group, column), column).toBe(true);
      }
      for (const column of END_OF_DAY) {
        expect(names(group, column), column).toBe(false);
      }
    });

    it('puts the same-day totals in the end-of-day group, known only after the close and for research only', () => {
      const group = featureGroup('OPTIONS_VOLUME_EOD_FEATURES');

      expect(group).toContain('known only after the close');
      expect(group).toContain('no ML model reads them');
      expect(group).toContain('after-the-fact research only');
      for (const column of END_OF_DAY) {
        expect(names(group, column), column).toBe(true);
      }
      for (const column of MORNING_SAFE) {
        expect(names(group, column), column).toBe(false);
      }
    });

    it('tells the analysis not to present an end-of-day total as a morning signal', () => {
      expect(featureGroup('OPTIONS_VOLUME_EOD_FEATURES')).toContain(
        'not a signal anyone had at 10:00 CT',
      );
    });

    it('describes both premium ratios as bullish / (bullish + bearish), not call / put premium', () => {
      for (const group of [
        featureGroup('OPTIONS_VOLUME_FEATURES'),
        featureGroup('OPTIONS_VOLUME_EOD_FEATURES'),
      ]) {
        const line = group.split('\n').find((l) => /premium_ratio —/.test(l));
        expect(line).toBeDefined();
        expect(line).toContain('bullish / (bullish + bearish) premium');
        expect(line).toContain('not a call premium / put premium ratio');
      }
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(
        'Call premium / put premium ratio. Values > 1',
      );
    });

    it('lists the feature groups in order, with the other groups’ headings as they were', () => {
      const start = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf('<feature_groups>');
      const end = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf('</feature_groups>');
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const headings = PLOT_ANALYSIS_SYSTEM_PROMPT.slice(start, end)
        .split('\n')
        .filter((line) => /^[A-Z][A-Z0-9_]*[ :]/.test(line));

      expect(
        headings.map((line) => /^[A-Z][A-Z0-9_]*/.exec(line)?.[0]),
      ).toEqual([
        'VOLATILITY_FEATURES',
        'GEX_FEATURES_T1T2',
        'GREEK_10CT_FEATURES',
        'GREEK_FEATURES_CORE',
        'DARK_POOL_10CT_FEATURES',
        'DARK_POOL_FEATURES',
        'OPTIONS_VOLUME_FEATURES',
        'OPTIONS_VOLUME_EOD_FEATURES',
        'PCR_10CT_FEATURES',
        'IV_PCR_FEATURES',
        'MAX_PAIN_FEATURES',
        'OI_CHANGE_FEATURES',
        'VOL_SURFACE_PREV_DAY_FEATURES',
        'VOL_SURFACE_FEATURES',
      ]);
      // The groups the 10:00 CT work left alone, word for word.
      for (const heading of [
        'VOLATILITY_FEATURES:',
        'GEX_FEATURES_T1T2 (Gamma Exposure at checkpoint 1 and 2):',
        'MAX_PAIN_FEATURES:',
        'OI_CHANGE_FEATURES:',
      ]) {
        expect(headings).toContain(heading);
      }
    });

    // The plot source blocks are hand-copied from ml/src/visualize.py and
    // clustering.py (see the drift note in plot-analysis-prompts.ts). These
    // pin the lines the phase 3a and 3b changes touched.
    describe('plot source blocks track the Python they copy', () => {
      it('clusters_heatmap reads the previous day’s PCR, as clustering.py does', () => {
        const block = plotBlock('clusters_heatmap');
        const summary = block.slice(
          block.indexOf('summary_features = ['),
          block.indexOf(']', block.indexOf('summary_features = [')),
        );

        expect(summary).toContain('"prev_day_opt_vol_pcr"');
        expect(summary).not.toContain('"opt_vol_pcr"');
        expect(block).toContain(
          'previous-day Options PCR (prev_day_opt_vol_pcr',
        );
      });

      it('correlations labels the two same-day columns EOD, as visualize.py does', () => {
        const block = plotBlock('correlations');

        expect(block).toContain('"opt_vol_pcr": "Opt PCR (EOD)"');
        expect(block).toContain('"opt_premium_ratio": "Prem Ratio (EOD)"');
        expect(block).not.toContain('"Opt PCR"');
        expect(block).not.toContain('"Prem Ratio"');
        expect(block).toContain('End-of-Day Dark Pool, Options');
      });

      it('stationarity labels the PCR panel end of day and titles it, as visualize.py does', () => {
        const block = plotBlock('stationarity');

        expect(block).toContain('"opt_vol_pcr": ("Options PCR (end of day)"');
        expect(block).toContain('End-of-day total: not known at 10:00 CT');
      });

      // The flow plots call a source's side from the sign of NCP - NPP, as
      // flow_leans_up and flow_hits in ml/src/utils/__init__.py do
      // (docs/superpowers/specs/2026-12-14-flow-sign-readers.md, phase 4).
      describe('flow plots score the sign of NCP - NPP, not NCP alone', () => {
        const RULE =
          'the sign of NCP - NPP (net call premium minus net put premium)';
        const NO_CALL =
          'a day where they are equal, or either is missing, is not scored';

        /** The quoted column prefixes of the `("prefix", "Label")` pairs. */
        function prefixes(code: string): string[] {
          return [...code.matchAll(/\("([a-z_0-9]+)", "[^"]+"\)/g)].map(
            (m) => m[1] as string,
          );
        }

        it('flow_reliability calls flow_hits once per source prefix and says the rule beside it', () => {
          const code = sourceText('flow_reliability');

          expect(code).toContain('hits = flow_hits(has_flow, prefix)');
          expect(prefixes(code).sort()).toEqual(
            [
              'mt',
              'qqq',
              'qqq_etf',
              'spx',
              'spy',
              'spy_etf',
              'zero_dte',
            ].sort(),
          );
          expect(code).toContain(RULE);
          expect(code.toLowerCase()).toContain(NO_CALL);
          expect(code).toContain('None (source skipped) under 5 scored days');
          expect(code).not.toContain('ncp > 0');
        });

        it('flow_by_vix counts each source through flow_hits_by_vix, which takes its calls from flow_leans_up, and says the rule beside it', () => {
          const code = sourceText('flow_by_vix');

          expect(code).toContain(
            'hits = {prefix: flow_hits_by_vix(df, prefix) for prefix, _label in FLOW_BY_VIX_SOURCES}',
          );
          expect(code).toContain(
            'flow_hits_by_vix takes the call for each day from flow_leans_up(df, prefix, "t1")',
          );
          // The copy describes the code that draws the picture now, not the
          // inline loop it replaced.
          expect(code).not.toContain('top_sources');
          expect(code).not.toContain('leans_up[prefix]');
          expect(prefixes(code).sort()).toEqual(
            ['mt', 'qqq', 'spx', 'spy_etf'].sort(),
          );
          expect(code).toContain(RULE);
          expect(code.toLowerCase()).toContain(NO_CALL);
          expect(code).toContain('fewer than 3 scored days');
          expect(code).toContain(
            'is not scored. A bucket needs at least 3 scored days to draw a bar.',
          );
          expect(code).not.toContain('ncp > 0');
        });

        it('says in plain words that flow_reliability reads NCP - NPP', () => {
          const reliability = tagText(
            plotBlock('flow_reliability'),
            'feature_context',
          );

          expect(reliability).toContain(RULE);
          expect(reliability).toContain('when call buying beats put buying');
          expect(reliability).toContain('fewer than 5 scored days');
        });

        it.each([...PUBLIC_ML_PLOT_NAMES])(
          '%s has no description that says "sign of the NCP"',
          (name) => {
            expect(tagText(plotBlock(name), 'feature_context')).not.toMatch(
              /sign of the NCP/i,
            );
          },
        );

        // The live prompt's SPX 45% figure is the December rescore (NCP - NPP,
        // 152 days, settlement against SPX's 9:00 AM CT price), while this plot
        // scores settlement against the open on the labeled days, so the
        // guidance says the two differ by design and may not present the figure
        // as a result this plot confirms.
        it('flow_reliability guidance asks where SPX Net Flow lands, and says the live 45% is the 152-day 9:00 rescore', () => {
          const g = tagText(plotBlock('flow_reliability'), 'analysis_guidance');

          expect(g).toContain(
            "(2) where SPX Net Flow lands on this plot; this plot scores settlement direction against the open on the labeled days, while the live prompt scores each source against SPX's 9:00 AM CT price over 152 days (SPX Net Flow 45%, no better than chance), so the two figures differ by design: the open-based score also counts the 8:30–9:00 move that the 9:00 flow already reflects,",
          );
          expect(g).not.toContain('still an anti-signal');
          expect(g).not.toContain('156 days');
          expect(g).not.toContain('40% accuracy');
          expect(g).not.toMatch(/confirmed/i);
        });

        // The chart's colors follow the point estimate alone and only the star
        // marks a difference from chance (docs/superpowers/specs/
        // 2026-12-14-rule8-rescore-numbers.md, Phase 4a). The 2026-12-16
        // write-up recommended fading SPX Net Flow at 45% because the legend
        // called every bar under 45% an "anti-signal", so no color band, and no
        // point of the guidance, says "useful", "anti-signal" or "fade" for a
        // bar without a star.
        it('flow_reliability describes its colors by point estimate and the star by the 95% CI, and asks about a move between bands', () => {
          const block = plotBlock('flow_reliability');

          expect(tagText(block, 'feature_context')).toContain(
            'Sources are colored by their point estimate alone: green (55% or more, above chance), gray (45-55%, near chance) or red (under 45%, below chance). An asterisk (*) marks sources whose 95% CI excludes 50%; a bar without one is within what luck can produce, whatever its color.',
          );
          expect(tagText(block, 'analysis_guidance')).toContain(
            '(4) any source that moved to another color band compared to previous runs; runs before 2026-12-14 scored the sign of NCP alone, and runs before 2026-12-17 scored the SPY and QQQ ETF Tides on fewer days, because their stored history held zeros, so a move against those runs may be the method or the data, not the market.',
          );
        });

        it('flow_reliability guidance says only starred sources are trusted for direction, and that a bar below 50% without a star is chance, not a fade', () => {
          const g = tagText(plotBlock('flow_reliability'), 'analysis_guidance');

          expect(g).toContain(
            '(1) which sources are statistically significant — only those with * should be trusted for directional calls, and a source below 50% without * is chance, not a signal to fade,',
          );
        });

        it('flow_reliability block (source, description and guidance) has no anti-signal, Trust: or Fade:', () => {
          const block = plotBlock('flow_reliability');

          expect(block).not.toMatch(/anti-signal/i);
          expect(block).not.toContain('Trust:');
          expect(block).not.toContain('Fade:');
          expect(block).not.toContain('flipped from useful');
        });

        it('flow_reliability source quotes the legend and footer visualize.py draws', () => {
          const code = tagText(plotBlock('flow_reliability'), 'source_code');

          expect(code).toContain(
            '# Legend: "Above chance (55%+)", "Near chance (45–55%)", "Below chance (under 45%)"',
          );
          expect(code).toContain(
            '# Footer: "95% interval above 50%: X, Y | 95% interval below 50%: Z | * = 95% interval excludes 50%. A bar without * is within chance, whatever its color."',
          );
        });

        // The Rule 8 weights were not rescored: the live prompt kept them from
        // the older NCP-alone scoring.
        it('flow_reliability guidance says the Rule 8 weights came from the older NCP-alone scoring and were kept', () => {
          const g = tagText(plotBlock('flow_reliability'), 'analysis_guidance');

          expect(g).toContain(
            'does it match Rule 8 weighting (Market Tide 30%, QQQ 25%, ETF Tide 20%, SPY 15%, SPX 10%)? Those weights came from the older NCP-alone scoring and were kept when the accuracy figures were rescored.',
          );
        });

        // Every Market Tide 61% in this prompt came from the old NCP-alone
        // scoring, and the next regeneration changes it.
        it('pairs no Market Tide with a 61% figure in any description, guidance or rule of the system prompt, however worded', () => {
          const pairing = /Market Tide.{0,80}61%|61%.{0,80}Market Tide/is;

          for (const name of PUBLIC_ML_PLOT_NAMES) {
            const block = plotBlock(name);

            for (const tag of ['feature_context', 'analysis_guidance']) {
              expect(tagText(block, tag), `${name} ${tag}`).not.toMatch(
                pairing,
              );
            }
          }
          // The whole text Claude reads, which takes in the analysis rules.
          expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toMatch(pairing);
        });

        it('gives the sample-size rule an example that names no source and no figure from the old scoring', () => {
          const line = PLOT_ANALYSIS_SYSTEM_PROMPT.split('\n').find((l) =>
            l.startsWith('- Always state sample sizes inline'),
          );

          expect(line).toBe(
            '- Always state sample sizes inline: "a source at 58% (k of n days)" not just "a source at 58%", with k and n taken from the data or the plot\'s labels',
          );
        });

        // Wilson 95% interval: 7 of 10 is [0.397, 0.892], 0.495 wide. It is not
        // centred on 70%, so it is given as a width, not as "+/-". (6 of 10 is
        // [0.313, 0.832]; a half-width of 0.15 is about n=40, 24 of 40:
        // [0.446, 0.737].)
        it('flow_by_vix guidance gives the Wilson interval at n=10 as about 50pp wide, with the 7-of-10 interval', () => {
          const g = tagText(plotBlock('flow_by_vix'), 'analysis_guidance');

          expect(g).toContain(
            'at n=10 a Wilson 95% interval is about 50pp wide, so a 7-of-10 (70%) bar has a CI of about [40%, 89%] — flag any bar whose stored interval overlaps 50%',
          );
          // "implied CI" invites Claude to compute its own interval, which is
          // what the stored wilson_95 is there to stop.
          expect(g).not.toContain('implied CI');
          for (const old of [
            '±15pp',
            '[46%, 76%]',
            '±26pp',
            '[31%, 83%]',
            'half-width',
          ]) {
            expect(g, old).not.toContain(old);
          }
        });

        it('flow_by_vix asks whether Market Tide accuracy drops in some VIX regime, with no figure', () => {
          const context = tagText(plotBlock('flow_by_vix'), 'feature_context');

          expect(context).toContain(
            'whether Market Tide accuracy drops in some VIX regime, which would justify down-weighting flow signals in high-vol sessions',
          );
          expect(context).not.toContain('15-20 VIX to near-50%');
        });

        it('flow_reliability guidance dates the two method and data changes that can move a bar against earlier runs', () => {
          const g = tagText(plotBlock('flow_reliability'), 'analysis_guidance');

          expect(g).toContain(
            'runs before 2026-12-14 scored the sign of NCP alone',
          );
          expect(g).toContain(
            'runs before 2026-12-17 scored the SPY and QQQ ETF Tides on fewer days, because their stored history held zeros',
          );
          expect(g).toContain(
            'a move against those runs may be the method or the data, not the market.',
          );
          expect(g).not.toContain('runs before this change');
        });

        // The 2026-12-16 flow_by_vix write-up called the other sources
        // "anti-signals" at VIX 20 and up, on buckets of a few days.
        it('flow_by_vix guidance says a bar below 50% whose interval overlaps 50% is chance, not a fade', () => {
          const g = tagText(plotBlock('flow_by_vix'), 'analysis_guidance');

          expect(g).toContain(
            'flag any bar whose stored interval overlaps 50%; a bar below 50% whose interval overlaps 50% is chance, not a signal to fade, (5)',
          );
        });
      });
    });
  });

  // ============================================================
  // Quote each number off its own bar, and call a result validated only when a
  // test clears chance. The 2026-12-17 flow_by_vix write-up misread two bars
  // (a 78% bar as "below 50%", a 44% bar as 33%) and called a result with
  // p = 0.26 "statistically validated"; the old rule let any n above 20 with a
  // clear-looking gap count as validated.
  // ============================================================
  describe('write-up rules: each number from its own bar, validated only past chance', () => {
    /** One numbered section of the analysis framework, heading to the next heading. */
    function frameworkSection(heading: string, next: string): string {
      const start = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(heading);
      expect(start, heading).toBeGreaterThan(-1);
      const end = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(next, start);
      expect(end, next).toBeGreaterThan(start);
      return PLOT_ANALYSIS_SYSTEM_PROMPT.slice(start, end);
    }

    const sectionOne = () =>
      frameworkSection(
        '1. WHAT DOES THE DATA MEAN?',
        '2. HOW SHOULD I APPLY THIS TO MY TRADING?',
      );
    const sectionTwo = () =>
      frameworkSection(
        '2. HOW SHOULD I APPLY THIS TO MY TRADING?',
        '3. WHAT SHOULD I WATCH OUT FOR?',
      );

    describe('validated', () => {
      it('no longer lets n>20 with a clear effect count as validated', () => {
        expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(
          'n>20 with clear effect',
        );
        expect(sectionTwo()).not.toMatch(/n\s*>\s*20/);
        expect(sectionTwo()).not.toContain('Distinguish between rules');
      });

      it('calls a result validated, significant or confirmed only at p<0.05 or when a 95% interval excludes the baseline', () => {
        const rules = sectionTwo();

        expect(rules).toContain(
          'validated, significant or confirmed only when its test clears chance',
        );
        expect(rules).toContain('p<0.05');
        expect(rules).toContain('a 95% interval that excludes the baseline');
      });

      it('says a large n or a large-looking gap alone does not validate, and anything else is a hypothesis', () => {
        const rules = sectionTwo();

        expect(rules).toContain(
          'A large n or a large-looking gap alone does not make it so',
        );
        expect(rules).toContain('hypothesis that needs more data');
      });

      it('bars validated, significant and confirmed when p is at or above 0.05, and says what to write instead', () => {
        const rules = sectionTwo();

        expect(rules).toContain('when its p is at or above 0.05');
        expect(rules).toContain('write "not significant" or "within chance"');
      });
    });

    describe('numbers', () => {
      it('section 1 says to read every quoted number off the label of the exact bar, cell or point', () => {
        const rules = sectionOne();

        expect(rules).toContain(
          'off the label of the exact bar, cell or point',
        );
        expect(rules).toContain('or from the underlying data for that item');
        expect(rules).toContain('name that item with it');
      });

      it('section 1 names both the group and the bar for a grouped chart', () => {
        expect(sectionOne()).toContain(
          'for a grouped chart, both the group and the bar',
        );
      });

      it('section 1 asks for a check of each group before "across all", "in every" or "consistently"', () => {
        const rules = sectionOne();

        expect(rules).toContain(
          'holds "across all", "in every" or "consistently"',
        );
        expect(rules).toContain("check each group's value");
        expect(rules).toContain('name any group that breaks it');
      });
    });

    describe('flow_by_vix', () => {
      it('source says each drawn bar carries a whole-percent accuracy label above it, with no day count', () => {
        expect(sourceText('flow_by_vix')).toContain(
          'Each drawn bar carries its accuracy as a whole-percent label above it',
        );
        expect(sourceText('flow_by_vix')).toContain('with no day count');
      });

      it('source puts the legend outside the axes, to the right, with the colors and the coin-flip line', () => {
        const legend = sourceText('flow_by_vix');

        expect(legend).toContain('outside the axes, to the right');
        expect(legend).toContain('titled "VIX Regime"');
        expect(legend).toContain('"Coin flip (50%)"');
      });

      it('focus no longer says the spread validates the source ranking', () => {
        const g = tagText(plotBlock('flow_by_vix'), 'analysis_guidance');

        expect(g).not.toContain('validates the source ranking');
        expect(g).not.toMatch(/validat/i);
      });

      it('focus supports the ranking only when the compared intervals do not overlap at the bucket n, else within chance', () => {
        const g = tagText(plotBlock('flow_by_vix'), 'analysis_guidance');

        expect(g).toContain('supports the source ranking only if');
        expect(g).toContain('do not overlap at the n of that bucket');
        expect(g).toContain('otherwise say it is within chance');
      });

      it('focus takes each bar’s n, correct count and Wilson interval from eda.flow_by_vix, and uses a label only to find the bar', () => {
        const g = tagText(plotBlock('flow_by_vix'), 'analysis_guidance');

        expect(g).toContain(
          'take the n, correct count and Wilson 95% interval of each bar from eda.flow_by_vix in the underlying data',
        );
        expect(g).toContain('use a bar label only to find its bar');
      });

      it('focus says the stored interval is a Wilson interval, and that any other interval names its method', () => {
        const g = tagText(plotBlock('flow_by_vix'), 'analysis_guidance');

        expect(g).toContain('the stored interval is a Wilson interval');
        expect(g).toContain('name the method of any other interval you quote');
      });

      it('focus no longer has the bucket n bounded from dataset.total_days as an estimate, or says the plot prints no n', () => {
        const g = tagText(plotBlock('flow_by_vix'), 'analysis_guidance');

        expect(g).not.toContain(
          'bound it from dataset.total_days and say it is an estimate',
        );
        expect(g).not.toContain('the plot prints no n per bar');
      });

      it('focus takes the value of each bucket from eda.flow_by_vix before saying a source stays above 55%', () => {
        const g = tagText(plotBlock('flow_by_vix'), 'analysis_guidance');

        expect(g).toContain(
          'take the value of each bucket from eda.flow_by_vix',
        );
        expect(g).not.toContain(
          'read the value of each bucket from its own bar label',
        );
      });

      it('source says the counts come from flow_hits_by_vix and that save_findings stores them as flow_by_vix', () => {
        const stored = sourceText('flow_by_vix');

        expect(stored).toContain('come from flow_hits_by_vix');
        expect(stored).toContain(
          'eda.save_findings stores them as flow_by_vix with correct, total, rate and wilson_95',
        );
      });
    });

    // The 2026-12-18 flow_reliability write-up worked out its own star
    // threshold ("15 of 22"; it takes 16), quoted a symmetric +/- interval
    // (a Wilson interval is not symmetric) and called a bar printing 55%
    // "just above the 55% green-bar threshold" (docs/superpowers/specs/
    // 2026-12-18-flow-reliability-intervals.md). eda.flow_reliability now
    // stores each source's interval, printed percent and star thresholds, and
    // the prompt sends the write-up to them.
    describe('flow_reliability', () => {
      const guidance = () =>
        tagText(plotBlock('flow_reliability'), 'analysis_guidance');

      it('guidance takes each source’s counts, interval and printed percent from eda.flow_reliability, and uses a label only to find the bar', () => {
        const g = guidance();

        expect(g).toContain(
          "Take each source's correct count, scored days, Wilson 95% interval and printed percent from eda.flow_reliability in the underlying data (correct, total, wilson_95 and printed_pct, under the source's label)",
        );
        expect(g).toContain('use a bar label only to find its bar');
        for (const key of [
          'wilson_95',
          'printed_pct',
          'star_at_or_above',
          'star_at_or_below',
        ]) {
          expect(names(g, key), key).toBe(true);
        }
      });

      it('guidance says rate and wilson_95 are fractions, with the example [0.43, 0.803] reading as 43% to 80%', () => {
        expect(guidance()).toContain(
          'rate and wilson_95 are fractions, so [0.43, 0.803] reads as 43% to 80%',
        );
      });

      it('guidance says to quote both ends of the stored interval, never a ± half-width, and that ± appears only in that prohibition', () => {
        const g = guidance();

        expect(g).toContain(
          'Quote both ends of the stored interval, never a ± half-width, because a Wilson interval is not symmetric around the rate.',
        );
        expect(g.match(/±/g)).toHaveLength(1);
      });

      it('guidance says the stored interval is a Wilson interval, and that any other interval names its method', () => {
        const g = guidance();

        expect(g).toContain('The stored interval is a Wilson interval');
        expect(g).toContain('name the method of any other interval you quote');
      });

      it('guidance says to quote the stored star thresholds out of the source’s total, and never to work one out', () => {
        const g = guidance();

        expect(g).toContain(
          'Whenever you say how many correct calls a star would take, quote star_at_or_above',
        );
        expect(g).toContain('or star_at_or_below');
        expect(g).toContain(
          "out of that source's total, and never work one out",
        );
        expect(g).not.toContain('15 of 22');
      });

      it('guidance says a threshold holds only at the current total, so it is not a number of further correct days, with the 14-of-22 example', () => {
        const g = guidance();

        expect(g).toContain(
          "A threshold holds only at the source's current total, so do not turn it into a number of further correct days",
        );
        expect(g).toContain(
          "14 of 22 against a threshold of 16 is not '2 more': 16 of 24 still has no star ([0.467, 0.820])",
        );
      });

      // "N more days" is the last step of two statements that lead to it: how
      // many calls a source is short of its star, and a projection of the days
      // or the rate it would need. The threshold sentence alone bans the end,
      // so the guidance bans both steps right after it.
      it('guidance bars the calls-short-of-a-star count and the days-or-rate-needed projection, right after the 14-of-22 example', () => {
        expect(guidance()).toContain(
          '16 of 24 still has no star ([0.467, 0.820]). Do not state how many calls a source is short of its threshold, and do not work out how many days, or what rate, a source would need to earn a star.',
        );
      });

      // The 2026-12-20 write-up turned a star threshold into a rate ("4 or
      // fewer correct of 18 ... would require a 22% rate"). The guidance has
      // to name the count form (16 of 22) as the only way to quote one.
      it('guidance says to quote a star threshold only as a count out of the source’s total, never as a percent or a rate, right after the days-or-rate-needed ban', () => {
        expect(guidance()).toContain(
          "would need to earn a star. Quote a star threshold only as a count out of the source's total, such as 16 of 22, never as a percent or a rate.",
        );
      });

      // The same write-up read the right-call interval [23%, 61%] as "wrong
      // up to 61% of the time"; as a wrong-rate the upper end is 77%. Every
      // rate and interval on this plot is the share of calls a source got
      // right, so the guidance bars restating one as a wrong rate.
      it('guidance says every rate and interval is the share of calls a source got right, so none is restated as how often it is wrong, right before the color rule', () => {
        expect(guidance()).toContain(
          "Every rate and interval here is the share of calls a source got right, so never restate one as how often a source is wrong: a right-call interval of [0.25, 0.60] does not mean wrong up to 60% of the time. A bar's color follows printed_pct",
        );
      });

      it('guidance says a bar’s color follows printed_pct, with a 12-of-22 green and a 10-of-22 gray example that name no source', () => {
        const g = guidance();
        const start = g.indexOf("A bar's color follows printed_pct");
        const end = g.indexOf('is gray.', start);

        expect(start).toBeGreaterThan(-1);
        expect(end).toBeGreaterThan(start);
        const sentence = g.slice(start, end + 'is gray.'.length);
        expect(sentence).toContain(
          "A bar's color follows printed_pct, the whole percent on the bar, not the unrounded rate:",
        );
        expect(sentence).toContain(
          'a source at 12 of 22 (rate 0.545) prints 55% and is green, and one at 10 of 22 (rate 0.455) prints 45% and is gray.',
        );
        // The names and counts change at the next regeneration, so the example
        // may not name a source.
        expect(sentence).not.toMatch(
          /\b(?:SPY|QQQ|SPX|ETF|Tide|Market|0DTE|Index|Net Flow)\b/,
        );
        // Every new instruction, from the first to the last, names none.
        const added = g.slice(
          g.indexOf("Take each source's correct count"),
          end + 'is gray.'.length,
        );
        expect(added).not.toMatch(
          /\b(?:SPY|QQQ|SPX|ETF|Tide|Market|0DTE|Index|Net Flow)\b/,
        );
      });

      it('description says the colors compare the whole percent printed on the bar, still by point estimate alone', () => {
        const context = tagText(
          plotBlock('flow_reliability'),
          'feature_context',
        );

        expect(context).toContain(
          'The colors compare the whole percent printed on the bar, not the unrounded rate',
        );
        expect(context).toContain('by their point estimate alone');
      });

      it('source says the colors compare the whole percent the bar prints, still by point estimate alone', () => {
        const stored = sourceText('flow_reliability');

        expect(stored).toContain('acc = correct / total');
        expect(stored).toContain('Colors by point estimate alone');
        expect(stored).toContain(
          'compared on the whole percent the bar prints, round(acc * 100)',
        );
      });

      it('source names the stored keys eda.save_findings writes as eda.flow_reliability', () => {
        const stored = sourceText('flow_reliability');

        expect(stored).toContain(
          'eda.save_findings stores each drawn source as eda.flow_reliability[label] with correct, total, rate, wilson_95, printed_pct, star_at_or_above and star_at_or_below',
        );
        expect(stored).toContain(
          'rate and wilson_95 are fractions, not percent',
        );
      });
    });
  });

  // ============================================================
  // The 10:00 CT feature groups: what the ML models read, and the end-of-day
  // or retired columns they replaced
  // (docs/superpowers/specs/2026-11-26-ml-morning-features-design.md)
  // ============================================================
  describe('10:00 CT feature groups', () => {
    // [morning group, its columns, end-of-day group, its columns, pattern that
    // finds the family's names in a group's text]
    const FAMILIES = [
      {
        label: 'greek',
        morning: 'GREEK_10CT_FEATURES',
        morningColumns: [
          'agg_net_gamma',
          'dte0_net_charm',
          'dte0_charm_pct',
          'charm_slope_10ct',
        ],
        endOfDay: 'GREEK_FEATURES_CORE',
        endOfDayColumns: ['charm_slope'],
        family:
          /(?<!\w)(?:agg_net_gamma|dte0_net_charm|dte0_charm_pct|charm_slope(?:_10ct)?)(?!\w)/g,
      },
      {
        label: 'dark pool',
        morning: 'DARK_POOL_10CT_FEATURES',
        morningColumns: [
          'dp_total_premium_10ct',
          'dp_cluster_count_10ct',
          'dp_top_cluster_dist_10ct',
          'dp_support_premium_10ct',
          'dp_resistance_premium_10ct',
          'dp_support_resistance_ratio_10ct',
          'dp_concentration_10ct',
        ],
        endOfDay: 'DARK_POOL_FEATURES',
        endOfDayColumns: [
          'dp_total_premium',
          'dp_cluster_count',
          'dp_top_cluster_dist',
          'dp_support_premium',
          'dp_resistance_premium',
          'dp_support_resistance_ratio',
          'dp_concentration',
        ],
        family: /(?<!\w)dp_[a-z0-9_]+/g,
      },
      {
        label: 'PCR and IV',
        morning: 'PCR_10CT_FEATURES',
        morningColumns: [
          'pcr_open',
          'pcr_trend_t1_t2',
          'pcr_max_10ct',
          'pcr_min_10ct',
          'pcr_range_10ct',
          'pcr_spike_count_10ct',
        ],
        endOfDay: 'IV_PCR_FEATURES',
        endOfDayColumns: [
          'iv_open',
          'iv_max',
          'iv_range',
          'iv_crush_rate',
          'iv_spike_count',
          'iv_at_t2',
          'pcr_max',
          'pcr_min',
          'pcr_range',
          'pcr_spike_count',
        ],
        family: /(?<!\w)(?:iv|pcr)_[a-z0-9_]+/g,
      },
      {
        label: 'vol surface',
        morning: 'VOL_SURFACE_PREV_DAY_FEATURES',
        morningColumns: ['prev_day_iv_rank'],
        endOfDay: 'VOL_SURFACE_FEATURES',
        endOfDayColumns: [
          'iv_ts_slope_0d_30d',
          'iv_ts_contango',
          'iv_ts_spread',
          'uw_rv_30d',
          'uw_iv_rv_spread',
          'uw_iv_overpricing_pct',
          'iv_rank',
        ],
        family:
          /(?<!\w)(?:iv_ts_[a-z0-9_]+|uw_[a-z0-9_]+|(?:prev_day_)?iv_rank)(?!\w)/g,
      },
    ];

    it.each(FAMILIES)(
      '$label: the morning group names exactly its model columns, each once',
      ({ morning, morningColumns, family }) => {
        expect(tokens(featureGroup(morning), family)).toEqual(
          [...morningColumns].sort(),
        );
      },
    );

    it.each(FAMILIES)(
      '$label: the end-of-day group names exactly the old columns, each once',
      ({ endOfDay, endOfDayColumns, family }) => {
        expect(tokens(featureGroup(endOfDay), family)).toEqual(
          [...endOfDayColumns].sort(),
        );
      },
    );

    it.each(FAMILIES)(
      '$label: each morning group is morning-safe and read by the ML models, each old group is research only',
      ({ morning, endOfDay }) => {
        const morningGroup = featureGroup(morning);
        expect(morningGroup).toContain('morning-safe');
        expect(morningGroup).toContain('the ML models read');
        expect(morningGroup).not.toContain('no ML model reads');

        const oldGroup = featureGroup(endOfDay);
        expect(oldGroup).toContain('no ML model reads');
        expect(oldGroup).toContain('after-the-fact research only');
        expect(oldGroup).toContain('not a signal anyone had at 10:00 CT');
        expect(oldGroup).not.toContain('morning-safe');
      },
    );

    it('says in each morning heading that the columns are cut at 10:00 CT, or the previous trading day’s', () => {
      // The slice starts at the newline before the heading: '' then the heading.
      const heading = (name: string) => featureGroup(name).split('\n')[1];

      for (const name of [
        'DARK_POOL_10CT_FEATURES',
        'PCR_10CT_FEATURES',
        'GREEK_10CT_FEATURES',
      ]) {
        expect(heading(name), name).toMatch(/(?:cut at|known by) 10:00 CT/);
      }
      expect(heading('VOL_SURFACE_PREV_DAY_FEATURES')).toContain(
        "the previous trading day's value",
      );
    });

    it('calls the old IV columns retired, with the date the monitor stopped', () => {
      const group = featureGroup('IV_PCR_FEATURES');

      expect(group).toContain('retired IV monitor');
      for (const column of ['iv_open', 'iv_at_t2']) {
        const line = group.split('\n').find((l) => names(l, column));
        expect(line, column).toContain('Retired (source stopped 2026-04-30)');
      }
    });

    /** The line of `group` that describes `column`. */
    const columnLine = (group: string, column: string) =>
      featureGroup(group)
        .split('\n')
        .find((l) => names(l, column));

    // The build compares each reading with the one five before it, so one jump
    // that holds is counted about five times.
    it.each([
      ['PCR_10CT_FEATURES', 'pcr_spike_count_10ct'],
      ['IV_PCR_FEATURES', 'pcr_spike_count'],
      ['IV_PCR_FEATURES', 'iv_spike_count'],
    ])('%s: %s counts readings, not separate spikes', (group, column) => {
      expect(columnLine(group, column), column).toMatch(
        /counts readings, not separate spikes/i,
      );
    });

    it('states the spike thresholds the build counts with', () => {
      expect(columnLine('PCR_10CT_FEATURES', 'pcr_spike_count_10ct')).toContain(
        `${ALERT_THRESHOLDS.RATIO_DELTA_MIN} or more away, up or down`,
      );

      const iv = columnLine('IV_PCR_FEATURES', 'iv_spike_count');
      expect(iv).toContain(
        `at least ${ALERT_THRESHOLDS.IV_JUMP_MIN * 100} vol point (${ALERT_THRESHOLDS.IV_JUMP_MIN}) above`,
      );
      // The stored price is SPY's, so the test never reached its size in SPX.
      expect(iv).toContain(
        `left out if the price had moved ${ALERT_THRESHOLDS.IV_PRICE_MAX_MOVE} or more, but the stored price is SPY's`,
      );
      expect(iv).toContain('about 50 SPX points and it left out none');
    });

    // Missing readings take comparisons away, so the put/call counts of a day
    // with long gaps are mostly too low.
    it.each([
      ['PCR_10CT_FEATURES', 'pcr_spike_count_10ct'],
      ['IV_PCR_FEATURES', 'pcr_spike_count'],
    ])('%s: %s warns that long gaps count low', (group, column) => {
      expect(columnLine(group, column), column).toMatch(
        /with long gaps in its readings (?:tends to count|usually counts) low/,
      );
    });

    it('keeps the three morning-safe greek columns out of the end-of-day group, and says why they stay', () => {
      expect(featureGroup('GREEK_10CT_FEATURES')).toContain(
        'equals the 10:00 CT snapshot on every multi-snapshot date',
      );
      expect(featureGroup('GREEK_FEATURES_CORE')).toContain(
        'other greek columns are known by 10:00 CT and sit in the group above',
      );
    });

    it('opens the feature groups with the naming convention: _10ct, prev_day_, and an unsuffixed end-of-day twin', () => {
      const start = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf('<feature_groups>');
      const firstGroup = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
        '\nVOLATILITY_FEATURES:',
      );
      expect(start).toBeGreaterThan(-1);
      expect(firstGroup).toBeGreaterThan(start);

      expect(PLOT_ANALYSIS_SYSTEM_PROMPT.slice(start, firstGroup)).toContain(
        "Column naming: a _10ct suffix means the value was cut at 10:00 CT, a prev_day_ prefix means the previous trading day's value, and a column with neither whose twin has one is the end-of-day version.",
      );
    });

    it('leaves the old group names in the prompt, so a reader of the Python finds them', () => {
      for (const name of [
        'GREEK_FEATURES_CORE',
        'DARK_POOL_FEATURES',
        'IV_PCR_FEATURES',
        'VOL_SURFACE_FEATURES',
      ]) {
        expect(PLOT_ANALYSIS_SYSTEM_PROMPT.split(`\n${name} (`)).toHaveLength(
          2,
        );
      }
    });
  });

  // ============================================================
  // The plot blocks follow the Python of tasks 9 to 11
  // (ml/src/visualize.py, clustering.py): the labels they print
  // ============================================================
  describe('plot source blocks track the 10:00 CT labels', () => {
    // The 24 columns of plot_correlation_heatmap, by what they are.
    const MODEL_FEATURES = [
      'vix',
      'vix1d',
      'vix1d_vix_ratio',
      'gex_oi_t1',
      'gex_dir_t1',
      'gex_vol_t1',
      'agg_net_gamma',
      'dte0_charm_pct',
      'flow_agreement_t1',
      'mt_ncp_t1',
      'spx_ncp_t1',
      'spy_ncp_t1',
      'qqq_ncp_t1',
      'spy_etf_ncp_t1',
      'max_pain_dist',
    ];
    const RESEARCH_COLUMNS = [
      'charm_slope',
      'dp_total_premium',
      'dp_support_resistance_ratio',
      'dp_concentration',
      'opt_vol_pcr',
      'opt_premium_ratio',
      'iv_open',
      'iv_crush_rate',
    ];
    const OUTCOME = 'day_range_pts';

    /** The quoted names in the Python list that starts at `opener`. */
    function pythonList(block: string, opener: string): string[] {
      const start = block.indexOf(opener);
      expect(start, opener).toBeGreaterThan(-1);
      const end = block.indexOf(']', start);
      return [...block.slice(start, end).matchAll(/"([a-z0-9_]+)"/g)].map(
        (m) => m[1] as string,
      );
    }

    /** The columns of `candidates` that `text` names. */
    function named(text: string, candidates: string[]): string[] {
      return candidates.filter((c) => names(text, c)).sort();
    }

    describe('correlations', () => {
      it('plots the 24 columns, which are the model features, the research columns and the outcome', () => {
        const plotted = pythonList(plotBlock('correlations'), 'features = [');

        expect([...plotted].sort()).toEqual(
          [...MODEL_FEATURES, ...RESEARCH_COLUMNS, OUTCOME].sort(),
        );
        expect(plotted).toHaveLength(24);
      });

      it('labels the end-of-day and retired columns, as visualize.py does', () => {
        const block = plotBlock('correlations');

        for (const label of [
          '"charm_slope": "Charm Slope (EOD)"',
          '"dp_total_premium": "DP Premium (EOD)"',
          '"dp_support_resistance_ratio": "DP S/R Ratio (EOD)"',
          '"dp_concentration": "DP Conc. (EOD)"',
          '"iv_open": "IV Open (retired)"',
          '"iv_crush_rate": "IV Crush (EOD, retired)"',
        ]) {
          expect(block).toContain(label);
        }
        for (const bare of [
          '"Charm Slope"',
          '"DP Premium"',
          '"DP S/R Ratio"',
          '"DP Conc."',
          '"IV Open"',
          '"IV Crush"',
        ]) {
          expect(block, bare).not.toContain(bare);
        }
        expect(block).toContain(
          'ax.set_title("Feature Correlations (incl. End-of-Day Dark Pool, Options, Charm Slope, IV)")',
        );
      });

      it('names exactly the 15 model features, and exactly the 8 research columns, in its description', () => {
        const context = tagText(plotBlock('correlations'), 'feature_context');
        const modelSentence = context.slice(
          context.indexOf('Of the 24 columns, '),
          context.indexOf('day_range_pts is the outcome'),
        );
        const researchSentence = context.slice(
          context.indexOf('no ML model reads:'),
          context.indexOf('Their correlation'),
        );
        const everyColumn = [...MODEL_FEATURES, ...RESEARCH_COLUMNS, OUTCOME];

        expect(modelSentence).toContain('15 are model features');
        expect(named(modelSentence, everyColumn)).toEqual(
          [...MODEL_FEATURES].sort(),
        );
        expect(context).toContain(
          'the other 8 are research columns that no ML model reads',
        );
        expect(named(researchSentence, everyColumn)).toEqual(
          [...RESEARCH_COLUMNS].sort(),
        );
      });

      it('says the research columns are end-of-day or retired, and that their correlation with the range is hindsight', () => {
        const context = tagText(plotBlock('correlations'), 'feature_context');

        expect(context).toContain('(labeled EOD) are end-of-day figures');
        expect(context).toContain(
          'iv_open (labeled retired) comes from the IV monitor, which stopped on 2026-04-30',
        );
        expect(context).toContain(
          'That is hindsight, not a relationship a model or a 10:00 CT trade can exploit.',
        );
        expect(context).not.toContain('21 are model features');
      });

      it('says which columns the models read in place of each research column, and that no model reads an IV column', () => {
        const context = tagText(plotBlock('correlations'), 'feature_context');

        expect(context).toContain(
          "For the charm slope and the dark-pool columns the models read the _10ct versions; for the two options-volume columns they read the previous day's values (prev_day_opt_vol_pcr, prev_day_opt_premium_ratio); no model reads an IV column.",
        );
        // iv_open and iv_crush_rate have no morning version, so the old blanket
        // claim was false for four of the eight.
        expect(context).not.toContain(
          'The models read the 10:00 CT versions of those instead.',
        );
        expect(context).toContain('24 key columns');
        expect(context).not.toContain('24 key ML features');
      });
    });

    describe('range_by_regime and gex_vs_range', () => {
      it.each([
        ['range_by_regime', 'ax.set_title("Range by Charm Pattern (EOD)")'],
        [
          'gex_vs_range',
          'ax.set_title("GEX vs Range, by Charm Pattern (EOD)")',
        ],
      ])(
        '%s titles the charm panel EOD and says the pattern is end of day',
        (name, title) => {
          const block = plotBlock(name);
          const context = tagText(block, 'feature_context');

          expect(block).toContain(title);
          expect(context).toContain('end-of-day charm_pattern');
          expect(context).toContain('known only after the close');
          expect(context).toContain('the models read charm_pattern_10ct');
        },
      );
    });

    describe('stationarity', () => {
      it('labels the dark pool and IV panels, and titles the retired one, as visualize.py does', () => {
        const block = plotBlock('stationarity');

        expect(block).toContain('"dp_total_premium": ("DP Premium (EOD)"');
        expect(block).toContain('"iv_open": ("IV Open (retired)"');
        expect(block).toContain('Retired: source stopped 2026-04-30');
        expect(block).not.toContain('"DP Premium"');
        expect(block).not.toContain('"IV Open"');
      });

      it('describes the three panels that carry a timing note', () => {
        const context = tagText(plotBlock('stationarity'), 'feature_context');

        expect(context).toContain(
          'The DP Premium and Options PCR panels are each a same-day end-of-day total, so each carries its own title saying it is not known at 10:00 CT',
        );
        expect(context).toContain(
          'The IV Open panel is titled as retired: its source stopped on 2026-04-30',
        );
      });
    });

    describe('dark_pool_vs_range', () => {
      it('says end of day on its axes and titles, as visualize.py does', () => {
        const block = plotBlock('dark_pool_vs_range');

        expect(block).toContain(
          'ax.set_xlabel("Dark Pool Total Premium, end of day ($B)")',
        );
        expect(block).toContain(
          'ax.set_title("DP Premium (EOD) vs Range, by S/R Ratio")',
        );
        expect(block).toContain(
          'fig.suptitle("Dark Pool Institutional Activity (End of Day) and Day Outcomes")',
        );
        expect(block).not.toContain('"Dark Pool Total Premium ($B)"');
      });

      it('says the figures are the day’s whole-day prints, hindsight and not a 10:00 CT signal', () => {
        const context = tagText(
          plotBlock('dark_pool_vs_range'),
          'feature_context',
        );

        expect(context).toContain('end-of-day dark pool figures');
        expect(context).toContain('known only after the close');
        expect(context).toContain(
          'hindsight, not a signal anyone had at 10:00 CT',
        );
        expect(context).toContain('the models read the _10ct versions');
      });
    });

    describe('end-of-day (research) label', () => {
      it('tells the analysis to treat an entry or plot labeled end of day (research) as after-the-fact research, never a morning predictor', () => {
        const start = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf('<feature_groups>');
        const firstGroup = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
          '\nVOLATILITY_FEATURES:',
        );

        expect(PLOT_ANALYSIS_SYSTEM_PROMPT.slice(start, firstGroup)).toContain(
          'Any saved entry whose "timing" is "end of day (research)", and any plot titled "(end of day, research)", is built from a column known only after 10:00 CT. Treat it as after-the-fact research, never as a morning predictor.',
        );
      });
    });

    describe('clusters_heatmap', () => {
      it('plots exactly the eight summary features clustering.py does, with the 10:00 CT twins and no iv_open', () => {
        const summary = pythonList(
          plotBlock('clusters_heatmap'),
          'summary_features = [',
        );

        expect([...summary].sort()).toEqual(
          [
            'vix',
            'vix1d_vix_ratio',
            'gex_oi_t1',
            'flow_agreement_t1',
            'charm_slope_10ct',
            'agg_net_gamma',
            'dp_support_resistance_ratio_10ct',
            'prev_day_opt_vol_pcr',
          ].sort(),
        );
        expect(summary).toHaveLength(8);
      });

      it('describes eight features, the two 10:00 CT ones named, and no IV Open', () => {
        const context = tagText(
          plotBlock('clusters_heatmap'),
          'feature_context',
        );

        expect(context).toContain('for 8 interpretive features');
        expect(context).toContain(
          'Charm Slope (charm_slope_10ct, the ladder as of 10:00 CT)',
        );
        expect(context).toContain(
          'DP Support/Resistance Ratio (dp_support_resistance_ratio_10ct, the prints made by 10:00 CT)',
        );
        expect(context).not.toContain('IV Open');
        expect(context).not.toContain('9 interpretive features');
      });
    });
  });

  // ============================================================
  // Claims the 2026-11-27 re-checks did not support
  // (docs/tmp/prompt-check-pcr-2026-11-27.md)
  // ============================================================
  describe('PCR trend and pipeline claims', () => {
    it('says the pcr_trend_t1_t2 split did not hold, and gives no direction', () => {
      const line = featureGroup('PCR_10CT_FEATURES')
        .split('\n')
        .find((l) => l.includes('pcr_trend_t1_t2'));

      expect(line).toBe(
        '  pcr_trend_t1_t2 — the PCR direction from checkpoint 1 to 2. A 64%/31% UP split on the first 27 days did not hold on 175 days (57% vs 52%, p = 0.65), so it carries no directional signal.',
      );
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain('64% UP settlement');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(
        'Rising PCR associated',
      );
    });

    it('no longer says the pipeline feeds the live prompt as calibration data', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(
        'feed back into the live prompt',
      );
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain(
        "the live analysis no longer reads the pipeline's findings",
      );
    });
  });

  // ============================================================
  // Guidance that took the old Tier 1 / Tier 2 hierarchy as correct
  // (docs/superpowers/specs/2026-11-27-analyze-prev-day-range-vix-design.md)
  // ============================================================
  describe('guidance does not presume the live hierarchy', () => {
    /** The analysis_guidance text of one plot_reference block. */
    function guidance(name: string): string {
      const start = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
        `<plot_reference name="${name}">`,
      );
      expect(start).toBeGreaterThan(-1);
      const end = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
        '</plot_reference>',
        start,
      );
      const block = PLOT_ANALYSIS_SYSTEM_PROMPT.slice(start, end);
      const open = block.indexOf('<analysis_guidance>');
      const close = block.indexOf('</analysis_guidance>');
      expect(open).toBeGreaterThan(-1);
      return block.slice(open + '<analysis_guidance>'.length, close);
    }

    it('names no Tier 1, 2 or 3 anywhere in the prompt', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toMatch(/Tier [123]/);
    });

    it('prev_day_transition asks whether range persistence survives once VIX is known', () => {
      const g = guidance('prev_day_transition');

      expect(g).toContain(
        'A wide-range day often follows a high-VIX day, so also ask whether the persistence survives once VIX is known: compare days at a similar VIX level before calling it an effect',
      );
      expect(g).toContain(
        'report what the plot shows, without assuming that prev_day_range_pts predicts the next range',
      );
      expect(g).toContain('whether that holds once the VIX level is known');
      expect(g).not.toContain('as a Tier 1 predictor');
      expect(g).not.toContain('would confirm VIX change as a caution signal');
    });

    it('flow_by_vix asks whether the plot supports a different ranking by VIX bucket', () => {
      const g = guidance('flow_by_vix');

      expect(g).toContain(
        'say whether the plot supports ranking the sources differently by VIX bucket, without assuming the live prompt ranking is right, (6) if you compare',
      );
      expect(g).not.toContain('signal hierarchy needs conditional branching');
    });
  });

  // ============================================================
  // Verdict wording (docs/superpowers/specs/2026-12-20-plot-writeup-validates-
  // wording.md). The 12-18 write-ups said a threshold, a rule or a mechanism
  // was "validated" or "confirmed" because the plot guidance had already
  // announced the verdict ("validates the core Rule 16 premise") before any
  // test ran, and a plot's guidance outranks the general rule in practice. So:
  // one rule for all three sections, every verdict clause reworded to a
  // hypothesis or to the test that would settle it, and no plot block says
  // "validate" or "confirm" at all.
  // ============================================================
  describe('verdict wording: no plot guidance announces a result before a test', () => {
    const SECTION_TWO_HEADING = '2. HOW SHOULD I APPLY THIS TO MY TRADING?';

    const D1_BULLET =
      '- The section 2 rule on "validated", "significant" and "confirmed" holds in all three sections. Do not call a rule, a threshold, a mechanism or an accuracy figure confirmed, validated, proven, established or demonstrated unless a test in the data clears chance for it: a chart\'s look alone shows or suggests something, it does not confirm it, and a threshold that no test checked is a hypothesis. "Confirms" is fine for a fact read off the code or the data, such as a column that is empty after a date, but never for a rate, a hit rate or any other figure, or for a pattern seen on a chart or on a few days: write "the stored rate", not "the confirmed rate" or "the data-confirmed rate".';

    // T1 and T2 (docs/superpowers/specs/2026-12-20-plot-writeup-test-reading-
    // and-pin-charts.md): what a test says, and quoting only stored tests.
    // T10a (same doc, "Follow-up: T9, T10 ..."): the T1 bullet also says the
    // section 2 rule's p<0.05 does not cover a top_range_predictors p, so an
    // entry "points to" a difference and never confirms, establishes or proves it.
    const T1_BULLET =
      "- A test says only what it tests. A Kruskal–Wallis or chi-square test across three or more groups says the groups are not all alike; it does not say which group differs or in which direction, so do not cite it for one group, a cutoff or a direction. Each top_range_predictors entry tests one feature across the day's range categories (NARROW, NORMAL, WIDE and EXTREME, where present), not across a plot's bins or regimes, so it says nothing about any bin or regime on a chart. Its p is unadjusted, one of the 10 best of every feature tested, so do not call one significant on that p alone, and say it is unadjusted when you quote it. The section 2 rule's p<0.05 does not cover that p: do not write that an entry confirms, establishes or proves a difference, even below 0.05; write that it points to one. Two p-values or two H values side by side are not a test that one feature is stronger than the other: give both, and say that no test in the data compares them.";

    const T2_BULLET =
      "- Quote only tests stored in the underlying data. Do not run a test or work out a p-value, an interval or a chance rate yourself, and do not call a result significant on one you worked out; the 2/sqrt(n) check on a correlation above, and any rough figure a plot's own guidance gives, are the only exceptions. Where the data stores no test, say so and call the pattern a hypothesis.";

    it('section 1 carries the test-reading rules, T1 then T2, directly before the D1 bullet', () => {
      const sectionOneStart = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
        '1. WHAT DOES THE DATA MEAN?',
      );
      const t1 = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(T1_BULLET);

      expect(sectionOneStart).toBeGreaterThan(-1);
      expect(t1).toBeGreaterThan(sectionOneStart);
      // One contiguous run: T1, then T2, then the D1 bullet, a line each.
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain(
        `${T1_BULLET}\n${T2_BULLET}\n${D1_BULLET}`,
      );
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT.split(T1_BULLET)).toHaveLength(2);
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT.split(T2_BULLET)).toHaveLength(2);
    });

    it('no longer lets "confirms" stand for a rate or a pattern: the old exemption sentence is gone', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(
        'such as a column that is empty after a date.',
      );
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain(
        'but never for a rate, a hit rate or any other figure, or for a pattern seen on a chart or on a few days',
      );
    });

    it('section 1 ends with the one rule on validated, significant and confirmed, before section 2', () => {
      const sectionOneStart = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
        '1. WHAT DOES THE DATA MEAN?',
      );
      const sectionTwoStart =
        PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(SECTION_TWO_HEADING);
      const bullet = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(D1_BULLET);

      expect(sectionOneStart).toBeGreaterThan(-1);
      expect(bullet).toBeGreaterThan(sectionOneStart);
      expect(bullet).toBeLessThan(sectionTwoStart);
      // The last item of the "Rules:" list: nothing but the blank line sits
      // between it and the section 2 heading.
      expect(
        PLOT_ANALYSIS_SYSTEM_PROMPT.slice(
          bullet + D1_BULLET.length,
          sectionTwoStart,
        ).trim(),
      ).toBe('');
    });

    // T10b (docs/superpowers/specs/2026-12-20-plot-writeup-test-reading-and-
    // pin-charts.md, "Follow-up: T9, T10 ..."): the section 2 rule allowed
    // "confirmed" at p<0.05 while only the section 1 T1 bullet called a
    // top_range_predictors p unadjusted, so the 12-20 gex_vs_range write-up
    // wrote "confirms" on p=0.037. The rule now carries the exception itself.
    it('section 2 rule on validated, significant and confirmed carries the top_range_predictors exception', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain(
        '- Call a result validated, significant or confirmed only when its test clears chance: p<0.05, or a 95% interval that excludes the baseline (a top_range_predictors p does not count: it is unadjusted, see section 1). A large n or a large-looking gap alone does not make it so. Anything else is a hypothesis that needs more data, and you call it that. Never call a result "validated", "significant" or "confirmed" when its p is at or above 0.05; write "not significant" or "within chance" instead',
      );
      // The old form, with no exception, is gone.
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(
        'excludes the baseline. A large n',
      );
    });

    // T8: section 2 asks for a 9:1 figure only on a credit spread's win rate.
    // Without it the Structure line and the threshold rule would require the
    // 9:1 reading of a pin hit rate that the baseline bullet forbids.
    it('asks for the 9:1 impact and the P&L figure only for a credit spread’s win rate', () => {
      const start = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(SECTION_TWO_HEADING);
      const end = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
        '3. WHAT SHOULD I WATCH OUT FOR?',
        start,
      );
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const sectionTwo = PLOT_ANALYSIS_SYSTEM_PROMPT.slice(start, end);

      expect(sectionTwo).toContain(
        "(c) the expected impact on the 9:1 risk/reward equation when the rule is about a credit spread's win rate, or, for a pin or band hit rate, what it changes about placement, with no 9:1 figure.",
      );
      expect(sectionTwo).toContain(
        "When recommending a threshold on a credit spread's win rate, compute the expected P&L impact: at 9:1 with $200 credit and $1,800 max loss, what does the accuracy at that threshold imply?",
      );
      // The old, unqualified wording is gone.
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(
        '(c) the expected impact on the 9:1 risk/reward equation.\n',
      );
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(
        'When recommending a threshold, compute the expected P&L impact:',
      );
    });

    it('calls the image a cross-check, not a confirmation', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain(
        'The image is a cross-check.',
      );
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(
        'The image is confirmation.',
      );
    });

    interface VerdictRow {
      /** A short label for the test title. */
      clause: string;
      plot: string;
      tag: 'feature_context' | 'analysis_guidance';
      old: string;
      next: string;
    }

    // The 13 rows of D2 that name a plot the carousel lists (nine more, for six
    // unlisted plots, went with those plots' blocks). Where a plot has a test,
    // `next` names it; where it has none, `next` says to call the pattern a
    // hypothesis.
    const D2_ROWS: VerdictRow[] = [
      {
        clause: 'validates the trending day protocol',
        plot: 'range_by_regime',
        tag: 'analysis_guidance',
        old: '(validates the trending day protocol)',
        next: '(which would fit the trending day protocol; no test in the data checks it, so call it a hypothesis)',
      },
      {
        clause: 'validates Rule 16 acceleration regime',
        plot: 'range_by_regime',
        tag: 'analysis_guidance',
        old: '(validates Rule 16 acceleration regime)',
        next: '(which would fit the Rule 16 acceleration regime; no test in the data checks that direction, and the top_range_predictors Kruskal–Wallis test does not either, so call it a hypothesis)',
      },
      {
        clause: 'validates the core Rule 16 premise',
        plot: 'gex_vs_range',
        tag: 'analysis_guidance',
        old: '— this validates the core Rule 16 premise',
        next: '— which would fit the core Rule 16 premise; no test in the data checks that direction, and the top_range_predictors Kruskal–Wallis test does not either, so call it a hypothesis',
      },
      {
        clause: 'validating the Rule 3 Friday tier system',
        plot: 'day_of_week',
        tag: 'analysis_guidance',
        old: '(validating the Rule 3 Friday tier system)',
        next: '(which would fit the Rule 3 Friday tier system; no test in the data checks it, so call it a hypothesis)',
      },
      {
        clause: 'ellipses indicate genuine day types',
        plot: 'clusters_pca',
        tag: 'analysis_guidance',
        old: 'well-separated ellipses with minimal overlap indicate genuine day types',
        next: 'well-separated ellipses with minimal overlap suggest distinct day types (say whether a test in the data backs that)',
      },
      {
        clause: 'the disagreement-based confidence metric works',
        plot: 'pin_settlement',
        tag: 'analysis_guidance',
        old: 'if so, the disagreement-based confidence metric works',
        next: 'if so, that suggests the disagreement-based confidence metric helps; say whether a test in the data checks it, and if none does, call it a hypothesis',
      },
      {
        clause:
          'a declining line confirms gamma profiles become more predictive',
        plot: 'pin_time_decay',
        tag: 'feature_context',
        old: 'A declining line confirms that gamma profiles become more predictive as expiration approaches.',
        next: 'A declining line suggests that gamma profiles become more predictive as expiration approaches; say whether a test in the data checks it, and if none does, call it a hypothesis.',
      },
      {
        clause: 'the concentration-gated switching rule adds value',
        plot: 'pin_composite',
        tag: 'analysis_guidance',
        old: 'if so, the concentration-gated switching rule adds value',
        next: 'if so, that suggests the concentration-gated switching rule adds value; say whether a test in the data checks the gap, and if none does, call it a hypothesis',
      },
      {
        clause: "dynamics are driven by tomorrow's expiry",
        plot: 'pin_composite',
        tag: 'analysis_guidance',
        old: "if so, late-session gamma dynamics are driven by tomorrow's expiry more than today's",
        next: "if so, that suggests late-session gamma dynamics follow tomorrow's expiry more than today's, a hypothesis unless a test in the data checks it",
      },
      {
        clause: 'that confirms VIX as a regime-change predictor',
        plot: 'cluster_transitions',
        tag: 'analysis_guidance',
        old: 'that confirms VIX as a regime-change predictor and warrants heightened monitoring.',
        next: 'that suggests VIX as a regime-change predictor worth monitoring; say whether a test in the data checks it, and if none does, call it a hypothesis.',
      },
      {
        clause: 'a tight cluster means the regime is predictive',
        plot: 'range_by_regime',
        tag: 'analysis_guidance',
        old: 'a tight cluster means the regime is predictive',
        next: 'a tight cluster means ranges in that regime vary little',
      },
      {
        clause: "today's cluster predicts tomorrow's cluster",
        plot: 'cluster_transitions',
        tag: 'feature_context',
        old: "(today's cluster predicts tomorrow's cluster)",
        next: "(today's cluster tends to repeat the next day)",
      },
      {
        clause: "yesterday's cluster is predictive",
        plot: 'cluster_transitions',
        tag: 'analysis_guidance',
        old: "regime persistence is the rule and yesterday's cluster is predictive",
        next: "that suggests regime persistence, with yesterday's cluster carrying over; say whether a test in the data checks it, and if none does, call it a hypothesis",
      },
    ];

    it('lists the 13 rows of D2, 8 plots', () => {
      expect(D2_ROWS).toHaveLength(13);
      expect(new Set(D2_ROWS.map((r) => r.plot)).size).toBe(8);
    });

    /** The new text is in the row's block, under its tag, and the old text is gone from the whole prompt. */
    const expectReworded = ({ plot, tag, old, next }: VerdictRow): void => {
      const text = tagText(plotBlock(plot), tag);

      expect(text).toContain(next);
      expect(text).not.toContain(old);
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(old);
    };

    it.each(D2_ROWS.map((row) => [row.plot, row.clause, row] as const))(
      '%s rewords "%s": the new text is in its block and the old text is gone',
      (_plot, _clause, row) => {
        expectReworded(row);
      },
    );

    // T5 (docs/superpowers/specs/2026-12-20-plot-writeup-test-reading-and-
    // pin-charts.md). The 12-20 re-run's five failing write-ups read a test as
    // saying more than it does, or quoted one the data does not hold; these
    // items invited it (an eighth, for nope_direction_by_sign, went with that
    // chart's block). The two (context) rows change a block's feature context;
    // the rest change its guidance.
    const T5_ROWS: VerdictRow[] = [
      {
        clause:
          'MEDIUM tier holds every day with no usable 1DTE snapshot at 2:30 or 2:00 PM CT',
        plot: 'pin_settlement',
        tag: 'feature_context',
        old: 'MEDIUM (orange, <= 20 pts)',
        next: 'MEDIUM (orange, above 10 and at most 20 pts, and every day with no usable 1DTE snapshot at 2:30 or 2:00 PM CT)',
      },
      {
        clause: 'the hit rate for BWB sweet-spot placement',
        plot: 'pin_settlement',
        tag: 'analysis_guidance',
        old: 'what fraction of points fall within the green +/-10 pt band — this is the hit rate for BWB sweet-spot placement',
        next: "what fraction of points fall within the brighter gray +/-10 pt band; the chart takes each day's T-30min (2:30 PM CT) snapshot, as the stored pin_accuracy_by_method rates do, but falls back to the 2:00 PM CT snapshot on a day without one, a day the stored rates leave out, so the two can differ by those days; no stored test or chance rate goes with the chart's own band rate, while the stored prox_centroid rate has one: snapshot_price_baseline holds how often the price in the 2:30 PM CT snapshot alone lands within 10 and within 20 pts of settlement, and prox_centroid_vs_snapshot_price tests the centroid against it, but both cover the stored rates' days (the 2:30 PM CT snapshot alone), less any day with no snapshot price, not the chart's (2:30 PM CT, else 2:00 PM CT), so do not set the chart's rate against them as if the two covered the same days; give the chart's rate as a rate: do not test it against 50% or call it better than chance",
      },
      {
        clause:
          'four checkpoints ending at T-30min, and no reading at the close',
        plot: 'pin_time_decay',
        tag: 'feature_context',
        old: 'at 5 time checkpoints: T-4hr (12:00 ET), T-2hr (2:00 PM ET), T-1hr (3:00 PM ET), T-30min (3:30 PM ET), and Final snapshot (4:00 PM ET).',
        next: 'at 4 checkpoints, ending at T-30min (2:30 PM CT): T-4hr (11:00 AM CT), T-2hr (1:00 PM CT), T-1hr (2:00 PM CT) and T-30min (2:30 PM CT). The chart has no reading at the 3:00 PM CT close.',
      },
      {
        clause:
          'the centroid is not a reliable predictor above 15 pts, read at the T-30min point',
        plot: 'pin_time_decay',
        tag: 'analysis_guidance',
        old: 'the final checkpoint distance — if it is still > 15 pts at the final snapshot, the gamma centroid is not a reliable settlement predictor for this dataset',
        next: "the average distance at the T-30min point (2:30 PM CT), the last before the close, quoted as a number; that point is the stored pin_accuracy_by_method prox_centroid avg_distance (both read the 2:30 PM CT snapshot on the same days, to one decimal), and its n is that rate's n_days; no test in the data sets a distance below which the centroid is usable, so do not call it reliable or unreliable on a cutoff",
      },
      {
        clause: 'the earliest reliable BWB entry time',
        plot: 'pin_time_decay',
        tag: 'analysis_guidance',
        old: 'the practical implication for BWB timing — the checkpoint where accuracy first drops below 10 pts determines the earliest reliable BWB entry time',
        next: 'the practical implication for BWB timing, without naming an entry time: each point prints its own day count (n=), and the checkpoints need not cover the same days, so quote each n off its label and say when two points rest on different days; say what the slope suggests and call it a hypothesis',
      },
      {
        clause:
          '+/-10 pt accuracy is the threshold for reliable BWB center placement',
        plot: 'pin_composite',
        tag: 'analysis_guidance',
        old: 'the hit rate comparison — +/-10 pt accuracy is the threshold for reliable BWB center placement',
        next: 'the hit rate comparison — the +/-10 pt hit rates printed in the bars are computed for the chart and not stored, and they cover the days with a 2:30 or 2:00 PM CT snapshot in both 0DTE and 1DTE, not the days behind the stored pin_accuracy_by_method rates, so do not set the two against each other; no test checks the gaps between the bars, so compare them as rates only',
      },
      {
        clause: 'a clear GEX threshold below which range explodes',
        plot: 'gex_vs_range',
        tag: 'analysis_guidance',
        old: 'whether there is a clear GEX threshold below which range explodes (the system uses -50B as "deep negative" — is that the right cutoff?)',
        next: 'whether the chart suggests a GEX level below which range widens (the system uses -50B as "deep negative"); no test in the data checks -50B or any other cutoff, so treat every cutoff as a hypothesis',
      },
    ];

    it('lists the 7 rows of T5, 4 plots', () => {
      expect(T5_ROWS).toHaveLength(7);
      expect(new Set(T5_ROWS.map((r) => r.plot)).size).toBe(4);
      expect(T5_ROWS.filter((r) => r.tag === 'feature_context')).toHaveLength(
        2,
      );
    });

    it.each(T5_ROWS.map((row) => [row.plot, row.clause, row] as const))(
      '%s rewords "%s": the new text is in its block and the old text is gone',
      (_plot, _clause, row) => {
        expectReworded(row);
      },
    );

    // The pin fallback spec (docs/superpowers/specs/2026-12-22-pin-fallback-
    // before-close.md, D4 and D5, Phase 1c). pin_analysis.py now scores
    // sections 6 to 8 and Plot 3 only on days with a 2:30 or 2:00 PM CT
    // snapshot in both 0DTE and 1DTE, and prints each point's day count on
    // Plot 2 and each bar's on Plot 3. Three T5 rows above carry the changed
    // wording of the MEDIUM tier, pin_time_decay item (4) and pin_composite
    // item (4); the rows below carry the other three, and each `old` is the
    // wording the 12-22 run's prompt had.
    const PIN_FALLBACK_ROWS: VerdictRow[] = [
      {
        clause: 'each point carries its day count, as the chart draws it',
        plot: 'pin_time_decay',
        tag: 'feature_context',
        old: 'Each point is annotated with its average distance value.',
        next: 'Each point is annotated with its average distance and its day count, as "<average distance> (n=<days>)"; the days behind a checkpoint can differ from one checkpoint to the next.',
      },
      {
        clause: 'each bar carries its day count, the same on all three',
        plot: 'pin_composite',
        tag: 'feature_context',
        old: 'Hit rates (+/-10 pts) are annotated inside each bar.',
        next: 'Each bar prints its average distance above it ("<average> pts") and, inside it, its +/-10 pt hit rate and its day count ("+/-10: <rate>", then "n=<days>"); all three bars cover the same days, so the n is the same on each.',
      },
      {
        clause: 'a day needs a 2:30 or 2:00 PM CT snapshot in both modes',
        plot: 'pin_composite',
        tag: 'analysis_guidance',
        old: 'this comparison requires days with both 0DTE and 1DTE strike data',
        next: 'this comparison requires days with a 2:30 or 2:00 PM CT snapshot in both 0DTE and 1DTE strike data, which may be a subset of the full dataset; the n= on each bar is that count, the same on all three',
      },
    ];

    it.each(
      PIN_FALLBACK_ROWS.map((row) => [row.plot, row.clause, row] as const),
    )(
      '%s rewords "%s": the new text is in its block and the old text is gone',
      (_plot, _clause, row) => {
        expectReworded(row);
      },
    );

    // The 12-22 wording that the three T5 rows above replaced.
    it.each([
      [
        'pin_time_decay item (4)',
        'the chart prints no day count per checkpoint',
      ],
      [
        'pin_composite item (4)',
        'they cover the days with both 0DTE and 1DTE data',
      ],
      ['pin_settlement MEDIUM tier', 'and every day with no 1DTE snapshot)'],
    ])('%s no longer says "%s"', (_where, wording) => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(wording);
    });

    // The pin drop-close spec (docs/superpowers/specs/2026-12-23-pin-drop-
    // close-readings.md, D5 and D7c, Phase 1 Task 3). pin_analysis.py no longer
    // reads the 3:00 PM CT close, and stores the price baseline and the test of
    // the centroid against it. Three T5 rows above carry the changed wording of
    // the pin_time_decay description, its item (2) and pin_settlement item (1);
    // each `old` there is the T5 wording, so this is the 12-23 wording they
    // replaced.
    it.each([
      [
        'pin_time_decay description',
        'at 5 checkpoints: T-4hr (11:00 AM CT), T-2hr (1:00 PM CT), T-1hr (2:00 PM CT), T-30min (2:30 PM CT) and Final snapshot (3:00 PM CT).',
      ],
      [
        'pin_time_decay item (2)',
        'the average distance at the final snapshot, quoted as a number',
      ],
      [
        'pin_time_decay item (2)',
        'the final snapshot is taken at the 3:00 PM CT close, when the price is the settlement',
      ],
      [
        'pin_settlement item (1)',
        '(nothing stored says how often the price at the snapshot alone lands that close)',
      ],
    ])('%s no longer says "%s" (the 12-23 wording)', (_where, wording) => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(wording);
    });

    // Item (3) of pin_time_decay said "an intermediate checkpoint". With the
    // close gone, T-30min is the last point and the one item (2) reads, so a
    // rise from T-1hr to T-30min is no intermediate one: the wording covers
    // every step.
    const PIN_DROP_CLOSE_ROWS: VerdictRow[] = [
      {
        clause: 'a worsening at any step, T-30min included',
        plot: 'pin_time_decay',
        tag: 'analysis_guidance',
        old: '(accuracy getting worse at an intermediate checkpoint)',
        next: '(accuracy getting worse from one checkpoint to the next, T-30min included)',
      },
    ];

    it.each(
      PIN_DROP_CLOSE_ROWS.map((row) => [row.plot, row.clause, row] as const),
    )(
      '%s rewords "%s": the new text is in its block and the old text is gone',
      (_plot, _clause, row) => {
        expectReworded(row);
      },
    );

    // A sweep for what dropping the close left behind: no pin block names a
    // final snapshot, five checkpoints or a 15:00 checkpoint. The description
    // may still say that the chart has no reading at the 3:00 PM CT close.
    it.each(['pin_settlement', 'pin_time_decay', 'pin_composite'])(
      '%s block names no final snapshot, no 5 checkpoints and no 15:00 checkpoint',
      (plot) => {
        expect(
          plotBlock(plot).match(
            /final snapshot|\b5 (?:time )?checkpoints\b|"15:00"/gi,
          ) ?? [],
        ).toEqual([]);
      },
    );

    // The labels' own lines are quoted in the two excerpts, and each is in
    // pin_analysis.py as quoted, so the excerpt cannot name a label the code no
    // longer draws. The Python's own \n is the two characters backslash and n.
    const DRAWN_LABEL_LINES: [plot: string, line: string][] = [
      [
        'pin_time_decay',
        'for label, val, n_days in zip(cp_labels, cp_avg_dists, cp_days)',
      ],
      ['pin_time_decay', 'f"{val:.1f} (n={n_days})"'],
      ['pin_time_decay', 'ax.margins(x=0.12)'],
      ['pin_time_decay', 'ax.set_ylim(top=max(cp_avg_dists) * 1.15)'],
      // Where a label goes: the first of these spots that no segment of the
      // line crosses and that lies inside the axes
      ['pin_time_decay', '(line,) = ax.plot('],
      ['pin_time_decay', '(0, 12, "center", "baseline"),'],
      ['pin_time_decay', '(6, 6, "left", "bottom"),'],
      ['pin_time_decay', '(-6, 6, "right", "bottom"),'],
      ['pin_time_decay', '(0, -12, "center", "top"),'],
      ['pin_time_decay', '(6, -6, "left", "top"),'],
      ['pin_time_decay', '(-6, -6, "right", "top"),'],
      ['pin_time_decay', '_move_labels_off_the_line(fig, ax, line, notes)'],
      ['pin_composite', 'n_days = len(dists_always_0)'],
      ['pin_composite', 'f"{avg:.1f} pts"'],
      // The composite bar's own third line: the days its rule sent to 1DTE.
      // The other two bars add an empty string, so they keep two lines.
      ['pin_composite', 'f"\\n1DTE: {n_to_1dte} of {n_days}"'],
      ['pin_composite', 'for bar, avg, w10, extra in zip('],
      ['pin_composite', 'f"+/-10: {w10:.0%}\\nn={n_days}{extra}"'],
    ];

    it.each(DRAWN_LABEL_LINES)(
      '%s source quotes `%s`, and pin_analysis.py draws it',
      (plot, line) => {
        const py = readFileSync(
          resolve(process.cwd(), 'ml/src/pin_analysis.py'),
          'utf8',
        );

        expect(tagText(plotBlock(plot), 'source_code')).toContain(line);
        expect(py).toContain(line);
      },
    );

    it('the excerpts no longer describe the labels from before the day counts', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(
        'Each point annotated with "{val:.1f}" above',
      );
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(
        'Inside bars: "+/-10: {w10:.0%}"',
      );
    });

    // generate_plots takes each day's 2:30 PM CT snapshot and falls back to
    // 2:00 PM CT only on a day without one (find_nearest_snapshot(day_data,
    // "14:30") then "14:00"), so the scatter and the stored rates differ only by
    // those days. The first wording of the pin_settlement row said the chart
    // used the 2:00 PM CT one.
    it('pin_settlement guidance does not say the chart uses the 2:00 PM CT snapshot instead of the stored rates’ 2:30 PM CT one', () => {
      const g = tagText(plotBlock('pin_settlement'), 'analysis_guidance');

      expect(g).not.toContain("the chart uses each day's 2:00 PM CT snapshot");
      expect(g).not.toContain('not the T-30min snapshot behind the stored');
      expect(g).not.toContain('so the two need not match');
    });

    // T9 (docs/superpowers/specs/2026-12-20-plot-writeup-test-reading-and-
    // pin-charts.md, "Follow-up: T9, T10 ..."): the guidance named only the
    // +/-10 rate and the 50% test, so the 12-20 write-up read the +/-20 rate
    // as a credit spread's short strikes holding and set it against the 90%
    // break-even. The line ends item (1), directly before item (2).
    it('pin_settlement guidance gives every band rate no credit spread break-even, at the end of item (1)', () => {
      const g = tagText(plotBlock('pin_settlement'), 'analysis_guidance');

      expect(g).toContain(
        "do not test it against 50% or call it better than chance; the same goes for the +/-20 pt rate and every other band rate: each one places a butterfly on the pin, not a credit spread, so do not set it against the 9:1 break-even or 90%, or read it as a credit spread's short strikes holding, (2) whether HIGH confidence",
      );
    });

    // 2026-12-25: that day's pin_settlement write-up described the MEDIUM tier
    // as "19 MEDIUM-confidence days (disagreement 10-20 pts)". The largest
    // 0DTE-1DTE centroid gap on any day was under the 10 pt HIGH cutoff, so no
    // day sat in a 10-20 pt band: every MEDIUM day was one with no 1DTE snapshot
    // at 2:30 or 2:00 PM CT, which the description and the reading note already
    // say. One sentence in item (2), on this write-up alone (the owner asked
    // for one line), rules the points-band reading out.
    const MEDIUM_TIER_SENTENCE =
      'never describe the MEDIUM tier by a points band alone (such as "disagreement 10-20 pts"): a MEDIUM day is either one whose 0DTE-1DTE centroid gap is above 10 pts, the HIGH cutoff, and at most 20 pts, or one with no usable 1DTE snapshot at 2:30 or 2:00 PM CT, and how many MEDIUM days fall under each rule may be said only from a figure the chart prints or the data stores, otherwise say that nothing printed or stored splits the MEDIUM count between the two';

    it('pin_settlement guidance says the MEDIUM tier is never a points band alone, once, at the end of item (2), before item (3)', () => {
      const g = tagText(plotBlock('pin_settlement'), 'analysis_guidance');

      expect(g).toContain(
        `whether a test in the data checks it, and if none does, call it a hypothesis; ${MEDIUM_TIER_SENTENCE}, (3) the directional bias`,
      );
      expect(g.split(MEDIUM_TIER_SENTENCE)).toHaveLength(2);
    });

    // The one example of the phrasing the sentence bans is the only points
    // band the guidance names: nothing else in it may read a tier as 10-20 pts.
    it('pin_settlement guidance names no 10-20 pt band outside the one example the MEDIUM sentence bans', () => {
      const g = tagText(plotBlock('pin_settlement'), 'analysis_guidance');
      const band = /\b10\s*(?:-|–|—|to)\s*20\b/g;

      expect(g.match(band) ?? []).toHaveLength(1);
      expect(g.replace(MEDIUM_TIER_SENTENCE, '').match(band) ?? []).toEqual([]);
    });

    // The owner asked for one line on this write-up only: the other two pin
    // guidances stay as they were, and the reading note all three carry is
    // pinned byte for byte further down.
    it.each(['pin_time_decay', 'pin_composite'])(
      '%s guidance does not carry the MEDIUM points-band sentence',
      (plot) => {
        const g = tagText(plotBlock(plot), 'analysis_guidance');

        expect(g).not.toContain('never describe the MEDIUM tier');
        expect(g).not.toContain('disagreement 10-20 pts');
      },
    );

    /**
     * One definition in pin_analysis.py, from its `def` header to the next
     * unindented def, class, decorator or comment. These two build the values
     * main stores under pin_accuracy_by_method and
     * prox_centroid_vs_snapshot_price.
     */
    const pyDefinition = (py: string, header: string): string => {
      const start = py.indexOf(header);
      expect(start, header).toBeGreaterThan(-1);
      const rest = py.slice(start + header.length);
      const end = rest.search(/\n(?:def |class |@|# )/);
      return end === -1 ? rest : rest.slice(0, end);
    };

    /**
     * The dict whose `{` sits at `open`: from that brace to the first later
     * line that starts with a `}` at the indent of the line holding the `{`
     * (a nested dict closes deeper). Undefined when nothing closes it.
     */
    const pyDictFrom = (py: string, open: number): string | undefined => {
      const head = py.slice(py.lastIndexOf('\n', open) + 1, open);
      const indent = head.slice(0, head.length - head.trimStart().length);
      const close = new RegExp(`\\n${indent}\\}`).exec(py.slice(open));
      return close == null
        ? undefined
        : py.slice(open, open + close.index + close[0].length);
    };

    /**
     * The dict main saves under "pin_analysis", whichever way it is written:
     * inline, `save_section_findings("pin_analysis", { ... })`, or by name,
     * `save_section_findings("pin_analysis", findings)` with the dict taken
     * from the nearest `findings = { ... }` before that call in the same
     * top-level function. The dict moved into a named variable when the pin
     * study was wired to the research ledger, which reads the same dict.
     * A call that passes anything else, or a name never assigned a dict
     * literal in that function, finds nothing and fails the expect.
     *
     * A named dict is the stored one only if nothing changes the name between
     * the literal and the call, so a subscript or augmented assignment, a
     * rebinding, `.update(` or `.setdefault(` there fails the expect and names
     * the change. It does not read a change made inside another call that is
     * handed the name. It fails instead of scanning the change's text for a
     * tier figure, since a change like `findings.update(extra)` hides what it
     * adds.
     */
    const storedPinFindings = (py: string): string => {
      const inline = /save_section_findings\(\s*"pin_analysis",\s*\{/.exec(py);
      if (inline != null) {
        const dict = pyDictFrom(py, inline.index + inline[0].length - 1);
        if (dict != null) return dict;
      }

      const named =
        /save_section_findings\(\s*"pin_analysis",\s*([A-Za-z_]\w*)\s*,?\s*\)/.exec(
          py,
        );
      if (named?.[1] != null) {
        const before = py.slice(0, named.index);
        const assignment = [
          ...before.matchAll(
            new RegExp(`^[ \\t]*${named[1]}\\s*=\\s*\\{`, 'gm'),
          ),
        ].at(-1);
        if (
          assignment != null &&
          !/\n(?:async def |def |class )/.test(before.slice(assignment.index))
        ) {
          const open = assignment.index + assignment[0].length - 1;
          const dict = pyDictFrom(py, open);
          if (dict != null) {
            const changed = new RegExp(
              String.raw`^[ \t]*${named[1]}\s*(?:\[[^\n]*?\]\s*)?(?:<<|>>|\*\*|//|[-+*/%&|^@])?=(?!=)|(?<![\w.])${named[1]}\.(?:update|setdefault)\(`,
              'm',
            ).exec(py.slice(open + dict.length, named.index));
            if (changed != null) {
              return expect.unreachable(
                `${named[1]} is changed between its dict literal and the "pin_analysis" save (${changed[0].trim()}), so the literal is not what is stored`,
              );
            }
            return dict;
          }
        }
      }

      return expect.unreachable(
        'no dict saved under "pin_analysis" in pin_analysis.py, inline or by a name assigned a dict literal in the same function',
      );
    };

    // Made-up Python, not the real file: one row per way the save is written
    // (and the exact dict each yields), then the shapes that find nothing.
    it.each([
      {
        shape: 'a dict inline in the call',
        py: `
def main() -> None:
    save_section_findings("pin_analysis", {
        "pin_accuracy_by_method": acc,
        "n_days": n,
    })
    print("done")
`,
        dict: `{
        "pin_accuracy_by_method": acc,
        "n_days": n,
    }`,
      },
      {
        shape: 'a named dict with a nested dict, a call and a comment in it',
        py: `
def main() -> None:
    findings = {
        "pin_accuracy_by_method": acc,
        # a comment, not a closing brace
        "extra": helper.as_findings(),
        "nested": {
            "k": 1,
        },
        "n_days": n,
    }
    save_section_findings("pin_analysis", findings)
    run.metrics(findings)
`,
        dict: `{
        "pin_accuracy_by_method": acc,
        # a comment, not a closing brace
        "extra": helper.as_findings(),
        "nested": {
            "k": 1,
        },
        "n_days": n,
    }`,
      },
      {
        shape: 'a named dict, the call split over lines with a trailing comma',
        py: `
def main() -> None:
    findings = {
        "pin_accuracy_by_method": acc,
    }
    save_section_findings(
        "pin_analysis",
        findings,
    )
`,
        dict: `{
        "pin_accuracy_by_method": acc,
    }`,
      },
      {
        shape:
          'a name another function also assigns: the one in the same function',
        py: `
def other() -> None:
    findings = {
        "other_study": 1,
    }
    save_section_findings("other", findings)


def main() -> None:
    findings = {
        "pin_accuracy_by_method": acc,
    }
    save_section_findings("pin_analysis", findings)
`,
        dict: `{
        "pin_accuracy_by_method": acc,
    }`,
      },
      {
        shape: 'a name one function assigns twice: the later dict, the nearest',
        py: `
def main() -> None:
    findings = {
        "stale_key": 1,
    }
    findings = {
        "pin_accuracy_by_method": acc,
    }
    save_section_findings("pin_analysis", findings)
`,
        dict: `{
        "pin_accuracy_by_method": acc,
    }`,
      },
      {
        shape: 'a different name changed between the dict and the call',
        py: `
def main() -> None:
    findings = {
        "pin_accuracy_by_method": acc,
    }
    extra["k"] = 1
    extra.update(more)
    extra |= more
    save_section_findings("pin_analysis", findings)
`,
        dict: `{
        "pin_accuracy_by_method": acc,
    }`,
      },
      {
        shape:
          'reads, longer names and attributes of the name, not changes to it',
        py: `
def main() -> None:
    findings = {
        "pin_accuracy_by_method": acc,
    }
    assert (
        findings["pin_accuracy_by_method"] == acc
    )
    my_findings["k"] = 1
    self.findings.update(more)
    log(findings=findings)
    save_section_findings("pin_analysis", findings)
`,
        dict: `{
        "pin_accuracy_by_method": acc,
    }`,
      },
    ])('storedPinFindings reads $shape', ({ py, dict }) => {
      expect(storedPinFindings(py)).toBe(dict);
    });

    it.each([
      {
        shape: 'a save under another section name only',
        py: `
def main() -> None:
    save_section_findings("other", {
        "pin_accuracy_by_method": acc,
    })
`,
      },
      {
        shape: 'a named call whose name is never assigned a dict literal',
        py: `
def main() -> None:
    findings = build_findings()
    save_section_findings("pin_analysis", findings)
`,
      },
      {
        shape: 'a named call whose dict is assigned in another function',
        py: `
def other() -> None:
    findings = {
        "pin_accuracy_by_method": acc,
    }


def main() -> None:
    save_section_findings("pin_analysis", findings)
`,
      },
      {
        shape: 'a call that passes an expression, not a name',
        py: `
def main() -> None:
    findings = {
        "pin_accuracy_by_method": acc,
    }
    save_section_findings("pin_analysis", dict(findings))
`,
      },
    ])('storedPinFindings fails the expect for $shape', ({ py }) => {
      expect(() => storedPinFindings(py)).toThrow(
        'no dict saved under "pin_analysis"',
      );
    });

    // A named dict is what is stored only if nothing changes it before the
    // call: a figure added after the literal would pass the tier scan unseen.
    // Each row changes `findings` one way and the failure names that change.
    it.each([
      {
        shape: 'a subscript assignment',
        line: 'findings["tier_split"] = tier_counts',
        mutation: 'findings["tier_split"] =',
      },
      {
        shape: 'an augmented subscript assignment',
        line: 'findings["n_days"] += 1',
        mutation: 'findings["n_days"] +=',
      },
      {
        shape: 'an update call',
        line: 'findings.update(tier_counts)',
        mutation: 'findings.update(',
      },
      {
        shape: 'a setdefault call',
        line: 'findings.setdefault("tier_split", tier_counts)',
        mutation: 'findings.setdefault(',
      },
      {
        shape: 'a merge assignment',
        line: 'findings |= tier_counts',
        mutation: 'findings |=',
      },
      {
        shape: 'a rebinding to another value',
        line: 'findings = with_tiers(findings)',
        mutation: 'findings =',
      },
    ])(
      'storedPinFindings fails the expect for $shape between the dict and the call',
      ({ line, mutation }) => {
        const py = `
def main() -> None:
    findings = {
        "pin_accuracy_by_method": acc,
    }
    ${line}
    save_section_findings("pin_analysis", findings)
`;

        expect(() => storedPinFindings(py)).toThrow(
          `findings is changed between its dict literal and the "pin_analysis" save (${mutation})`,
        );
      },
    );

    // The sentence's cutoffs and its two ways into MEDIUM are what the chart
    // code does, and its "nothing printed or stored splits the count" clause
    // holds only while the legend prints a per-tier count and pin_analysis
    // stores no tier figure, in the save call or in the two functions that
    // build what it saves. A change to either needs the sentence to name the
    // new figure.
    it('pin_analysis.py tiers the scatter at 10 and 20 pts, makes a day with no 1DTE snapshot MEDIUM, prints per-tier counts and stores no tier split', () => {
      const py = readFileSync(
        resolve(process.cwd(), 'ml/src/pin_analysis.py'),
        'utf8',
      );

      expect(py).toMatch(
        /conf = "MEDIUM"[^\n]*no usable 1DTE snapshot[^\n]*close/,
      );
      expect(py).toMatch(
        /if disagree <= 10:\s+conf = "HIGH"\s+elif disagree <= 20:\s+conf = "MEDIUM"\s+else:\s+conf = "LOW"/,
      );
      expect(py).toContain('label=f"{tier} ({len(subset)})"');

      const stored = storedPinFindings(py);
      expect(stored).toContain('"pin_accuracy_by_method"');
      expect(stored).not.toMatch(/confidence|tier|medium|disagree/i);

      for (const header of [
        'def compute_pin_findings(',
        'def as_findings(self) -> dict:',
      ]) {
        const body = pyDefinition(py, header);
        expect(body.length, header).toBeGreaterThan(200);
        expect(body, header).not.toMatch(/confidence|tier|disagree/i);
      }
    });

    // P6, Phase 2e (docs/superpowers/specs/2026-12-21-pin-max-pain-oi-0dte.md):
    // pin_analysis.py stores spxw_max_pain, spxw_oi_pin and spxw_oi_centroid in
    // pin_accuracy_by_method beside the gamma methods. Both pin write-ups name
    // those stored rates, so each says what the three are and that a rate from
    // one is not set against a gamma method's as if the two covered the same
    // days. The sentence closes the guidance, after the numbered items.
    const OI_PREDICTORS_NOTE =
      "pin_accuracy_by_method also holds spxw_max_pain, spxw_oi_pin and spxw_oi_centroid, which are open-interest predictors built from the day's start-of-day SPXW 0DTE open interest, not gamma methods, and whose n_days can be smaller than the gamma methods', so do not set a rate from one against a gamma method's rate as if the two covered the same days.";

    it.each(['pin_settlement', 'pin_composite'])(
      '%s guidance says the three spxw_ keys are open-interest predictors with a smaller n_days, as its last sentence',
      (plot) => {
        const g = tagText(plotBlock(plot), 'analysis_guidance');

        for (const key of [
          'spxw_max_pain',
          'spxw_oi_pin',
          'spxw_oi_centroid',
        ]) {
          expect(names(g, key), key).toBe(true);
        }
        expect(g.endsWith(` ${OI_PREDICTORS_NOTE}`)).toBe(true);
      },
    );

    // 2026-12-23, the write-up guidance fix the owner decided on after the
    // Phase 2 re-run of the pin fallback: that re-run's pin_composite and
    // pin_time_decay write-ups made four mistakes the guidance did not rule
    // out. The composite one advised raising the 0.65 threshold "to let 0DTE
    // dominate", which switches MORE days to 1DTE; it said two bars "match on
    // all" days because they print the same value; the time-decay one said the
    // stored rates fall back to 2:00 PM CT, and that four points with the same
    // n cover the same days. The sentences below are static: no day count of
    // any run.
    const guidance = (plot: string): string =>
      tagText(plotBlock(plot), 'analysis_guidance');

    // Plot 3 sends a day to 1DTE when its concentration is BELOW the threshold,
    // so the direction sentence is read against the code, not against the prose.
    // The threshold is the one module constant section 8 uses too (2026-12-24,
    // docs/superpowers/specs/2026-12-24-pin-composite-one-rule.md, D1).
    it('pin_analysis.py sends a day to 1DTE when its concentration is below COMPOSITE_CONC_THRESHOLD (0.40), the direction the pin_composite guidance states', () => {
      const py = readFileSync(
        resolve(process.cwd(), 'ml/src/pin_analysis.py'),
        'utf8',
      );

      expect(py).toMatch(/^COMPOSITE_CONC_THRESHOLD = 0\.40$/m);
      expect(py).toMatch(
        /if conc < COMPOSITE_CONC_THRESHOLD:\s+dists_composite\.append\(dist_1\)\s+composite_w10_list\.append\(dist_1 <= 10\)\s+n_to_1dte \+= 1\s+else:\s+dists_composite\.append\(dist_0\)/,
      );
      // The excerpt names the constant and its value, and has no other rule.
      const excerpt = tagText(plotBlock('pin_composite'), 'source_code');
      expect(excerpt).toContain('COMPOSITE_CONC_THRESHOLD = 0.40');
      expect(excerpt).toContain(
        'if 0DTE gamma concentration < COMPOSITE_CONC_THRESHOLD (0.40),',
      );
      expect(excerpt).not.toContain('0.65');
    });

    it('the pin_composite description gives the percent of the constant pin_analysis.py uses as its threshold', () => {
      const py = readFileSync(
        resolve(process.cwd(), 'ml/src/pin_analysis.py'),
        'utf8',
      );
      const value = /^COMPOSITE_CONC_THRESHOLD = (\d\.\d+)$/m.exec(py)?.[1];
      expect(value).toBeDefined();
      const percent = `${Math.round(Number.parseFloat(value ?? '') * 100)}%`;
      const description = tagText(
        plotBlock('pin_composite'),
        'feature_context',
      );

      expect(description).toContain(
        `uses 0DTE gamma when concentration >= ${percent}, otherwise switches to 1DTE gamma`,
      );
      expect(description).not.toContain('65%');
    });

    it('pin_composite guidance says a higher threshold switches more days to 1DTE and rules out advice the other way', () => {
      const g = guidance('pin_composite');

      expect(g).toContain(
        'the rule uses 0DTE gamma when concentration is at or above the threshold and 1DTE gamma below it, so a higher threshold than the 0.40 drawn here switches more days to 1DTE and a lower one keeps more days on 0DTE; never recommend a threshold change that works the other way (such as raising it to let 0DTE dominate), and since the chart draws only the 0.40 rule, call any other threshold a hypothesis',
      );
    });

    // 2026-12-24 (D3 and D5 of the pin composite one-rule spec): the composite
    // bar's inside label now prints "1DTE: k of n", so item (1) points to it for
    // the count of days the rule switched, in place of the earlier clause that
    // said no count was shown. A count or share is still never taken from bar
    // heights or from two bars that print the same value.
    const ONE_DTE_POINTER =
      'the composite bar\'s "1DTE: k of n" line gives the days its rule switched to 1DTE: quote that count, and never infer a count or share of days from bar heights, or from two bars that print the same value';

    it('pin_composite guidance points to the "1DTE: k of n" line for the days switched, and has dropped the clause saying no count is shown', () => {
      const g = guidance('pin_composite');

      expect(g).toContain(
        `and since the chart draws only the 0.40 rule, call any other threshold a hypothesis; ${ONE_DTE_POINTER}, (2) the magnitude of improvement`,
      );
      expect(g).not.toContain('neither the chart nor anything stored says');
      expect(g).not.toContain('on how many days the rule switched to 1DTE');
      expect(g).not.toContain('so give no count or share of days for it');
    });

    it('the pin_composite description says the composite bar prints "1DTE: k of n" before "Lower bars", and that the threshold is fixed in the code', () => {
      const description = tagText(
        plotBlock('pin_composite'),
        'feature_context',
      );

      expect(description).toContain(
        'The composite bar\'s inside label adds a third line, "1DTE: <k> of <n>": the days its rule sent to 1DTE. The threshold is fixed in the code, not picked as the best of several thresholds on these days. Lower bars = better prediction accuracy.',
      );
    });

    it('the pin_composite description quotes the label line as pin_analysis.py draws it', () => {
      const py = readFileSync(
        resolve(process.cwd(), 'ml/src/pin_analysis.py'),
        'utf8',
      );
      const description = tagText(
        plotBlock('pin_composite'),
        'feature_context',
      );
      const quoted = /"(1DTE: <k> of <n>)"/.exec(description)?.[1] ?? '';
      // <k> is n_to_1dte and <n> is n_days in the f-string the code draws; the
      // Python's own \n is the two characters backslash and n.
      const asDrawn = quoted
        .replace('<k>', '{n_to_1dte}')
        .replace('<n>', '{n_days}');

      expect(asDrawn).toBe('1DTE: {n_to_1dte} of {n_days}');
      expect(py).toContain(`f"\\n${asDrawn}"`);
    });

    it('only the pin_composite description names the 1DTE count line', () => {
      for (const plot of ['pin_settlement', 'pin_time_decay']) {
        expect(tagText(plotBlock(plot), 'feature_context'), plot).not.toContain(
          '1DTE: <k> of <n>',
        );
      }
    });

    // 2026-12-25 (As run, step 3 of the pin composite one-rule spec): the 12-24
    // and 12-25 write-ups both called the -78 pt day (12-09) "centroid above
    // settlement". It was below: Plot 1 draws error = prox_pred - settlement
    // as x, so a negative x is a centroid below settlement. The description
    // said only "signed pts from settlement", so it now says which way the axis
    // runs, and the excerpt shows the lines that compute the plotted value.
    const PIN_SETTLEMENT_ERROR_LINES = [
      'prox_pred = prof_0["prox_centroid"]',
      'error = prox_pred - settlement',
    ];

    /** Whether some whole line of `text`, indentation aside, is `line`. */
    const holdsLine = (text: string, line: string): boolean =>
      text.split('\n').some((l) => l.trim() === line);

    it('the pin_settlement description says the x-axis is the prox centroid minus the settlement, left of 0 below it and right of 0 above it', () => {
      const description = tagText(
        plotBlock('pin_settlement'),
        'feature_context',
      );

      expect(description).toContain(
        '(x-axis: the prox centroid minus the settlement, in pts, so a point left of 0 is a day the centroid sat below settlement and a point right of 0 a day it sat above)',
      );
      expect(description).not.toContain('signed pts from settlement');
    });

    it.each(PIN_SETTLEMENT_ERROR_LINES)(
      'pin_analysis.py computes the plotted x with `%s`, and the pin_settlement excerpt quotes it before the scatter loop',
      (line) => {
        const py = readFileSync(
          resolve(process.cwd(), 'ml/src/pin_analysis.py'),
          'utf8',
        );
        const excerpt = tagText(plotBlock('pin_settlement'), 'source_code');

        expect(holdsLine(py, line), 'pin_analysis.py').toBe(true);
        expect(holdsLine(excerpt, line), 'excerpt').toBe(true);
        expect(excerpt.indexOf(line)).toBeLessThan(
          excerpt.indexOf('ax.scatter('),
        );
      },
    );

    it('pin_analysis.py draws the error it computes as the scatter x, as the pin_settlement description says', () => {
      const py = readFileSync(
        resolve(process.cwd(), 'ml/src/pin_analysis.py'),
        'utf8',
      );

      expect(py).toMatch(
        /conf_rows\.append\(\s*\{\s*"error": error,\s*"confidence": conf,?/,
      );
      expect(py).toMatch(
        /ax\.scatter\(\s*subset\["error"\],\s*subset\["error"\]\.abs\(\),/,
      );
    });

    // 2026-12-25: the excerpt's tier comment said "MEDIUM: disagreement <= 20
    // pts" and left out the line that makes MEDIUM the default for a day with no
    // 1DTE snapshot, so the 12-25 write-up read every MEDIUM day as a 10-20 pt
    // gap. The excerpt now quotes that default and the three tier lines of the
    // scatter's tier loop, as pin_analysis.py has them.
    const PIN_SETTLEMENT_DEFAULT_LINE =
      'conf = "MEDIUM"  # default when no usable 1DTE snapshot before the close';
    const PIN_SETTLEMENT_TIER_LINES = [
      'if disagree <= 10:',
      'conf = "HIGH"',
      'elif disagree <= 20:',
      'conf = "MEDIUM"',
      'else:',
      'conf = "LOW"',
    ];

    /** The index of the first line of `text` that starts a run of `lines`, indentation aside; -1 when none. */
    const runAt = (text: string, lines: string[]): number => {
      const all = text.split('\n').map((l) => l.trim());
      return all.findIndex((_, i) =>
        lines.every((line, k) => all[i + k] === line),
      );
    };

    it('the pin_settlement excerpt quotes the no-1DTE MEDIUM default, then the three tier lines, as pin_analysis.py has them', () => {
      const py = readFileSync(
        resolve(process.cwd(), 'ml/src/pin_analysis.py'),
        'utf8',
      );
      const excerpt = tagText(plotBlock('pin_settlement'), 'source_code');

      for (const [name, text] of [
        ['pin_analysis.py', py],
        ['excerpt', excerpt],
      ] as const) {
        expect(
          runAt(text, [PIN_SETTLEMENT_DEFAULT_LINE]),
          `${name}: default`,
        ).toBeGreaterThan(-1);
        expect(
          runAt(text, PIN_SETTLEMENT_TIER_LINES),
          `${name}: tier lines`,
        ).toBeGreaterThan(-1);
        expect(runAt(text, [PIN_SETTLEMENT_DEFAULT_LINE]), name).toBeLessThan(
          runAt(text, PIN_SETTLEMENT_TIER_LINES),
        );
      }
    });

    // The excerpt computes disagree on the line before the tier run, as
    // pin_analysis.py does (there the call wraps over three lines).
    it('the pin_settlement excerpt computes disagree from the two prox centroids on the line before the tier lines', () => {
      const py = readFileSync(
        resolve(process.cwd(), 'ml/src/pin_analysis.py'),
        'utf8',
      );
      const excerpt = tagText(plotBlock('pin_settlement'), 'source_code');
      const disagreeLine =
        'disagree = abs(prof_0["prox_centroid"] - prof_1["prox_centroid"])';

      expect(py.replace(/\s+/g, '')).toContain(
        disagreeLine.replace(/\s+/g, ''),
      );
      expect(excerpt.split('\n').map((l) => l.trim())).toContain(disagreeLine);
      expect(runAt(excerpt, [disagreeLine, ...PIN_SETTLEMENT_TIER_LINES])).toBe(
        runAt(excerpt, PIN_SETTLEMENT_TIER_LINES) - 1,
      );
    });

    it('the pin_settlement excerpt says MEDIUM is a 10-20 pt gap or no usable 1DTE snapshot at 2:30 or 2:00 PM CT, and no longer says "MEDIUM: disagreement <= 20 pts"', () => {
      const excerpt = sourceText('pin_settlement');

      expect(excerpt).toContain(
        'So MEDIUM is 10 < disagreement <= 20 pts, or a day with no usable 1DTE snapshot at 2:30 or 2:00 PM CT (the default)',
      );
      expect(excerpt).not.toContain('MEDIUM: disagreement <= 20 pts');
    });

    // 2026-12-27: Plot 1 drew its 0-10 pt band in green and its 10-20 pt band
    // in orange, the HIGH and MEDIUM point colors, so a dot inside the band of
    // its own color was hard to see. Both bands are now gray (the 0-10 pt one
    // brighter) and the points keep their tier colors. The excerpt, the
    // description and guidance item (1) say so in the code's words.
    const BAND_CALL =
      /ax\.axhspan\(\s*(\d+),\s*(\d+),\s*color=(?:COLORS\[")?(\w+)(?:"\])?,\s*alpha=([\d.]+)/g;
    /** Each `axhspan` call in `text` as [lower, upper, color name, alpha]. */
    const bandsIn = (text: string): string[][] =>
      [...text.matchAll(BAND_CALL)].map((m) => m.slice(1, 5));
    const GRAY_BANDS = [
      ['0', '10', 'gray', '0.16'],
      ['10', '20', 'gray', '0.07'],
    ];

    /** Plot 1's code in pin_analysis.py, up to the Plot 2 header. */
    const plot1Code = (): string => {
      const py = readFileSync(
        resolve(process.cwd(), 'ml/src/pin_analysis.py'),
        'utf8',
      );
      const start = py.indexOf('# ── Plot 1:');
      const end = py.indexOf('# ── Plot 2:');

      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      return py.slice(start, end);
    };

    it('pin_analysis.py draws Plot 1 two reference bands in COLORS["gray"], not in a tier color, and the points keep green, orange and red', () => {
      const plot1 = plot1Code();
      const calls = plot1.match(/ax\.axhspan\([^)]*\)/g) ?? [];

      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call).toContain('color=COLORS["gray"]');
        expect(call).not.toMatch(/COLORS\["(?:green|orange|red)"\]/);
      }
      expect(bandsIn(plot1)).toEqual(GRAY_BANDS);
      expect(plot1).toMatch(
        /"HIGH": COLORS\["green"\],\s*"MEDIUM": COLORS\["orange"\],\s*"LOW": COLORS\["red"\]/,
      );
    });

    it('the pin_settlement excerpt draws the same two bands, with the same color names and alphas as pin_analysis.py', () => {
      const excerpt = tagText(plotBlock('pin_settlement'), 'source_code');

      expect(excerpt.match(/ax\.axhspan\(/g)).toHaveLength(2);
      expect(bandsIn(excerpt)).toEqual(GRAY_BANDS);
      expect(bandsIn(excerpt)).toEqual(bandsIn(plot1Code()));
    });

    // The gray is a light one (COLORS["gray"], #95a5a6) over the dark axes
    // face, so the higher alpha makes the 0-10 pt band the brighter of the two
    // on the rendered chart. "Darker" and "lighter" read the other way.
    it('the pin_settlement description calls the two bands gray, the brighter one 0-10 pts, and no longer calls either green or orange', () => {
      const description = tagText(
        plotBlock('pin_settlement'),
        'feature_context',
      );

      expect(description).not.toMatch(/darker|lighter/i);
      expect(description).toContain(
        'A brighter gray band (0-10 pts) and a fainter gray band (10-20 pts) show target zones.',
      );
      expect(description).toContain('gray band');
      expect(description).not.toMatch(/green band/i);
      expect(description).not.toMatch(/orange band/i);
      // The points keep their tier colors.
      for (const tier of ['HIGH (green, ', 'MEDIUM (orange, ', 'LOW (red, ']) {
        expect(description, tier).toContain(tier);
      }
    });

    it('pin_settlement guidance item (1) asks for the fraction within the brighter gray +/-10 pt band', () => {
      const g = guidance('pin_settlement');

      expect(g).not.toMatch(/darker|lighter/i);
      expect(g).toContain(
        '(1) what fraction of points fall within the brighter gray +/-10 pt band;',
      );
      expect(g).not.toMatch(/green \+\/-10/);
    });

    it('no pin block calls a band green or orange', () => {
      for (const plot of PIN_PLOTS) {
        expect(plotBlock(plot), plot).not.toMatch(
          /\b(?:green|orange) (?:\+\/-\d+ pt )?band\b/i,
        );
      }
    });

    // 2026-12-27: the 12-26 write-up said the absence of LOW days "warrants a
    // pipeline investigation". It does not: a day is LOW only when the 0DTE and
    // 1DTE centroids are more than 20 pts apart, and an empty tier means no day
    // met its rule. One sentence ends item (4), on this write-up alone.
    const EMPTY_TIER_SENTENCE =
      "; a tier with no points, such as no LOW day, only means that no day met that tier's rule: it is not a fault in the data or the pipeline, so do not call for an investigation of it";

    it('pin_settlement guidance says a tier with no points only means no day met its rule, once, at the end of item (4), before item (5)', () => {
      const g = guidance('pin_settlement');

      expect(g).toContain(
        `AND the prediction was poor${EMPTY_TIER_SENTENCE}, (5) the overall distribution shape`,
      );
      expect(g.split(EMPTY_TIER_SENTENCE)).toHaveLength(2);
    });

    it.each(['pin_time_decay', 'pin_composite'])(
      '%s guidance does not carry the empty-tier sentence',
      (plot) => {
        expect(guidance(plot)).not.toContain('a tier with no points');
      },
    );

    // 2026-12-27: the code's rule is no USABLE 1DTE snapshot: none at 2:30 or
    // 2:00 PM CT, or one whose gamma profile comes out empty. The text said
    // "no 1DTE snapshot" in the description, the excerpt's default line and
    // comment, and the reading note all three pin guidances carry.
    it('the MEDIUM default reads "usable" in the pin_settlement description, its excerpt and the reading note', () => {
      const block = plotBlock('pin_settlement');

      expect(tagText(block, 'feature_context')).toContain(
        'MEDIUM (orange, above 10 and at most 20 pts, and every day with no usable 1DTE snapshot at 2:30 or 2:00 PM CT)',
      );
      expect(tagText(block, 'source_code')).toContain(
        'conf = "MEDIUM"  # default when no usable 1DTE snapshot before the close',
      );
      expect(sourceText('pin_settlement')).toContain(
        'MEDIUM unless the day has a usable 1DTE snapshot, then by the 0DTE-1DTE centroid disagreement',
      );
      for (const plot of PIN_PLOTS) {
        expect(guidance(plot), plot).toContain(
          'MEDIUM also holds every day with no usable 1DTE snapshot at 2:30 or 2:00 PM CT',
        );
      }
    });

    it('no pin block says "no 1DTE snapshot" or "has a 1DTE snapshot" without "usable"', () => {
      for (const plot of PIN_PLOTS) {
        expect(plotBlock(plot), plot).not.toMatch(
          /\bno 1DTE snapshot|has a 1DTE snapshot/,
        );
      }
    });

    it('pin_composite guidance says equal printed values are equal at the printed precision only, in item (2)', () => {
      const g = guidance('pin_composite');

      expect(g).toContain(
        'each bar prints its average distance to one decimal and its +/-10 pt hit rate as a whole percent, so two bars that print the same value are equal at that precision only, and the chart does not show them equal day by day: do not write that they match, or are identical, on every day, (3) whether 1DTE',
      );
    });

    it('pin_composite guidance keeps its five numbered items in order', () => {
      const g = guidance('pin_composite');
      const at = ['(1) ', '(2) ', '(3) ', '(4) ', '(5) '].map((n) =>
        g.indexOf(n),
      );

      expect(at.every((i) => i > -1)).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
      expect(g).not.toContain('(6) ');
    });

    it('pin_time_decay guidance says the stored rates read the 2:30 PM CT snapshot alone, with no 2:00 PM CT fallback', () => {
      const g = guidance('pin_time_decay');

      expect(g).toContain(
        'The stored pin_accuracy_by_method rates read the 2:30 PM CT snapshot alone, with no 2:00 PM CT fallback, and leave out a day without one.',
      );
    });

    // 2026-12-24 (D5): the 12-24 re-run called the change between two
    // checkpoints real. No test in the data compares two checkpoints, so item
    // (1) asks for the change's size in points and bars the words that claim a
    // test.
    it('pin_time_decay guidance says no test checks the change between two checkpoints, in item (1), before item (2)', () => {
      const g = guidance('pin_time_decay');

      expect(g).toContain(
        '(1) the slope of improvement — is the biggest jump from T-4hr to T-2hr (early information gain) or from T-1hr to T-30min (late convergence)? No test in the data checks the change between two checkpoints, so give its size in points and do not call it real, significant or proven, (2) the average distance',
      );
    });

    it('pin_time_decay guidance says an equal n on two points does not show they cover the same days, after item (4)', () => {
      const g = guidance('pin_time_decay');

      expect(g).toContain(
        'say what the slope suggests and call it a hypothesis. An equal n on two points does not show that they cover the same days, and nothing on the chart or stored says which days each covers, so do not call two points comparable over the same days.',
      );
    });

    // The pin_analysis.n_days against dataset.total_days mistake, in all three
    // pin write-ups. The reading note below follows it directly, and the
    // open-interest sentence (the test above) then closes pin_settlement and
    // pin_composite.
    const DAY_COUNTS_NOTE =
      "pin_analysis.n_days and each chart's day counts come from the strike data and the outcomes (a chart or rate that needs a snapshot at a given time, or at one of two times, counts only the days with one), and dataset.total_days counts the days of the feature dataset, a different source, so the two counts can differ and neither checks the other: do not call a gap between them, in either direction, a pipeline fault or a pipeline investigation item.";

    // The pin drop-close spec (D5 and D7c): three more points (D5's (a) and
    // (b), then D7c's, in several sentences) follow the day-count sentence in
    // all three pin guidances, so each ending test below reads the reading
    // note between the day-count sentence and what closes the guidance.
    // 2026-12-24: rule (a) also lets a share come from a count the chart labels
    // ("k of n"), which the composite bar's third line now is. It stays generic,
    // so the three guidances carry one sentence.
    const READING_NOTE_SHARE = `A share of days ("most days", "2 in 3 days") comes only from a rate the chart draws or labels, a count of the chart's own points, a count the chart labels ("k of n"), or a stored rate: never infer one from an average, or from two figures that print the same value.`;
    const READING_NOTE_TIERS = `The pin charts' HIGH / MEDIUM / LOW tiers come from the disagreement between the 0DTE and 1DTE centroids, and MEDIUM also holds every day with no usable 1DTE snapshot at 2:30 or 2:00 PM CT; they are not the shared rules' HIGH / MODERATE sizing tiers, and although the legend's per-tier counts may be quoted, nothing drawn or stored gives an accuracy per tier, so do not build a sizing rule on them.`;
    // 2026-12-24 (D5 of the pin composite one-rule spec): the parenthetical
    // defines mean_diff, ci95 and hl_estimate on the per-day difference d, and
    // says hl_estimate is not one median minus another.
    const DIFFERENCE_SIGN = `each a figure of the per-day difference d, the centroid's miss minus the price's miss, in pts: below 0 means the centroid was closer; mean_diff is the mean of d and ci95 its interval, and hl_estimate is the Hodges–Lehmann estimate of d, the median of the averages of every pair of days' d, each day also paired with itself, and not one median minus another`;
    // The no_better statement: the centroid did no better, so the price alone
    // did as well, and neither anchor is advised on these figures.
    const NO_BETTER_STATEMENT =
      'for no_better, that it did no better than that price on these days, so centering on the price alone did as well, and advise neither keeping the centroid nor switching to the price as the primary anchor on these figures';
    const COUNTS_NOT_RATES = '(day counts, not rates)';
    // The p is quoted only when the test ran: an untested comparison stores
    // wilcoxon_p as null.
    const QUOTE_VERDICT_AND_P = `and quote its verdict and, when the test ran, its wilcoxon_p.`;
    const OTHER_ANCHORS_SENTENCE = `prox_centroid_vs_snapshot_price tests the prox centroid alone: a claim that any other pin_accuracy_by_method entry is the best anchor sets its avg_distance, median_distance and within_10 beside snapshot_price_baseline's as rates (each with its own n_days, which can differ), says no stored test compares the two, and never takes the prox centroid's verdict for it.`;
    const READING_NOTE_PRICE = `pin_analysis also holds snapshot_price_baseline (the miss of the SPX price in the 2:30 PM CT snapshot: avg_distance, median_distance, within_10, within_20 and n_days) and prox_centroid_vs_snapshot_price (a paired test of the 0DTE prox-centroid against that price over the same days: n_days, mean_diff, ci95 and hl_estimate (${DIFFERENCE_SIGN}), wilcoxon_p, tied_days, within_10_days ${COUNTS_NOT_RATES}, mcnemar_p and a verdict of beats, worse, mixed, no_better or untested). Set any claim that the centroid is the best anchor, and any advice to center on it, against prox_centroid_vs_snapshot_price, ${QUOTE_VERDICT_AND_P} ${OTHER_ANCHORS_SENTENCE} Report only what the verdict found: for beats, that the centroid beat the 2:30 PM CT price; ${NO_BETTER_STATEMENT}; for worse, that it missed by more than that price; for mixed, that it was typically closer than the price (hl_estimate below 0), typically farther (above 0) or level on the typical day (at 0), while mean_diff and ci95 do not back that up, and never write "most days" or any count of days for it; for untested, that the days are too few, or none differs, to compare. Both keys leave out a day with no snapshot price, so their n_days can be lower than pin_accuracy_by_method.prox_centroid.n_days: set the centroid against the price on the test's own figures, which cover the same days, and take the verdict as stored, not worked out again from a rounded p.`;
    const READING_NOTE = `${READING_NOTE_SHARE} ${READING_NOTE_TIERS} ${READING_NOTE_PRICE}`;
    const PIN_PLOTS = ['pin_settlement', 'pin_time_decay', 'pin_composite'];

    it.each(['pin_settlement', 'pin_composite'])(
      '%s guidance ends with the pin day counts and dataset.total_days, then the reading note, then the open-interest sentence',
      (plot) => {
        expect(
          guidance(plot).endsWith(
            ` ${DAY_COUNTS_NOTE} ${READING_NOTE} ${OI_PREDICTORS_NOTE}`,
          ),
        ).toBe(true);
      },
    );

    it('pin_time_decay guidance ends with the sentence on the pin day counts and dataset.total_days, then the reading note', () => {
      expect(
        guidance('pin_time_decay').endsWith(
          ` ${DAY_COUNTS_NOTE} ${READING_NOTE}`,
        ),
      ).toBe(true);
    });

    it('the three pin guidances carry the day-count sentence once each', () => {
      for (const plot of PIN_PLOTS) {
        expect(guidance(plot).split(DAY_COUNTS_NOTE), plot).toHaveLength(2);
      }
    });

    it('the three pin guidances carry the reading note once each', () => {
      for (const plot of PIN_PLOTS) {
        expect(guidance(plot).split(READING_NOTE), plot).toHaveLength(2);
      }
    });

    it.each(PIN_PLOTS)(
      '%s guidance gives a share of days only from a drawn, counted or stored rate, never from an average or from two figures that print the same value (D5 (a))',
      (plot) => {
        expect(guidance(plot)).toContain(READING_NOTE_SHARE);
      },
    );

    it.each(PIN_PLOTS)(
      '%s guidance says the pin tiers are not the sizing tiers and carry no stored accuracy (D5 (b))',
      (plot) => {
        expect(guidance(plot)).toContain(READING_NOTE_TIERS);
      },
    );

    it.each(PIN_PLOTS)(
      '%s guidance sets a best-anchor claim against prox_centroid_vs_snapshot_price, with its verdict and p (D7c)',
      (plot) => {
        const g = guidance(plot);

        expect(g).toContain(READING_NOTE_PRICE);
        for (const key of [
          'snapshot_price_baseline',
          'prox_centroid_vs_snapshot_price',
          'verdict',
          'wilcoxon_p',
        ]) {
          expect(names(g, key), key).toBe(true);
        }
      },
    );

    // Each verdict has its own statement, and no verdict is told another's:
    // untested must not be told "did no better", and a mixed verdict with a
    // "typically closer" lean must not be written as "no better".
    const VERDICT_STATEMENTS: [verdict: string, statement: string][] = [
      ['beats', 'for beats, that the centroid beat the 2:30 PM CT price'],
      ['no_better', NO_BETTER_STATEMENT],
      ['worse', 'for worse, that it missed by more than that price'],
      [
        'mixed',
        'for mixed, that it was typically closer than the price (hl_estimate below 0), typically farther (above 0) or level on the typical day (at 0), while mean_diff and ci95 do not back that up, and never write "most days" or any count of days for it',
      ],
      [
        'untested',
        'for untested, that the days are too few, or none differs, to compare',
      ],
    ];

    it.each(VERDICT_STATEMENTS)(
      'every pin guidance gives the verdict %s its own statement (D7c)',
      (_verdict, statement) => {
        for (const plot of PIN_PLOTS) {
          expect(guidance(plot), plot).toContain(statement);
        }
      },
    );

    // The comparison covers the prox centroid alone, so a best-anchor claim
    // for another pin_accuracy_by_method entry (charm_centroid, say) is set
    // beside the price as rates and never takes the prox verdict. The
    // sentence follows the one that quotes the verdict and p. The two
    // parentheses say which way a difference reads and that the within-10
    // figures are counts.
    it.each(PIN_PLOTS)(
      '%s guidance keeps another anchor from borrowing the prox-centroid verdict, right after the sentence quoting the verdict and wilcoxon_p',
      (plot) => {
        expect(guidance(plot)).toContain(
          `${QUOTE_VERDICT_AND_P} ${OTHER_ANCHORS_SENTENCE} Report only`,
        );
      },
    );

    // An untested comparison stores wilcoxon_p as null (pinned against
    // pin_analysis.py in the drift test below), so the write-up quotes the
    // p only when the test ran and is never told to quote it unconditionally.
    it.each(PIN_PLOTS)(
      '%s guidance quotes wilcoxon_p only when the test ran, not for every verdict',
      (plot) => {
        const g = guidance(plot);

        expect(g).toContain(QUOTE_VERDICT_AND_P);
        expect(g).not.toContain('quote its verdict and wilcoxon_p');
      },
    );

    it.each([
      [
        'the sign of the differences, and that mean_diff, ci95 and hl_estimate are figures of the per-day difference d',
        DIFFERENCE_SIGN,
      ],
      ['within_10_days being counts', COUNTS_NOT_RATES],
    ])('every pin guidance says %s', (_what, text) => {
      for (const plot of PIN_PLOTS) {
        expect(guidance(plot), plot).toContain(text);
      }
    });

    it('every pin guidance says "did no better" once, for no_better only, and has no blanket "unless the verdict is beats"', () => {
      for (const plot of PIN_PLOTS) {
        const g = guidance(plot);

        expect(g.split('did no better'), plot).toHaveLength(2);
        expect(g, plot).not.toContain('Unless the verdict is beats');
      }
    });

    // The two keys, their fields and the verdict values the note names are
    // the ones pin_analysis.py stores, so the note cannot name a key the code
    // no longer writes.
    it('the reading note names the keys, fields and verdicts pin_analysis.py stores', () => {
      const py = readFileSync(
        resolve(process.cwd(), 'ml/src/pin_analysis.py'),
        'utf8',
      );

      expect(py).toContain('"snapshot_price_baseline": price_baseline,');
      expect(py).toContain(
        '"prox_centroid_vs_snapshot_price": price_comparison.as_findings(),',
      );
      for (const field of [
        'avg_distance',
        'median_distance',
        'within_10',
        'within_20',
        'n_days',
        'mean_diff',
        'ci95',
        'hl_estimate',
        'wilcoxon_p',
        'tied_days',
        'within_10_days',
        'mcnemar_p',
        'verdict',
      ]) {
        expect(py, field).toContain(`"${field}":`);
        expect(names(READING_NOTE_PRICE, field), field).toBe(true);
      }
      for (const verdict of [
        'beats',
        'worse',
        'mixed',
        'no_better',
        'untested',
      ]) {
        expect(py, verdict).toMatch(new RegExp(`verdict\\s*=\\s*"${verdict}"`));
        expect(names(READING_NOTE_PRICE, verdict), verdict).toBe(true);
      }

      // The sign: the difference is the anchor's miss minus the price's, so
      // below 0 means the centroid was closer (DIFFERENCE_SIGN).
      expect(py).toContain('diff = anchor - price');
      // The three figures DIFFERENCE_SIGN defines: mean_diff is the mean of d,
      // and hl_estimate is the median of the averages of every pair of days'
      // d, each day also paired with itself (np.triu_indices(n) keeps the
      // diagonal), not one median minus another.
      expect(py).toContain('"mean_diff": float(diff.mean()),');
      expect(py).toContain('first, second = np.triu_indices(n)');
      expect(py).toContain(
        '"hl_estimate": float(np.median((diff[first] + diff[second]) / 2)),',
      );
      // The "level" reading: a mixed finding takes its lean from the
      // Hodges-Lehmann estimate rounded to 2 places as printed, so a typical
      // difference that prints +0.00 is level.
      expect(py).toContain('hl = round(c.hl_estimate, 2)');
      // An untested comparison stores no p: the note quotes wilcoxon_p only
      // when the test ran (QUOTE_VERDICT_AND_P).
      expect(py).toContain(
        '**figures, wilcoxon_p=None, mcnemar_p=None, verdict="untested"',
      );
    });

    // pin_time_decay item (2) says the T-30min point is the stored
    // prox_centroid avg_distance: the Plot 2 loop and the stored-rate builder
    // read the same snapshot, skip the same days and print one decimal.
    it('the Plot 2 loop and compute_pin_findings read the 2:30 PM CT prox-centroid the same way, as pin_time_decay item (2) says', () => {
      const py = readFileSync(
        resolve(process.cwd(), 'ml/src/pin_analysis.py'),
        'utf8',
      );
      const plot2 = py.slice(
        py.indexOf('# ── Plot 2: Time-Decay Curve'),
        py.indexOf('if len(cp_labels) >= 2:'),
      );
      const stored = py.slice(
        py.indexOf('def compute_pin_findings'),
        py.indexOf('# ── Main Analysis'),
      );
      /** What each loop skips a day on: the condition of every `if` whose body is `continue`. */
      const skips = (loop: string): string[] =>
        [...loop.matchAll(/^\s*if ([^\n]+):\n\s*continue\b/gm)].map(
          (m) => m[1] ?? '',
        );

      // Both loops skip a day with no snapshot, then a day with an empty
      // profile, and nothing else: a skip added to or dropped from one of them
      // alone changes its list and fails here.
      expect(skips(plot2)).toEqual(['snapshot is None', 'not profile']);
      expect(skips(stored)).toEqual(['snapshot is None', 'not profile']);
      expect(plot2).toContain('for cp_name, cp_time in CHECKPOINTS.items():');
      expect(plot2).toContain(
        'snapshot = find_nearest_snapshot(day_data, cp_time)',
      );
      expect(plot2).toContain(
        'dists.append(abs(settlement - profile["prox_centroid"]))',
      );
      expect(plot2).toContain('cp_avg_dists.append(np.mean(dists))');
      expect(py).toContain('f"{val:.1f} (n={n_days})"');
      expect(stored).toContain(
        'snapshot = find_nearest_snapshot(day_data, "14:30")',
      );
      expect(stored).toContain('"prox_centroid": "prox_centroid"');
      expect(py).toContain('"avg_distance": round(float(arr.mean()), 1),');
    });

    // (c) of D5: one sentence in the opening paragraph of analysis_framework,
    // which every plot reads, so all three sections of every write-up inherit it.
    const NO_QUOTING_THE_RULES_NOTE =
      'A write-up never mentions or quotes the analysis guidance or these rules (no "the guidance says", no "per the rules"): it states the fact the guidance gives. Citing the <source_code>, the <feature_context> and the underlying data stays allowed.';

    it('the opening paragraph of analysis_framework tells every write-up never to mention or quote the guidance or the rules', () => {
      const start = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf('<analysis_framework>');
      const end = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
        '1. WHAT DOES THE DATA MEAN?',
        start,
      );
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const opening = PLOT_ANALYSIS_SYSTEM_PROMPT.slice(start, end);

      expect(opening).toContain('For each plot, provide exactly 3 sections.');
      expect(opening).toContain(NO_QUOTING_THE_RULES_NOTE);
      // Once: no plot block repeats it.
      expect(
        PLOT_ANALYSIS_SYSTEM_PROMPT.split(NO_QUOTING_THE_RULES_NOTE),
      ).toHaveLength(2);
    });

    // Only pin_composite draws the threshold rule and its bars, and only
    // pin_time_decay has the checkpoints: each other sentence stays with its
    // own plot.
    it.each([
      ['a higher threshold than the 0.40 drawn here', 'pin_composite'],
      [
        'the composite bar\'s "1DTE: k of n" line gives the days its rule switched to 1DTE',
        'pin_composite',
      ],
      [
        'No test in the data checks the change between two checkpoints',
        'pin_time_decay',
      ],
      ['equal at that precision only', 'pin_composite'],
      ['with no 2:00 PM CT fallback', 'pin_time_decay'],
      ['comparable over the same days', 'pin_time_decay'],
    ])('the sentence "%s" is in the %s guidance only', (sentence, owner) => {
      for (const plot of [
        'pin_settlement',
        'pin_time_decay',
        'pin_composite',
      ]) {
        expect(guidance(plot).includes(sentence), plot).toBe(plot === owner);
      }
    });

    // Everything after the directive is the plot blocks and the feature
    // groups; the framework rules above it may use the words (they define
    // them).
    const plotText = () => {
      const start = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
        '</uncertainty_directive>',
      );
      expect(start).toBeGreaterThan(-1);
      return PLOT_ANALYSIS_SYSTEM_PROMPT.slice(start);
    };

    /** Each match of `pattern` in `text` with 50 characters either side. */
    const snippets = (text: string, pattern: RegExp): string[] =>
      [...text.matchAll(pattern)].map((m) =>
        text.slice(Math.max(0, m.index - 50), m.index + m[0].length + 50),
      );

    it('no plot block or feature group says "validate" in any form', () => {
      expect(snippets(plotText(), /\bvalidat/gi)).toEqual([]);
    });

    it('no plot block or feature group says "confirm", "confirms" or "confirmed"', () => {
      expect(snippets(plotText(), /\bconfirm(?:s|ed)?\b/gi)).toEqual([]);
    });

    it('the confirm pattern skips ccs_confirming and CCS-confirming, which name a charm pattern', () => {
      const pattern = /\bconfirm(?:s|ed)?\b/gi;

      expect(snippets('ccs_confirming and CCS-confirming', pattern)).toEqual(
        [],
      );
      expect(
        snippets('it confirms, or it was confirmed', pattern),
      ).toHaveLength(2);
    });

    it('flow_by_vix names both reasons its figures differ from the live prompt as item (6), before the closing period', () => {
      const g = tagText(plotBlock('flow_by_vix'), 'analysis_guidance');
      // It gives no day count on purpose: flow_reliability's Focus (2) already
      // states the 152 days, and a second hard-coded count here would be one
      // more figure to keep in sync.
      const item6 =
        ", (6) if you compare a figure here with the live prompt's flow accuracy, name both reasons they differ: this plot scores settlement direction against the open while the live prompt scores against SPX's 9:00 AM CT price, and this plot counts only the labeled days, split across VIX buckets, while the live prompt's figures cover many more days";

      expect(g.endsWith(`${item6}.`)).toBe(true);
      // After item (5), with no other item between.
      expect(g).toContain(
        `without assuming the live prompt ranking is right${item6}.`,
      );
    });
  });

  // ============================================================
  // Plot reference blocks — one for every plot the carousel lists
  // ============================================================
  describe('plot reference blocks', () => {
    const allPlots = PUBLIC_ML_PLOT_NAMES;

    it('contains a plot_reference block for every plot', () => {
      for (const name of allPlots) {
        expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain(
          `<plot_reference name="${name}">`,
        );
      }
    });

    it('has no phase2_shap block: its image and its model section are gone', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain('phase2_shap');
    });

    it('each plot_reference block contains source_code', () => {
      for (const name of allPlots) {
        const blockStart = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
          `<plot_reference name="${name}">`,
        );
        expect(blockStart).toBeGreaterThan(-1);

        // Find the end of this block
        const blockEnd = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
          '</plot_reference>',
          blockStart,
        );
        expect(blockEnd).toBeGreaterThan(blockStart);

        const block = PLOT_ANALYSIS_SYSTEM_PROMPT.slice(blockStart, blockEnd);
        expect(block).toContain('<source_code>');
        expect(block).toContain('</source_code>');
      }
    });

    it('each plot_reference block contains feature_context', () => {
      for (const name of allPlots) {
        const blockStart = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
          `<plot_reference name="${name}">`,
        );
        const blockEnd = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
          '</plot_reference>',
          blockStart,
        );
        const block = PLOT_ANALYSIS_SYSTEM_PROMPT.slice(blockStart, blockEnd);
        expect(block).toContain('<feature_context>');
        expect(block).toContain('</feature_context>');
      }
    });

    it('each plot_reference block contains analysis_guidance', () => {
      for (const name of allPlots) {
        const blockStart = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
          `<plot_reference name="${name}">`,
        );
        const blockEnd = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
          '</plot_reference>',
          blockStart,
        );
        const block = PLOT_ANALYSIS_SYSTEM_PROMPT.slice(blockStart, blockEnd);
        expect(block).toContain('<analysis_guidance>');
        expect(block).toContain('</analysis_guidance>');
      }
    });

    it('each plot_reference block contains a calibration tag', () => {
      for (const name of allPlots) {
        const blockStart = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
          `<plot_reference name="${name}">`,
        );
        const blockEnd = PLOT_ANALYSIS_SYSTEM_PROMPT.indexOf(
          '</plot_reference>',
          blockStart,
        );
        const block = PLOT_ANALYSIS_SYSTEM_PROMPT.slice(blockStart, blockEnd);
        // When calibration is empty, self-closing tag is used
        expect(block).toContain('<calibration_example/>');
      }
    });
  });

  // ============================================================
  // Source code content — spot-check key plots
  // ============================================================
  describe('source code content in prompt', () => {
    it('correlations block contains heatmap code', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('plot_correlation_heatmap');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('sns.heatmap');
    });

    it('range_by_regime block contains boxplot code', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('plot_range_by_regime');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('sns.boxplot');
    });

    it('flow_reliability block contains source rankings', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('plot_flow_reliability');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('SPY ETF Tide');
    });

    it('carries no SHAP code, since the phase2_shap plot is gone', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain('generate_shap_plot');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain('shap.TreeExplainer');
    });

    it('pin_settlement block contains scatter code', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain(
        'Prox-Centroid vs Settlement',
      );
    });

    it('pin_time_decay block contains checkpoint data and the retitled chart', () => {
      const block = plotBlock('pin_time_decay');

      // The feature context names the checkpoints by their Central times, as
      // the code takes them.
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('T-4hr (11:00 AM CT)');
      expect(tagText(block, 'feature_context')).toContain(
        'T-4hr (11:00 AM CT), T-2hr (1:00 PM CT), T-1hr (2:00 PM CT) and T-30min (2:30 PM CT)',
      );
      // The excerpt copies CHECKPOINTS from pin_analysis.py as it is, so its
      // labels are the code's own.
      expect(tagText(block, 'source_code')).toContain(
        '"T-4hr (11:00 AM CT)": "11:00"',
      );
      // T6: the title matches the y label, in the copy and in the prompt.
      expect(tagText(block, 'source_code')).toContain(
        'ax.set_title("Avg Distance to Settlement by Checkpoint")',
      );
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toContain(
        'Settlement Prediction Improves Near Close',
      );
    });

    // Phase 2 of docs/superpowers/specs/2026-12-22-pin-checkpoints-central-
    // clock.md (this spec's D2 and D5, not the D2_ROWS of the 12-20 spec):
    // pin_analysis.py reads every checkpoint at a Central clock time, so the
    // excerpt's CHECKPOINTS is this spec's D2 table and the three pin
    // write-ups carry no UTC or ET time and no standard-time or daylight-time
    // explanation.
    const CENTRAL_CHECKPOINTS = [
      ['T-4hr (11:00 AM CT)', '11:00'],
      ['T-2hr (1:00 PM CT)', '13:00'],
      ['T-1hr (2:00 PM CT)', '14:00'],
      ['T-30min (2:30 PM CT)', '14:30'],
    ];

    /** The `"label": "HH:MM"` entries in `text`, in order. */
    const checkpointEntries = (text: string): string[][] =>
      [...text.matchAll(/"([^"]+)":\s*"(\d{2}:\d{2})"/g)].map((m) =>
        m.slice(1, 3),
      );

    it("the pin_time_decay excerpt copies CHECKPOINTS as this spec's D2 has it, four entries in order, the last T-30min", () => {
      expect(
        checkpointEntries(tagText(plotBlock('pin_time_decay'), 'source_code')),
      ).toEqual(CENTRAL_CHECKPOINTS);
    });

    // The excerpt equals the table above, so a CHECKPOINTS in pin_analysis.py
    // that equals it too is the excerpt's source. gate-plan.mjs lists the file
    // under its guarded RULES, so a change to it alone runs this file.
    it('CHECKPOINTS in ml/src/pin_analysis.py is the table the pin_time_decay excerpt copies', () => {
      const py = readFileSync(
        resolve(process.cwd(), 'ml/src/pin_analysis.py'),
        'utf8',
      );
      const start = py.indexOf('\nCHECKPOINTS = {');
      expect(start).toBeGreaterThan(-1);
      const end = py.indexOf('\n}', start);
      expect(end).toBeGreaterThan(start);

      expect(checkpointEntries(py.slice(start, end))).toEqual(
        CENTRAL_CHECKPOINTS,
      );
    });

    it.each(['pin_settlement', 'pin_time_decay', 'pin_composite'])(
      '%s block has no UTC or ET time and no standard-time or daylight-time text',
      (plot) => {
        expect(
          plotBlock(plot).match(/\bUTC\b|\bET\b|standard-time|daylight/g) ?? [],
        ).toEqual([]);
      },
    );

    it('pin_composite block contains strategy comparison', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('Composite (conc-gated)');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('gamma concentration');
    });

    it('clusters_pca block contains PCA code', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('_draw_confidence_ellipse');
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain('PCA(n_components=0.85');
    });

    it('clusters_heatmap block contains z-score code', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).toContain(
        'Cluster Feature Profiles (z-scored)',
      );
    });
  });

  // ============================================================
  // Calibration integration
  // ============================================================
  describe('calibration integration', () => {
    it('uses self-closing calibration tag when calibration is empty', () => {
      // All calibrations are empty in our mock
      const matches = PLOT_ANALYSIS_SYSTEM_PROMPT.match(
        /<calibration_example\/>/g,
      );
      // Should have one per listed plot
      expect(matches).not.toBeNull();
      expect(matches!).toHaveLength(PUBLIC_ML_PLOT_NAMES.size);
    });

    it('does not contain filled calibration example tags when all empty', () => {
      // With empty calibrations, there should be no
      // <calibration_example>...</calibration_example> blocks
      const filledPattern = /<calibration_example>[^<]+<\/calibration_example>/;
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT).not.toMatch(filledPattern);
    });
  });

  // ============================================================
  // Prompt size sanity check
  // ============================================================
  describe('prompt size', () => {
    it('is a substantial prompt (over 10K characters)', () => {
      // The prompt includes all source code + guidance + framework
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT.length).toBeGreaterThan(10_000);
    });

    it('is under 120K characters (sanity cap)', () => {
      expect(PLOT_ANALYSIS_SYSTEM_PROMPT.length).toBeLessThan(120_000);
    });
  });
});

// ============================================================
// Separate suite: non-empty calibration branch
// ============================================================
describe('plot-analysis-prompts.ts (with calibration)', () => {
  it('uses filled calibration tag when calibration is non-empty', async () => {
    // Reset modules so the prompt const is re-evaluated
    vi.resetModules();

    vi.doMock('../_lib/plot-analysis-calibration.js', () => ({
      PLOT_CALIBRATIONS: {
        correlations: 'Gold standard correlations analysis',
        range_by_regime: '',
        flow_reliability: '',
        gex_vs_range: '',
        timeline: '',
        day_of_week: '',
        stationarity: '',
        dark_pool_vs_range: '',
        cone_consumption: '',
        prev_day_transition: '',
        clusters_pca: '',
        clusters_heatmap: '',
        pin_settlement: '',
        pin_time_decay: '',
        pin_composite: '',
        flow_by_vix: '',
        cluster_transitions: '',
      } satisfies Record<MLPlotName, string>,
    }));

    const { PLOT_ANALYSIS_SYSTEM_PROMPT: prompt } =
      await import('../_lib/plot-analysis-prompts.js');

    // The correlations block should have a filled calibration tag
    expect(prompt).toContain(
      '<calibration_example>Gold standard correlations analysis</calibration_example>',
    );

    // Other plots should still use the self-closing tag
    // Every listed plot but the one filled (correlations) is self-closing
    const selfClosing = prompt.match(/<calibration_example\/>/g);
    expect(selfClosing).not.toBeNull();
    expect(selfClosing!).toHaveLength(PUBLIC_ML_PLOT_NAMES.size - 1);
  });
});
