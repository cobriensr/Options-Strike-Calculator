// @vitest-environment node
/**
 * What the Take-It upload and rollback scripts share: the path rule, the
 * version pattern, the identity check and the exact-path blob read. `list` and
 * `fetch` are mocked: nothing here reaches Blob.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockList, mockFetch } = vi.hoisted(() => ({
  mockList: vi.fn(),
  mockFetch: vi.fn(),
}));

vi.mock('@vercel/blob', () => ({ list: mockList }));

import {
  identityProblem,
  pathnameForVersion,
  readBlob,
  VERSION_PATTERN,
} from './takeit-bundles.mjs';

const PATH = 'takeit/lottery_classifier_v1.json';
const TOKEN = 'made-up-token';

describe('pathnameForVersion', () => {
  it.each([
    ['lottery', 'v1', 'takeit/lottery_classifier_v1.json'],
    [
      'silentboom',
      'v2026-12-31T224501Z',
      'takeit/silentboom_classifier_v2026-12-31T224501Z.json',
    ],
  ])('%s %s lives at %s', (alertType, version, path) => {
    expect(pathnameForVersion(alertType, version)).toBe(path);
  });
});

describe('VERSION_PATTERN', () => {
  it.each(['v2026-05-16', 'v2026-12-31T224501Z', 'v1_2.3', 'a'.repeat(64)])(
    'accepts %s',
    (version) => {
      expect(VERSION_PATTERN.test(version)).toBe(true);
    },
  );

  it.each(['', 'a'.repeat(65), 'v 1', 'v1/x', 'v1\n', 'v2026-12-31T22:45:01Z'])(
    'refuses %j',
    (version) => {
      expect(VERSION_PATTERN.test(version)).toBe(false);
    },
  );
});

describe('identityProblem', () => {
  const doc = { alert_type: 'lottery', version: 'v1' };

  it('accepts the model that was asked for, with or without its path', () => {
    expect(identityProblem(doc, 'lottery')).toBeNull();
    expect(identityProblem(doc, 'lottery', PATH)).toBeNull();
  });

  it.each([
    ['another alert type', { ...doc, alert_type: 'silentboom' }],
    ['no alert type', { version: 'v1' }],
    ['a document that is null', null],
    ['a document that is a string', 'lottery'],
  ])('refuses %s, naming alert_type', (_label, wrong) => {
    expect(identityProblem(wrong, 'lottery')).toMatch(/alert_type/);
  });

  it.each([
    ['no version', { alert_type: 'lottery' }],
    ['a version that is a number', { alert_type: 'lottery', version: 1 }],
    [
      'a version outside the pattern',
      { alert_type: 'lottery', version: 'v 1' },
    ],
  ])('refuses %s, naming version', (_label, wrong) => {
    expect(identityProblem(wrong, 'lottery')).toMatch(/version/);
  });

  it('refuses a file whose version gives another path', () => {
    expect(
      identityProblem(doc, 'lottery', 'takeit/lottery_classifier_v2.json'),
    ).toContain(PATH);
  });
});

describe('readBlob', () => {
  const listed = (...pathnames) => ({
    blobs: pathnames.map((pathname) => ({
      pathname,
      downloadUrl: `https://blob.test/${pathname}`,
    })),
  });

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('fetch', mockFetch);
    mockList.mockResolvedValue(listed(PATH));
    mockFetch.mockResolvedValue(new Response('{"a":1}'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the bytes of the file at the path, read with the token', async () => {
    const bytes = await readBlob(PATH, TOKEN);

    expect(bytes.toString('utf8')).toBe('{"a":1}');
    expect(mockList).toHaveBeenCalledWith({ prefix: PATH, token: TOKEN });
    expect(mockFetch).toHaveBeenCalledWith(`https://blob.test/${PATH}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
  });

  it('returns null for a path with no file, a longer name aside', async () => {
    mockList.mockResolvedValue(listed(`${PATH}.bak`));

    await expect(readBlob(PATH, TOKEN)).resolves.toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('throws when the download is refused, never reading it as absent', async () => {
    mockFetch.mockResolvedValue(new Response('no', { status: 503 }));

    await expect(readBlob(PATH, TOKEN)).rejects.toThrow(
      `could not download ${PATH}: 503`,
    );
  });

  it('throws when the list request fails', async () => {
    mockList.mockRejectedValue(new Error('blob is down'));

    await expect(readBlob(PATH, TOKEN)).rejects.toThrow('blob is down');
  });
});
