// @vitest-environment node
import { describe, it, expect } from 'vitest';

// src/__tests__/setup.ts loads the DOM tooling (jest-dom's matchers and
// Testing Library's cleanup) only where there is a DOM, so a node-environment
// file doesn't pay for them. Its jsdom twin is setup-environment.jsdom.test.ts.
const matcher = (name: string) => () =>
  (expect(1) as unknown as Record<string, unknown>)[name];

describe('src/__tests__/setup.ts in the node environment', () => {
  it('runs with no DOM', () => {
    expect(typeof window).toBe('undefined');
    expect(typeof document).toBe('undefined');
  });

  it('leaves the jest-dom matchers off expect', () => {
    // Vitest's own matchers read back as functions, so a throw below means the
    // name is not there. An unknown name throws "Invalid Chai property".
    expect(matcher('toBe')()).toBeTypeOf('function');
    for (const name of [
      'toBeInTheDocument',
      'toHaveTextContent',
      'toBeVisible',
    ]) {
      expect(matcher(name), name).toThrow(`Invalid Chai property: ${name}`);
    }
  });
});
