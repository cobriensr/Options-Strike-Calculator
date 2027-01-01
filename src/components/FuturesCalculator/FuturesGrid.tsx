/**
 * FuturesGrid — Compact responsive grid showing the six futures
 * symbols (ES, NQ, ZN, RTY, CL, GC) with price, 1H change, change since
 * the 08:30 CT open, and volume ratio. DX and VX have no feed and are not
 * snapshotted; the VIX term structure is VixTermStructure's job.
 *
 * ES card includes an ES-SPX basis annotation when available.
 */

import { memo } from 'react';
import { theme } from '../../themes';
import { tint } from '../../utils/ui-utils';
import { SrHint } from '../ui/SrHint.js';
import type { FuturesSnapshot } from '../../hooks/useFuturesData';

/** Human-readable labels for futures symbols */
const SYMBOL_LABELS: Record<string, string> = {
  ES: '/ES',
  NQ: '/NQ',
  ZN: '/ZN',
  RTY: '/RTY',
  CL: '/CL',
  GC: '/GC',
};

const SYMBOL_NAMES: Record<string, string> = {
  ES: 'S&P 500',
  NQ: 'Nasdaq 100',
  ZN: '10Y Treasury',
  RTY: 'Russell 2000',
  CL: 'Crude Oil',
  GC: 'Gold',
};

interface FuturesGridProps {
  readonly snapshots: FuturesSnapshot[];
  readonly esSpxBasis: number | null;
}

function formatChange(pct: number | null): string {
  if (pct == null) return '—';
  const sign = pct >= 0 ? '+' : '';
  return `${sign}${pct.toFixed(2)}%`;
}

function changeColor(pct: number | null): string {
  if (pct == null) return theme.textMuted;
  if (pct > 0) return theme.green;
  if (pct < 0) return theme.red;
  return theme.textMuted;
}

type VolumeLevel = 'HEAVY' | 'ELEVATED' | 'NORMAL';

function volumeLabel(
  ratio: number | null,
): { text: VolumeLevel; color: string } | null {
  if (ratio == null) return null;
  if (ratio >= 2) return { text: 'HEAVY', color: theme.red };
  if (ratio >= 1.5) return { text: 'ELEVATED', color: theme.caution };
  return { text: 'NORMAL', color: theme.textMuted };
}

/**
 * Screen-reader text for the volume badge. The HEAVY / ELEVATED level is
 * otherwise only the badge colour. NORMAL names no level: it covers every
 * ratio under 1.5, so "normal volume" would be wrong on a 0.3x day, and the
 * ratio the badge shows already says it.
 */
function volumeHint(level: VolumeLevel): string {
  const named = level === 'NORMAL' ? '' : `${level.toLowerCase()} `;
  return `${named}volume versus its 20-day average`;
}

function formatPrice(symbol: string, price: number): string {
  // ZN trades in 32nds but snapshot stores decimal
  if (symbol === 'ZN') return price.toFixed(3);
  if (symbol === 'CL' || symbol === 'GC') return price.toFixed(2);
  return price.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

const FuturesGrid = memo(function FuturesGrid({
  snapshots,
  esSpxBasis,
}: FuturesGridProps) {
  if (snapshots.length === 0) return null;

  return (
    <div
      className="grid grid-cols-2 gap-2.5 md:grid-cols-3"
      role="list"
      aria-label="Futures prices"
    >
      {snapshots.map((s) => {
        const vol = volumeLabel(s.volumeRatio);
        const label = SYMBOL_LABELS[s.symbol] ?? `/${s.symbol}`;
        const name = SYMBOL_NAMES[s.symbol] ?? s.symbol;

        return (
          <div
            key={s.symbol}
            role="listitem"
            className="border-edge rounded-lg border p-2.5"
            style={{
              backgroundColor: tint(theme.surfaceAlt, '80'),
            }}
          >
            {/* Symbol header */}
            <div className="mb-1.5 flex items-baseline justify-between">
              <span className="font-sans text-[11px] font-bold tracking-wide">
                <span className="text-accent">{label}</span>
              </span>
              {vol && s.volumeRatio != null && (
                <span
                  className="rounded-full px-1.5 py-px font-sans text-[9px] font-bold"
                  style={{
                    backgroundColor: tint(vol.color, '18'),
                    color: vol.color,
                  }}
                  title={`Volume: ${s.volumeRatio.toFixed(1)}x 20-day avg for this time of day`}
                >
                  {s.volumeRatio.toFixed(1)}x
                  <SrHint>{volumeHint(vol.text)}</SrHint>
                </span>
              )}
            </div>

            {/* Price */}
            <div className="text-primary mb-1 font-mono text-[14px] leading-tight font-semibold">
              {formatPrice(s.symbol, s.price)}
            </div>

            {/* Changes row */}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span
                className="font-mono text-[11px] font-medium whitespace-nowrap"
                style={{ color: changeColor(s.change1hPct) }}
                title="1-hour change"
              >
                1H {formatChange(s.change1hPct)}
                <SrHint>1-hour change</SrHint>
              </span>
              {/* A 320px phone's card can't hold this figure on one line, so
                  it may break between the label and the number. */}
              <span
                className="font-mono text-[11px] font-medium"
                style={{ color: changeColor(s.changeDayPct) }}
                title="Change since the 08:30 CT open"
              >
                <span className="whitespace-nowrap">Since 8:30</span>{' '}
                <span className="whitespace-nowrap">
                  {formatChange(s.changeDayPct)}
                </span>
                <SrHint>change since the 8:30 Central open</SrHint>
              </span>
            </div>

            {/* Subtext */}
            <div className="text-muted mt-0.5 font-sans text-[9px]">{name}</div>

            {/* ES-SPX basis annotation */}
            {s.symbol === 'ES' && esSpxBasis != null && (
              <div
                className="mt-1.5 rounded px-1.5 py-0.5 font-mono text-[10px]"
                style={{
                  backgroundColor: tint(theme.accent, '10'),
                  color: theme.accent,
                }}
                title="ES price minus SPX (raw basis)"
              >
                Basis: {esSpxBasis >= 0 ? '+' : ''}
                {esSpxBasis.toFixed(2)} pts
                <SrHint>ES price minus SPX</SrHint>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
});

export default FuturesGrid;
