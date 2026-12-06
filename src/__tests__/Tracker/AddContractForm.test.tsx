import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  render,
  screen,
  fireEvent,
  waitFor,
} from '@testing-library/react';
import { AddContractForm } from '../../components/Tracker/AddContractForm';

interface StructuredValues {
  ticker: string;
  expiry: string;
  strike: string;
  entry: string;
  quantity: string;
}

/**
 * Fill the structured form with a valid contract, overriding any field.
 * Validation order in the component is ticker, expiry, strike, entry price,
 * quantity, so a case under test overrides one field and leaves the earlier
 * ones valid.
 */
function fillStructured(over: Partial<StructuredValues> = {}) {
  const v: StructuredValues = {
    ticker: 'NVDA',
    expiry: '2026-05-22',
    strike: '225',
    entry: '4.3',
    quantity: '5',
    ...over,
  };
  fireEvent.change(screen.getByLabelText(/Ticker/i), {
    target: { value: v.ticker },
  });
  fireEvent.change(screen.getByLabelText(/Expiry/i), {
    target: { value: v.expiry },
  });
  fireEvent.change(screen.getByLabelText(/Strike/i), {
    target: { value: v.strike },
  });
  fireEvent.change(screen.getByLabelText(/Entry price/i), {
    target: { value: v.entry },
  });
  fireEvent.change(screen.getByLabelText(/Quantity/i), {
    target: { value: v.quantity },
  });
}

/** Submit the structured form past the native required/min constraints. */
function submitStructured() {
  fireEvent.submit(screen.getByLabelText(/Ticker/i).closest('form')!);
}

/** Submit the free-text form past the native required constraint. */
function submitFreeText() {
  fireEvent.submit(screen.getByLabelText(/Free-text input/i).closest('form')!);
}

describe('AddContractForm', () => {
  function setup(onCreate = vi.fn().mockResolvedValue(undefined)) {
    const onClose = vi.fn();
    const utils = render(
      <AddContractForm open={true} onClose={onClose} onCreate={onCreate} />,
    );
    return { ...utils, onCreate, onClose };
  }

  it('renders modal with both tabs', () => {
    setup();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(
      screen.getByRole('tab', { name: /Structured/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Free-text/i })).toBeInTheDocument();
  });

  it('returns null when closed', () => {
    const onCreate = vi.fn();
    const onClose = vi.fn();
    const { container } = render(
      <AddContractForm open={false} onClose={onClose} onCreate={onCreate} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('submits structured form with the expected payload', async () => {
    const { onCreate, onClose } = setup();
    fireEvent.change(screen.getByLabelText(/Ticker/i), {
      target: { value: 'NVDA' },
    });
    fireEvent.change(screen.getByLabelText(/Expiry/i), {
      target: { value: '2026-05-22' },
    });
    fireEvent.change(screen.getByLabelText(/Strike/i), {
      target: { value: '225' },
    });
    fireEvent.change(screen.getByLabelText(/Entry price/i), {
      target: { value: '4.3' },
    });
    fireEvent.change(screen.getByLabelText(/Quantity/i), {
      target: { value: '5' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate.mock.calls[0]?.[0]).toMatchObject({
      ticker: 'NVDA',
      expiry: '2026-05-22',
      strike: 225,
      side: 'C',
      direction: 'long',
      entry_price: 4.3,
      quantity: 5,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows validation error when strike is missing', async () => {
    const { onCreate } = setup();
    fireEvent.change(screen.getByLabelText(/Ticker/i), {
      target: { value: 'NVDA' },
    });
    fireEvent.change(screen.getByLabelText(/Expiry/i), {
      target: { value: '2026-05-22' },
    });
    fireEvent.change(screen.getByLabelText(/Entry price/i), {
      target: { value: '4.3' },
    });
    // Strike left blank; browser-level required validation suppresses
    // submit on native, but our parser also catches it. Force the
    // submit by bypassing the form (call the Save button which fires
    // FormEvent → preventDefault → our validator runs).
    fireEvent.submit(screen.getByLabelText(/Ticker/i).closest('form')!);
    await waitFor(() =>
      expect(
        screen.queryByText(/Strike must be a positive number/i),
      ).toBeInTheDocument(),
    );
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('pasting a UW URL into the OCC field auto-fills ticker/expiry/strike/side', async () => {
    setup();
    const pasteField = screen.getByLabelText(
      /Paste OCC symbol or Unusual Whales/,
    );
    fireEvent.change(pasteField, {
      target: {
        value: 'https://unusualwhales.com/option-chain/TSLA261016C00800000',
      },
    });
    // Confirmation chip surfaces the resolved fields
    await waitFor(() => {
      expect(screen.getByText(/Parsed: TSLA 2026-10-16/)).toBeInTheDocument();
    });
    // Structured fields are populated
    expect(screen.getByLabelText(/Ticker/i)).toHaveValue('TSLA');
    expect(screen.getByLabelText(/Expiry/i)).toHaveValue('2026-10-16');
    expect(screen.getByLabelText(/Strike/i)).toHaveValue(800);
  });

  it('pasting a bare OCC body also auto-fills the structured fields', async () => {
    setup();
    const pasteField = screen.getByLabelText(
      /Paste OCC symbol or Unusual Whales/,
    );
    fireEvent.change(pasteField, {
      target: { value: 'NVDA  260522P00225000' },
    });
    await waitFor(() => {
      expect(screen.getByText(/Parsed: NVDA 2026-05-22/)).toBeInTheDocument();
    });
    expect(screen.getByLabelText(/Ticker/i)).toHaveValue('NVDA');
  });

  it('pasting a UW flow URL with chain=<OCC> auto-fills all four fields', async () => {
    setup();
    const pasteField = screen.getByLabelText(
      /Paste OCC symbol or Unusual Whales/,
    );
    fireEvent.change(pasteField, {
      target: {
        value:
          'https://unusualwhales.com/flow/option_chains?chain=NFLX260522P00091000',
      },
    });
    await waitFor(() => {
      expect(screen.getByText(/Parsed: NFLX 2026-05-22/)).toBeInTheDocument();
    });
    expect(screen.getByLabelText(/Ticker/i)).toHaveValue('NFLX');
    expect(screen.getByLabelText(/Expiry/i)).toHaveValue('2026-05-22');
    expect(screen.getByLabelText(/Strike/i)).toHaveValue(91);
  });

  it('pasting a UW flow URL with ticker-only chain prefills just the Ticker field', async () => {
    setup();
    const pasteField = screen.getByLabelText(
      /Paste OCC symbol or Unusual Whales/,
    );
    fireEvent.change(pasteField, {
      target: {
        value: 'https://unusualwhales.com/flow/option_chains?chain=NFLX',
      },
    });
    await waitFor(() => {
      expect(screen.getByText(/NFLX detected/)).toBeInTheDocument();
    });
    expect(screen.getByLabelText(/Ticker/i)).toHaveValue('NFLX');
    // Other fields stay empty — user still has to fill them in.
    expect(screen.getByLabelText(/Expiry/i)).toHaveValue('');
    expect(screen.getByLabelText(/Strike/i)).toHaveValue(null);
  });

  it('paste field shows hint when input is non-empty but unparseable, leaves form alone', () => {
    setup();
    const pasteField = screen.getByLabelText(
      /Paste OCC symbol or Unusual Whales/,
    );
    fireEvent.change(pasteField, { target: { value: 'not an occ body' } });
    expect(
      screen.getByText(/Doesn't look like an OCC body/),
    ).toBeInTheDocument();
    // Structured ticker stays empty
    expect(screen.getByLabelText(/Ticker/i)).toHaveValue('');
  });

  it('paste auto-fill preserves user-typed entry price + quantity', async () => {
    setup();
    fireEvent.change(screen.getByLabelText(/Entry price/i), {
      target: { value: '12.50' },
    });
    fireEvent.change(screen.getByLabelText(/Quantity/i), {
      target: { value: '3' },
    });
    fireEvent.change(
      screen.getByLabelText(/Paste OCC symbol or Unusual Whales/),
      { target: { value: 'TSLA261016C00800000' } },
    );
    await waitFor(() => {
      expect(screen.getByText(/Parsed: TSLA/)).toBeInTheDocument();
    });
    // Entry + qty intact
    expect(screen.getByLabelText(/Entry price/i)).toHaveValue(12.5);
    expect(screen.getByLabelText(/Quantity/i)).toHaveValue(3);
  });

  it('switches to free-text tab and submits free-text payload', async () => {
    const { onCreate, onClose } = setup();
    fireEvent.click(screen.getByRole('tab', { name: /Free-text/i }));
    fireEvent.change(screen.getByLabelText(/Free-text input/i), {
      target: { value: 'NVDA 225P 05/22/26 @ 4.30 x 5 long' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate.mock.calls[0]?.[0]).toEqual({
      input: 'NVDA 225P 05/22/26 @ 4.30 x 5 long',
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows server error and keeps modal open when onCreate throws', async () => {
    const onCreate = vi.fn().mockRejectedValue(new Error('Conflict 409'));
    const onClose = vi.fn();
    render(
      <AddContractForm open={true} onClose={onClose} onCreate={onCreate} />,
    );
    fireEvent.click(screen.getByRole('tab', { name: /Free-text/i }));
    fireEvent.change(screen.getByLabelText(/Free-text input/i), {
      target: { value: 'NVDA 225P 05/22/26 @ 4.30 x 5 long' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.queryByRole('alert')).toHaveTextContent('Conflict 409'),
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  describe('Escape key', () => {
    it('closes on Escape and ignores other keys', () => {
      const { onClose } = setup();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(document, { key: 'Enter' });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('does not listen for Escape while closed', () => {
      const onClose = vi.fn();
      render(
        <AddContractForm open={false} onClose={onClose} onCreate={vi.fn()} />,
      );
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  describe('backdrop', () => {
    it('closes when the backdrop itself is clicked', () => {
      const { onClose } = setup();
      fireEvent.click(screen.getByRole('dialog').parentElement!);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('stays open when a click lands inside the dialog', () => {
      const { onClose } = setup();
      fireEvent.click(screen.getByText('Add Contract'));
      fireEvent.click(screen.getByRole('dialog'));
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  describe('structured validation', () => {
    it('requires a ticker on an untouched form', () => {
      const { onCreate, onClose } = setup();
      submitStructured();
      expect(screen.getByRole('alert')).toHaveTextContent('Ticker is required');
      expect(onCreate).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });

    it.each([
      ['an empty ticker', { ticker: '' }, 'Ticker is required'],
      ['a whitespace-only ticker', { ticker: '   ' }, 'Ticker is required'],
      ['an empty expiry', { expiry: '' }, 'Expiry is required'],
      [
        'a zero entry price',
        { entry: '0' },
        'Entry price must be a positive number',
      ],
      [
        'a negative entry price',
        { entry: '-1' },
        'Entry price must be a positive number',
      ],
      [
        'an empty entry price',
        { entry: '' },
        'Entry price must be a positive number',
      ],
      [
        'a zero quantity',
        { quantity: '0' },
        'Quantity must be a positive integer',
      ],
      [
        'a negative quantity',
        { quantity: '-2' },
        'Quantity must be a positive integer',
      ],
      [
        'an empty quantity',
        { quantity: '' },
        'Quantity must be a positive integer',
      ],
      // B12: parseInt used to accept 2.7 as 2, silently.
      [
        'a fractional quantity',
        { quantity: '2.7' },
        'Quantity must be a positive integer',
      ],
    ] satisfies [string, Partial<StructuredValues>, string][])(
      'rejects %s and sends nothing',
      (_name, over, message) => {
        const { onCreate, onClose } = setup();
        fillStructured(over);
        submitStructured();
        expect(screen.getByRole('alert')).toHaveTextContent(message);
        expect(onCreate).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
      },
    );

    it('accepts a whole-number quantity', async () => {
      const { onCreate, onClose } = setup();
      fillStructured({ quantity: '2' });
      submitStructured();
      await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
      expect(onCreate.mock.calls[0]?.[0]).toMatchObject({ quantity: 2 });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('reads exponent notation as the number it spells: 1e1 sends 10', async () => {
      // A number input keeps '1e1' as typed (a valid floating-point number),
      // so the handler really receives it. parseInt would have sent 1.
      const { onCreate } = setup();
      fillStructured({ quantity: '1e1' });
      expect(
        (screen.getByLabelText(/Quantity/i) as HTMLInputElement).value,
      ).toBe('1e1');
      submitStructured();
      await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
      expect(onCreate.mock.calls[0]?.[0]).toMatchObject({ quantity: 10 });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  describe('structured payload', () => {
    it('sends side P and direction short when those radios are picked', async () => {
      const { onCreate } = setup();
      fillStructured();
      fireEvent.click(screen.getByRole('radio', { name: 'Put' }));
      fireEvent.click(screen.getByRole('radio', { name: 'short' }));
      expect(screen.getByRole('radio', { name: 'Put' })).toBeChecked();
      expect(screen.getByRole('radio', { name: 'Call' })).not.toBeChecked();
      expect(screen.getByRole('radio', { name: 'short' })).toBeChecked();
      expect(screen.getByRole('radio', { name: 'long' })).not.toBeChecked();
      submitStructured();
      await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
      expect(onCreate.mock.calls[0]?.[0]).toEqual({
        ticker: 'NVDA',
        expiry: '2026-05-22',
        strike: 225,
        side: 'P',
        direction: 'short',
        entry_price: 4.3,
        quantity: 5,
      });
    });

    it('includes trimmed notes in the payload', async () => {
      const { onCreate } = setup();
      fillStructured();
      fireEvent.change(screen.getByLabelText(/Notes/i), {
        target: { value: '  rolling from May  ' },
      });
      expect(screen.getByLabelText(/Notes/i)).toHaveValue(
        '  rolling from May  ',
      );
      submitStructured();
      await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
      expect(onCreate.mock.calls[0]?.[0]).toMatchObject({
        notes: 'rolling from May',
      });
    });

    it('omits whitespace-only notes from the payload', async () => {
      const { onCreate } = setup();
      fillStructured();
      fireEvent.change(screen.getByLabelText(/Notes/i), {
        target: { value: '   ' },
      });
      submitStructured();
      await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
      expect(onCreate.mock.calls[0]?.[0]).not.toHaveProperty('notes');
    });

    it('shows the server error, keeps the modal open and re-enables Save when a structured save rejects', async () => {
      const onCreate = vi.fn().mockRejectedValue(new Error('Conflict 409'));
      const { onClose } = setup(onCreate);
      fillStructured();
      submitStructured();
      await waitFor(() =>
        expect(screen.getByRole('alert')).toHaveTextContent('Conflict 409'),
      );
      expect(onCreate).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();
      // The finally block ran: the button is back to "Save", not "Saving…".
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled(),
      );
    });
  });

  describe('free-text validation', () => {
    it.each([
      ['empty', ''],
      ['whitespace-only', '   '],
    ])('rejects %s input and sends nothing', (_name, value) => {
      const { onCreate, onClose } = setup();
      fireEvent.click(screen.getByRole('tab', { name: /Free-text/i }));
      fireEvent.change(screen.getByLabelText(/Free-text input/i), {
        target: { value },
      });
      submitFreeText();
      expect(screen.getByRole('alert')).toHaveTextContent('Input is required');
      expect(onCreate).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  describe('tabs', () => {
    it('returns to the structured form when the Structured tab is clicked again', () => {
      setup();
      fireEvent.click(screen.getByRole('tab', { name: /Free-text/i }));
      expect(screen.getByRole('tab', { name: /Free-text/i })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      expect(screen.getByLabelText(/Free-text input/i)).toBeInTheDocument();
      // (The free-text hint also says "TICKER", so probe the paste field.)
      expect(
        screen.queryByLabelText(/Paste OCC symbol or Unusual Whales/),
      ).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('tab', { name: /Structured/i }));
      expect(screen.getByRole('tab', { name: /Structured/i })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      expect(screen.getByRole('tab', { name: /Free-text/i })).toHaveAttribute(
        'aria-selected',
        'false',
      );
      expect(screen.getByLabelText(/Ticker/i)).toBeInTheDocument();
      expect(
        screen.queryByLabelText(/Free-text input/i),
      ).not.toBeInTheDocument();
    });

    it('clears a structured validation error when switching to Free-text (B13)', () => {
      setup();
      submitStructured();
      expect(screen.getByRole('alert')).toHaveTextContent('Ticker is required');

      fireEvent.click(screen.getByRole('tab', { name: /Free-text/i }));

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.queryByText('Ticker is required')).not.toBeInTheDocument();
    });

    it('clears a free-text validation error when switching back to Structured (B13)', () => {
      setup();
      fireEvent.click(screen.getByRole('tab', { name: /Free-text/i }));
      submitFreeText();
      expect(screen.getByRole('alert')).toHaveTextContent('Input is required');

      fireEvent.click(screen.getByRole('tab', { name: /Structured/i }));

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.queryByText('Input is required')).not.toBeInTheDocument();
    });
  });

  describe('autofocus on open', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('focuses Ticker once the open timer fires when nothing else has focus', () => {
      setup();
      expect(screen.getByLabelText(/Ticker/i)).not.toHaveFocus();
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(screen.getByLabelText(/Ticker/i)).toHaveFocus();
    });

    it('leaves focus alone when the user is already inside the dialog', () => {
      // A fast typist (or Playwright's fill(), which is focus-then-insert)
      // can reach Strike before the timer fires. Pulling focus back to
      // Ticker would send the next keystrokes to the wrong field.
      setup();
      const strike = screen.getByLabelText(/Strike/i);
      strike.focus();
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(strike).toHaveFocus();
      expect(screen.getByLabelText(/Ticker/i)).not.toHaveFocus();
    });
  });
});
