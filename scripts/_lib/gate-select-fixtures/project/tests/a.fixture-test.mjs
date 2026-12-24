/* global describe, it, expect */
import { a } from '../src/a.mjs';

describe('a', () => {
  it('adds one to the doubled value', () => {
    expect(a(2)).toBe(5);
  });
});
