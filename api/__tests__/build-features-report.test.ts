// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Only captureException is spied on; the rest of the Sentry surface stays real.
const mockCaptureException = vi.hoisted(() => vi.fn());
vi.mock('../_lib/sentry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/sentry.js')>();
  return {
    ...actual,
    Sentry: { ...actual.Sentry, captureException: mockCaptureException },
  };
});

import { reportFailedMorningRead } from '../_lib/build-features-report.js';
import logger from '../_lib/logger.js';

describe('reportFailedMorningRead', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('sends the error to Sentry with the group as its tag and its fingerprint', () => {
    const failure = new Error('flow_ratio_monitor read failed');

    reportFailedMorningRead(
      'pcr',
      failure,
      '2026-03-24',
      'the pcr read failed',
    );

    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(failure, {
      tags: { feature_group: 'pcr' },
      fingerprint: ['build-features-10ct-read', 'pcr'],
    });
  });

  it('gives each group its own fingerprint, one issue per group', () => {
    reportFailedMorningRead('strike', new Error('a'), '2026-03-24', 'x');
    reportFailedMorningRead('strike', new Error('b'), '2026-03-25', 'x');
    reportFailedMorningRead('realized_vol', new Error('c'), '2026-03-24', 'x');

    const fingerprints = mockCaptureException.mock.calls.map(
      (call) => (call[1] as { fingerprint: string[] }).fingerprint,
    );
    expect(fingerprints).toEqual([
      ['build-features-10ct-read', 'strike'],
      ['build-features-10ct-read', 'strike'],
      ['build-features-10ct-read', 'realized_vol'],
    ]);
  });

  it('logs a warning with the error, the date and the message', () => {
    const failure = new Error('outcomes read failed');

    reportFailedMorningRead(
      'realized_vol',
      failure,
      '2026-03-24',
      'build-features: settlements read failed',
    );

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      { err: failure, date: '2026-03-24' },
      'build-features: settlements read failed',
    );
  });

  it('reports a thrown value that is not an Error as it came', () => {
    reportFailedMorningRead('pcr', 'connection reset', '2026-03-24', 'x');

    expect(mockCaptureException).toHaveBeenCalledWith(
      'connection reset',
      expect.objectContaining({
        fingerprint: ['build-features-10ct-read', 'pcr'],
      }),
    );
  });
});
