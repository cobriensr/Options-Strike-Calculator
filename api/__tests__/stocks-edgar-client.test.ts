// @vitest-environment node

/**
 * The EDGAR `submissions` projection (`getSubmissionsProjection`).
 *
 * Mocked at the module boundary: `fetch` (a global stub that answers by path
 * from a hand-made, EDGAR-shaped body), `limiterRedis` (the cache), the shared
 * EDGAR limiter and the logger. `SEC_USER_AGENT` is a synthetic value. Every
 * test runs on faked timers pinned to a "today", because the window is
 * measured from the New York calendar date.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGet, mockSet, mockAcquire, mockWarn } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockSet: vi.fn(),
  mockAcquire: vi.fn(),
  mockWarn: vi.fn(),
}));

vi.mock('../_lib/redis.js', () => ({
  limiterRedis: { get: mockGet, set: mockSet },
}));

vi.mock('../_lib/stocks/edgar-rate.js', () => ({
  acquireEdgarSlot: mockAcquire,
}));

vi.mock('../_lib/logger.js', () => ({
  default: {
    warn: mockWarn,
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { _resetEnvCache } from '../_lib/env.js';
import {
  EDGAR_TIMEOUT_MS,
  EdgarError,
  EdgarHttpError,
  EdgarNotConfiguredError,
  EdgarPayloadError,
  EdgarUnreachableError,
  getSubmissionsProjection,
  isUsIncorporation,
  normalizeCik,
} from '../_lib/stocks/edgar-client.js';
import type { SubmissionsProjection } from '../_lib/stocks/edgar-client.js';
import {
  failureOf,
  fetchMock,
  installFetchStub,
  reply,
  requestedPaths,
} from './helpers/edgar-fetch-stub.js';

// Every body below is hand-made and EDGAR-shaped. No recorded payload is
// committed, so the names and numbers mean nothing.

const USER_AGENT = 'test-agent test@example.com';
/** 10:00 in New York on the "today" the plan's fixtures use. */
const NOW = new Date('2026-12-17T15:00:00.000Z');
const CIK = '0000019617';
const CACHE_KEY = `stocks:edgar:sub:v1:${CIK}`;
const MAIN = `/submissions/CIK${CIK}.json`;
const page = (n: number): string =>
  `/submissions/CIK${CIK}-submissions-${String(n).padStart(3, '0')}.json`;

interface Row {
  form: string;
  filingDate: string;
  reportDate?: string;
  accession?: string;
  items?: string;
  primaryDocument?: string;
  acceptanceDateTime?: string;
}

interface FileRef {
  name: string;
  filingFrom: string;
  filingTo: string;
}

let nextAccession = 1;

/** A columnar block: `filings.recent`, or the top level of an older page. */
function columns(rows: Row[]): Record<string, string[]> {
  const accession = (row: Row): string =>
    row.accession ??
    `0000019617-26-${String(nextAccession++).padStart(6, '0')}`;
  const accessions = rows.map(accession);
  return {
    accessionNumber: accessions,
    filingDate: rows.map((r) => r.filingDate),
    reportDate: rows.map((r) => r.reportDate ?? ''),
    acceptanceDateTime: rows.map(
      (r) => r.acceptanceDateTime ?? `${r.filingDate}T14:30:00.000Z`,
    ),
    form: rows.map((r) => r.form),
    items: rows.map((r) => r.items ?? ''),
    primaryDocument: rows.map(
      (r, i) => r.primaryDocument ?? `doc-${accessions[i]}.htm`,
    ),
  };
}

function submission(options: {
  recent: Row[];
  files?: FileRef[];
  state?: string | null;
  name?: string;
  sic?: string;
  sicDescription?: string;
  tickers?: (string | null)[];
  exchanges?: (string | null)[];
}): Record<string, unknown> {
  return {
    cik: '19617',
    name: options.name ?? 'Example Corp',
    sic: options.sic ?? '6021',
    sicDescription: options.sicDescription ?? 'National Commercial Banks',
    stateOfIncorporation: options.state === undefined ? 'DE' : options.state,
    tickers: options.tickers ?? ['EXM'],
    exchanges: options.exchanges ?? ['NYSE'],
    filings: {
      recent: columns(options.recent),
      files: (options.files ?? []).map((f) => ({ filingCount: 1000, ...f })),
    },
  };
}

const fileRef = (n: number, filingFrom: string, filingTo: string): FileRef => ({
  name: page(n).replace('/submissions/', ''),
  filingFrom,
  filingTo,
});

/** Run a lookup of `CIK` and return its projection. */
function lookup(cik: string = CIK): Promise<SubmissionsProjection> {
  return getSubmissionsProjection(cik);
}

/** Today's default fixture: a US filer with nothing on a page. */
function serve(
  rows: Row[],
  extra: Partial<Parameters<typeof submission>[0]> = {},
): void {
  reply(MAIN, submission({ recent: rows, ...extra }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv('SEC_USER_AGENT', USER_AGENT);
  _resetEnvCache();
  nextAccession = 1;
  installFetchStub();
  mockGet.mockReset().mockResolvedValue(null);
  mockSet.mockReset().mockResolvedValue('OK');
  mockAcquire.mockReset().mockResolvedValue(undefined);
  mockWarn.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  _resetEnvCache();
});

describe('isUsIncorporation', () => {
  const STATES = [
    'AL',
    'AK',
    'AZ',
    'AR',
    'CA',
    'CO',
    'CT',
    'DE',
    'FL',
    'GA',
    'HI',
    'ID',
    'IL',
    'IN',
    'IA',
    'KS',
    'KY',
    'LA',
    'ME',
    'MD',
    'MA',
    'MI',
    'MN',
    'MS',
    'MO',
    'MT',
    'NE',
    'NV',
    'NH',
    'NJ',
    'NM',
    'NY',
    'NC',
    'ND',
    'OH',
    'OK',
    'OR',
    'PA',
    'RI',
    'SC',
    'SD',
    'TN',
    'TX',
    'UT',
    'VT',
    'VA',
    'WA',
    'WV',
    'WI',
    'WY',
  ];

  // SEC's page lists "UNITED STATES" (X1) with the states, and files the
  // territories under "Other Countries".
  const DC_AND_UNITED_STATES = ['DC', 'X1'];
  const TERRITORIES = [
    ['GU', 'Guam'],
    ['PR', 'Puerto Rico'],
    ['VI', 'Virgin Islands, U.S.'],
    ['B5', 'American Samoa'],
    ['1V', 'Northern Mariana Islands'],
    ['2J', 'United States Minor Outlying Islands'],
  ] as const;

  it('accepts the 50 state codes', () => {
    expect(STATES).toHaveLength(50);
    for (const code of STATES) expect(isUsIncorporation(code)).toBe(true);
  });

  it.each(DC_AND_UNITED_STATES)('accepts %s', (code) => {
    expect(isUsIncorporation(code)).toBe(true);
  });

  it.each(TERRITORIES)('accepts the territory %s (%s)', (code) => {
    expect(isUsIncorporation(code)).toBe(true);
  });

  it('accepts all 58 codes: 50 states, DC, X1 and 6 territories', () => {
    const all = [
      ...STATES,
      ...DC_AND_UNITED_STATES,
      ...TERRITORIES.map(([code]) => code),
    ];
    expect(all).toHaveLength(58);
    expect(new Set(all).size).toBe(58);
    for (const code of all) expect(isUsIncorporation(code)).toBe(true);
  });

  it.each([
    ['a UK company', 'L2'],
    ['a Cayman company', 'K3'],
    ['Alberta', 'A0'],
    ['Canada, federal', 'Z4'],
    ['not an EDGAR code: American Samoa is B5', 'AS'],
    ['not an EDGAR code: the Northern Marianas are 1V', 'MP'],
    ['a blank code', ''],
    ['a blank-space code', ' '],
    ['a lowercase state', 'de'],
    ['a padded state', 'DE '],
  ])('rejects %s (%s)', (_label, code) => {
    expect(isUsIncorporation(code)).toBe(false);
  });

  it('rejects null', () => {
    expect(isUsIncorporation(null)).toBe(false);
  });
});

describe('the request', () => {
  it('asks data.sec.gov for the padded CIK with the agent and a gzip header, each after its slot', async () => {
    serve([{ form: '10-Q', filingDate: '2026-11-05' }]);

    await lookup();

    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      `https://data.sec.gov/submissions/CIK${CIK}.json`,
    );
    const init = fetchMock.mock.calls[0]![1] as {
      headers: Record<string, string>;
      signal: AbortSignal;
    };
    expect(init.headers['User-Agent']).toBe(USER_AGENT);
    expect(init.headers['Accept-Encoding']).toBe('gzip');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('takes a slot before every request, the pages included', async () => {
    reply(
      MAIN,
      submission({
        recent: [{ form: '10-Q', filingDate: '2026-11-05' }],
        files: [
          fileRef(1, '2025-10-01', '2025-12-15'),
          fileRef(2, '2025-05-01', '2025-09-30'),
        ],
      }),
    );
    reply(page(1), columns([{ form: '8-K', filingDate: '2025-12-10' }]));
    reply(page(2), columns([{ form: '8-K', filingDate: '2025-06-10' }]));

    await lookup();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mockAcquire).toHaveBeenCalledTimes(3);
    for (let i = 0; i < 3; i += 1) {
      expect(mockAcquire.mock.invocationCallOrder[i]!).toBeLessThan(
        fetchMock.mock.invocationCallOrder[i]!,
      );
    }
  });

  it('sets the plan values: a 10 s timeout', () => {
    expect(EDGAR_TIMEOUT_MS).toBe(10_000);
  });
});

describe('the CIK argument', () => {
  it.each([
    ['19617', 'unpadded'],
    ['0000019617', 'ten digits'],
    ['019617', 'padded part way'],
  ])(
    'pads %s (%s) to ten digits for the URL, the key and the projection',
    async (input) => {
      serve([{ form: '10-Q', filingDate: '2026-11-05' }]);

      const projection = await lookup(input);

      expect(requestedPaths()).toEqual([MAIN]);
      expect(mockGet).toHaveBeenCalledWith(CACHE_KEY);
      expect(mockSet.mock.calls[0]![0]).toBe(CACHE_KEY);
      expect(projection.cik).toBe(CIK);
    },
  );

  it.each([
    ['empty', ''],
    ['letters', 'abc'],
    ['signed', '-19617'],
    ['padded with a space', ' 19617'],
    ['exponent', '1e3'],
    ['eleven digits', '00000019617'],
    ['decimal', '196.17'],
  ])(
    'throws a plain Error naming the value for %s, before anything else',
    async (_label, bad) => {
      const error = await failureOf(lookup(bad));

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(EdgarError);
      expect(error).not.toBeInstanceOf(EdgarNotConfiguredError);
      expect((error as Error).message).toContain(JSON.stringify(bad));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockAcquire).not.toHaveBeenCalled();
    },
  );
});

describe('normalizeCik', () => {
  it.each([
    ['unpadded', '320193', '0000320193'],
    ['one digit', '1', '0000000001'],
    ['ten digits', '0000320193', '0000320193'],
    ['padded part way', '019617', '0000019617'],
  ])('pads %s to ten digits', (_label, input, expected) => {
    expect(normalizeCik(input)).toBe(expected);
  });

  it.each([
    ['empty', ''],
    ['eleven digits', '12345678901'],
    ['letters among digits', '12a'],
    ['letters', 'abc'],
    ['a leading space (nothing is trimmed)', ' 1'],
    ['a trailing space', '1 '],
    ['a trailing newline', '19617\n'],
    ['signed', '-19617'],
    ['decimal', '196.17'],
  ])('gives null for %s', (_label, input) => {
    expect(normalizeCik(input)).toBeNull();
  });
});

describe('the window', () => {
  it('pages filings.files for a filer whose 24 months span recent and a page', async () => {
    reply(
      MAIN,
      submission({
        recent: [
          { form: '10-Q', filingDate: '2026-11-05' },
          { form: '8-K', filingDate: '2025-12-16', items: '2.02' },
        ],
        files: [
          fileRef(2, '1994-01-20', '2024-01-01'),
          fileRef(1, '2025-10-01', '2025-12-15'),
        ],
      }),
    );
    reply(
      page(1),
      columns([
        { form: '8-K', filingDate: '2025-12-15', items: '5.02' },
        { form: '8-K', filingDate: '2025-10-20', items: '1.01' },
      ]),
    );

    const projection = await lookup();

    expect(requestedPaths()).toEqual([MAIN, page(1)]);
    expect(requestedPaths()).not.toContain(page(2));
    expect(projection.windowMonths).toBe(24);
    const eightKDates = projection.filings
      .filter((f) => f.form === '8-K')
      .map((f) => f.filingDate);
    expect(eightKDates).toEqual(['2025-12-16', '2025-12-15', '2025-10-20']);
  });

  it('a JPM-shaped CIK reads only its 24-month window, newest page first', async () => {
    reply(
      MAIN,
      submission({
        recent: [{ form: '10-Q', filingDate: '2026-10-30' }],
        files: [
          fileRef(4, '1994-01-20', '2023-02-28'),
          fileRef(2, '2025-04-01', '2025-08-31'),
          fileRef(3, '2024-12-20', '2025-03-31'),
          fileRef(1, '2025-09-01', '2025-12-15'),
          fileRef(5, '2023-03-01', '2024-12-16'),
        ],
      }),
    );
    for (const n of [1, 2, 3]) {
      reply(page(n), columns([{ form: '8-K', filingDate: '2025-01-01' }]));
    }

    await lookup();

    // Page 3 ends 2025-03-31 and starts 2024-12-20: inside the window. Page 5
    // ends the day before the window starts, so it stays out.
    expect(requestedPaths()).toEqual([MAIN, page(1), page(2), page(3)]);
  });

  it('measures the window from the New York date, and a page ending on its first day counts', async () => {
    // 2026-12-18T02:00Z is 21:00 on 2026-12-17 in New York. The window starts
    // 2024-12-17, so a page ending that day is in; by the UTC date (12-18) it
    // would be out.
    vi.setSystemTime(new Date('2026-12-18T02:00:00.000Z'));
    reply(
      MAIN,
      submission({
        recent: [{ form: '10-Q', filingDate: '2026-11-05' }],
        files: [
          fileRef(1, '2024-10-01', '2024-12-17'),
          fileRef(2, '2024-06-01', '2024-12-16'),
          fileRef(3, '1994-01-20', '2024-05-31'),
        ],
      }),
    );
    reply(page(1), columns([{ form: '8-K', filingDate: '2024-12-17' }]));

    await lookup();

    expect(requestedPaths()).toEqual([MAIN, page(1)]);
  });

  it('holds a window start that lands on a missing day to the month end', async () => {
    // 2028-02-29 less 24 months is 2026-02-29, which doesn't exist: the window
    // starts 2026-02-28.
    vi.setSystemTime(new Date('2028-02-29T15:00:00.000Z'));
    reply(
      MAIN,
      submission({
        recent: [{ form: '10-Q', filingDate: '2028-02-01' }],
        files: [
          fileRef(1, '2025-12-01', '2026-02-28'),
          fileRef(2, '2025-06-01', '2026-02-27'),
          fileRef(3, '1994-01-20', '2025-05-31'),
        ],
      }),
    );
    reply(page(1), columns([{ form: '8-K', filingDate: '2026-02-28' }]));

    await lookup();

    expect(requestedPaths()).toEqual([MAIN, page(1)]);
  });

  it('reads 60 months for a company incorporated outside the US', async () => {
    reply(
      MAIN,
      submission({
        state: 'L2',
        recent: [{ form: '20-F', filingDate: '2026-04-01' }],
        files: [
          fileRef(1, '2023-01-01', '2025-12-15'),
          fileRef(2, '2021-12-17', '2022-12-31'),
          fileRef(3, '1999-01-01', '2021-12-16'),
        ],
      }),
    );
    reply(page(1), columns([{ form: '8-K', filingDate: '2025-01-01' }]));
    reply(page(2), columns([{ form: '8-K', filingDate: '2022-01-01' }]));

    const projection = await lookup();

    expect(projection.windowMonths).toBe(60);
    expect(projection.stateOfIncorporation).toBe('L2');
    expect(requestedPaths()).toEqual([MAIN, page(1), page(2)]);
  });

  it.each([
    ['a state', 'DE'],
    ['"United States" (X1)', 'X1'],
    ['a territory (Guam)', 'GU'],
  ])(
    'reads 24 months when the state is %s, from the same pages',
    async (_label, state) => {
      reply(
        MAIN,
        submission({
          state,
          recent: [{ form: '10-K', filingDate: '2026-02-20' }],
          files: [
            fileRef(1, '2023-01-01', '2025-12-15'),
            fileRef(2, '2021-12-17', '2022-12-31'),
            fileRef(3, '1999-01-01', '2021-12-16'),
          ],
        }),
      );
      reply(page(1), columns([{ form: '8-K', filingDate: '2025-01-01' }]));

      const projection = await lookup();

      expect(projection.windowMonths).toBe(24);
      expect(projection.stateOfIncorporation).toBe(state);
      expect(requestedPaths()).toEqual([MAIN, page(1)]);
    },
  );

  it('trims the state: " DE " reads 24 months and the projection holds "DE"', async () => {
    reply(
      MAIN,
      submission({
        state: ' DE ',
        recent: [{ form: '10-K', filingDate: '2026-02-20' }],
        files: [
          fileRef(1, '2023-01-01', '2025-12-15'),
          fileRef(2, '2021-12-17', '2022-12-31'),
          fileRef(3, '1999-01-01', '2021-12-16'),
        ],
      }),
    );
    reply(page(1), columns([{ form: '8-K', filingDate: '2025-01-01' }]));

    const projection = await lookup();

    expect(projection.windowMonths).toBe(24);
    expect(projection.stateOfIncorporation).toBe('DE');
    expect(requestedPaths()).toEqual([MAIN, page(1)]);
  });

  it.each([
    ['blank', ''],
    ['spaces only', '   '],
    ['null', null],
  ])(
    'reads 60 months when the state is %s (the safe side)',
    async (_label, state) => {
      reply(
        MAIN,
        submission({
          state,
          recent: [{ form: '10-K', filingDate: '2026-02-20' }],
          files: [
            fileRef(1, '2023-01-01', '2025-12-15'),
            fileRef(2, '2021-12-17', '2022-12-31'),
            fileRef(3, '1999-01-01', '2021-12-16'),
          ],
        }),
      );
      reply(page(1), columns([{ form: '8-K', filingDate: '2025-01-01' }]));
      reply(page(2), columns([{ form: '8-K', filingDate: '2022-01-01' }]));

      const projection = await lookup();

      expect(projection.windowMonths).toBe(60);
      expect(projection.stateOfIncorporation).toBeNull();
      expect(requestedPaths()).toEqual([MAIN, page(1), page(2)]);
    },
  );

  it('a CIK first filing 3 years ago has every page read, and an 8-K12B 30 months old is kept', async () => {
    reply(
      MAIN,
      submission({
        recent: [{ form: '10-Q', filingDate: '2026-11-05' }],
        files: [
          fileRef(1, '2025-06-01', '2025-12-15'),
          fileRef(2, '2024-05-01', '2025-05-31'),
          // Ends before the 24-month window starts (2024-12-17).
          fileRef(3, '2023-12-18', '2024-04-30'),
        ],
      }),
    );
    reply(page(1), columns([{ form: '8-K', filingDate: '2025-07-01' }]));
    reply(page(2), columns([{ form: '8-K', filingDate: '2025-02-01' }]));
    reply(
      page(3),
      columns([
        { form: '8-K12B', filingDate: '2024-06-17', accession: 'successor-1' },
        { form: 'S-4', filingDate: '2023-12-18' },
      ]),
    );

    const projection = await lookup();

    expect(requestedPaths()).toEqual([MAIN, page(1), page(2), page(3)]);
    expect(projection.firstFilingDate).toBe('2023-12-18');
    expect(projection.filings.find((f) => f.form === '8-K12B')?.accession).toBe(
      'successor-1',
    );
  });

  it.each([
    ['2021-12-17', true],
    ['2021-12-16', false],
  ])('a first filing on %s is read in full: %s', async (first, readInFull) => {
    reply(
      MAIN,
      submission({
        recent: [{ form: '10-Q', filingDate: '2026-11-05' }],
        files: [
          fileRef(1, '2025-06-01', '2025-12-15'),
          fileRef(2, first, '2024-05-31'),
        ],
      }),
    );
    reply(page(1), columns([{ form: '8-K', filingDate: '2025-07-01' }]));
    reply(page(2), columns([{ form: '8-K', filingDate: first }]));

    await lookup();

    expect(requestedPaths()).toEqual(
      readInFull ? [MAIN, page(1), page(2)] : [MAIN, page(1)],
    );
  });
});

describe('firstFilingDate', () => {
  it('is the oldest filingFrom in filings.files', async () => {
    reply(
      MAIN,
      submission({
        recent: [{ form: '10-Q', filingDate: '2026-11-05' }],
        files: [
          fileRef(1, '2025-10-01', '2025-12-15'),
          fileRef(3, '1994-01-20', '2010-06-30'),
          fileRef(2, '2010-07-01', '2025-09-30'),
        ],
      }),
    );
    reply(page(1), columns([{ form: '8-K', filingDate: '2025-11-01' }]));
    reply(page(2), columns([{ form: '8-K', filingDate: '2025-01-01' }]));

    const projection = await lookup();

    expect(projection.firstFilingDate).toBe('1994-01-20');
  });

  it('is the oldest recent row when there is no page', async () => {
    serve([
      { form: '10-Q', filingDate: '2026-11-05' },
      { form: '8-K', filingDate: '2019-03-04' },
      { form: '10-K', filingDate: '2020-02-20' },
    ]);

    const projection = await lookup();

    expect(projection.firstFilingDate).toBe('2019-03-04');
  });

  it('is null for a CIK with no filings at all', async () => {
    serve([]);

    const projection = await lookup();

    expect(projection.firstFilingDate).toBeNull();
    expect(projection.filings).toEqual([]);
    expect(projection.latestByForm).toEqual({});
  });
});

describe('the rows kept', () => {
  it('keeps the latest 10-K, 10-Q, DEF 14A, 20-F and 40-F from every row read, ignoring /A', async () => {
    serve([
      { form: '10-K', filingDate: '2026-02-20', accession: 'k-new' },
      { form: '10-K', filingDate: '2025-02-20', accession: 'k-old' },
      { form: '10-K/A', filingDate: '2026-06-01', accession: 'k-amend' },
      { form: '10-Q', filingDate: '2026-11-05', accession: 'q-new' },
      { form: '10-Q', filingDate: '2026-08-05', accession: 'q-old' },
      { form: '10-Q/A', filingDate: '2026-12-01', accession: 'q-amend' },
      { form: 'DEF 14A', filingDate: '2026-04-10', accession: 'p-new' },
      { form: 'DEF 14A', filingDate: '2025-04-10', accession: 'p-old' },
      { form: 'DEFA14A', filingDate: '2026-05-01', accession: 'p-additional' },
      { form: '20-F', filingDate: '2026-03-30', accession: 'f20-new' },
      { form: '20-F', filingDate: '2025-03-30', accession: 'f20-old' },
      { form: '20-F/A', filingDate: '2026-09-01', accession: 'f20-amend' },
      { form: '40-F', filingDate: '2026-03-01', accession: 'f40-new' },
      // Older than the 24-month window: still counts.
      { form: '40-F', filingDate: '2021-03-01', accession: 'f40-old' },
    ]);

    const { latestByForm } = await lookup();

    expect(
      Object.fromEntries(
        Object.entries(latestByForm).map(([form, row]) => [
          form,
          row.accession,
        ]),
      ),
    ).toEqual({
      '10-K': 'k-new',
      '10-Q': 'q-new',
      'DEF 14A': 'p-new',
      '20-F': 'f20-new',
      '40-F': 'f40-new',
    });
  });

  it("a 10-KT newer than the last 10-K is latestByForm['10-K'], with form '10-KT', and filings still holds the newest plain 10-K", async () => {
    serve([
      { form: '10-K', filingDate: '2025-03-01', accession: 'k-plain' },
      { form: '10-KT', filingDate: '2026-02-27', accession: 'kt' },
      { form: '10-KT/A', filingDate: '2026-04-01', accession: 'kt-amend' },
      { form: '10-K', filingDate: '2024-03-01', accession: 'k-older' },
    ]);

    const projection = await lookup();

    expect(projection.latestByForm['10-K']).toMatchObject({
      form: '10-KT',
      accession: 'kt',
    });
    const held = projection.filings
      .filter((f) => f.form === '10-K' || f.form === '10-KT')
      .map((f) => [f.form, f.accession]);
    expect(held).toEqual([
      ['10-KT', 'kt'],
      ['10-K', 'k-plain'],
    ]);
  });

  it('a 10-K newer than the last 10-KT stays latestByForm[10-K]', async () => {
    serve([
      { form: '10-KT', filingDate: '2025-02-27', accession: 'kt' },
      { form: '10-K', filingDate: '2026-03-01', accession: 'k' },
    ]);

    const projection = await lookup();

    expect(projection.latestByForm['10-K']).toMatchObject({
      form: '10-K',
      accession: 'k',
    });
  });

  it.each([
    ['early row first', ['early', 'late']],
    ['late row first', ['late', 'early']],
  ])(
    'breaks a same-day tie by the later acceptance time (%s)',
    async (_label, order) => {
      const accepted: Record<string, string> = {
        early: '2026-11-05T12:00:00.000Z',
        late: '2026-11-05T21:00:00.000Z',
      };
      serve(
        order.map((accession) => ({
          form: '10-Q',
          filingDate: '2026-11-05',
          accession,
          acceptanceDateTime: accepted[accession],
        })),
      );

      const { latestByForm } = await lookup();

      expect(latestByForm['10-Q']?.accession).toBe('late');
    },
  );

  it("splits 8-K items, so '2.02,9.01' becomes ['2.02', '9.01']", async () => {
    serve([
      { form: '8-K', filingDate: '2026-10-01', items: '2.02,9.01' },
      { form: '8-K', filingDate: '2026-09-01', items: '5.02' },
      { form: '8-K', filingDate: '2026-08-01', items: '' },
      { form: '10-Q', filingDate: '2026-11-05', items: '' },
    ]);

    const { filings } = await lookup();

    const items = filings.filter((f) => f.form === '8-K').map((f) => f.items);
    expect(items).toEqual([['2.02', '9.01'], ['5.02'], []]);
    expect(filings.find((f) => f.form === '10-Q')?.items).toEqual([]);
  });

  it("keeps recent's rows older than the window", async () => {
    serve([
      { form: '10-Q', filingDate: '2026-11-05' },
      // 8-K12B 4 years old and a 20-F 3 years old: both before 2024-12-17.
      { form: '8-K12B', filingDate: '2022-12-20', accession: 'successor' },
      { form: '20-F', filingDate: '2023-03-30', accession: 'old-20f' },
      { form: '8-K', filingDate: '2021-05-05', items: '1.03' },
    ]);

    const projection = await lookup();

    expect(projection.filings.map((f) => f.accession)).toEqual(
      expect.arrayContaining(['successor', 'old-20f']),
    );
    expect(projection.latestByForm['20-F']?.accession).toBe('old-20f');
    expect(
      projection.filings.filter((f) => f.form === '8-K').map((f) => f.items),
    ).toEqual([['1.03']]);
  });

  it('keeps one row per form apart from 8-Ks', async () => {
    const rows: Row[] = [];
    for (let i = 0; i < 1500; i += 1) {
      const day = String((i % 28) + 1).padStart(2, '0');
      const month = String((Math.floor(i / 28) % 12) + 1).padStart(2, '0');
      rows.push({ form: '424B2', filingDate: `2025-${month}-${day}` });
      rows.push({
        form: 'FWP',
        filingDate: `2025-${month}-${day}`,
        accession: `fwp-${i}`,
      });
    }
    // The newest of each sits in the middle, not at the end.
    rows.splice(1000, 0, {
      form: '424B2',
      filingDate: '2026-12-16',
      accession: 'newest-424b2',
    });
    rows.splice(1001, 0, {
      form: 'FWP',
      filingDate: '2026-12-16',
      accession: 'newest-fwp',
    });
    for (let i = 0; i < 40; i += 1) {
      const month = String((i % 12) + 1).padStart(2, '0');
      rows.push({
        form: '8-K',
        filingDate: `2026-${month}-15`,
        items: '7.01',
        accession: `8k-${i}`,
      });
    }
    serve(rows);

    const { filings } = await lookup();

    expect(filings.filter((f) => f.form === '8-K')).toHaveLength(40);
    expect(filings.filter((f) => f.form === '424B2')).toHaveLength(1);
    expect(filings.filter((f) => f.form === 'FWP')).toHaveLength(1);
    expect(filings).toHaveLength(42);
    expect(filings.find((f) => f.form === '424B2')?.accession).toBe(
      'newest-424b2',
    );
    expect(filings.find((f) => f.form === 'FWP')?.accession).toBe('newest-fwp');
  });

  it('lists the kept rows newest first', async () => {
    serve([
      { form: '8-K', filingDate: '2026-01-05', accession: 'b' },
      { form: '10-K', filingDate: '2026-03-01', accession: 'a' },
      { form: '8-K', filingDate: '2026-02-05', accession: 'c' },
    ]);

    const { filings } = await lookup();

    expect(filings.map((f) => f.accession)).toEqual(['a', 'c', 'b']);
  });

  it('projects a row to the fields the plan names, an empty report date as null', async () => {
    serve([
      {
        form: '10-Q',
        filingDate: '2026-11-05',
        reportDate: '2026-09-30',
        accession: '0000019617-26-000555',
        primaryDocument: 'q3.htm',
        acceptanceDateTime: '2026-11-05T21:15:09.000Z',
      },
      { form: 'DEF 14A', filingDate: '2026-04-10', reportDate: '' },
    ]);

    const { filings } = await lookup();

    expect(filings).toEqual([
      {
        form: '10-Q',
        filingDate: '2026-11-05',
        reportDate: '2026-09-30',
        accession: '0000019617-26-000555',
        items: [],
        primaryDocument: 'q3.htm',
        acceptanceDateTime: '2026-11-05T21:15:09.000Z',
      },
      expect.objectContaining({ form: 'DEF 14A', reportDate: null }),
    ]);
  });
});

describe('the company fields', () => {
  it('carries the name, SIC, state, exchanges and tickers, blanks as null', async () => {
    serve([{ form: '10-Q', filingDate: '2026-11-05' }], {
      name: 'Example Holdings Inc',
      sic: '6021',
      sicDescription: 'National Commercial Banks',
      state: 'NY',
      tickers: ['EXM', 'EXM-P'],
      exchanges: ['NYSE', 'NYSE'],
    });

    const projection = await lookup();

    expect(projection).toMatchObject({
      cik: CIK,
      name: 'Example Holdings Inc',
      sic: '6021',
      sicDescription: 'National Commercial Banks',
      stateOfIncorporation: 'NY',
      exchanges: ['NYSE', 'NYSE'],
      tickers: ['EXM', 'EXM-P'],
      windowMonths: 24,
      fetchedAt: NOW.toISOString(),
    });
  });

  it('turns blank SIC fields into null and drops null list entries', async () => {
    serve([{ form: '10-Q', filingDate: '2026-11-05' }], {
      sic: '',
      sicDescription: '',
      tickers: [null],
      exchanges: ['Nasdaq', null],
    });

    const projection = await lookup();

    expect(projection.sic).toBeNull();
    expect(projection.sicDescription).toBeNull();
    expect(projection.tickers).toEqual([]);
    expect(projection.exchanges).toEqual(['Nasdaq']);
  });
});

describe('SEC_USER_AGENT', () => {
  it('throws EdgarNotConfiguredError when SEC_USER_AGENT is unset, before fetching', async () => {
    vi.stubEnv('SEC_USER_AGENT', undefined);
    _resetEnvCache();

    const error = await failureOf(lookup());

    expect(error).toBeInstanceOf(EdgarNotConfiguredError);
    expect((error as Error).message).toMatch(/SEC_USER_AGENT/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockAcquire).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
  ])('treats a %s value as unset', async (_label, value) => {
    vi.stubEnv('SEC_USER_AGENT', value);
    _resetEnvCache();

    expect(await failureOf(lookup())).toBeInstanceOf(EdgarNotConfiguredError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is a setup fault, not an EdgarError', async () => {
    vi.stubEnv('SEC_USER_AGENT', undefined);
    _resetEnvCache();

    expect(await failureOf(lookup())).not.toBeInstanceOf(EdgarError);
  });

  it('never puts the agent in an error or a log line', async () => {
    reply(MAIN, 'denied', 403);

    const error = await failureOf(lookup());

    expect(String((error as Error).message)).not.toContain(USER_AGENT);
    expect(JSON.stringify(mockWarn.mock.calls)).not.toContain(USER_AGENT);
  });
});

describe('upstream failures', () => {
  it.each([403, 503])('throws EdgarHttpError on %i', async (status) => {
    reply(MAIN, 'no', status);

    const error = await failureOf(lookup());

    expect(error).toBeInstanceOf(EdgarHttpError);
    expect(error).toBeInstanceOf(EdgarError);
    expect((error as EdgarHttpError).status).toBe(status);
    expect((error as Error).message).toBe(
      `EDGAR ${status} /submissions/CIK${CIK}.json`,
    );
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('a 404 throws EdgarHttpError with status 404', async () => {
    // No route is set, so the stub answers 404, as EDGAR does for an unknown CIK.
    const error = await failureOf(lookup('1'));

    expect(error).toBeInstanceOf(EdgarHttpError);
    expect((error as EdgarHttpError).status).toBe(404);
    expect((error as Error).message).toBe(
      'EDGAR 404 /submissions/CIK0000000001.json',
    );
  });

  it('still throws EdgarHttpError when the error body cannot be cancelled', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      body: { cancel: () => Promise.reject(new TypeError('already locked')) },
    });

    const error = await failureOf(lookup());

    expect(error).toBeInstanceOf(EdgarHttpError);
    expect((error as EdgarHttpError).status).toBe(503);
  });

  it('a failing page fails the lookup and caches nothing', async () => {
    reply(
      MAIN,
      submission({
        recent: [{ form: '10-Q', filingDate: '2026-11-05' }],
        files: [
          fileRef(1, '2025-10-01', '2025-12-15'),
          fileRef(2, '2025-05-01', '2025-09-30'),
        ],
      }),
    );
    reply(page(1), columns([{ form: '8-K', filingDate: '2025-12-10' }]));
    reply(page(2), 'busy', 503);

    const error = await failureOf(lookup());

    expect(error).toBeInstanceOf(EdgarHttpError);
    expect((error as EdgarHttpError).status).toBe(503);
    expect((error as Error).message).toBe(`EDGAR 503 ${page(2)}`);
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('throws EdgarUnreachableError (network) when the connection fails', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));

    const error = await failureOf(lookup());

    expect(error).toBeInstanceOf(EdgarUnreachableError);
    expect(error).toBeInstanceOf(EdgarError);
    expect((error as EdgarUnreachableError).reason).toBe('network');
    expect((error as Error).message).toBe(
      `EDGAR network /submissions/CIK${CIK}.json`,
    );
  });

  it('throws EdgarUnreachableError (network) when the body cannot be read', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: () => Promise.reject(new TypeError('terminated')),
    });

    const error = await failureOf(lookup());

    expect(error).toBeInstanceOf(EdgarUnreachableError);
    expect((error as EdgarUnreachableError).reason).toBe('network');
  });

  it('times out after 10 s, covering the wait for the body', async () => {
    fetchMock.mockImplementationOnce(
      (_input: unknown, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    let settled = false;
    const outcome = failureOf(lookup()).finally(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(EDGAR_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;

    expect(error).toBeInstanceOf(EdgarUnreachableError);
    expect((error as EdgarUnreachableError).reason).toBe('timeout');
    expect((error as Error).message).toBe(
      `EDGAR timeout /submissions/CIK${CIK}.json`,
    );
  });

  it('starts the timer after the slot is granted, so waiting for a slot is not on the 10 s', async () => {
    let grant: () => void = () => undefined;
    mockAcquire.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          grant = resolve;
        }),
    );
    serve([{ form: '10-Q', filingDate: '2026-11-05' }]);
    const done = lookup();

    await vi.advanceTimersByTimeAsync(EDGAR_TIMEOUT_MS * 3);
    expect(fetchMock).not.toHaveBeenCalled();
    grant();

    await expect(done).resolves.toMatchObject({ cik: CIK });
  });
});

describe('a malformed payload', () => {
  it.each([
    ['not JSON', '<html>maintenance</html>'],
    ['JSON null', 'null'],
    ['an array', '[]'],
    ['no filings block', JSON.stringify({ name: 'X', tickers: [] })],
    [
      'no name',
      JSON.stringify({
        tickers: [],
        exchanges: [],
        filings: { recent: columns([]), files: [] },
      }),
    ],
    [
      'a recent block that is not parallel arrays',
      JSON.stringify({
        ...submission({ recent: [] }),
        filings: { recent: { form: 'x' }, files: [] },
      }),
    ],
  ])('throws EdgarPayloadError for %s', async (_label, body) => {
    reply(MAIN, body);

    const error = await failureOf(lookup());

    expect(error).toBeInstanceOf(EdgarPayloadError);
    expect(error).toBeInstanceOf(EdgarError);
    expect((error as Error).message).toContain(
      `EDGAR bad payload /submissions/CIK${CIK}.json`,
    );
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('says so when a body is not JSON, for the main file and for a page', async () => {
    reply(MAIN, '<html>maintenance</html>');
    const main = await failureOf(lookup());
    expect((main as EdgarPayloadError).issues).toEqual(['body is not JSON']);

    reply(
      MAIN,
      submission({
        recent: [{ form: '10-Q', filingDate: '2026-11-05' }],
        files: [fileRef(1, '2025-10-01', '2025-12-15')],
      }),
    );
    reply(page(1), 'Request Rate Threshold Exceeded');
    const older = await failureOf(lookup());
    expect((older as EdgarPayloadError).issues).toEqual(['body is not JSON']);
    expect((older as Error).message).toContain(page(1));
  });

  it('throws when a column is shorter than the others', async () => {
    const body = submission({
      recent: [
        { form: '10-Q', filingDate: '2026-11-05' },
        { form: '8-K', filingDate: '2026-10-05' },
      ],
    });
    const recent = (body.filings as { recent: Record<string, string[]> })
      .recent;
    recent.items = recent.items!.slice(1);
    reply(MAIN, body);

    expect(await failureOf(lookup())).toBeInstanceOf(EdgarPayloadError);
  });

  it('throws when a filing date is not a date', async () => {
    serve([{ form: '10-Q', filingDate: 'yesterday' }]);

    expect(await failureOf(lookup())).toBeInstanceOf(EdgarPayloadError);
  });

  it.each([
    ['a path out of /submissions/', '../api/xbrl/frames.json'],
    ['a name with a slash', 'x/CIK1.json'],
    ['a name that is not a json file', 'CIK1.html'],
  ])(
    'throws when a page name is %s, and requests nothing more',
    async (_label, name) => {
      reply(
        MAIN,
        submission({
          recent: [{ form: '10-Q', filingDate: '2026-11-05' }],
          files: [{ name, filingFrom: '2025-10-01', filingTo: '2025-12-15' }],
        }),
      );

      expect(await failureOf(lookup())).toBeInstanceOf(EdgarPayloadError);
      expect(requestedPaths()).toEqual([MAIN]);
    },
  );

  it('throws when a file reference has no usable dates', async () => {
    reply(
      MAIN,
      submission({
        recent: [{ form: '10-Q', filingDate: '2026-11-05' }],
        files: [fileRef(1, '', '')],
      }),
    );

    expect(await failureOf(lookup())).toBeInstanceOf(EdgarPayloadError);
  });

  it('throws on a malformed page, naming the page', async () => {
    reply(
      MAIN,
      submission({
        recent: [{ form: '10-Q', filingDate: '2026-11-05' }],
        files: [fileRef(1, '2025-10-01', '2025-12-15')],
      }),
    );
    reply(page(1), JSON.stringify({ form: ['8-K'] }));

    const error = await failureOf(lookup());

    expect(error).toBeInstanceOf(EdgarPayloadError);
    expect((error as Error).message).toContain(page(1));
    expect(mockSet).not.toHaveBeenCalled();
  });
});

describe('the Redis cache', () => {
  it('serves the Redis copy, and falls through to a fetch on a Redis read error', async () => {
    serve([{ form: '10-Q', filingDate: '2026-11-05' }]);
    const first = await lookup();
    mockGet.mockReset();
    fetchMock.mockClear();

    // A hit: the stored copy comes back, nothing is fetched.
    mockGet.mockResolvedValueOnce(JSON.parse(JSON.stringify(first)));
    const served = await lookup();
    expect(served).toEqual(first);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockSet).toHaveBeenCalledTimes(1);

    // A read error: fresh fetch, a warning, and the copy is written again.
    mockGet.mockRejectedValueOnce(new Error('redis down'));
    const fresh = await lookup();
    expect(fresh.cik).toBe(CIK);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const [fields, message] = mockWarn.mock.calls[0]!;
    expect(fields).toMatchObject({ key: CACHE_KEY });
    expect(String(message)).toMatch(/read failed/);
    expect(mockSet).toHaveBeenCalledTimes(2);
  });

  it('writes the projection under the versioned key for an hour', async () => {
    serve([{ form: '10-Q', filingDate: '2026-11-05' }]);

    const projection = await lookup();

    expect(mockGet).toHaveBeenCalledWith(CACHE_KEY);
    expect(mockSet).toHaveBeenCalledTimes(1);
    expect(mockSet).toHaveBeenCalledWith(CACHE_KEY, projection, { ex: 3600 });
  });

  it('serves a cached projection that holds all five watched forms, and refuses an unwatched key', async () => {
    serve([
      { form: '10-K', filingDate: '2026-02-20' },
      { form: '10-Q', filingDate: '2026-11-05' },
      { form: 'DEF 14A', filingDate: '2026-04-10' },
      { form: '20-F', filingDate: '2026-03-30' },
      { form: '40-F', filingDate: '2026-03-01' },
    ]);
    const stored = JSON.parse(JSON.stringify(await lookup())) as Record<
      string,
      unknown
    >;
    expect(Object.keys(stored.latestByForm as object)).toHaveLength(5);
    fetchMock.mockClear();

    mockGet.mockResolvedValueOnce(stored);
    expect(await lookup()).toEqual(stored);
    expect(fetchMock).not.toHaveBeenCalled();

    const kt = (stored.latestByForm as Record<string, unknown>)['10-K'];
    mockGet.mockResolvedValueOnce({
      ...stored,
      latestByForm: { '10-KT': kt },
    });
    await lookup();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fetches fresh when the cached value fails its schema', async () => {
    serve([{ form: '10-Q', filingDate: '2026-11-05' }]);
    mockGet.mockResolvedValueOnce({ cik: CIK, name: 'Stale', filings: 'nope' });

    const projection = await lookup();

    expect(requestedPaths()).toEqual([MAIN]);
    expect(projection.name).toBe('Example Corp');
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const [fields, message] = mockWarn.mock.calls[0]!;
    expect(fields).toMatchObject({ key: CACHE_KEY });
    expect(String(message)).toMatch(/unusable/);
    expect(mockSet).toHaveBeenCalledTimes(1);
  });

  it("refuses another CIK's cached projection with its own message, and fetches", async () => {
    serve([{ form: '10-Q', filingDate: '2026-11-05' }]);
    const stored = JSON.parse(JSON.stringify(await lookup())) as Record<
      string,
      unknown
    >;
    fetchMock.mockClear();
    mockSet.mockClear();
    mockWarn.mockClear();

    mockGet.mockResolvedValueOnce({ ...stored, cik: '0000099999' });
    const projection = await lookup();

    expect(projection.cik).toBe(CIK);
    expect(requestedPaths()).toEqual([MAIN]);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const [fields, message] = mockWarn.mock.calls[0]!;
    expect(fields).toMatchObject({
      key: CACHE_KEY,
      reason: 'another CIK',
      cik: '0000099999',
    });
    expect(String(message)).toMatch(/not the one asked for/);
    expect(String(message)).not.toMatch(/unusable/);
    expect(mockSet).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a string', 'not an object'],
    ['a windowMonths of 12', { windowMonths: 12 }],
  ])('fetches fresh when the cached value is %s', async (_label, cached) => {
    serve([{ form: '10-Q', filingDate: '2026-11-05' }]);
    mockGet.mockResolvedValueOnce(cached);

    await lookup();

    expect(requestedPaths()).toEqual([MAIN]);
  });

  it('logs and continues when the Redis write fails', async () => {
    serve([{ form: '10-Q', filingDate: '2026-11-05' }]);
    mockSet.mockRejectedValueOnce(new Error('redis write refused'));

    const projection = await lookup();

    expect(projection.cik).toBe(CIK);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const [fields, message] = mockWarn.mock.calls[0]!;
    expect(fields).toMatchObject({ key: CACHE_KEY });
    expect(String(message)).toMatch(/cache/i);
  });

  it('keeps no copy in memory: with an empty cache a second call fetches again', async () => {
    serve([{ form: '10-Q', filingDate: '2026-11-05' }]);

    await lookup();
    await lookup();

    expect(requestedPaths()).toEqual([MAIN, MAIN]);
  });

  it('a Redis hit still needs the agent: unset refuses even a cached CIK', async () => {
    vi.stubEnv('SEC_USER_AGENT', undefined);
    _resetEnvCache();
    mockGet.mockResolvedValue({ anything: true });

    expect(await failureOf(lookup())).toBeInstanceOf(EdgarNotConfiguredError);
  });
});
