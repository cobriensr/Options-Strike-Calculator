/* global describe, it, expect */
import { b } from '../src/b.mjs';

describe('b', () => {
  it('adds two to the doubled value', () => {
    expect(b(2)).toBe(6);
  });
});
