// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';

// The jsdom twin of setup-environment.node.test.ts: where there is a DOM,
// src/__tests__/setup.ts loads jest-dom's matchers.
describe('src/__tests__/setup.ts in the jsdom environment', () => {
  it('has a DOM', () => {
    expect(typeof window).toBe('object');
    expect(typeof document).toBe('object');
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
