// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

/**
 * Guards App.tsx's half of the GEXBot level ladder (phases 3a and 4c). The
 * ladder's five App-supplied inputs each compile with the wrong value, and
 * GexbotSection.test.tsx and LevelLadder.test.tsx pass them by prop, so only
 * this test pins what App hands <GexbotSection />:
 *
 *   - `isOwner` is the open positions' gate with `marketOpen`. The section's
 *     `marketOpen` is true for a guest too, so without it a guest's ladder
 *     calls the owner-only positions endpoint every minute, is refused, and
 *     shows "Open positions unavailable" to someone with no positions.
 *   - `spxSpot` is the ladder's primary spot, the Schwab SPX quote. Drop it and
 *     the ladder silently runs on GEXBot's own spot (its header says so, but
 *     nothing else would notice).
 *   - `allDeltas` must be null in backtest mode. The calculator then describes
 *     a past moment (a scrubbed entry time, yesterday's date) while the levels
 *     and the expected move are live, so without the gate the ladder prints
 *     CLEAR and odds for strikes from a past spot against today's levels.
 *   - `quotesFetchedAt` is the age the ladder's stale-quote rule reads. Drop it
 *     and the quote never goes stale: a lapsed login keeps freezing the ladder
 *     on its last Schwab price instead of falling back to GEXBot's spot.
 *   - `session` is the other half of that rule: a quote's age only counts in
 *     a session where quotes are still polled.
 *
 * This file reads the source, the way App.live-spx-wiring.test.ts does, so the
 * wiring stays visible without the three dozen module mocks a mounted <App />
 * needs. The backtest flag's own definition is pinned in
 * App.date-clock-wiring.test.ts.
 */
const appSource = readFileSync(path.resolve(__dirname, '../App.tsx'), 'utf-8');

/** App.tsx without comments, so a comment that names a prop doesn't count. */
const appCode = appSource
  .replaceAll(/\/\*[\s\S]*?\*\//g, '')
  .replaceAll(/(^|[^:])\/\/.*$/gm, '$1');

/** The props of the one `<GexbotSection ... />` element, up to its `/>`. */
function gexbotSectionProps(): string {
  expect(appCode.match(/<GexbotSection\b/g)).toHaveLength(1);
  const match = /<GexbotSection\b([\s\S]*?)\/>/.exec(appCode);
  if (!match)
    throw new Error('Could not locate <GexbotSection ... /> in App.tsx');
  return match[1]!;
}

/**
 * The dependency names of the `panelMap` memo, which builds the section's
 * element: the array after the panels' `new Map([...])`, past the section.
 */
function panelMapDeps(): string[] {
  const match = /<GexbotSection\b[\s\S]*?\]\),\s*\[([\s\S]*?)\],?\s*\);/.exec(
    appCode,
  );
  if (!match) throw new Error('Could not locate the panelMap dependencies');
  return match[1]!.split(',').map((name) => name.trim());
}

// Each pattern allows any whitespace between tokens: prettier breaks a prop
// onto its own lines, and then the ternary or `??` across them, as soon as the
// expression grows past 80 columns.
describe('App GEXBot level ladder wiring', () => {
  it('hands the section the strict owner flag, which gates the open positions', () => {
    expect(gexbotSectionProps()).toMatch(/\bisOwner=\{\s*isOwner\s*\}/);
  });

  it('rebuilds the panels when the owner flag changes', () => {
    // The panels sit in a memo: a stale `isOwner` would keep the owner's open
    // positions on screen (and the endpoint polled) after a switch to a guest.
    // react-hooks/exhaustive-deps only warns, so the gate would not stop it.
    expect(panelMapDeps()).toContain('isOwner');
  });

  it("hands the section the live SPX quote's price as its primary spot", () => {
    expect(gexbotSectionProps()).toMatch(
      /\bspxSpot=\{\s*market\.data\.quotes\?\.spx\?\.price\s*\?\?\s*null\s*\}/,
    );
  });

  it('hands the section no calculator rows in backtest mode', () => {
    expect(gexbotSectionProps()).toMatch(
      /\ballDeltas=\{\s*backtestMode\s*\?\s*null\s*:\s*\(\s*results\?\.allDeltas\s*\?\?\s*null\s*\)\s*\}/,
    );
  });

  it("hands the section the quotes' last successful fetch time, which ages the quote", () => {
    expect(gexbotSectionProps()).toMatch(
      /\bquotesFetchedAt=\{\s*market\.quotesFetchedAt\s*\}/,
    );
  });

  it('hands the section the current equity session', () => {
    expect(gexbotSectionProps()).toMatch(/\bsession=\{\s*market\.session\s*\}/);
  });
});
