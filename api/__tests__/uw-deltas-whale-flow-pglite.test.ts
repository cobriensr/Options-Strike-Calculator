// @vitest-environment node

/**
 * REAL-SQL test for the whale flow positioning (`computeWhaleFlowPositioning`).
 * The query runs in pglite (Postgres in WASM) against a `ws_flow_alerts` built
 * from the real migration (#108). The mocked tests in uw-deltas.test.ts hand
 * back the sums after the SQL has done its arithmetic, so none of them can see
 * a wrong ticker label, an off-by-one expiry bound or a swapped C/P filter.
 *
 * The signal moved from the REST `flow_alerts` table (the retired
 * `fetch-flow-alerts` cron, which asked UW for SPXW, 0 to 1 DTE) to the
 * websocket table. The websocket carries every ticker and every expiry, so the
 * query now carries the filters the cron's request used to apply:
 *
 *   - `ticker = 'SPXW'`: the label UW gives the SPXW chain on this channel
 *     (measured in production on 2026-12-14: 16,454 SPXW-chain rows, and the
 *     SPX-root monthlies stored as `SPX`). A wrong label sums to 0 and the
 *     function returns null with no error, so it needs real SQL to catch;
 *   - `expiry >= <ET date>` and `expiry <= <ET date> + 1 day`: plain calendar
 *     arithmetic, no market calendar. On a Friday the bound is Saturday, so
 *     only Friday expiries count and a Monday expiry does not.
 *
 * The session runs in America/Chicago, not Neon's UTC: nothing here may depend
 * on the session time zone.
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
vi.mock('../_lib/logger.js', () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn() },
}));

import { computeWhaleFlowPositioning } from '../_lib/uw-deltas.js';

beforeAll(async () => {
  pg = new PGlite();
  await pg.query("SET TIME ZONE 'America/Chicago'");
  await applyMigration(pg, 108);
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.exec('DELETE FROM ws_flow_alerts');
});

const M = 1_000_000;

// Friday 2026-10-30 is EDT (the clocks go back on Sunday 11-01): the 09:30 ET
// cash open is 13:30Z, and FRIDAY_NOW is 11:00 ET.
const FRIDAY = '2026-10-30';
const FRIDAY_OPEN = '2026-10-30T13:30:00Z';
const FRIDAY_NOW = new Date('2026-10-30T15:00:00Z');
const AT_FRIDAY_MORNING = '2026-10-30T14:00:00Z';

interface Alert {
  readonly ticker?: string;
  readonly type: 'C' | 'P';
  readonly premium: number | null;
  readonly createdAt: string;
  readonly expiry: string;
}

/** One `ws_flow_alerts` row; the ticker defaults to the SPXW label. */
async function seed(...alerts: Alert[]): Promise<void> {
  for (const a of alerts) {
    const ticker = a.ticker ?? 'SPXW';
    await pg.query(
      `INSERT INTO ws_flow_alerts
         (ws_alert_id, ticker, option_chain, expiry, strike, option_type,
          created_at, total_premium, raw_payload)
       VALUES (
         gen_random_uuid(), $1, $2, $3::date, 7000, $4, $5::timestamptz, $6,
         '{}'::jsonb)`,
      [ticker, `${ticker}-chain`, a.expiry, a.type, a.createdAt, a.premium],
    );
  }
}

describe('computeWhaleFlowPositioning (real SQL)', () => {
  it('sums C into call premium and P into put premium', async () => {
    await seed(
      {
        type: 'C',
        premium: 6 * M,
        createdAt: AT_FRIDAY_MORNING,
        expiry: FRIDAY,
      },
      {
        type: 'C',
        premium: 2 * M,
        createdAt: AT_FRIDAY_MORNING,
        expiry: FRIDAY,
      },
      {
        type: 'P',
        premium: 3 * M,
        createdAt: AT_FRIDAY_MORNING,
        expiry: FRIDAY,
      },
    );

    const result = await computeWhaleFlowPositioning(FRIDAY_NOW);

    expect(result).toMatchObject({
      callPremium: 8 * M,
      putPremium: 3 * M,
      netPremium: 5 * M,
      classification: 'AGGRESSIVE_CALL_BIAS',
    });
    expect(result!.netRatio).toBeCloseTo(5 / 11, 6);
  });

  it('reads put-heavy flow as put bias', async () => {
    await seed(
      {
        type: 'C',
        premium: 2 * M,
        createdAt: AT_FRIDAY_MORNING,
        expiry: FRIDAY,
      },
      {
        type: 'P',
        premium: 9 * M,
        createdAt: AT_FRIDAY_MORNING,
        expiry: FRIDAY,
      },
    );

    expect(await computeWhaleFlowPositioning(FRIDAY_NOW)).toMatchObject({
      callPremium: 2 * M,
      putPremium: 9 * M,
      classification: 'AGGRESSIVE_PUT_BIAS',
    });
  });

  it('returns null when every row carries a different ticker label', async () => {
    // $50M of same-day flow, none of it labelled SPXW. The sum is 0, which
    // the function reports as null with no error.
    await seed(
      {
        ticker: 'SPX',
        type: 'C',
        premium: 20 * M,
        createdAt: AT_FRIDAY_MORNING,
        expiry: FRIDAY,
      },
      {
        ticker: 'SPY',
        type: 'P',
        premium: 20 * M,
        createdAt: AT_FRIDAY_MORNING,
        expiry: FRIDAY,
      },
      {
        ticker: 'NDXP',
        type: 'C',
        premium: 10 * M,
        createdAt: AT_FRIDAY_MORNING,
        expiry: FRIDAY,
      },
    );

    expect(await computeWhaleFlowPositioning(FRIDAY_NOW)).toBeNull();
  });

  it('leaves other tickers out of the sum when SPXW rows sit beside them', async () => {
    await seed(
      {
        type: 'C',
        premium: 7 * M,
        createdAt: AT_FRIDAY_MORNING,
        expiry: FRIDAY,
      },
      {
        ticker: 'SPX',
        type: 'P',
        premium: 90 * M,
        createdAt: AT_FRIDAY_MORNING,
        expiry: FRIDAY,
      },
    );

    expect(await computeWhaleFlowPositioning(FRIDAY_NOW)).toMatchObject({
      callPremium: 7 * M,
      putPremium: 0,
    });
  });

  it('adds nothing for an alert with no total premium', async () => {
    await seed(
      {
        type: 'C',
        premium: 6 * M,
        createdAt: AT_FRIDAY_MORNING,
        expiry: FRIDAY,
      },
      {
        type: 'P',
        premium: null,
        createdAt: AT_FRIDAY_MORNING,
        expiry: FRIDAY,
      },
    );

    expect(await computeWhaleFlowPositioning(FRIDAY_NOW)).toMatchObject({
      callPremium: 6 * M,
      putPremium: 0,
    });
  });

  describe('the session window', () => {
    it('ignores rows outside the session window', async () => {
      // Only the 14:00Z row sits between the 13:30Z open and `now` (15:00Z).
      await seed(
        {
          type: 'P',
          premium: 40 * M,
          createdAt: '2026-10-30T13:29:59.999Z',
          expiry: FRIDAY,
        },
        {
          type: 'P',
          premium: 30 * M,
          createdAt: '2026-10-30T15:00:00.001Z',
          expiry: FRIDAY,
        },
        {
          type: 'C',
          premium: 6 * M,
          createdAt: AT_FRIDAY_MORNING,
          expiry: FRIDAY,
        },
      );

      expect(await computeWhaleFlowPositioning(FRIDAY_NOW)).toMatchObject({
        callPremium: 6 * M,
        putPremium: 0,
      });
    });

    it('counts a row stamped exactly at the open and one stamped exactly at now', async () => {
      await seed(
        { type: 'C', premium: 4 * M, createdAt: FRIDAY_OPEN, expiry: FRIDAY },
        {
          type: 'P',
          premium: 2 * M,
          createdAt: FRIDAY_NOW.toISOString(),
          expiry: FRIDAY,
        },
      );

      expect(await computeWhaleFlowPositioning(FRIDAY_NOW)).toMatchObject({
        callPremium: 4 * M,
        putPremium: 2 * M,
      });
    });

    it('anchors the window at the 09:30 ET open in standard time', async () => {
      // Tuesday 2026-12-08 is EST: the open is 14:30Z, so a 13:35Z (07:35 CT)
      // alert is pre-open and stays out. A fixed 13:30Z anchor would count it.
      await seed(
        {
          type: 'P',
          premium: 40 * M,
          createdAt: '2026-12-08T13:35:00Z',
          expiry: '2026-12-08',
        },
        {
          type: 'C',
          premium: 6 * M,
          createdAt: '2026-12-08T14:35:00Z',
          expiry: '2026-12-08',
        },
      );

      expect(
        await computeWhaleFlowPositioning(new Date('2026-12-08T17:00:00Z')),
      ).toMatchObject({ callPremium: 6 * M, putPremium: 0 });
    });
  });

  describe('the expiry bounds (ET date through ET date + 1 day)', () => {
    it('counts a same-day expiry alert on Friday', async () => {
      await seed({
        type: 'C',
        premium: 6 * M,
        createdAt: AT_FRIDAY_MORNING,
        expiry: FRIDAY,
      });

      expect(await computeWhaleFlowPositioning(FRIDAY_NOW)).toMatchObject({
        callPremium: 6 * M,
      });
    });

    it('excludes a Monday-expiry alert on Friday', async () => {
      // Plain calendar arithmetic: Friday + 1 day is Saturday, so a Monday
      // expiry is past the bound. The REST cron's DTE 0 to 1 request left it
      // out the same way.
      await seed(
        {
          type: 'C',
          premium: 6 * M,
          createdAt: AT_FRIDAY_MORNING,
          expiry: FRIDAY,
        },
        {
          type: 'P',
          premium: 50 * M,
          createdAt: AT_FRIDAY_MORNING,
          expiry: '2026-11-02',
        },
      );

      expect(await computeWhaleFlowPositioning(FRIDAY_NOW)).toMatchObject({
        callPremium: 6 * M,
        putPremium: 0,
      });
    });

    it('counts a next-day expiry alert on a Monday', async () => {
      // Monday 2026-11-02 (EST, the open is 14:30Z); Tuesday's expiry is the
      // upper bound itself, so the bound is inclusive.
      await seed(
        {
          type: 'C',
          premium: 6 * M,
          createdAt: '2026-11-02T16:00:00Z',
          expiry: '2026-11-02',
        },
        {
          type: 'P',
          premium: 3 * M,
          createdAt: '2026-11-02T16:00:00Z',
          expiry: '2026-11-03',
        },
      );

      expect(
        await computeWhaleFlowPositioning(new Date('2026-11-02T17:00:00Z')),
      ).toMatchObject({ callPremium: 6 * M, putPremium: 3 * M });
    });

    it('excludes an alert past the expiry bound', async () => {
      // Wednesday 2026-10-28: Friday is two days out, one past the bound.
      await seed(
        {
          type: 'C',
          premium: 6 * M,
          createdAt: '2026-10-28T15:00:00Z',
          expiry: '2026-10-29',
        },
        {
          type: 'P',
          premium: 50 * M,
          createdAt: '2026-10-28T15:00:00Z',
          expiry: '2026-10-30',
        },
      );

      expect(
        await computeWhaleFlowPositioning(new Date('2026-10-28T16:00:00Z')),
      ).toMatchObject({ callPremium: 6 * M, putPremium: 0 });
    });

    it('excludes an alert whose expiry is before the ET date', async () => {
      await seed(
        {
          type: 'C',
          premium: 6 * M,
          createdAt: AT_FRIDAY_MORNING,
          expiry: FRIDAY,
        },
        {
          type: 'P',
          premium: 50 * M,
          createdAt: AT_FRIDAY_MORNING,
          expiry: '2026-10-29',
        },
      );

      expect(await computeWhaleFlowPositioning(FRIDAY_NOW)).toMatchObject({
        callPremium: 6 * M,
        putPremium: 0,
      });
    });

    it('takes the bounds from the ET date, not the UTC date, in the evening', async () => {
      // 21:00 ET Friday is 01:00Z Saturday. The ET date is still Friday, so
      // the Friday expiry counts; under the UTC date (Saturday) it would read
      // as expired and the sum would be null.
      await seed({
        type: 'C',
        premium: 6 * M,
        createdAt: '2026-10-30T20:00:00Z',
        expiry: FRIDAY,
      });

      expect(
        await computeWhaleFlowPositioning(new Date('2026-10-31T01:00:00Z')),
      ).toMatchObject({ callPremium: 6 * M, putPremium: 0 });
    });
  });
});
