// @vitest-environment node
/**
 * scripts/upload_takeit_bundles.mjs, run by importing it. The script's Blob
 * calls, its downloads and its two local files are mocked: a Map stands in for
 * the store, and nothing reaches Blob or ml/data/.
 */
import { basename } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockList, mockPut, mockExists, mockRead } = vi.hoisted(() => ({
  mockList: vi.fn(),
  mockPut: vi.fn(),
  mockExists: vi.fn(),
  mockRead: vi.fn(),
}));

vi.mock('@vercel/blob', () => ({ list: mockList, put: mockPut }));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal()),
  existsSync: mockExists,
  readFileSync: mockRead,
}));

const MANIFEST = 'takeit/latest.json';
const LOTTERY = 'takeit/lottery_classifier_v2.json';
const SILENTBOOM = 'takeit/silentboom_classifier_v3.json';
const BLOB_URL = 'https://blob.test/';

/** A made-up classifier file, as the bytes on disk. */
const classifier = (alertType, version) =>
  Buffer.from(JSON.stringify({ alert_type: alertType, version }));

const OLD_MANIFEST = JSON.stringify({
  lottery: 'takeit/lottery_classifier_v0.json',
  silentboom: 'takeit/silentboom_classifier_v0.json',
});

/** The store: pathname to bytes. */
let store;
/** The two local files, by name. */
let local;
let logged;
let errors;
const mockFetch = vi.fn();
const originalExitCode = process.exitCode;

const answerFromStore = async (url) =>
  new Response(store.get(url.slice(BLOB_URL.length)));

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('BLOB_READ_WRITE_TOKEN', 'made-up-token');
  store = new Map([[MANIFEST, Buffer.from(OLD_MANIFEST)]]);
  local = {
    'lottery_classifier.json': classifier('lottery', 'v2'),
    'silentboom_classifier.json': classifier('silentboom', 'v3'),
  };
  mockExists.mockImplementation((file) => basename(file) in local);
  mockRead.mockImplementation((file) => local[basename(file)]);
  mockList.mockImplementation(async ({ prefix }) => ({
    blobs: [...store.keys()]
      .filter((pathname) => pathname.startsWith(prefix))
      .map((pathname) => ({ pathname, downloadUrl: BLOB_URL + pathname })),
  }));
  // Like Blob: an existing path is refused unless the caller allows it.
  mockPut.mockImplementation(async (pathname, body, options) => {
    if (!options.allowOverwrite && store.has(pathname)) {
      throw new Error('This blob already exists');
    }
    store.set(pathname, Buffer.from(body));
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

/** Runs the script and returns the exit code it set. */
async function upload() {
  vi.resetModules();
  await import('../upload_takeit_bundles.mjs');
  return process.exitCode;
}

const written = () => mockPut.mock.calls.map(([pathname]) => pathname);
const manifestNow = () => store.get(MANIFEST).toString('utf8');
const BOTH_NEW = { lottery: LOTTERY, silentboom: SILENTBOOM };

describe('a good upload', () => {
  it('writes each new path once and the manifest last', async () => {
    await expect(upload()).resolves.toBe(originalExitCode);

    expect(written()).toEqual([LOTTERY, SILENTBOOM, MANIFEST]);
    expect(mockPut.mock.calls.map(([, , opts]) => opts.allowOverwrite)).toEqual(
      [false, false, true],
    );
    expect(mockPut.mock.calls.map(([, , opts]) => opts.access)).toEqual([
      'private',
      'private',
      'private',
    ]);
    expect(store.get(LOTTERY)).toEqual(local['lottery_classifier.json']);
    expect(store.get(SILENTBOOM)).toEqual(local['silentboom_classifier.json']);
    expect(JSON.parse(manifestNow())).toEqual(BOTH_NEW);
    expect(logged.at(-1)).toBe(
      '\ndone. Vercel functions pick up the new bundles within 15 minutes.',
    );
  });

  it('counts a path that already holds the same bytes as uploaded', async () => {
    store.set(LOTTERY, local['lottery_classifier.json']);

    await expect(upload()).resolves.toBe(originalExitCode);

    expect(written()).toEqual([SILENTBOOM, MANIFEST]);
    expect(JSON.parse(manifestNow())).toEqual(BOTH_NEW);
  });
});

describe('the manifest paths it prints', () => {
  it('prints the old and the new path of each feed', async () => {
    await upload();

    expect(logged).toContain(
      `  lottery: takeit/lottery_classifier_v0.json → ${LOTTERY}`,
    );
    expect(logged).toContain(
      `  silentboom: takeit/silentboom_classifier_v0.json → ${SILENTBOOM}`,
    );
  });

  it('prints "none" for a missing manifest, and writes it', async () => {
    store.delete(MANIFEST);

    await expect(upload()).resolves.toBe(originalExitCode);

    expect(logged).toContain(`  lottery: none → ${LOTTERY}`);
    expect(logged).toContain(`  silentboom: none → ${SILENTBOOM}`);
    expect(JSON.parse(manifestNow())).toEqual(BOTH_NEW);
  });

  it('prints "unreadable" for a manifest that is not JSON, and replaces it', async () => {
    store.set(MANIFEST, Buffer.from('{"lottery": '));

    await expect(upload()).resolves.toBe(originalExitCode);

    expect(logged).toContain(`  lottery: unreadable → ${LOTTERY}`);
    expect(logged).toContain(`  silentboom: unreadable → ${SILENTBOOM}`);
    expect(JSON.parse(manifestNow())).toEqual(BOTH_NEW);
  });

  it.each([
    ['lacks the feed', '{"silentboom": "x"}'],
    ['names no path for it', '{"lottery": "", "silentboom": "x"}'],
    ['is null', 'null'],
  ])('prints "none" when the manifest %s', async (_label, body) => {
    store.set(MANIFEST, Buffer.from(body));

    await expect(upload()).resolves.toBe(originalExitCode);

    expect(logged).toContain(`  lottery: none → ${LOTTERY}`);
    expect(JSON.parse(manifestNow())).toEqual(BOTH_NEW);
  });
});

describe('a run that must not write', () => {
  /** The failed run's exit code and message, with the old manifest in place. */
  async function expectStopped(message) {
    await expect(upload()).resolves.toBe(1);
    expect(errors.join('\n')).toContain(message);
    expect(manifestNow()).toBe(OLD_MANIFEST);
  }

  it('writes nothing when a path holds different bytes', async () => {
    // The second feed, so a run that checks as it goes would write the first.
    store.set(SILENTBOOM, classifier('silentboom', 'other'));

    await expectStopped(`${SILENTBOOM} already holds different bytes`);
    expect(written()).toEqual([]);
  });

  it.each([
    [
      'the wrong alert_type in a file',
      classifier('lottery', 'v3'),
      'alert_type',
    ],
    ['a bad version', classifier('silentboom', 'v 3'), 'version'],
    ['no version', classifier('silentboom', undefined), 'version'],
    [
      'a file that is not JSON',
      Buffer.from('{'),
      'silentboom_classifier.json is not JSON',
    ],
  ])('uploads nothing for %s', async (_label, bytes, message) => {
    local['silentboom_classifier.json'] = bytes;

    await expectStopped(message);
    expect(written()).toEqual([]);
  });

  it('uploads nothing when a local file is missing', async () => {
    delete local['silentboom_classifier.json'];

    await expectStopped('bundle missing at');
    expect(written()).toEqual([]);
  });

  it('stops on a failed read of an existing file', async () => {
    store.set(LOTTERY, local['lottery_classifier.json']);
    mockFetch.mockImplementation(async (url) =>
      url.endsWith(LOTTERY)
        ? new Response('no', { status: 503 })
        : answerFromStore(url),
    );

    await expectStopped(`could not download ${LOTTERY}: 503`);
    expect(written()).toEqual([]);
  });

  it('leaves the manifest alone when a put fails', async () => {
    const put = mockPut.getMockImplementation();
    mockPut.mockImplementation(async (pathname, body, options) => {
      if (pathname === SILENTBOOM) throw new Error('put refused');
      return put(pathname, body, options);
    });

    await expectStopped('put refused');
    expect(written()).toEqual([LOTTERY, SILENTBOOM]);
  });

  it('does not report done when the manifest put fails', async () => {
    const put = mockPut.getMockImplementation();
    mockPut.mockImplementation(async (pathname, body, options) => {
      if (pathname === MANIFEST) throw new Error('manifest put refused');
      return put(pathname, body, options);
    });

    await expectStopped('manifest put refused');
    expect(written()).toEqual([LOTTERY, SILENTBOOM, MANIFEST]);
    expect(store.get(LOTTERY)).toEqual(local['lottery_classifier.json']);
    expect(store.get(SILENTBOOM)).toEqual(local['silentboom_classifier.json']);
    expect(logged.join('\n')).not.toContain('done.');
  });

  it('stops when the manifest list request fails', async () => {
    const list = mockList.getMockImplementation();
    mockList.mockImplementation(async (options) => {
      if (options.prefix === MANIFEST) throw new Error('blob is down');
      return list(options);
    });

    await expectStopped('blob is down');
    expect(written()).toEqual([LOTTERY, SILENTBOOM]);
  });

  it('stops when the manifest download fails', async () => {
    mockFetch.mockImplementation(async (url) =>
      url.endsWith(MANIFEST)
        ? new Response('no', { status: 500 })
        : answerFromStore(url),
    );

    await expectStopped(`could not download ${MANIFEST}: 500`);
    expect(written()).toEqual([LOTTERY, SILENTBOOM]);
  });

  it('asks Blob for nothing without a token', async () => {
    vi.stubEnv('BLOB_READ_WRITE_TOKEN', '');

    await expectStopped('BLOB_READ_WRITE_TOKEN');
    expect(mockList).not.toHaveBeenCalled();
    expect(written()).toEqual([]);
  });
});
