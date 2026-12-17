// @vitest-environment node

/**
 * The pure parts of scripts/_lib/strike-iv-half-day.ts: recovering a cron run's
 * start from the stored rows, classifying a (ticker, ts) group, correcting or
 * deleting it, packing the writes and building the two statements. The run
 * itself (paging, the writes, the guard, the failures) is in
 * strike-iv-half-day-pglite.test.ts.
 *
 * Fixtures are built the way the cron built its rows (strike-iv-half-day-
 * test-helpers.ts): the option price is the real one, the stored IV is that
 * price inverted with the 16:00 ET close (old code) or the real close (fixed).
 */

import { describe, expect, it } from 'vitest';
import {
  STRIKE_IV_MIN_T_MS,
  strikeIvTimeToExpiryYears,
} from '../../api/_lib/strike-iv-time.js';
import { impliedVolatility } from '../../src/utils/black-scholes.js';
import {
  CHRISTMAS_EVE,
  CLOSE_13,
  CLOSE_16,
  HALF_DAY,
  at1127,
  expiringRun,
  rawRun,
  seedRun,
  toRaw,
} from './strike-iv-half-day-test-helpers.js';
import {
  buildDeleteStatement,
  buildGroup,
  buildUpdateStatement,
  classifyGroup,
  clampStartMs,
  dayBoundsIso,
  defaultRollbackPath,
  halfDayDates,
  median,
  packStatements,
  parseArgs,
  planGroup,
  recoverRunStart,
  UsageError,
  type DeletePlan,
  type Group,
  type RawRow,
  type RowUpdate,
  type Statement,
  type UpdatePlan,
  type WritePlan,
} from './strike-iv-half-day.js';

/** 08:30 CT on the half day: 6.5 hours before the old code's close. */
const MORNING = at1127('14:30:00');

const group = (rows: RawRow[], expiry = HALF_DAY): Group =>
  buildGroup('SPXW', expiry, rows);

/** A row of the run with its price zeroed: no solver can invert it. */
const unsolvable = (row: RawRow): RawRow => ({ ...row, mid_price: '0.0000' });

const collect = async <T>(iterable: AsyncIterable<T>): Promise<T[]> => {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
};

describe('median', () => {
  it.each([
    { values: [], want: null },
    { values: [5], want: 5 },
    { values: [3, 1, 2], want: 2 },
    { values: [4, 1, 3, 2], want: 2.5 },
  ])('median of $values is $want', ({ values, want }) => {
    expect(median(values)).toBe(want);
  });
});

describe('recoverRunStart', () => {
  it('recovers an old-code run start from the 16:00 ET close', () => {
    const start = recoverRunStart(
      rawRun({ nowMs: MORNING, code: 'old' }),
      MORNING + 1500,
      CLOSE_16,
      0,
    );
    expect(Math.abs((start as number) - MORNING)).toBeLessThan(5_000);
  });

  it('recovers a fixed-code run start from the real close', () => {
    const start = recoverRunStart(
      rawRun({ nowMs: MORNING, code: 'fixed' }),
      MORNING + 1500,
      CLOSE_13,
      STRIKE_IV_MIN_T_MS,
    );
    expect(Math.abs((start as number) - MORNING)).toBeLessThan(5_000);
  });

  it('leaves a row whose sigma does not solve out of the median', () => {
    const rows = rawRun({ nowMs: MORNING, code: 'old' });
    expect(rows).toHaveLength(10);
    // Six of ten unsolvable: counted as zero-sigma rows they would drag the
    // median far from the four that recover the run.
    const spoiled = rows.map((row, i) => (i < 6 ? unsolvable(row) : row));
    const start = recoverRunStart(spoiled, MORNING + 1500, CLOSE_16, 0);
    expect(Math.abs((start as number) - MORNING)).toBeLessThan(5_000);
  });

  it('leaves out a row with no stored mid IV, a zero one or one that is not a number', () => {
    const rows = rawRun({ nowMs: MORNING, code: 'old' });
    expect(rows).toHaveLength(10);
    const junk = [null, null, '0.00000', '0.00000', 'oops', 'oops'];
    // Six of ten: left in, they would swamp the median of the four good rows.
    const mixed = rows.map((row, i) =>
      i < junk.length ? { ...row, iv_mid: junk[i] as string | null } : row,
    );
    const start = recoverRunStart(mixed, MORNING + 1500, CLOSE_16, 0);
    expect(Math.abs((start as number) - MORNING)).toBeLessThan(5_000);
  });

  it('returns null when no row is left, and for an empty list', () => {
    const rows = rawRun({ nowMs: MORNING, code: 'old' }).map(unsolvable);
    expect(recoverRunStart(rows, MORNING + 1500, CLOSE_16, 0)).toBeNull();
    expect(recoverRunStart([], MORNING + 1500, CLOSE_16, 0)).toBeNull();
  });

  it('returns null for a row stamped at or after the close it is measured against', () => {
    const rows = rawRun({ nowMs: MORNING, code: 'old' });
    expect(recoverRunStart(rows, CLOSE_16 + 1000, CLOSE_16, 0)).toBeNull();
  });
});

describe('clampStartMs', () => {
  const ts = at1127('17:59:08');
  const minute = at1127('17:59:00');

  it.each([
    {
      name: 'before the minute of the stamp',
      recovered: minute - 2700,
      want: minute,
    },
    {
      name: 'in the minute of the stamp, before it',
      recovered: minute + 3000,
      want: minute + 3000,
    },
    { name: 'exactly at the minute', recovered: minute, want: minute },
    { name: 'exactly at the stamp', recovered: ts, want: ts },
    { name: 'after the stamp', recovered: ts + 4000, want: ts },
  ])('keeps a start $name in [minute, ts]', ({ recovered, want }) => {
    expect(clampStartMs(ts, recovered)).toBe(want);
  });
});

describe('buildGroup', () => {
  it('keys the group on the stored ts and reads its milliseconds', () => {
    const rows = rawRun({ nowMs: MORNING, code: 'old', tsMicros: 123 });
    const g = group(rows);
    expect(g.ts).toBe('2026-11-27T14:30:01.500123Z');
    expect(g.tsMs).toBe(MORNING + 1500);
    expect(g.ticker).toBe('SPXW');
    expect(g.expiry).toBe(HALF_DAY);
    expect(g.rows).toBe(rows);
  });
});

describe('classifyGroup', () => {
  it('calls a run written with the 16:00 ET close old, and recovers its start', () => {
    const c = classifyGroup(group(rawRun({ nowMs: MORNING, code: 'old' })));
    expect(c.class).toBe('old');
    if (c.class !== 'old') return;
    expect(Math.abs(c.runStartMs - MORNING)).toBeLessThan(5_000);
    expect(c.closeMs).toBe(CLOSE_13);
    expect(c.close16Ms).toBe(CLOSE_16);
  });

  it('calls a run written with the real close already right', () => {
    const c = classifyGroup(group(rawRun({ nowMs: MORNING, code: 'fixed' })));
    expect(c.class).toBe('already-right');
  });

  it('calls a 12-24 run written on 12-24 already right', () => {
    const nowMs = Date.parse('2026-12-24T15:10:00Z');
    const rows = rawRun({ nowMs, code: 'fixed', expiry: CHRISTMAS_EVE });
    expect(rows.length).toBeGreaterThan(0);
    expect(classifyGroup(group(rows, CHRISTMAS_EVE)).class).toBe(
      'already-right',
    );
  });

  it('calls a fixed-code run whose insert landed after the close already right', () => {
    // Started 12:59:58 ET, 2 s before the 13:00 close (so T is floored to
    // 60 s), and stamped 0.4 s after the close.
    const nowMs = at1127('17:59:58');
    const rows = rawRun({
      nowMs,
      code: 'fixed',
      tsMs: at1127('18:00:00') + 400,
      step: 0.5,
    });
    expect(rows.length).toBeGreaterThan(0);
    expect(classifyGroup(group(rows)).class).toBe('already-right');
  });

  it('tests the 15 minute tolerance between the stamp and the recovered start', () => {
    const at = (minutes: number): string =>
      classifyGroup(
        group(
          rawRun({
            nowMs: MORNING,
            code: 'old',
            tsMs: MORNING + minutes * 60_000,
          }),
        ),
      ).class;
    expect(at(14)).toBe('old');
    expect(at(16)).toBe('neither');
  });

  it('calls a group with no solvable row neither', () => {
    const rows = rawRun({ nowMs: MORNING, code: 'old' }).map(unsolvable);
    expect(classifyGroup(group(rows)).class).toBe('neither');
  });

  it('calls a group of an expiry with no session neither', () => {
    // 2026-11-28 is a Saturday: sessionCloseMs is null.
    const rows = rawRun({ nowMs: MORNING, code: 'old' });
    expect(classifyGroup(group(rows, '2026-11-28')).class).toBe('neither');
  });
});

describe('planGroup', () => {
  const oldGroup = (nowMs = MORNING, step = 10): Group =>
    group(rawRun({ nowMs, code: 'old', step }));

  it('re-solves the mid IV at the real time to the close', () => {
    const plan = planGroup(oldGroup());
    expect(plan.kind).toBe('update');
    if (plan.kind !== 'update') return;

    const fixed = new Map(
      seedRun({ nowMs: MORNING, code: 'fixed' }).map((row) => [
        `${row.strike}|${row.side}`,
        row.ivMid,
      ]),
    );
    expect(plan.updates).toHaveLength(10);
    const rows = oldGroup().rows;
    for (const [i, update] of plan.updates.entries()) {
      const source = rows[i] as RawRow;
      const want = Number(fixed.get(`${source.strike}|${source.side}`));
      expect(update.id).toBe(source.id);
      expect(update.oldIvMid).toBe(source.iv_mid);
      expect(Math.abs(Number(update.ivMid) - want) / want).toBeLessThan(5e-4);
    }
  });

  it('scales the bid and ask IV by the root of the two times', () => {
    const plan = planGroup(oldGroup());
    if (plan.kind !== 'update') throw new Error(`got ${plan.kind}`);
    const want = Math.sqrt((CLOSE_16 - MORNING) / (CLOSE_13 - MORNING));
    expect(plan.factor).toBeCloseTo(want, 3);
    const rows = oldGroup().rows;
    for (const [i, update] of plan.updates.entries()) {
      const source = rows[i] as RawRow;
      for (const [oldText, next] of [
        [source.iv_bid, update.ivBid],
        [source.iv_ask, update.ivAsk],
      ] as const) {
        expect(next).not.toBeNull();
        // stored to 5 places, so within half a unit of the last one
        expect(Number(next)).toBeCloseTo(Number(oldText) * plan.factor, 4);
      }
    }
  });

  it('stores an absolute value, never a multiple', () => {
    const plan = planGroup(oldGroup());
    if (plan.kind !== 'update') throw new Error(`got ${plan.kind}`);
    for (const update of plan.updates) {
      expect(update.ivMid).toMatch(/^\d+\.\d{5}$/);
    }
  });

  it('keeps a null bid null and turns a bid or ask above 5 into null', () => {
    const rows = rawRun({ nowMs: MORNING, code: 'old' });
    rows[0] = { ...(rows[0] as RawRow), iv_bid: null, iv_ask: '4.50000' };
    const plan = planGroup(group(rows));
    if (plan.kind !== 'update') throw new Error(`got ${plan.kind}`);
    const first = plan.updates[0] as RowUpdate;
    expect(first.ivBid).toBeNull();
    // 4.5 x about 1.36 is above 5
    expect(first.ivAsk).toBeNull();
    // the neighbouring rows keep their scaled values
    expect(plan.updates[1]?.ivAsk).not.toBeNull();
  });

  it('keeps the old IVs on each update, for the WHERE and the rollback file', () => {
    const rows = rawRun({ nowMs: MORNING, code: 'old' });
    const plan = planGroup(group(rows));
    if (plan.kind !== 'update') throw new Error(`got ${plan.kind}`);
    const first = plan.updates[0] as RowUpdate;
    const source = rows[0] as RawRow;
    expect([first.oldIvMid, first.oldIvBid, first.oldIvAsk]).toEqual([
      source.iv_mid,
      source.iv_bid,
      source.iv_ask,
    ]);
  });

  it('leaves a row unchanged when its new mid IV does not solve, and lists it', () => {
    const rows = rawRun({ nowMs: MORNING, code: 'old' });
    expect(rows).toHaveLength(10);
    rows[3] = unsolvable(rows[3] as RawRow);
    const plan = planGroup(group(rows));
    if (plan.kind !== 'update') throw new Error(`got ${plan.kind}`);
    expect(plan.updates).toHaveLength(9);
    expect(plan.unchanged).toEqual([
      expect.objectContaining({ id: (rows[3] as RawRow).id }),
    ]);
    expect(plan.updates.map((u) => u.id)).not.toContain((rows[3] as RawRow).id);
  });

  it('leaves a group alone when more than 10 percent of its rows would be unchanged', () => {
    const rows = rawRun({ nowMs: MORNING, code: 'old' });
    expect(rows).toHaveLength(10);
    rows[2] = unsolvable(rows[2] as RawRow);
    rows[5] = unsolvable(rows[5] as RawRow);
    const plan = planGroup(group(rows));
    expect(plan.kind).toBe('too-many-unchanged');
    if (plan.kind !== 'too-many-unchanged') return;
    expect(plan.unchanged).toHaveLength(2);
  });

  // Near the close the quotes are expiring ones (mid 0.075 to 0.175 on a 0.05
  // tick, IV stored to 5 places and about 0.013). The recovered run start
  // depends on that IV and is loose in principle there: a synthetic simulation
  // with tiny IVs put it at tens of seconds off (on 11-27's production rows it
  // landed within about 2 s, even at the close). The delete decision does not
  // use it: it reads the insert's own minute, which is the run's scheduled
  // minute (a production read of every 11-27 insert from 12:54 to 13:05 ET
  // shows each `ts` 5 to 13 s past its minute). The correction uses the start
  // clamped into [that minute, ts].
  describe('a run whose insert is in or after the real close minute', () => {
    /** An expiring-quote group: the run starts at `clock` + 0.4 s, the insert lands `insertAfterMs` later. */
    const expiringAt = (clock: string, insertAfterMs: number): Group => {
      const startMs = at1127(clock) + 400;
      return group(
        expiringRun({ nowMs: startMs, tsMs: startMs + insertAfterMs }).map(
          (row, i) => toRaw(row, i + 1),
        ),
      );
    };
    /** The same, with the insert stamped at an exact instant. */
    const stampedAt = (startClock: string, tsClock: string): Group =>
      group(
        expiringRun({
          nowMs: at1127(startClock),
          tsMs: at1127(tsClock),
        }).map((row, i) => toRaw(row, i + 1)),
      );

    it.each([
      {
        name: 'the 12:59:00.4 ET run, inserted 5 s later',
        at: '17:59:00',
        after: 5000,
        want: 'update',
      },
      {
        name: 'the 12:59:00.4 ET run, inserted 10 s later',
        at: '17:59:00',
        after: 10_000,
        want: 'update',
      },
      {
        name: 'the 12:58:00.4 ET run, inserted 8 s later',
        at: '17:58:00',
        after: 8000,
        want: 'update',
      },
      {
        name: 'the 13:00:00.4 ET run, inserted 5 s later',
        at: '18:00:00',
        after: 5000,
        want: 'delete',
      },
      {
        name: 'the 13:00:00.4 ET run, inserted 10 s later',
        at: '18:00:00',
        after: 10_000,
        want: 'delete',
      },
      {
        name: 'the 13:01:00.4 ET run, inserted 5 s later',
        at: '18:01:00',
        after: 5000,
        want: 'delete',
      },
    ])('$name is a $want', ({ at, after, want }) => {
      expect(planGroup(expiringAt(at, after)).kind).toBe(want);
    });

    it.each([
      {
        name: 'a 12:59 run whose start is recovered two minutes late',
        at: '17:59:00',
        bias: 0.004,
        want: 'update',
      },
      {
        name: 'a 13:00 run whose start is recovered a minute early',
        at: '18:00:00',
        bias: -0.002,
        want: 'delete',
      },
    ])(
      'decides on the insert minute, not the recovered start: $name is a $want',
      ({ at, bias, want }) => {
        const startMs = at1127(at) + 400;
        const g = group(
          expiringRun({
            nowMs: startMs,
            tsMs: startMs + 5000,
            ivBias: bias,
          }).map((row, i) => toRaw(row, i + 1)),
        );
        // the premise: recovery is off by about a minute, across the close
        const c = classifyGroup(g);
        if (c.class !== 'old') throw new Error(`got ${c.class}`);
        expect(Math.abs(c.runStartMs - startMs)).toBeGreaterThan(30_000);

        const plan = planGroup(g);
        expect(plan.kind).toBe(want);
        // a corrected group never takes its T from a start after its stamp
        if (plan.kind === 'update') expect(plan.usedStartMs).toBe(g.tsMs);
      },
    );

    it('deletes an insert stamped exactly at the close, and corrects one stamped a second before it in the same minute', () => {
      expect(planGroup(stampedAt('17:59:57', '18:00:00')).kind).toBe('delete');
      // 12:59:44 is in the 12:59 minute and not past the 45 s mark: corrected
      expect(planGroup(stampedAt('17:59:40', '17:59:44')).kind).toBe('update');
    });

    it('lists every row of a deleted group with its old mid IV and its full row', () => {
      const g = expiringAt('18:00:00', 6000);
      const plan = planGroup(g);
      if (plan.kind !== 'delete') throw new Error(`got ${plan.kind}`);
      expect(plan.deletes).toHaveLength(10);
      expect(plan.deletes.map((d) => d.id)).toEqual(g.rows.map((r) => r.id));
      expect(plan.deletes[0]).toEqual({
        id: (g.rows[0] as RawRow).id,
        oldIvMid: (g.rows[0] as RawRow).iv_mid,
        ticker: 'SPXW',
        expiry: HALF_DAY,
        row: g.rows[0],
      });
    });
  });

  describe('the correction of a run in the last minutes', () => {
    /** The IV the live cron stores for a row of a run that started at `startMs`. */
    const ivAt = (row: RawRow, startMs: number): number =>
      impliedVolatility(
        Number(row.mid_price),
        Number(row.spot),
        Number(row.strike),
        strikeIvTimeToExpiryYears(HALF_DAY, startMs) as number,
        row.side as 'call' | 'put',
      ) as number;

    const expiringGroup = (
      startClock: string,
      insertAfterMs: number,
    ): Group => {
      const startMs = at1127(startClock) + 400;
      return group(
        expiringRun({ nowMs: startMs, tsMs: startMs + insertAfterMs }).map(
          (row, i) => toRaw(row, i + 1),
        ),
      );
    };

    it.each([
      {
        name: '12:59:00.4 ET, where T is floored at 60 s',
        at: '17:59:00',
        after: 5000,
      },
      { name: '12:58:00.4 ET, where it is not', at: '17:58:00', after: 8000 },
    ])(
      'clamps the recovered start into the insert minute and the stamp, for the run at $name',
      ({ at, after }) => {
        const g = expiringGroup(at, after);
        const plan = planGroup(g);
        if (plan.kind !== 'update') throw new Error(`got ${plan.kind}`);

        const minuteMs = Math.floor(g.tsMs / 60_000) * 60_000;
        // The recovered start falls before the minute the run was scheduled for ...
        expect(plan.runStartMs).toBeLessThan(minuteMs);
        // ... so the correction uses the minute, never a start before it.
        expect(plan.usedStartMs).toBe(minuteMs);
        expect(plan.factor).toBeCloseTo(
          Math.sqrt(
            (CLOSE_16 - minuteMs) /
              Math.max(CLOSE_13 - minuteMs, STRIKE_IV_MIN_T_MS),
          ),
          6,
        );

        // Every new mid IV lies between what a start at the minute and a start
        // at the stamp give (the cron's own bounds), to the 5 stored places.
        expect(plan.updates).toHaveLength(10);
        for (const [i, update] of plan.updates.entries()) {
          const row = g.rows[i] as RawRow;
          const bounds = [ivAt(row, minuteMs), ivAt(row, g.tsMs)];
          expect(Number(update.ivMid)).toBeGreaterThanOrEqual(
            Math.min(...bounds) - 1e-5,
          );
          expect(Number(update.ivMid)).toBeLessThanOrEqual(
            Math.max(...bounds) + 1e-5,
          );
          // not the value an unclamped start (which is earlier) would store
          expect(Number(update.ivMid)).not.toBeCloseTo(
            ivAt(row, plan.runStartMs),
            4,
          );
        }
      },
    );

    it('clamps a recovered start that falls after the stamp down to the stamp', () => {
      // the quotes were priced for a start at 12:58:30 ET, but the row is
      // stamped at 12:58:22: no start after the insert is possible
      const g = group(
        expiringRun({
          nowMs: at1127('17:58:30') + 400,
          tsMs: at1127('17:58:22'),
        }).map((row, i) => toRaw(row, i + 1)),
      );
      const plan = planGroup(g);
      if (plan.kind !== 'update') throw new Error(`got ${plan.kind}`);
      expect(plan.runStartMs).toBeGreaterThan(g.tsMs);
      expect(plan.usedStartMs).toBe(g.tsMs);
    });

    // The repair keeps its own `yearsBetween` (the cron's function is null from
    // the close on), so pin it to `strikeIvTimeToExpiryYears`: the IV it stores
    // for a start is the IV the live cron stores for a run that started there.
    it.each([
      {
        name: 'a morning run',
        make: (): Group =>
          group(
            rawRun({
              nowMs: at1127('14:30:04'),
              code: 'old',
              tsMs: at1127('14:30:09'),
            }),
          ),
      },
      {
        name: 'a run at 12:57 ET, with minutes left',
        make: (): Group => expiringGroup('17:57:04', 5000),
      },
      {
        name: 'a run at 12:59 ET, where T is floored at 60 s',
        make: (): Group => expiringGroup('17:59:04', 5000),
      },
    ])(
      'stores the IV the cron stores for the clamped start: $name',
      ({ make }) => {
        const g = make();
        const plan = planGroup(g);
        if (plan.kind !== 'update') throw new Error(`got ${plan.kind}`);
        expect(plan.updates).toHaveLength(10);
        for (const [i, update] of plan.updates.entries()) {
          const cron = ivAt(g.rows[i] as RawRow, plan.usedStartMs);
          // equal to the 5 places the column keeps
          expect(Math.abs(Number(update.ivMid) - cron)).toBeLessThan(1e-5);
        }
      },
    );
  });

  describe('an insert in the minutes around the close that is long past its minute', () => {
    // More than 45 s past its minute, the insert may not belong to the minute
    // it landed in (a slow run), so the group is listed and left alone.
    it.each([
      {
        name: 'a 12:59 run stamped 12:59:50',
        start: '17:59:44',
        ts: '17:59:50',
        want: 'ambiguous-minute',
      },
      {
        name: 'a 13:00 run stamped 13:00:50',
        start: '18:00:44',
        ts: '18:00:50',
        want: 'ambiguous-minute',
      },
      {
        name: 'a 12:52 run stamped 12:52:50, 7 minutes out',
        start: '17:52:44',
        ts: '17:52:50',
        want: 'ambiguous-minute',
      },
      {
        name: 'a 12:49 run stamped 12:49:50, over 10 minutes out',
        start: '17:49:44',
        ts: '17:49:50',
        want: 'update',
      },
      {
        name: 'a 13:07 run stamped 13:07:50, 7 minutes after',
        start: '18:07:44',
        ts: '18:07:50',
        want: 'ambiguous-minute',
      },
      {
        name: 'a 13:12 run stamped 13:12:50, over 10 minutes after',
        start: '18:12:44',
        ts: '18:12:50',
        want: 'delete',
      },
      {
        name: 'a 12:59 run stamped exactly 45 s past its minute',
        start: '17:59:40',
        ts: '17:59:45',
        want: 'update',
      },
      {
        name: 'a 12:59 run stamped 45.1 s past its minute',
        start: '17:59:40',
        ts: '17:59:45.1',
        want: 'ambiguous-minute',
      },
    ])('$name is $want', ({ start, ts, want }) => {
      const g = group(
        expiringRun({ nowMs: at1127(start), tsMs: at1127(ts) }).map((row, i) =>
          toRaw(row, i + 1),
        ),
      );
      const plan = planGroup(g);
      expect(plan.kind).toBe(want);
      if (plan.kind === 'ambiguous-minute') {
        expect(plan.group).toBe(g);
        expect(Number.isFinite(plan.runStartMs)).toBe(true);
      }
    });
  });

  it('passes an already-right group through untouched', () => {
    const plan = planGroup(group(rawRun({ nowMs: MORNING, code: 'fixed' })));
    expect(plan.kind).toBe('already-right');
  });

  it('lists a group it cannot classify and leaves it alone', () => {
    const rows = rawRun({ nowMs: MORNING, code: 'old' }).map(unsolvable);
    expect(planGroup(group(rows)).kind).toBe('neither');
  });
});

// ── Packing ──────────────────────────────────────────────────────────────────

const emptyGroup: Group = {
  ticker: 'SPXW',
  expiry: HALF_DAY,
  ts: '2026-11-27T14:30:01.500000Z',
  tsMs: MORNING + 1500,
  rows: [],
};

const updatePlan = (size: number): UpdatePlan => ({
  kind: 'update',
  group: emptyGroup,
  runStartMs: MORNING,
  usedStartMs: MORNING,
  factor: 1.3,
  updates: Array.from({ length: size }, (_, i) => ({
    id: String(i + 1),
    strike: '6800.00',
    side: 'call',
    oldIvMid: '0.10000',
    oldIvBid: null,
    oldIvAsk: null,
    ivMid: '0.13000',
    ivBid: null,
    ivAsk: null,
  })),
  unchanged: [],
});

const sampleRow = rawRun({ nowMs: MORNING, code: 'old' })[0] as RawRow;

const deletePlan = (size: number): DeletePlan => ({
  kind: 'delete',
  group: emptyGroup,
  runStartMs: MORNING,
  deletes: Array.from({ length: size }, (_, i) => ({
    id: String(i + 1),
    oldIvMid: '0.10000',
    ticker: 'SPXW',
    expiry: HALF_DAY,
    row: { ...sampleRow, id: String(i + 1) },
  })),
});

const sizes = (statements: Statement[]): number[] =>
  statements.map((s) => s.rows);

describe('packStatements', () => {
  it.each([
    {
      name: 'two groups that do not fit together',
      plans: [300, 300],
      want: [300, 300],
    },
    {
      name: 'groups that fill a statement exactly',
      plans: [200, 200, 100],
      want: [500],
    },
    { name: 'a group one row over', plans: [200, 200, 101], want: [400, 101] },
    {
      name: 'a group larger than a statement, alone',
      plans: [100, 600, 100],
      want: [100, 600, 100],
    },
    { name: 'two larger groups', plans: [600, 600], want: [600, 600] },
    { name: 'small groups together', plans: [10, 20, 30], want: [60] },
  ])('packs $name', async ({ plans, want }) => {
    const statements = await collect(
      packStatements(plans.map((n) => updatePlan(n))),
    );
    expect(sizes(statements)).toEqual(want);
    expect(statements.map((s) => s.kind)).toEqual(want.map(() => 'update'));
  });

  it('never splits a group across statements', async () => {
    const plans = [137, 211, 90, 480, 33, 500, 1, 499, 2];
    const statements = await collect(packStatements(plans.map(updatePlan)));
    // each statement's size is a sum of whole consecutive groups
    let at = 0;
    for (const statement of statements) {
      let sum = 0;
      while (sum < statement.rows) {
        sum += plans[at] as number;
        at += 1;
      }
      expect(sum).toBe(statement.rows);
      expect(statement.groups).toBeGreaterThan(0);
    }
    expect(at).toBe(plans.length);
  });

  it('keeps updates and deletes in separate statements, in order', async () => {
    const statements = await collect(
      packStatements([updatePlan(100), deletePlan(50), updatePlan(100)]),
    );
    expect(statements.map((s) => [s.kind, s.rows])).toEqual([
      ['update', 100],
      ['delete', 50],
      ['update', 100],
    ]);
  });

  it('gives nothing for no plans', async () => {
    expect(await collect(packStatements([]))).toEqual([]);
  });

  it('takes plans from an async source, as the run reads them page by page', async () => {
    async function* source(): AsyncGenerator<WritePlan> {
      yield updatePlan(300);
      yield updatePlan(300);
    }
    expect(sizes(await collect(packStatements(source())))).toEqual([300, 300]);
  });
});

// ── The statements ───────────────────────────────────────────────────────────

describe('buildUpdateStatement', () => {
  const updates: RowUpdate[] = [
    {
      id: '11',
      strike: '6800.00',
      side: 'call',
      oldIvMid: '0.10000',
      oldIvBid: '0.09000',
      oldIvAsk: null,
      ivMid: '0.13000',
      ivBid: '0.11700',
      ivAsk: null,
    },
    {
      id: '12',
      strike: '6810.00',
      side: 'put',
      oldIvMid: null,
      oldIvBid: null,
      oldIvAsk: '0.20000',
      ivMid: '0.26000',
      ivBid: null,
      ivAsk: '0.26000',
    },
  ];

  it('updates by id from unnest arrays and matches the old mid IV', () => {
    const { text, params } = buildUpdateStatement(updates);
    expect(text).toMatch(/UPDATE strike_iv_snapshots/);
    expect(text).toMatch(/FROM unnest\(/);
    expect(text).toMatch(/WHERE t\.id = v\.id/);
    expect(text).toMatch(/t\.iv_mid IS NOT DISTINCT FROM v\.old_iv_mid/);
    expect(text).toMatch(/RETURNING t\.id/);
    // absolute values from the script, never a multiple of the stored one
    expect(text).not.toMatch(/iv_(mid|bid|ask)\s*\*/);
    expect(params).toEqual([
      ['11', '12'],
      ['0.10000', null],
      ['0.13000', '0.26000'],
      ['0.11700', null],
      [null, '0.26000'],
    ]);
  });

  it('sets only the three IV columns', () => {
    const { text } = buildUpdateStatement(updates);
    const set = /SET([\s\S]*?)FROM/.exec(text)?.[1] ?? '';
    expect(set.match(/\b(\w+) =/g)?.map((s) => s.slice(0, -2))).toEqual([
      'iv_mid',
      'iv_bid',
      'iv_ask',
    ]);
  });
});

describe('buildDeleteStatement', () => {
  it('deletes by id and matches the old mid IV', () => {
    const rows = rawRun({ nowMs: MORNING, code: 'old' });
    const { text, params } = buildDeleteStatement([
      {
        id: '5',
        oldIvMid: '0.12000',
        ticker: 'SPXW',
        expiry: HALF_DAY,
        row: rows[0] as RawRow,
      },
      {
        id: '6',
        oldIvMid: null,
        ticker: 'SPXW',
        expiry: HALF_DAY,
        row: rows[1] as RawRow,
      },
    ]);
    expect(text).toMatch(/DELETE FROM strike_iv_snapshots/);
    expect(text).toMatch(/USING unnest\(/);
    expect(text).toMatch(/t\.id = v\.id/);
    expect(text).toMatch(/t\.iv_mid IS NOT DISTINCT FROM v\.old_iv_mid/);
    expect(text).toMatch(/RETURNING t\.id/);
    expect(params).toEqual([
      ['5', '6'],
      ['0.12000', null],
    ]);
  });
});

// ── Days, bounds, flags ──────────────────────────────────────────────────────

describe('halfDayDates', () => {
  it.each([
    { today: '2026-11-26', want: [] },
    { today: '2026-11-27', want: ['2026-11-27'] },
    { today: '2026-12-16', want: ['2026-11-27'] },
    { today: '2026-12-24', want: ['2026-11-27', '2026-12-24'] },
    { today: '2026-12-26', want: ['2026-11-27', '2026-12-24'] },
  ])('on $today reads $want', ({ today, want }) => {
    expect(halfDayDates(today)).toEqual(want);
  });

  it('never reads a half day from before the table started', () => {
    // 2025-07-03, 2025-11-28 and 2025-12-24 are early closes, but the table
    // starts 2026-04-13
    expect(halfDayDates('2026-12-26')).not.toContain('2025-12-24');
  });
});

describe('dayBoundsIso', () => {
  it.each([
    {
      expiry: '2026-11-27',
      want: ['2026-11-27T05:00:00.000Z', '2026-11-28T05:00:00.000Z'],
    },
    {
      expiry: '2026-12-24',
      want: ['2026-12-24T05:00:00.000Z', '2026-12-25T05:00:00.000Z'],
    },
    // an EDT day, to show the bound follows the offset
    {
      expiry: '2026-07-02',
      want: ['2026-07-02T04:00:00.000Z', '2026-07-03T04:00:00.000Z'],
    },
  ])(
    '$expiry runs from ET midnight to the next ET midnight',
    ({ expiry, want }) => {
      expect(dayBoundsIso(expiry)).toEqual(want);
    },
  );
});

describe('defaultRollbackPath', () => {
  it('lands in docs/tmp, stamped to the second in UTC', () => {
    const path = defaultRollbackPath(new Date('2026-12-26T14:05:09.321Z'));
    expect(path.replaceAll('\\', '/')).toMatch(
      /\/docs\/tmp\/strike-iv-half-day-rollback-20261226T140509Z\.jsonl$/,
    );
  });
});

describe('parseArgs', () => {
  it('is a dry run with the default rollback file when given nothing', () => {
    expect(parseArgs([])).toEqual({ apply: false, rollbackFile: null });
  });

  it('takes --apply and --rollback-file', () => {
    expect(parseArgs(['--apply', '--rollback-file', 'x.jsonl'])).toEqual({
      apply: true,
      rollbackFile: 'x.jsonl',
    });
  });

  it.each([
    { argv: ['--nope'], message: /unknown argument --nope/ },
    { argv: ['stray'], message: /unknown argument stray/ },
    { argv: ['--rollback-file'], message: /--rollback-file needs a path/ },
    {
      argv: ['--rollback-file', '--apply'],
      message: /--rollback-file needs a path/,
    },
    {
      argv: ['--rollback-file', 'a', '--rollback-file', 'b'],
      message: /--rollback-file given twice/,
    },
  ])('rejects $argv', ({ argv, message }) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
    expect(() => parseArgs(argv)).toThrow(message);
  });
});
