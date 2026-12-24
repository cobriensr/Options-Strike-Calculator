/* global describe, it, expect */
import { a } from '../src/a.mjs';

describe('scripts a', () => {
  it('reads src/a.mjs', () => {
    expect(a(2)).toBe(5);
  });
});
