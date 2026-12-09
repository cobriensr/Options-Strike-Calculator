/**
 * useGexStrikeExpiry — fetches per-strike GEX for SPY, QQQ, SPX, NDX
 * from /api/gex-strike-expiry, one call per ticker, in parallel, each
 * settling on its own.
 *
 * Live mode (no `at` arg): polls every POLL_INTERVALS.STRIKE_BATTLE_MAP
 * during market hours. The uw-stream daemon UPSERTs WS pushes
 * continuously, so each poll picks up the latest minute snapshot.
 *
 * Snapshot mode (`at='YYYY-MM-DDTHH:mm:ssZ'`): one-shot fetch using
 * the `at` query parameter — used by the historical scrubber. No
 * polling because the past doesn't change.
 *
 * A round for a new key (date or minute) aborts the one in flight and the
 * older round's answer is ignored, so whichever key was requested last is the
 * one on screen. A poll tick or a refresh for the same key waits for the round
 * in flight instead, so a hung request times out and counts as a miss. An
 * abort is not counted as a miss.
 *
 * Owner-or-guest: matches the API endpoint's auth tier. Public
 * visitors get 401 and the hook stays idle without surfacing a
 * user-visible error.
 *
 * StrikeBattleMap is the active consumer of the multi-ticker shape.
 * The former SPX-only sibling (`useGexStrikeExpirySpx`) was retired
 * in Phase 5 of the GEX Landscape 1-min GexBot rebuild — GexLandscape
 * now reads from /api/gex-landscape via useGexLandscapeData and no
 * longer needs a separate per-strike polling hook.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { POLL_INTERVALS } from '../constants';
import { captureUnlessAuth } from '../lib/sentry-helpers';
import { getErrorMessage } from '../utils/error';
import { getAccessMode } from '../utils/auth';
import { usePolling } from './usePolling';

// Ticker set + row shape mirror api/_lib/db-gex-strike-expiry.ts.

export type GexStrikeExpiryTicker = 'SPY' | 'QQQ' | 'SPX' | 'NDX';

export interface GexStrikeExpiryRow {
  ticker: GexStrikeExpiryTicker;
  expiry: string;
  strike: number;
  ts_minute: string;
  price: number | null;
  call_gamma_oi: number | null;
  put_gamma_oi: number | null;
  call_charm_oi: number | null;
  put_charm_oi: number | null;
  call_vanna_oi: number | null;
  put_vanna_oi: number | null;
  call_gamma_vol: number | null;
  put_gamma_vol: number | null;
  call_charm_vol: number | null;
  put_charm_vol: number | null;
  call_vanna_vol: number | null;
  put_vanna_vol: number | null;
  call_gamma_ask_vol: number | null;
  call_gamma_bid_vol: number | null;
  put_gamma_ask_vol: number | null;
  put_gamma_bid_vol: number | null;
  call_charm_ask_vol: number | null;
  call_charm_bid_vol: number | null;
  put_charm_ask_vol: number | null;
  put_charm_bid_vol: number | null;
  call_vanna_ask_vol: number | null;
  call_vanna_bid_vol: number | null;
  put_vanna_ask_vol: number | null;
  put_vanna_bid_vol: number | null;
  /**
   * Per-strike Δ% over the 1/5/10/15/30m windows, computed server-side
   * via SQL `LAG()` over `ws_gex_strike_expiry.ts_minute`. Values are
   * percent (e.g. `5` for +5%), matching the legacy client-side
   * `computeDeltaMap` convention. `null` when no comparable prior row
   * exists inside the lookback window.
   */
  gamma_delta_1m: number | null;
  gamma_delta_5m: number | null;
  gamma_delta_10m: number | null;
  gamma_delta_15m: number | null;
  gamma_delta_30m: number | null;
}

export interface GexStrikeExpiryResponse {
  ticker: GexStrikeExpiryTicker;
  expiry: string;
  at: string | null;
  rows: GexStrikeExpiryRow[];
  /**
   * Every distinct `ts_minute` value for (ticker, expiry), ascending.
   * Surfaced by the API to power scrub-control prev/next navigation in
   * the GexLandscape consumer (see useGexLandscapeData).
   */
  timestamps: string[];
  asOf: string;
}

export interface UseGexStrikeExpiryReturn {
  /** Per-ticker latest payload, or null until first successful fetch. */
  data: Record<GexStrikeExpiryTicker, GexStrikeExpiryResponse | null>;
  loading: boolean;
  /**
   * Summary error string, or `null` when every ticker fetch succeeded.
   * Names the failed tickers so the UI can localize the cause without
   * having to dig into `errors`. Format: `'Partial fetch failure: SPX'`
   * (single) or `'Partial fetch failure: SPX, NDX'` (multiple).
   */
  error: string | null;
  /**
   * Per-ticker error, or `null` when that ticker's fetch succeeded.
   * Lets per-ticker consumers (GexLandscape) render a tab-scoped error
   * instead of the global "Partial fetch failure" — so SPX no longer
   * shows a red banner when only NDX failed.
   */
  errors: Record<GexStrikeExpiryTicker, string | null>;
  refresh: () => void;
}

const TICKERS: readonly GexStrikeExpiryTicker[] = [
  'SPY',
  'QQQ',
  'SPX',
  'NDX',
] as const;

function emptyData(): Record<
  GexStrikeExpiryTicker,
  GexStrikeExpiryResponse | null
> {
  return { SPY: null, QQQ: null, SPX: null, NDX: null };
}

function emptyErrors(): Record<GexStrikeExpiryTicker, string | null> {
  return { SPY: null, QQQ: null, SPX: null, NDX: null };
}

function emptyFailCounts(): Record<GexStrikeExpiryTicker, number> {
  return { SPY: 0, QQQ: 0, SPX: 0, NDX: 0 };
}

// Per-fetch timeout. 30s covers ~p95 of API latency after the server
// added a 6s per-attempt SQL ceiling + retry (see api/_lib/db.ts
// withDbRetry). 8s was too tight when Neon's serverless HTTP path
// hit intermittent cold-connection hangs — produced 50%+ user-visible
// failures even though the SQL itself ran in ~230ms.
const FETCH_TIMEOUT_MS = 30_000;

// Don't surface a transient single-poll miss as an error. The GEX
// Landscape polls every 30s; one timeout is invisible noise the user
// shouldn't see flashed as a red banner. The 2nd consecutive failure
// means real degradation worth showing.
const FAIL_GRACE_COUNT = 2;

async function fetchOne(
  ticker: GexStrikeExpiryTicker,
  expiry: string,
  at: string | null,
  signal: AbortSignal,
): Promise<GexStrikeExpiryResponse | null> {
  const qs = new URLSearchParams({ ticker, expiry });
  if (at) qs.set('at', at);
  const res = await fetch(`/api/gex-strike-expiry?${qs.toString()}`, {
    credentials: 'same-origin',
    signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
  });
  if (!res.ok) {
    // 401 for anon visitors is expected and non-fatal — the hook
    // returns nulls and the section renders an empty/auth-prompt state.
    if (res.status === 401) return null;
    throw new Error(`gex-strike-expiry ${ticker}: HTTP ${res.status}`);
  }
  return (await res.json()) as GexStrikeExpiryResponse;
}

export function useGexStrikeExpiry(
  marketOpen: boolean,
  expiry: string,
  at: string | null = null,
): UseGexStrikeExpiryReturn {
  const accessMode = getAccessMode();
  const [data, setData] =
    useState<Record<GexStrikeExpiryTicker, GexStrikeExpiryResponse | null>>(
      emptyData,
    );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] =
    useState<Record<GexStrikeExpiryTicker, string | null>>(emptyErrors);
  const mountedRef = useRef(true);
  // The round in flight, with the key (expiry, at) it asks for. A round for a
  // different key aborts it, and so does unmount, so whichever key was
  // requested last wins and a late answer from an older one cannot clobber
  // it. A trigger for the SAME key (a poll tick, a refresh) does not: it
  // returns and lets that round finish. Aborting it would also be wrong in
  // the worst case. The request timeout equals the poll interval, so a poll
  // that aborted a round just before its timeout fired meant a hung endpoint
  // was never counted as a miss and no error ever surfaced. Left alone, the
  // hung round times out and counts.
  const inFlightRef = useRef<{
    key: string;
    ctrl: AbortController;
  } | null>(null);

  // Per-ticker consecutive-failure counter. Only surfaces an error once
  // the same ticker fails FAIL_GRACE_COUNT polls in a row, so a single
  // transient Neon hang doesn't flash a red banner on the user.
  const failsRef =
    useRef<Record<GexStrikeExpiryTicker, number>>(emptyFailCounts());

  const fetchAll = useCallback(async () => {
    const key = `${expiry}|${at ?? ''}`;
    const inFlight = inFlightRef.current;
    if (inFlight !== null && inFlight.key === key) return;
    inFlight?.ctrl.abort();
    const ctrl = new AbortController();
    inFlightRef.current = { key, ctrl };

    try {
      // Each ticker settles on its own and keeps its name, so the walk below
      // needs no index back into TICKERS. The two handlers catch every
      // rejection, so this never rejects either.
      const results = await Promise.all(
        TICKERS.map((ticker) =>
          fetchOne(ticker, expiry, at, ctrl.signal).then(
            (value) => ({ ticker, ok: true as const, value }),
            (reason: unknown) => ({ ticker, ok: false as const, reason }),
          ),
        ),
      );

      // Unmounted or superseded by a newer round while in flight: bail before
      // touching state or the failure counters (an aborted fetch is not a miss).
      if (!mountedRef.current || ctrl.signal.aborted) return;

      const next = emptyData();
      const nextErrors = emptyErrors();
      const erroredTickers: GexStrikeExpiryTicker[] = [];
      for (const result of results) {
        const { ticker } = result;
        if (result.ok) {
          next[ticker] = result.value;
          failsRef.current[ticker] = 0;
        } else {
          failsRef.current[ticker] += 1;
          if (failsRef.current[ticker] >= FAIL_GRACE_COUNT) {
            erroredTickers.push(ticker);
            nextErrors[ticker] = getErrorMessage(result.reason);
          }
        }
      }

      // Merge: keep the previous payload for tickers we just failed
      // on so the user sees stale-but-rendered data instead of empties.
      setData((prev) => {
        const merged = { ...prev };
        for (const t of TICKERS) {
          const r = next[t];
          if (r !== null || failsRef.current[t] === 0) merged[t] = r;
        }
        return merged;
      });
      setErrors(nextErrors);
      setError(
        erroredTickers.length > 0
          ? `Partial fetch failure: ${erroredTickers.join(', ')}`
          : null,
      );
    } catch (err) {
      // Superseded or unmounted (both abort this round's controller): expected,
      // so nothing is reported and no state is touched. Everything else is
      // operator-visible.
      if (ctrl.signal.aborted) return;
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        captureUnlessAuth(err, {
          tags: { context: 'gex_strike_expiry_outer' },
        });
      }
      setError(getErrorMessage(err));
    } finally {
      // Only the round still in flight clears the marker and loading: a
      // superseded round's finish must not, a newer round owns them. Clearing
      // the marker here (on every path) is what lets the next trigger start.
      // Unmount nulls the marker, so a round that reaches this block is still
      // mounted.
      if (inFlightRef.current?.ctrl === ctrl) {
        inFlightRef.current = null;
        setLoading(false);
      }
    }
  }, [expiry, at]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inFlightRef.current?.ctrl.abort();
      inFlightRef.current = null;
    };
  }, []);

  // Eager mount fetch — usePolling only schedules the recurring tick.
  useEffect(() => {
    if (accessMode === 'public') {
      setLoading(false);
      return;
    }

    void fetchAll();
  }, [accessMode, fetchAll]);

  // Snapshot mode (`at`) is static — no polling. Public access stays idle.
  usePolling(() => void fetchAll(), POLL_INTERVALS.STRIKE_BATTLE_MAP, [
    accessMode !== 'public',
    marketOpen,
    !at,
  ]);

  const refresh = useCallback(() => {
    setLoading(true);
    void fetchAll();
  }, [fetchAll]);

  return { data, loading, error, errors, refresh };
}
