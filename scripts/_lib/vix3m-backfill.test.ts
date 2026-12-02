// @vitest-environment node

/**
 * The pure part of the VIX3M close backfill (scripts/backfill-vix3m-close.ts ->
 * ./vix3m-backfill.ts): the Cboe download, what each stored row becomes, the
 * gates, the comparison with a reviewed plan, the arguments and the report.
 * The SQL runs in vix3m-backfill-pglite.test.ts.
 *
 * The Cboe files are stubbed at the global `fetch`, so no test reaches the
 * network. 2026-11-24 (VIX 26.36, VIX3M 25.47) and 2026-11-25 (VIX 28.29, VIX3M
 * 26.29) are the two hand-checked dates of the spec. A plan that shows 11-25 as
 * 25.47 is shifted one session early. The other values are made up. 11-26 is
 * Thanksgiving: the VIX file carries a row for it, the VIX3M file does not.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NO_DATABASE } from './db-host.js';
import {
  centsOf,
  checkDate,
  comparePlan,
  downloadCboe,
  exitCodeOf,
  exitCodeOfUndo,
  exitCodeOfVerify,
  formatApplyReport,
  formatReport,
  formatUndoReport,
  formatVerifyReport,
  parseArgs,
  planBackfill,
  provenanceKey,
  provenanceOf,
  readUndoFiles,
  USAGE,
  VIX3M_URL,
  VIX_URL,
  verifyAgainstCboe,
  type BackfillPlan,
  type CboeCloses,
  type OutcomeText,
  type RunResult,
  type Scope,
  type UndoResult,
} from './vix3m-backfill.js';

// ── Fixtures ────────────────────────────────────────────────────────────────

/** A Cboe history file: DATE,OPEN,HIGH,LOW,CLOSE, MM/DD/YYYY, 6 decimals. */
function cboeCsv(rows: ReadonlyArray<readonly [string, number]>): string {
  const body = rows.map(([iso, close]) => {
    const [y, m, d] = iso.split('-');
    const f = (v: number): string => v.toFixed(6);
    return `${m}/${d}/${y},${f(close - 1)},${f(close + 1)},${f(close - 2)},${f(close)}`;
  });
  return ['DATE,OPEN,HIGH,LOW,CLOSE', ...body, ''].join('\n');
}

const VIX3M_ROWS = [
  ['2026-11-23', 24.01],
  ['2026-11-24', 25.47],
  ['2026-11-25', 26.29],
  ['2026-11-27', 24.9],
] as const;
const VIX_ROWS = [
  ['2026-11-23', 24.8],
  ['2026-11-24', 26.36],
  ['2026-11-25', 28.29],
  ['2026-11-26', 28.29],
  ['2026-11-27', 26.1],
] as const;

const CBOE: CboeCloses = {
  vix3m: new Map(VIX3M_ROWS),
  vix: new Map(VIX_ROWS),
};

function out(
  date: string,
  vix: string | null,
  vix3m: string | null = null,
): OutcomeText {
  return { date, vix_close: vix, vix3m_close: vix3m };
}

const ALL: Scope = { date: null, through: '2026-11-28' };

/** What one earlier apply of this tool wrote: 11-24 and 11-25, as its undo file records. */
const WRITTEN = provenanceOf(
  [
    {
      file: '/backups/undo-through-2026-11-28-x.json',
      database: 'h/db',
      fills: [
        { date: '2026-11-24', vix3m: '25.47' },
        { date: '2026-11-25', vix3m: '26.29' },
      ],
    },
  ],
  'h/db',
);

/** Outcomes that pass every gate, oldest first. */
const ALIGNED = [
  out('2026-11-23', '24.80'),
  out('2026-11-24', '26.36'),
  out('2026-11-25', '28.29'),
  out('2026-11-27', '26.10'),
];

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Stub `fetch`: each URL answers with its own response. */
function stubFetch(
  answers: Record<string, () => Promise<Response> | Response>,
): ReturnType<typeof vi.fn> {
  const stub = vi.fn((url: string) => {
    const answer = answers[url];
    if (answer === undefined) {
      return Promise.reject(new Error(`unexpected fetch ${url}`));
    }
    return Promise.resolve(answer());
  });
  vi.stubGlobal('fetch', stub);
  return stub;
}

const okFiles = () =>
  stubFetch({
    [VIX3M_URL]: () => new Response(cboeCsv(VIX3M_ROWS)),
    [VIX_URL]: () => new Response(cboeCsv(VIX_ROWS)),
  });

// ── centsOf ─────────────────────────────────────────────────────────────────

describe('centsOf', () => {
  it.each([
    [25.47, 2547],
    [26.36, 2636],
    [0.01, 1],
    [72.98, 7298],
    [9999.99, 999_999],
    // What parseFloat gives for a 6-decimal Cboe field.
    [Number.parseFloat('25.470000'), 2547],
  ])('reads %s as %s cents', (value, cents) => {
    expect(centsOf(value)).toBe(cents);
  });

  it.each([
    ['NaN', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
    ['zero', 0],
    ['negative', -3.2],
    ['at the DECIMAL(6,2) limit', 10_000],
    ['a third decimal', 25.473],
  ])('refuses %s', (_name, value) => {
    expect(centsOf(value)).toBeNull();
  });
});

// ── The download ────────────────────────────────────────────────────────────

describe('downloadCboe', () => {
  it('reads the close of both files by ISO date, the hand-checked dates exact', async () => {
    const fetchStub = okFiles();

    const cboe = await downloadCboe();

    expect(fetchStub.mock.calls.map((c) => c[0]).sort()).toEqual(
      [VIX3M_URL, VIX_URL].sort(),
    );
    expect(cboe.vix3m.get('2026-11-24')).toBe(25.47);
    expect(cboe.vix3m.get('2026-11-25')).toBe(26.29);
    expect(cboe.vix.get('2026-11-24')).toBe(26.36);
    expect(cboe.vix.get('2026-11-25')).toBe(28.29);
    // The holiday row is in the VIX file only.
    expect(cboe.vix.has('2026-11-26')).toBe(true);
    expect(cboe.vix3m.has('2026-11-26')).toBe(false);
  });

  it('lets fetch follow the 307 to cdn-api.cboe.com: it never sets redirect', async () => {
    const fetchStub = okFiles();

    await downloadCboe();

    for (const call of fetchStub.mock.calls) {
      const init = call[1] as RequestInit;
      expect(init).not.toHaveProperty('redirect');
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('fails by name on an HTTP error from the VIX3M file', async () => {
    stubFetch({
      [VIX3M_URL]: () => new Response('down', { status: 503 }),
      [VIX_URL]: () => new Response(cboeCsv(VIX_ROWS)),
    });

    await expect(downloadCboe()).rejects.toThrow(
      'Cboe VIX3M download failed: HTTP 503',
    );
  });

  it('fails by name on an HTTP error from the VIX file', async () => {
    stubFetch({
      [VIX3M_URL]: () => new Response(cboeCsv(VIX3M_ROWS)),
      [VIX_URL]: () => new Response('gone', { status: 404 }),
    });

    await expect(downloadCboe()).rejects.toThrow(
      'Cboe VIX download failed: HTTP 404',
    );
  });

  it('fails by name when a file holds no data row', async () => {
    stubFetch({
      [VIX3M_URL]: () => new Response('DATE,OPEN,HIGH,LOW,CLOSE\n'),
      [VIX_URL]: () => new Response(cboeCsv(VIX_ROWS)),
    });

    await expect(downloadCboe()).rejects.toThrow(
      'Cboe VIX3M file parsed to no rows',
    );
  });

  it.each([
    ['an HTML page', '<html>not a csv</html>'],
    ['a moved column', 'DATE,CLOSE,OPEN,HIGH,LOW\n11/24/2026,25,25,25,25\n'],
    ['a renamed column', 'Date,Open,High,Low,Close\n11/24/2026,25,25,25,25\n'],
    ['an empty file', ''],
  ])(
    'refuses %s: the first line must be DATE,OPEN,HIGH,LOW,CLOSE',
    async (_n, body) => {
      stubFetch({
        [VIX3M_URL]: () => new Response(cboeCsv(VIX3M_ROWS)),
        [VIX_URL]: () => new Response(body),
      });

      await expect(downloadCboe()).rejects.toThrow(
        'Cboe VIX file does not start with the header DATE,OPEN,HIGH,LOW,CLOSE',
      );
    },
  );

  it.each([
    ['no final line break', (csv: string) => csv.trimEnd()],
    ['a last line cut short', (csv: string) => csv.trimEnd().slice(0, -4)],
    ['a last line cut in half', (csv: string) => csv.trimEnd().slice(0, -33)],
  ])('refuses a file with %s: a cut-off download', async (_name, cut) => {
    stubFetch({
      [VIX3M_URL]: () => new Response(cut(cboeCsv(VIX3M_ROWS))),
      [VIX_URL]: () => new Response(cboeCsv(VIX_ROWS)),
    });

    await expect(downloadCboe()).rejects.toThrow(
      'Cboe VIX3M file does not end with a line break (a cut-off download?)',
    );
  });

  it('reads a file with Windows line endings and a byte-order mark', async () => {
    const bom = String.fromCodePoint(0xfe_ff);
    const crlf = `${bom}${cboeCsv(VIX3M_ROWS).replaceAll('\n', '\r\n')}`;
    stubFetch({
      [VIX3M_URL]: () => new Response(crlf),
      [VIX_URL]: () => new Response(cboeCsv(VIX_ROWS)),
    });

    const cboe = await downloadCboe();

    expect(cboe.vix3m.get('2026-11-25')).toBe(26.29);
  });

  it('refuses a file that repeats a date: the data lines outnumber the dates read', async () => {
    const repeated = `${cboeCsv(VIX3M_ROWS)}11/25/2026,26.000000,27.000000,25.000000,26.290000\n`;
    stubFetch({
      [VIX3M_URL]: () => new Response(repeated),
      [VIX_URL]: () => new Response(cboeCsv(VIX_ROWS)),
    });

    await expect(downloadCboe()).rejects.toThrow(
      'Cboe VIX3M file has 5 data lines but 4 distinct dates were read',
    );
  });

  it('refuses a file with a row that does not parse: a dropped row would be a silent gap', async () => {
    const damaged = `${cboeCsv(VIX3M_ROWS)}11/30/2026,24.0,,23.0,24.0\n`;
    stubFetch({
      [VIX3M_URL]: () => new Response(damaged),
      [VIX_URL]: () => new Response(cboeCsv(VIX_ROWS)),
    });

    await expect(downloadCboe()).rejects.toThrow(
      'Cboe VIX3M file has 5 data lines but 4 distinct dates were read',
    );
  });

  it('names the file when the connection fails', async () => {
    stubFetch({
      [VIX3M_URL]: () => Promise.reject(new TypeError('fetch failed')),
      [VIX_URL]: () => new Response(cboeCsv(VIX_ROWS)),
    });

    await expect(downloadCboe()).rejects.toThrow(
      'Cboe VIX3M download failed: fetch failed',
    );
  });

  it('names the file when the body fails to arrive on a 2xx', async () => {
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new TypeError('terminated'));
      },
    });
    stubFetch({
      [VIX3M_URL]: () => new Response(cboeCsv(VIX3M_ROWS)),
      [VIX_URL]: () => new Response(broken),
    });

    await expect(downloadCboe()).rejects.toThrow(
      'Cboe VIX download failed: terminated',
    );
  });
});

// ── The plan ────────────────────────────────────────────────────────────────

describe('planBackfill', () => {
  it('fills a NULL close from Cboe: 11-24 is 25.47 and 11-25 is 26.29, not shifted', () => {
    const plan = planBackfill(ALIGNED, CBOE, ALL, new Set());

    expect(plan.fills).toEqual([
      { date: '2026-11-23', vix: '24.80', vix3m: '24.01' },
      { date: '2026-11-24', vix: '26.36', vix3m: '25.47' },
      { date: '2026-11-25', vix: '28.29', vix3m: '26.29' },
      { date: '2026-11-27', vix: '26.10', vix3m: '24.90' },
    ]);
    expect(plan.fills.find((f) => f.date === '2026-11-25')?.vix3m).not.toBe(
      '25.47',
    );
    expect(plan.skips).toEqual([]);
    expect(plan.unplanned).toEqual([]);
    expect(plan.outcomesRead).toBe(4);
  });

  it('skips a date Cboe has no VIX3M row for, though the VIX file has one: the join is on the VIX3M dates', () => {
    const plan = planBackfill(
      [out('2026-11-26', '28.29'), ...ALIGNED],
      CBOE,
      ALL,
      new Set(),
    );

    expect(plan.skips).toEqual([
      expect.objectContaining({
        date: '2026-11-26',
        reason: 'no_cboe_vix3m',
      }),
    ]);
    expect(plan.fills.map((f) => f.date)).not.toContain('2026-11-26');
  });

  it('skips a date whose outcomes vix_close is NULL: no VIX to check', () => {
    const plan = planBackfill([out('2026-11-24', null)], CBOE, ALL, new Set());

    expect(plan.fills).toEqual([]);
    expect(plan.skips).toEqual([
      expect.objectContaining({ date: '2026-11-24', reason: 'no_vix_close' }),
    ]);
  });

  it('skips a date Cboe has a VIX3M row for but no VIX row', () => {
    const plan = planBackfill(
      [out('2026-11-24', '26.36')],
      {
        vix3m: CBOE.vix3m,
        vix: new Map(),
      },
      ALL,
      new Set(),
    );

    expect(plan.skips).toEqual([
      expect.objectContaining({ date: '2026-11-24', reason: 'no_cboe_vix' }),
    ]);
  });

  it('skips a date whose VIX is more than 0.01 from Cboe: a shifted file', () => {
    // A Cboe VIX file shifted one session: 11-25 carries 11-24's close.
    const shifted: CboeCloses = {
      vix3m: CBOE.vix3m,
      vix: new Map([
        ['2026-11-24', 24.8],
        ['2026-11-25', 26.36],
      ]),
    };

    const plan = planBackfill(
      [out('2026-11-24', '26.36'), out('2026-11-25', '28.29')],
      shifted,
      ALL,
      new Set(),
    );

    expect(plan.fills).toEqual([]);
    expect(plan.skips.map((s) => [s.date, s.reason])).toEqual([
      ['2026-11-24', 'vix_mismatch'],
      ['2026-11-25', 'vix_mismatch'],
    ]);
    expect(plan.skips[1]?.detail).toBe(
      'outcomes.vix_close 28.29 vs Cboe VIX 26.36',
    );
  });

  it.each([
    ['26.35', true],
    ['26.37', true],
    ['26.36', true],
    ['26.34', false],
    ['26.38', false],
  ])(
    'meets the alignment tolerance at one cent: outcomes VIX %s fills %s',
    (vix, fills) => {
      const plan = planBackfill([out('2026-11-24', vix)], CBOE, ALL, new Set());

      expect(plan.fills).toHaveLength(fills ? 1 : 0);
      expect(plan.skips).toHaveLength(fills ? 0 : 1);
    },
  );

  it('skips a Cboe close that is not a 2-decimal value, in either file', () => {
    const odd: CboeCloses = {
      vix3m: new Map([
        ['2026-11-24', 25.473],
        ['2026-11-25', 26.29],
      ]),
      vix: new Map([
        ['2026-11-24', 26.36],
        ['2026-11-25', 28.291],
      ]),
    };

    const plan = planBackfill(
      [out('2026-11-24', '26.36'), out('2026-11-25', '28.29')],
      odd,
      ALL,
      new Set(),
    );

    expect(plan.fills).toEqual([]);
    expect(plan.skips.map((s) => [s.date, s.reason])).toEqual([
      ['2026-11-24', 'bad_cboe_value'],
      ['2026-11-25', 'bad_cboe_value'],
    ]);
  });

  it('reads nothing after --through', () => {
    const plan = planBackfill(
      ALIGNED,
      CBOE,
      { date: null, through: '2026-11-24' },
      new Set(),
    );

    expect(plan.fills.map((f) => f.date)).toEqual(['2026-11-23', '2026-11-24']);
    expect(plan.outcomesRead).toBe(2);
  });

  it('plans only the one date, and still checks the others for closes it did not make', () => {
    const plan = planBackfill(
      [
        out('2026-11-23', null), // a skip, if it were in scope
        out('2026-11-24', '26.36'),
        out('2026-11-25', '28.29', '30.00'), // not Cboe's 26.29
      ],
      CBOE,
      { date: '2026-11-24', through: '2026-11-28' },
      new Set(),
    );

    expect(plan.fills.map((f) => f.date)).toEqual(['2026-11-24']);
    expect(plan.skips).toEqual([]);
    expect(plan.unplanned.map((u) => u.date)).toEqual(['2026-11-25']);
  });

  it('counts a stored close an undo file records as already set, and writes no more', () => {
    const plan = planBackfill(
      [
        out('2026-11-24', '26.36', '25.47'),
        out('2026-11-25', '28.29', '26.29'),
      ],
      CBOE,
      ALL,
      WRITTEN,
    );

    expect(plan.fills).toEqual([]);
    expect(plan.alreadySet).toEqual([
      { date: '2026-11-24', stored: '25.47' },
      { date: '2026-11-25', stored: '26.29' },
    ]);
    expect(plan.unplanned).toEqual([]);
  });

  it('keeps a recorded close as already set when the gates no longer pass: it is this tool’s own write', () => {
    const plan = planBackfill(
      [
        out('2026-11-24', '30.00', '25.47'),
        out('2026-11-26', '28.29', '27.00'),
      ],
      CBOE,
      ALL,
      provenanceOf(
        [
          {
            file: '/b/undo-x.json',
            database: 'h/db',
            fills: [
              { date: '2026-11-24', vix3m: '25.47' },
              { date: '2026-11-26', vix3m: '27.00' },
            ],
          },
        ],
        'h/db',
      ),
    );

    expect(plan.alreadySet.map((a) => a.date)).toEqual([
      '2026-11-24',
      '2026-11-26',
    ]);
    expect(plan.unplanned).toEqual([]);
  });

  it('lists a stored close equal to Cboe’s as unplanned when no undo file records it: a correct live write matches Cboe too', () => {
    const plan = planBackfill(
      [
        out('2026-11-24', '26.36', '25.47'),
        out('2026-11-25', '28.29', '26.30'),
      ],
      CBOE,
      ALL,
      new Set(),
    );

    expect(plan.fills).toEqual([]);
    expect(plan.alreadySet).toEqual([]);
    expect(plan.unplanned).toEqual([
      {
        date: '2026-11-24',
        stored: '25.47',
        why: "no undo file of this tool records it: a live write, or one from elsewhere (it matches Cboe's 25.47)",
      },
      {
        date: '2026-11-25',
        stored: '26.30',
        why: "no undo file of this tool records it: a live write, or one from elsewhere (it matches Cboe's 26.29)",
      },
    ]);
  });

  it('lists a close recorded for another date or another value as unplanned: the pair must match', () => {
    const plan = planBackfill(
      [
        out('2026-11-24', '26.36', '25.48'), // WRITTEN has 25.47
        out('2026-11-27', '26.10', '25.47'), // WRITTEN has 25.47 for 11-24
      ],
      CBOE,
      ALL,
      WRITTEN,
    );

    expect(plan.alreadySet).toEqual([]);
    expect(plan.unplanned.map((u) => u.date)).toEqual([
      '2026-11-24',
      '2026-11-27',
    ]);
  });

  it('says a stored close differs from Cboe by more than 0.01, when no undo file records it', () => {
    const plan = planBackfill(
      [out('2026-11-25', '28.29', '26.31')],
      CBOE,
      ALL,
      new Set(),
    );

    expect(plan.fills).toEqual([]);
    expect(plan.unplanned).toEqual([
      {
        date: '2026-11-25',
        stored: '26.31',
        why: "no undo file of this tool records it, and it differs from Cboe's 26.29 by more than 0.01",
      },
    ]);
  });

  it('says a stored close the gates cannot check is unplanned, when no undo file records it', () => {
    const plan = planBackfill(
      [out('2026-11-26', '28.29', '27.00'), out('2026-11-24', null, '25.47')],
      CBOE,
      ALL,
      new Set(),
    );

    expect(plan.unplanned.map((u) => u.date)).toEqual([
      '2026-11-26',
      '2026-11-24',
    ]);
    expect(plan.unplanned[0]?.why).toBe(
      'no undo file of this tool records it, and it cannot be checked against Cboe: Cboe has no VIX3M row for this date',
    );
    expect(plan.alreadySet).toEqual([]);
  });

  describe('Cboe has not posted the through date', () => {
    const THROUGH_30 = { date: null, through: '2026-11-30' } as const;
    const WITH_30 = [...ALIGNED, out('2026-11-30', '25.00')];
    /** Both Cboe files carry 11-30 (and the dates before it). */
    const POSTED: CboeCloses = {
      vix3m: new Map([...VIX3M_ROWS, ['2026-11-30', 24.0] as const]),
      vix: new Map([...VIX_ROWS, ['2026-11-30', 25.0] as const]),
    };

    it('is flagged when the through date has an outcomes row and the VIX3M file has no row for it, with that file’s newest date', () => {
      const plan = planBackfill(WITH_30, CBOE, THROUGH_30, new Set());

      expect(plan.notPosted).toEqual({
        through: '2026-11-30',
        file: 'VIX3M',
        newest: '2026-11-27',
      });
      expect(plan.skips.map((s) => s.date)).toContain('2026-11-30');
    });

    it('is flagged when only the VIX file lacks the through date: it can post hours after the VIX3M file', () => {
      const plan = planBackfill(
        WITH_30,
        { vix3m: POSTED.vix3m, vix: CBOE.vix },
        THROUGH_30,
        new Set(),
      );

      expect(plan.notPosted).toEqual({
        through: '2026-11-30',
        file: 'VIX',
        newest: '2026-11-27',
      });
      expect(plan.skips.map((s) => [s.date, s.reason])).toContainEqual([
        '2026-11-30',
        'no_cboe_vix',
      ]);
    });

    it('names the VIX3M file when neither file has the date', () => {
      const plan = planBackfill(WITH_30, CBOE, THROUGH_30, new Set());

      expect(plan.notPosted?.file).toBe('VIX3M');
    });

    it('is not flagged when both files have posted the date', () => {
      expect(
        planBackfill(WITH_30, POSTED, THROUGH_30, new Set()).notPosted,
      ).toBeNull();
      expect(planBackfill(ALIGNED, CBOE, ALL, new Set()).notPosted).toBeNull();
      expect(
        planBackfill(
          ALIGNED,
          CBOE,
          { date: null, through: '2026-11-27' },
          new Set(),
        ).notPosted,
      ).toBeNull();
    });

    it('is not flagged for a gap: a file that lacks the date but has a later one has a holiday or a real hole, an ordinary skip', () => {
      // 11-26 is Thanksgiving: the VIX3M file has 11-27, so it is not behind.
      const holiday = planBackfill(
        [out('2026-11-26', '28.29')],
        CBOE,
        { date: null, through: '2026-11-26' },
        new Set(),
      );
      expect(holiday.notPosted).toBeNull();
      expect(holiday.skips.map((s) => s.reason)).toEqual(['no_cboe_vix3m']);

      // The VIX file lacks 11-24 but has 11-25 on: a hole in that file.
      const hole = planBackfill(
        [out('2026-11-24', '26.36')],
        { vix3m: CBOE.vix3m, vix: new Map([['2026-11-25', 28.29]]) },
        { date: null, through: '2026-11-24' },
        new Set(),
      );
      expect(hole.notPosted).toBeNull();
      expect(hole.skips.map((s) => s.reason)).toEqual(['no_cboe_vix']);
    });

    it('names the file that is behind even when the other file has a gap at the date', () => {
      // The VIX3M file lacks 11-26 but has later dates (a gap); the VIX file
      // stops at 11-25 (behind).
      const plan = planBackfill(
        [out('2026-11-26', '28.29')],
        { vix3m: CBOE.vix3m, vix: new Map([['2026-11-25', 28.29]]) },
        { date: null, through: '2026-11-26' },
        new Set(),
      );

      expect(plan.notPosted).toEqual({
        through: '2026-11-26',
        file: 'VIX',
        newest: '2026-11-25',
      });
    });

    it('is not flagged when the through date has no outcomes row (a weekend)', () => {
      expect(
        planBackfill(
          ALIGNED,
          CBOE,
          { date: null, through: '2026-11-28' },
          new Set(),
        ).notPosted,
      ).toBeNull();
    });

    it('is flagged for a one-date plan of the through date, not for another date', () => {
      const rows = WITH_30;

      expect(
        planBackfill(
          rows,
          CBOE,
          { date: '2026-11-30', through: '2026-11-30' },
          new Set(),
        ).notPosted,
      ).not.toBeNull();
      expect(
        planBackfill(
          rows,
          CBOE,
          { date: '2026-11-24', through: '2026-11-30' },
          new Set(),
        ).notPosted,
      ).toBeNull();
    });
  });
});

describe('provenanceOf', () => {
  const files = [
    {
      file: '/b/undo-a.json',
      database: 'h/db',
      fills: [
        { date: '2026-11-24', vix3m: '25.47' },
        { date: '2026-11-25', vix3m: '26.29' },
      ],
    },
    {
      file: '/b/undo-b.json',
      database: 'other/db',
      fills: [{ date: '2026-11-27', vix3m: '24.90' }],
    },
  ];

  it('holds the (date, value) pairs of the undo files written for this database', () => {
    const known = provenanceOf(files, 'h/db');

    expect(known.size).toBe(2);
    expect(known.has(provenanceKey('2026-11-24', '25.47'))).toBe(true);
    expect(known.has(provenanceKey('2026-11-27', '24.90'))).toBe(false);
  });

  it('is empty for a database no file was written for, and for the unreadable-URL sentinel', () => {
    expect(provenanceOf(files, 'third/db').size).toBe(0);
    expect(
      provenanceOf(
        [{ file: '/b/undo-c.json', database: NO_DATABASE, fills: [] }],
        NO_DATABASE,
      ).size,
    ).toBe(0);
  });
});

describe('readUndoFiles', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vix3m-undo-files-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const undo = (database: string, fills: object[]) =>
    JSON.stringify({
      note: 'n',
      createdAt: '2026-12-02T00:00:00.000Z',
      database,
      scope: { date: null, through: '2026-11-28' },
      fills,
    });

  it('reads every undo-*.json under the folder, oldest name first, and nothing else', () => {
    writeFileSync(
      join(dir, 'undo-b.json'),
      undo('h/db', [{ date: '2026-11-25', vix3m: '26.29' }]),
    );
    writeFileSync(
      join(dir, 'undo-a.json'),
      undo('h/db', [{ date: '2026-11-24', vix3m: '25.47' }]),
    );
    // A plan file, and a file that only looks like one, are not undo files.
    writeFileSync(join(dir, 'dry-run-all-x.json'), 'not json');
    writeFileSync(join(dir, 'undo-a.json.bak'), 'not json');

    const files = readUndoFiles(dir);

    expect(files.map((f) => [basename(f.file), f.fills[0]?.date])).toEqual([
      ['undo-a.json', '2026-11-24'],
      ['undo-b.json', '2026-11-25'],
    ]);
    expect(files.every((f) => isAbsolute(f.file))).toBe(true);
    expect(files[0]?.database).toBe('h/db');
  });

  it('is empty for a folder that does not exist yet', () => {
    expect(readUndoFiles(join(dir, 'not-yet'))).toEqual([]);
  });

  it('refuses an undo file this tool did not write, naming it and the folder, instead of guessing', () => {
    writeFileSync(join(dir, 'undo-bad.json'), '{"fills": 3}');

    expect(() => readUndoFiles(dir)).toThrow(
      /undo-bad\.json is not a undo file/,
    );
    expect(() => readUndoFiles(dir)).toThrow(
      /move it out or pass another --backup-dir/,
    );
  });

  it('passes on a failure that is not a missing folder', () => {
    // A path through a file: readdir fails with ENOTDIR, not ENOENT.
    writeFileSync(join(dir, 'a-file'), 'x');

    expect(() => readUndoFiles(join(dir, 'a-file'))).toThrow();
  });
});

// ── Comparing with the reviewed plan ────────────────────────────────────────

describe('comparePlan', () => {
  const fills = [
    { date: '2026-11-24', vix: '26.36', vix3m: '25.47' },
    { date: '2026-11-25', vix: '28.29', vix3m: '26.29' },
  ];

  const fresh = (over: Partial<BackfillPlan> = {}): BackfillPlan => ({
    scope: ALL,
    outcomesRead: 2,
    fills,
    alreadySet: [],
    skips: [],
    unplanned: [],
    notPosted: null,
    ...over,
  });

  it('is empty when the fresh plan is the file', () => {
    expect(comparePlan({ fills }, fresh())).toEqual([]);
  });

  it('names a date planned now that the file did not list', () => {
    expect(comparePlan({ fills: fills.slice(0, 1) }, fresh())).toEqual([
      '2026-11-25: planned now (26.29) but not in the file',
    ]);
  });

  it('names a date whose value or outcomes VIX differs', () => {
    expect(
      comparePlan(
        {
          fills: [
            { ...fills[0]!, vix3m: '25.40' },
            { ...fills[1]!, vix: '28.30' },
          ],
        },
        fresh(),
      ),
    ).toEqual([
      '2026-11-24: the file has VIX3M 25.40 (outcomes VIX 26.36), now 25.47 (outcomes VIX 26.36)',
      '2026-11-25: the file has VIX3M 26.29 (outcomes VIX 28.30), now 26.29 (outcomes VIX 28.29)',
    ]);
  });

  it('names a listed date that is no longer planned', () => {
    expect(comparePlan({ fills }, fresh({ fills: fills.slice(0, 1) }))).toEqual(
      ['2026-11-25: in the file but no longer planned'],
    );
  });

  it('lets a listed date stand when it already holds the file value: a second apply writes nothing', () => {
    expect(
      comparePlan(
        { fills },
        fresh({
          fills: [],
          alreadySet: [
            { date: '2026-11-24', stored: '25.47' },
            { date: '2026-11-25', stored: '26.29' },
          ],
        }),
      ),
    ).toEqual([]);
  });

  it('does not let a listed date stand when it holds another value', () => {
    expect(
      comparePlan(
        { fills },
        fresh({
          fills: fills.slice(1),
          alreadySet: [{ date: '2026-11-24', stored: '25.48' }],
        }),
      ),
    ).toEqual(['2026-11-24: in the file but no longer planned']);
  });
});

// ── Verify ──────────────────────────────────────────────────────────────────

describe('verifyAgainstCboe', () => {
  it('sorts the sessions from the first live date: match, mismatch, NULL and no Cboe row', () => {
    const result = verifyAgainstCboe(
      [
        out('2026-11-23', '24.80', '99.00'), // before `from`: not read
        out('2026-11-24', '26.36', '25.47'),
        out('2026-11-25', '28.29', '25.47'), // a lagged session
        out('2026-11-27', '26.10', null),
        out('2026-11-30', '25.00', '24.00'), // Cboe has no row yet
      ],
      CBOE,
      '2026-11-24',
    );

    expect(result).toEqual({
      from: '2026-11-24',
      compared: 2,
      matched: 1,
      mismatches: [{ date: '2026-11-25', stored: '25.47', cboe: '26.29' }],
      nulls: ['2026-11-27'],
      unverified: ['2026-11-30'],
    });
  });

  it('matches at one cent and not at two', () => {
    const result = verifyAgainstCboe(
      [
        out('2026-11-24', '26.36', '25.46'),
        out('2026-11-25', '28.29', '26.31'),
      ],
      CBOE,
      '2026-11-24',
    );

    expect(result.matched).toBe(1);
    expect(result.mismatches.map((m) => m.date)).toEqual(['2026-11-25']);
  });

  it('reports a Cboe close it cannot read as a mismatch, not a match', () => {
    const result = verifyAgainstCboe(
      [out('2026-11-24', '26.36', '25.47')],
      { vix3m: new Map([['2026-11-24', 25.473]]), vix: new Map() },
      '2026-11-24',
    );

    expect(result.matched).toBe(0);
    expect(result.mismatches).toEqual([
      { date: '2026-11-24', stored: '25.47', cboe: '25.473' },
    ]);
  });
});

// ── Exit codes ──────────────────────────────────────────────────────────────

describe('exit codes', () => {
  const plan = (
    unplanned = 0,
    notPosted: BackfillPlan['notPosted'] = null,
  ): BackfillPlan => ({
    scope: ALL,
    outcomesRead: 1,
    fills: [{ date: '2026-11-24', vix: '26.36', vix3m: '25.47' }],
    alreadySet: [],
    skips: [],
    unplanned: Array.from({ length: unplanned }, () => ({
      date: '2026-11-25',
      stored: '30.00',
      why: 'x',
    })),
    notPosted,
  });
  const result = (over: Partial<RunResult> = {}): RunResult => ({
    apply: true,
    plan: plan(),
    planFile: 'p.json',
    applied: {
      undoFile: 'u.json',
      planned: 1,
      written: 1,
      changedSinceRead: [],
    },
    database: 'h/db',
    ...over,
  });

  it('is 0 for a dry run and for a full apply', () => {
    expect(exitCodeOf(result({ apply: false, applied: null }))).toBe(0);
    expect(exitCodeOf(result())).toBe(0);
  });

  it('is 1 for an apply that wrote fewer than it planned, or a date that changed', () => {
    const applied = {
      undoFile: 'u.json',
      planned: 1,
      written: 0,
      changedSinceRead: ['2026-11-24'],
    };
    expect(exitCodeOf(result({ applied }))).toBe(1);
    expect(exitCodeOf(result({ applied: { ...applied, written: 1 } }))).toBe(1);
    expect(
      exitCodeOf(
        result({ applied: { ...applied, changedSinceRead: [], written: 0 } }),
      ),
    ).toBe(1);
  });

  it('is 1 for a plan that holds a close it did not make, even a dry run', () => {
    expect(
      exitCodeOf(result({ apply: false, applied: null, plan: plan(1) })),
    ).toBe(1);
  });

  it('is 1 for a plan whose through date Cboe has not posted, even a dry run', () => {
    const notPosted = {
      through: '2026-11-30',
      file: 'VIX3M',
      newest: '2026-11-27',
    } as const;

    expect(
      exitCodeOf(
        result({ apply: false, applied: null, plan: plan(0, notPosted) }),
      ),
    ).toBe(1);
  });

  it('is 1 for an undo that restored fewer than the file holds, 0 otherwise', () => {
    const undo = (over: Partial<UndoResult>): UndoResult => ({
      apply: true,
      rows: 2,
      restored: 2,
      changedSince: [],
      database: 'h/db',
      ...over,
    });
    expect(exitCodeOfUndo(undo({}))).toBe(0);
    expect(exitCodeOfUndo(undo({ restored: 1 }))).toBe(1);
    expect(exitCodeOfUndo(undo({ changedSince: ['2026-11-24'] }))).toBe(1);
    expect(exitCodeOfUndo(undo({ apply: false, restored: 0 }))).toBe(0);
  });

  it('is 1 for a verify with a mismatch or a NULL close, 0 for a clean one', () => {
    const verify = (mismatches: number, nulls: string[] = []) => ({
      from: '2026-11-24',
      database: 'h/db',
      compared: 1,
      matched: 0,
      mismatches: Array.from({ length: mismatches }, () => ({
        date: '2026-11-25',
        stored: '1.00',
        cboe: '2.00',
      })),
      nulls,
      unverified: ['2026-12-01'],
    });
    expect(exitCodeOfVerify(verify(0))).toBe(0);
    expect(exitCodeOfVerify(verify(1))).toBe(1);
    expect(exitCodeOfVerify(verify(0, ['2026-11-27']))).toBe(1);
  });
});

// ── Arguments ───────────────────────────────────────────────────────────────

describe('parseArgs', () => {
  it('defaults to a dry run of every date through --through', () => {
    expect(parseArgs(['--through', '2026-11-28'])).toMatchObject({
      apply: false,
      all: false,
      date: null,
      through: '2026-11-28',
      planFile: null,
      undoFile: null,
      verifyFrom: null,
      backupDir: 'docs/tmp/vix3m-backfill',
      envFile: null,
      help: false,
    });
  });

  it('takes the one-date dry run, the apply, the undo and the verify', () => {
    expect(
      parseArgs(['--through', '2026-11-28', '--date', '2026-11-24']),
    ).toMatchObject({ date: '2026-11-24', through: '2026-11-28' });
    expect(parseArgs(['--apply', '--plan', 'p.json', '--all'])).toMatchObject({
      apply: true,
      all: true,
      planFile: 'p.json',
    });
    expect(parseArgs(['--plan', 'p.json'])).toMatchObject({
      apply: false,
      planFile: 'p.json',
    });
    expect(parseArgs(['--undo-file', 'u.json', '--apply'])).toMatchObject({
      undoFile: 'u.json',
      apply: true,
    });
    expect(parseArgs(['--verify-from', '2026-12-03'])).toMatchObject({
      verifyFrom: '2026-12-03',
    });
  });

  it('takes --backup-dir and --env-file, and --help alone', () => {
    expect(
      parseArgs([
        '--through',
        '2026-11-28',
        '--backup-dir',
        'out',
        '--env-file',
        'x/.env.local',
        '--dry-run',
      ]),
    ).toMatchObject({ backupDir: 'out', envFile: 'x/.env.local' });
    expect(parseArgs(['--help']).help).toBe(true);
    expect(parseArgs(['-h']).help).toBe(true);
  });

  it.each([
    [[], /--through <date> is required/],
    [['--date', '2026-11-24'], /--through <date> is required/],
    [
      ['--through', '2026-11-24', '--date', '2026-11-25'],
      /--date must be on or before --through/,
    ],
    [['--through'], /--through needs a value/],
    [['--through', '--apply'], /--through needs a value/],
    [['--through', '2026-02-30'], /--through must be a real date/],
    [['--through', '11/28/2026'], /--through must be a real date/],
    [
      ['--through', '2026-11-28', '--apply'],
      /Refusing to apply without --plan/,
    ],
    [
      ['--through', '2026-11-28', '--all'],
      /--all only confirms --apply --plan/,
    ],
    [['--plan', 'p.json', '--all'], /--all only confirms --apply --plan/],
    [
      ['--plan', 'p.json', '--through', '2026-11-28'],
      /--plan names its own scope/,
    ],
    [
      ['--plan', 'p.json', '--date', '2026-11-24'],
      /--plan names its own scope/,
    ],
    [['--plan'], /--plan needs a value/],
    [['--undo-file', 'u.json', '--plan', 'p.json'], /--undo-file restores/],
    [
      ['--undo-file', 'u.json', '--through', '2026-11-28'],
      /--undo-file restores/,
    ],
    [['--verify-from', '2026-12-03', '--apply'], /--verify-from is read-only/],
    [
      ['--verify-from', '2026-12-03', '--through', '2026-12-04'],
      /--verify-from is read-only/,
    ],
    [
      ['--through', '2026-11-28', '--dry-run', '--apply', '--plan', 'p.json'],
      /--dry-run and --apply contradict/,
    ],
    [['--no-such-flag'], /unknown argument --no-such-flag/],
  ])('rejects %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });

  it('checks a date by calendar, not by shape', () => {
    expect(checkDate('--date', '2028-02-29')).toBe('2028-02-29');
    expect(() => checkDate('--date', '2027-02-29')).toThrow(
      '--date must be a real date',
    );
    expect(() => checkDate('--date', undefined)).toThrow(
      '--date needs a value',
    );
  });

  it('prints the cut-off rule and the one-date-first rule in the usage', () => {
    expect(USAGE).toContain('--through is required');
    expect(USAGE).toContain('One date first');
    expect(USAGE).toContain('--verify-from <D> is read-only');
  });

  it('prints in the usage when to run it, what the guard accepts, and what an undo does and does not cover', () => {
    // After Cboe posts both files, not after the outcomes run.
    expect(USAGE).toContain('VIX3M about 16:30 CT, VIX can be later');
    expect(USAGE).not.toContain('outcomes run');
    // The guard: an undo file of this tool, not a match with Cboe.
    expect(USAGE).toContain(
      'no undo file of this tool in --backup-dir records',
    );
    expect(USAGE).toContain('same --backup-dir');
    // --through may not pass the newest outcomes date.
    expect(USAGE).toContain('later than the newest outcomes date');
    // The undo matches on value, and a full undo needs every file.
    expect(USAGE).toContain('also NULL an equal live write');
    expect(USAGE).toContain('both the one-date file and the --all file');
    // Verify exits 1 on a NULL close as well as a mismatch.
    expect(USAGE).toContain('Exit 1 on a mismatch or a NULL close');
  });
});

// ── The report ──────────────────────────────────────────────────────────────

describe('reports', () => {
  it('lists every date to fill with the VIX it was checked on, the skips by reason, and the plan file', () => {
    const plan = planBackfill(
      [
        out('2026-11-21', '10.00'),
        out('2026-11-23', null),
        ...ALIGNED.slice(1),
        out('2026-11-26', '28.29'),
      ],
      CBOE,
      ALL,
      new Set(),
    );

    const text = formatReport({ plan, planFile: '/abs/dry-run.json' });

    expect(text).toContain('Scope: every date through 2026-11-28');
    expect(text).toContain('outcomes rows read (on or before 2026-11-28): 6');
    expect(text).toContain('Planned: 3 dates to fill');
    expect(text).toContain(
      '2026-11-24  VIX3M 25.47  (outcomes vix_close 26.36)',
    );
    expect(text).toContain(
      '2026-11-25  VIX3M 26.29  (outcomes vix_close 28.29)',
    );
    expect(text).toContain('No Cboe VIX3M row (2): 2026-11-21, 2026-11-26');
    expect(text).toContain(
      'No VIX to check (outcomes.vix_close is NULL) (1): 2026-11-23',
    );
    expect(text).not.toContain('REFUSED');
    expect(text).toContain('Plan file: /abs/dry-run.json');
  });

  it('names the one date, and the mismatches one by one with their values', () => {
    const plan = planBackfill(
      [out('2026-11-24', '26.36'), out('2026-11-25', '28.00')],
      CBOE,
      ALL,
      new Set(),
    );

    const text = formatReport({ plan, planFile: null });

    expect(text).toContain('VIX mismatch (more than 0.01 from Cboe) (1):');
    expect(text).toContain(
      '  2026-11-25: outcomes.vix_close 28.00 vs Cboe VIX 28.29',
    );
    expect(text).not.toContain('Plan file');
    expect(
      formatReport({
        plan: planBackfill(
          [out('2026-11-24', '26.36')],
          CBOE,
          { date: '2026-11-24', through: '2026-11-28' },
          new Set(),
        ),
        planFile: null,
      }),
    ).toContain('Scope: 2026-11-24 (through 2026-11-28)');
  });

  it('says REFUSED, with each close and why, and cuts a long list', () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      out(`2026-11-${String(10 + i)}`, '26.36', '30.00'),
    );
    const plan = planBackfill(many, CBOE, ALL, new Set());

    const text = formatReport({ plan, planFile: null });

    expect(text).toContain('REFUSED: 14 non-NULL vix3m_close values');
    expect(text).toContain(
      '2026-11-10: stored 30.00, no undo file of this tool records it',
    );
    expect(text).toContain('... and 2 more');
  });

  it('says NOT POSTED when a Cboe file lacks the through date, naming the file, its newest date and when to re-run', () => {
    const rows = [...ALIGNED, out('2026-11-30', '25.00')];
    const through = { date: null, through: '2026-11-30' } as const;

    const vix3mBehind = formatReport({
      plan: planBackfill(rows, CBOE, through, new Set()),
      planFile: null,
    });
    const vixBehind = formatReport({
      plan: planBackfill(
        rows,
        {
          vix3m: new Map([...VIX3M_ROWS, ['2026-11-30', 24.0] as const]),
          vix: CBOE.vix,
        },
        through,
        new Set(),
      ),
      planFile: null,
    });

    expect(vix3mBehind).toContain(
      'NOT POSTED: Cboe has not posted 2026-11-30 to its VIX3M file yet; its newest VIX3M row is 2026-11-27. Re-run after Cboe posts both files (VIX3M about 16:30 CT, VIX can be later). --apply will refuse until then.',
    );
    expect(vixBehind).toContain(
      'NOT POSTED: Cboe has not posted 2026-11-30 to its VIX file yet; its newest VIX row is 2026-11-27. Re-run after Cboe posts both files (VIX3M about 16:30 CT, VIX can be later). --apply will refuse until then.',
    );
  });

  it('says nothing about posting when Cboe has posted', () => {
    expect(
      formatReport({
        plan: planBackfill(ALIGNED, CBOE, ALL, new Set()),
        planFile: null,
      }),
    ).not.toContain('NOT POSTED');
  });

  it('cuts a long list of mismatches', () => {
    const rows = Array.from({ length: 14 }, (_, i) =>
      out(`2026-11-${String(10 + i)}`, '1.00'),
    );
    const cboe: CboeCloses = {
      vix3m: new Map(rows.map((r) => [r.date, 25.47])),
      vix: new Map(rows.map((r) => [r.date, 26.36])),
    };

    const text = formatReport({
      plan: planBackfill(rows, cboe, ALL, new Set()),
      planFile: null,
    });

    expect(text).toContain('VIX mismatch (more than 0.01 from Cboe) (14):');
    expect(text).toContain('... and 2 more');
  });

  it('reports an apply, the undo file, and the dates that changed since the read', () => {
    expect(
      formatApplyReport({
        undoFile: '/abs/undo.json',
        planned: 2,
        written: 1,
        changedSinceRead: ['2026-11-25'],
      }),
    ).toBe(
      [
        'Wrote 1 of 2 planned writes.',
        'Undo file: /abs/undo.json',
        'Earlier applies have their own undo files: a full undo needs each of them.',
        'Changed since the read, not written (1): 2026-11-25',
      ].join('\n'),
    );
    expect(
      formatApplyReport({
        undoFile: null,
        planned: 0,
        written: 0,
        changedSinceRead: [],
      }),
    ).toBe('Nothing to write: no date is left to fill.');
  });

  it('reports an undo, counted or applied', () => {
    const undo: UndoResult = {
      apply: false,
      rows: 3,
      restored: 0,
      changedSince: [],
      database: 'h/db',
    };
    expect(formatUndoReport(undo)).toContain('The undo file holds 3 writes.');
    expect(
      formatUndoReport({
        ...undo,
        apply: true,
        restored: 2,
        changedSince: ['2026-11-25'],
      }),
    ).toBe(
      [
        'Restored 2 of 3 writes.',
        'Changed since the backfill, not restored (1): 2026-11-25',
      ].join('\n'),
    );
  });

  it('reports a verify: the counts, each mismatch, the NULLs and the sessions with no Cboe row', () => {
    const text = formatVerifyReport({
      from: '2026-11-24',
      database: 'h/db',
      compared: 3,
      matched: 2,
      mismatches: [{ date: '2026-11-25', stored: '25.47', cboe: '26.29' }],
      nulls: ['2026-11-27'],
      unverified: ['2026-11-30'],
    });

    expect(text).toContain(
      'Sessions from 2026-11-24 on: 3 hold a close and have a Cboe row, 2 match within 0.01, 1 do not',
    );
    expect(text).toContain('  2026-11-25: stored 25.47, Cboe 26.29');
    expect(text).toContain(
      'NULL close, Cboe has the row (Schwab gave none) (1): 2026-11-27',
    );
    expect(text).toContain(
      'No Cboe VIX3M row yet, not compared (1): 2026-11-30',
    );
  });
});
