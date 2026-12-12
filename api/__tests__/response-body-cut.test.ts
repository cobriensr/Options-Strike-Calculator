// @vitest-environment node

import { describe, it, expect } from 'vitest';

import {
  isBodyCutOff,
  ResponseBodyCutError,
} from '../_lib/response-body-cut.js';

describe('isBodyCutOff', () => {
  it.each([
    {
      name: 'a TypeError whose message is exactly "terminated"',
      err: new TypeError('terminated'),
      expected: true,
    },
    {
      name: 'a TypeError with another message',
      err: new TypeError('x'),
      expected: false,
    },
    {
      name: 'an Error (not a TypeError) with the message "terminated"',
      err: new Error('terminated'),
      expected: false,
    },
    {
      name: 'the TimeoutError DOMException from AbortSignal.timeout',
      err: new DOMException('signal timed out', 'TimeoutError'),
      expected: false,
    },
    {
      name: 'a SyntaxError from malformed JSON',
      err: new SyntaxError('Unexpected token < in JSON at position 0'),
      expected: false,
    },
    {
      name: 'a non-Error value, the bare string "terminated"',
      err: 'terminated',
      expected: false,
    },
  ])('$name -> $expected', ({ err, expected }) => {
    expect(isBodyCutOff(err)).toBe(expected);
  });
});

describe('ResponseBodyCutError', () => {
  class TestBodyCutError extends ResponseBodyCutError {}

  it('keeps the original TypeError as its cause and leaves name as Error', () => {
    const cause = new TypeError('terminated');
    const err = new TestBodyCutError('body read failed: terminated', cause);

    expect(err).toBeInstanceOf(ResponseBodyCutError);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('body read failed: terminated');
    expect(err.cause).toBe(cause);
    expect(err.name).toBe('Error');
  });
});
