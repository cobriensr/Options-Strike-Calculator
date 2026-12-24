/* global describe, it, expect */
import { d } from '../src/d.mjs';

describe('d', () => {
  it('adds four to the doubled value', () => {
    expect(d(2)).toBe(8);
  });
});
