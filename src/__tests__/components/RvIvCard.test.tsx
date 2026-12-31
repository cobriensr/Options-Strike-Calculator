import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import RvIvCard from '../../components/RvIvCard';

describe('RvIvCard', () => {
  it('renders the ratio value', () => {
    render(
      <RvIvCard ratio={0.72} label="IV Rich" rvAnnualized={0.14} iv={0.19} />,
    );
    expect(screen.getByText('0.72x')).toBeInTheDocument();
  });

  it('renders IV Rich label and advice', () => {
    render(
      <RvIvCard ratio={0.72} label="IV Rich" rvAnnualized={0.14} iv={0.19} />,
    );
    expect(screen.getByText('IV Rich')).toBeInTheDocument();
    expect(
      screen.getByText(
        "IV exceeds yesterday's realized vol — premium selling is favorable. You are being paid more than the market delivered yesterday.",
      ),
    ).toBeInTheDocument();
  });

  it('renders IV Cheap label and advice', () => {
    render(
      <RvIvCard ratio={1.35} label="IV Cheap" rvAnnualized={0.27} iv={0.2} />,
    );
    expect(screen.getByText('IV Cheap')).toBeInTheDocument();
    expect(
      screen.getByText(/Widen strikes or reduce size/),
    ).toBeInTheDocument();
  });

  it('renders Fair Value label and advice', () => {
    render(
      <RvIvCard ratio={0.95} label="Fair Value" rvAnnualized={0.19} iv={0.2} />,
    );
    expect(screen.getByText('Fair Value')).toBeInTheDocument();
    expect(screen.getByText(/roughly aligned/)).toBeInTheDocument();
  });

  it('displays RV and IV percentages', () => {
    render(
      <RvIvCard ratio={0.72} label="IV Rich" rvAnnualized={0.14} iv={0.19} />,
    );
    expect(screen.getByText('RV: 14.0%')).toBeInTheDocument();
    expect(screen.getByText('IV: 19.0%')).toBeInTheDocument();
  });

  it('renders the section title', () => {
    render(
      <RvIvCard ratio={1.0} label="Fair Value" rvAnnualized={0.2} iv={0.2} />,
    );
    expect(screen.getByText('RV / IV Ratio')).toBeInTheDocument();
  });

  describe('ratio bar', () => {
    const renderAtOne = () => {
      render(
        <RvIvCard ratio={1.0} label="Fair Value" rvAnnualized={0.2} iv={0.2} />,
      );
      return screen.getByText('1.0x').parentElement as HTMLElement;
    };

    // The labels are equal width and spread edge to edge, so each one's place
    // in the row is its place on the bar: five of them mark the quarters.
    it('labels the bar on its own scale, from 0 to 2.0x', () => {
      const labels = renderAtOne();

      expect(Array.from(labels.children, (el) => el.textContent)).toEqual([
        '0.0x',
        '0.5x',
        '1.0x',
        '1.5x',
        '2.0x',
      ]);
    });

    it('fills half the bar at 1.00x, under the middle label', () => {
      const track = renderAtOne().previousElementSibling as HTMLElement;
      const fill = track.firstElementChild as HTMLElement;

      expect(fill.style.width).toBe('50%');
    });
  });

  describe('five-day realized vol', () => {
    const card = (rvFiveDay?: number | null) => (
      <RvIvCard
        ratio={0.72}
        label="IV Rich"
        rvAnnualized={0.14}
        iv={0.19}
        rvFiveDay={rvFiveDay}
      />
    );

    it('shows its own line under the RV and IV row', () => {
      render(card(0.1907));

      const line = screen.getByText('5-day RV: 19.1%');
      expect(line.previousElementSibling).toHaveTextContent('IV: 19.0%');
    });

    it.each([
      ['null', null],
      ['left out', undefined],
    ])('has no line when the figure is %s', (_label, rvFiveDay) => {
      render(card(rvFiveDay));

      expect(screen.getByText('RV: 14.0%')).toBeInTheDocument();
      expect(screen.queryByText(/5-day RV/)).not.toBeInTheDocument();
    });

    // The figure is its own line and nothing more: take the line out and the
    // card, ratio, label and advice included, is the one without it.
    it('leaves the ratio, label and advice as they are', () => {
      const without = render(card()).container.innerHTML;
      const withLine = render(card(0.1907)).container.cloneNode(true);

      within(withLine as HTMLElement)
        .getByText('5-day RV: 19.1%')
        .remove();

      expect((withLine as HTMLElement).innerHTML).toBe(without);
    });
  });
});
