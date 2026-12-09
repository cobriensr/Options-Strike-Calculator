import { describe, it, expect, afterEach, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, type ReactNode } from 'react';
import { useFocusTrap } from '../useFocusTrap';

function TrappedDialog({
  active = true,
  extra,
}: {
  active?: boolean;
  /** Rendered after the last button, to place a hidden or skipped element. */
  extra?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, active);
  return (
    <div ref={ref} role="dialog" aria-modal="true">
      <button type="button">first</button>
      <button type="button">middle</button>
      <button type="button">last</button>
      {extra}
    </div>
  );
}

/** A dialog with nothing focusable inside. */
function EmptyDialog() {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, true);
  return (
    <div ref={ref} role="dialog" aria-modal="true">
      <p>nothing to focus</p>
    </div>
  );
}

/** The hook gets a ref that no element ever receives. */
function UnattachedDialog() {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, true);
  return (
    <div role="dialog" aria-modal="true">
      <p>nothing to focus</p>
    </div>
  );
}

/** Fire a Tab keydown on the dialog. False means the trap called preventDefault. */
function pressTab(shiftKey = false): boolean {
  return fireEvent.keyDown(screen.getByRole('dialog'), {
    key: 'Tab',
    shiftKey,
  });
}

describe('useFocusTrap', () => {
  it('Tab from the last focusable element wraps to the first', async () => {
    const user = userEvent.setup();
    render(<TrappedDialog />);
    const first = screen.getByRole('button', { name: 'first' });
    const last = screen.getByRole('button', { name: 'last' });

    last.focus();
    expect(last).toHaveFocus();
    await user.tab();
    expect(first).toHaveFocus();
  });

  it('Shift+Tab from the first focusable element wraps to the last', async () => {
    const user = userEvent.setup();
    render(<TrappedDialog />);
    const first = screen.getByRole('button', { name: 'first' });
    const last = screen.getByRole('button', { name: 'last' });

    first.focus();
    expect(first).toHaveFocus();
    await user.tab({ shift: true });
    expect(last).toHaveFocus();
  });

  it('does not trap when inactive', async () => {
    const user = userEvent.setup();
    render(
      <>
        <TrappedDialog active={false} />
        <button type="button">outside</button>
      </>,
    );
    const last = screen.getByRole('button', { name: 'last' });
    last.focus();
    await user.tab();
    // With the trap off, focus moves to the next document element, not back
    // to the dialog's first button.
    expect(screen.getByRole('button', { name: 'outside' })).toHaveFocus();
  });
});

describe('useFocusTrap: which elements count as focusable', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('skips a hidden element at the end of the dialog', () => {
    render(
      <TrappedDialog
        extra={
          <button type="button" hidden>
            hidden
          </button>
        }
      />,
    );
    const first = screen.getByRole('button', { name: 'first' });
    screen.getByRole('button', { name: 'last' }).focus();

    expect(pressTab()).toBe(false);
    expect(first).toHaveFocus();
  });

  it('skips an aria-hidden element at the end of the dialog', () => {
    render(
      <TrappedDialog
        extra={
          <button type="button" aria-hidden="true">
            decoy
          </button>
        }
      />,
    );
    const first = screen.getByRole('button', { name: 'first' });
    screen.getByRole('button', { name: 'last' }).focus();

    expect(pressTab()).toBe(false);
    expect(first).toHaveFocus();
  });

  it('skips a tabindex="-1" element at the end of the dialog', () => {
    render(
      <TrappedDialog extra={<div tabIndex={-1}>programmatic only</div>} />,
    );
    const first = screen.getByRole('button', { name: 'first' });
    screen.getByRole('button', { name: 'last' }).focus();

    expect(pressTab()).toBe(false);
    expect(first).toHaveFocus();
  });

  it('treats every element as visible when getComputedStyle is unavailable', () => {
    render(<TrappedDialog />);
    const first = screen.getByRole('button', { name: 'first' });
    screen.getByRole('button', { name: 'last' }).focus();
    // Query before the stub: Testing Library's role queries read
    // getComputedStyle themselves.
    const dialog = screen.getByRole('dialog');
    const view = document.defaultView!;
    const original = view.getComputedStyle;
    Object.defineProperty(view, 'getComputedStyle', {
      value: undefined,
      configurable: true,
      writable: true,
    });

    try {
      // It still wraps and does not throw.
      expect(fireEvent.keyDown(dialog, { key: 'Tab' })).toBe(false);
      expect(first).toHaveFocus();
    } finally {
      Object.defineProperty(view, 'getComputedStyle', {
        value: original,
        configurable: true,
        writable: true,
      });
    }
  });
});

describe('useFocusTrap: edge cases of the Tab cycle', () => {
  it('keeps focus in a dialog that has nothing focusable', () => {
    render(<EmptyDialog />);

    expect(pressTab()).toBe(false);
    expect(pressTab(true)).toBe(false);
  });

  it('adds no trap when the ref holds no element', () => {
    render(<UnattachedDialog />);

    // No listener: the keydown goes through untouched.
    expect(pressTab()).toBe(true);
  });

  it('removes the keydown listener on unmount', () => {
    const { unmount } = render(<EmptyDialog />);
    const dialog = screen.getByRole('dialog');
    const removeSpy = vi.spyOn(dialog, 'removeEventListener');

    unmount();

    expect(removeSpy).toHaveBeenCalledWith('keydown', expect.any(Function));
    removeSpy.mockRestore();
  });

  it('leaves Shift+Tab from a middle element to the browser', async () => {
    const user = userEvent.setup();
    render(<TrappedDialog />);
    const first = screen.getByRole('button', { name: 'first' });
    screen.getByRole('button', { name: 'middle' }).focus();

    expect(pressTab(true)).toBe(true);
    await user.tab({ shift: true });
    expect(first).toHaveFocus();
  });

  it('leaves Tab from a middle element to the browser', async () => {
    const user = userEvent.setup();
    render(<TrappedDialog />);
    const last = screen.getByRole('button', { name: 'last' });
    screen.getByRole('button', { name: 'middle' }).focus();

    expect(pressTab()).toBe(true);
    await user.tab();
    expect(last).toHaveFocus();
  });

  it('pulls Shift+Tab from outside the dialog to its last element', () => {
    render(
      <>
        <button type="button">outside</button>
        <TrappedDialog />
      </>,
    );
    const last = screen.getByRole('button', { name: 'last' });
    screen.getByRole('button', { name: 'outside' }).focus();

    expect(pressTab(true)).toBe(false);
    expect(last).toHaveFocus();
  });

  it('pulls Tab from outside the dialog to its first element', () => {
    render(
      <>
        <button type="button">outside</button>
        <TrappedDialog />
      </>,
    );
    const first = screen.getByRole('button', { name: 'first' });
    screen.getByRole('button', { name: 'outside' }).focus();

    expect(pressTab()).toBe(false);
    expect(first).toHaveFocus();
  });
});
