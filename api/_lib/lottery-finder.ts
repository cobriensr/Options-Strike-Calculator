/**
 * Lottery Finder — v4 event-based trigger detector + discriminators.
 *
 * Pure TS port of docs/tmp/options-flow-analysis/scripts/p14_event_trigger.py
 * (detector) + p26_canonical_realized.py (RE-LOAD, tod, flow_quad, mode tags)
 * + p28_lottery_discriminator.py (cheap-call-PM rule).
 *
 * The detector runs over per-tick option trades for one chain on one day
 * and emits one fire per qualifying 5-min rolling window (with a 5-min
 * cooldown between fires on the same chain).
 *
 * See docs/superpowers/specs/lottery-finder-2026-05-02.md.
 */
import { getCTTime } from '../../src/utils/timezone.js';

// ============================================================
// Spec constants — frozen against the 15-day backtest window.
// Changing any of these silently changes the fire universe and
// invalidates the calibration. Treat as load-bearing.
// ============================================================
export const LOTTERY_SPEC_V4 = {
  /** Fraction of OI traded in the rolling 5-min window. */
  volToOiWindowMin: 0.05,
  /** Cumulative vol/OI floor: over the batch in `slice`, over the day in `streaming`. */
  volToOiCumMin: 0.1,
  /** Minimum mean implied volatility in the window. */
  ivMin: 0.35,
  /** Minimum |mean delta| in the window. */
  absDeltaMin: 0.13,
  /** Minimum ask-side fraction in the window. */
  askPctMin: 0.52,
  /** Maximum DTE eligible to fire. */
  dteMax: 7,
  /** Minimum prints in the rolling window. */
  cntWindowMin: 5,
  /** Cooldown between successive fires on the same chain. */
  cooldownMin: 5,
} as const;

/** Rolling-window length in minutes. */
export const LOTTERY_WINDOW_MIN = 5;

/**
 * The minutes of prints one cron run reads, and so the number of one-minute
 * slices its tick scan makes (lottery-tick-scan.ts). 7 = the 5-min v4 window
 * plus 2 min of slack, so a slow cron tick can't drop a trigger that landed at
 * the start of its window. A `streaming` detector reads its virtual slice and
 * the cron's reach from the same length.
 */
export const SCAN_WINDOW_MIN = 7;

/**
 * How long after its trigger, on the wall clock, a `streaming` fire waits for
 * its next print before `expire` emits it with a provisional entry.
 */
export const ENTRY_WAIT_MS = 10_000;

/**
 * The most trade time after its trigger at which the next print still replaces
 * a provisional entry.
 */
export const ENTRY_REPLACE_CAP_MS = 60_000;

/**
 * Mode A V3 ticker list (intraday 0DTE scalp universe + SPY/IWM/SPXW).
 *
 * Curation methodology: see docs/tmp/ticker-discovery-audit-2026-05-06.md.
 * Tickers below the 18-day-fire-count threshold may be hand-added with a
 * comment when a high-profile setup is missed, but re-validate at the
 * next audit cadence.
 */
export const LOTTERY_V3_TICKERS = [
  'USAR',
  'WMT',
  'STX',
  'SOUN',
  'RIVN',
  'TSM',
  'SNDK',
  'XOM',
  'WDC',
  'SQQQ',
  'NDXP',
  'USO',
  'TNA',
  'RDDT',
  'SMCI',
  'TSLL',
  'SNOW',
  'TEAM',
  'RKLB',
  'SOFI',
  'RUTW',
  'TSLA',
  'SOXS',
  'WULF',
  'SLV',
  'SMH',
  'UBER',
  'MSTR',
  'TQQQ',
  'RIOT',
  'SOXL',
  'UNH',
  'QQQ',
  'RBLX',
  'SPY',
  'IWM',
  'SPXW', // Added 2026-05-07: 0DTE SPX weeklies — the user's primary
  // traded chain. Backfilled from parquet via
  // scripts/backfill_lottery_fires_for_ticker.py since the WS
  // daemon doesn't subscribe to SPXW. See spec
  // docs/superpowers/specs/spxw-backfill-2026-05-07.md.
  // Added 2026-05-07 from ticker discovery audit
  // (docs/tmp/ticker-discovery-audit-2026-05-06.md): top-volume V3
  // candidates that cleared >450 qualifying fires across the 18-day
  // parquet window. AI / quantum / space / crypto-adjacent specs that
  // exhibit the explosive 0DTE pattern V3 was designed for.
  'CRWV',
  'IBIT',
  'ARM',
  'OKLO',
  'APLD',
  'IONQ',
  'HIMS',
  'CAR',
  'IREN',
  'ASTS',
  'NBIS',
  'CRCL',
  'LITE',
  'NVTS',
  // Added 2026-05-15 from second-round discovery audit
  // (docs/tmp/ticker-discovery-audit-2026-05-14.md): candidates that
  // cleared the >450 qualifying-fires bar across the 24-day parquet
  // window. BE/CVNA had been hovering near the bar through two
  // audits and have now grown into it. AAOI/SHOP/BA/APP and the
  // mega-caps (DELL/IBM/CSCO) represent the post-May earnings-season
  // ramp in 0DTE flow. RGTI/POET round out the quantum/AI cohort
  // alongside the 2026-05-07 IONQ/QBTS additions.
  'BE',
  'AAOI',
  'SHOP',
  'BA',
  'APP',
  'POET',
  'DELL',
  'CVNA',
  'RGTI',
  'IBM',
  'CSCO',
] as const;

/** Mode B extended ticker list (DTE 1-3 trend universe). */
export const LOTTERY_EXTENDED_TICKERS = [
  'SPY',
  'IWM',
  'MU',
  'META',
  'AMD',
  'NVDA',
  'INTC',
  'MSFT',
  'AMZN',
  'PLTR',
  'AVGO',
  'GOOGL',
  'GOOG',
  'COIN',
  'MSTR',
  'HOOD',
  'MRVL',
  'ORCL',
  'AAPL',
  // Added 2026-05-07 from ticker discovery audit
  // (docs/tmp/ticker-discovery-audit-2026-05-06.md): mega-cap peer
  // stocks whose 18-day fire counts (~500-1000 qualifying) place them
  // squarely in the multi-day-trend cohort alongside META/NVDA/etc.
  'QCOM',
  'NFLX',
  'LLY',
  'BABA',
  'NOW',
  'CRWD',
  // Dual-listed 2026-05-07: speculative AI/quantum/crypto-adjacent
  // names that the discovery audit found also fire heavily on 1-3 DTE
  // (in-play) chains, not just 0DTE. Without inclusion here they only
  // qualify as Mode A (V3, DTE=0), which captures <5% of their fire
  // volume. SPY/IWM are special-cased OUT of Mode B in classifyMode;
  // these 14 are naturally in via membership.
  'CRWV',
  'IBIT',
  'ARM',
  'OKLO',
  'APLD',
  'IONQ',
  'HIMS',
  'CAR',
  'IREN',
  'ASTS',
  'NBIS',
  'CRCL',
  'LITE',
  'NVTS',
  // Added 2026-05-15 from second-round discovery audit
  // (docs/tmp/ticker-discovery-audit-2026-05-06.md): higher-liquidity
  // names whose fires concentrate on 1-3 DTE chains rather than 0DTE.
  // GME's flow is meme-driven and runs through the 1-3 DTE bucket
  // around catalysts; TLT is rate-sensitive and trades on the same
  // multi-day swing structure as the mega-cap peer cohort.
  'GME',
  'TLT',
] as const;

// ============================================================
// Input + output types
// ============================================================

/**
 * Per-tick option trade as written to ws_option_trades. Fields the
 * detector reads — see api/_lib/db-migrations.ts migration #109 for the
 * full schema.
 */
export interface OptionTradeTick {
  /** Tape execution time. */
  executedAt: Date;
  /** OCC OSI symbol — natural per-chain key. */
  optionChain: string;
  /** 'C' or 'P'. */
  optionType: 'C' | 'P';
  /** Numeric strike. */
  strike: number;
  /** Expiry date (UTC midnight is fine — only the date is read). */
  expiry: Date;
  /** Trade price in dollars. */
  price: number;
  /** Contract count. */
  size: number;
  /** Underlying spot at trade time. May be null on early prints. */
  underlyingPrice: number | null;
  /** Side classification. */
  side: 'ask' | 'bid' | 'mid' | 'no_side';
  /** Trade-time IV. May be null when UW couldn't compute. */
  impliedVolatility: number | null;
  /** Trade-time delta. May be null. */
  delta: number | null;
  /**
   * Trade-time gamma — extracted from raw_payload->>'gamma' at SQL
   * SELECT time (ws_option_trades' typed columns only carry
   * implied_volatility + delta; the full UW payload is preserved in
   * raw_payload JSONB). NULL when the wire format omitted it.
   * Migration #168 added the storage column for the fire-time
   * snapshot; this is the read side that feeds it.
   */
  gamma: number | null;
  /** OI snapshot at trade time. May be null. */
  openInterest: number | null;
}

/** One v4 trigger fire emitted by the detector. */
export interface LotteryFire {
  /** Time of the bar that satisfied all V4 gates. */
  triggerTimeCt: Date;
  /** Time of the next print after triggerTimeCt — the entry tick. */
  entryTimeCt: Date;
  /** Entry-tick price. */
  entryPrice: number;

  /** Vol/OI in the rolling 5-min window. */
  triggerVolToOiWindow: number;
  /**
   * Cumulative vol/OI, counted from the batch's first print through the
   * trigger. In `streaming` it is that of the 7-min slice the cron would have
   * read.
   */
  triggerVolToOiCum: number;
  /**
   * `streaming`: the day's volume up to the trigger / OI, which its cumulative
   * gate read. Null in `slice`, whose gate read `triggerVolToOiCum`.
   */
  triggerVolToOiDay: number | null;
  /** Mean IV in the rolling window. */
  triggerIv: number;
  /** Mean delta in the rolling window. */
  triggerDelta: number;
  /**
   * Mean gamma in the rolling window. NULL when no tick in the window
   * carried a gamma value (older raw_payloads pre-UW gamma emission).
   * Feeds gamma_at_trigger on the lottery_finder_fires row +
   * combined_score's gamma bonus expression (migration #168).
   */
  triggerGamma: number | null;
  /** Ask-side fraction in the rolling window (0-1). */
  triggerAskPct: number;
  /** Print count in the rolling window. */
  triggerWindowPrints: number;
  /** Sum of contract sizes in the rolling window. */
  triggerWindowSize: number;
  /**
   * OI used in vol/OI calculations. `slice`: the caller's OI (the cron: the
   * largest over its 7-min scan, prints after the trigger included);
   * `streaming`: the largest up to the trigger.
   */
  openInterest: number;
  /**
   * Underlying spot. `slice`: that of the batch's first print, not the chain's
   * (with no spot on it, the batch fires nothing). `streaming`: that of the
   * first print with one in the slice the cron would have read.
   */
  spotAtFirst: number;
  /** Underlying spot at this fire's trigger tick (matches triggerTimeCt). */
  spotAtTrigger: number;

  /** 1 = first fire on this chain today, 2 = second, ... */
  alertSeq: number;
  /** Minutes since the prior fire on the same chain. 0 on alertSeq=1. */
  minutesSincePrevFire: number;
}

/**
 * Output of buildFires() — the per-chain fire stream + the per-fire
 * derived discriminators that get persisted to lottery_finder_fires.
 */
export interface LotteryFireRecord extends LotteryFire {
  date: string; // YYYY-MM-DD (CT) for the trading day
  underlyingSymbol: string;
  optionChainId: string;
  optionType: 'C' | 'P';
  strike: number;
  expiry: string; // YYYY-MM-DD
  dte: number;
  /** A_intraday_0DTE | B_multi_day_DTE1_3 | OUT_OF_UNIVERSE */
  mode: LotteryMode;
  /** call_ask | call_bid | call_mixed | put_ask | put_bid | put_mixed */
  flowQuad: string;
  /** AM_open | MID | LUNCH | PM */
  tod: TimeOfDay;
  /** RE-LOAD discriminator (Phase 1 selection). */
  reloadTagged: boolean;
  /** Cheap-call-PM rule (Phase 1 selection within RE-LOAD). */
  cheapCallPmTagged: boolean;
  /** triggerWindowSize / prevTriggerWindowSize (NULL on alertSeq=1). */
  burstRatioVsPrev: number | null;
  /** (entry - prevEntry) / prevEntry × 100 (NULL on alertSeq=1). */
  entryDropPctVsPrev: number | null;
}

export type LotteryMode =
  'A_intraday_0DTE' | 'B_multi_day_DTE1_3' | 'OUT_OF_UNIVERSE';

export type TimeOfDay = 'AM_open' | 'MID' | 'LUNCH' | 'PM';

// ============================================================
// Pure helpers (exported for unit testing)
// ============================================================

/**
 * Bucket a UTC trigger time into the AM_open / MID / LUNCH / PM buckets
 * used by the discriminator analysis. Identical thresholds to p26.
 *
 * Input is a UTC Date (the natural shape of TIMESTAMPTZ from Postgres).
 * The bucket is determined from the CT-localized hour/minute via
 * `getCTTime`, which uses Intl.DateTimeFormat — handles CDT/CST cleanly.
 */
export function getTimeOfDay(triggerUtc: Date): TimeOfDay {
  const { hour, minute } = getCTTime(triggerUtc);
  return getTimeOfDayFromCtHourMin(hour, minute);
}

/**
 * Time-of-day bucketing from a CT timestamp expressed as hours+min.
 * Exposed separately so cron handlers that already have the CT hour/min
 * can avoid a Date round-trip.
 */
export function getTimeOfDayFromCtHourMin(
  hour: number,
  minute: number,
): TimeOfDay {
  const h = hour + minute / 60;
  if (h < 9.5) return 'AM_open';
  if (h < 11.5) return 'MID';
  if (h < 12.5) return 'LUNCH';
  return 'PM';
}

/** Map ask-side fraction to the dominant-side label used in flow_quad. */
export function getDominantSide(askPct: number): 'ask' | 'bid' | 'mixed' {
  if (askPct >= 0.6) return 'ask';
  if (askPct <= 0.4) return 'bid';
  return 'mixed';
}

/**
 * Compose flow_quad from option type + ask-side fraction. Matches p26.
 */
export function buildFlowQuad(optionType: 'C' | 'P', askPct: number): string {
  const sideLabel = getDominantSide(askPct);
  const typeLabel = optionType === 'C' ? 'call' : 'put';
  return `${typeLabel}_${sideLabel}`;
}

/**
 * Mode B in-play gate — Python p26 requires `|strike/spot - 1| ≤ 0.10`
 * (the `in_play` mask). Far-OTM stock contracts on a Mode B ticker are
 * suppressed because the v4 detector's IV/delta thresholds are noisy
 * out there and the trade dynamics aren't lottery-shaped.
 */
const LOTTERY_MODE_B_IN_PLAY_PCT = 0.1;

/**
 * Classify a chain into Mode A, Mode B, or OUT_OF_UNIVERSE.
 *
 * Mode A (intraday 0DTE scalp): V3 ticker list ∪ {SPY, IWM}, DTE = 0,
 * ask% ≥ 0.52. No moneyness gate.
 *
 * Mode B (multi-day trend): EXTENDED list \ {SPY, IWM}, DTE 1-3,
 * ask% ≥ 0.52, AND |strike/spot - 1| ≤ 0.10 (the in_play gate from p26).
 *
 * Returns 'OUT_OF_UNIVERSE' when the chain doesn't fit either mode —
 * the cron filters those out before insertion. We keep them in the
 * record type for completeness so callers don't lose visibility into
 * why a fire was suppressed.
 */
export function classifyMode(
  ticker: string,
  dte: number,
  askPct: number,
  strike: number,
  spot: number,
): LotteryMode {
  if (askPct < LOTTERY_SPEC_V4.askPctMin) return 'OUT_OF_UNIVERSE';
  const tickerUpper = ticker.toUpperCase();
  // Mode A: V3 list + SPY + IWM, DTE = 0. No moneyness gate.
  if (
    dte === 0 &&
    (LOTTERY_V3_TICKERS as readonly string[]).includes(tickerUpper)
  ) {
    return 'A_intraday_0DTE';
  }
  // Mode B: extended list (excluding SPY/IWM), DTE 1-3, in-play.
  if (
    dte > 0 &&
    dte <= 3 &&
    (LOTTERY_EXTENDED_TICKERS as readonly string[]).includes(tickerUpper) &&
    tickerUpper !== 'SPY' &&
    tickerUpper !== 'IWM' &&
    spot > 0 &&
    Math.abs(strike / spot - 1) <= LOTTERY_MODE_B_IN_PLAY_PCT
  ) {
    return 'B_multi_day_DTE1_3';
  }
  return 'OUT_OF_UNIVERSE';
}

/**
 * RE-LOAD tag — fires when this fire's burst is ≥2× the prior fire's
 * burst AND entry price has dropped ≥30% since the prior fire on the
 * same chain. The SNDK 1175C 5/1 fire #4 archetype.
 */
export function isReload(
  burstRatioVsPrev: number | null,
  entryDropPctVsPrev: number | null,
): boolean {
  if (burstRatioVsPrev == null || entryDropPctVsPrev == null) return false;
  return burstRatioVsPrev >= 2 && entryDropPctVsPrev <= -30;
}

/**
 * Cheap-call-PM tag — the Phase 1 selection rule on top of RE-LOAD.
 * 18.9% historical lottery rate vs 9.1% on RE-LOAD baseline.
 */
export function isCheapCallPm(
  optionType: 'C' | 'P',
  entryPrice: number,
  tod: TimeOfDay,
): boolean {
  return optionType === 'C' && tod === 'PM' && entryPrice < 1;
}

// ============================================================
// Detector core
// ============================================================

/**
 * How a chain's detector is set up.
 *
 * `slice` takes a batch scan's ticks: the OI is fixed, the volume count starts
 * at the first pushed tick, and that tick's spot is `spotAtFirst`.
 *
 * `streaming` takes a live feed, every uncanceled print of one chain-day, and
 * picks its fires as the study's `streaming_fires` does
 * (scripts/_cumvol_engine.py), except that the OI is the largest seen so far,
 * not the whole day's. It builds the OI and the day's volume itself.
 * `scanEndsMs` is the day's `cronScanEnds` (lottery-tick-scan.ts), ascending.
 */
export type ChainDetectorConfig =
  | { mode: 'slice'; dte: number; oi: number; priorLastFireMs: number | null }
  | {
      mode: 'streaming';
      dte: number;
      scanEndsMs: readonly number[];
      /**
       * Whether a trigger at `triggerMs` may fire. Asked only about a trigger
       * every other rule lets through; one it refuses starts no cooldown.
       * Default: always.
       */
      canFire?: (triggerMs: number) => boolean;
    };

export type ChainDetectorEvent =
  | { kind: 'fire'; fire: LotteryFire; entryProvisional: boolean }
  /** An emitted fire, re-made with a later entry print. */
  | { kind: 'entry'; fire: LotteryFire };

export interface ChainDetector {
  /** Take the chain's next print, in `executedAt` order. */
  push(tick: OptionTradeTick): ChainDetectorEvent[];
  /**
   * Tell the detector the time: a fire that has waited `ENTRY_WAIT_MS` since
   * its trigger comes out with a provisional entry. Returns [] in `slice`: it
   * has no wall clock.
   */
  expire(nowMs: number): ChainDetectorEvent[];
  /**
   * No more prints: a waiting fire takes its trigger print as its entry, and a
   * provisional entry is final.
   */
  finish(): ChainDetectorEvent[];
}

/** The print's underlying spot, or null when it is missing or `<= 0`. */
function usableSpot(tick: OptionTradeTick): number | null {
  const spot = tick.underlyingPrice;
  return spot == null || spot <= 0 ? null : spot;
}

/** `fire` with `print` as its entry. */
function withEntry(fire: LotteryFire, print: OptionTradeTick): LotteryFire {
  return { ...fire, entryTimeCt: print.executedAt, entryPrice: print.price };
}

/**
 * The v4 detector as a stepper over one chain's prints for one day. A print
 * that passes every gate triggers a fire, which comes out once its entry is
 * known: the next print pushed, or at `finish()` the trigger print itself.
 * `streaming` doesn't wait that long (below).
 *
 * In `slice`, a fire whose entry price is not positive is dropped and starts
 * no cooldown. Its fires carry `alertSeq` 0 and `minutesSincePrevFire` 0:
 * numbering the run is the caller's job.
 *
 * In `streaming`:
 * - A print without a positive size and price is dropped, and is no fire's
 *   entry.
 * - A fire still waiting when `expire` finds it `ENTRY_WAIT_MS` old comes out
 *   with its trigger print as a provisional entry. The next print replaces
 *   that entry, in an `entry` event, if it executed at most
 *   `ENTRY_REPLACE_CAP_MS` after the trigger; if not, the entry is final.
 * - A fire's cooldown runs from its trigger, waiting or provisional included.
 * - The OI is the largest seen so far, and nothing fires while it is 0.
 * - The cumulative gate reads the day's volume inside the cron's reach, from
 *   7 min before the first scan end through the last, and 0 outside it.
 * - Prints before the chain's first usable spot count toward that volume, the
 *   OI and the 7-min slice behind `triggerVolToOiCum`. The window and its
 *   print count start at that spot.
 * - `triggerVolToOiCum` and `spotAtFirst` are those of the 7-min slice the
 *   cron would have read; `triggerVolToOiDay` is the day's.
 * - Every fire carries `alertSeq` 1 and `minutesSincePrevFire` 0.
 */
export function createChainDetector(
  config: ChainDetectorConfig,
): ChainDetector {
  const { dte } = config;
  // Null in `slice`.
  const streaming = config.mode === 'streaming' ? config : null;

  const windowMs = LOTTERY_WINDOW_MIN * 60 * 1000;
  const cooldownMs = LOTTERY_SPEC_V4.cooldownMin * 60 * 1000;
  const scanWindowMs = SCAN_WINDOW_MIN * 60 * 1000;

  // The span in which the cumulative gate counts: always in `slice`; in
  // `streaming` the cron's reach, which is empty on a day with no scan.
  const reachFromMs =
    streaming == null
      ? -Infinity
      : (streaming.scanEndsMs[0] ?? Infinity) - scanWindowMs;
  const reachToMs =
    streaming == null ? Infinity : (streaming.scanEndsMs.at(-1) ?? -Infinity);

  // The OI the gates divide by. `streaming` raises it as its prints come.
  let oi = config.mode === 'slice' ? config.oi : 0;
  // First-tick underlying spot: undefined until a print arrives, null when the
  // first one has none. Matches Python p14 `iloc[0]` exactly so the TS
  // detector can't silently emit fires on a stream Python would skip (per
  // feedback_no_silent_methodology_changes). `streaming` waits for a print
  // that has one.
  let spotAtFirst: number | null | undefined;
  // Seed from caller so the cooldown gate honors fires emitted in
  // prior cron invocations on the same chain.
  let lastFireTs = config.mode === 'slice' ? config.priorLastFireMs : null;
  // The triggered fire whose entry isn't known yet; its trigger print stands
  // in for the entry until the next print arrives.
  let waiting: LotteryFire | null = null;
  // `streaming`: the fire `expire` emitted with that stand-in, until the next
  // print. At most one of the two is set.
  let provisional: LotteryFire | null = null;

  // `streaming` only: the kept prints of the last 7 min, oldest first, for the
  // cron's slice. Apart from the window: it holds pre-spot prints too.
  const recent: OptionTradeTick[] = [];
  // The prints of the trailing 5-min window, oldest first, and their sums.
  const inWindow: OptionTradeTick[] = [];
  // Cumulative size (for cum vol/OI): every print pushed and not dropped.
  let cumVol = 0;
  let askSum = 0;
  let abSum = 0;
  let ivSum = 0;
  let ivCount = 0;
  let deltaSum = 0;
  let deltaCount = 0;
  let gammaSum = 0;
  let gammaCount = 0;
  let sizeSum = 0;
  let printCount = 0;

  const applyTick = (t: OptionTradeTick, sign: 1 | -1): void => {
    if (t.side === 'ask') askSum += sign;
    if (t.side === 'ask' || t.side === 'bid') abSum += sign;
    if (t.impliedVolatility != null) {
      ivSum += sign * t.impliedVolatility;
      ivCount += sign;
    }
    if (t.delta != null) {
      deltaSum += sign * t.delta;
      deltaCount += sign;
    }
    if (t.gamma != null) {
      gammaSum += sign * t.gamma;
      gammaCount += sign;
    }
    sizeSum += sign * t.size;
    printCount += sign;
  };

  /** Count the print in, and drop what has now left the window. */
  const advance = (cur: OptionTradeTick): void => {
    applyTick(cur, 1);
    inWindow.push(cur);
    const tsMs = cur.executedAt.getTime();

    // Pandas `rolling('5min')` is closed='right' = (t-5min, t], so a tick at
    // exactly t-5min is EXCLUDED. Hence `>=`, not `>`. The loop stops at the
    // print just added, at the latest: it is never 5 min older than itself.
    while (tsMs - inWindow[0]!.executedAt.getTime() >= windowMs) {
      applyTick(inWindow.shift()!, -1);
    }
  };

  /** `streaming`: raise the OI to the print's, and keep it for the slice. */
  const keep = (tick: OptionTradeTick): void => {
    if (tick.openInterest != null && tick.openInterest > oi) {
      oi = tick.openInterest;
    }
    recent.push(tick);
    // A later slice starts at most 7 min before its trigger, so nothing older
    // than that is read again. The loop stops at the print just added.
    const oldestMs = tick.executedAt.getTime() - scanWindowMs;
    while (recent[0]!.executedAt.getTime() < oldestMs) recent.shift();
  };

  /**
   * The `streaming` form of a fire triggered at `triggerMs`. What Take-It
   * learned on comes from the slice the cron would have read: from 7 min
   * before its first scan end at or after the trigger, up to the trigger. The
   * day's volume, which the gate read, goes in `triggerVolToOiDay`.
   */
  const asStreamingFire = (
    fire: LotteryFire,
    scanEndsMs: readonly number[],
    triggerMs: number,
  ): LotteryFire => {
    // A trigger that passed the cumulative gate is inside the reach, so a
    // scan end at or after it exists.
    const fromMs =
      scanEndsMs.find((endMs) => endMs >= triggerMs)! - scanWindowMs;
    let size = 0;
    let firstSpot: number | null = null;
    for (const print of recent) {
      if (print.executedAt.getTime() < fromMs) continue;
      size += print.size;
      firstSpot ??= usableSpot(print);
    }
    return {
      ...fire,
      triggerVolToOiCum: size / oi,
      triggerVolToOiDay: cumVol / oi,
      // The trigger print is in the slice and has a usable spot.
      spotAtFirst: firstSpot!,
      alertSeq: 1,
    };
  };

  /**
   * The fire this print triggers, with the print standing in as its own entry,
   * or null when a gate stops it.
   */
  const triggerAt = (cur: OptionTradeTick): LotteryFire | null => {
    if (dte > LOTTERY_SPEC_V4.dteMax || oi <= 0) return null;
    if (spotAtFirst == null) return null;
    if (printCount < LOTTERY_SPEC_V4.cntWindowMin) return null;

    const volToOiWindow = sizeSum / oi;
    if (volToOiWindow < LOTTERY_SPEC_V4.volToOiWindowMin) return null;

    const tsMs = cur.executedAt.getTime();
    const inReach = tsMs >= reachFromMs && tsMs <= reachToMs;
    const volToOiCum = (inReach ? cumVol : 0) / oi;
    if (volToOiCum < LOTTERY_SPEC_V4.volToOiCumMin) return null;

    if (ivCount === 0) return null;
    const ivMean = ivSum / ivCount;
    if (ivMean < LOTTERY_SPEC_V4.ivMin) return null;

    if (deltaCount === 0) return null;
    const deltaMean = deltaSum / deltaCount;
    if (Math.abs(deltaMean) < LOTTERY_SPEC_V4.absDeltaMin) return null;

    if (abSum === 0) return null;
    const askPct = askSum / abSum;
    if (askPct < LOTTERY_SPEC_V4.askPctMin) return null;

    // Cooldown gate.
    if (lastFireTs != null && tsMs - lastFireTs < cooldownMs) return null;

    // Per-fire spot — captured from the trigger tick so successive
    // fires on the same chain carry their own underlying anchor for
    // cross-fire Δ computations. Same rule as for the first tick, so a
    // tick without a spot can't emit a fire.
    const spotAtTrigger = usableSpot(cur);
    if (spotAtTrigger == null) return null;

    if (streaming?.canFire?.(tsMs) === false) return null;

    const fire: LotteryFire = {
      triggerTimeCt: cur.executedAt,
      entryTimeCt: cur.executedAt,
      entryPrice: cur.price,
      triggerVolToOiWindow: volToOiWindow,
      triggerVolToOiCum: volToOiCum,
      triggerVolToOiDay: null,
      triggerIv: ivMean,
      triggerDelta: deltaMean,
      // Mean gamma over the same window. NULL when no tick carried
      // a gamma value (older raw_payloads). Not part of any v4 gate
      // — informational, used for the gamma_at_trigger snapshot
      // column + combined_score's gamma bonus.
      triggerGamma: gammaCount > 0 ? gammaSum / gammaCount : null,
      triggerAskPct: askPct,
      triggerWindowPrints: printCount,
      triggerWindowSize: sizeSum,
      openInterest: oi,
      spotAtFirst,
      spotAtTrigger,
      alertSeq: 0,
      minutesSincePrevFire: 0,
    };
    return streaming == null
      ? fire
      : asStreamingFire(fire, streaming.scanEndsMs, tsMs);
  };

  /**
   * Give the waiting fire its entry: `next`, the print after its trigger, or
   * without one the trigger print. A fire whose entry has no positive price
   * never happened, so it starts no cooldown.
   */
  const settle = (
    next?: OptionTradeTick,
    entryProvisional = false,
  ): ChainDetectorEvent[] => {
    if (waiting == null) return [];
    const fire = next == null ? waiting : withEntry(waiting, next);
    waiting = null;
    if (fire.entryPrice <= 0) return [];
    lastFireTs = fire.triggerTimeCt.getTime();
    return [{ kind: 'fire', fire, entryProvisional }];
  };

  /** `next`, the print after a provisional entry, replaces it inside the cap. */
  const replaceEntry = (
    fire: LotteryFire,
    next: OptionTradeTick,
  ): ChainDetectorEvent[] => {
    provisional = null;
    const sinceTriggerMs =
      next.executedAt.getTime() - fire.triggerTimeCt.getTime();
    if (sinceTriggerMs > ENTRY_REPLACE_CAP_MS) return [];
    return [{ kind: 'entry', fire: withEntry(fire, next) }];
  };

  return {
    push(tick) {
      // `streaming` applies the study loader's size and price filters; the
      // caller has dropped canceled and repeated prints.
      if (streaming != null && !(tick.size > 0 && tick.price > 0)) return [];
      // Resolve before evaluating. A waiting fire takes this print as its entry,
      // and a provisional one does inside the cap. Whether a waiting fire stands
      // decides this print's cooldown.
      const events =
        provisional == null ? settle(tick) : replaceEntry(provisional, tick);
      cumVol += tick.size;
      if (streaming != null) keep(tick);
      if (spotAtFirst === undefined) {
        const spot = usableSpot(tick);
        // The chain's ticks start at its first usable spot in `streaming`.
        if (streaming != null && spot == null) return events;
        spotAtFirst = spot;
      }
      advance(tick);
      waiting = triggerAt(tick);
      return events;
    },
    expire(nowMs) {
      // `slice` has no wall clock.
      if (streaming == null || waiting == null) return [];
      if (nowMs - waiting.triggerTimeCt.getTime() < ENTRY_WAIT_MS) return [];
      provisional = waiting;
      return settle(undefined, true);
    },
    finish: () => settle(),
  };
}

/**
 * Run the v4 detector on a single chain's per-tick stream for one day.
 *
 * Returns all qualifying fires (cooldown-filtered). Caller is responsible
 * for filtering canceled trades and price>0 before passing in.
 *
 * NOTE on tick ordering: ticks must be sorted by executedAt ascending.
 * The function does not re-sort because the cron passes pre-sorted rows
 * straight from a Postgres ORDER BY.
 *
 * `priorLastFireMs` (required; `null` when the chain has no earlier fire)
 * seeds the cooldown gate from a fire that landed before the current tick
 * window — used by the cron handler to persist the 5-min cooldown across
 * invocations. Without a seed, a 1-min cron with a 7-min scan window
 * re-qualifies the next available tick each run and emits a duplicate fire
 * with a slightly later timestamp, so a caller that omits it doesn't compile.
 */
export function detectChainFires(
  ticks: OptionTradeTick[],
  oi: number,
  dte: number,
  priorLastFireMs: number | null,
): LotteryFire[] {
  // Early returns for chains that can't fire; the stepper applies the same
  // DTE, OI and first-spot rules.
  if (dte > LOTTERY_SPEC_V4.dteMax || oi <= 0) return [];
  if (ticks.length < LOTTERY_SPEC_V4.cntWindowMin) return [];
  if (usableSpot(ticks[0]!) == null) return [];

  const detector = createChainDetector({
    mode: 'slice',
    dte,
    oi,
    priorLastFireMs,
  });
  const events = ticks.flatMap((tick) => detector.push(tick));
  events.push(...detector.finish());
  const fires = events
    .filter((event) => event.kind === 'fire')
    .map((event) => event.fire);

  // Tag alert_seq + minutes_since_prev_fire.
  for (let k = 0; k < fires.length; k++) {
    const f = fires[k]!;
    f.alertSeq = k + 1;
    if (k === 0) {
      f.minutesSincePrevFire = 0;
    } else {
      const prev = fires[k - 1]!;
      f.minutesSincePrevFire =
        (f.triggerTimeCt.getTime() - prev.triggerTimeCt.getTime()) / 60_000;
    }
  }
  return fires;
}

// ============================================================
// Per-fire enrichment (RE-LOAD, cheap-call-PM, mode, flow_quad, tod)
// ============================================================

/**
 * Enrich a chain's bare fires with per-fire discriminators. Caller
 * provides the trading date (CT) and the contract metadata that doesn't
 * vary by fire. The returned records are ready to insert into
 * lottery_finder_fires verbatim (modulo the macro snapshot, which is
 * attached separately by the cron handler).
 *
 * Notes on RE-LOAD computation: burstRatio + entryDrop are computed
 * within the chain's own fire stream — they are NULL on alertSeq=1.
 */
export function enrichFires(
  fires: LotteryFire[],
  meta: {
    date: string;
    optionChainId: string;
    underlyingSymbol: string;
    optionType: 'C' | 'P';
    strike: number;
    expiry: string;
    dte: number;
  },
): LotteryFireRecord[] {
  const out: LotteryFireRecord[] = [];
  for (let i = 0; i < fires.length; i++) {
    const f = fires[i]!;
    const prev = i > 0 ? fires[i - 1]! : null;
    const burstRatioVsPrev =
      prev && prev.triggerWindowSize > 0
        ? f.triggerWindowSize / prev.triggerWindowSize
        : null;
    const entryDropPctVsPrev =
      prev && prev.entryPrice > 0
        ? ((f.entryPrice - prev.entryPrice) / prev.entryPrice) * 100
        : null;

    const tod = getTimeOfDay(f.triggerTimeCt);
    const flowQuad = buildFlowQuad(meta.optionType, f.triggerAskPct);
    const mode = classifyMode(
      meta.underlyingSymbol,
      meta.dte,
      f.triggerAskPct,
      meta.strike,
      f.spotAtFirst,
    );
    const reloadTagged = isReload(burstRatioVsPrev, entryDropPctVsPrev);
    const cheapCallPmTagged = isCheapCallPm(meta.optionType, f.entryPrice, tod);

    out.push({
      ...f,
      ...meta,
      mode,
      flowQuad,
      tod,
      reloadTagged,
      cheapCallPmTagged,
      burstRatioVsPrev,
      entryDropPctVsPrev,
    });
  }
  return out;
}
