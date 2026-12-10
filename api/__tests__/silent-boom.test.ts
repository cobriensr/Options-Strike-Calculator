// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  detectSilentBoomFires,
  median,
  SILENT_BOOM_SPEC_V1,
  SILENT_BOOM_BUCKET_MS,
  type ChainBucket,
} from '../_lib/silent-boom.js';

// ============================================================
// Helpers — build a bucket sequence that satisfies the silent-boom
// pattern, then mutate one field at a time to verify each gate.
// ============================================================

const BASE_TS = new Date('2026-05-07T13:30:00Z'); // 08:30 CT

function makeBucket(
  bucketIdx: number,
  overrides: Partial<ChainBucket> = {},
): ChainBucket {
  return {
    bucket: new Date(BASE_TS.getTime() + bucketIdx * SILENT_BOOM_BUCKET_MS),
    size: 100,
    askSize: 60,
    bidSize: 40,
    multiLegSize: 0,
    maxOi: 5_000,
    vwap: 0.1,
    lastPrice: 0.1,
    ...overrides,
  };
}

/**
 * 5-bucket sequence: 4 silent baseline buckets (size=100) followed by
 * one boom bucket (size=2000, ask-dominant, vol/OI > 0.25). Should
 * fire exactly once.
 */
function fireableSequence(): ChainBucket[] {
  return [
    makeBucket(0, { size: 100 }),
    makeBucket(1, { size: 80 }),
    makeBucket(2, { size: 120 }),
    makeBucket(3, { size: 100 }),
    makeBucket(4, { size: 2_000, askSize: 1_700, bidSize: 300 }),
  ];
}

// ============================================================
// detectSilentBoomFires — single-fire happy path
// ============================================================

describe('detectSilentBoomFires', () => {
  it('emits one fire when all gates are satisfied', () => {
    const fires = detectSilentBoomFires(fireableSequence(), null);
    expect(fires).toHaveLength(1);
    const f = fires[0]!;
    expect(f.spikeVolume).toBe(2_000);
    expect(f.baselineVolume).toBeCloseTo(100, 6); // median of [100,80,120,100]
    expect(f.spikeRatio).toBeCloseTo(20, 6);
    expect(f.askPct).toBeCloseTo(1700 / 2000, 6);
    expect(f.volOi).toBeCloseTo(2000 / 5000, 6);
    expect(f.entryPrice).toBe(0.1);
    expect(f.openInterest).toBe(5_000);
    expect(f.multiLegShare).toBe(0);
  });

  it('returns no fires when fewer than baseline+1 buckets exist', () => {
    const seq = fireableSequence().slice(
      0,
      SILENT_BOOM_SPEC_V1.baselineBuckets,
    );
    expect(detectSilentBoomFires(seq, null)).toHaveLength(0);
  });

  it('rejects when baseline median exceeds the silence threshold', () => {
    // Baseline buckets at 600 each — above the 500 silence ceiling.
    const seq = [
      makeBucket(0, { size: 600 }),
      makeBucket(1, { size: 600 }),
      makeBucket(2, { size: 600 }),
      makeBucket(3, { size: 600 }),
      makeBucket(4, { size: 5_000, askSize: 4_000, bidSize: 1_000 }),
    ];
    expect(detectSilentBoomFires(seq, null)).toHaveLength(0);
  });

  it('rejects when spike volume is below MIN_SPIKE_VOL', () => {
    const seq = fireableSequence();
    seq[4]!.size = SILENT_BOOM_SPEC_V1.minSpikeVol - 1;
    seq[4]!.askSize = 700;
    seq[4]!.bidSize = 200;
    expect(detectSilentBoomFires(seq, null)).toHaveLength(0);
  });

  it('rejects when spike volume is below SPIKE_MULTIPLIER × baseline', () => {
    // Baseline=100, spike=400 → 4× < required 5×.
    const seq = fireableSequence();
    seq[4]!.size = 400;
    seq[4]!.askSize = 300;
    seq[4]!.bidSize = 100;
    expect(detectSilentBoomFires(seq, null)).toHaveLength(0);
  });

  it('rejects when ask% is below threshold', () => {
    const seq = fireableSequence();
    seq[4]!.askSize = 1_000; // 50% ask — below 0.7
    seq[4]!.bidSize = 1_000;
    expect(detectSilentBoomFires(seq, null)).toHaveLength(0);
  });

  it('rejects when vol/OI is below threshold', () => {
    const seq = fireableSequence();
    seq[4]!.maxOi = 100_000; // 2000/100000 = 0.02 < 0.25
    expect(detectSilentBoomFires(seq, null)).toHaveLength(0);
  });

  it('rejects when chain OI is below MIN_OI', () => {
    const seq = fireableSequence();
    for (const b of seq) b.maxOi = SILENT_BOOM_SPEC_V1.minOi - 1;
    expect(detectSilentBoomFires(seq, null)).toHaveLength(0);
  });

  it('rejects when both ask and bid sizes are zero (no side classification)', () => {
    const seq = fireableSequence();
    seq[4]!.askSize = 0;
    seq[4]!.bidSize = 0;
    expect(detectSilentBoomFires(seq, null)).toHaveLength(0);
  });

  it('uses vwap as entry when available, falls back to lastPrice', () => {
    const seq = fireableSequence();
    seq[4]!.vwap = 0.25;
    seq[4]!.lastPrice = 0.1;
    expect(detectSilentBoomFires(seq, null)[0]!.entryPrice).toBe(0.25);
  });

  it('falls back to lastPrice when vwap is NaN', () => {
    const seq = fireableSequence();
    seq[4]!.vwap = Number.NaN;
    seq[4]!.lastPrice = 0.07;
    expect(detectSilentBoomFires(seq, null)[0]!.entryPrice).toBe(0.07);
  });

  it('rejects when entry price is non-positive', () => {
    const seq = fireableSequence();
    seq[4]!.vwap = 0;
    seq[4]!.lastPrice = 0;
    expect(detectSilentBoomFires(seq, null)).toHaveLength(0);
  });

  it('rejects when multi-leg share meets or exceeds threshold', () => {
    const seq = fireableSequence();
    // 1400 of 2000 = 0.7 — at the 2026-05-16 retuned floor, gate uses ≥.
    seq[4]!.multiLegSize = 1_400;
    expect(detectSilentBoomFires(seq, null)).toHaveLength(0);
  });

  it('rejects when multi-leg share dominates (100%)', () => {
    const seq = fireableSequence();
    seq[4]!.multiLegSize = 2_000;
    expect(detectSilentBoomFires(seq, null)).toHaveLength(0);
  });

  it('accepts when multi-leg share is below threshold', () => {
    const seq = fireableSequence();
    // 1300 of 2000 = 0.65 — below the 0.7 floor (post 2026-05-16
    // EDA-rerun retune from 0.5). This bucket previously would have
    // been rejected at 0.5; the rerun showed it preserves meaningful
    // signal (mean peak 42%, 11% hit ≥100% peak).
    seq[4]!.multiLegSize = 1_300;
    const fires = detectSilentBoomFires(seq, null);
    expect(fires).toHaveLength(1);
    expect(fires[0]!.multiLegShare).toBeCloseTo(0.65, 6);
  });

  it('accepts a previously-rejected 0.5 bucket post-retune', () => {
    // Regression test for the 2026-05-16 relaxation from 0.5 → 0.7.
    // 1000 of 2000 = 0.5 was AT the old floor (rejected); post-retune
    // it sits comfortably below 0.7 and a fire should emit.
    const seq = fireableSequence();
    seq[4]!.multiLegSize = 1_000;
    const fires = detectSilentBoomFires(seq, null);
    expect(fires).toHaveLength(1);
    expect(fires[0]!.multiLegShare).toBeCloseTo(0.5, 6);
  });
});

// ============================================================
// detectSilentBoomFires — cooldown + multi-fire
// ============================================================

describe('detectSilentBoomFires — cooldown', () => {
  it('emits two fires when separated by ≥ cooldown buckets', () => {
    const cool = SILENT_BOOM_SPEC_V1.cooldownBuckets;
    const seq: ChainBucket[] = [
      ...fireableSequence(), // fire at bucket index 4
    ];
    // Pad with silent buckets until cooldown elapses, then fire again.
    for (let i = 5; i < 4 + cool; i++) {
      seq.push(makeBucket(i, { size: 50 }));
    }
    // Second silent baseline window then second boom.
    seq.push(makeBucket(4 + cool, { size: 80 }));
    seq.push(
      makeBucket(4 + cool + 1, {
        size: 3_000,
        askSize: 2_500,
        bidSize: 500,
      }),
    );
    const fires = detectSilentBoomFires(seq, null);
    expect(fires.length).toBeGreaterThanOrEqual(2);
  });

  it('suppresses a second fire within the cooldown window', () => {
    // First fire at i=4. Second candidate at i=5 (within cooldown).
    const seq = [
      ...fireableSequence(),
      makeBucket(5, { size: 3_000, askSize: 2_500, bidSize: 500 }),
    ];
    expect(detectSilentBoomFires(seq, null)).toHaveLength(1);
  });

  it('honors priorLastFireMs from a prior cron tick', () => {
    // Same fireable sequence — but seed cooldown from a fresh prior
    // fire 1 minute before the spike bucket. Should suppress.
    const seq = fireableSequence();
    const priorMs = seq[4]!.bucket.getTime() - 60_000;
    expect(detectSilentBoomFires(seq, priorMs)).toHaveLength(0);
  });

  // The seed is a required argument, so each case passes it by hand. The
  // cooldown is 12 buckets of 5 minutes (60 minutes), which only the spike
  // bucket at index 4 can run into.
  const cooldownMs =
    SILENT_BOOM_SPEC_V1.cooldownBuckets * SILENT_BOOM_BUCKET_MS;

  it('treats a null seed as no prior fire', () => {
    const seq = fireableSequence();
    const fires = detectSilentBoomFires(seq, null);
    expect(fires).toHaveLength(1);
    expect(fires[0]!.bucketTs).toEqual(seq[4]!.bucket);
  });

  it('lets the spike through exactly the cooldown after the seeded fire', () => {
    const seq = fireableSequence();
    const priorMs = seq[4]!.bucket.getTime() - cooldownMs;
    expect(detectSilentBoomFires(seq, priorMs)).toHaveLength(1);
  });

  it('suppresses the spike one millisecond inside the cooldown', () => {
    const seq = fireableSequence();
    const priorMs = seq[4]!.bucket.getTime() - cooldownMs + 1;
    expect(detectSilentBoomFires(seq, priorMs)).toEqual([]);
  });
});

// ============================================================
// detectSilentBoomFires — spike-multiplier floor boundary.
//
// The spike gate is `cur.size < spikeMultiplier * Math.max(baseline, 100)`.
// With spikeMultiplier=5 and a silent baseline whose median is < 100, the
// effective floor is `5 * 100 = 500`. The absolute MIN_SPIKE_VOL=1000 floor
// runs FIRST, so to isolate the multiplier boundary we raise the baseline so
// `5 * max(baseline,100)` exceeds 1000, making the multiplier the binding
// constraint. baseline median 300 → floor = 5*300 = 1500.
// ============================================================

describe('detectSilentBoomFires — spike-multiplier floor boundary', () => {
  /** Baseline median 300 (silent: 300 <= 500), so the multiplier floor is
   *  5 * max(300,100) = 1500. MIN_SPIKE_VOL (1000) is below 1500, so the
   *  multiplier is the binding gate. */
  function baselineMedian300(spikeSize: number): ChainBucket[] {
    return [
      makeBucket(0, { size: 300 }),
      makeBucket(1, { size: 300 }),
      makeBucket(2, { size: 300 }),
      makeBucket(3, { size: 300 }),
      // Ask-heavy + high enough OI default (maxOi 5000 → vol/OI ok at 1500).
      makeBucket(4, {
        size: spikeSize,
        askSize: Math.round(spikeSize * 0.85),
        bidSize: Math.round(spikeSize * 0.15),
      }),
    ];
  }

  it('rejects a spike exactly 1 below the multiplier floor (5×baseline)', () => {
    const { spikeMultiplier } = SILENT_BOOM_SPEC_V1;
    const baseline = 300;
    const floor = spikeMultiplier * Math.max(baseline, 100); // 1500
    // Just below the floor → `cur.size < floor` is TRUE → reject.
    expect(
      detectSilentBoomFires(baselineMedian300(floor - 1), null),
    ).toHaveLength(0);
  });

  it('accepts a spike exactly AT the multiplier floor (5×baseline)', () => {
    const { spikeMultiplier } = SILENT_BOOM_SPEC_V1;
    const baseline = 300;
    const floor = spikeMultiplier * Math.max(baseline, 100); // 1500
    // At the floor → `cur.size < floor` is FALSE → the gate passes.
    const fires = detectSilentBoomFires(baselineMedian300(floor), null);
    expect(fires).toHaveLength(1);
    expect(fires[0]!.spikeVolume).toBe(floor);
    // spikeRatio = size / max(baseline, 1) = 1500 / 300 = 5.
    expect(fires[0]!.spikeRatio).toBeCloseTo(5, 6);
  });
});

// ============================================================
// median() even-length arms — exercised through the detector's
// baselineVolume output (the function is private). The baseline window is
// always 4 buckets (even length), so the (sorted[mid-1] + sorted[mid]) / 2
// branch is the one in play.
// ============================================================

describe('detectSilentBoomFires — median (even-length baseline) output', () => {
  it('reports the 4-element even-length median as the average of the two middle values', () => {
    // Baseline sizes [10, 20, 30, 40] → sorted middle pair (20, 30) → 25.
    const seq = [
      makeBucket(0, { size: 10 }),
      makeBucket(1, { size: 40 }),
      makeBucket(2, { size: 20 }),
      makeBucket(3, { size: 30 }),
      makeBucket(4, { size: 2_000, askSize: 1_700, bidSize: 300 }),
    ];
    const fires = detectSilentBoomFires(seq, null);
    expect(fires).toHaveLength(1);
    // median([10,40,20,30]) = (20 + 30) / 2 = 25.
    expect(fires[0]!.baselineVolume).toBeCloseTo(25, 6);
    // spikeRatio = 2000 / max(25, 1) = 80.
    expect(fires[0]!.spikeRatio).toBeCloseTo(80, 6);
  });

  it('reports a tie-pair even-length median (both middle values equal)', () => {
    // [50, 50, 60, 70] → sorted middle pair (50, 60) → 55. Distinct from a
    // simple "both middle equal" so the (a+b)/2 averaging is unambiguous.
    const seq = [
      makeBucket(0, { size: 50 }),
      makeBucket(1, { size: 70 }),
      makeBucket(2, { size: 50 }),
      makeBucket(3, { size: 60 }),
      makeBucket(4, { size: 1_500, askSize: 1_300, bidSize: 200 }),
    ];
    const fires = detectSilentBoomFires(seq, null);
    expect(fires).toHaveLength(1);
    expect(fires[0]!.baselineVolume).toBeCloseTo(55, 6);
  });
});

// ============================================================
// Carried bucket values — the four optional fields feed NUMERIC columns, so a
// finite number passes through and anything else (NaN, unset) becomes null.
// ============================================================

describe('detectSilentBoomFires — carried bucket values', () => {
  function sequenceWithBoomOverrides(
    overrides: Partial<ChainBucket>,
  ): ChainBucket[] {
    const seq = fireableSequence();
    const boom = seq.pop()!;
    return [...seq, { ...boom, ...overrides }];
  }

  it('carries a finite underlying VWAP, gamma, first-minute share and spread to the fire', () => {
    const fires = detectSilentBoomFires(
      sequenceWithBoomOverrides({
        underlyingVwap: 7400.5,
        bucketGamma: 0.0123,
        firstMinShare: 0.4,
        spreadInBucket: 0.05,
      }),
      null,
    );
    expect(fires).toHaveLength(1);
    const f = fires[0]!;
    expect(f.underlyingPriceAtSpike).toBe(7400.5);
    expect(f.gammaAtSpike).toBe(0.0123);
    expect(f.firstMinShareAtSpike).toBe(0.4);
    expect(f.spreadInBucketAtSpike).toBe(0.05);
  });

  it('turns a NaN in any of the four fields into null, not NaN', () => {
    const fires = detectSilentBoomFires(
      sequenceWithBoomOverrides({
        underlyingVwap: Number.NaN,
        bucketGamma: Number.NaN,
        firstMinShare: Number.NaN,
        spreadInBucket: Number.NaN,
      }),
      null,
    );
    expect(fires).toHaveLength(1);
    const f = fires[0]!;
    expect(f.underlyingPriceAtSpike).toBeNull();
    expect(f.gammaAtSpike).toBeNull();
    expect(f.firstMinShareAtSpike).toBeNull();
    expect(f.spreadInBucketAtSpike).toBeNull();
  });

  it('turns an infinite value into null as well', () => {
    const fires = detectSilentBoomFires(
      sequenceWithBoomOverrides({
        underlyingVwap: Number.POSITIVE_INFINITY,
        bucketGamma: Number.NEGATIVE_INFINITY,
        firstMinShare: Number.POSITIVE_INFINITY,
        spreadInBucket: Number.NEGATIVE_INFINITY,
      }),
      null,
    );
    const f = fires[0]!;
    expect(f.underlyingPriceAtSpike).toBeNull();
    expect(f.gammaAtSpike).toBeNull();
    expect(f.firstMinShareAtSpike).toBeNull();
    expect(f.spreadInBucketAtSpike).toBeNull();
  });

  it('reports each field independently: one finite, three NaN', () => {
    const fires = detectSilentBoomFires(
      sequenceWithBoomOverrides({
        underlyingVwap: Number.NaN,
        bucketGamma: 0.02,
        firstMinShare: Number.NaN,
        spreadInBucket: Number.NaN,
      }),
      null,
    );
    const f = fires[0]!;
    expect(f.underlyingPriceAtSpike).toBeNull();
    expect(f.gammaAtSpike).toBe(0.02);
    expect(f.firstMinShareAtSpike).toBeNull();
    expect(f.spreadInBucketAtSpike).toBeNull();
  });
});

// ============================================================
// median — exported for this table (owner call 25, 2026-12-06). The detector
// only feeds it 4 values, so the empty and odd-length paths are pinned here.
// ============================================================

describe('median', () => {
  it.each<[string, number[], number]>([
    ['an empty array', [], 0],
    ['one value', [7], 7],
    ['an odd length (3)', [30, 10, 20], 20],
    ['an odd length (5), unsorted', [50, 10, 40, 20, 30], 30],
    ['an even length (2)', [10, 20], 15],
    ['an even length (4), unsorted', [40, 10, 30, 20], 25],
    ['an even length with equal middle values', [5, 5, 5, 9], 5],
    ['negative values', [-3, -1, -2], -2],
  ])('returns the middle of %s', (_label, input, expected) => {
    expect(median(input)).toBe(expected);
  });

  it('does not reorder the array it is given', () => {
    const input = [3, 1, 2];
    median(input);
    expect(input).toEqual([3, 1, 2]);
  });
});
