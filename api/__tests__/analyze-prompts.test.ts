// @vitest-environment node

import { describe, it, expect } from 'vitest';
import {
  SYSTEM_PROMPT_PART1,
  SYSTEM_PROMPT_PART2,
} from '../_lib/analyze-prompts.js';
import { MARKET_MECHANICS_CONTEXT } from '../_lib/market-mechanics.js';
import {
  VIX_RATIO_BACKWARDATION_MIN,
  VIX_RATIO_CONTANGO_MAX,
} from '../_lib/vix-term-structure.js';
import { SPOTGAMMA_MECHANICS_CONTEXT } from '../_lib/spotgamma-mechanics.js';
import { formatStrikeExposuresForClaude } from '../_lib/db-strike-formatters.js';
import { getCalibrationExample } from '../_lib/analyze-calibration.js';
import { FLOOR_ENTRY_DELTA } from '../../src/constants/index.js';

const PROMPT = SYSTEM_PROMPT_PART1 + SYSTEM_PROMPT_PART2;

/** Text between `<tag>` and `</tag>`, or null when the tag is absent. */
function section(tag: string): string | null {
  const open = PROMPT.indexOf(`<${tag}>`);
  const close = PROMPT.indexOf(`</${tag}>`);
  if (open === -1 || close === -1) return null;
  return PROMPT.slice(open, close);
}

/**
 * `text` with its line breaks folded into single spaces. The prompt is wrapped
 * by hand, so a phrase is read through this, not matched across a break.
 */
const oneLine = (text: string) => text.replace(/\s+/g, ' ');

const MODES = ['entry', 'midday', 'review'] as const;

/** The cached stable system block, composed exactly as api/analyze.ts does. */
function stableSystemText(mode: (typeof MODES)[number]): string {
  return (
    SYSTEM_PROMPT_PART1 +
    '\n' +
    MARKET_MECHANICS_CONTEXT +
    '\n' +
    SPOTGAMMA_MECHANICS_CONTEXT +
    '\n' +
    getCalibrationExample(mode) +
    '\n' +
    SYSTEM_PROMPT_PART2
  );
}

describe('analyze system prompt — Databento-only sources removed', () => {
  // DX (ICE), ES options (trades + daily stats), and top-of-book / OFI
  // microstructure were Databento-only feeds with no Unusual Whales
  // substitute. Rules that reference data the context never carries
  // invite the model to invent readings.

  it('has no DX / dollar-index rules or references', () => {
    expect(PROMPT).not.toMatch(/\bDX\b/);
    expect(PROMPT).not.toMatch(/dollar index/i);
    expect(PROMPT).not.toMatch(/dollar (strength|weakness|headwind)/i);
  });

  it('has no ES options open-interest rules', () => {
    expect(PROMPT).not.toMatch(/ES options/i);
    expect(PROMPT).not.toContain('Top Put OI');
    expect(PROMPT).not.toContain('Top Call OI');
    expect(PROMPT).not.toContain('Databento');
  });

  it('has no microstructure / OFI / top-of-book rules', () => {
    expect(section('microstructure_signals_rules')).toBeNull();
    expect(PROMPT).not.toMatch(/\bOFI\b/);
    expect(PROMPT).not.toMatch(/order flow imbalance/i);
    expect(PROMPT).not.toMatch(/top-of-book/i);
    expect(PROMPT).not.toMatch(/\bTBBO\b/);
  });

  it('keeps the generic time-of-day session patterns (not OFI-derived)', () => {
    expect(section('time_of_day')).toContain(
      'Intraday Microstructure Patterns',
    );
  });
});

describe('analyze system prompt — remaining futures rules stay coherent', () => {
  it('keeps the rules for every futures symbol the context still renders', () => {
    const rules = section('futures_context_rules');
    expect(rules).not.toBeNull();
    for (const heading of [
      'ES-SPX Basis:',
      'NQ-QQQ Divergence:',
      'VIX Term Structure (VIX/VIX3M):',
      'ZN Flight-to-Safety:',
      'RTY Breadth:',
      'CL Crude Oil:',
      'GC Gold (Safe Haven):',
    ]) {
      expect(rules).toContain(heading);
    }
  });

  it('tells the model to treat symbols in the stale-omitted line as unknown', () => {
    const rules = section('futures_context_rules');
    expect(rules).toContain('Omitted (stale >15m)');
    expect(rules).toMatch(/treat them as unknown \(not flat or neutral\)/);
    expect(rules).toMatch(/do not apply their rules/);
  });

  it('lists only live futures signals in the cross-reference step', () => {
    expect(PROMPT).toContain(
      'Do futures signals (ES basis, ZN flight-to-safety, RTY breadth, CL/GC) lead or contradict options flow?',
    );
  });

  it('lists only live futures signals in the futuresContext output note', () => {
    expect(PROMPT).toContain(
      'ES basis, NQ divergence, VIX/VIX3M term structure, ZN flight-to-safety, RTY breadth, CL oil shock, GC safe haven — which futures signals are active',
    );
  });
});

describe('analyze system prompt — the ES-SPX basis rules read the change since the open', () => {
  // ES trades above SPX by its carry (about +10 to +60 pts), so the size of
  // the basis is no signal. The futures block labels the change since the
  // 8:30-8:34 CT reference, and the rules must read that label.

  it('names the three labels, their edges, the reference and the direction gate, and drops the absolute bands', () => {
    const rules = section('futures_context_rules')!;
    const basis = rules.slice(
      rules.indexOf('ES-SPX Basis:'),
      rules.indexOf('NQ-QQQ Divergence:'),
    );

    for (const label of ['"normal"', '"wide"', '"STRESS"']) {
      expect(basis).toContain(label);
    }
    expect(basis).toContain('within ±3.5 pts "normal"');
    expect(basis).toContain('more than 3.5 and up to 6 pts "wide"');
    expect(basis).toContain('more than 6 pts "STRESS"');
    expect(basis).toContain('8:30-8:34 CT reference');
    expect(basis).toContain('"wide" carries no confidence change');
    expect(basis).toContain(
      'Read no direction from a "normal" change: moves within ±3.5 pts are noise.',
    );
    // The confidence cut follows STRESS only, and a missing reference applies
    // no basis rule.
    expect(basis).toContain(
      '- STRESS (the basis has moved more than 6 pts from its opening level) signals liquidity stress — reduce confidence by one tier.',
    );
    expect(basis).toContain(
      '"(no 8:30-8:34 CT reference)" in place of a label means the change is unknown — apply no basis rule.',
    );

    // The absolute bands and the ungated premium line are gone.
    expect(rules).not.toContain('Normal range: ±2 pts');
    expect(rules).not.toContain('beyond ±5 pts');
    expect(rules).not.toContain('Persistent premium');
  });

  it('says what to do when the basis line is absent', () => {
    const rules = section('futures_context_rules')!;
    const basis = rules.slice(
      rules.indexOf('ES-SPX Basis:'),
      rules.indexOf('NQ-QQQ Divergence:'),
    );

    expect(basis).toContain(
      '- If no "ES-SPX Basis" line appears, the basis is unknown — apply no basis rule.',
    );
  });

  it('gives a downward change below -3.5 pts no direction, right after the upside-demand bullet', () => {
    // The opening reference tends to run high, so the change leans negative
    // and the block needs its own rule for a drop. Drops past -3.5 are rare
    // (3 of 39 sessions), so the text must not call them common.
    const rules = section('futures_context_rules')!;
    const basis = rules.slice(
      rules.indexOf('ES-SPX Basis:'),
      rules.indexOf('NQ-QQQ Divergence:'),
    );
    const upside =
      '- A change above +3.5 pts (labeled "wide" or "STRESS", with ES gaining on SPX since the open) = institutional demand for upside exposure. Read no direction from a "normal" change: moves within ±3.5 pts are noise.';
    const downside =
      '- A change below -3.5 pts (labeled "wide" or "STRESS", with ES losing ground to SPX since the open) carries no direction: the 8:30-8:34 CT reference tends to run high, so the change leans negative. A "wide" drop changes nothing; a STRESS drop cuts confidence one tier, like any STRESS.';

    expect(basis).toContain(`${upside}\n${downside}`);
    expect(basis).not.toContain('drops are common');
  });

  it('converts ES volume-profile levels by the printed basis, not by a mental 2-3 pt guess', () => {
    const rules = section('volume_profile_rules')!;
    // The bullet is hard-wrapped, so compare with whitespace collapsed.
    const flat = rules.replaceAll(/\s+/g, ' ');

    expect(flat).toContain(
      'Convert ES levels to SPX by subtracting the current basis printed on the ES-SPX Basis line (ES trades +10 to +60 pts above SPX).',
    );
    expect(flat).toContain(
      "The conversion is approximate — don't treat ES POC as a precise SPX strike.",
    );
    // ES sits +10 to +60 pts above SPX, so a "within 2-3 pts" conversion is
    // wrong by tens of points, and "mentally" invited the model to guess.
    expect(rules).not.toContain('usually within 2-3 pts');
    expect(rules).not.toMatch(/\bmentally\b/);
  });
});

describe('analyze system prompt — VIX term structure from VIX/VIX3M', () => {
  // VX1/VX2 futures never had a feed; the context now carries spot
  // VIX / VIX3M (live + prior close) plus UW's VIX-futures label instead.

  it('has no VX front/back-month futures rules', () => {
    const rules = section('futures_context_rules');
    expect(rules).not.toContain('VIX Futures Term Structure');
    expect(rules).not.toMatch(/VX front|VX1|VX2|front < back|front > back/);
  });

  it('states the band thresholds the formatter classifies with', () => {
    const rules = section('futures_context_rules')!.replace(/\s+/g, ' ');
    const contangoMax = VIX_RATIO_CONTANGO_MAX.toFixed(2);
    const backwardationMin = VIX_RATIO_BACKWARDATION_MIN.toFixed(2);
    expect(rules).toContain(`CONTANGO at or below ${contangoMax}`);
    expect(rules).toContain(
      `FLAT between ${contangoMax} and ${backwardationMin}`,
    );
    expect(rules).toContain(`BACKWARDATION at or above ${backwardationMin}`);
  });

  it('names the context lines it gives rules for', () => {
    const rules = section('futures_context_rules')!;
    for (const line of [
      '"Live"',
      '"Prior close"',
      'VIX futures regime line',
      '"Shift:" line',
    ]) {
      expect(rules).toContain(line);
    }
  });

  it('treats a missing VIX section as unknown, not as a band', () => {
    expect(section('futures_context_rules')).toContain(
      'If no "VIX Term Structure" section appears, the ratio is unknown — apply no term-structure rule and do not infer a band.',
    );
  });

  it('applies the band rules to the live ratio only and never calls UW data a close', () => {
    const rules = section('futures_context_rules')!.replace(/\s+/g, ' ');
    expect(rules).toContain(
      '"Live" is the current intraday ratio and the only reading the band rules below apply to.',
    );
    expect(rules).not.toMatch(/Latest daily close|end-of-day reading/);
  });

  it('keeps the stable system text free of live VIX readings', () => {
    // Values belong in the per-request Futures Context block; a number
    // like "VIX 16.39" here would also break the prompt cache.
    expect(PROMPT).not.toMatch(/VIX3M \d/);
    expect(PROMPT).not.toMatch(/= 0\.\d{3} \((CONTANGO|FLAT|BACKWARDATION)\)/);
  });

  it('keeps the neighbouring cross-asset, volume-profile, VIX-divergence and UW-deltas rules', () => {
    for (const tag of [
      'cross_asset_regime_rules',
      'volume_profile_rules',
      'vix_divergence_rules',
      'uw_deltas_rules',
    ]) {
      expect(section(tag)).not.toBeNull();
    }
  });
});

// The four band bullets of the VIX Term Structure block, each on one line
// (the prompt wraps them; the tests compare with whitespace collapsed).
const CONTANGO_BULLET =
  '- CONTANGO = vol expected to mean-revert. Favorable for premium selling. IC structures viable.';
const FLAT_BULLET =
  '- FLAT = elevated vol, not a calm regime. Since 2009, next-day VIX moves on these days averaged about 1.5x those of CONTANGO days. No structure rule by itself — do not read it as CONTANGO.';
const RULE3_SENTENCE =
  "If Rule 3's Friday Management tier C or D already cut size, don't apply this cut on top; they already price the high VIX.";
const BACKWARDATION_BULLET = `- BACKWARDATION = spot VIX at or above 3-month VIX. These days run wide: since 2009, 40% reached 1.25× the VIX-implied move (16% of other days); since 2022, 37% vs 18%. Since 2022 most of that excess comes with the high VIX these days carry, so treat it as range risk, not a direction or confidence signal: reduce size by one tier. ${RULE3_SENTENCE} If you sell an IC, put both short strikes farther out than you would at the same VIX in contango, or skip it.`;
const SHIFT_BULLET =
  '- A "Shift:" line (prior close band → live band) toward backwardation (CONTANGO → FLAT, FLAT → BACKWARDATION, or CONTANGO → BACKWARDATION) = regime transition in progress. Treat as high-uncertainty — reduce to MODERATE confidence regardless of other signals. A shift the other way (vol easing) adds no rule; apply the live band\'s rule.';

describe('analyze system prompt — the BACKWARDATION bullet sizes down as range risk', () => {
  const collapsed = PROMPT.replace(/\s+/g, ' ');

  it('states the measured rates and the one-tier size cut, word for word', () => {
    expect(collapsed).toContain(BACKWARDATION_BULLET);
  });

  it('appears once, so the old bullet is not left beside it', () => {
    expect(PROMPT.match(/^- BACKWARDATION =/gm)).toHaveLength(1);
  });

  it('keeps the four band bullets in order, with FLAT and Shift as they were', () => {
    expect(collapsed).toContain(
      `${CONTANGO_BULLET} ${FLAT_BULLET} ${BACKWARDATION_BULLET} ${SHIFT_BULLET}`,
    );
  });

  it("skips the backwardation cut only where Rule 3's tier C or D already cut size", () => {
    const bullet = collapsed.slice(
      collapsed.indexOf('- BACKWARDATION ='),
      collapsed.indexOf('- A "Shift:" line'),
    );
    expect(bullet).toContain(RULE3_SENTENCE);
    expect(bullet).toContain('tier C or D');
  });

  it('points at Rule 3 words that are still the real ones: tiers C and D cut size, the others do not', () => {
    expect(PROMPT).toContain('RULE 3: Friday Management\n');
    const rule3 = PROMPT.slice(
      PROMPT.indexOf('RULE 3: Friday Management\n'),
      PROMPT.indexOf('RULE 4:'),
    );
    const tier = (letter: string) =>
      rule3.split('\n').find((l) => l.startsWith(`${letter}) `)) ?? '';

    expect(tier('C')).toContain('VIX1D extreme inversion IS present');
    expect(tier('C')).toContain('Reduce size by one tier');
    expect(tier('D')).toContain('VIX1D extreme inversion IS present');
    expect(tier('D')).toContain('Reduce size by two tiers');
    for (const letter of ['A', 'B', 'E']) {
      expect(tier(letter)).not.toBe('');
      expect(tier(letter)).not.toMatch(/reduce size/i);
    }
  });

  it.each([
    'market expects vol to peak TODAY',
    'Straddle cones may be understated',
    'Widen IC strikes by 5-10 pts',
    'reliably sized',
  ])('no longer says "%s"', (phrase) => {
    // Collapsed: the old bullet wrapped inside "Straddle / cones", so a
    // raw-text check on that phrase could never fail.
    expect(collapsed).not.toContain(phrase);
  });
});

describe('analyze system prompt — Periscope rules run on UW data only (D1 revised)', () => {
  // Owner decision 2026-10-29: GEXBot is a classified taker-flow imbalance,
  // UW Periscope was a market-maker position estimate (per-strike Spearman
  // ≈ +0.04 on the cutover day). Rules tuned on UW must not fire on GEXBot.
  const periscope = (): string => section('periscope') ?? '';

  /** The line (or paragraph) of PROMPT that starts with `head`. */
  function lineStartingWith(head: string): string {
    const line = PROMPT.split('\n').find((l) => l.startsWith(head));
    expect(line, `no prompt line starts with "${head}"`).toBeDefined();
    return line ?? '';
  }

  it('defines Periscope as UW data only, in one SOURCE SCOPE instruction', () => {
    const block = periscope();
    expect(block).toContain(
      "SOURCE SCOPE — UW Periscope only. In this prompt, 'Periscope' always means UW Periscope (uploaded screenshots or UW-era/UW-websocket data). The GEXBot block is not Periscope data.",
    );
    expect(block).toContain('Apply them ONLY to UW Periscope data');
    expect(block).toContain('uploaded Periscope screenshots');
    expect(block).toContain('"Periscope Exposure — UW Periscope" block');
    expect(block).toContain('before 2026-05-26 17:20 UTC (12:20 CT)');
    expect(block).toContain(
      'Generic gamma/charm rules read UW sources only (UW Periscope, the API Per-Strike Profile, the Net GEX Heatmap, Zero-Gamma, All-Expiry).',
    );
  });

  it('makes the GEXBot Taker-Flow Greeks block context only, with the vendor meaning and no MM reading', () => {
    const block = periscope();
    expect(block).toContain('"GEXBot Taker-Flow Greeks" block');
    expect(block).not.toMatch(/"Periscope Exposure" block comes from GEXBot/);
    expect(block).toContain('It is CONTEXT ONLY');
    expect(block).toContain(
      'never use it for any structure, strike, stop, target, timing or sizing decision',
    );
    expect(block).toMatch(/classified taker-flow imbalance/);
    expect(block).toMatch(
      /never call its strikes market-maker walls, floors, ceilings or acceleration zones/,
    );
    expect(block).toMatch(/traders are net long gamma there/);
    expect(block).toContain(
      "tend to hold price in falling vol (vendor's description)",
    );
    expect(block).not.toMatch(/act as a wall/);
    expect(block).toMatch(/pass through in rising vol/);
    expect(block).toMatch(/not validated in this system/);
  });

  it('rates the Periscope chart-confidence fields from UW data only, consistently', () => {
    expect(periscope()).toContain(
      'rate chartConfidence.periscope and chartConfidence.periscopeCharm from UW Periscope data only',
    );
    const exception =
      '(Exception: chartConfidence.periscope/periscopeCharm — a GEXBot block does not count; see SOURCE SCOPE.)';
    expect(lineStartingWith('If an API data section is present')).toContain(
      exception,
    );
    expect(lineStartingWith('9. If any chartConfidence field')).toContain(
      exception,
    );
    expect(
      lineStartingWith('- The chartConfidence breakdown is always required'),
    ).toContain(
      'populate from UW Periscope data (images labelled UW Periscope or a UW-sourced block). Mark as "NOT PROVIDED" only if no UW Periscope data (screenshots labelled UW Periscope or a UW-sourced block) is present; a GEXBot block does not count.',
    );
    expect(PROMPT).not.toContain('only if no Periscope images were uploaded');
  });

  it('tags each strike-picking gamma rule and charm override as UW-only', () => {
    // Each rule that picks strikes, structures or deadlines off Periscope
    // gamma or charm names UW Periscope as its input.
    expect(periscope()).toContain(
      'For strike selection using UW Periscope (UW data only — see SOURCE SCOPE):',
    );
    expect(lineStartingWith('PERISCOPE CHARM OVERRIDE')).toContain(
      'PERISCOPE CHARM OVERRIDE (UW Periscope only — see SOURCE SCOPE in <periscope>): When naive charm (from API) shows all-negative BUT UW Periscope Charm',
    );
    expect(lineStartingWith('PERISCOPE CHARM CEILING OVERRIDE')).toContain(
      'PERISCOPE CHARM CEILING OVERRIDE (UW Periscope only): When UW Periscope Charm shows',
    );
    expect(lineStartingWith('(4) ')).toContain(
      '(4) UW Periscope Charm (screenshot or UW-era block; GEXBot charm never counts) confirms',
    );
    expect(lineStartingWith('When flow signals are neutral')).toContain(
      'BUT the UW Periscope gamma profile (GEXBot gamma never triggers this rule — see SOURCE SCOPE) shows',
    );
    expect(lineStartingWith('- Example: flow is neutral')).toContain(
      'UW Periscope shows -10,000 gamma',
    );
    expect(lineStartingWith('At 2:30 PM ET, check whether')).toContain(
      '(from UW Periscope or the per-strike API data; never from GEXBot)',
    );
    expect(lineStartingWith('- If the highest-OI strike aligns')).toContain(
      'positive gamma wall (from UW Periscope)',
    );
    expect(lineStartingWith('- When a dark pool buyer cluster')).toContain(
      'positive gamma wall from UW Periscope',
    );
    expect(
      lineStartingWith('- In the observations, note any dark pool'),
    ).toContain('the UW Periscope gamma profile');
    expect(
      lineStartingWith('- When the top gamma walls from the heatmap'),
    ).toContain('match the UW Periscope walls');
    expect(lineStartingWith('- When heatmap shows a large wall')).toContain(
      'but UW Periscope Gamma shows small bars',
    );
    expect(PROMPT).not.toContain(
      '- When Periscope shows a dominant gamma wall',
    );
    expect(PROMPT).toContain('- When UW Periscope shows a dominant gamma wall');
    expect(lineStartingWith('4. Periscope Charm Overrides')).toContain(
      '4. Periscope Charm Overrides (UW Periscope data only)',
    );
    expect(lineStartingWith('If UW Periscope data is provided')).toContain(
      "map the calculator's theoretical strikes against its gamma profile",
    );
    expect(section('periscope_charm')).toContain(
      'UW Periscope Charm (uploaded screenshot or UW-era block only — never the GEXBot charm; see SOURCE SCOPE in <periscope>) shows CONFIRMED',
    );
  });

  it('keeps the UW-calibrated rules themselves for UW data', () => {
    // Paused for GEXBot, not deleted: UW screenshots and UW-era replays
    // still use them.
    expect(periscope()).toContain(
      '- Place short strikes in positive gamma zones (price suppression helps you).',
    );
    expect(PROMPT).toContain('RULE 1: Gamma Asymmetry Overrides Neutral Flow');
    expect(PROMPT).toContain(
      'Validated March 24: naive showed all-negative, Periscope showed +120M at 6500',
    );
    expect(PROMPT).toContain(
      'Validated March 24: 6620 wall with +160M Periscope Charm held as ceiling all day',
    );
  });

  it('points strike, cushion and wall reads at UW gamma data, never GEXBot', () => {
    const uwGamma =
      'UW Periscope if present, otherwise the API Per-Strike Greek Profile and Net GEX Heatmap; never the GEXBot block';
    expect(lineStartingWith('2. Calculate actual cushion distances')).toContain(
      uwGamma,
    );
    expect(
      lineStartingWith('- When the opening range is unavailable'),
    ).toContain(uwGamma);
    expect(PROMPT).toContain(
      '2. Specific Strike Placement (from UW gamma data)',
    );
    expect(lineStartingWith('If UW Periscope data is provided')).toContain(
      'otherwise map them against the API Per-Strike Greek Profile and Net GEX Heatmap (UW data) — never against the GEXBot block:',
    );
    for (const field of ['putStrikeNote', 'callStrikeNote']) {
      const line = PROMPT.split('\n').find((l) => l.includes(`"${field}"`));
      expect(line).toContain(
        'UW gamma zones (UW Periscope, else the API Per-Strike Greek Profile and Net GEX Heatmap; never the GEXBot block). null only if none of these is present.',
      );
    }
    expect(section('aggregate_gex')).toContain(
      'the per-strike 0DTE gamma profile (UW Periscope, or the API Per-Strike Greek Profile and Net GEX Heatmap) sits inside',
    );
    expect(section('aggregate_gex')).toContain(
      'The UW per-strike profile (UW Periscope, or the API Per-Strike Greek Profile and Net GEX Heatmap; never GEXBot) answers WHERE',
    );
    expect(section('zero_gamma')).toContain(
      'It is derived from the UW per-strike profile (the "SPX 0DTE Per-Strike Greek Profile", UW spot exposures by strike), not from Periscope or the GEXBot block',
    );
    expect(lineStartingWith('- If charm contradicts the flow-based')).toContain(
      'may not behave as UW Periscope suggests',
    );
    expect(lineStartingWith('- GOOD: "SPX NCP at +$102.5M')).toContain(
      '(from UW Periscope)',
    );
    expect(PROMPT).toContain(
      'Do the top walls match UW Periscope (if present)?',
    );
  });

  it('counts UW Periscope as primary only when present; its absence is the MODERATE cap only', () => {
    // Owner decision (I4): one failed feed on a day with no UW Periscope
    // stays MODERATE; GEXBot never counts as Periscope.
    expect(lineStartingWith('- UW Periscope absent')).toContain(
      'caps confidence at MODERATE independently of API availability. That cap is the only effect of its absence: a missing UW Periscope never counts toward the LOW triggers',
    );
    expect(PROMPT).not.toContain('- Periscope not uploaded (no images)');
    expect(
      lineStartingWith('Primary signals for structure selection'),
    ).toContain(
      'SPX Net Flow, Market Tide, and the UW Periscope Gamma profile when UW Periscope data is present.',
    );
    expect(
      lineStartingWith('Primary signals for structure selection'),
    ).toContain(
      'GEXBot data never counts as Periscope or as a primary signal.',
    );
    expect(PROMPT).toContain(
      'UW Periscope availability is determined separately: it is present when screenshots labelled UW Periscope were uploaded or a "Periscope Exposure — UW Periscope" block is in the context; a GEXBot block never counts, and an image labelled "Unlabeled (not Periscope)" is not UW Periscope.',
    );
  });

  it('defines UW Periscope absence by labelled screenshots, not any upload (NB2)', () => {
    // Since m6 an upload can be "Unlabeled (not Periscope)"; it must not
    // count as UW Periscope and skip the MODERATE cap.
    expect(lineStartingWith('- UW Periscope absent')).toContain(
      '- UW Periscope absent (no screenshots labelled UW Periscope and no UW Periscope block): caps confidence at MODERATE',
    );
    expect(PROMPT).toContain(
      'You will receive up to 2 screenshots. Periscope data means only screenshots labelled UW Periscope (Gamma or Charm) or a "Periscope Exposure — UW Periscope" block in the context. The rest of the structured API data (flow, GEX, per-strike Greek profiles, and any GEXBot block) is separate from Periscope. You also receive the trader\'s current calculator context and analysis mode.',
    );
    expect(PROMPT).not.toContain(
      'You will receive up to 2 Periscope screenshots',
    );
    expect(PROMPT).not.toContain(
      'Only Periscope Gamma and Periscope Charm are provided as images',
    );
    expect(
      PROMPT.split(
        'Only images labelled UW Periscope (Gamma or Charm) are read as Periscope images requiring visual extraction.',
      ).length - 1,
    ).toBe(2);
  });

  it('never counts a missing SPX Net Flow toward a LOW trigger, in every case (I4)', () => {
    const line = lineStartingWith('Primary signals for structure selection');
    expect(line).toContain(
      'In every case, a missing SPX Net Flow never counts toward either LOW trigger or as a "missing primary data source" in the MODERATE clause.',
    );
    // NB1: the absence sentence names UW Periscope, not "Its".
    expect(line).toContain(
      "UW Periscope's absence applies only the MODERATE cap;",
    );
    expect(line).not.toContain('Its absence applies only the MODERATE cap.');
  });

  it('defines "primary" for both LOW triggers as the Missing Data Protocol API list, Periscope or not (CR1/CR2)', () => {
    // Owner decision (I4). Scenarios the sentence must settle:
    //  - Periscope present, QQQ + Aggregate GEX missing: two missing
    //    protocol primaries -> LOW (was MODERATE under the old structure
    //    primaries SPX Net Flow / Market Tide / Periscope).
    //  - Periscope present, Market Tide + SPX Net Flow missing: one counted
    //    feed -> MODERATE (SPX Net Flow never counts).
    //  - No Periscope, one feed missing: MODERATE cap only.
    const line = lineStartingWith('Primary signals for structure selection');
    expect(line).toContain(
      `Whether or not UW Periscope data is present, both LOW triggers ("only 1 primary signal is available" and "2+ primary data sources are unavailable") count only the Missing Data Protocol's primary API list (Market Tide, QQQ Net Flow, Aggregate GEX): one unavailable feed stays MODERATE, and two or more is LOW.`,
    );
    expect(line).toContain(
      "UW Periscope's absence applies only the MODERATE cap; when present it adds its own confirm/contradict weight and never changes which feeds count toward the LOW triggers.",
    );
    expect(line).toContain(
      'a missing SPX Net Flow never counts toward either LOW trigger or as a "missing primary data source" in the MODERATE clause.',
    );
    expect(line).not.toContain('Without UW Periscope data, both LOW triggers');
    // The protocol list the sentence points at stays as the definition.
    expect(PROMPT).toContain(
      'A missing PRIMARY API signal (Market Tide, QQQ Net Flow, Aggregate GEX) automatically caps confidence at MODERATE. Two or more missing primary API signals caps confidence at LOW.',
    );
  });

  it('rates a flow-vs-gamma split LOW, directly after the LOW line (owner 2026-11-05)', () => {
    // Settles the old contradiction between MODERATE ("at most 1
    // contradicting primary signal") and LOW ("flow says one direction,
    // gamma says another"): LOW wins.
    const rule =
      '- Flow vs gamma outranks MODERATE: when the Rule 8 flow consensus (Market Tide, QQQ Net Flow, ETF Tide) points one way and the UW Periscope Gamma profile points the other, the answer is LOW even if that is the only contradicting primary signal. SPX Net Flow alone disagreeing with gamma is not a flow-vs-gamma conflict (Rule 8: SPX Net Flow is no better than chance for direction).';
    expect(PROMPT.split(rule).length - 1).toBe(1);
    // The whole bullet is one line, so the closing parenthesis cannot hide in
    // a longer line.
    expect(PROMPT.split('\n')).toContain(rule);
    const lowAt = PROMPT.indexOf('\n- LOW: Primary signals conflict');
    const ruleAt = PROMPT.indexOf(rule);
    const primaryAt = PROMPT.indexOf(
      '\nPrimary signals for structure selection:',
    );
    expect(lowAt).toBeGreaterThan(-1);
    expect(ruleAt).toBeGreaterThan(lowAt);
    // The LOW line, then the new item on the very next line, then the
    // "Primary signals" line.
    expect(PROMPT.slice(lowAt + 1, ruleAt).split('\n')).toHaveLength(2);
    expect(primaryAt).toBe(ruleAt + rule.length);
  });

  it('keeps QQQ flow out of the "Secondary signals:" list (I2)', () => {
    expect(lineStartingWith('Secondary signals:')).toContain(
      'Secondary signals: SPY Net Flow, charm,',
    );
    expect(lineStartingWith('Secondary signals:')).not.toContain('QQQ');
  });

  it('shows no QQQ-as-secondary wording in the Prior-Day Flow Trend rules (m6)', () => {
    // QQQ flow is a Missing Data Protocol primary; the formatter labels the
    // prior-day readings "Confirmation:", so the rules say the same.
    expect(PROMPT).toContain(
      'Market Tide intraday arc (open → midday → close) and confirmation-source terminal values',
    );
    expect(PROMPT).toContain(
      '- Confirmation-source alignment (SPX Flow, SPY Flow, QQQ Flow, SPY ETF Tide, QQQ ETF Tide)',
    );
    expect(PROMPT).not.toContain('secondary flow source terminal values');
    expect(PROMPT).not.toContain('Secondary source alignment');
  });

  it('keeps a missing SPX Net Flow at no confidence change in the sample observation (I4)', () => {
    expect(PROMPT).toContain(
      '"SPX Net Flow unavailable — flow assessment relies on Market Tide, QQQ Net Flow and SPY Net Flow. No confidence change."',
    );
    expect(PROMPT).not.toContain('reducing directional conviction');
    expect(PROMPT).not.toContain('relies on Market Tide and SPY only');
  });

  it('scopes periscopeNotes to UW Periscope data', () => {
    const line = PROMPT.split('\n').find((l) => l.includes('"periscopeNotes"'));
    expect(line).toContain(
      'null if no UW Periscope data (screenshots or a UW-sourced block).',
    );
    expect(line).not.toContain('null if no Periscope images provided');
  });

  it('scopes the SpotGamma cross-checks to uploaded UW Periscope', () => {
    const sg = SPOTGAMMA_MECHANICS_CONTEXT;
    expect(sg).not.toContain('Heatmap and Periscope Gamma already in context');
    expect(sg).toContain(
      'UW Net GEX Heatmap and UW Periscope Gamma (if uploaded; never the GEXBot block)',
    );
    expect(sg).toContain(
      'Cross-check (only when UW Periscope Charm was uploaded; GEXBot charm never counts)',
    );
    expect(sg).toContain('When UW Periscope Charm shows strong real MM charm');
    expect(sg).toContain(
      'PRIMARY: UW Net GEX Heatmap + UW Periscope Gamma when uploaded (never the GEXBot block)',
    );
    expect(sg).toContain('+ UW Periscope Charm showing strong positive charm');
    expect(sg).toContain(
      'Trust UW Periscope Charm for confirmed dealer positioning',
    );
    // m1: the "already in context" lists no longer name Periscope as
    // context data; UW Periscope is named as an upload.
    expect(sg).not.toMatch(/Zero-Gamma, Periscope\s+Gamma\/Charm/);
    expect(sg).toContain(
      'with UW Periscope Gamma/Charm when uploaded, or a UW-era block is in context (never the GEXBot block)',
    );
    expect(sg).toContain(
      'and UW Periscope Gamma/Charm when uploaded, or a UW-era block is in context (never the GEXBot block)',
    );
  });

  it('keeps per-request source state out of the cached system text', () => {
    // Which source today's block came from is decided per request, in the
    // context block; the cached prompt only states the rule.
    expect(PROMPT).not.toMatch(/today's Periscope block is (GEXBot|UW)/i);
    expect(PROMPT).not.toMatch(/latest 10-min slice \d/);
  });

  describe('late-session 1DTE transition (owner-approved wording, 2026-12-25)', () => {
    // pin_analysis run of 2026-12-25: at 2:30 PM CT the 1DTE prox centroid
    // missed settlement by 10.4 pts on average against 10.2 for the 0DTE one
    // (125 days). The 1DTE profile reads structure beyond 15 pts from ATM; it
    // is not a settlement anchor and does not move the BWB sweet spot.
    const TRANSITION_HEAD = 'LATE-SESSION 1DTE TRANSITION:';
    const TRANSITION_PARAGRAPH =
      "LATE-SESSION 1DTE TRANSITION: After 2:00 PM ET (1:00 PM CT), the trader switches Periscope to show 1DTE (next-day) expiry instead of 0DTE. By this time, 0DTE gamma has collapsed to within 10-15 pts of ATM and no longer governs structural walls further out; the 1DTE profile, with time value across the full strike range, is the better read of structural support/resistance beyond 15 pts from ATM. It is not a better settlement anchor: in the last snapshot before the close (2:30 PM CT, or 2:00 PM CT on a day without one), the 1DTE prox centroid missed settlement by 10.4 pts on average against 10.2 for the 0DTE one over 125 days, so the BWB sweet spot stays on the 0DTE centroid. When afternoon Periscope images are provided, treat them as 1DTE data — the walls shown are tomorrow's expiry, not today's.";

    it('states the approved paragraph word for word, as one line', () => {
      expect(lineStartingWith(TRANSITION_HEAD)).toBe(TRANSITION_PARAGRAPH);
    });

    // lineStartingWith finds the first such line, so a second one (an old
    // paragraph left beside the new, or the paragraph pasted twice) would go
    // unseen without this count.
    it('has exactly one prompt line that starts with the transition heading', () => {
      const lines = PROMPT.split('\n').filter((l) =>
        l.startsWith(TRANSITION_HEAD),
      );

      expect(lines).toHaveLength(1);
    });

    it.each(MODES)(
      'keeps the approved paragraph in, and the old "dominant force" claim out of, the cached %s system text',
      (mode) => {
        const text = stableSystemText(mode);
        expect(text).toContain(TRANSITION_PARAGRAPH);
        expect(text).not.toContain('dominant force for settlement mechanics');
        expect(text).not.toContain('broken wing butterfly targeting');
      },
    );
  });
});

describe('analyze system prompt — Rule 9 short-strike delta floor', () => {
  // The per-call "Chain Delta Rungs" block prints `Floor: ${FLOOR_ENTRY_DELTA}Δ.
  // Never go below floor`. The cached rules must state the same floor, or
  // Claude gets two different minimums in one request.
  const floor = `${FLOOR_ENTRY_DELTA}Δ`;

  /** suggestedDelta from a mode's JSON.stringify'd calibration output. */
  function calibrationSuggestedDelta(mode: (typeof MODES)[number]): number {
    const match = /"suggestedDelta":\s*(\d+)/.exec(getCalibrationExample(mode));
    expect(match).not.toBeNull();
    return Number(match![1]);
  }

  it('pins the floor at 8Δ (owner decision 2026-10-29)', () => {
    expect(FLOOR_ENTRY_DELTA).toBe(8);
  });

  it('states the floor the Chain Delta Rungs block enforces', () => {
    const text = PROMPT.replace(/\s+/g, ' ');
    for (const line of [
      `Apply Rule 9 (${floor} premium floor`,
      `7. Rule 9 (${floor} Premium Floor)`,
      `If the widened delta still falls below the ${floor} floor, Rule 9 takes precedence`,
      `Never adjust below the ${floor} floor: if ceiling minus 2-3Δ lands under ${floor}, the FLOOR line applies.`,
      `FLOOR: ${floor} is the absolute minimum. Below ${floor},`,
      `If neither side can reach the higher of its ceiling minus 3Δ or the ${floor} floor while maintaining structural protection, recommend SIT OUT.`,
      `If the structurally correct trade cannot achieve ${floor}, recommend SIT OUT.`,
      `The ${floor} floor exists for days when extreme structural risk`,
      `${floor}+ premium (Rule 9)`,
      `must meet ${floor}+ minimum (Rule 9)`,
      `suggestedDelta must be >= ${FLOOR_ENTRY_DELTA} (Rule 9) for entry mode`,
    ]) {
      expect(text).toContain(line);
    }
  });

  it.each(MODES)('names no other delta as the Rule 9 floor (%s)', (mode) => {
    // Scoped to floor / "(Rule 9)" phrasing: the directional-long section's
    // "50Δ minimum" is a separate rule for bought options.
    const stated = [
      ...stableSystemText(mode).matchAll(
        /(\d+)Δ\+? (?:premium floor|floor|(?:premium|minimum) \(Rule 9\))/gi,
      ),
    ].map((m) => Number(m[1]));
    expect(stated.length).toBeGreaterThanOrEqual(6);
    expect(new Set(stated)).toEqual(new Set([FLOOR_ENTRY_DELTA]));
  });

  it.each(MODES)('states no other floor in any other phrasing (%s)', (mode) => {
    // Covers the floor phrasings the check above doesn't match. A plain
    // "10Δ" stays allowed: the examples cite 10Δ trades and a 10Δ ceiling.
    const text = stableSystemText(mode);
    const stated = (re: RegExp) =>
      new Set([...text.matchAll(re)].map((m) => Number(m[1])));
    const floorOnly = new Set([FLOOR_ENTRY_DELTA]);
    expect(stated(/\b(\d+)Δ\+/g)).toEqual(floorOnly);
    expect(stated(/\b(\d+)Δ is the absolute minimum/g)).toEqual(floorOnly);
    expect(stated(/suggestedDelta must be >= (\d+)\b/g)).toEqual(floorOnly);
  });

  it('shows no sub-floor suggestedDelta in the entry calibration example', () => {
    expect(calibrationSuggestedDelta('entry')).toBeGreaterThanOrEqual(
      FLOOR_ENTRY_DELTA,
    );
  });

  it('shows 0 or an at-floor suggestedDelta in the midday calibration example', () => {
    // Self-validation check 5: midday may be 0 when recommending no new entry.
    const delta = calibrationSuggestedDelta('midday');
    expect(
      delta === 0 || delta >= FLOOR_ENTRY_DELTA,
      `midday suggestedDelta ${delta}`,
    ).toBe(true);
  });

  it('keeps the "ceiling is the recommendation" guidance above the floor', () => {
    // The range the model wrongly defaults to starts at the floor and stays
    // under the 14-16Δ ceiling the line contrasts it with.
    const mistake =
      /Common mistake: Defaulting to (\d+)-(\d+)Δ when the calculator ceiling is 14-16Δ\./.exec(
        PROMPT,
      );
    expect(mistake).not.toBeNull();
    expect(Number(mistake![1])).toBe(FLOOR_ENTRY_DELTA);
    expect(Number(mistake![2])).toBeGreaterThan(FLOOR_ENTRY_DELTA);
    expect(Number(mistake![2])).toBeLessThan(14);
    expect(PROMPT).toContain(
      'On most days, the ceiling IS the recommendation.',
    );
  });

  it('shows no sub-floor suggestedDelta in the response-format example', () => {
    const example = /"suggestedDelta": (\d+),/.exec(PROMPT);
    expect(example).not.toBeNull();
    expect(Number(example![1])).toBeGreaterThanOrEqual(FLOOR_ENTRY_DELTA);
  });
});

// The re-checks of 2026-11-27 (docs/tmp/prompt-check-*-2026-11-27.md) measured
// five statements of the prompt again, and each failed or rested on data the
// live analysis does not have:
//
// - "IV Spike Alert": ~127 vs ~87 pts was one day against 28 (2026-04-02), the
//   IV monitor has had no writer since 2026-04-30, and the direction clause has
//   no backing.
// - "Options volume PCR: contrarian signal": never measured, and the live
//   context has no options-volume PCR.
// - "PCR trend (T1->T2) ... 64% UP ... 31% UP": true on 27 days, 57% vs 52% UP
//   on 175 (p = 0.65), and the live analysis never receives the trend.
// - The dark-pool line and the <ml_calibration> block: restated from the
//   146-day and 52-day data, in wording the owner approved.
//
// The system text is cached, so each old claim is asserted gone and each
// replacement is pinned word for word.

const DARK_POOL_LINE =
  "- Dark pool distance to top cluster and total premium: not yet testable at entry time. The stored full-day versions rise with the same day's range (146 days through 2026-11-25), but they include prints after entry, so that is not evidence they predict anything. The idea that a dark pool floor near price helps in deeply negative GEX has no support in the full-day data. Use dark pool levels as context only.";

const CALIBRATION_LINES = [
  'Self-calibration context (end-of-day review labels, 52 days, 2026-01-02 to 2026-04-20; no labels since):',
  '- The review graded 94% of days correct (49/52). Three losses are too few to calibrate on.',
  '- Stated confidence has not been shown to separate outcomes: HIGH 31/32 (97%) vs MODERATE 17/19 (89%), Fisher p = 0.55, Wilson 95% intervals overlap. Do not size on confidence alone: the confidence label caps size per <sizing_tiers>, but does not raise it on its own.',
  '- There is no stored repeat-yesterday correctness baseline and no real sizing backtest; do not cite one.',
];

// The owner-approved range-risk text (docs/superpowers/specs/
// 2026-11-27-analyze-prev-day-range-vix-design.md, approved 18:15 CT with the
// range bullet corrected 22:24 CT). It replaces the two-tier hierarchy, whose
// Tier 1 rested on a 39-day backtest and one outlier day. The cached system
// text carries it, so it is pinned word for word.
const HIERARCHY_LINES = [
  'Re-checked 2026-11-27. Structure-correctness labels: 52 days (2026-01-02 to 04-20), only 3 wrong. Range data: about 210 days to 2026-11-25. No signal below has been shown to predict structure correctness; the only supported effect is range risk.',
  '',
  'What the data supports:',
  "- Range risk: judge it in multiples of today's VIX-implied move (in the Previous Session section), not in fixed points; 100 pts is about 1.5× the implied move at VIX 15 but 0.8× at VIX 28. These multiples measure the session's whole high-to-low range, not how far price travels from the open toward one short strike. Over 207 sessions (2026-01-28 to 11-25) the median day's range was 0.79× its implied move; 27% reached 1.0×, 13.5% reached 1.25× (about 12% when the prior VIX close was below 19, 17% above it) and 6.8% reached 1.5×. Once VIX is known, a 100+ pt previous day and a 2+ pt VIX rise add nothing measurable; don't treat either as a flag.",
  '',
  'Context only (no demonstrated edge):',
  "- Gamma asymmetry (the % above/below ATM split in the Per-Strike Greek Profile; Rule 1's negative-gamma cliff is a separate rule): its link to structure errors rests on one wrong day of 21 (2026-03-23) and shows nothing on 41 days. Don't lower confidence on the skew alone.",
  '- GEX volume: no test supports it as a correctness predictor, and it adds nothing to OI gamma for range. A sign mismatch with OI gamma went with somewhat wider days (85 vs 74 pts, not adjusted for VIX); a mild flag only.',
  "- Flow agreement count (the ML pipeline's count of agreeing flow sources, not shown in this context): it hasn't been shown to predict correctness or direction. Don't rate confidence or size on the count.",
  '',
  'Other signals (untested or context-only):',
  DARK_POOL_LINE,
  '- Max pain: only predictive in the final 2 hours when combined with gamma wall alignment. In isolation it has near-zero predictive power.',
];

// The directional check's rule (Market Tide plus 2 of 3) is unchanged by the
// range-risk work: the owner approved dropping "7/9" from the two entry gates
// only. Its figures were rescored on 2026-12-14, moved to the 9:00 AM CT
// frame on 2026-12-15 (Rule 8, 152 days) and given the repaired ETF Tide
// scores on 2026-12-17.
const DIRECTIONAL_CHECK_LINE =
  "2. Directional flow agreement: Market Tide + at least 2 of (QQQ Net Flow, SPY ETF Tide, QQQ ETF Tide) agree on direction at MODERATE+ confidence. NOTE: For directional conviction, do NOT rely on SPX Net Flow — rescored on 152 days, it called SPX's direction after 9:00 AM CT only 45% of the time, no better than chance (Rule 8). The sources this check names have no proven edge after 9:00 either: QQQ ETF Tide (58%), Market Tide (56%) and SPY ETF Tide (56%) sit a few points above chance, but none has a 95% interval wholly above 50%; QQQ Net Flow (49%) is about at chance (Rule 8). This source set applies ONLY to directionalOpportunity — Rule 8 credit spread weighting is unchanged.";

describe('analyze system prompt — the IV Spike Alert is gone', () => {
  it('has no IV Spike Alert paragraph and none of its figures', () => {
    expect(PROMPT).not.toContain('IV Spike Alert');
    expect(PROMPT).not.toContain('127 pts');
    expect(PROMPT).not.toContain('~87 pts');
    expect(PROMPT).not.toContain('iv_spike_count');
    expect(PROMPT).not.toContain('informed flow buying protection');
  });

  it('keeps the term-structure rules before it and the skew rules after it, adjacent', () => {
    expect(PROMPT).toContain(
      'If the term structure is flat (0DTE ≈ 30D): no additional signal. Use flow and gamma for structure selection.\nIV Skew Metrics (when provided from chain data):',
    );
  });
});

describe('analyze system prompt — the signal hierarchy keeps no unmeasured PCR claim', () => {
  const hierarchy = section('ml_signal_hierarchy');

  it('has the hierarchy block', () => {
    expect(hierarchy).not.toBeNull();
  });

  it('has no options-volume PCR line and no PCR-trend line', () => {
    expect(PROMPT).not.toContain('Options volume PCR');
    expect(PROMPT).not.toContain('contrarian signal that requires');
    expect(PROMPT).not.toContain('PCR trend (T1');
    expect(PROMPT).not.toContain('64% UP settlement');
    expect(PROMPT).not.toContain('31% UP');
    expect(hierarchy).not.toMatch(/\bPCR\b/);
  });

  it('keeps the max pain line, and no longer ends on a rule that ranks tiers', () => {
    expect(hierarchy).toContain(
      '- Max pain: only predictive in the final 2 hours when combined with gamma wall alignment.',
    );
    // The tiers are gone, so "When Tier 1 signals conflict with Tier 2, trust
    // Tier 1." has nothing left to rank.
    expect(hierarchy).not.toContain('When Tier 1 signals conflict');
    expect(hierarchy).not.toContain('trust Tier 1');
  });

  it('states the dark-pool line as not yet testable at entry time, word for word', () => {
    expect(hierarchy).toContain(`${DARK_POOL_LINE}\n- Max pain:`);
    expect(PROMPT).not.toContain('early EDA (39 days)');
    expect(PROMPT).not.toContain('developing hypothesis');
  });
});

describe('analyze system prompt — the hierarchy judges range risk in multiples of the implied move', () => {
  const hierarchy = section('ml_signal_hierarchy');

  it('is the owner-approved block, word for word', () => {
    expect(hierarchy).toBe(
      `<ml_signal_hierarchy>\n${HIERARCHY_LINES.join('\n')}\n`,
    );
  });

  it('drops the tier text and the figures behind it', () => {
    for (const gone of [
      'Backtested feature importance analysis (39 trading days)',
      'TIER 1',
      'TIER 2',
      'Universal predictors',
      'Conditional predictors',
      'validated by both statistical correlation and ML model gain',
      'captured by ML through non-linear interactions',
      'the single strongest predictor',
      'bias toward the defended side',
      'After a 100+ pt range day',
      'Below 4, structure calls are unreliable',
      'trust Tier 1',
      '32%',
      '36% vs 16%',
    ]) {
      expect(hierarchy, gone).not.toContain(gone);
    }
    expect(hierarchy).not.toMatch(/\bTier\b|\bTIER\b/);
  });

  it('renames the second group, and it keeps its two bullets', () => {
    expect(hierarchy).toContain(
      'Other signals (untested or context-only):\n- Dark pool distance',
    );
    expect(hierarchy).toContain('\n- Max pain: only predictive');
  });

  it('points at the section the context carries by the name it is given there', () => {
    expect(hierarchy).toContain('(in the Previous Session section)');
  });

  // The gamma bullet describes a line of the context, so the name it gives and
  // the line it describes are taken from the formatter that prints them.
  it('names the heading the gamma split sits under, and the form the split takes, as the context prints them', () => {
    const row = (strike: number, netGamma: number) => ({
      strike,
      price: 5800,
      timestamp: '2026-03-24T15:00:00Z',
      netGamma,
      netCharm: 0,
      netDelta: 0,
      callGammaOi: 0,
      putGammaOi: 0,
      callCharmOi: 0,
      putCharmOi: 0,
      dirGamma: 0,
      dirCharm: 0,
    });
    const out = formatStrikeExposuresForClaude([row(5850, 80), row(5750, 20)])!;

    expect(out.split('\n')[0]).toContain('Per-Strike Greek Profile');
    expect(out).toMatch(/Gamma Asymmetry: \d+% above \/ \d+% below ATM/);
    expect(hierarchy).toContain(
      '(the % above/below ATM split in the Per-Strike Greek Profile;',
    );
  });

  it("keeps Rule 1's negative-gamma cliff apart from the % split, and Rule 1 itself still stands", () => {
    expect(hierarchy).toContain(
      "Rule 1's negative-gamma cliff is a separate rule)",
    );
    expect(PROMPT).toContain('RULE 1: Gamma Asymmetry Overrides Neutral Flow');
  });

  it('says the flow agreement count is the ML pipeline count, not a line of this context', () => {
    expect(hierarchy).toContain(
      "Flow agreement count (the ML pipeline's count of agreeing flow sources, not shown in this context):",
    );
    expect(hierarchy).not.toContain(
      'Flow agreement count (how many of the flow sources agree)',
    );
  });
});

describe('analyze system prompt — the two entry gates no longer ask for 7/9 flow agreement', () => {
  it('has no 7/9 anywhere', () => {
    expect(PROMPT).not.toContain('7/9');
  });

  it('keeps the BACKWARDATION bullet free of any flow-agreement sentence', () => {
    const bullet = PROMPT.slice(
      PROMPT.indexOf('- BACKWARDATION ='),
      PROMPT.indexOf('- A "Shift:" line'),
    );
    expect(bullet).toContain('reduce size by one tier');
    expect(bullet).not.toMatch(/agree/i);
    expect(PROMPT).not.toContain('Require flow agreement');
  });

  it('asks for HIGH confidence alone on the ZN flight-to-safety gate', () => {
    expect(PROMPT).toContain(
      'Require HIGH confidence to\n  enter, or SIT OUT.\n- ZN selling + ES selling',
    );
    expect(PROMPT).not.toContain('HIGH confidence + ');
  });

  it("keeps the directional check's rule, with the rescored figures", () => {
    // Not approved for change: it still asks for Market Tide plus 2 of 3.
    expect(PROMPT).toContain(DIRECTIONAL_CHECK_LINE);
  });
});

// Rule 8 as rescored on 2026-12-15 in the 9:00 frame: 152 trading days, each
// source's side the sign of NCP - NPP at 9:00 AM CT, against settlement versus
// SPX's 9:00 AM CT price. Each figure is compared with chance (about 50%), as
// every source called up on about half of the days it was scored on. The two
// ETF Tides were rescored on 2026-12-17 after their stored history was
// repaired: both are now scored on all 152 days, and QQQ ETF Tide's interval
// has a lower bound just under 50%, so it is printed 50–65% with a clause.
const RULE8_HEADING = 'RULE 8: Flow Signal Weighting (Data-Informed)';
const RULE8_FRAME =
  'Directional accuracy, rescored in December 2026 on 152 trading days (February–December 2026): each source\'s side at 9:00 AM CT, set by net call premium minus net put premium, against whether SPX settled above or below its 9:00 AM CT price, the part of the day a trade entered at 9:00 can still capture. Each source called "up" on about half of the days it was scored on, so a source with no information would have scored about 50%; compare each figure with that. On this test no source\'s 95% interval sits wholly above or below 50%: none has shown a directional edge after 9:00, and none reliably points the wrong way. The figures cover all VIX levels together; none is split by VIX.';
const RULE8_SOURCE_LINES = [
  '- Market Tide: 56% (95% interval 48–64%) — about 6 points above chance, within what luck can produce',
  '- QQQ Net Flow: 49% (42–57%) — about at chance',
  '- SPY Net Flow: 51% (43–59%) — about at chance; do not use for direction',
  "- QQQ ETF Tide: 58% (50–65%) — the best record of the seven, about 8 points above chance; its interval just touches 50%, so luck can't be ruled out",
  '- SPY ETF Tide: 56% (48–64%) — about 6 points above chance, within what luck can produce',
  '- 0DTE Index: 42% (29–58%), scored on only 40 of the 152 days — too few days to judge; do not use for direction',
  '- SPX Net Flow: 45% (38–53%) — about 5 points below chance, within what luck can produce: no directional signal either way',
];
// E5b: the open-frame figures survive as one sentence, with the reason the
// prompt tells the model to use the 9:00 figures above them.
const RULE8_OPEN_FRAME_LINE =
  "Scored instead against SPX's 8:30 AM CT open, Market Tide's and SPX Net Flow's calls sit further from 50% (61% and 41%, on the same days), because the 8:30–9:00 move, which the 9:00 flow already reflects, counts toward that score. That move is over before a 9:00 entry, so use the 9:00 figures above.";
const RULE8_WEIGHTING_HIERARCHY =
  'Weighting hierarchy for structure selection:';
// E2b: the bullet that gave the reason for the "anti-signal" label now gives a
// likely reason for the missing signal.
const SPX_INSTITUTIONAL_LINE =
  '- SPX options are heavily institutional (tax advantages, cash-settled, European-style). This is likely why SPX flow gives no directional signal — institutional hedging flow dominates.';
// E9: the ETF Tide section gives the two repaired figures in place of "can't be
// judged yet".
const ETF_TIDE_SCORED_SENTENCE =
  "Scored on all 152 days, SPY ETF Tide called SPX's direction after 9:00 AM CT 56% of the time and QQQ ETF Tide 58%: a few points above chance, within what luck can produce (Rule 8).";

describe('analyze system prompt — the flow accuracy figures are the December rescore', () => {
  const lines = PROMPT.split('\n');

  // The April NCP-alone figures and the claims the 2026-12-14 rescore retired.
  it.each([
    '31%',
    '47%',
    // Bare "59%" and "61%" are not banned: 59% is the top of SPY Net Flow's
    // interval (43–59%) and 61% is the open-frame Market Tide figure (E5b), so
    // only the April phrasings stay out.
    '59% accurate',
    '61% accurate',
    '59% directional accuracy',
    'right ~61%',
    '36 labeled',
    '36 sessions',
    'highest directional accuracy',
    'consistently reliable',
    'almost always right',
    'almost always more reliable',
    'strongest pair',
    'ML-validated',
  ])('has no pre-rescore claim "%s"', (stale) => {
    expect(PROMPT).not.toContain(stale);
  });

  // Wording this rescore itself dropped: spec revs 3 and 4 compared each figure
  // with the 56% score of always calling up, and Rule 8 called that 56% a
  // yardstick, not a lean. The comparison is with chance now.
  it.each(['always calling up', 'settled up on 56%', 'yardstick'])(
    'does not bring back the 56% always-up bar: "%s"',
    (retired) => {
      expect(PROMPT).not.toContain(retired);
    },
  );

  // The 156-day claims scored against the 8:30 open, which the 9:00 frame
  // retired. The open-frame Market Tide 61% and SPX Net Flow 41% live on in one
  // sentence (E5b), so no bare figure is banned here.
  it.each([
    '156 trading days',
    '156 days',
    '40% accuracy',
    '40% of the time',
    '62% vs 40%',
    'more than 10 points above chance',
    'wrong on direction more often than right',
    'below even a coin flip',
    'the only source whose interval sits wholly above 50%',
  ])('has no open-frame claim "%s"', (retired) => {
    expect(PROMPT).not.toContain(retired);
  });

  // The ETF tide history repair (done 2026-12-17) refilled the stored days that
  // Phase 3 had scored as zeros, so both ETF Tides are scored on all 152 days.
  // The 41-day figures and every "can't be judged" or "best record" claim that
  // rested on them are retired. The 0DTE Index keeps its own "too few days to
  // judge" on 40 days.
  it.each([
    '41 of the 152 days',
    '41 of 152 days',
    'scored on only 41 days',
    '59% (43–72%)',
    '61% (46–74%)',
    "can't be judged yet",
    'the best record of the sources scored on all 152 days',
    'the best directional record of the sources scored on all 152 days',
  ])('has no 41-day ETF Tide claim "%s"', (retired) => {
    expect(PROMPT).not.toContain(retired);
  });

  // Each rescored ETF Tide figure is stated once, where Rule 8 and the ETF Tide
  // section say it, so a later edit cannot leave an old copy beside a new one.
  it.each([
    ...RULE8_SOURCE_LINES,
    ETF_TIDE_SCORED_SENTENCE,
    DIRECTIONAL_CHECK_LINE,
  ])('states the rescored text once: %s', (text) => {
    expect(PROMPT.split(text)).toHaveLength(2);
  });

  // The owner dropped the "anti-signal" wording everywhere on 2026-12-15: on
  // the 9:00 frame no source's interval sits wholly below 50%.
  it('never calls a source an anti-signal, in any case', () => {
    expect(PROMPT).not.toMatch(/anti-signal/i);
  });

  it('opens Rule 8 with the rescore frame, on its own line', () => {
    expect(lines).toContain(RULE8_FRAME);
  });

  it.each(RULE8_SOURCE_LINES)('lists %s', (line) => {
    expect(lines).toContain(line);
  });

  it('gives the open-frame figures their own line, with the reason to use the 9:00 figures', () => {
    expect(lines).toContain(RULE8_OPEN_FRAME_LINE);
  });

  it('keeps the frame, the seven source lines and the open-frame line between the Rule 8 heading and the weighting hierarchy', () => {
    expect(PROMPT).toContain(
      [
        RULE8_HEADING,
        RULE8_FRAME,
        ...RULE8_SOURCE_LINES,
        RULE8_OPEN_FRAME_LINE,
        RULE8_WEIGHTING_HIERARCHY,
      ].join('\n'),
    );
  });

  it('keeps the weights, in the opening line and in the five weighting items', () => {
    expect(PROMPT).toContain(
      'Apply Rule 8 weighting (Market Tide 30%, QQQ Net Flow 25%, ETF Tide 20%, SPY 15%, SPX 10%).',
    );
    expect(lines).toContain('1. Market Tide (30%) — broad market context');
    expect(lines).toContain('2. QQQ Net Flow (25%)');
    expect(lines).toContain(
      '3. SPY/QQQ ETF Tide (20%) — hedging-filtered signal, supplements primary flow',
    );
    expect(lines).toContain(
      '4. SPY Net Flow (15%) — confirms/contradicts primary signals',
    );
    expect(lines).toContain(
      '5. SPX Net Flow (10%) — no better than chance for direction at VIX < 25. Do not let SPX Net Flow override a consensus from Market Tide + QQQ + ETF Tide.',
    );
  });

  it('keeps the instructions the rescore does not change', () => {
    expect(PROMPT).toContain(
      'When Market Tide and QQQ Net Flow agree: HIGH confidence in the flow direction.',
    );
    expect(PROMPT).toContain(
      'Increase SPX weight to 35% and reduce Market Tide to 25% when VIX > 25.',
    );
    expect(PROMPT).toContain(
      'ETF Tide data is part of the primary flow hierarchy (Rule 8, 20% weight).',
    );
  });

  it.each([
    [
      'the SPX Net Flow section',
      "IMPORTANT — SPX Net Flow directional accuracy: Rescored on 152 trading days (see Rule 8), SPX Net Flow called SPX's direction from 9:00 AM CT to settlement 45% of the time (95% interval 38–53%): no better than a coin flip, so it gives no directional signal. A likely reason: SPX options are heavily institutional — large block trades often represent dealer hedging or institutional positioning rather than a directional bet.",
    ],
    [
      'the Market Tide against SPX comparison',
      '- Market Tide has the better directional record (56% vs 45% after 9:00 AM CT; see Rule 8). Trust Market Tide over SPX in the default regime (VIX < 25).',
    ],
    ['the SPX against SPY comparison, SPX side', SPX_INSTITUTIONAL_LINE],
    [
      'the SPX against SPY comparison, SPY side',
      '- SPY options are a mix of retail and institutional. SPY flow scored 51% for direction after 9:00 AM CT, about at chance (Rule 8).',
    ],
    [
      'the delta flow section',
      '- SPX Net Flow is no better than chance for direction at VIX < 25 (45% after 9:00 AM CT across all VIX levels; see Rule 8). Delta flow is a different measure: it tracks exposure creation rather than premium direction, so use it as a normal confirmation layer regardless of VIX regime.',
    ],
    [
      'Rule 10, first paragraph',
      'SPX Net Flow is no better than chance for settlement direction at VIX < 25 (45% after 9:00 AM CT across 152 days at all VIX levels; see Rule 8).',
    ],
    [
      'Rule 10, consensus bullet',
      "- Do not let the positive SPX NCP prevent a directional CCS recommendation when Market Tide + QQQ + ETF Tide agree on direction. SPX Net Flow called SPX's direction after 9:00 AM CT only 45% of the time, no better than chance (Rule 8).",
    ],
    [
      'Rule 10, two-signal partial divergence',
      'SPX is already weighted at 10% and is no better than chance for direction (45%; Rule 8) — even partial disagreement from the other sources should override it. Flag as MODERATE confidence and note which sources are confirming.',
    ],
    [
      'the ETF Tide divergence section',
      `(Rule 8, 20% weight). ${ETF_TIDE_SCORED_SENTENCE} Use them as a core signal alongside Market Tide and QQQ Net Flow, not just a tiebreaker.`,
    ],
    [
      'the directionalOpportunity recommendation format',
      '- Direction (LONG CALL vs LONG PUT) based on the criterion 2 flow sources + gamma acceleration',
    ],
    [
      'the directionalOpportunity review-mode note',
      '[which sources confirmed, which negative gamma zone provided acceleration]',
    ],
    [
      'the output schema example',
      '"entryTiming": "Now — Market Tide, QQQ Net Flow and SPY ETF Tide aligned for 2+ hours with no reversal signals",',
    ],
  ])(
    'states the rescored figure or the named source set in %s',
    (_where, text) => {
      expect(PROMPT).toContain(text);
    },
  );

  it('gives the reason SPX flow carries no signal as a whole line, with no "WHY" label', () => {
    expect(lines).toContain(SPX_INSTITUTIONAL_LINE);
    expect(PROMPT).not.toContain('This is WHY SPX');
  });
});

describe('analyze system prompt — the calibration block states what the 52 labeled days support', () => {
  it('extends the do-not-size line with the sizing_tiers clause, on that line', () => {
    const block = section('ml_calibration')!;
    const line = block
      .split('\n')
      .find((l) => l.includes('Do not size on confidence alone'));

    expect(line).toMatch(
      /Wilson 95% intervals overlap\. Do not size on confidence alone: the confidence label caps size per <sizing_tiers>, but does not raise it on its own\.$/,
    );
    // One line, not a new bullet: the block is still a header and 3 bullets.
    expect(block.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(3);
  });

  it('does not use the 18:15 wording that contradicted four sizing rules', () => {
    expect(PROMPT).not.toContain('Sizing follows <sizing_tiers>');
    expect(PROMPT).not.toContain('also requires the primary signals to agree');
    expect(PROMPT).not.toContain("by itself doesn't change size");
  });

  it('is the four owner-approved lines and nothing else', () => {
    expect(section('ml_calibration')).toBe(
      `<ml_calibration>\n${CALIBRATION_LINES.join('\n')}\n`,
    );
  });

  it('keeps none of the figures the re-check could not reproduce', () => {
    expect(PROMPT).not.toContain('75% accuracy');
    expect(PROMPT).not.toContain('HIGH confidence calls are 96% accurate');
    expect(PROMPT).not.toContain('$2,600');
    expect(PROMPT).not.toContain('walk-forward ML validation');
  });

  it('no longer points at an "ML Calibration Update" section the context does not carry', () => {
    expect(PROMPT).not.toContain('ML Calibration Update');
    expect(PROMPT).not.toContain('ML Calibration update');
    expect(PROMPT).not.toContain('use updated percentages');
  });

  // Case-sensitive on purpose: the tag is the lowercase <ml_calibration>, and
  // "Self-calibration context" opens the block, so neither can match this.
  it('does not list "ML Calibration" among the structured API sources', () => {
    expect(PROMPT).not.toContain('ML Calibration');
    expect(PROMPT).toContain('Market Internals, GEX Landscape Bias)');
  });

  it('points the SpotGamma sizing overlay at <sizing_tiers>, not at an ML calibration system', () => {
    // Rule 8 is flow weighting, not sizing, so the old "tiers from Rule 8 and
    // the ML calibration system" named two things that do not hold the tiers.
    expect(SPOTGAMMA_MECHANICS_CONTEXT).not.toMatch(/ML calibration/i);
    expect(SPOTGAMMA_MECHANICS_CONTEXT).toContain(
      'Apply this as a modifier to the confidence-based sizing tiers in\n<sizing_tiers>:',
    );
    // The tag it names exists, as a pair, in the system prompt.
    expect(PROMPT).toContain('<sizing_tiers>\n');
    expect(PROMPT).toContain('</sizing_tiers>');
  });
});

// The owner-approved pin-risk validation text, restated from the pin_analysis
// run of 2026-12-25 (144 trading days with a 2:30 PM CT per-strike gamma
// snapshot, through 2026-12-23). The owner approved this exact wording at about
// 16:30 CT on 2026-12-25. It replaces five lines taken from a 16-day run (94%
// within ±10 pts, "the best single anchor", a 40% switch that "improves
// accuracy"), none of which the 144-day run reproduced. The system text is
// cached, so it is pinned word for word.
const PIN_RISK_VALIDATION_LINES = [
  'Pin Risk validation (pin_analysis run of 2026-12-25; 144 trading days with a 2:30 PM CT per-strike gamma snapshot, through 2026-12-23):',
  '- The proximity-weighted gamma centroid (weight = |gamma| / distance_from_price²) hugs the current price by construction: at 2:30 PM CT it sat a median 0.2 pts from SPX (within 0.7 pts on 90% of 125 days).',
  '- At 2:30 PM CT it landed within ±10 pts of settlement on 63% of days (91 of 144), avg miss 10.1 pts, median 7.3. The SPX price at the same moment did as well: 62% (89 of 144), avg 10.2. A paired test found no difference (Wilcoxon p = 0.13). The centroid is no better a BWB center than the current price; the data favors neither.',
  '- Earlier readings miss by more. At 11:00 AM CT: avg 25.7 pts, median 16.3, within ±10 on 30% of days and ±20 on 57% (145 days). At 1:00 PM CT: avg 15.7, within ±10 on 45%. A BWB centered on a morning gamma reading should expect a miss near 15-25 pts, so size the sweet spot for that, not for 5-10 pts. Nothing before 11:00 AM CT was measured, and no test compares the morning centroid with the morning price.',
  '- Switching to the 1DTE centroid when 0DTE top-3 gamma concentration is below 40% fired on 29 of 125 days (23%) and did not improve accuracy: 10.3 pts avg vs 10.2 for always-0DTE and 10.4 for always-1DTE. No concentration threshold from 40% to 85% beat always-0DTE.',
  '- The 0DTE and 1DTE centroids agreed within 10 pts on all 125 days with both, so that agreement (the HIGH tier) does not separate good days from bad ones.',
];

describe('analyze system prompt — the pin-risk validation states the 2026-12-25 pin_analysis run', () => {
  it('ends <pin_risk> with the six owner-approved lines, in order', () => {
    // The block's last six lines, so each line is inside <pin_risk>, whole and
    // in the order approved, with nothing after it.
    const tail = section('pin_risk')!
      .trimEnd()
      .split('\n')
      .slice(-PIN_RISK_VALIDATION_LINES.length);

    expect(tail).toEqual(PIN_RISK_VALIDATION_LINES);
  });

  it('keeps none of the 16-day figures the 144-day run did not reproduce', () => {
    const block = section('pin_risk')!;

    // "94% of days" is checked inside <pin_risk> only: <ml_calibration> says
    // "The review graded 94% of days correct (49/52)", an unrelated figure.
    expect(block).not.toContain('94% of days');
    expect(PROMPT).not.toContain('best single anchor');
    // No digit or dot before it, so "15.9 pts" and "25.9 pts" are not matches.
    expect(PROMPT).not.toMatch(/(?<![\d.])5\.9 pts/);
    expect(PROMPT).not.toContain('Pin Risk ML Validation (16 days');
    expect(PROMPT).not.toContain('100% within ±10 pts');
  });
});

describe('analyze system prompt — the UW deltas rules say what window each signal covers', () => {
  // The GEX, whale flow and ETF tide windows start at the cash open (08:30 CT)
  // in every season, and dark pool velocity compares the last 5 minutes with
  // the hour before.
  const rules = oneLine(section('uw_deltas_rules')!);

  it('says the levels changed during the session, and what each window runs from', () => {
    expect(rules).toContain(
      'how those levels CHANGED during the session: dark pool velocity compares the last 5 minutes with the hour before, and the GEX, whale flow and ETF tide figures run from the 08:30 CT cash open.',
    );
  });

  it('anchors the GEX delta on the cash open, not on a UTC clock time', () => {
    expect(rules).toContain('anchored on the cash open (08:30 CT / 09:30 ET).');
  });

  it('counts the whale flow alerts since the open, not all of today', () => {
    expect(rules).toContain(
      'across all SPXW 0-1 DTE flow alerts since the 08:30 CT open',
    );
  });

  it('takes the ETF tide delta from the first reading since the open, not the earliest of today, and names both sides of the put sign', () => {
    expect(rules).toContain(
      'Delta = latest (ncp-npp) minus the first reading since the 08:30 CT open; put buying (NPP rising) counts as bearish, put selling as bullish.',
    );
    expect(rules).not.toContain('(ncp+npp)');
  });

  it.each(MODES)(
    'no longer carries the fixed UTC anchor or the old 5-60 minute window anywhere in the stable system text (%s)',
    (mode) => {
      // The whole cached block: the rules, the market and SpotGamma
      // mechanics, and the mode's calibration example.
      const stable = oneLine(stableSystemText(mode));
      expect(stable).not.toContain('13:30 UTC');
      expect(stable).not.toContain('over the last 5-60 minutes');
    },
  );
});

describe('analyze system prompt — the NOPE chop rule reads the last 15 rows', () => {
  // The NOPE block holds up to an hour of 1-minute rows (less in the first hour
  // after the open, when UW has served none yet) and prints one "Sign flips"
  // total over all of them, so the 15-minute rule can't be read off that total.
  const nope = oneLine(section('spy_nope')!);

  it('keeps the chop rule on the last 15 rows (15 minutes)', () => {
    expect(nope).toContain(
      '3+ flips in the last 15 rows (15 minutes) indicate choppy, indecisive flow — reduce directional conviction.',
    );
  });

  it('says the printed Sign flips total covers every row it prints, up to the last hour', () => {
    expect(nope).toContain(
      'The "Sign flips" total the block prints covers every row it prints (up to the last hour), not only those 15 rows.',
    );
    // Not "the whole hour": in the first hour after the open the block holds
    // fewer rows than that.
    expect(nope).not.toContain('covers the whole hour');
  });

  it('no longer states the rule as a 15-min window', () => {
    expect(nope).not.toContain('3+ flips in a 15-min window');
  });
});

describe('analyze system prompt — the Net GEX Heatmap is refreshed every 5 minutes', () => {
  // strike_exposures snapshots are stamped to 5-minute buckets.
  const heatmap = oneLine(section('net_gex_heatmap')!);

  it('says the heatmap is refreshed every 5 minutes', () => {
    expect(heatmap).toContain(
      'the same data shown in the UW Net GEX Heatmap UI, refreshed every 5 minutes.',
    );
  });

  it('no longer says it is updated every minute', () => {
    expect(heatmap).not.toContain('updated every minute');
  });
});

describe('analyze system prompt — the cross-asset rules name the composite and its legs', () => {
  const rules = oneLine(section('cross_asset_regime_rules')!);
  // Everything before the regime list: the sentence the legs are named in.
  const intro = rules.slice(0, rules.indexOf('Regime classifications:'));

  it('names the composite and the four legs it is computed from, on 5-min returns', () => {
    expect(intro).toContain(
      'reports a composite risk read, (ES+NQ)/(ZN-GC), computed from the 5-min returns of ES, NQ, ZN and GC.',
    );
  });

  it('writes the composite as the block prints it', async () => {
    const { formatCrossAssetRegimeForClaude } =
      await import('../_lib/cross-asset-regime.js');
    const printed = formatCrossAssetRegimeForClaude({
      regime: 'MIXED',
      composite: 1,
      esNqDiverging: false,
      clSpike: false,
      components: { es: 0, nq: 0, zn: 0, rty: 0, cl: 0, gc: 0 },
      computedAt: '2026-12-09T15:00:00.000Z',
    });

    expect(printed).toContain('Risk composite (ES+NQ)/(ZN-GC):');
    expect(intro).toContain('(ES+NQ)/(ZN-GC)');
  });

  it('says RTY is shown for context', () => {
    expect(intro).toContain("RTY's return is shown for context.");
  });

  it('says CL 30-min move drives the MACRO-STRESS override, and does not call CL context', () => {
    expect(intro).toContain(
      "CL's 30-min move drives the MACRO-STRESS override described below.",
    );
    expect(intro).not.toMatch(/\bCL\b[^.]*\bcontext\b/);
    // The override the sentence points at is still described below.
    expect(rules).toContain('MACRO-STRESS: CL 30-min move > 2%.');
  });

  it('no longer lists all six symbols as the composite inputs', () => {
    expect(rules).not.toContain(
      'computed from 5-min returns on ES, NQ, ZN, RTY, CL, GC',
    );
  });
});

describe('analyze system prompt — the VIX/SPX divergence rules describe the two VIX reads', () => {
  const rules = oneLine(section('vix_divergence_rules')!);

  // The newer read looks back 10 minutes from the analysis, and the older read
  // is taken 5 minutes earlier and looks back 10 more, so its snapshot can be
  // 15 minutes old by the time of the analysis.
  it('says the VIX leg is two calculator snapshots, the newer up to 10 minutes old and the older up to 15, and the block prints the gap', () => {
    expect(rules).toContain(
      'reports a VIX return and a 5-minute SPX return and flags "informed positioning"',
    );
    expect(rules).toContain(
      'The VIX leg is two calculator snapshots, the newer up to 10 minutes old and the older up to 15, and the block prints how many minutes apart they are.',
    );
    expect(rules).not.toContain('each up to 10 minutes old');
  });

  it('keeps the thresholds, with the VIX leg no longer a 5-min return', () => {
    expect(rules).toContain(
      'Trigger definition: |VIX return| > 3% AND |SPX 5-min return| < 0.1%.',
    );
  });

  it('no longer calls the VIX leg a 5-minute return', () => {
    expect(rules).not.toContain('reports 5-minute returns for VIX and SPX');
    expect(rules).not.toContain('|VIX 5-min return|');
  });

  it('says what the signal does: two point reads, no persistence test (Q4 a)', () => {
    expect(rules).toContain(
      'The signal compares two point reads, with no persistence test: each VIX read is a calculator snapshot (the newer up to 10 minutes old, the older up to 15), so one jump in a snapshot can trigger it.',
    );
    expect(rules).not.toContain('sustained');
    expect(rules).not.toContain('The signal only fires on');
    expect(rules).not.toContain('a calculator snapshot up to 10 minutes old');
  });

  // A one-minute VIX jump that lands in a snapshot can trigger the signal, so
  // the bullet can't also say single-minute spikes are not what it captures.
  // What it never reads is UW's interpolated IV, a different series.
  it('rules out UW interpolated-IV jitter only, not single-minute spikes', () => {
    expect(rules).toContain(
      'UW interpolated-IV jitter is NOT what this captures — that belongs to the IV-spike alert system, which is separate.',
    );
    expect(rules).not.toContain('Single-minute spikes');
  });

  it('leaves the weight as it was', () => {
    expect(rules).toContain(
      'STRONG when TRIGGERED — combine with the primary flow consensus. If flow agrees with the divergence direction, conviction is HIGH.',
    );
  });
});

describe('analyze system prompt — backtest mode names the missing candle block', () => {
  // Backtests get no SPX candle block; the pre-check's get_spx_candles tool can
  // still fetch candles, so "no candles" would be wrong.
  const prompt = oneLine(PROMPT);

  it('says backtest mode has no intraday SPX candle block', () => {
    expect(prompt).toContain(
      'Historical data may have gaps (e.g., no intraday VIX1D, no intraday SPX candle block).',
    );
  });

  it('no longer claims a 60-day Schwab candle limit', () => {
    expect(prompt).not.toContain('no Schwab candles beyond 60 days');
  });
});

describe('analyze system prompt — the SPX candle block says what it prints and which window each line reads', () => {
  // formatSPXCandlesForClaude prints 1-minute bars, the whole session in its
  // table (Q1 a). Its summary lines cover different windows: only some of them
  // the whole session. Each rule below names the window the block really reads.
  const block = oneLine(section('spx_candles')!);

  it('P4: describes 1-minute bars, the SPY caveats and the window each line reads', () => {
    expect(block).toContain(
      "SPX Intraday Candles provide 1-minute SPX bars for today's session, mostly Schwab's own index bars. Any bar may be an SPY-based estimate (the block doesn't mark which), and the Vol column is SPY volume, so the VWAP is weighted by SPY volume. Only these summary lines cover the whole session: session OHLC and range, the gap, the share of the straddle cone consumed, VWAP, and the wide-range bar count and average. The HIGHER LOWS / LOWER HIGHS line reads the last 15 candles (14 candle-to-candle steps), and the RANGE COMPRESSION line compares the session's first 15 candles with the last 15. The table lists every 1-minute bar of the session so far; a minute with no bar has no row. This is provided as structured API data — not a screenshot.",
    );
    // The two whole-session lines the first wording left out: Session Range and
    // "Range consumed: X% of cone" are both printed over the full session.
    expect(block).not.toContain(
      'session OHLC, the gap, VWAP, and the wide-range bar count and average',
    );
  });

  it('P5: says a wide-range bar is more than 2x the session average and more than 5 pts', () => {
    expect(block).toContain(
      "- Wide-range bars (more than 2x the session's average range and more than 5 pts) signal elevated volatility at that timestamp",
    );
  });

  it('P6 (Q1 a): reads the last hour of the full-session table as about the last 60 rows', () => {
    expect(block).toContain(
      '- Use the last hour of the table (about the last 60 rows) to assess the most recent price action rhythm — are candles getting smaller (consolidation) or larger (acceleration)?',
    );
  });

  it('P7 (Q2): ties the CCS tightening rule to the printed HIGHER LOWS line', () => {
    expect(block).toContain(
      '- If the block prints a HIGHER LOWS pattern (the last 15 one-minute candles) while you hold CCS, tighten your time-based exit — the price structure is fighting your thesis even if flow agrees.',
    );
  });

  it('P8 (Q11 a): ties the breakout rule to the printed RANGE COMPRESSION line and says how often it fires', () => {
    expect(block).toContain(
      "- If the block prints RANGE COMPRESSION (the last 15 one-minute bars averaging under half the range of the session's first 15), prepare for a breakout — set stops at the straddle cone boundary on both sides. That line fires on about 3 afternoons in 4 (measured over 84 sessions, 2026-08-11 to 2026-12-08), so on its own it is weak evidence.",
    );
  });

  it('names the two pattern lines by the labels the block prints', async () => {
    const { formatSPXCandlesForClaude } =
      await import('../_lib/spx-candles.js');
    const candle = (i: number, range: number, low: number) => ({
      open: low + range / 2,
      high: low + range,
      low,
      close: low + range / 2,
      volume: 1_000,
      datetime: Date.UTC(2026, 11, 9, 14, 30 + i),
    });
    // 15 wide candles, then 15 narrow ones with rising lows.
    const session = [
      ...Array.from({ length: 15 }, (_, i) => candle(i, 20, 5700)),
      ...Array.from({ length: 15 }, (_, i) => candle(15 + i, 2, 5700 + i)),
    ];

    const printed = formatSPXCandlesForClaude(session, null)!;

    expect(printed).toContain('Pattern: HIGHER LOWS (');
    expect(printed).toContain('Pattern: RANGE COMPRESSION —');
    expect(block).toContain('If the block prints a HIGHER LOWS pattern');
    expect(block).toContain('If the block prints RANGE COMPRESSION');
  });

  it('no longer carries the stale 5-minute, 12-candle, 4-candle and early/late wording', () => {
    const prompt = oneLine(PROMPT);
    expect(prompt).not.toContain('real 5-minute OHLCV');
    expect(prompt).not.toContain('(>2x average range)');
    expect(prompt).not.toContain('Use the last 12 candles');
    expect(prompt).not.toContain('higher lows for 4+ candles');
    expect(prompt).not.toContain('late candles <50% of early candle range');
  });
});
