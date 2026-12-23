// @vitest-environment node

/**
 * The thin CLI, scripts/backfill-strike-exposure.ts: it runs `main()` on
 * import, so each case sets argv, imports it fresh and waits for its
 * `process.exit`. UW is a stubbed global `fetch`; the module boundaries are
 * mocked with `vi.mock` (the Neon driver, the request throttle, logger,
 * sentry and the two Redis limiters), so no database and no UW host is
 * reached. The real flag parser, guard, day loop, planner and writer run.
 */

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';

import { warmCliImport } from './cli-warm-import.js';
import { STRIKE_EXPOSURE_TARGET } from './strike-exposure-backfill.js';

const { neonMock, createThrottle, query } = vi.hoisted(() => ({
  neonMock: vi.fn(),
  createThrottle: vi.fn(),
  query: vi.fn(),
}));

vi.mock('@neondatabase/serverless', () => ({ neon: neonMock }));
vi.mock('./backfill-cli.mjs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./backfill-cli.mjs')>()),
  createRequestThrottle: createThrottle,
}));
vi.mock('../../api/_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../api/_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn(), captureMessage: vi.fn() },
  metrics: {
    increment: vi.fn(),
    uwRateLimit: vi.fn(),
    uwRateLimitExhausted: vi.fn(),
    uwBudget: vi.fn(),
  },
}));
vi.mock('../../api/_lib/uw-rate-limit.js', () => ({
  acquireUWSlot: vi.fn(async () => {}),
}));
vi.mock('../../api/_lib/uw-concurrency.js', () => ({
  acquireConcurrencySlot: vi.fn(async () => 'slot'),
  releaseConcurrencySlot: vi.fn(async () => {}),
}));

const originalArgv = process.argv;
const originalUwKey = process.env.UW_API_KEY;
const originalDatabaseUrl = process.env.DATABASE_URL;

const UW_KEY = 'uw-test-key-0001';
const DATABASE_URL = 'postgres://owner:s3cret-pw@ep-test-1.neon.tech/db';
const DAY = '2026-07-23';

let log: MockInstance<typeof console.log>;
let error: MockInstance<typeof console.error>;
let exit: MockInstance<typeof process.exit>;
let fetchMock: ReturnType<typeof vi.fn>;

// The first import of the CLI transforms its module graph (15 to 19 s under
// load); pay that here, under this hook's timeout, not in the first test's 15 s.
beforeAll(
  () => warmCliImport(() => import('../backfill-strike-exposure.js')),
  120_000,
);

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify({ data }), { status });

const STRIKE = {
  price: '1',
  call_gamma_oi: '500000',
  put_gamma_oi: '-300000',
  call_gamma_ask: '1',
  call_gamma_bid: '2',
  put_gamma_ask: '3',
  put_gamma_bid: '4',
  call_charm_oi: '5',
  put_charm_oi: '6',
  call_charm_ask: '7',
  call_charm_bid: '8',
  put_charm_ask: '9',
  put_charm_bid: '10',
  call_delta_oi: '11',
  put_delta_oi: '12',
  call_vanna_oi: '13',
  put_vanna_oi: '14',
};
const SPOTS: Record<string, [number, string]> = {
  SPX: [6400.5, '6400'],
  SPY: [640.25, '640'],
  QQQ: [560.5, '560'],
};

/**
 * UW as it answers on a good day for the `date` asked: a spot row at 15:59 ET,
 * then one strike at the money stamped 16:15 ET.
 */
function healthyAnswer(url: URL): Response {
  const ticker = url.pathname.split('/')[3]!;
  const date = url.searchParams.get('date');
  const [spot, strike] = SPOTS[ticker]!;
  if (url.pathname.endsWith('/spot-exposures')) {
    return json([{ price: String(spot), time: `${date}T19:59:00Z` }]);
  }
  return json([{ ...STRIKE, strike, time: `${date}T20:15:00Z` }]);
}

beforeEach(() => {
  neonMock.mockReset().mockReturnValue({ query });
  createThrottle.mockReset().mockReturnValue(async () => {});
  query
    .mockReset()
    .mockImplementation(async (_text: string, values: unknown[]) =>
      Array.from(
        { length: values.length / STRIKE_EXPOSURE_TARGET.columns.length },
        (_, id) => ({ id }),
      ),
    );
  fetchMock = vi.fn(async (input: string) =>
    healthyAnswer(new URL(String(input))),
  );
  vi.stubGlobal('fetch', fetchMock);
  process.env.UW_API_KEY = UW_KEY;
  process.env.DATABASE_URL = DATABASE_URL;
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  exit = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as never);
});

afterEach(() => {
  process.argv = originalArgv;
  if (originalUwKey === undefined) delete process.env.UW_API_KEY;
  else process.env.UW_API_KEY = originalUwKey;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Run the CLI with these arguments and return the exit code it asked for. */
async function runCli(...args: string[]): Promise<unknown> {
  vi.resetModules();
  process.argv = ['node', 'backfill-strike-exposure.ts', ...args];
  await import('../backfill-strike-exposure.js');
  await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 5_000 });
  return exit.mock.calls[0]?.[0];
}

const printed = () => log.mock.calls.map((c) => String(c[0])).join('\n');
const errors = () => error.mock.calls.map((c) => String(c[0])).join('\n');
const urls = () =>
  fetchMock.mock.calls.map((c) => new URL(String(c[0] as string)));

describe('backfill-strike-exposure CLI: a dry run', () => {
  it('reads UW, builds no database client, writes nothing, and reports what it would keep', async () => {
    delete process.env.DATABASE_URL;

    const code = await runCli(
      '--from',
      DAY,
      '--to',
      DAY,
      '--dry-run',
      '--allow-market-hours',
    );

    expect(code).toBe(0);
    expect(neonMock).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    // Three spots, four ladders, all for the day asked for.
    expect(urls()).toHaveLength(7);
    for (const u of urls()) expect(u.searchParams.get('date')).toBe(DAY);
    const text = printed();
    expect(text).toContain('DRY RUN');
    expect(text).toContain('fetched 4  stored 0  kept 4');
    expect(text).toContain('dry run: stored is 0 by design');
    expect(text).not.toContain(UW_KEY);
  });

  it('paces UW at 300 requests a minute', async () => {
    await runCli(
      '--from',
      DAY,
      '--to',
      DAY,
      '--dry-run',
      '--allow-market-hours',
    );
    expect(createThrottle).toHaveBeenCalledWith(300);
  });
});

describe('backfill-strike-exposure CLI: a real run', () => {
  it('writes one statement per ladder, never prints a secret, exits 0', async () => {
    const code = await runCli(
      '--from',
      DAY,
      '--to',
      DAY,
      '--allow-market-hours',
    );

    expect(code).toBe(0);
    expect(neonMock).toHaveBeenCalledWith(DATABASE_URL);
    expect(query).toHaveBeenCalledTimes(4);
    const [text, values] = query.mock.calls[0] as [string, unknown[]];
    expect(text).toContain('INSERT INTO strike_exposures');
    expect(text).toContain(
      'ON CONFLICT (date, timestamp, ticker, strike, expiry) DO NOTHING',
    );
    expect(values.slice(0, 6)).toEqual([
      DAY,
      '2026-07-23T20:15:00.000Z',
      'SPX',
      DAY,
      '6400',
      6400.5,
    ]);
    expect(printed()).toContain('fetched 4  stored 4  kept 4');
    expect(printed()).not.toContain('s3cret-pw');
    expect(printed()).not.toContain(UW_KEY);
  });

  it('--limit takes the first N trading days of the range, in order', async () => {
    const code = await runCli(
      '--from',
      '2026-07-23',
      '--to',
      '2026-07-28',
      '--limit',
      '2',
      '--dry-run',
      '--allow-market-hours',
    );

    expect(code).toBe(0);
    const dates = new Set(urls().map((u) => u.searchParams.get('date')));
    expect([...dates].sort()).toEqual(['2026-07-23', '2026-07-24']);
  });

  it('a day that fails exits 1 and names the kind, while the rest of the run goes on', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      const url = new URL(String(input));
      return url.pathname.endsWith('/QQQ/spot-exposures/expiry-strike') &&
        url.searchParams.get('date') === '2026-07-23'
        ? new Response('historic_data_access_missing', { status: 403 })
        : healthyAnswer(url);
    });

    const code = await runCli(
      '--from',
      '2026-07-23',
      '--to',
      '2026-07-24',
      '--allow-market-hours',
    );

    expect(code).toBe(1);
    const text = printed();
    expect(text).toContain('2 run, 1 done, 1 failed');
    expect(text).toContain('uw_http_403: 1 day (2026-07-23)');
    // 07-24 still ran and wrote.
    expect(text).toContain('2026-07-24  fetched 4  stored 4');
  });
});

describe('backfill-strike-exposure CLI: refusals', () => {
  it.each([
    ['no range', [], /--from and --to are required/],
    ['--from alone', ['--from', DAY], /--from and --to go together/],
    [
      '--to before --from',
      ['--from', DAY, '--to', '2026-07-22'],
      /is after --to/,
    ],
    ['a positional DAYS', ['30'], /Unknown argument: 30/],
    ['a bad --limit', ['--from', DAY, '--to', DAY, '--limit', '0'], /--limit/],
    [
      'a --to in the future',
      ['--from', DAY, '--to', '2999-01-01'],
      /after today/,
    ],
  ])('%s: exit 2, nothing fetched', async (_name, args, message) => {
    const code = await runCli(...args);

    expect(code).toBe(2);
    expect(errors()).toMatch(message);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(neonMock).not.toHaveBeenCalled();
  });

  it('refuses a range that ends on a day not finished in ET', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-24T02:00:00Z')); // 22:00 ET on 07-23

    const code = await runCli(
      '--from',
      DAY,
      '--to',
      DAY,
      '--allow-market-hours',
    );

    expect(code).toBe(2);
    expect(errors()).toContain('is not a finished day');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses to start 08:15-15:30 CT on a weekday: exit 3, nothing fetched, no client built', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-22T16:00:00Z')); // Tuesday 10:00 CT

    const code = await runCli('--from', DAY, '--to', DAY);

    expect(code).toBe(3);
    expect(errors()).toContain('Refusing to run 08:15–15:30 CT');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(neonMock).not.toHaveBeenCalled();
  });

  it('--allow-market-hours lets it start in that window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-22T16:00:00Z'));

    const code = await runCli(
      '--from',
      DAY,
      '--to',
      DAY,
      '--dry-run',
      '--allow-market-hours',
    );

    expect(code).toBe(0);
  });

  it('exits 1 without UW_API_KEY', async () => {
    delete process.env.UW_API_KEY;

    const code = await runCli(
      '--from',
      DAY,
      '--to',
      DAY,
      '--allow-market-hours',
    );

    expect(code).toBe(1);
    expect(errors()).toContain('Missing UW_API_KEY');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('exits 1 without DATABASE_URL unless it is a dry run, before any UW request', async () => {
    delete process.env.DATABASE_URL;

    const code = await runCli(
      '--from',
      DAY,
      '--to',
      DAY,
      '--allow-market-hours',
    );

    expect(code).toBe(1);
    expect(errors()).toContain('Missing DATABASE_URL');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
