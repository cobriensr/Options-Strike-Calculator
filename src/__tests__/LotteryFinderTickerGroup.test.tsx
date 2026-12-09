/**
 * LotteryFinderTickerGroup unit tests — header/body rendering, expand
 * gate, click-to-toggle. Stubs LotteryRow so the contract-tape /
 * net-flow hook trio isn't pulled in.
 */

import { describe, it, expect, vi } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import type {
  ExitPolicy,
  LotteryFire,
} from '../components/LotteryFinder/types';
import { LotteryFinderTickerGroup } from '../components/LotteryFinder/LotteryFinderTickerGroup';
import { computeRollupAggregates } from '../utils/ticker-rollup-aggregates';
import {
  genericElementsWithAriaLabel,
  srHintText,
  titledElementsNeedingHint,
} from './helpers/aria';

// The real roll-up, wrapped in a spy so a test can read the rows it was given.
vi.mock('../utils/ticker-rollup-aggregates', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/ticker-rollup-aggregates')>();
  return {
    ...actual,
    computeRollupAggregates: vi.fn(actual.computeRollupAggregates),
  };
});

vi.mock('../components/LotteryFinder/LotteryRow', () => ({
  LotteryRow: ({ fire }: { fire: LotteryFire }) => (
    <div
      data-testid={`lottery-row-${fire.optionChainId}`}
      data-ticker={fire.underlyingSymbol}
    >
      {fire.underlyingSymbol} {fire.strike}
    </div>
  ),
}));

function makeFire(overrides: Partial<LotteryFire> = {}): LotteryFire {
  return {
    id: 1,
    date: '2026-05-14',
    triggerTimeCt: '2026-05-14T19:30:00Z',
    entryTimeCt: '2026-05-14T19:31:00Z',
    optionChainId: 'TSLA260514C00250000',
    underlyingSymbol: 'TSLA',
    optionType: 'C',
    strike: 250,
    expiry: '2026-05-14',
    dte: 0,
    score: 18,
    scoreTier: 'tier1',
    directionGated: false,
    forecastHighPeakPct: '60-100%',
    avgHoldMinutes: 120,
    tickerStats: null,
    fireCount: 1,
    firstFireTimeCt: '2026-05-14T19:30:00Z',
    trigger: {
      volToOiWindow: 1.5,
      volToOiCum: 2.2,
      iv: 0.35,
      delta: 0.25,
      askPct: 0.7,
      windowSize: 5,
      windowPrints: 50,
    },
    entry: {
      price: 0.85,
      openInterest: 5000,
      spotAtFirst: 248.5,
      spotAtTrigger: 248.5,
      alertSeq: 7,
      minutesSincePrevFire: 30,
    },
    tags: {
      flowQuad: 'call_ask',
      tod: 'PM',
      mode: 'A_intraday_0DTE',
      reload: false,
      cheapCallPm: true,
      burstRatioVsPrev: null,
      entryDropPctVsPrev: null,
    },
    macro: {
      mktTideNcp: null,
      mktTideNpp: null,
      mktTideDiff: null,
      mktTideOtmDiff: null,
      tickerCumNcpAtFire: null,
      tickerCumNppAtFire: null,
      spxFlowDiff: null,
      spyEtfDiff: null,
      qqqEtfDiff: null,
      zeroDteDiff: null,
      spxSpotGammaOi: null,
      spxSpotGammaVol: null,
      spxSpotCharmOi: null,
      spxSpotVannaOi: null,
      gexStrikeCallMinusPut: null,
      gexStrikeCallAskMinusBid: null,
      gexStrikePutAskMinusBid: null,
      gexStrikeActualStrike: null,
    },
    gex: {
      oneCvroflow: null,
      netPutDex: null,
      oneDexoflow: null,
      oneGexoflow: null,
      zcvr: null,
      zeroGamma: null,
      spot: null,
      capturedAt: null,
    },
    outcomes: {
      realizedTrail30_10Pct: 22.5,
      realizedHard30mPct: null,
      realizedTier50HoldEodPct: null,
      realizedFlowInversionPct: null,
      realizedEodPct: -10,
      peakCeilingPct: 47,
      minutesToPeak: 12,
      enrichedAt: '2026-05-14T20:00:00Z',
    },
    qualityAdjustedScore: 15,
    inversionQuintile: null,
    inversionBlend: null,
    inversionN21d: null,
    inversionN90d: null,
    insertedAt: '2026-05-14T19:31:00Z',
    ...overrides,
  };
}

const EXIT_POLICY: ExitPolicy = 'realizedTrail30_10Pct';

describe('LotteryFinderTickerGroup', () => {
  it('renders the ticker name and fire count', () => {
    const fires = [
      makeFire({ optionChainId: 'TSLA260514C00250000' }),
      makeFire({ optionChainId: 'TSLA260514C00260000', strike: 260 }),
    ];
    render(
      <LotteryFinderTickerGroup
        ticker="TSLA"
        fires={fires}
        expanded={false}
        onToggle={() => undefined}
        marketOpen={true}
        exitPolicy={EXIT_POLICY}
      />,
    );
    expect(screen.getByText('TSLA')).toBeInTheDocument();
    expect(screen.getByText('2 fires')).toBeInTheDocument();
  });

  it('uses singular "fire" wording for a single-fire group', () => {
    render(
      <LotteryFinderTickerGroup
        ticker="AMD"
        fires={[makeFire({ underlyingSymbol: 'AMD' })]}
        expanded={false}
        onToggle={() => undefined}
        marketOpen={true}
        exitPolicy={EXIT_POLICY}
      />,
    );
    expect(screen.getByText('1 fire')).toBeInTheDocument();
  });

  it('hides the fire rows when collapsed (still in DOM but display:none)', () => {
    render(
      <LotteryFinderTickerGroup
        ticker="TSLA"
        fires={[makeFire({ optionChainId: 'TSLA260514C00250000' })]}
        expanded={false}
        onToggle={() => undefined}
        marketOpen={true}
        exitPolicy={EXIT_POLICY}
      />,
    );
    const row = screen.getByTestId('lottery-row-TSLA260514C00250000');
    expect(row).toBeInTheDocument();
    expect(row).not.toBeVisible();
  });

  it('renders every fire row when expanded', () => {
    const fires = [
      makeFire({ optionChainId: 'TSLA260514C00250000', strike: 250 }),
      makeFire({ optionChainId: 'TSLA260514C00260000', strike: 260 }),
      makeFire({ optionChainId: 'TSLA260514C00270000', strike: 270 }),
    ];
    render(
      <LotteryFinderTickerGroup
        ticker="TSLA"
        fires={fires}
        expanded={true}
        onToggle={() => undefined}
        marketOpen={true}
        exitPolicy={EXIT_POLICY}
      />,
    );
    expect(
      screen.getByTestId('lottery-row-TSLA260514C00250000'),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId('lottery-row-TSLA260514C00260000'),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId('lottery-row-TSLA260514C00270000'),
    ).toBeInTheDocument();
  });

  it('renders no NEW HIGH badge for a fire carrying a saturated range position', () => {
    // The badge was removed 2026-11-17 (its 2.4x win100 lift did not hold out
    // of sample). Nothing reads `rangePosAtTrigger` now, so build the fire the
    // way an older payload carried it and check no badge appears.
    const saturatedFire = {
      ...makeFire({ optionChainId: 'TSLA-saturated' }),
      rangePosAtTrigger: 1.0,
    };
    render(
      <LotteryFinderTickerGroup
        ticker="TSLA"
        fires={[saturatedFire]}
        expanded={true}
        onToggle={() => undefined}
        marketOpen={true}
        exitPolicy={EXIT_POLICY}
      />,
    );
    expect(
      screen.getByTestId('lottery-row-TSLA-saturated'),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId('lottery-new-high-badge'),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/NEW HIGH/)).not.toBeInTheDocument();
  });

  it('calls onToggle with the ticker name when the header is clicked', () => {
    const onToggle = vi.fn();
    render(
      <LotteryFinderTickerGroup
        ticker="TSLA"
        fires={[makeFire()]}
        expanded={false}
        onToggle={onToggle}
        marketOpen={true}
        exitPolicy={EXIT_POLICY}
      />,
    );
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(onToggle).toHaveBeenCalledWith('TSLA');
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('exposes aria-expanded reflecting the prop', () => {
    const { rerender } = render(
      <LotteryFinderTickerGroup
        ticker="TSLA"
        fires={[makeFire()]}
        expanded={false}
        onToggle={() => undefined}
        marketOpen={true}
        exitPolicy={EXIT_POLICY}
      />,
    );
    expect(screen.getByRole('button')).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    rerender(
      <LotteryFinderTickerGroup
        ticker="TSLA"
        fires={[makeFire()]}
        expanded={true}
        onToggle={() => undefined}
        marketOpen={true}
        exitPolicy={EXIT_POLICY}
      />,
    );
    expect(screen.getByRole('button')).toHaveAttribute('aria-expanded', 'true');
  });

  it('renders best peak% across the group (max non-null)', () => {
    const fires = [
      makeFire({
        optionChainId: 'TSLA260514C00250000',
        outcomes: {
          peakCeilingPct: 50.0,
          minutesToPeak: 15,
          realizedTrail30_10Pct: null,
          realizedHard30mPct: null,
          realizedTier50HoldEodPct: null,
          realizedFlowInversionPct: null,
          realizedEodPct: null,
          enrichedAt: null,
        },
      }),
      makeFire({
        optionChainId: 'TSLA260514C00260000',
        strike: 260,
        outcomes: {
          peakCeilingPct: 303.2,
          minutesToPeak: 30,
          realizedTrail30_10Pct: null,
          realizedHard30mPct: null,
          realizedTier50HoldEodPct: null,
          realizedFlowInversionPct: null,
          realizedEodPct: null,
          enrichedAt: null,
        },
      }),
    ];
    render(
      <LotteryFinderTickerGroup
        ticker="TSLA"
        fires={fires}
        expanded={false}
        onToggle={() => undefined}
        marketOpen={true}
        exitPolicy={EXIT_POLICY}
      />,
    );
    expect(screen.getByText('+303.2%')).toBeInTheDocument();
  });

  it('renders an em-dash when every fire has a null peak', () => {
    const fires = [
      makeFire({
        optionChainId: 'TSLA260514C00250000',
        outcomes: {
          peakCeilingPct: null,
          minutesToPeak: null,
          realizedTrail30_10Pct: null,
          realizedHard30mPct: null,
          realizedTier50HoldEodPct: null,
          realizedFlowInversionPct: null,
          realizedEodPct: null,
          enrichedAt: null,
        },
      }),
    ];
    render(
      <LotteryFinderTickerGroup
        ticker="TSLA"
        fires={fires}
        expanded={false}
        onToggle={() => undefined}
        marketOpen={true}
        exitPolicy={EXIT_POLICY}
      />,
    );
    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('shows up to 3 strikes in the header with overflow count', () => {
    const fires = [
      makeFire({ optionChainId: 'TSLA260514C00250000', strike: 250 }),
      makeFire({ optionChainId: 'TSLA260514C00260000', strike: 260 }),
      makeFire({ optionChainId: 'TSLA260514C00270000', strike: 270 }),
      makeFire({ optionChainId: 'TSLA260514C00280000', strike: 280 }),
    ];
    render(
      <LotteryFinderTickerGroup
        ticker="TSLA"
        fires={fires}
        expanded={false}
        onToggle={() => undefined}
        marketOpen={true}
        exitPolicy={EXIT_POLICY}
      />,
    );
    const strikesEl = screen.getByTestId('lottery-ticker-strikes-TSLA');
    expect(strikesEl).toHaveTextContent('250C, 260C, 270C +1 more');
  });

  it('shows last-hit time formatted HH:MM CT (latest trigger across the group)', () => {
    const fires = [
      // 19:30 UTC = 14:30 CT (CDT, May)
      makeFire({
        optionChainId: 'TSLA260514C00250000',
        triggerTimeCt: '2026-05-14T19:30:00Z',
      }),
      // 19:55 UTC = 14:55 CT — should be picked as latest
      makeFire({
        optionChainId: 'TSLA260514C00260000',
        triggerTimeCt: '2026-05-14T19:55:00Z',
      }),
    ];
    render(
      <LotteryFinderTickerGroup
        ticker="TSLA"
        fires={fires}
        expanded={false}
        onToggle={() => undefined}
        marketOpen={true}
        exitPolicy={EXIT_POLICY}
      />,
    );
    const lastEl = screen.getByTestId('lottery-ticker-last-TSLA');
    expect(lastEl).toHaveTextContent('14:55');
  });

  it('preserves the order of the fires prop when rendered', () => {
    const fires = [
      makeFire({ optionChainId: 'TSLA260514C00270000', strike: 270 }),
      makeFire({ optionChainId: 'TSLA260514C00250000', strike: 250 }),
      makeFire({ optionChainId: 'TSLA260514C00260000', strike: 260 }),
    ];
    render(
      <LotteryFinderTickerGroup
        ticker="TSLA"
        fires={fires}
        expanded={true}
        onToggle={() => undefined}
        marketOpen={true}
        exitPolicy={EXIT_POLICY}
      />,
    );
    const rendered = screen.getAllByTestId(/lottery-row-/);
    expect(rendered.map((el) => el.dataset.testid)).toEqual([
      'lottery-row-TSLA260514C00270000',
      'lottery-row-TSLA260514C00250000',
      'lottery-row-TSLA260514C00260000',
    ]);
  });

  describe('aggregate chips', () => {
    function makeFireWithTide(
      mktTideDiff: number | null,
      overrides: Partial<LotteryFire> = {},
    ): LotteryFire {
      const base = makeFire(overrides);
      return { ...base, macro: { ...base.macro, mktTideDiff } };
    }

    it('renders bias=bull and tide=aligned for all-call + positive-tide group', () => {
      const fires = [
        makeFireWithTide(200, { optionChainId: 'TSLA260514C00250000' }),
        makeFireWithTide(50, {
          optionChainId: 'TSLA260514C00260000',
          strike: 260,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="TSLA"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(screen.getByTestId('lottery-ticker-bias-TSLA')).toHaveTextContent(
        '↑ bull',
      );
      expect(screen.getByTestId('lottery-ticker-tide-TSLA')).toHaveTextContent(
        'tide ↑ aligned',
      );
    });

    it('renders tide=counter when bias and tide point opposite ways', () => {
      const fires = [
        makeFireWithTide(200, {
          optionChainId: 'TSLA260514P00250000',
          optionType: 'P',
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="TSLA"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(screen.getByTestId('lottery-ticker-tide-TSLA')).toHaveTextContent(
        'tide ↑ counter',
      );
    });

    it('renders the strikes summary with (Npt) spread suffix when ≥2 distinct strikes', () => {
      const fires = [
        makeFire({ optionChainId: 'TSLA260514C00250000', strike: 250 }),
        makeFire({ optionChainId: 'TSLA260514C00260000', strike: 260 }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="TSLA"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(
        screen.getByTestId('lottery-ticker-strikes-TSLA'),
      ).toHaveTextContent('250C, 260C (10pt)');
    });

    it('renders the time-density chip when fires span >0 minutes', () => {
      const fires = [
        makeFire({
          optionChainId: 'TSLA260514C00250000',
          triggerTimeCt: '2026-05-14T19:30:00Z',
        }),
        makeFire({
          optionChainId: 'TSLA260514C00260000',
          strike: 260,
          triggerTimeCt: '2026-05-14T19:38:00Z',
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="TSLA"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(
        screen.getByTestId('lottery-ticker-density-TSLA'),
      ).toHaveTextContent('Δ 8min');
    });

    // Owner decision 2026-12-09: fires from one second read as a spread of 0,
    // not as "no spread", so the chip shows `Δ 0min`.
    it('renders the time-density chip as "Δ 0min" when the fires share one second', () => {
      const fires = [
        makeFire({
          optionChainId: 'TSLA260514C00250000',
          triggerTimeCt: '2026-05-14T19:30:00Z',
        }),
        makeFire({
          optionChainId: 'TSLA260514C00260000',
          strike: 260,
          triggerTimeCt: '2026-05-14T19:30:00Z',
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="TSLA"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(
        screen.getByTestId('lottery-ticker-density-TSLA'),
      ).toHaveTextContent('Δ 0min');
    });

    it('omits the time-density chip for a single-fire group', () => {
      const fires = [makeFire({ optionChainId: 'TSLA260514C00250000' })];
      render(
        <LotteryFinderTickerGroup
          ticker="TSLA"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(
        screen.queryByTestId('lottery-ticker-density-TSLA'),
      ).not.toBeInTheDocument();
    });

    it('renders the gated chip only when at least one fire is direction-gated', () => {
      const fires = [
        makeFire({
          optionChainId: 'TSLA260514C00250000',
          directionGated: true,
        }),
        makeFire({
          optionChainId: 'TSLA260514C00260000',
          strike: 260,
          directionGated: false,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="TSLA"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(screen.getByTestId('lottery-ticker-gated-TSLA')).toHaveTextContent(
        '1 gated',
      );
    });

    it('renders the conviction badge when the conviction prop is true', () => {
      // The conviction/storm flags are now computed by
      // `useTickerGrouping` against the unfiltered set and pushed in
      // as props. Component-level tests assert the badge wiring; the
      // selection logic is covered in `useTickerGrouping.test.ts` +
      // `ticker-rollup-aggregates.test.ts`.
      const fires = [
        makeFire({
          optionChainId: 'XOM260515C00150000',
          underlyingSymbol: 'XOM',
          strike: 150,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="XOM"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
          conviction={true}
        />,
      );
      expect(
        screen.getByTestId('lottery-ticker-conviction-XOM'),
      ).toHaveTextContent('conviction');
    });

    it('renders the ✦✦ strong tier and hides the base ✦ when strongConviction is true', () => {
      const fires = [
        makeFire({
          optionChainId: 'XOM260515C00150000',
          underlyingSymbol: 'XOM',
          strike: 150,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="XOM"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
          conviction={true}
          strongConviction={true}
        />,
      );
      expect(
        screen.getByTestId('lottery-ticker-strong-conviction-XOM'),
      ).toHaveTextContent('conviction');
      // The tiers are mutually exclusive — ✦✦ replaces the base ✦.
      expect(
        screen.queryByTestId('lottery-ticker-conviction-XOM'),
      ).not.toBeInTheDocument();
    });

    it('renders the base ✦ (not ✦✦) when conviction is true but strongConviction is false', () => {
      const fires = [
        makeFire({
          optionChainId: 'XOM260515C00150000',
          underlyingSymbol: 'XOM',
          strike: 150,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="XOM"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
          conviction={true}
          strongConviction={false}
        />,
      );
      expect(
        screen.getByTestId('lottery-ticker-conviction-XOM'),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId('lottery-ticker-strong-conviction-XOM'),
      ).not.toBeInTheDocument();
    });

    it('renders the storm badge when the storm prop is true', () => {
      const fires = [
        makeFire({
          optionChainId: 'NVDA260518C00227500',
          underlyingSymbol: 'NVDA',
          strike: 227.5,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="NVDA"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
          storm={true}
        />,
      );
      expect(screen.getByTestId('lottery-ticker-storm-NVDA')).toHaveTextContent(
        'storm',
      );
    });

    it('omits the storm badge when the storm prop is false', () => {
      const fires = [
        makeFire({
          optionChainId: 'XOM260515C00150000',
          underlyingSymbol: 'XOM',
          strike: 150,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="XOM"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(
        screen.queryByTestId('lottery-ticker-storm-XOM'),
      ).not.toBeInTheDocument();
    });

    it('omits the conviction badge when the conviction prop is false', () => {
      const fires = [
        makeFire({
          optionChainId: 'SNDK260515P01295000',
          underlyingSymbol: 'SNDK',
          optionType: 'P',
          strike: 1295,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="SNDK"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(
        screen.queryByTestId('lottery-ticker-conviction-SNDK'),
      ).not.toBeInTheDocument();
    });

    it('renders the was-conviction pill when conviction is off but wasConvictionAt is set', () => {
      const fires = [
        makeFire({
          optionChainId: 'MSFT260521P00420000',
          underlyingSymbol: 'MSFT',
          strike: 420,
          optionType: 'P',
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="MSFT"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
          conviction={false}
          wasConvictionAt={Date.parse('2026-05-21T13:40:00Z')}
          wasConvictionFireCount={4}
        />,
      );
      const pill = screen.getByTestId('lottery-ticker-was-conviction-MSFT');
      expect(pill.textContent).toContain('was ✦');
      expect(pill.textContent).toContain('(4f)');
    });

    it('suppresses the was-conviction pill when live conviction is true', () => {
      const fires = [
        makeFire({
          optionChainId: 'MSFT260521P00420000',
          underlyingSymbol: 'MSFT',
          strike: 420,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="MSFT"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
          conviction={true}
          wasConvictionAt={Date.parse('2026-05-21T13:40:00Z')}
          wasConvictionFireCount={4}
        />,
      );
      expect(
        screen.queryByTestId('lottery-ticker-was-conviction-MSFT'),
      ).not.toBeInTheDocument();
    });

    it('omits the was-conviction pill when wasConvictionAt is null', () => {
      const fires = [
        makeFire({
          optionChainId: 'XOM260521C00150000',
          underlyingSymbol: 'XOM',
          strike: 150,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="XOM"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(
        screen.queryByTestId('lottery-ticker-was-conviction-XOM'),
      ).not.toBeInTheDocument();
    });

    it('renders the aggregate premium chip with $K/$M formatting', () => {
      // 2 fires, entry $1.22 × windowSize 100 × 100 = $12,200 each
      const fire1 = makeFire({
        optionChainId: 'XOM260515C00150000',
        underlyingSymbol: 'XOM',
        strike: 150,
      });
      const fire2 = makeFire({
        optionChainId: 'XOM260515C00155000',
        underlyingSymbol: 'XOM',
        strike: 155,
      });
      fire1.entry = { ...fire1.entry, price: 1.22 };
      fire1.trigger = { ...fire1.trigger, windowSize: 100 };
      fire2.entry = { ...fire2.entry, price: 1.22 };
      fire2.trigger = { ...fire2.trigger, windowSize: 100 };
      render(
        <LotteryFinderTickerGroup
          ticker="XOM"
          fires={[fire1, fire2]}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      // Total = 1.22 × 100 × 100 × 2 = $24,400 → "$24K"
      expect(
        screen.getByTestId('lottery-ticker-premium-XOM'),
      ).toHaveTextContent('prem $24K');
    });

    it('omits the gated chip when no fires are direction-gated', () => {
      const fires = [
        makeFire({
          optionChainId: 'TSLA260514C00250000',
          directionGated: false,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="TSLA"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(
        screen.queryByTestId('lottery-ticker-gated-TSLA'),
      ).not.toBeInTheDocument();
    });

    it('renders the cluster badge when clusterStrikes >= 3', () => {
      // Cluster state is now computed upstream by `useTickerGrouping`
      // against the UNFILTERED day-scoped set and pushed in as a prop,
      // mirroring conviction/storm. Component test asserts the badge
      // wiring; the per-ticker reduction is covered in
      // useTickerGrouping.test.ts.
      const fires = [
        makeFire({
          optionChainId: 'META260520C00600000',
          underlyingSymbol: 'META',
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="META"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
          clusterStrikes={3}
        />,
      );
      expect(
        screen.getByTestId('lottery-ticker-cluster-META'),
      ).toHaveTextContent('OTM SWEEP ×3');
    });

    it('omits the cluster badge when clusterStrikes is 0', () => {
      const fires = [
        makeFire({
          optionChainId: 'META260520C00600000',
          underlyingSymbol: 'META',
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="META"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
          clusterStrikes={0}
        />,
      );
      expect(
        screen.queryByTestId('lottery-ticker-cluster-META'),
      ).not.toBeInTheDocument();
    });

    it('omits the cluster badge when clusterStrikes is below the 3 threshold', () => {
      const fires = [
        makeFire({
          optionChainId: 'META260520C00600000',
          underlyingSymbol: 'META',
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="META"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
          clusterStrikes={2}
        />,
      );
      expect(
        screen.queryByTestId('lottery-ticker-cluster-META'),
      ).not.toBeInTheDocument();
    });

    it('omits the cluster badge when clusterStrikes prop is omitted (back-compat default 0)', () => {
      const fires = [
        makeFire({
          optionChainId: 'META260520C00600000',
          underlyingSymbol: 'META',
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="META"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(
        screen.queryByTestId('lottery-ticker-cluster-META'),
      ).not.toBeInTheDocument();
    });
  });

  describe('converging glow emphasis', () => {
    // In-place visual emphasis: when a ticker group is converging
    // (isHighConviction / isStrongConviction), the OUTER container gets
    // a glowing ring so the winning group pops where it already sits in
    // the feed. Purely decorative — no new text/badges, no data change.
    // The ✦ / ✦✦ badges still convey the meaning; this is the container
    // emphasis only.
    it('applies the converging glow container when conviction is true', () => {
      const fires = [
        makeFire({
          optionChainId: 'XOM260515C00150000',
          underlyingSymbol: 'XOM',
          strike: 150,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="XOM"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
          conviction={true}
        />,
      );
      const glow = screen.getByTestId('lottery-group-converging');
      expect(glow).toBeInTheDocument();
      // Lighter tier for plain high-conviction.
      expect(glow).toHaveAttribute('data-conviction', 'high');
    });

    it('applies the STRONG converging glow when strongConviction is true', () => {
      const fires = [
        makeFire({
          optionChainId: 'XOM260515C00150000',
          underlyingSymbol: 'XOM',
          strike: 150,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="XOM"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
          conviction={true}
          strongConviction={true}
        />,
      );
      const glow = screen.getByTestId('lottery-group-converging');
      expect(glow).toBeInTheDocument();
      // Stronger tier gets the brighter treatment.
      expect(glow).toHaveAttribute('data-conviction', 'strong');
    });

    it('applies the glow on strongConviction even if conviction prop is omitted', () => {
      // strongConviction implies the high-conviction gate upstream, so
      // the glow must trigger on strongConviction alone too.
      const fires = [
        makeFire({
          optionChainId: 'XOM260515C00150000',
          underlyingSymbol: 'XOM',
          strike: 150,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="XOM"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
          strongConviction={true}
        />,
      );
      const glow = screen.getByTestId('lottery-group-converging');
      expect(glow).toBeInTheDocument();
      expect(glow).toHaveAttribute('data-conviction', 'strong');
    });

    it('does NOT apply the glow when the group is not converging', () => {
      const fires = [
        makeFire({
          optionChainId: 'SNDK260515P01295000',
          underlyingSymbol: 'SNDK',
          optionType: 'P',
          strike: 1295,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="SNDK"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(
        screen.queryByTestId('lottery-group-converging'),
      ).not.toBeInTheDocument();
    });
  });

  describe('flow rollup chip', () => {
    function makeFireWithFlow(
      tickerCumNcpAtFire: number | null,
      tickerCumNppAtFire: number | null,
      overrides: Partial<LotteryFire> = {},
    ): LotteryFire {
      const base = makeFire(overrides);
      return {
        ...base,
        macro: { ...base.macro, tickerCumNcpAtFire, tickerCumNppAtFire },
      };
    }

    it('renders "flow ↑ aligned" when bull bias and all positive ticker flow', () => {
      const fires = [
        makeFireWithFlow(5_000_000, 1_000_000, {
          optionChainId: 'MSFT260515C00400000',
          underlyingSymbol: 'MSFT',
          optionType: 'C',
        }),
        makeFireWithFlow(3_000_000, 2_000_000, {
          optionChainId: 'MSFT260515C00410000',
          underlyingSymbol: 'MSFT',
          optionType: 'C',
          strike: 410,
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="MSFT"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(screen.getByTestId('lottery-ticker-flow-MSFT')).toHaveTextContent(
        'flow ↑ aligned',
      );
    });

    it('renders "flow ↓ counter" when bull bias but ticker flow negative', () => {
      const fires = [
        makeFireWithFlow(1_000_000, 5_000_000, {
          optionChainId: 'MSFT260515C00400000',
          underlyingSymbol: 'MSFT',
          optionType: 'C',
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="MSFT"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(screen.getByTestId('lottery-ticker-flow-MSFT')).toHaveTextContent(
        'flow ↓ counter',
      );
    });

    it('renders "flow —" when no rows have a fire-time snapshot', () => {
      const fires = [
        makeFireWithFlow(null, null, {
          optionChainId: 'MSFT260515C00400000',
          underlyingSymbol: 'MSFT',
          optionType: 'C',
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="MSFT"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(screen.getByTestId('lottery-ticker-flow-MSFT')).toHaveTextContent(
        'flow —',
      );
    });

    it('renders "flow mixed" when single-bias group has split flow signs', () => {
      const fires = [
        makeFireWithFlow(5_000_000, 1_000_000, {
          optionChainId: 'MSFT260515C00400000',
          underlyingSymbol: 'MSFT',
          optionType: 'C',
        }),
        makeFireWithFlow(1_000_000, 4_000_000, {
          optionChainId: 'MSFT260515C00405000',
          underlyingSymbol: 'MSFT',
          optionType: 'C',
        }),
      ];
      render(
        <LotteryFinderTickerGroup
          ticker="MSFT"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
      expect(screen.getByTestId('lottery-ticker-flow-MSFT')).toHaveTextContent(
        'flow mixed',
      );
    });
  });

  describe('screen-reader text on the tide and flow chips', () => {
    // Both chips are bare spans inside the group's toggle button, so an
    // aria-label on them would be prohibited and mostly ignored. A short
    // hint is hidden text; the longer aligned / counter key stays in
    // `title`. The text stays short because the toggle button's accessible
    // name is built from its content, these chips included.
    function renderGroup() {
      const base = makeFire({
        optionChainId: 'MSFT260515C00400000',
        underlyingSymbol: 'MSFT',
      });
      const fire = {
        ...base,
        macro: {
          ...base.macro,
          mktTideDiff: 200,
          tickerCumNcpAtFire: 5_000_000,
          tickerCumNppAtFire: 1_000_000,
        },
      };
      return render(
        <LotteryFinderTickerGroup
          ticker="MSFT"
          fires={[fire]}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
        />,
      );
    }

    it('gives the tide chip a short hint as hidden text, not an aria-label', () => {
      renderGroup();
      const chip = screen.getByTestId('lottery-ticker-tide-MSFT');
      expect(srHintText(chip)).toBe('Market Tide versus bias');
      expect(chip).not.toHaveAttribute('aria-label');
      expect(chip.getAttribute('title')).toContain('aligned = same direction');
    });

    it('gives the flow chip a short hint as hidden text, not an aria-label', () => {
      renderGroup();
      const chip = screen.getByTestId('lottery-ticker-flow-MSFT');
      expect(srHintText(chip)).toBe('ticker flow versus bias');
      expect(chip).not.toHaveAttribute('aria-label');
      expect(chip.getAttribute('title')).toContain('aligned = same direction');
    });

    it('leaves no aria-label on a role-less, non-interactive header element', () => {
      const { container } = renderGroup();
      expect(genericElementsWithAriaLabel(container)).toEqual([]);
    });
  });

  describe("hidden text inside the group's toggle button", () => {
    // Every chip sits inside the toggle <button>, so its hidden text is part
    // of the button's accessible name, read on every Tab stop. The header
    // shows about 150 characters; hints are budgeted so the whole name stays
    // at most 400. A chip whose visible text explains itself (the count,
    // strikes, premium, last-hit time, best peak) keeps only its `title`;
    // a chip whose text is cryptic (bias, tide, flow, density, gated and the
    // conviction, was-conviction, storm and sweep flags) gets a short hint.
    /** `typical`: the always-on chips, on two 3-digit strikes. The other
     *  variants light every chip and use the longest strikes summary the
     *  header can show: 15 distinct 4-digit strikes, so it reads
     *  `7500C, 7510C, 7520C +12 more (140pt)`. They also have a gated fire,
     *  fires 20 minutes apart (density), and the conviction (`strong` is the
     *  ✦✦ cheap pre-PM cluster, `high` the plain ✦), was-conviction (`was`,
     *  which needs live conviction off), storm and sweep flags. */
    function renderFullHeader(variant: 'typical' | 'strong' | 'high' | 'was') {
      const full = variant !== 'typical';
      const tideMacro = {
        mktTideDiff: 200,
        tickerCumNcpAtFire: 5_000_000,
        tickerCumNppAtFire: 1_000_000,
      };
      const strikes = full
        ? Array.from({ length: 15 }, (_, i) => 7500 + i * 10)
        : [250, 260];
      const fires = strikes.map((strike, i) => {
        const f = makeFire({
          optionChainId: `TSLA260514C${String(strike * 1000).padStart(8, '0')}`,
          strike,
          directionGated: full && i === 0,
          ...(i === 1 ? { triggerTimeCt: '2026-05-14T19:50:00Z' } : {}),
        });
        return { ...f, macro: { ...f.macro, ...tideMacro } };
      });
      return render(
        <LotteryFinderTickerGroup
          ticker="TSLA"
          fires={fires}
          expanded={false}
          onToggle={() => undefined}
          marketOpen={true}
          exitPolicy={EXIT_POLICY}
          conviction={variant === 'strong' || variant === 'high'}
          strongConviction={variant === 'strong'}
          storm={full}
          clusterStrikes={full ? 3 : 0}
          wasConvictionAt={
            variant === 'was' ? Date.parse('2026-05-14T18:40:00Z') : null
          }
          wasConvictionFireCount={variant === 'was' ? 4 : 0}
        />,
      );
    }

    it.each(['typical', 'strong', 'high', 'was'] as const)(
      'header (%s): the toggle button’s accessible name is at most 400 characters',
      (variant) => {
        renderFullHeader(variant);
        const button = screen.getByRole('button');
        // The hints are part of that name, so the name carries them.
        expect(button).toHaveAccessibleName(/Market Tide versus bias/);
        expect(button).toHaveAccessibleName(/^[\s\S]{0,400}$/);
      },
    );

    it('keeps a hint on exactly the chips whose visible text is cryptic', () => {
      const { container } = renderFullHeader('strong');
      // Every titled chip is on screen. The ones left without a hint are
      // the self-explanatory ones, by testid or by the start of the title.
      const unhinted = titledElementsNeedingHint(container)
        .filter((el) => srHintText(el) == null)
        .map(
          (el) =>
            el.getAttribute('data-testid') ??
            (el.getAttribute('title') ?? '').split(' ').slice(0, 3).join(' '),
        )
        .sort();
      expect(unhinted).toEqual(
        [
          'Number of distinct', // count
          'lottery-ticker-strikes-TSLA',
          'lottery-ticker-premium-TSLA',
          'lottery-ticker-last-TSLA',
          'Best peak return', // best-peak label
          'Best peak return', // best-peak value
        ].sort(),
      );
      for (const id of [
        'strong-conviction',
        'storm',
        'cluster',
        'bias',
        'tide',
        'flow',
        'density',
        'gated',
      ]) {
        const chip = screen.getByTestId(`lottery-ticker-${id}-TSLA`);
        expect(srHintText(chip), id).not.toBeNull();
        expect(chip, id).toHaveAttribute('title');
      }
    });

    it('words each kept hint short', () => {
      renderFullHeader('strong');
      const hint = (id: string) =>
        srHintText(screen.getByTestId(`lottery-ticker-${id}-TSLA`));
      expect(hint('strong-conviction')).toBe('cheap (≤ $1), before 12:30 CT');
      expect(hint('storm')).toBe('8+ fires, 20+ re-triggers or $500K');
      expect(hint('cluster')).toBe('context, not conviction');
      expect(hint('bias')).toBe('calls versus puts');
      expect(hint('tide')).toBe('Market Tide versus bias');
      expect(hint('flow')).toBe('ticker flow versus bias');
      expect(hint('density')).toBe('first to last alert');
      expect(hint('gated')).toBe('demoted by the tide gate');
    });

    it('words the high-conviction and was-conviction hints short', () => {
      renderFullHeader('high');
      expect(
        srHintText(screen.getByTestId('lottery-ticker-conviction-TSLA')),
      ).toBe('3+ fires, one side, several strikes, within 15 min');
      cleanup();

      renderFullHeader('was');
      expect(
        srHintText(screen.getByTestId('lottery-ticker-was-conviction-TSLA')),
      ).toBe('conviction since dropped');
    });
  });
});

describe('LotteryFinderTickerGroup roll-up input', () => {
  // Owner decision 2026-12-09: the legs of one multi-leg order are one fire.
  // The group's own roll-up never shows the count, so the only way to see its
  // mapper is the rows it hands to computeRollupAggregates.
  it('hands each fire its anchor-print leg kind', () => {
    const fires = [
      makeFire({ optionChainId: 'TSLA-1', anchorLegKind: 'multi_leg' }),
      makeFire({ optionChainId: 'TSLA-2', anchorLegKind: 'single' }),
      makeFire({ optionChainId: 'TSLA-3', anchorLegKind: null }),
    ];
    vi.mocked(computeRollupAggregates).mockClear();
    render(
      <LotteryFinderTickerGroup
        ticker="TSLA"
        fires={fires}
        expanded={false}
        onToggle={() => undefined}
        marketOpen={true}
        exitPolicy={EXIT_POLICY}
      />,
    );
    const rows = vi.mocked(computeRollupAggregates).mock.calls.at(-1)?.[0];
    expect(rows?.map((r) => r.anchorLegKind)).toEqual([
      'multi_leg',
      'single',
      null,
    ]);
  });
});
