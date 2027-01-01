// @vitest-environment node
/**
 * scripts/takeit-rollback.mjs, run by importing it. The script's Blob calls
 * and downloads are mocked: a Map stands in for the store, and nothing reaches
 * Blob.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockList, mockPut } = vi.hoisted(() => ({
  mockList: vi.fn(),
  mockPut: vi.fn(),
}));

vi.mock('@vercel/blob', () => ({ list: mockList, put: mockPut }));

const MANIFEST = 'takeit/latest.json';
const GOOD_LOTTERY = 'takeit/lottery_classifier_v1.json';
const GOOD_SILENTBOOM = 'takeit/silentboom_classifier_v1.json';
const CURRENT = {
  lottery: 'takeit/lottery_classifier_v9.json',
  silentboom: 'takeit/silentboom_classifier_v9.json',
};
const BLOB_URL = 'https://blob.test/';

/** A made-up classifier file, as stored. */
const classifier = (alertType, version) =>
  Buffer.from(JSON.stringify({ alert_type: alertType, version }));

/** The store: pathname to bytes. */
let store;
let logged;
let errors;
const mockFetch = vi.fn();
const originalExitCode = process.exitCode;

const answerFromStore = async (url) =>
  new Response(store.get(url.slice(BLOB_URL.length)));

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('BLOB_READ_WRITE_TOKEN', 'made-up-token');
  vi.stubEnv('FEED', '');
  vi.stubEnv('PATH_OVERRIDE', '');
  vi.stubEnv('DRY_RUN', '');
  store = new Map([
    [MANIFEST, Buffer.from(JSON.stringify(CURRENT))],
    [GOOD_LOTTERY, classifier('lottery', 'v1')],
    [GOOD_SILENTBOOM, classifier('silentboom', 'v1')],
  ]);
  mockList.mockImplementation(async ({ prefix }) => ({
    blobs: [...store.keys()]
      .filter((pathname) => pathname.startsWith(prefix))
      .map((pathname) => ({ pathname, downloadUrl: BLOB_URL + pathname })),
  }));
  // Like Blob: an existing path is refused unless the caller allows it.
  mockPut.mockImplementation(async (pathname, _body, options) => {
    if (!options.allowOverwrite && store.has(pathname)) {
      throw new Error('This blob already exists');
    }
    return { url: BLOB_URL + pathname };
  });
  mockFetch.mockImplementation(answerFromStore);
  vi.stubGlobal('fetch', mockFetch);
  logged = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...parts) =>
    logged.push(parts.join(' ')),
  );
  vi.spyOn(console, 'error').mockImplementation((...parts) =>
    errors.push(parts.join(' ')),
  );
});

afterEach(() => {
  process.exitCode = originalExitCode;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Runs the script with these variables and returns the exit code it set. */
async function rollback({ feed = '', path = '', dryRun = '' } = {}) {
  vi.stubEnv('FEED', feed);
  vi.stubEnv('PATH_OVERRIDE', path);
  vi.stubEnv('DRY_RUN', dryRun);
  vi.resetModules();
  await import('../takeit-rollback.mjs');
  return process.exitCode;
}

/** The manifest the script put, parsed. */
async function putManifest() {
  expect(mockPut).toHaveBeenCalledOnce();
  const [pathname, body, options] = mockPut.mock.calls[0];
  expect(pathname).toBe(MANIFEST);
  expect(options.access).toBe('private');
  return JSON.parse(await body.text());
}

const output = () => logged.join('\n');

describe('a good target', () => {
  it.each([
    ['lottery', GOOD_LOTTERY],
    ['silentboom', GOOD_SILENTBOOM],
  ])('flips the %s entry and keeps the other', async (feed, path) => {
    await expect(rollback({ feed, path })).resolves.toBe(originalExitCode);

    await expect(putManifest()).resolves.toEqual({
      ...CURRENT,
      [feed]: path,
      rolled_back_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
  });

  it('writes nothing on a dry run, and prints what it would write', async () => {
    await expect(
      rollback({ feed: 'lottery', path: GOOD_LOTTERY, dryRun: '1' }),
    ).resolves.toBe(originalExitCode);

    expect(output()).toContain('Updated manifest:');
    expect(output()).toContain(GOOD_LOTTERY);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('only prints the manifest with no FEED or PATH_OVERRIDE', async () => {
    await expect(rollback()).resolves.toBe(originalExitCode);

    expect(output()).toContain(CURRENT.lottery);
    expect(output()).not.toContain('Updated manifest:');
    expect(errors).toEqual([]);
    expect(mockPut).not.toHaveBeenCalled();
  });
});

describe('a target that is refused', () => {
  /** Exit 1, nothing printed as updated, nothing written. */
  async function expectRefused(path, message, dryRun = '') {
    await expect(rollback({ feed: 'lottery', path, dryRun })).resolves.toBe(1);
    expect(errors.join('\n')).toContain(message);
    expect(output()).not.toContain('Updated manifest:');
    expect(mockPut).not.toHaveBeenCalled();
  }

  it("refuses the other feed's path", async () => {
    await expectRefused(GOOD_SILENTBOOM, 'alert_type');
  });

  it('refuses a path with no blob', async () => {
    await expectRefused('takeit/lottery_classifier_v404.json', 'no blob at');
  });

  it.each([
    [
      'a version that does not give its path',
      'takeit/lottery_classifier_v2.json',
      classifier('lottery', 'v1'),
      'belongs at',
    ],
    [
      'the other alert type at a lottery path',
      'takeit/lottery_classifier_v2.json',
      classifier('silentboom', 'v2'),
      'alert_type',
    ],
    [
      'a version outside the pattern',
      'takeit/lottery_classifier_v 2.json',
      classifier('lottery', 'v 2'),
      'does not match',
    ],
    [
      'a file that is not JSON',
      'takeit/lottery_classifier_v2.json',
      Buffer.from('{'),
      'is not JSON',
    ],
  ])('refuses %s', async (_label, path, bytes, message) => {
    store.set(path, bytes);

    await expectRefused(path, message);
  });

  it('writes nothing when the target cannot be downloaded', async () => {
    mockFetch.mockImplementation(async (url) =>
      url.endsWith(GOOD_LOTTERY)
        ? new Response('no', { status: 503 })
        : answerFromStore(url),
    );

    await expectRefused(
      GOOD_LOTTERY,
      `could not download ${GOOD_LOTTERY}: 503`,
    );
  });

  it('refuses on a dry run too', async () => {
    await expectRefused(GOOD_SILENTBOOM, 'alert_type', '1');
  });
});

describe('the refusals it already had', () => {
  it.each([
    ['an unknown FEED', { feed: 'other', path: GOOD_LOTTERY }, 'FEED must be'],
    ['a PATH_OVERRIDE with no FEED', { path: GOOD_LOTTERY }, 'FEED must be'],
    ['a FEED with no PATH_OVERRIDE', { feed: 'lottery' }, 'PATH_OVERRIDE'],
  ])('exits 1 for %s', async (_label, variables, message) => {
    await expect(rollback(variables)).resolves.toBe(1);

    expect(errors.join('\n')).toContain(message);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('exits 1 without a token, asking Blob for nothing', async () => {
    vi.stubEnv('BLOB_READ_WRITE_TOKEN', '');

    await expect(
      rollback({ feed: 'lottery', path: GOOD_LOTTERY }),
    ).resolves.toBe(1);

    expect(errors.join('\n')).toContain('BLOB_READ_WRITE_TOKEN');
    expect(mockList).not.toHaveBeenCalled();
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('exits 1 with no manifest', async () => {
    store.delete(MANIFEST);

    await expect(
      rollback({ feed: 'lottery', path: GOOD_LOTTERY }),
    ).resolves.toBe(1);

    expect(errors.join('\n')).toContain(`Manifest not found at ${MANIFEST}`);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('exits 1 when the manifest is not JSON, writing nothing', async () => {
    store.set(MANIFEST, Buffer.from('{"lottery": '));

    await expect(
      rollback({ feed: 'lottery', path: GOOD_LOTTERY }),
    ).resolves.toBe(1);

    expect(errors.join('\n')).toContain('Rollback failed');
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('exits 1 when the manifest write fails', async () => {
    mockPut.mockRejectedValue(new Error('put refused'));

    await expect(
      rollback({ feed: 'lottery', path: GOOD_LOTTERY }),
    ).resolves.toBe(1);

    expect(errors.join('\n')).toContain('Rollback failed: Error: put refused');
    expect(output()).not.toContain('Wrote new manifest');
  });

  it('exits 1 when the manifest download fails', async () => {
    mockFetch.mockResolvedValue(new Response('no', { status: 500 }));

    await expect(
      rollback({ feed: 'lottery', path: GOOD_LOTTERY }),
    ).resolves.toBe(1);

    expect(errors.join('\n')).toContain('Failed to fetch manifest: 500');
    expect(mockPut).not.toHaveBeenCalled();
  });
});
