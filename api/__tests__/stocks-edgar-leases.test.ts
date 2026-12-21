// @vitest-environment node

/**
 * EDGAR `companyconcept` facts: finance-lease balances
 * (`getFinanceLeaseFacts`), point-in-time share counts
 * (`getSharesOutstandingFacts`) and the cover-page share count
 * (`getCoverShares`).
 *
 * Mocked at the module boundary: `fetch` (a global stub that answers by path
 * from a hand-made, EDGAR-shaped body; an unknown path is a 404), `limiterRedis`
 * (the cache), the shared EDGAR limiter and the logger. `SEC_USER_AGENT` is a
 * synthetic value. Every test runs on faked timers pinned to a "now" of 10:00
 * in New York, because a cached copy's freshness is measured from the clock.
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
  BALANCE_SHEET_TAG,
  EDGAR_TIMEOUT_MS,
  EdgarError,
  EdgarHttpError,
  EdgarNotConfiguredError,
  EdgarPayloadError,
  EdgarUnreachableError,
  LEASE_TAGS_ASC842,
  LEASE_TAGS_PRE842,
  SHARES_TAG,
  getCoverShares,
  getFinanceLeaseFacts,
  getSharesOutstandingFacts,
  normalizeAccession,
} from '../_lib/stocks/edgar-client.js';
import type {
  ConceptFact,
  FinanceLeaseFacts,
  SharesOutstandingFacts,
} from '../_lib/stocks/edgar-client.js';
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
const RAW_CIK = '12345';
const CIK = '0000012345';
const HOUR_MS = 3_600_000;
const SEVEN_DAYS_SECONDS = 604_800;
const ACCESSION = '0000012345-26-000007';

const conceptPath = (taxonomy: string, tag: string): string =>
  `/api/xbrl/companyconcept/CIK${CIK}/${taxonomy}/${tag}.json`;
const usGaap = (tag: string): string => conceptPath('us-gaap', tag);
const COVER_PATH = conceptPath('dei', 'EntityCommonStockSharesOutstanding');

const LEASE_KEY = (scope: 'full' | 'recent'): string =>
  `stocks:edgar:lease:v1:${CIK}:${scope}`;
const SHARES_KEY = `stocks:edgar:shares:v1:${CIK}`;

const RECENT_TAGS = [...LEASE_TAGS_ASC842, BALANCE_SHEET_TAG];
const FULL_TAGS = [
  ...LEASE_TAGS_ASC842,
  ...LEASE_TAGS_PRE842,
  BALANCE_SHEET_TAG,
];

/** One `units` row of a `companyconcept` body. */
function fact(
  end: string,
  val: number,
  form: string,
  filed: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    end,
    val,
    accn: ACCESSION,
    fy: 2026,
    fp: 'Q3',
    form,
    filed,
    ...extra,
  };
}

/** A whole `companyconcept` body for one tag. */
function concept(
  tag: string,
  units: Record<string, unknown>,
): Record<string, unknown> {
  return {
    cik: 12345,
    taxonomy: 'us-gaap',
    tag,
    label: tag,
    description: 'Hand-made.',
    entityName: 'Example Corp',
    units,
  };
}

/** `tag`'s `rows` in `unit`, on the path the client asks. */
function serveConcept(
  tag: string,
  rows: unknown[],
  unit: 'USD' | 'shares' = 'USD',
  taxonomy = 'us-gaap',
): void {
  reply(conceptPath(taxonomy, tag), concept(tag, { [unit]: rows }));
}

type Outcome = { value: unknown } | { error: unknown };

/** Settle a call without leaving a rejection unhandled while the timers run. */
async function outcomeOf(promise: Promise<unknown>): Promise<Outcome> {
  try {
    return { value: await promise };
  } catch (error) {
    return { error };
  }
}

/** The next request never answers; it fails only when the 10 s timer aborts it. */
function hangUntilAborted(): void {
  fetchMock.mockImplementationOnce(
    (_input: unknown, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      }),
  );
}

const hoursAgo = (hours: number): string =>
  new Date(NOW.getTime() - hours * HOUR_MS).toISOString();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv('SEC_USER_AGENT', USER_AGENT);
  _resetEnvCache();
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

// ── the three cached lookups, held to one set of rules ──────────────────────

/** A cached copy and a fresh fetch must be told apart: 111 against 222. */
const COPY_MARKER = 111;
const FRESH_MARKER = 222;

interface CachedCase {
  label: string;
  key: string;
  /** The unit the fetched facts sit under in the body. */
  unit: 'USD' | 'shares';
  /** The requests of one fetch, in order. */
  paths: string[];
  call: (newestFilingDate?: string) => Promise<{ fetchedAt: string }>;
  /** Answer every request of one fetch; the fresh result carries FRESH_MARKER. */
  serveFresh: () => void;
  /** A valid cached copy that carries COPY_MARKER. */
  copy: (
    fetchedAt: string,
    override?: Record<string, unknown>,
  ) => Record<string, unknown>;
  marker: (result: unknown) => number;
  /** An override that breaks the copy's own shape. */
  badShape: Record<string, unknown>;
  /** The fields a refusal logs beyond the CIK: a lease copy's `scope`. */
  heldScope: { scope?: 'full' | 'recent' };
}

function leaseCopy(
  scope: 'full' | 'recent',
  fetchedAt: string,
  override: Record<string, unknown> = {},
): Record<string, unknown> {
  const tags = scope === 'full' ? FULL_TAGS.slice(0, -1) : LEASE_TAGS_ASC842;
  const byTag: Record<string, ConceptFact[]> = {};
  for (const tag of tags) byTag[tag] = [];
  byTag.FinanceLeaseLiability = [
    {
      end: '2026-09-26',
      value: COPY_MARKER,
      form: '10-K',
      filed: '2026-10-31',
    },
  ];
  return {
    cik: CIK,
    scope,
    byTag,
    balanceSheetEnds: ['2026-09-26'],
    fetchedAt,
    ...override,
  };
}

function leaseCase(scope: 'full' | 'recent'): CachedCase {
  const tags = scope === 'full' ? FULL_TAGS : RECENT_TAGS;
  return {
    label: `lease facts, scope ${scope}`,
    key: LEASE_KEY(scope),
    unit: 'USD',
    paths: tags.map(usGaap),
    call: (newest) => getFinanceLeaseFacts(RAW_CIK, scope, newest),
    serveFresh: () => {
      serveConcept('FinanceLeaseLiability', [
        fact('2026-09-26', FRESH_MARKER, '10-K', '2026-10-31'),
      ]);
      serveConcept('Assets', [fact('2026-09-26', 9000, '10-K', '2026-10-31')]);
    },
    copy: (fetchedAt, override) => leaseCopy(scope, fetchedAt, override),
    marker: (result) =>
      (result as FinanceLeaseFacts).byTag.FinanceLeaseLiability![0]!.value,
    badShape: { byTag: 'nope' },
    heldScope: { scope },
  };
}

const sharesCase: CachedCase = {
  label: 'share counts',
  key: SHARES_KEY,
  unit: 'shares',
  paths: [usGaap(SHARES_TAG)],
  call: (newest) => getSharesOutstandingFacts(RAW_CIK, newest),
  serveFresh: () => {
    serveConcept(
      SHARES_TAG,
      [fact('2026-09-26', FRESH_MARKER, '10-K', '2026-10-31')],
      'shares',
    );
  },
  copy: (fetchedAt, override) => ({
    cik: CIK,
    facts: [
      {
        end: '2026-09-26',
        value: COPY_MARKER,
        form: '10-K',
        filed: '2026-10-31',
      },
    ],
    fetchedAt,
    ...override,
  }),
  marker: (result) => (result as SharesOutstandingFacts).facts[0]!.value,
  badShape: { facts: 'nope' },
  heldScope: {},
};

const CASES: CachedCase[] = [
  leaseCase('recent'),
  leaseCase('full'),
  sharesCase,
];

/** How EDGAR can fail the first request of a fetch. */
interface Failure {
  label: string;
  arm: (c: CachedCase) => void;
  hangs?: boolean;
  check: (error: unknown) => void;
}

const FAILURES: Failure[] = [
  {
    label: 'a 503',
    arm: (c) => {
      reply(c.paths[0]!, 'busy', 503);
    },
    check: (error) => {
      expect(error).toBeInstanceOf(EdgarHttpError);
      expect((error as EdgarHttpError).status).toBe(503);
    },
  },
  {
    label: 'a 403',
    arm: (c) => {
      reply(c.paths[0]!, 'denied', 403);
    },
    check: (error) => {
      expect(error).toBeInstanceOf(EdgarHttpError);
      expect((error as EdgarHttpError).status).toBe(403);
    },
  },
  {
    label: 'a network error',
    arm: () => {
      fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    },
    check: (error) => {
      expect(error).toBeInstanceOf(EdgarUnreachableError);
      expect((error as EdgarUnreachableError).reason).toBe('network');
    },
  },
  {
    label: 'a timeout',
    arm: () => {
      hangUntilAborted();
    },
    hangs: true,
    check: (error) => {
      expect(error).toBeInstanceOf(EdgarUnreachableError);
      expect((error as EdgarUnreachableError).reason).toBe('timeout');
    },
  },
  {
    label: 'a body that is not JSON',
    arm: (c) => {
      reply(c.paths[0]!, '<html>maintenance</html>');
    },
    check: (error) => {
      expect(error).toBeInstanceOf(EdgarPayloadError);
    },
  },
  {
    label: 'a body with no units',
    arm: (c) => {
      reply(c.paths[0]!, { cik: 12345, tag: 'X' });
    },
    check: (error) => {
      expect(error).toBeInstanceOf(EdgarPayloadError);
    },
  },
  {
    label: 'a body whose units is not an object',
    arm: (c) => {
      reply(c.paths[0]!, { cik: 12345, tag: 'X', units: 'USD' });
    },
    check: (error) => {
      expect(error).toBeInstanceOf(EdgarPayloadError);
    },
  },
  {
    label: 'a unit that is not a list',
    arm: (c) => {
      reply(c.paths[0]!, concept('X', { [c.unit]: { end: '2026-09-26' } }));
    },
    check: (error) => {
      expect(error).toBeInstanceOf(EdgarPayloadError);
    },
  },
  {
    label: 'a fact with no end',
    arm: (c) => {
      // JSON.stringify drops an undefined field, so the body has no `end`.
      const noEnd = fact('2026-09-26', 5, '10-K', '2026-10-31', {
        end: undefined,
      });
      reply(c.paths[0]!, concept('X', { [c.unit]: [noEnd] }));
    },
    check: (error) => {
      expect(error).toBeInstanceOf(EdgarPayloadError);
    },
  },
  {
    label: 'a fact whose value is a string',
    arm: (c) => {
      reply(
        c.paths[0]!,
        concept('X', {
          [c.unit]: [
            fact(
              '2026-09-26',
              '1,456' as unknown as number,
              '10-K',
              '2026-10-31',
            ),
          ],
        }),
      );
    },
    check: (error) => {
      expect(error).toBeInstanceOf(EdgarPayloadError);
    },
  },
  {
    label: 'a fact whose end is not a date',
    arm: (c) => {
      reply(
        c.paths[0]!,
        concept('X', {
          [c.unit]: [fact('Sept 2026', 5, '10-K', '2026-10-31')],
        }),
      );
    },
    check: (error) => {
      expect(error).toBeInstanceOf(EdgarPayloadError);
    },
  },
  {
    label: 'a fact whose filed date is not a date',
    arm: (c) => {
      reply(
        c.paths[0]!,
        concept('X', {
          [c.unit]: [fact('2026-09-26', 5, '10-K', 'yesterday')],
        }),
      );
    },
    check: (error) => {
      expect(error).toBeInstanceOf(EdgarPayloadError);
    },
  },
];

/** Start a call, let a hanging request time out when the failure is one, and settle it. */
async function runFailing(
  c: CachedCase,
  failure: Failure,
  newestFilingDate?: string,
): Promise<Outcome> {
  failure.arm(c);
  const outcome = outcomeOf(c.call(newestFilingDate));
  if (failure.hangs) await vi.advanceTimersByTimeAsync(EDGAR_TIMEOUT_MS);
  return outcome;
}

describe.each(CASES)('the Redis cache: $label', (c) => {
  it('writes the fetched copy under its versioned key for 7 days', async () => {
    c.serveFresh();

    const result = await c.call();

    expect(mockGet).toHaveBeenCalledWith(c.key);
    expect(mockSet).toHaveBeenCalledTimes(1);
    expect(mockSet).toHaveBeenCalledWith(c.key, result, {
      ex: SEVEN_DAYS_SECONDS,
    });
    expect(c.marker(result)).toBe(FRESH_MARKER);
    expect(result.fetchedAt).toBe(NOW.toISOString());
  });

  it('serves a copy under 24 h old without fetching', async () => {
    const stored = c.copy(hoursAgo(23.99));
    mockGet.mockResolvedValueOnce(stored);

    const result = await c.call();

    expect(result).toEqual(stored);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockAcquire).not.toHaveBeenCalled();
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('serves a copy under 24 h old when no newer filing is named', async () => {
    mockGet.mockResolvedValueOnce(c.copy(hoursAgo(2)));

    // A filing dated the day before the copy's New York date is already in it.
    const result = await c.call('2026-12-16');

    expect(c.marker(result)).toBe(COPY_MARKER);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['the same New York day as the copy', '2026-12-17'],
    ['a later day', '2026-12-18'],
  ])(
    'refetches a 2-hour-old copy when newestFilingDate is %s',
    async (_label, newest) => {
      mockGet.mockResolvedValueOnce(c.copy(hoursAgo(2)));
      c.serveFresh();

      const result = await c.call(newest);

      expect(c.marker(result)).toBe(FRESH_MARKER);
      expect(requestedPaths()).toEqual(c.paths);
      expect(mockSet).toHaveBeenCalledTimes(1);
    },
  );

  it("judges newestFilingDate against the New York date of the copy's fetchedAt, not its UTC date", async () => {
    // 04:00 UTC on 12-18 is 23:00 on 12-17 in New York. The copy was fetched at
    // 21:00 on 12-17 in New York, which is already 12-18 in UTC.
    vi.setSystemTime(new Date('2026-12-18T04:00:00.000Z'));
    const fetchedAt = '2026-12-18T02:00:00.000Z';

    mockGet.mockResolvedValueOnce(c.copy(fetchedAt));
    c.serveFresh();
    expect(c.marker(await c.call('2026-12-17'))).toBe(FRESH_MARKER);

    fetchMock.mockClear();
    mockGet.mockResolvedValueOnce(c.copy(fetchedAt));
    expect(c.marker(await c.call('2026-12-16'))).toBe(COPY_MARKER);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refetches a copy exactly 24 h old, and serves one a millisecond younger', async () => {
    const exactly = new Date(NOW.getTime() - 24 * HOUR_MS).toISOString();
    const nearly = new Date(NOW.getTime() - 24 * HOUR_MS + 1).toISOString();
    c.serveFresh();

    mockGet.mockResolvedValueOnce(c.copy(exactly));
    expect(c.marker(await c.call())).toBe(FRESH_MARKER);

    fetchMock.mockClear();
    mockGet.mockResolvedValueOnce(c.copy(nearly));
    expect(c.marker(await c.call())).toBe(COPY_MARKER);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refetches a 30-hour-old copy, even when no filing is named', async () => {
    mockGet.mockResolvedValueOnce(c.copy(hoursAgo(30)));
    c.serveFresh();

    const result = await c.call();

    expect(c.marker(result)).toBe(FRESH_MARKER);
    expect(mockSet).toHaveBeenCalledWith(c.key, result, {
      ex: SEVEN_DAYS_SECONDS,
    });
  });

  it.each(FAILURES)(
    'serves a 30-hour-old copy, with its own fetchedAt, when the refetch gets $label',
    async (failure) => {
      const stored = c.copy(hoursAgo(30));
      mockGet.mockResolvedValueOnce(stored);

      const settled = await runFailing(c, failure);

      expect(settled).toEqual({ value: stored });
      expect((stored as { fetchedAt: string }).fetchedAt).toBe(hoursAgo(30));
      expect(mockSet).not.toHaveBeenCalled();
      expect(mockWarn).toHaveBeenCalledTimes(1);
      const [fields, message] = mockWarn.mock.calls[0]!;
      expect(fields).toMatchObject({ key: c.key, fetchedAt: hoursAgo(30) });
      expect(String(message)).toMatch(/older copy/);
      expect(JSON.stringify(mockWarn.mock.calls)).not.toContain(USER_AGENT);
    },
  );

  it('does not hide an error that is not an EdgarError behind the older copy', async () => {
    mockGet.mockResolvedValueOnce(c.copy(hoursAgo(30)));
    mockAcquire.mockRejectedValueOnce(new TypeError('limiter bug'));

    const error = await failureOf(c.call());

    expect(error).toBeInstanceOf(TypeError);
    expect(error).not.toBeInstanceOf(EdgarError);
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('serves a copy refetched for a new filing when that refetch fails', async () => {
    const stored = c.copy(hoursAgo(2));
    mockGet.mockResolvedValueOnce(stored);
    reply(c.paths[0]!, 'busy', 503);

    const result = await c.call('2026-12-17');

    expect(result).toEqual(stored);
    expect(mockSet).not.toHaveBeenCalled();
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const [fields, message] = mockWarn.mock.calls[0]!;
    expect(fields).toMatchObject({ key: c.key, fetchedAt: hoursAgo(2) });
    expect(String(message)).toMatch(/older copy/);
  });

  it.each(FAILURES)(
    'with no copy, $label throws, and nothing is cached',
    async (failure) => {
      const settled = await runFailing(c, failure);

      expect(settled).toHaveProperty('error');
      failure.check((settled as { error: unknown }).error);
      expect((settled as { error: unknown }).error).toBeInstanceOf(EdgarError);
      expect(mockSet).not.toHaveBeenCalled();
    },
  );

  it('names the failing path in a 503 and carries no agent string', async () => {
    reply(c.paths[0]!, 'busy', 503);

    const error = await failureOf(c.call());

    expect((error as Error).message).toBe(`EDGAR 503 ${c.paths[0]}`);
    expect((error as Error).message).not.toContain(USER_AGENT);
  });

  it.each([
    ['a string', () => 'not an object'],
    [
      'null fields',
      (c2: CachedCase) => c2.copy(hoursAgo(1), { fetchedAt: null }),
    ],
    [
      'a fetchedAt that is not a date',
      (c2: CachedCase) => c2.copy(hoursAgo(1), { fetchedAt: 'yesterday' }),
    ],
    ['a broken shape', (c2: CachedCase) => c2.copy(hoursAgo(1), c2.badShape)],
    [
      'a fact whose end is not a date',
      (c2: CachedCase) =>
        c2.copy(hoursAgo(1), {
          ...(c2.unit === 'shares'
            ? {
                facts: [
                  { end: 'x', value: 1, form: '10-K', filed: '2026-10-31' },
                ],
              }
            : {
                byTag: {
                  FinanceLeaseLiability: [
                    { end: 'x', value: 1, form: '10-K', filed: '2026-10-31' },
                  ],
                },
              }),
        }),
    ],
  ])(
    'fetches fresh, and warns once, when the cached value is %s',
    async (_label, build) => {
      mockGet.mockResolvedValueOnce(build(c));
      c.serveFresh();

      const result = await c.call();

      expect(c.marker(result)).toBe(FRESH_MARKER);
      expect(requestedPaths()).toEqual(c.paths);
      expect(mockWarn).toHaveBeenCalledTimes(1);
      const [fields, message] = mockWarn.mock.calls[0]!;
      expect(fields).toMatchObject({ key: c.key });
      expect(String(message)).toMatch(/unusable/);
      expect(mockSet).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses another CIK's copy with its own message, and logs the CIK it holds", async () => {
    mockGet.mockResolvedValueOnce(c.copy(hoursAgo(1), { cik: '0000099999' }));
    c.serveFresh();

    const result = await c.call();

    expect(c.marker(result)).toBe(FRESH_MARKER);
    expect(requestedPaths()).toEqual(c.paths);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const [fields, message] = mockWarn.mock.calls[0]!;
    expect(fields).toMatchObject({
      key: c.key,
      reason: 'another CIK',
      cik: '0000099999',
      ...c.heldScope,
    });
    expect(String(message)).toMatch(/not the one asked for/);
    expect(String(message)).not.toMatch(/unusable/);
    expect(mockSet).toHaveBeenCalledTimes(1);
  });

  it('an invalid cached value gives no stale copy to fall back on', async () => {
    mockGet.mockResolvedValueOnce(c.copy(hoursAgo(30), c.badShape));
    reply(c.paths[0]!, 'busy', 503);

    const error = await failureOf(c.call());

    expect(error).toBeInstanceOf(EdgarHttpError);
  });

  it('fetches, warns once and writes again when the Redis read fails', async () => {
    mockGet.mockRejectedValueOnce(new Error('redis down'));
    c.serveFresh();

    const result = await c.call();

    expect(c.marker(result)).toBe(FRESH_MARKER);
    expect(requestedPaths()).toEqual(c.paths);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const [fields, message] = mockWarn.mock.calls[0]!;
    expect(fields).toMatchObject({ key: c.key });
    expect(String(message)).toMatch(/read failed/);
    expect(mockSet).toHaveBeenCalledTimes(1);
  });

  it('logs and continues when the Redis write fails', async () => {
    mockSet.mockRejectedValueOnce(new Error('redis write refused'));
    c.serveFresh();

    const result = await c.call();

    expect(c.marker(result)).toBe(FRESH_MARKER);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const [fields, message] = mockWarn.mock.calls[0]!;
    expect(fields).toMatchObject({ key: c.key });
    expect(String(message)).toMatch(/cache/i);
  });

  it('keeps no copy in memory: with an empty cache a second call fetches again', async () => {
    c.serveFresh();

    await c.call();
    await c.call();

    expect(requestedPaths()).toEqual([...c.paths, ...c.paths]);
  });

  it('sends the agent on every request, each after its slot', async () => {
    c.serveFresh();

    await c.call();

    expect(fetchMock).toHaveBeenCalledTimes(c.paths.length);
    expect(mockAcquire).toHaveBeenCalledTimes(c.paths.length);
    for (const [i, call] of fetchMock.mock.calls.entries()) {
      const headers = (call[1] as RequestInit).headers as Record<
        string,
        string
      >;
      expect(headers['User-Agent']).toBe(USER_AGENT);
      expect(mockAcquire.mock.invocationCallOrder[i]!).toBeLessThan(
        fetchMock.mock.invocationCallOrder[i]!,
      );
    }
    expect(requestedPaths()).toEqual(c.paths);
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).toMatch(/^https:\/\/data\.sec\.gov\/api\/xbrl\//);
    }
  });

  it('throws EdgarNotConfiguredError before the cache or any request when SEC_USER_AGENT is unset', async () => {
    vi.stubEnv('SEC_USER_AGENT', undefined);
    _resetEnvCache();
    mockGet.mockResolvedValue(c.copy(hoursAgo(1)));

    const error = await failureOf(c.call());

    expect(error).toBeInstanceOf(EdgarNotConfiguredError);
    expect(error).not.toBeInstanceOf(EdgarError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockAcquire).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it.each(['', '   '])('treats a %j agent as unset', async (value) => {
    vi.stubEnv('SEC_USER_AGENT', value);
    _resetEnvCache();

    expect(await failureOf(c.call())).toBeInstanceOf(EdgarNotConfiguredError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['yesterday', '2026-1-5', '20261217', ''])(
    'throws on a newestFilingDate of %j, before the cache or any request',
    async (newest) => {
      const error = await failureOf(c.call(newest));

      expect((error as Error).message).toMatch(/newestFilingDate/);
      expect(error).not.toBeInstanceOf(EdgarError);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockGet).not.toHaveBeenCalled();
    },
  );
});

describe('a CIK', () => {
  it.each([
    [
      'getFinanceLeaseFacts',
      (cik: string) => getFinanceLeaseFacts(cik, 'recent'),
    ],
    [
      'getSharesOutstandingFacts',
      (cik: string) => getSharesOutstandingFacts(cik),
    ],
    ['getCoverShares', (cik: string) => getCoverShares(cik, ACCESSION)],
  ])('%s pads 1 to 10 digits to ten', async (_name, run) => {
    await run('12345');

    expect(requestedPaths()[0]).toMatch(/\/CIK0000012345\//);
  });

  it.each([
    [
      'getFinanceLeaseFacts',
      (cik: string) => getFinanceLeaseFacts(cik, 'full'),
    ],
    [
      'getSharesOutstandingFacts',
      (cik: string) => getSharesOutstandingFacts(cik),
    ],
    ['getCoverShares', (cik: string) => getCoverShares(cik, ACCESSION)],
  ])('%s throws on a bad CIK before any request', async (_name, run) => {
    for (const bad of ['', 'abc', '12345678901', '../x', '12 34']) {
      const error = await failureOf(run(bad));
      expect((error as Error).message).toMatch(/Invalid CIK/);
      expect(error).not.toBeInstanceOf(EdgarError);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });
});

// ── getFinanceLeaseFacts ─────────────────────────────────────────────────────

describe('getFinanceLeaseFacts requests', () => {
  it('full fetches the six lease tags and Assets, in that order', async () => {
    const result = await getFinanceLeaseFacts(RAW_CIK, 'full');

    expect(requestedPaths()).toEqual([
      usGaap('FinanceLeaseLiability'),
      usGaap('FinanceLeaseLiabilityCurrent'),
      usGaap('FinanceLeaseLiabilityNoncurrent'),
      usGaap('CapitalLeaseObligations'),
      usGaap('CapitalLeaseObligationsCurrent'),
      usGaap('CapitalLeaseObligationsNoncurrent'),
      usGaap('Assets'),
    ]);
    expect(Object.keys(result.byTag)).toEqual([
      ...LEASE_TAGS_ASC842,
      ...LEASE_TAGS_PRE842,
    ]);
    expect(result.scope).toBe('full');
    expect(result.cik).toBe(CIK);
  });

  it('recent fetches the three ASC 842 tags and Assets', async () => {
    const result = await getFinanceLeaseFacts(RAW_CIK, 'recent');

    expect(requestedPaths()).toEqual([
      usGaap('FinanceLeaseLiability'),
      usGaap('FinanceLeaseLiabilityCurrent'),
      usGaap('FinanceLeaseLiabilityNoncurrent'),
      usGaap('Assets'),
    ]);
    expect(Object.keys(result.byTag)).toEqual([...LEASE_TAGS_ASC842]);
    expect(result.scope).toBe('recent');
  });

  it('names the tags as the plan does', () => {
    expect([...LEASE_TAGS_ASC842]).toEqual([
      'FinanceLeaseLiability',
      'FinanceLeaseLiabilityCurrent',
      'FinanceLeaseLiabilityNoncurrent',
    ]);
    expect([...LEASE_TAGS_PRE842]).toEqual([
      'CapitalLeaseObligations',
      'CapitalLeaseObligationsCurrent',
      'CapitalLeaseObligationsNoncurrent',
    ]);
    expect(BALANCE_SHEET_TAG).toBe('Assets');
    expect(SHARES_TAG).toBe('CommonStockSharesOutstanding');
    expect(EDGAR_TIMEOUT_MS).toBe(10_000);
  });

  it('keeps the two scopes under separate keys', async () => {
    await getFinanceLeaseFacts(RAW_CIK, 'full');
    await getFinanceLeaseFacts(RAW_CIK, 'recent');

    expect(mockGet.mock.calls.map((call) => call[0])).toEqual([
      LEASE_KEY('full'),
      LEASE_KEY('recent'),
    ]);
    expect(mockSet.mock.calls.map((call) => call[0])).toEqual([
      LEASE_KEY('full'),
      LEASE_KEY('recent'),
    ]);
  });

  it('a 404 tag is an empty list, and the other tags still return', async () => {
    serveConcept('FinanceLeaseLiabilityCurrent', [
      fact('2026-09-26', 856, '10-K', '2026-10-31'),
    ]);
    serveConcept('FinanceLeaseLiabilityNoncurrent', [
      fact('2026-09-26', 5905, '10-K', '2026-10-31'),
    ]);
    serveConcept('Assets', [fact('2026-09-26', 9000, '10-K', '2026-10-31')]);
    // FinanceLeaseLiability is not served: EDGAR answers 404.

    const result = await getFinanceLeaseFacts(RAW_CIK, 'recent');

    expect(result.byTag).toEqual({
      FinanceLeaseLiability: [],
      FinanceLeaseLiabilityCurrent: [
        { end: '2026-09-26', value: 856, form: '10-K', filed: '2026-10-31' },
      ],
      FinanceLeaseLiabilityNoncurrent: [
        { end: '2026-09-26', value: 5905, form: '10-K', filed: '2026-10-31' },
      ],
    });
    expect(result.balanceSheetEnds).toEqual(['2026-09-26']);
    expect(requestedPaths()).toHaveLength(4);
    expect(mockWarn).not.toHaveBeenCalled();
    expect(mockSet).toHaveBeenCalledTimes(1);
  });

  it('a 404 on every tag, Assets included, is a result with empty lists, not an error', async () => {
    const result = await getFinanceLeaseFacts(RAW_CIK, 'full');

    expect(Object.values(result.byTag).every((list) => list.length === 0)).toBe(
      true,
    );
    expect(result.balanceSheetEnds).toEqual([]);
  });

  it('stops at the first failing tag and caches nothing', async () => {
    serveConcept('FinanceLeaseLiability', [
      fact('2026-09-26', 1, '10-K', '2026-10-31'),
    ]);
    reply(usGaap('FinanceLeaseLiabilityCurrent'), 'busy', 503);

    const error = await failureOf(getFinanceLeaseFacts(RAW_CIK, 'full'));

    expect(error).toBeInstanceOf(EdgarHttpError);
    expect((error as EdgarHttpError).status).toBe(503);
    expect(requestedPaths()).toEqual([
      usGaap('FinanceLeaseLiability'),
      usGaap('FinanceLeaseLiabilityCurrent'),
    ]);
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('stamps fetchedAt when the fetch starts', async () => {
    fetchMock.mockImplementation(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      return new Response('not found', { status: 404 });
    });

    const result = await getFinanceLeaseFacts(RAW_CIK, 'recent');

    expect(result.fetchedAt).toBe(NOW.toISOString());
  });
});

describe('getFinanceLeaseFacts projection', () => {
  const ROWS = [
    // Kept: each filing form, and each of their amendments.
    fact('2025-09-27', 1230, '10-K', '2025-10-31'),
    fact('2024-06-30', 1100, '10-KT', '2024-08-15'),
    fact('2026-03-28', 1300, '10-Q', '2026-05-01'),
    fact('2024-09-28', 1150, '10-K/A', '2025-01-10'),
    fact('2023-06-30', 1000, '10-KT/A', '2023-09-01'),
    fact('2023-12-30', 1050, '10-Q/A', '2024-02-20'),
    // Dropped: other forms.
    fact('2026-04-01', 7, '8-K', '2026-04-02'),
    fact('2026-05-01', 8, 'S-1', '2026-05-02'),
    fact('2026-05-02', 9, '10-K405', '2026-05-03'),
    // Dropped: a duration, not a balance.
    fact('2026-06-27', 10, '10-Q', '2026-07-31', { start: '2026-03-29' }),
  ];

  it('keeps USD facts from 10-K, 10-KT, 10-Q and their amendments; drops an 8-K fact, an S-1 fact and a non-USD unit', async () => {
    reply(
      usGaap('FinanceLeaseLiability'),
      concept('FinanceLeaseLiability', {
        USD: ROWS,
        EUR: [fact('2022-12-31', 999, '10-K', '2023-02-01')],
        shares: [fact('2022-12-31', 998, '10-K', '2023-02-01')],
      }),
    );

    const result = await getFinanceLeaseFacts(RAW_CIK, 'recent');

    expect(result.byTag.FinanceLeaseLiability).toEqual([
      { end: '2023-06-30', value: 1000, form: '10-KT/A', filed: '2023-09-01' },
      { end: '2023-12-30', value: 1050, form: '10-Q/A', filed: '2024-02-20' },
      { end: '2024-06-30', value: 1100, form: '10-KT', filed: '2024-08-15' },
      { end: '2024-09-28', value: 1150, form: '10-K/A', filed: '2025-01-10' },
      { end: '2025-09-27', value: 1230, form: '10-K', filed: '2025-10-31' },
      { end: '2026-03-28', value: 1300, form: '10-Q', filed: '2026-05-01' },
    ]);
  });

  it('gives [] when the tag exists but holds no USD unit', async () => {
    reply(
      usGaap('FinanceLeaseLiability'),
      concept('FinanceLeaseLiability', {
        EUR: [fact('2022-12-31', 999, '10-K', '2023-02-01')],
      }),
    );

    const result = await getFinanceLeaseFacts(RAW_CIK, 'recent');

    expect(result.byTag.FinanceLeaseLiability).toEqual([]);
  });

  it.each([
    ['first-filed first', [0, 1]],
    ['first-filed last', [1, 0]],
  ])(
    'two facts for one end keep the one filed later (%s)',
    async (_label, order) => {
      const original = fact('2026-06-27', 100, '10-Q', '2026-07-31');
      const restated = fact('2026-06-27', 110, '10-K', '2026-11-01');
      const rows = order.map((i) => [original, restated][i]);
      serveConcept('FinanceLeaseLiability', rows);

      const result = await getFinanceLeaseFacts(RAW_CIK, 'recent');

      expect(result.byTag.FinanceLeaseLiability).toEqual([
        { end: '2026-06-27', value: 110, form: '10-K', filed: '2026-11-01' },
      ]);
    },
  );

  it("on a tie in the filed date, the later row of EDGAR's list wins", async () => {
    serveConcept('FinanceLeaseLiability', [
      fact('2026-06-27', 100, '10-Q', '2026-07-31'),
      fact('2026-06-27', 105, '10-Q/A', '2026-07-31'),
    ]);

    const result = await getFinanceLeaseFacts(RAW_CIK, 'recent');

    expect(result.byTag.FinanceLeaseLiability).toEqual([
      { end: '2026-06-27', value: 105, form: '10-Q/A', filed: '2026-07-31' },
    ]);
  });

  it('a later-filed fact of a dropped form never replaces a kept one', async () => {
    serveConcept('FinanceLeaseLiability', [
      fact('2026-06-27', 100, '10-Q', '2026-07-31'),
      fact('2026-06-27', 999, '8-K', '2026-09-01'),
    ]);

    const result = await getFinanceLeaseFacts(RAW_CIK, 'recent');

    expect(result.byTag.FinanceLeaseLiability).toEqual([
      { end: '2026-06-27', value: 100, form: '10-Q', filed: '2026-07-31' },
    ]);
  });

  it('sorts each list ascending by end, whatever order EDGAR sends', async () => {
    serveConcept('FinanceLeaseLiability', [
      fact('2026-03-28', 3, '10-Q', '2026-05-01'),
      fact('2025-09-27', 1, '10-K', '2025-10-31'),
      fact('2025-12-27', 2, '10-Q', '2026-02-01'),
    ]);

    const result = await getFinanceLeaseFacts(RAW_CIK, 'recent');

    expect(result.byTag.FinanceLeaseLiability!.map((f) => f.end)).toEqual([
      '2025-09-27',
      '2025-12-27',
      '2026-03-28',
    ]);
  });

  it('keeps zero and negative values', async () => {
    serveConcept('FinanceLeaseLiability', [
      fact('2025-09-27', 0, '10-K', '2025-10-31'),
      fact('2026-03-28', -5, '10-Q', '2026-05-01'),
    ]);

    const result = await getFinanceLeaseFacts(RAW_CIK, 'recent');

    expect(result.byTag.FinanceLeaseLiability!.map((f) => f.value)).toEqual([
      0, -5,
    ]);
  });

  it('balanceSheetEnds are the ends of the Assets facts, ascending, one an end, from the same filters', async () => {
    serveConcept('Assets', [
      fact('2026-03-28', 50, '10-Q', '2026-05-01'),
      fact('2025-09-27', 40, '10-K', '2025-10-31'),
      fact('2026-03-28', 51, '10-Q/A', '2026-05-09'),
      fact('2026-01-01', 60, '8-K', '2026-01-02'),
      fact('2026-06-27', 70, '10-Q', '2026-07-31', { start: '2026-03-29' }),
    ]);

    const result = await getFinanceLeaseFacts(RAW_CIK, 'recent');

    expect(result.balanceSheetEnds).toEqual(['2025-09-27', '2026-03-28']);
    expect(result.byTag).not.toHaveProperty('Assets');
  });

  it.each([
    ['full', FULL_TAGS],
    ['recent', RECENT_TAGS],
  ] as const)(
    'ignores the keys it does not read in a body (%s)',
    async (scope, tags) => {
      for (const tag of tags) {
        reply(
          usGaap(tag),
          concept(tag, {
            USD: [
              fact('2026-03-28', 3, '10-Q', '2026-05-01', {
                frame: 'CY2026Q1I',
                extra: 'ignored',
              }),
            ],
          }),
        );
      }

      const result = await getFinanceLeaseFacts(RAW_CIK, scope);

      expect(result.byTag.FinanceLeaseLiability).toEqual([
        { end: '2026-03-28', value: 3, form: '10-Q', filed: '2026-05-01' },
      ]);
    },
  );
});

describe('getFinanceLeaseFacts cache checks', () => {
  it('fetches fresh when a cached full copy sits under the recent key (wrong scope)', async () => {
    mockGet.mockResolvedValueOnce(leaseCopy('full', hoursAgo(1)));

    const result = await getFinanceLeaseFacts(RAW_CIK, 'recent');

    expect(result.scope).toBe('recent');
    expect(requestedPaths()).toHaveLength(RECENT_TAGS.length);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const [fields, message] = mockWarn.mock.calls[0]!;
    expect(fields).toMatchObject({
      key: LEASE_KEY('recent'),
      reason: 'another scope',
      cik: CIK,
      scope: 'full',
    });
    expect(String(message)).toMatch(/not the one asked for/);
  });

  it('fetches fresh when a cached copy lacks a tag its scope needs', async () => {
    const stored = leaseCopy('recent', hoursAgo(1));
    delete (stored.byTag as Record<string, unknown>)
      .FinanceLeaseLiabilityCurrent;
    mockGet.mockResolvedValueOnce(stored);

    const result = await getFinanceLeaseFacts(RAW_CIK, 'recent');

    expect(Object.keys(result.byTag)).toEqual([...LEASE_TAGS_ASC842]);
    expect(requestedPaths()).toHaveLength(RECENT_TAGS.length);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const [fields, message] = mockWarn.mock.calls[0]!;
    expect(fields).toMatchObject({
      key: LEASE_KEY('recent'),
      reason: 'a tag is missing',
      cik: CIK,
      scope: 'recent',
    });
    expect(String(message)).toMatch(/not the one asked for/);
  });
});

// ── getSharesOutstandingFacts ────────────────────────────────────────────────

describe('getSharesOutstandingFacts', () => {
  it('reads units.shares, keeps the fact filed last for each end with its filed date, and caches under stocks:edgar:shares:v1:{cik}', async () => {
    reply(
      usGaap(SHARES_TAG),
      concept(SHARES_TAG, {
        shares: [
          fact('2026-09-26', 14_532_300_000, '10-K', '2026-10-31'),
          // A restated comparative: the year-end count, in the next 10-Q.
          fact('2025-09-27', 14_900_000_000, '10-K', '2025-10-31'),
          fact('2025-09-27', 14_800_000_000, '10-Q/A', '2026-02-02'),
          fact('2026-03-28', 14_700_000_000, '10-Q', '2026-05-01'),
          fact('2026-04-01', 1, '8-K', '2026-04-02'),
          fact('2026-05-01', 2, 'S-1', '2026-05-02'),
          fact('2026-06-27', 3, '10-Q', '2026-07-31', { start: '2026-03-29' }),
        ],
        // The USD unit is never read for a share count.
        USD: [fact('2026-09-26', 4, '10-K', '2026-10-31')],
      }),
    );

    const result = await getSharesOutstandingFacts(RAW_CIK);

    expect(result).toEqual({
      cik: CIK,
      facts: [
        {
          end: '2025-09-27',
          value: 14_800_000_000,
          form: '10-Q/A',
          filed: '2026-02-02',
        },
        {
          end: '2026-03-28',
          value: 14_700_000_000,
          form: '10-Q',
          filed: '2026-05-01',
        },
        {
          end: '2026-09-26',
          value: 14_532_300_000,
          form: '10-K',
          filed: '2026-10-31',
        },
      ],
      fetchedAt: NOW.toISOString(),
    });
    expect(requestedPaths()).toEqual([usGaap('CommonStockSharesOutstanding')]);
    expect(mockSet).toHaveBeenCalledWith(SHARES_KEY, result, {
      ex: SEVEN_DAYS_SECONDS,
    });
  });

  it('on a 404 gives facts [], not an error, and caches it', async () => {
    const result = await getSharesOutstandingFacts(RAW_CIK);

    expect(result).toEqual({
      cik: CIK,
      facts: [],
      fetchedAt: NOW.toISOString(),
    });
    expect(mockSet).toHaveBeenCalledWith(SHARES_KEY, result, {
      ex: SEVEN_DAYS_SECONDS,
    });
  });

  it('gives facts [] when the tag exists but holds no shares unit', async () => {
    reply(
      usGaap(SHARES_TAG),
      concept(SHARES_TAG, {
        USD: [fact('2026-09-26', 4, '10-K', '2026-10-31')],
      }),
    );

    const result = await getSharesOutstandingFacts(RAW_CIK);

    expect(result.facts).toEqual([]);
  });

  it('on a 503 with a cached copy gives that copy', async () => {
    const stored = sharesCase.copy(hoursAgo(30));
    mockGet.mockResolvedValueOnce(stored);
    reply(usGaap(SHARES_TAG), 'busy', 503);

    const result = await getSharesOutstandingFacts(RAW_CIK);

    expect(result).toEqual(stored);
  });

  it('on a 503 with no cached copy throws EdgarHttpError 503', async () => {
    reply(usGaap(SHARES_TAG), 'busy', 503);

    const error = await failureOf(getSharesOutstandingFacts(RAW_CIK));

    expect(error).toBeInstanceOf(EdgarHttpError);
    expect((error as EdgarHttpError).status).toBe(503);
  });

  it('fetches fresh, and warns once, when the cached copy sits under another CIK', async () => {
    mockGet.mockResolvedValueOnce(
      sharesCase.copy(hoursAgo(1), { cik: '0000099999' }),
    );

    const result = await getSharesOutstandingFacts(RAW_CIK);

    expect(result.cik).toBe(CIK);
    expect(requestedPaths()).toHaveLength(1);
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });
});

// ── normalizeAccession ───────────────────────────────────────────────────────

describe('normalizeAccession', () => {
  // EDGAR's own data (companyfacts `accn`, submissions `accessionNumber`) is
  // dashed; FMP's `source` path carries the 18-digit form.
  it.each([
    ['a dashed accession', '0000320193-26-000026', '0000320193-26-000026'],
    ['an 18-digit one', '000032019326000026', '0000320193-26-000026'],
    ['an all-zero dashed one', '0000000000-00-000000', '0000000000-00-000000'],
    ['an all-zero 18-digit one', '000000000000000000', '0000000000-00-000000'],
  ])('turns %s into the dashed form', (_label, input, expected) => {
    expect(normalizeAccession(input)).toBe(expected);
  });

  it.each([
    ['an empty string', ''],
    ['a leading space (nothing is trimmed)', ' 0000320193-26-000026'],
    ['a trailing space', '0000320193-26-000026 '],
    ['a trailing newline', '0000320193-26-000026\n'],
    ['a last group of 5 digits', '0000320193-26-00026'],
    ['a last group of 7 digits', '0000320193-26-0000260'],
    ['a first group of 9 digits', '000032019-26-000026'],
    ['letters', 'abc'],
    ['a letter among the digits', '000032019a26000026'],
    ['underscores for dashes', '0000320193_26_000026'],
    ['one dash only', '0000320193-26000026'],
    ['17 digits', '00003201932600002'],
    ['19 digits', '0000320193260000261'],
    ['digits and dashes at 18 digits but misplaced', '00003201932-6-000026'],
  ])('gives null for %s', (_label, input) => {
    expect(normalizeAccession(input)).toBeNull();
  });
});

// ── getCoverShares ───────────────────────────────────────────────────────────

describe('getCoverShares', () => {
  const OTHER = '0000012345-25-000099';

  it('returns the fact with the matching accn, as { count, end }', async () => {
    serveConcept(
      'EntityCommonStockSharesOutstanding',
      [
        fact('2025-10-20', 14_000_000_000, '10-K', '2025-10-31', {
          accn: OTHER,
        }),
        fact('2026-10-16', 14_500_000_000, '10-K', '2026-10-31', {
          accn: ACCESSION,
        }),
        fact('2026-04-24', 14_600_000_000, '10-Q', '2026-05-01', {
          accn: '0000012345-26-000003',
        }),
      ],
      'shares',
      'dei',
    );

    const result = await getCoverShares(RAW_CIK, ACCESSION);

    expect(result).toEqual({ count: 14_500_000_000, end: '2026-10-16' });
    expect(requestedPaths()).toEqual([COVER_PATH]);
  });

  describe('the accession argument, in either form', () => {
    /** The 18-digit form FMP's `source` path carries. */
    const UNDASHED = ACCESSION.replaceAll('-', '');

    const serveCover = (accn: string): void => {
      serveConcept(
        'EntityCommonStockSharesOutstanding',
        [
          fact('2025-10-20', 14_000_000_000, '10-K', '2025-10-31', {
            accn: OTHER,
          }),
          fact('2026-10-16', 14_500_000_000, '10-K', '2026-10-31', { accn }),
        ],
        'shares',
        'dei',
      );
    };

    it('gives the same count and end for the undashed form as for the dashed one', async () => {
      serveCover(ACCESSION);

      const dashed = await getCoverShares(RAW_CIK, ACCESSION);
      const undashed = await getCoverShares(RAW_CIK, UNDASHED);

      expect(UNDASHED).toBe('000001234526000007');
      expect(dashed).toEqual({ count: 14_500_000_000, end: '2026-10-16' });
      expect(undashed).toEqual(dashed);
    });

    it('matches a row whose own accn is undashed', async () => {
      serveCover(UNDASHED);

      expect(await getCoverShares(RAW_CIK, ACCESSION)).toEqual({
        count: 14_500_000_000,
        end: '2026-10-16',
      });
      expect(await getCoverShares(RAW_CIK, UNDASHED)).toEqual({
        count: 14_500_000_000,
        end: '2026-10-16',
      });
    });

    it.each(['junk', '', ' 0000012345-26-000007', '0000012345-26-00007'])(
      'never matches a row whose accn is %j, which does not normalize',
      async (accn) => {
        serveCover(accn);

        expect(await getCoverShares(RAW_CIK, ACCESSION)).toBeNull();
        expect(requestedPaths()).toEqual([COVER_PATH]);
      },
    );

    it.each([
      '0000012345-26-00007',
      'abc',
      '',
      '0000012345260000071',
      ' 0000012345-26-000007',
    ])(
      'throws a plain Error for %j, naming it, before any request',
      async (bad) => {
        const error = await failureOf(getCoverShares(RAW_CIK, bad));

        expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
        expect(error).not.toBeInstanceOf(EdgarError);
        expect((error as Error).message).toMatch(/Invalid accession/);
        expect((error as Error).message).toContain(JSON.stringify(bad));
        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockAcquire).not.toHaveBeenCalled();
      },
    );

    it('cuts a long bad value in the message, like a bad CIK', async () => {
      const error = await failureOf(getCoverShares(RAW_CIK, 'x'.repeat(500)));

      expect((error as Error).message.length).toBeLessThan(150);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('is not cached: it reads and writes no Redis key', async () => {
    serveConcept(
      'EntityCommonStockSharesOutstanding',
      [fact('2026-10-16', 5, '10-K', '2026-10-31')],
      'shares',
      'dei',
    );

    await getCoverShares(RAW_CIK, ACCESSION);
    await getCoverShares(RAW_CIK, ACCESSION);

    expect(mockGet).not.toHaveBeenCalled();
    expect(mockSet).not.toHaveBeenCalled();
    expect(requestedPaths()).toEqual([COVER_PATH, COVER_PATH]);
  });

  it('takes a slot before its request, and sends the agent', async () => {
    await getCoverShares(RAW_CIK, ACCESSION);

    expect(mockAcquire).toHaveBeenCalledTimes(1);
    expect(mockAcquire.mock.invocationCallOrder[0]!).toBeLessThan(
      fetchMock.mock.invocationCallOrder[0]!,
    );
    const headers = (fetchMock.mock.calls[0]![1] as RequestInit)
      .headers as Record<string, string>;
    expect(headers['User-Agent']).toBe(USER_AGENT);
  });

  it('returns null on a 404', async () => {
    expect(await getCoverShares(RAW_CIK, ACCESSION)).toBeNull();
  });

  it('returns null when no fact has the accession, as for a multi-class filer', async () => {
    serveConcept(
      'EntityCommonStockSharesOutstanding',
      [fact('2025-10-20', 5, '10-K', '2025-10-31', { accn: OTHER })],
      'shares',
      'dei',
    );

    expect(await getCoverShares(RAW_CIK, ACCESSION)).toBeNull();
  });

  it('returns null when the tag holds no shares unit', async () => {
    reply(
      COVER_PATH,
      concept('EntityCommonStockSharesOutstanding', {
        USD: [fact('2026-10-16', 5, '10-K', '2026-10-31')],
      }),
    );

    expect(await getCoverShares(RAW_CIK, ACCESSION)).toBeNull();
  });

  it('answers a repeated identical fact once, and gives null for two different counts under one accession', async () => {
    serveConcept(
      'EntityCommonStockSharesOutstanding',
      [
        fact('2026-10-16', 500, '10-K', '2026-10-31'),
        fact('2026-10-16', 500, '10-K', '2026-10-31'),
      ],
      'shares',
      'dei',
    );
    expect(await getCoverShares(RAW_CIK, ACCESSION)).toEqual({
      count: 500,
      end: '2026-10-16',
    });

    serveConcept(
      'EntityCommonStockSharesOutstanding',
      [
        fact('2026-10-16', 500, '10-K', '2026-10-31'),
        fact('2026-10-16', 700, '10-K', '2026-10-31'),
      ],
      'shares',
      'dei',
    );
    expect(await getCoverShares(RAW_CIK, ACCESSION)).toBeNull();
  });

  it.each([
    ['a 503', () => reply(COVER_PATH, 'busy', 503), 503],
    ['a 403', () => reply(COVER_PATH, 'denied', 403), 403],
  ])('throws EdgarHttpError on %s', async (_label, arm, status) => {
    arm();

    const error = await failureOf(getCoverShares(RAW_CIK, ACCESSION));

    expect(error).toBeInstanceOf(EdgarHttpError);
    expect((error as EdgarHttpError).status).toBe(status);
    expect((error as Error).message).toBe(`EDGAR ${status} ${COVER_PATH}`);
  });

  it('throws EdgarUnreachableError on a network failure and on a timeout', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    const network = await failureOf(getCoverShares(RAW_CIK, ACCESSION));
    expect(network).toBeInstanceOf(EdgarUnreachableError);
    expect((network as EdgarUnreachableError).reason).toBe('network');

    hangUntilAborted();
    const timedOut = outcomeOf(getCoverShares(RAW_CIK, ACCESSION));
    await vi.advanceTimersByTimeAsync(EDGAR_TIMEOUT_MS);
    const settled = (await timedOut) as { error: unknown };
    expect(settled.error).toBeInstanceOf(EdgarUnreachableError);
    expect((settled.error as EdgarUnreachableError).reason).toBe('timeout');
  });

  it.each([
    ['not JSON', '<html>maintenance</html>'],
    ['no units', JSON.stringify({ cik: 12345 })],
    [
      'a fact with no accn',
      JSON.stringify(
        concept('EntityCommonStockSharesOutstanding', {
          shares: [
            { end: '2026-10-16', val: 5, form: '10-K', filed: '2026-10-31' },
          ],
        }),
      ),
    ],
    [
      'a count that is a string',
      JSON.stringify(
        concept('EntityCommonStockSharesOutstanding', {
          shares: [
            fact('2026-10-16', '5' as unknown as number, '10-K', '2026-10-31'),
          ],
        }),
      ),
    ],
  ])('throws EdgarPayloadError for %s', async (_label, body) => {
    reply(COVER_PATH, body);

    const error = await failureOf(getCoverShares(RAW_CIK, ACCESSION));

    expect(error).toBeInstanceOf(EdgarPayloadError);
    expect(error).toBeInstanceOf(EdgarError);
  });

  it('throws EdgarNotConfiguredError before any request when SEC_USER_AGENT is unset', async () => {
    vi.stubEnv('SEC_USER_AGENT', undefined);
    _resetEnvCache();

    const error = await failureOf(getCoverShares(RAW_CIK, ACCESSION));

    expect(error).toBeInstanceOf(EdgarNotConfiguredError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockAcquire).not.toHaveBeenCalled();
  });
});
