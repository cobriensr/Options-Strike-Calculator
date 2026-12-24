/* global describe, it, expect */
import { e } from '../src/e.mjs';

describe('e', () => {
  it('takes one off', () => {
    expect(e(2)).toBe(1);
  });
});
