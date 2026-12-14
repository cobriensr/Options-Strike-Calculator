# Credit-spread backtest by morning regime: report, run 2026-12-13

Built by `ml/src/spread_regime/report.py` from the Phase 3 trades and the Phase 2 day readings, under the credit-spread regime backtest spec in `docs/superpowers/specs/`. Aggregates only: the repo is public, so every per-day table is in a local companion file that is never committed.

## In plain words

Each trading day, three 0DTE SPXW trades were sold at 9:00, 10:00 and 11:00 CT: a put credit spread with its short leg nearest 10 delta, the same on the call side, and the two together as an iron condor, each 10 points wide. Each was bought back at 14:30 CT at mid, paying $1.30 a contract each way. A day's result is the sum of its three entries. The question: does the morning gamma reading (G, known at 08:50) separate the days that paid from the days that gave it back?

Out of sample (2026-06-08 to 2026-12-10, 128 days; 1 held out, see Setup), held to 14:30 at mid (net is after fees, gross before them):

- the put spread averaged -$86.30 a day net, -$70.70 gross (net median $125.69); its mean trade netted -3.07% of its max risk, and 82.8% of its 384 trades were wins (net ≥ 0).
- the call spread averaged -$23.11 a day net, -$7.51 gross (net median $153.71); its mean trade netted -0.79% of its max risk, and 84.4% of its 384 trades were wins (net ≥ 0).
- the iron condor averaged -$109.41 a day net, -$78.21 gross (net median $209.27); its mean trade netted -4.14% of its max risk, and 72.9% of its 384 trades were wins (net ≥ 0).

The four regime hypotheses, one-sided, judged out of sample:

- **H1a**: Put spreads do worse on deep-negative G days than on the other days. Out of sample the mean put-spread day P&L on deep-negative days minus the other days' was -$262.17 net (one-sided p 0.373, BH q 0.549); in sample it was -$358.64 (p 0.852). Verdict: **Suggestive**. In IS its mean and its rank test point opposite ways (p 0.852); descriptive: median day deep negative 165.77, other days 120.29, so the typical day goes the other way.
- **H1b**: On deep-negative G days, put spreads do worse than call spreads. Out of sample the mean of put minus call day P&L on deep-negative days was -$278.02 net (one-sided p 0.097, BH q 0.387); in sample it was -$185.74 (p 0.227). Verdict: **Suggestive**.
- **H2**: Condors do better on positive-G days than on negative-G days. Out of sample the mean condor day P&L on positive days minus negative days' was -$99.38 net (one-sided p 0.800, BH q 0.800); in sample it was $79.29 (p 0.926). Verdict: **Not supported**. In IS its mean and its rank test point opposite ways (p 0.926); descriptive: median day positive 203.13, negative 263.88, so the typical day goes the other way.
- **H3**: The H3 management rule beats holding put spreads to 14:30. Out of sample the mean of managed minus held put-spread day P&L on the days H3 fired was $167.31 net (one-sided p 0.412, BH q 0.549); in sample it was $30.64 (p 0.914). Verdict: **Suggestive**. In OOS its 90% interval clears 0 on the claimed side, but its rank test does not reject (p 0.412); descriptive: median per-day difference -92.53, managed worse on 24 of 37 days, better on 13 and tied on 0, and the mean without its 3 largest days by size is 47.96, so the typical day goes the other way. In IS its mean and its rank test point opposite ways (p 0.914); descriptive: median per-day difference -169.96, managed worse on 19 of 25 days, better on 6 and tied on 0, and the mean without its 3 largest days by size is -132.92, so the typical day goes the other way.

The verdict reads the sign of each mean difference, as the rule fixes it, while the tests rank the days. A verdict of not supported on a small bucket means too little data, not proof of no effect: the sensitivity lines under the hypotheses table say what each sample size could have detected. Where a mean and its rank test part ways, the descriptive figures beside it say how the typical day went; they are not a test.

## Worked example

Built from out-of-sample aggregates, not from any one day's trade (the companion file walks through a real one).

The median out-of-sample put spread sold for 0.55 points at mid, $55.00 on a 1-lot. Its two legs, opened and closed at $1.30 a contract, cost $5.20. Its risk is the 10-point width less the credit, $945.00. Of the 384 put spreads held to 14:30, 82.8% were wins. The median winner was bought back for 0.01 points and netted $46.27. The median loser netted -$367.55 (its 10th percentile -$902.32). Over all of them the mean trade netted -$28.77.

## Setup

| Item | Value |
|---|---|
| Win | definition 3: a trade's net P&L ≥ 0 at the 14:30 mid exit |
| Exit | buy back at 14:30 CT at mid (the comparison exits, settlement, the 2x stop and H3, are labeled where they appear) |
| Fills | mid is the headline; natural (sell at the bid, buy at the ask) is the cost check |
| Fee | $1.30 per contract per open or close: $5.20 a spread and $10.40 a condor held to 14:30; no exit fee at settlement |
| Gross and net | gross = (credit − debit) × 100; net = gross − fees. The tests and the verdicts read net; the tables show gross beside it |
| % of max risk | a trade's net P&L over its max risk, 1,000 − credit × 100 at mid, averaged over the traded entries |
| Day unit | the sum of the 3 entries; a skipped entry is $0 |
| OOS (the headline) | 2026-06-08 to 2026-12-10: 129 simulated days |
| IS (where the idea came from) | 2026-01-02 to 2026-06-05: 107 simulated days |
| Excluded | OOS: early close (closes before the 14:30 exit), 1 day |
| Held out of the descriptive P&L | OOS 1 day, IS 0 days: each sat in a group of fewer than 3 days (a G bucket, VIX1D tercile or trailing bucket) within its sample, or in one that fell under 3 once other days were held out, so a total over the rest would give its P&L away. None sits in a hypothesis group: the run refuses if one does. The descriptive tables, the headline, the win rates and the plots leave them out; the tests keep their own days, and the local companion keeps every day |
| Deep-negative cut | G_norm ≤ -0.5405, the 12th percentile (numpy linear) of the 107 IS days with a G reading, frozen |
| VIX1D terciles | open ≤ 9.46 / ≤ 13.39 / above, from the IS days (numpy linear), frozen |
| Pricing alignment | every leg's bid and ask is moved to the spot at the pricing minute by its quote trade's delta x (spot now − spot at that trade), floored at 0 (the owner's ruling); strikes, stale and unusable checks use raw quotes. The unaligned 14:30 P&L is kept as a sensitivity (section 9) |

G buckets: positive is G_norm > 0, deep negative is at or below the cut, mild negative is in between. A day with no G reading is `missing`: it is counted and kept out of H1a, H1b and H2 and of the by-bucket tables. H3 reads only whether R or I fired, so it keeps a missing-G day it fired on.

| Sample | G positive | G mild negative | G deep negative | G missing | V low | V middle | V high | V missing | Days |
|---|---|---|---|---|---|---|---|---|---|
| OOS | 66 | 48 | 14 | 1 | 60 | 42 | 27 | 0 | 129 |
| IS | 64 | 30 | 13 | 0 | 36 | 35 | 36 | 0 | 107 |

## Hypotheses

Hold to 14:30 at mid, net; H3 pairs the managed put spread with the held one. OOS is the headline; IS (where the idea came from) is beside it. Mean difference = mean(A) − mean(B) in $/day (paired: the mean per-day difference); the interval is a 90% circular-block bootstrap (10,000 resamples, 5-day blocks, seed 20261211). BH runs over the four OOS p-values at q = 0.10; IS shows raw p only. The gross columns are the same difference before fees, untested: the tests, the intervals and the verdicts read net. A value over a group of fewer than 3 days shows as –.

| # | Claim | Test (one-sided) | OOS days | OOS net mean diff $/day | OOS gross mean diff $/day (untested) | OOS 90% interval | OOS p | OOS q (BH) | BH q ≤ 0.10 | IS days | IS net mean diff $/day | IS gross mean diff $/day (untested) | IS 90% interval | IS p | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| H1a | Put spreads do worse on deep-negative G days than on the other days | Mann-Whitney U, less | 14 vs 114 | -262.17 | -262.17 | [-745.75, 189.81] | 0.373 | 0.549 | fail | 13 vs 94 | -358.64 | -358.64 | [-862.17, 110.20] | 0.852 | Suggestive |
| H1b | On deep-negative G days, put spreads do worse than call spreads | Wilcoxon signed-rank, less | 14 pairs (0 zero) | -278.02 | -278.02 | [-774.91, 120.83] | 0.097 | 0.387 | fail | 13 pairs (0 zero) | -185.74 | -185.74 | [-961.20, 589.64] | 0.227 | Suggestive |
| H2 | Condors do better on positive-G days than on negative-G days | Mann-Whitney U, greater | 66 vs 62 | -99.38 | -99.38 | [-271.21, 66.21] | 0.800 | 0.800 | fail | 64 vs 43 | 79.29 | 78.96 | [-146.38, 318.87] | 0.926 | Not supported |
| H3 | The H3 management rule beats holding put spreads to 14:30 | Wilcoxon signed-rank, greater | 37 pairs (0 zero) | 167.31 | 163.10 | [10.62, 338.55] | 0.412 | 0.549 | fail | 25 pairs (0 zero) | 30.64 | 27.10 | [-105.71, 178.59] | 0.914 | Suggestive |

Group means ($/day, net), A against B:

- H1a: OOS deep negative -319.80, other days -57.63; IS deep negative -308.89, other days 49.75.
- H1b: OOS put spread -319.80, call spread -41.78; IS put spread -308.89, call spread -123.15.
- H2: OOS positive -157.54, negative -58.17; IS positive -28.25, negative -107.53.
- H3: OOS managed -175.69, held -343.00; IS managed -128.45, held -159.09.

Sensitivity (approximate), out of sample:

- H1a: with 14 against 114 days, the smallest difference in mean day P&L detectable at one-sided α = 0.05 and 80% power is about $353.48 a day (a two-sample t with the pooled SD of the two groups, $499.29).
- H1b: with 14 paired days, the smallest difference in mean day P&L detectable at one-sided α = 0.05 and 80% power is about $795.69 a day (a one-sample t on the per-day differences, whose SD is $1,133.38).
- H2: with 66 against 62 days, the smallest difference in mean day P&L detectable at one-sided α = 0.05 and 80% power is about $290.66 a day (a two-sample t with the pooled SD of the two groups, $657.38).
- H3: with 37 paired days, the smallest difference in mean day P&L detectable at one-sided α = 0.05 and 80% power is about $247.86 a day (a one-sample t on the per-day differences, whose SD is $594.85).

Bootstrap check. Each group (or paired series) is resampled on its own, in date order, in 5-day blocks that may start on any of its days; a block that runs past the last day wraps to its first. Every day then sits in 5 possible blocks and carries the same weight in the resamples as in the mean, so the resampled centre (the mean of the resampled differences) matches the mean difference up to resampling noise:

- H1a: OOS mean difference -262.17, centre -261.84; IS mean difference -358.64, centre -354.73.
- H1b: OOS mean difference -278.02, centre -279.38; IS mean difference -185.74, centre -181.34.
- H2: OOS mean difference -99.38, centre -100.58; IS mean difference 79.29, centre 79.36.
- H3: OOS mean difference 167.31, centre 166.07; IS mean difference 30.64, centre 30.24.

Means and ranks point opposite ways on these: the mean has the claimed sign while the one-sided rank test leans the other way (p > 0.5), or the reverse. A mean weighs each day by its size; the rank test weighs every day alike.

- H1a IS: mean difference -358.64, one-sided p 0.852. Descriptive: median day deep negative 165.77, other days 120.29; the typical day goes the other way.
- H2 IS: mean difference 79.29, one-sided p 0.926. Descriptive: median day positive 203.13, negative 263.88; the typical day goes the other way.
- H3 IS: mean difference 30.64, one-sided p 0.914. Descriptive: median per-day difference -169.96, managed worse on 19 of 25 days, better on 6 and tied on 0, and the mean without its 3 largest days by size is -132.92; the typical day goes the other way.

The 90% interval clears 0 on the claimed side while the one-sided rank test does not reject (p 0.05 or more) on these. The interval resamples the mean, which the largest days move; the rank test weighs every day alike.

- H3 OOS: 90% interval [10.62, 338.55], one-sided p 0.412. Descriptive: median per-day difference -92.53, managed worse on 24 of 37 days, better on 13 and tied on 0, and the mean without its 3 largest days by size is 47.96; the typical day goes the other way.

The descriptive figures beside each say how the typical day went. They are not a test and carry no p-value of their own: BH and the verdict, which reads the means' signs as the rule fixes it, do not read them.

Wilcoxon drops zero differences (scipy's zero_method="wilcox"; a difference within 1e-09 dollars of 0 counts as zero): H1b OOS 0 of 14; H1b IS 0 of 13; H3 OOS 0 of 37; H3 IS 0 of 25. Under H3 a day whose put entries all skipped before the fire differs by zero.

H3 fires (descriptive): the firing time is 11:00 for R and the minute after an I break.

| Sample | Days | H3 fired | R | I | R and I at once | Put entries skipped (h3_skip) | Put spreads closed early |
|---|---|---|---|---|---|---|---|
| OOS | 129 | 37 | 19 | 17 | 1 | 30 | 81 |
| IS | 107 | 25 | 11 | 14 | 0 | 17 | 58 |

Verdict rule, fixed before the run: **Supported** passes BH on OOS and its OOS and IS mean differences have the same sign; **Suggestive** has the same sign on both but does not pass; **Not supported** is anything else. "The same sign" is read as the sign the claim predicts: an effect that runs against the claim in both samples is not suggestive of it.

The I series that drives H3 is built from trade IVs near spot, not the live panel's Schwab mid IVs, and the optional live comparison was not run, so H3 tests the tape-built rule, not the panel's.

## Descriptive sections

Every section below is descriptive, no test. Win is definition 3: a trade's net P&L ≥ 0 at the 14:30 mid exit, over the traded entries. Mean and median are of the day P&L (the sum of the day's three entries, a skipped entry counting $0), net of fees unless headed gross; gross is before fees. % of risk is the traded entries' mean net P&L as a percentage of each trade's max risk (1,000 − credit × 100). A cell over fewer than 3 days shows its day count only (–), since its values would be one or two days' own. Every row, totals included, reads the tracked days: the days held out (Setup) are in none of them.

### 1. Each structure × entry time × G bucket (descriptive, no test)

Held to 14:30 at mid. "All three" is the day P&L.

OOS (2026-06-08 to 2026-12-10):

| Structure | Entry | G bucket | Days | Net mean $/day | Net median $/day | Gross mean $/day | Net % of risk/trade | Win (definition 3) |
|---|---|---|---|---|---|---|---|---|
| put spread | 09:00 | positive | 66 | -41.93 | 47.23 | -36.73 | -4.48% | 84.8% of 66 |
| put spread | 09:00 | mild negative | 48 | -4.67 | 50.65 | 0.53 | -0.50% | 85.4% of 48 |
| put spread | 09:00 | deep negative | 14 | -151.02 | 45.24 | -145.82 | -16.19% | 64.3% of 14 |
| put spread | 10:00 | positive | 66 | -24.14 | 42.45 | -18.94 | -2.56% | 86.4% of 66 |
| put spread | 10:00 | mild negative | 48 | -15.30 | 41.97 | -10.10 | -1.59% | 83.3% of 48 |
| put spread | 10:00 | deep negative | 14 | -83.42 | 43.14 | -78.22 | -8.94% | 78.6% of 14 |
| put spread | 11:00 | positive | 66 | 8.17 | 38.35 | 13.37 | 0.84% | 86.4% of 66 |
| put spread | 11:00 | mild negative | 48 | -37.28 | 34.99 | -32.08 | -3.94% | 79.2% of 48 |
| put spread | 11:00 | deep negative | 14 | -85.36 | 36.00 | -80.16 | -9.11% | 64.3% of 14 |
| put spread | all three | positive | 66 | -57.90 | 129.36 | -42.30 | -2.07% | 85.9% of 198 |
| put spread | all three | mild negative | 48 | -57.25 | 125.15 | -41.65 | -2.01% | 82.6% of 144 |
| put spread | all three | deep negative | 14 | -319.80 | 117.87 | -304.20 | -11.41% | 69.0% of 42 |
| call spread | 09:00 | positive | 66 | -31.42 | 52.51 | -26.22 | -3.26% | 83.3% of 66 |
| call spread | 09:00 | mild negative | 48 | 46.23 | 58.26 | 51.43 | 4.95% | 93.8% of 48 |
| call spread | 09:00 | deep negative | 14 | 3.17 | 61.27 | 8.37 | 0.42% | 85.7% of 14 |
| call spread | 10:00 | positive | 66 | -45.19 | 48.74 | -39.99 | -4.80% | 78.8% of 66 |
| call spread | 10:00 | mild negative | 48 | 29.55 | 55.48 | 34.75 | 3.15% | 93.8% of 48 |
| call spread | 10:00 | deep negative | 14 | -27.99 | 65.03 | -22.79 | -2.93% | 85.7% of 14 |
| call spread | 11:00 | positive | 66 | -23.03 | 39.23 | -17.83 | -2.40% | 74.2% of 66 |
| call spread | 11:00 | mild negative | 48 | 11.78 | 49.24 | 16.98 | 1.21% | 85.4% of 48 |
| call spread | 11:00 | deep negative | 14 | -16.96 | 53.06 | -11.76 | -1.82% | 92.9% of 14 |
| call spread | all three | positive | 66 | -99.64 | 141.93 | -84.04 | -3.49% | 78.8% of 198 |
| call spread | all three | mild negative | 48 | 87.56 | 159.36 | 103.16 | 3.10% | 91.0% of 144 |
| call spread | all three | deep negative | 14 | -41.78 | 168.69 | -26.18 | -1.44% | 88.1% of 42 |
| iron condor | 09:00 | positive | 66 | -73.35 | 89.96 | -62.95 | -8.24% | 71.2% of 66 |
| iron condor | 09:00 | mild negative | 48 | 41.57 | 101.21 | 51.97 | 4.75% | 85.4% of 48 |
| iron condor | 09:00 | deep negative | 14 | -147.81 | 69.78 | -137.41 | -17.07% | 64.3% of 14 |
| iron condor | 10:00 | positive | 66 | -69.32 | 82.03 | -58.92 | -7.81% | 71.2% of 66 |
| iron condor | 10:00 | mild negative | 48 | 14.25 | 86.59 | 24.65 | 1.54% | 81.2% of 48 |
| iron condor | 10:00 | deep negative | 14 | -111.41 | 95.20 | -101.01 | -12.97% | 64.3% of 14 |
| iron condor | 11:00 | positive | 66 | -14.87 | 69.27 | -4.47 | -1.61% | 66.7% of 66 |
| iron condor | 11:00 | mild negative | 48 | -25.50 | 76.56 | -15.10 | -2.89% | 75.0% of 48 |
| iron condor | 11:00 | deep negative | 14 | -102.32 | 68.48 | -91.92 | -11.93% | 57.1% of 14 |
| iron condor | all three | positive | 66 | -157.54 | 202.45 | -126.34 | -5.89% | 69.7% of 198 |
| iron condor | all three | mild negative | 48 | 30.32 | 222.57 | 61.52 | 1.13% | 80.6% of 144 |
| iron condor | all three | deep negative | 14 | -361.54 | 84.37 | -330.34 | -13.99% | 61.9% of 42 |

IS (2026-01-02 to 2026-06-05):

| Structure | Entry | G bucket | Days | Net mean $/day | Net median $/day | Gross mean $/day | Net % of risk/trade | Win (definition 3) |
|---|---|---|---|---|---|---|---|---|
| put spread | 09:00 | positive | 64 | 21.81 | 44.13 | 27.01 | 2.31% | 95.3% of 64 |
| put spread | 09:00 | mild negative | 30 | 21.39 | 53.15 | 26.59 | 2.30% | 83.3% of 30 |
| put spread | 09:00 | deep negative | 13 | -10.54 | 55.43 | -5.34 | -0.96% | 92.3% of 13 |
| put spread | 10:00 | positive | 64 | 7.84 | 36.07 | 13.04 | 0.82% | 87.5% of 64 |
| put spread | 10:00 | mild negative | 30 | 33.71 | 47.97 | 38.91 | 3.57% | 93.3% of 30 |
| put spread | 10:00 | deep negative | 13 | -129.37 | 59.44 | -124.17 | -13.77% | 69.2% of 13 |
| put spread | 11:00 | positive | 64 | 10.64 | 34.36 | 15.84 | 1.14% | 87.5% of 64 |
| put spread | 11:00 | mild negative | 30 | 14.83 | 49.68 | 20.03 | 1.54% | 93.3% of 30 |
| put spread | 11:00 | deep negative | 13 | -168.98 | 46.95 | -163.78 | -17.88% | 61.5% of 13 |
| put spread | all three | positive | 64 | 40.29 | 115.10 | 55.89 | 1.42% | 90.1% of 192 |
| put spread | all three | mild negative | 30 | 69.93 | 148.84 | 85.53 | 2.47% | 90.0% of 90 |
| put spread | all three | deep negative | 13 | -308.89 | 165.77 | -293.29 | -10.87% | 74.4% of 39 |
| call spread | 09:00 | positive | 64 | -34.91 | 55.48 | -29.88 | -3.84% | 77.4% of 62 |
| call spread | 09:00 | mild negative | 30 | 22.73 | 60.97 | 27.93 | 2.50% | 90.0% of 30 |
| call spread | 09:00 | deep negative | 13 | -44.01 | 58.10 | -38.81 | -4.86% | 76.9% of 13 |
| call spread | 10:00 | positive | 64 | -16.53 | 49.88 | -11.33 | -1.70% | 81.2% of 64 |
| call spread | 10:00 | mild negative | 30 | -8.78 | 54.49 | -3.58 | -0.90% | 83.3% of 30 |
| call spread | 10:00 | deep negative | 13 | -71.92 | 54.80 | -66.72 | -7.77% | 84.6% of 13 |
| call spread | 11:00 | positive | 64 | -15.55 | 42.34 | -10.35 | -1.57% | 85.9% of 64 |
| call spread | 11:00 | mild negative | 30 | -50.80 | 47.53 | -45.60 | -5.44% | 80.0% of 30 |
| call spread | 11:00 | deep negative | 13 | -7.22 | 53.12 | -2.02 | -0.71% | 92.3% of 13 |
| call spread | all three | positive | 64 | -66.99 | 144.72 | -51.56 | -2.36% | 81.6% of 190 |
| call spread | all three | mild negative | 30 | -36.85 | 162.18 | -21.25 | -1.28% | 84.4% of 90 |
| call spread | all three | deep negative | 13 | -123.15 | 168.57 | -107.55 | -4.45% | 84.6% of 39 |
| iron condor | 09:00 | positive | 64 | -14.65 | 85.91 | -4.58 | -1.73% | 75.8% of 62 |
| iron condor | 09:00 | mild negative | 30 | 44.12 | 112.74 | 54.52 | 5.23% | 86.7% of 30 |
| iron condor | 09:00 | deep negative | 13 | -54.55 | 111.56 | -44.15 | -6.02% | 76.9% of 13 |
| iron condor | 10:00 | positive | 64 | -8.69 | 79.35 | 1.71 | -0.92% | 75.0% of 64 |
| iron condor | 10:00 | mild negative | 30 | 24.93 | 99.78 | 35.33 | 2.93% | 83.3% of 30 |
| iron condor | 10:00 | deep negative | 13 | -201.27 | 68.86 | -190.87 | -22.81% | 61.5% of 13 |
| iron condor | 11:00 | positive | 64 | -4.91 | 67.85 | 5.49 | -0.38% | 79.7% of 64 |
| iron condor | 11:00 | mild negative | 30 | -35.97 | 83.56 | -25.57 | -4.11% | 73.3% of 30 |
| iron condor | 11:00 | deep negative | 13 | -176.20 | 62.18 | -165.80 | -19.96% | 53.8% of 13 |
| iron condor | all three | positive | 64 | -28.25 | 203.13 | 2.63 | -1.00% | 76.8% of 190 |
| iron condor | all three | mild negative | 30 | 33.08 | 269.88 | 64.28 | 1.35% | 81.1% of 90 |
| iron condor | all three | deep negative | 13 | -432.02 | 202.20 | -400.82 | -16.26% | 64.1% of 39 |

### 2. VIX1D open terciles (descriptive, no test)

Cuts from the IS days, frozen: 9.46 and 13.39. Day P&L held to 14:30 at mid.

| Sample | VIX1D open | Structure | Days | Net mean $/day | Net median $/day | Gross mean $/day | Win (definition 3) |
|---|---|---|---|---|---|---|---|
| OOS | low (≤ 9.46) | put spread | 60 | 21.79 | 119.18 | 37.39 | 88.3% of 180 |
| OOS | low (≤ 9.46) | call spread | 60 | -79.77 | 131.18 | -64.17 | 82.8% of 180 |
| OOS | low (≤ 9.46) | iron condor | 60 | -57.97 | 213.97 | -26.77 | 76.1% of 180 |
| OOS | middle (9.46–13.39] | put spread | 42 | -125.09 | 130.90 | -109.49 | 83.3% of 126 |
| OOS | middle (9.46–13.39] | call spread | 42 | 55.46 | 164.44 | 71.06 | 84.9% of 126 |
| OOS | middle (9.46–13.39] | iron condor | 42 | -69.63 | 202.43 | -38.43 | 73.8% of 126 |
| OOS | high (> 13.39) | put spread | 26 | -273.10 | 148.15 | -257.50 | 69.2% of 78 |
| OOS | high (> 13.39) | call spread | 26 | -19.29 | 202.14 | -3.69 | 87.2% of 78 |
| OOS | high (> 13.39) | iron condor | 26 | -292.35 | 139.10 | -261.15 | 64.1% of 78 |
| IS | low (≤ 9.46) | put spread | 36 | -49.65 | 102.75 | -34.05 | 88.0% of 108 |
| IS | low (≤ 9.46) | call spread | 36 | -125.61 | 138.66 | -110.01 | 81.5% of 108 |
| IS | low (≤ 9.46) | iron condor | 36 | -175.25 | 203.13 | -144.05 | 73.1% of 108 |
| IS | middle (9.46–13.39] | put spread | 35 | 93.83 | 129.38 | 109.43 | 95.2% of 105 |
| IS | middle (9.46–13.39] | call spread | 35 | -69.80 | 143.33 | -54.34 | 78.8% of 104 |
| IS | middle (9.46–13.39] | iron condor | 35 | 22.80 | 241.21 | 53.71 | 77.9% of 104 |
| IS | high (> 13.39) | put spread | 36 | -23.21 | 147.89 | -7.61 | 81.5% of 108 |
| IS | high (> 13.39) | call spread | 36 | -0.82 | 180.09 | 14.64 | 87.9% of 107 |
| IS | high (> 13.39) | iron condor | 36 | -25.59 | 294.03 | 5.33 | 78.5% of 107 |

### 3. 14:30 exit against settlement, by G bucket (descriptive, no test)

Settlement values each spread at its intrinsic value at the tape's last SPX print before 15:00, with no exit fee; it is a comparison exit. Its win column is net ≥ 0 at settlement, not definition 3.

| Sample | G bucket | Structure | Days | 14:30 net mean | 14:30 net median | 14:30 gross mean | 14:30 net % of risk/trade | 14:30 win (def. 3) | Settlement net mean | Settlement net median | Settlement gross mean | Settlement net % of risk/trade | Settlement net ≥ 0 | Settlement − 14:30 net mean |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| OOS | positive | put spread | 66 | -57.90 | 129.36 | -42.30 | -2.07% | 85.9% of 198 | -35.25 | 143.72 | -27.45 | -1.28% | 92.9% of 198 | 22.65 |
| OOS | positive | call spread | 66 | -99.64 | 141.93 | -84.04 | -3.49% | 78.8% of 198 | 30.54 | 168.56 | 38.34 | 1.13% | 92.9% of 198 | 130.18 |
| OOS | positive | iron condor | 66 | -157.54 | 202.45 | -126.34 | -5.89% | 69.7% of 198 | -4.71 | 303.93 | 10.89 | -0.16% | 86.4% of 198 | 152.83 |
| OOS | mild negative | put spread | 48 | -57.25 | 125.15 | -41.65 | -2.01% | 82.6% of 144 | 81.03 | 163.65 | 88.83 | 2.91% | 95.1% of 144 | 138.28 |
| OOS | mild negative | call spread | 48 | 87.56 | 159.36 | 103.16 | 3.10% | 91.0% of 144 | 129.88 | 185.80 | 137.68 | 4.61% | 96.5% of 144 | 42.32 |
| OOS | mild negative | iron condor | 48 | 30.32 | 222.57 | 61.52 | 1.13% | 80.6% of 144 | 210.91 | 328.57 | 226.51 | 8.06% | 91.7% of 144 | 180.59 |
| OOS | deep negative | put spread | 14 | -319.80 | 117.87 | -304.20 | -11.41% | 69.0% of 42 | -109.81 | 177.88 | -102.01 | -3.95% | 90.5% of 42 | 209.99 |
| OOS | deep negative | call spread | 14 | -41.78 | 168.69 | -26.18 | -1.44% | 88.1% of 42 | -27.43 | 179.28 | -19.63 | -0.97% | 90.5% of 42 | 14.35 |
| OOS | deep negative | iron condor | 14 | -361.54 | 84.37 | -330.34 | -13.99% | 61.9% of 42 | -137.23 | 346.90 | -121.63 | -5.50% | 81.0% of 42 | 224.31 |
| OOS | all days | put spread | 128 | -86.30 | 125.69 | -70.70 | -3.07% | 82.8% of 384 | 0.20 | 148.85 | 8.00 | 0.00% | 93.5% of 384 | 86.50 |
| OOS | all days | call spread | 128 | -23.11 | 153.71 | -7.51 | -0.79% | 84.4% of 384 | 61.45 | 178.26 | 69.25 | 2.20% | 94.0% of 384 | 84.56 |
| OOS | all days | iron condor | 128 | -109.41 | 209.27 | -78.21 | -4.14% | 72.9% of 384 | 61.65 | 318.15 | 77.25 | 2.34% | 87.8% of 384 | 171.06 |
| IS | positive | put spread | 64 | 40.29 | 115.10 | 55.89 | 1.42% | 90.1% of 192 | 69.36 | 136.07 | 77.16 | 2.43% | 96.9% of 192 | 29.06 |
| IS | positive | call spread | 64 | -66.99 | 144.72 | -51.56 | -2.36% | 81.6% of 190 | -39.37 | 169.70 | -31.65 | -1.39% | 90.0% of 190 | 27.62 |
| IS | positive | iron condor | 64 | -28.25 | 203.13 | 2.63 | -1.00% | 76.8% of 190 | 28.27 | 300.08 | 43.71 | 1.09% | 87.4% of 190 | 56.52 |
| IS | mild negative | put spread | 30 | 69.93 | 148.84 | 85.53 | 2.47% | 90.0% of 90 | 78.75 | 168.72 | 86.55 | 2.78% | 96.7% of 90 | 8.82 |
| IS | mild negative | call spread | 30 | -36.85 | 162.18 | -21.25 | -1.28% | 84.4% of 90 | -80.18 | 184.61 | -72.38 | -2.86% | 88.9% of 90 | -43.33 |
| IS | mild negative | iron condor | 30 | 33.08 | 269.88 | 64.28 | 1.35% | 81.1% of 90 | -1.43 | 354.87 | 14.17 | -0.01% | 85.6% of 90 | -34.50 |
| IS | deep negative | put spread | 13 | -308.89 | 165.77 | -293.29 | -10.87% | 74.4% of 39 | -204.60 | 198.64 | -196.80 | -7.12% | 84.6% of 39 | 104.29 |
| IS | deep negative | call spread | 13 | -123.15 | 168.57 | -107.55 | -4.45% | 84.6% of 39 | -95.63 | 209.66 | -87.83 | -3.43% | 89.7% of 39 | 27.52 |
| IS | deep negative | iron condor | 13 | -432.02 | 202.20 | -400.82 | -16.26% | 64.1% of 39 | -300.23 | 399.73 | -284.63 | -11.17% | 74.4% of 39 | 131.79 |
| IS | all days | put spread | 107 | 6.18 | 121.82 | 21.78 | 0.22% | 88.2% of 321 | 38.71 | 151.01 | 46.51 | 1.37% | 95.3% of 321 | 32.53 |
| IS | all days | call spread | 107 | -65.37 | 154.24 | -49.86 | -2.31% | 82.8% of 319 | -57.65 | 176.99 | -49.90 | -2.05% | 89.7% of 319 | 7.72 |
| IS | all days | iron condor | 107 | -60.11 | 241.21 | -29.11 | -2.20% | 76.5% of 319 | -19.97 | 311.97 | -4.47 | -0.72% | 85.3% of 319 | 40.14 |

### 4. The 2x stop against holding to 14:30 (descriptive, no test)

The stop closes each spread (each side of a condor too) at mid at the first marked minute whose mid debit is ≥ 2x its mid entry credit, else at 14:30. Its win column is net ≥ 0 under the stop, not definition 3. Stopped counts spreads (condor sides).

| Sample | Structure | Days | 14:30 net mean | 14:30 net median | 14:30 gross mean | 14:30 win (def. 3) | Stop net mean | Stop net median | Stop gross mean | Stop net ≥ 0 | Stopped |
|---|---|---|---|---|---|---|---|---|---|---|---|
| OOS | put spread | 128 | -86.30 | 125.69 | -70.70 | 82.8% of 384 | -31.06 | 14.09 | -15.46 | 52.9% of 384 | 181 of 384 (47.1%) |
| OOS | call spread | 128 | -23.11 | 153.71 | -7.51 | 84.4% of 384 | -16.34 | 17.23 | -0.74 | 56.2% of 384 | 168 of 384 (43.8%) |
| OOS | iron condor | 128 | -109.41 | 209.27 | -78.21 | 72.9% of 384 | -47.41 | -60.05 | -16.21 | 24.2% of 384 | 349 of 768 (45.4%) |
| IS | put spread | 107 | 6.18 | 121.82 | 21.78 | 88.2% of 321 | 5.29 | 28.43 | 20.89 | 62.0% of 321 | 122 of 321 (38.0%) |
| IS | call spread | 107 | -65.37 | 154.24 | -49.86 | 82.8% of 319 | -9.95 | 24.31 | 5.56 | 60.5% of 319 | 126 of 319 (39.5%) |
| IS | iron condor | 107 | -60.11 | 241.21 | -29.11 | 76.5% of 319 | -5.58 | 12.63 | 25.43 | 38.6% of 319 | 248 of 638 (38.9%) |

### 5. Mid against natural fills, and the headline at natural (descriptive, no test)

Natural sells at the bid and buys at the ask on both ends. Mid − natural is the bid/ask cost a day would give back with fills at the far side; both fills pay the same fees, so it is the same gross or net. The natural win column is net ≥ 0 at natural, not definition 3.

| Sample | Structure | Days | Mid net mean | Mid net median | Mid gross mean | Mid net % of risk/trade | Mid win (def. 3) | Natural net mean | Natural net median | Natural gross mean | Natural net ≥ 0 | Cost $/day | Cost $/trade |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| OOS | put spread | 128 | -86.30 | 125.69 | -70.70 | -3.07% | 82.8% of 384 | -128.50 | 90.56 | -112.90 | 81.8% of 384 | 42.20 | 14.07 |
| OOS | call spread | 128 | -23.11 | 153.71 | -7.51 | -0.79% | 84.4% of 384 | -61.39 | 120.37 | -45.79 | 83.6% of 384 | 38.28 | 12.76 |
| OOS | iron condor | 128 | -109.41 | 209.27 | -78.21 | -4.14% | 72.9% of 384 | -189.35 | 143.16 | -158.15 | 70.8% of 384 | 79.94 | 26.65 |
| IS | put spread | 107 | 6.18 | 121.82 | 21.78 | 0.22% | 88.2% of 321 | -35.53 | 85.72 | -19.93 | 86.3% of 321 | 41.71 | 13.90 |
| IS | call spread | 107 | -65.37 | 154.24 | -49.86 | -2.31% | 82.8% of 319 | -107.59 | 116.20 | -92.09 | 81.5% of 319 | 42.23 | 14.16 |
| IS | iron condor | 107 | -60.11 | 241.21 | -29.11 | -2.20% | 76.5% of 319 | -143.43 | 168.62 | -112.43 | 72.7% of 319 | 83.32 | 27.95 |

### 6. MAE by structure and G bucket (descriptive, no test)

MAE is the worst marked mid P&L (gross) between entry and the 14:30 exit, over the traded entries; a condor sums its sides.

| Sample | Structure | G bucket | Days | Trades | Mean MAE $ | Median MAE $ | p10 MAE $ | Win (def. 3) |
|---|---|---|---|---|---|---|---|---|
| OOS | put spread | positive | 66 | 198 | -123.96 | -35.83 | -329.93 | 85.9% of 198 |
| OOS | put spread | mild negative | 48 | 144 | -149.04 | -59.33 | -507.10 | 82.6% of 144 |
| OOS | put spread | deep negative | 14 | 42 | -217.00 | -57.32 | -733.86 | 69.0% of 42 |
| OOS | call spread | positive | 66 | 198 | -146.38 | -48.84 | -470.75 | 78.8% of 198 |
| OOS | call spread | mild negative | 48 | 144 | -119.12 | -43.33 | -371.97 | 91.0% of 144 |
| OOS | call spread | deep negative | 14 | 42 | -138.31 | -25.36 | -622.60 | 88.1% of 42 |
| OOS | iron condor | positive | 66 | 198 | -204.04 | -94.63 | -654.28 | 69.7% of 198 |
| OOS | iron condor | mild negative | 48 | 144 | -197.18 | -123.59 | -526.00 | 80.6% of 144 |
| OOS | iron condor | deep negative | 14 | 42 | -291.24 | -159.28 | -833.36 | 61.9% of 42 |
| IS | put spread | positive | 64 | 192 | -90.94 | -19.61 | -222.89 | 90.1% of 192 |
| IS | put spread | mild negative | 30 | 90 | -109.81 | -59.54 | -316.10 | 90.0% of 90 |
| IS | put spread | deep negative | 13 | 39 | -186.81 | -47.19 | -802.55 | 74.4% of 39 |
| IS | call spread | positive | 64 | 190 | -128.45 | -39.13 | -394.47 | 81.6% of 190 |
| IS | call spread | mild negative | 30 | 90 | -144.79 | -30.03 | -451.99 | 84.4% of 90 |
| IS | call spread | deep negative | 13 | 39 | -188.61 | -50.41 | -665.33 | 84.6% of 39 |
| IS | iron condor | positive | 64 | 190 | -163.82 | -60.81 | -605.28 | 76.8% of 190 |
| IS | iron condor | mild negative | 30 | 90 | -180.57 | -79.48 | -511.82 | 81.1% of 90 |
| IS | iron condor | deep negative | 13 | 39 | -301.73 | -142.87 | -810.94 | 64.1% of 39 |

### 7. Skip counts by reason (descriptive, no test)

The 14:30 rows carry every entry skip; the other policies repeat them, so they list only the skips of their own (an entry that traded under 14:30). A condor's reason names the side that skipped it.

| Sample | Policy | Structure | Reason | 09:00 | 10:00 | 11:00 | Total |
|---|---|---|---|---|---|---|---|
| OOS | H3 managed | put spread | h3_skip | 0 | 0 | 30 | 30 |
| IS | 14:30 exit | call spread | no_wing_quote | 2 | 0 | 0 | 2 |
| IS | 14:30 exit | iron condor | call:no_wing_quote | 2 | 0 | 0 | 2 |
| IS | H3 managed | put spread | h3_skip | 0 | 0 | 17 | 17 |

### 8. Chosen short strikes' distance from spot (descriptive, no test)

Points between the short strike chosen at the entry and the entry spot, a check on UW's deltas; every entry that found a short, traded or not.

| Sample | Side | Entry | Strikes | Median pts | IQR pts |
|---|---|---|---|---|---|
| OOS | put | 09:00 | 128 | 58.9 | 47.9–76.2 |
| OOS | put | 10:00 | 128 | 48.2 | 40.0–63.8 |
| OOS | put | 11:00 | 128 | 40.6 | 32.5–52.7 |
| OOS | call | 09:00 | 128 | 44.7 | 36.8–59.4 |
| OOS | call | 10:00 | 128 | 37.2 | 30.4–51.9 |
| OOS | call | 11:00 | 128 | 32.2 | 26.3–44.6 |
| IS | put | 09:00 | 107 | 63.4 | 54.4–77.1 |
| IS | put | 10:00 | 107 | 53.6 | 45.4–65.1 |
| IS | put | 11:00 | 107 | 47.7 | 38.4–55.9 |
| IS | call | 09:00 | 107 | 46.7 | 39.2–60.3 |
| IS | call | 10:00 | 107 | 39.8 | 32.3–49.7 |
| IS | call | 11:00 | 107 | 34.3 | 27.3–45.1 |

### 9. Alignment sensitivity (descriptive, no test)

Traded 14:30 rows priced with the spot alignment (the headline) against the same mid prices without it. A row moves when its net P&L changes by more than 1 point ($100.00).

| Sample | Structure | Trades | Total aligned net $ | Total aligned gross $ | Total unaligned net $ | Total unaligned gross $ | Mean aligned net $/trade | Mean unaligned net $/trade | Mean aligned − unaligned | Moving > 1 pt |
|---|---|---|---|---|---|---|---|---|---|---|
| OOS | put spread | 384 | -11,046.71 | -9,049.91 | -9,419.30 | -7,422.50 | -28.77 | -24.53 | -4.24 | 4 |
| OOS | call spread | 384 | -2,958.20 | -961.40 | -2,829.30 | -832.50 | -7.70 | -7.37 | -0.34 | 0 |
| OOS | iron condor | 384 | -14,003.96 | -10,010.36 | -12,248.60 | -8,255.00 | -36.47 | -31.90 | -4.57 | 4 |
| IS | put spread | 321 | 660.97 | 2,330.17 | 518.30 | 2,187.50 | 2.06 | 1.61 | 0.44 | 0 |
| IS | call spread | 319 | -6,994.16 | -5,335.36 | -7,053.80 | -5,395.00 | -21.93 | -22.11 | 0.19 | 0 |
| IS | iron condor | 319 | -6,431.99 | -3,114.39 | -6,635.10 | -3,317.50 | -20.16 | -20.80 | 0.64 | 0 |

### 10. Clipped closes (descriptive, no test)

A debit to close is clipped to [0, 10] points. Rows counts the rows with a clip (the per-row flags); the below-0 and above-10 columns count clip events, where a condor counts each clipped side and then its total.

| Sample | Policy | Structure | Rows | Rows clipped, mid | Rows clipped, natural | Events below 0, mid | Events above 10, mid | Events below 0, natural | Events above 10, natural |
|---|---|---|---|---|---|---|---|---|---|
| OOS | 14:30 exit | put spread | 384 | 90 | 5 | 87 | 3 | 0 | 5 |
| OOS | 14:30 exit | call spread | 384 | 95 | 5 | 94 | 1 | 0 | 5 |
| OOS | 14:30 exit | iron condor | 384 | 164 | 13 | 181 | 6 | 0 | 23 |
| OOS | 2x stop | put spread | 384 | 61 | 0 | 61 | 0 | 0 | 0 |
| OOS | 2x stop | call spread | 384 | 65 | 0 | 65 | 0 | 0 | 0 |
| OOS | 2x stop | iron condor | 384 | 123 | 0 | 126 | 0 | 0 | 0 |
| OOS | H3 managed | put spread | 384 | 70 | 1 | 69 | 1 | 0 | 1 |
| IS | 14:30 exit | put spread | 321 | 86 | 3 | 84 | 2 | 1 | 2 |
| IS | 14:30 exit | call spread | 321 | 75 | 4 | 75 | 0 | 0 | 4 |
| IS | 14:30 exit | iron condor | 321 | 150 | 8 | 159 | 3 | 1 | 13 |
| IS | 2x stop | put spread | 321 | 74 | 1 | 74 | 0 | 1 | 0 |
| IS | 2x stop | call spread | 321 | 67 | 1 | 66 | 1 | 0 | 1 |
| IS | 2x stop | iron condor | 321 | 134 | 2 | 140 | 1 | 1 | 1 |
| IS | H3 managed | put spread | 321 | 67 | 1 | 67 | 0 | 1 | 0 |

### 11. G buckets under a trailing 60-day cut on G_raw (descriptive, no test)

Point in time: each day's cut is the 12th percentile of G_raw over the 60 simulated days before it, and the buckets follow the G rules on G_raw. Days left out (fewer than 60 prior days): 60 (OOS 0, IS 60). Median cut over the days it covers: -0.1196. Day P&L held to 14:30 at mid.

| Sample | Trailing bucket | Structure | Days | Net mean $/day | Net median $/day | Gross mean $/day | Win (definition 3) |
|---|---|---|---|---|---|---|---|
| OOS | positive | put spread | 66 | -57.90 | 129.36 | -42.30 | 85.9% of 198 |
| OOS | positive | call spread | 66 | -99.64 | 141.93 | -84.04 | 78.8% of 198 |
| OOS | positive | iron condor | 66 | -157.54 | 202.45 | -126.34 | 69.7% of 198 |
| OOS | mild negative | put spread | 43 | -135.36 | 124.08 | -119.76 | 79.8% of 129 |
| OOS | mild negative | call spread | 43 | 50.17 | 165.96 | 65.77 | 89.9% of 129 |
| OOS | mild negative | iron condor | 43 | -85.16 | 218.07 | -53.96 | 76.7% of 129 |
| OOS | deep negative | put spread | 19 | -73.94 | 125.16 | -58.34 | 78.9% of 57 |
| OOS | deep negative | call spread | 19 | 76.87 | 160.42 | 92.47 | 91.2% of 57 |
| OOS | deep negative | iron condor | 19 | 2.93 | 208.68 | 34.13 | 75.4% of 57 |
| IS | positive | put spread | 33 | 78.35 | 115.77 | 93.95 | 94.9% of 99 |
| IS | positive | call spread | 33 | -226.26 | 122.42 | -210.98 | 73.2% of 97 |
| IS | positive | iron condor | 33 | -150.92 | 180.89 | -120.35 | 70.1% of 97 |
| IS | mild negative | put spread | 10 | 151.62 | 156.80 | 167.22 | 100.0% of 30 |
| IS | mild negative | call spread | 10 | -190.72 | 149.33 | -175.12 | 76.7% of 30 |
| IS | mild negative | iron condor | 10 | -39.10 | 253.18 | -7.90 | 80.0% of 30 |
| IS | deep negative | put spread | 4 | -518.87 | 128.84 | -503.27 | 75.0% of 12 |
| IS | deep negative | call spread | 4 | -305.07 | 154.21 | -289.47 | 75.0% of 12 |
| IS | deep negative | iron condor | 4 | -823.86 | -641.10 | -792.66 | 50.0% of 12 |

G_norm bucket (rows) against the trailing bucket (columns), over the days the trailing cut covers:

| Sample | G_norm bucket | Trailing positive | Trailing mild negative | Trailing deep negative | Trailing missing |
|---|---|---|---|---|---|
| OOS | positive | 66 | 0 | 0 | 0 |
| OOS | mild negative | 0 | 39 | 9 | 0 |
| OOS | deep negative | 0 | 4 | 10 | 0 |
| OOS | changed: 13 of 128 |  |  |  |  |
| IS | positive | 33 | 0 | 0 | 0 |
| IS | mild negative | 0 | 10 | 3 | 0 |
| IS | deep negative | 0 | 0 | 1 | 0 |
| IS | changed: 3 of 47 |  |  |  |  |

### 12. The old-study port (descriptive, no test)

The old study's whole-day G (its `gex_pm1pct_b`, rebuilt from the tape) called a day deep negative at ≤ -0.15. It used the whole session, so it was not knowable at the open; it never splits a result. The day lists are in the companion.

| Sample | Days | With whole-day G | Whole-day deep (≤ -0.15) | G_norm deep | Both | Sign agreement, G_raw vs whole-day G |
|---|---|---|---|---|---|---|
| OOS | 128 | 128 | 25 | 14 | 9 | 109 of 128 (85.2%) |
| IS | 107 | 107 | 12 | 13 | 7 | 99 of 107 (92.5%) |

### 13. Settlement-gap exposure (descriptive, no test)

Settlement uses the tape's last SPX print before 15:00, not the official PM settlement (spec open question 7). The gap matters only for a spread that finishes within 1 point of a short strike; these are counted here, and listed in the companion.

| Sample | Structure | Traded, held to settlement | Within 1 pt of a short strike | Share |
|---|---|---|---|---|
| OOS | put spread | 384 | 5 | 1.3% |
| OOS | call spread | 384 | 2 | 0.5% |
| OOS | iron condor | 384 | 7 | 1.8% |
| IS | put spread | 321 | 3 | 0.9% |
| IS | call spread | 319 | 4 | 1.3% |
| IS | iron condor | 319 | 7 | 2.2% |

### 14. Data-quality counts (descriptive, no test)

Where the quotes from trades fall short, in counts and rates. A stale exit leg's latest usable quote before the exit is over 5 minutes old; it closes on it anyway. An unshifted leg is one the spot alignment could not move (no spot, trade spot or delta); a large shift moves a leg's quote more than 0.5 point. A minute with a stale quote on an open side is unmarked, so the MAE and the stop skip it. Each row count is of rows with at least one such leg.

Exits and marks, over the traded rows of the policies that close on quotes:

| Sample | Policy | Structure | Traded rows | Stale exit leg | Exit leg unshifted | Exit shift > 0.5 pt | Marked minutes | Unmarked minutes | Unmarked share | Unshifted legs in marks |
|---|---|---|---|---|---|---|---|---|---|---|
| OOS | 14:30 exit | put spread | 384 | 11 (2.9%) | 0 (0.0%) | 12 (3.1%) | 103,411 | 269 | 0.3% | 0 |
| OOS | 14:30 exit | call spread | 384 | 20 (5.2%) | 0 (0.0%) | 5 (1.3%) | 103,261 | 419 | 0.4% | 0 |
| OOS | 14:30 exit | iron condor | 384 | 31 (8.1%) | 0 (0.0%) | 17 (4.4%) | 102,992 | 688 | 0.7% | 0 |
| OOS | 2x stop | put spread | 384 | 9 (2.3%) | 0 (0.0%) | 0 (0.0%) | 64,001 | 230 | 0.4% | 0 |
| OOS | 2x stop | call spread | 384 | 17 (4.4%) | 0 (0.0%) | 2 (0.5%) | 67,592 | 382 | 0.6% | 0 |
| OOS | 2x stop | iron condor | 384 | 26 (6.8%) | 0 (0.0%) | 2 (0.5%) | 97,842 | 612 | 0.6% | 0 |
| OOS | H3 managed | put spread | 354 | 10 (2.8%) | 0 (0.0%) | 5 (1.4%) | 80,344 | 233 | 0.3% | 0 |
| IS | 14:30 exit | put spread | 321 | 12 (3.7%) | 0 (0.0%) | 2 (0.6%) | 86,369 | 301 | 0.3% | 0 |
| IS | 14:30 exit | call spread | 319 | 6 (1.9%) | 0 (0.0%) | 1 (0.3%) | 85,871 | 139 | 0.2% | 0 |
| IS | 14:30 exit | iron condor | 319 | 18 (5.6%) | 0 (0.0%) | 3 (0.9%) | 85,570 | 440 | 0.5% | 0 |
| IS | 2x stop | put spread | 321 | 11 (3.4%) | 0 (0.0%) | 2 (0.6%) | 61,308 | 281 | 0.5% | 0 |
| IS | 2x stop | call spread | 319 | 6 (1.9%) | 0 (0.0%) | 1 (0.3%) | 60,261 | 137 | 0.2% | 0 |
| IS | 2x stop | iron condor | 319 | 17 (5.3%) | 0 (0.0%) | 2 (0.6%) | 83,160 | 418 | 0.5% | 0 |
| IS | H3 managed | put spread | 304 | 12 (3.9%) | 0 (0.0%) | 0 (0.0%) | 70,750 | 300 | 0.4% | 0 |

Entries, each once, traded or skipped. An old-delta drop is a strike the short search passed over only because its delta was over 5 minutes old, counted on the structure's own sides (both for a condor):

| Sample | Structure | Entries | Traded | Entry leg unshifted | Entry shift > 0.5 pt | Entries with an old-delta drop | Strikes dropped |
|---|---|---|---|---|---|---|---|
| OOS | put spread | 384 | 384 | 0 (0.0%) | 0 (0.0%) | 1 (0.3%) | 1 |
| OOS | call spread | 384 | 384 | 0 (0.0%) | 0 (0.0%) | 0 (0.0%) | 0 |
| OOS | iron condor | 384 | 384 | 0 (0.0%) | 0 (0.0%) | 1 (0.3%) | 1 |
| IS | put spread | 321 | 321 | 0 (0.0%) | 1 (0.3%) | 0 (0.0%) | 0 |
| IS | call spread | 321 | 319 | 0 (0.0%) | 0 (0.0%) | 0 (0.0%) | 0 |
| IS | iron condor | 321 | 319 | 0 (0.0%) | 1 (0.3%) | 0 (0.0%) | 0 |

## Notes

- Plots, in `ml/plots/spread-regime/`: `cumulative-day-pnl-by-g-bucket.png`, `day-pnl-distribution-by-g-bucket.png`, `hold-1430-vs-settlement.png`. Like the tables they read the tracked days (Setup) and carry no dated per-day value. The distribution plot and the cumulative plot both show undated per-day P&L: the distribution plot as its points, and the cumulative plot as each G bucket's steps over its own days. They leave out any group of fewer than 3 days, and a group with no days draws no bar. The dated curve over every day sits beside the local companion, never in git.
- The plots mirror the dark rcParams and `save()` of `ml/src/visualize.py` rather than import it: from `ml/` its bare `from utils import ...` fails, and it pulls in that module's database loaders.
- Quotes come from trades, not a quote feed, so a leg's NBBO is only as fresh as its last trade; strikes trust the tape's deltas (section 8).
- One year, mostly one volatility regime; the OOS window is about six months. Nothing here covers a 2022-style bear market.
