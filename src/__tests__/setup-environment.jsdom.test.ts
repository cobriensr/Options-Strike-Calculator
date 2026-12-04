// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';

// Read while this file loads, before any test runs: setup.ts awaits the
// jest-dom import at its top level so the matchers are on `expect` before the
// first line of a test file runs, and a read inside an `it` can't show that.
// If a matcher were loaded later (in a hook, say), Chai would throw `Invalid
// Chai property` on this read and the file would fail to load.
const matcherAtLoad = typeof (expect(1) as unknown as Record<string, unknown>)
  .toBeInTheDocument;

// The jsdom twin of setup-environment.node.test.ts: where there is a DOM,
// src/__tests__/setup.ts loads jest-dom's matchers.
describe('src/__tests__/setup.ts in the jsdom environment', () => {
  it('has a DOM', () => {
    expect(typeof window).toBe('object');
    expect(typeof document).toBe('object');
  });

  it('has the jest-dom matchers on expect before the test file runs', () => {
    expect(matcherAtLoad).toBe('function');
  });

  it('puts the jest-dom matchers on expect', () => {
    const assertion = expect(1) as unknown as Record<string, unknown>;
    expect(typeof assertion.toBeInTheDocument).toBe('function');
    expect(typeof assertion.toHaveTextContent).toBe('function');
    expect(typeof assertion.toBeVisible).toBe('function');
  });

  it('runs a jest-dom matcher on a real element, passing and failing', () => {
    const el = document.createElement('p');
    el.textContent = 'hello';
    document.body.append(el);
    expect(el).toBeInTheDocument();
    expect(el).toHaveTextContent('hello');
    el.remove();
    expect(el).not.toBeInTheDocument();
    expect(() => expect(el).toBeInTheDocument()).toThrow();
  });
});
