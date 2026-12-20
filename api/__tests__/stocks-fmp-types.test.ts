// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  FmpError,
  FmpHttpError,
  FmpPayloadError,
  FmpUnreachableError,
} from '../_lib/stocks/fmp-types.js';

describe('FMP error classes', () => {
  it('FmpHttpError carries the status and the endpoint, and no body', () => {
    const err = new FmpHttpError(429, 'quote');
    expect(err).toBeInstanceOf(FmpError);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('FMP 429 quote');
    expect(err.status).toBe(429);
    expect(err.endpoint).toBe('quote');
    expect(err.name).toBe('FmpHttpError');
  });

  it('FmpUnreachableError carries the reason', () => {
    const timeout = new FmpUnreachableError('timeout', 'profile');
    const network = new FmpUnreachableError('network', 'profile');
    expect(timeout).toBeInstanceOf(FmpError);
    expect(timeout.message).toBe('FMP timeout profile');
    expect(timeout.reason).toBe('timeout');
    expect(network.message).toBe('FMP network profile');
    expect(network.reason).toBe('network');
  });

  it('FmpPayloadError lists every issue and shows three in the message', () => {
    const issues = ['a: bad', 'b: bad', 'c: bad', 'd: bad'];
    const err = new FmpPayloadError('earnings', issues);
    expect(err).toBeInstanceOf(FmpError);
    expect(err.issues).toEqual(issues);
    expect(err.message).toBe(
      'FMP bad payload earnings: a: bad; b: bad; c: bad (+1 more)',
    );
  });

  it('FmpPayloadError with three issues or fewer has no "more" suffix', () => {
    const err = new FmpPayloadError('earnings', ['a: bad']);
    expect(err.message).toBe('FMP bad payload earnings: a: bad');
  });

  it('FmpError alone names its endpoint', () => {
    const err = new FmpError('FMP endpoint banned: quote', 'quote');
    expect(err.endpoint).toBe('quote');
    expect(err.name).toBe('FmpError');
  });
});
