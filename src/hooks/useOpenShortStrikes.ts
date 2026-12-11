/**
 * useOpenShortStrikes — the trader's open short SPX strikes, for the GEXBot
 * level ladder, from `GET /api/positions?readonly=1`.
 *
 * Spec: docs/superpowers/specs/gexbot-level-ladder-2026-11-22.md, "Open
 * positions (phase 4)".
 *
 * The read-only mode answers from today's newest paperMoney CSV upload when
 * there is one (`source: 'paperMoney'`, the upload's `fetchTime`), otherwise
 * from Schwab (`source: 'schwab'`, the current CT minute), and saves nothing,
 * so polling it cannot overwrite an upload or change what analyze reads. The
 * request sends no `?spx=`: that fed only the saved row, so a spot tick never
 * causes a request.
 *
 * The caller gates it with `enabled` (owner, market open), so a guest never
 * calls an owner-only endpoint. It is deliberately not gated on the
 * calculator's backtest mode: positions and levels are live whatever time the
 * calculator is set to.
 *
 * Reads, each numbered:
 *  - the enable edge (mount while enabled, or `enabled` turning true), which
 *    first drops every held answer: `usePolling` never calls its function when
 *    its gate flips, so without this read a tab left open overnight would show
 *    yesterday's legs as open until the first poll, or all day if that poll
 *    got a 401 (the same fix `useGexbotData` got in 107ce34be);
 *  - every `LADDER_POSITIONS_POLL_MS` while enabled;
 *  - `refresh()`, the panel's "Refresh positions" button.
 * A new read aborts the one in flight (R6), and unmount or `enabled` turning
 * false aborts it too. Only the newest read applies its answer, so a slow
 * poll can't bring back a leg the trader closed and then refreshed past, and
 * an answer that lands after its read was abandoned changes nothing.
 *
 * Any failure keeps the last good answer, including an empty one, and sets
 * `unavailable`: a non-2xx status (a 401 when Schwab is logged out), no
 * response at all, a 200 that is not JSON, or a body that fails the schema
 * (the last two are reported to Sentry once, not once per poll).
 *
 * Nothing held from another ET date is shown. The answer carries the ET date
 * it landed on, and a failure the date it happened on; at every render an
 * answer or failure from another date reads as nothing held (no strikes, no
 * source or time, not unavailable), so a tab left open past midnight shows
 * nothing of the last session until the next enable edge. Within today's
 * answer, a leg whose `expiration` is not today's ET date is dropped as well.
 *
 * `refreshed` confirms a press. Re-reading a paperMoney CSV usually finds the
 * same legs under the same upload time, so nothing on screen changes and the
 * trader can't tell the press worked. It is true for `REFRESH_CONFIRM_MS`
 * after a good answer lands for a read the trader pressed for. Only
 * `refresh()` arms it: the minute poll and the enable-edge read never confirm.
 * A press then waits for the newest read, whichever read that is: a poll that
 * overtakes it aborts the press's read, and the poll's good answer confirms
 * the press. A read that was abandoned never confirms and never ends the
 * wait, and a failed newest read ends it, so a good poll after a failed press
 * confirms nothing. A failed newest read also drops a confirmation that is
 * showing (a poll can fail inside the five seconds), so "Positions checked" is
 * never on screen beside "Open positions unavailable"; a good poll inside the
 * window neither clears nor extends it. A new press drops a showing
 * confirmation at once, and `enabled` turning false drops the wait and the
 * confirmation.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';

import type {
  LadderStrikeInput,
  ShortSide,
} from '../components/Gexbot/level-ladder/types';
import { claimReport, summarizeZodIssues } from '../lib/response-guard';
import { captureUnlessAuth } from '../lib/sentry-helpers';
import { getErrorMessage } from '../utils/error';
import { getETToday } from '../utils/timezone';
import { usePolling } from './usePolling';

/** How often the open positions are read while enabled (owner, 2026-11-26). */
export const LADDER_POSITIONS_POLL_MS = 60_000;

/** How long `refreshed` stays true after a press's read lands (owner, 2026-12-11). */
export const REFRESH_CONFIRM_MS = 5_000;

const POSITIONS_URL = '/api/positions?readonly=1';

// The response is `api/positions.ts`'s plain-GET body plus `source`
// (`handleReadonlyFetch`, `PositionLeg` in `api/_lib/db-positions.ts`). Only
// the fields the hook reads are listed: an additive server field can't break
// it, and a malformed leg rejects the whole payload, since a partly read
// position list would misstate what is open.
const legSchema = z.object({
  putCall: z.enum(['PUT', 'CALL']),
  strike: z.number(),
  expiration: z.string(),
  quantity: z.number(),
});

const positionsResponseSchema = z.object({
  positions: z.object({ legs: z.array(legSchema) }),
  /** The CT minute the answer is for, "HH:MM". */
  fetchTime: z.string(),
  source: z.enum(['paperMoney', 'schwab']),
});

/** Where the held answer came from. */
export type OpenPositionsSource = z.infer<
  typeof positionsResponseSchema
>['source'];

/** A short leg as held: its strike, and the date it expires on. */
interface HeldShort {
  side: ShortSide;
  strike: number;
  expiration: string;
}

/** The last good answer since the enable edge. */
interface HeldAnswer {
  /** The ET date the answer landed on; another date's answer is not shown. */
  date: string;
  source: OpenPositionsSource;
  fetchTime: string;
  shorts: HeldShort[];
}

interface Held {
  /** Null until a good answer lands after the enable edge. */
  answer: HeldAnswer | null;
  /**
   * The ET date of the latest read's failure; null while the latest read is
   * good. A good answer replaces it with null, and another date's failure is
   * not shown.
   */
  failedOn: string | null;
}

const NOTHING_HELD: Held = { answer: null, failedOn: null };
const NO_STRIKES: readonly LadderStrikeInput[] = [];

export interface UseOpenShortStrikesResult {
  /**
   * The open short legs, expiring today, as the ladder's strike input. Empty
   * for a flat CSV, before the first good answer, and while disabled with
   * nothing held; the ladder shows its candidates exactly when this is empty.
   */
  strikes: readonly LadderStrikeInput[];
  /** Where the held answer came from; null with no good answer held. */
  source: OpenPositionsSource | null;
  /**
   * The CT minute the held answer is for, "HH:MM": the upload's minute for a
   * CSV, the read's for Schwab. Null with no good answer held.
   */
  fetchTime: string | null;
  /** The latest read failed; `strikes` is the last good answer, if any. */
  unavailable: boolean;
  /**
   * True for `REFRESH_CONFIRM_MS` after a good answer lands for a `refresh()`
   * press. The poll and the enable-edge read never set it.
   */
  refreshed: boolean;
  /** Read now ("Refresh positions"). Does nothing while not enabled. */
  refresh: () => void;
}

export function useOpenShortStrikes({
  enabled,
}: {
  enabled: boolean;
}): UseOpenShortStrikesResult {
  const [held, setHeld] = useState<Held>(NOTHING_HELD);
  const [refreshed, setRefreshed] = useState(false);
  // Number of the newest read; bumped when a read is abandoned as well, so an
  // answer that still lands for it is ignored.
  const readNo = useRef(0);
  const inFlight = useRef<AbortController | null>(null);
  // Report latch for a body that keeps failing (see claimReport).
  const reported = useRef<string | null>(null);
  // A press is waiting for the newest read's answer. Armed by `refresh()`
  // alone; a good newest read confirms it, a failed one ends it.
  const pressWaiting = useRef(false);
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Drops the confirmation now: its timer and the flag.
  const dropConfirmation = useCallback(() => {
    if (confirmTimer.current != null) clearTimeout(confirmTimer.current);
    confirmTimer.current = null;
    setRefreshed(false);
  }, []);

  const read = useCallback(async () => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    readNo.current += 1;
    const thisRead = readNo.current;
    const isNewest = () => readNo.current === thisRead;

    // Only the newest read gets here (every call follows an `isNewest()`
    // check), so a failure here is the failure of the read the press waits on.
    // It ends the wait and drops a confirmation still showing, so "Positions
    // checked" is never on screen beside "Open positions unavailable".
    const fail = () => {
      pressWaiting.current = false;
      dropConfirmation();
      const failedOn = getETToday();
      setHeld((prev) =>
        prev.failedOn === failedOn ? prev : { answer: prev.answer, failedOn },
      );
    };
    // A bad 2xx body is handled like a failed read; reported once per run of
    // bad answers, not once per poll.
    const rejectBody = (report: Error, detail: Record<string, unknown>) => {
      if (claimReport(reported, 'positions')) {
        captureUnlessAuth(report, { contexts: { openShortStrikes: detail } });
      }
      fail();
    };

    let res: Response;
    try {
      res = await fetch(POSITIONS_URL, {
        credentials: 'include',
        signal: controller.signal,
      });
    } catch {
      // Aborted (superseded, disabled, unmounted) or no response at all.
      if (isNewest()) fail();
      return;
    }
    if (!isNewest()) return;
    if (!res.ok) {
      // 401 (Schwab logged out), 429, 5xx: the server already counted them.
      fail();
      return;
    }

    let json: unknown;
    try {
      json = await res.json();
    } catch (err) {
      if (!isNewest()) return;
      rejectBody(new Error('positions response was not JSON'), {
        detail: getErrorMessage(err),
      });
      return;
    }
    if (!isNewest()) return;

    const parsed = positionsResponseSchema.safeParse(json);
    if (!parsed.success) {
      rejectBody(
        new Error('positions response failed schema validation'),
        summarizeZodIssues(parsed.error.issues),
      );
      return;
    }
    reported.current = null;
    const { positions, source, fetchTime } = parsed.data;
    setHeld({
      answer: {
        date: getETToday(),
        source,
        fetchTime,
        shorts: positions.legs
          .filter((l) => l.quantity < 0)
          .map((l) => ({
            side: l.putCall === 'CALL' ? 'call' : 'put',
            strike: l.strike,
            expiration: l.expiration,
          })),
      },
      failedOn: null,
    });
    if (pressWaiting.current) {
      pressWaiting.current = false;
      setRefreshed(true);
      confirmTimer.current = setTimeout(dropConfirmation, REFRESH_CONFIRM_MS);
    }
  }, [dropConfirmation]);

  // The enable edge: drop what is held, then read at once. The cleanup (enabled
  // turning false, unmount) abandons the read in flight and drops the wait and
  // the confirmation, timer included.
  useEffect(() => {
    if (!enabled) return;
    setHeld(NOTHING_HELD);
    void read();
    return () => {
      readNo.current += 1;
      inFlight.current?.abort();
      inFlight.current = null;
      pressWaiting.current = false;
      dropConfirmation();
    };
  }, [enabled, read, dropConfirmation]);

  const refresh = useCallback(() => {
    if (!enabled) return;
    pressWaiting.current = true;
    dropConfirmation();
    void read();
  }, [enabled, read, dropConfirmation]);

  // The poll reads without arming a press: it never confirms by itself.
  const poll = useCallback(() => {
    void read();
  }, [read]);

  usePolling(poll, LADDER_POSITIONS_POLL_MS, [enabled]);

  // Today's ET date at render, so a held answer carried past midnight stops
  // showing as yesterday's, stamp and failure included, without waiting for a
  // new read.
  const today = getETToday();
  const answer = held.answer?.date === today ? held.answer : null;
  const unavailable = held.failedOn === today;
  const strikes = useMemo(
    () =>
      answer == null
        ? NO_STRIKES
        : answer.shorts
            .filter((s) => s.expiration.slice(0, 10) === today)
            .map(({ side, strike }) => ({ side, strike })),
    [answer, today],
  );

  return useMemo(
    () => ({
      strikes,
      source: answer?.source ?? null,
      fetchTime: answer?.fetchTime ?? null,
      unavailable,
      refreshed,
      refresh,
    }),
    [strikes, answer, unavailable, refreshed, refresh],
  );
}
