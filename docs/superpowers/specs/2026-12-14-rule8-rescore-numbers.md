# Analyze prompt: correct the flow accuracy figures to the December rescore

**Goal:** the analyze prompt, its worked examples and the trading-workflow guide stop quoting the April flow-accuracy figures, which were scored on the sign of NCP alone, and state the December 2026 rescore instead. Claims the rescore contradicts are removed. The rule logic and the weights don't change.

Status: draft rev 7, 2026-12-15. Two adversarial reviews (the cap); the author findings of both are settled below. Phase 1 is committed on the branch (`dee70b3bf`, fix rounds `ce5ed04c6` and `3c0afa408`). Rev 5 records the owner's 2026-12-15 decision to compare each figure with chance, about 50%, instead of 56% (Decision 2), which follows from the Q7 lean check. Rev 6 takes the wording findings of the fix round 2 reviews. Q4 waits on the owner, with its default in use. Q6 is decided (2026-12-15): rescore against the 9:00 price before shipping. Rev 7 adds Phase 3, the owner's choice to lead with the 9:00 figures and drop the "anti-signal" wording.

- **Scope:** the owner chose it on 2026-12-14 from three options: "numbers plus the false claims, weights untouched". The fuller rework of the prompt stays with the owner (memory `analyze-prompt-owner-rework`).
- **Frame:** the owner approved the 156-day frame for these numbers after seeing it beside the 22-day labeled frame. That settles Q7 of the flow-sign spec (`2026-12-14-flow-sign-readers.md`), which left that choice to the owner.
- **Worktree:** `.worktrees/rule8-rescore`, branch `fix/rule8-rescore`.

## Background

The flow-sign spec fixed the readers so that a UW premium source's side is the sign of NCP − NPP. The rescore under the fixed rule:

- **Frame:** 156 trading days, 2026-02-11 to 2026-12-11 (eda's `load_data_eda`). Each source is read at 9:00 AM CT (checkpoint t1, 10:00 ET) and checked against whether SPX settled above or below its open.
- **Intervals:** Wilson 95%.
- **Chance:** SPX settled up on 56% of the 156 days, but no source called "up" every day. Each called up on 47–57% of the days it was scored on, so a call with no information would have scored about 50% for every source (Q7, Decision 2). Each figure is compared with that.
- **Where it lives:** the local report `docs/tmp/flow-sign-rescore-2026-12-14.md` in the main checkout (`F:/dev/strike-calculator`). It is git-ignored and holds aggregates only. A second copy sits in the `flow-sign` worktree's `docs/tmp/`.

| Source       | Prompt today (36 days, April, NCP alone) | Rescore (156 days, NCP − NPP)                   |
| ------------ | ---------------------------------------- | ----------------------------------------------- |
| Market Tide  | 61%                                      | 96/156 = 62% [54–69]                            |
| QQQ Net Flow | 61%, "highest directional accuracy"      | 87/156 = 56% [48–63]                            |
| SPY Net Flow | 47%                                      | 87/156 = 56% [48–63]                            |
| SPY ETF Tide | 59%                                      | 25/45 = 56% [41–69]                             |
| QQQ ETF Tide | 59%                                      | 28/45 = 62% [48–75]                             |
| 0DTE Index   | 50%                                      | 21/43 = 49% [35–63]                             |
| SPX Net Flow | 31%, anti-signal                         | 63/156 = 40% [33–48], the same under both rules |

- **ETF Tides:** they score on only 45 days. On 111 days both NCP and NPP are stored as zero (memory `flow-data-live-bugs`, F15), and the fixed rule makes no call on those days.
- **VIX:** the rescore does not split by VIX. It loads from Neon, which was asleep when this spec was written.

## Decisions

1. **Numbers and false claims only.** Every accuracy figure in the two prompts, the three worked examples and the guide changes to the rescore or is cut. The figures are stated once, with their frame, in Rule 8, and the other prompt passages refer to Rule 8. These claims are deleted:
   - "highest directional accuracy", "highest-tier reliable source", "second-strongest reliable source";
   - "4 reliable sources" and "Four reliable sources" in the entry example (C5, C6);
   - "almost always right", "almost always more reliable";
   - "consistently reliable";
   - "consensus … ~61%";
   - the pair ranking "(61% + 61%)" and "Market Tide + QQQ is the strongest pair";
   - "ML-validated", in all four places it appears. Each place now points at the set it meant, criterion 2's sources: E10 and E13 drop the word, E12 says "criterion 2", and E14 names the sources. None says "the Rule 8 sources", because Rule 8 includes SPX Net Flow, which criterion 2 says not to rely on.
2. **Each figure is compared with chance, about 50%, in plain words.** The owner chose this on 2026-12-15, after the Q7 lean check.
   - **Why 50%:** a call with no information, from a source that calls "up" on a share u of days, scores u × p + (1 − u) × (1 − p), where p is the up-day rate. Every source called up on 47–57% of the days it was scored on, so every source's bar is between 49.7% and 50.6%. These shares and bars come from the Q7 run, 158 days to 2026-12-15, not the 156-day frame of the figures. Two days move a full-coverage source's share by about 1 point at most and an ETF Tide's by about 3; the worst case, QQQ ETF Tide at 60% up-calls with its up-day rate moved to 56%, gives a bar of 0.6 × 0.56 + 0.4 × 0.44 = 51.2%, still about 50%.
   - **Why not 56%:** revs 3 and 4 compared each figure with 56%, the score of a source that calls up every day. None of these sources does that, so 56% was the wrong bar. It made QQQ and SPY Net Flow read as no information, when both sit about 6 points above chance (Fisher p 0.15, not significant).
   - **Wording:** Market Tide is "more than 10 points above chance" (+10.1 on the 158-day run, about +10.9 on the 156-day frame; rev 6, because "about 10" beside a printed 62% and a stated 50% reads as understating 12); QQQ and SPY Net Flow are "slightly above chance, within what luck can produce"; SPX Net Flow is "about 10 points below chance". The prompt doesn't claim that a source "adds no direction", because one sample doesn't show that.
   - **No up-day rate in the prompt.** With 56% no longer the bar, the prompt doesn't state it, and rev 3's clause "a yardstick for these figures, not a lean for today's direction" goes with it. A model weighing PCS against CCS on mixed flow could read a stated up-day rate as a lean.
3. **Unchanged:**
   - the weights (Market Tide 30%, QQQ 25%, ETF Tide 20%, SPY 15%, SPX 10%), including the copy in the opening `Apply Rule 8 weighting (…)` line;
   - the VIX 25+ exception and Rule 10's override;
   - the NCP-only close triggers;
   - the "ANTI-SIGNAL" term (superseded by Phase 3: scored from 9:00, SPX Net Flow is within chance, and the owner dropped the term on 2026-12-15);
   - every instruction about what to do with a source, including "do not use for direction" on SPY Net Flow and the 0DTE Index, "When Market Tide and QQQ Net Flow agree: HIGH confidence", and "use them as a core signal" for the ETF Tides. Q4 asks the owner about the last two.
4. **The SPX "at VIX < 25" qualifiers stay.** Rule 8 now says its figures cover all VIX levels together.
5. **The worked examples lose their accuracy clauses and two "reliable" labels; nothing new is written in.** The four clauses and the word "reliable" in two places are cut, as on 2026-09-30 and 2026-12-07. Writing in the new figures would make the examples quote numbers their sessions never saw. Q5 offers the alternative. (Q8, owner, 2026-12-15: three more entry passages that called the four confirming flow sources "reliable" are reworded to count them, C7–C9. They gain no figure and no claim.)

## Phase 1: the two prompts

Every edit is a substring replacement in a template literal. Line numbers are as of `8d0fd6eaa` and are a guide only; match on the text.

### `api/_lib/analyze-prompts.ts`, `SYSTEM_PROMPT_PART1`

**E1. SPX Net Flow section (~154)**

Old:

> IMPORTANT — SPX Net Flow directional accuracy: Backtesting across 36 labeled days shows SPX Net Flow predicts settlement direction only 31% of the time (statistically significant anti-signal).

New:

> IMPORTANT — SPX Net Flow directional accuracy: Rescored on 156 trading days (see Rule 8), SPX Net Flow called the settlement direction only 40% of the time (95% interval 33–48%, below even a coin flip: an anti-signal).

The sentence after it ("This is because SPX options are heavily institutional …") is unchanged.

**E2. Same section (~157)**

Old:

> - Market Tide is almost always more reliable for direction (61% vs 31%).

New:

> - Market Tide has the better directional record (62% vs 40%; see Rule 8).

The sentence after it ("Trust Market Tide over SPX in the default regime (VIX < 25).") is unchanged.

**E3. Same section (~162)**

Old:

> SPY flow is closer to a coin flip (47%) for direction.

New:

> SPY flow scored 56% for direction, slightly above chance but not clearly an edge (Rule 8).

**E4. Delta flow section (~202)**

Old:

> SPX Net Flow is a known anti-signal for direction at VIX < 25 (31% accuracy).

New:

> SPX Net Flow is a known anti-signal for direction at VIX < 25 (40% accuracy; see Rule 8).

**E5. Rule 8 (~664–677)**

Replace everything from `Backtested directional accuracy across 36 labeled trading days` through the line `- SPX Net Flow: 31% accurate (ANTI-SIGNAL — systematically wrong on direction)` with:

> Directional accuracy, rescored in December 2026 on 156 trading days (February–December 2026): each source's side at 9:00 AM CT, set by net call premium minus net put premium, against whether SPX settled above or below its open. Each source called "up" on about half of the days it was scored on, so a source with no information would have scored about 50%; compare each figure with that. The figures cover all VIX levels together; none is split by VIX.
>
> - Market Tide: 62% (95% interval 54–69%) — more than 10 points above chance; the only source whose interval sits wholly above 50%
> - QQQ Net Flow: 56% (48–63%) — slightly above chance, within what luck can produce
> - SPY Net Flow: 56% (48–63%) — slightly above chance, within what luck can produce; do not use for direction
> - SPY ETF Tide: 56% (41–69%) and QQQ ETF Tide: 62% (48–75%), scored on only 45 of the 156 days — too few days to judge
> - 0DTE Index: 49% (35–63%), scored on only 43 of the 156 days — too few days to judge; do not use for direction
> - SPX Net Flow: 40% (33–48%) — ANTI-SIGNAL: about 10 points below chance, wrong on direction more often than right

(Rev 5: revs 3 and 4 compared each figure with 56%, the score of always calling up, and Rule 8 said the 56% was "a yardstick, not a lean". Decision 2 gives the change. "The only source whose interval sits wholly above 50%" holds across all seven: QQQ ETF Tide's interval starts at 48%. Rev 6: rev 5's frame said "about half of those days", which reads as the 156 days, while the ETF Tides and the 0DTE Index were scored on only 43–45 of them; and Market Tide's "about 10" became "more than 10" (Decision 2).)

In the weighting list that follows:

- `1. Market Tide (30%) — broad market context, consistently reliable` becomes `1. Market Tide (30%) — broad market context; the best directional record of the sources scored on all 156 days`.
- `2. QQQ Net Flow (25%) — highest directional accuracy` becomes `2. QQQ Net Flow (25%)`.
- In item 5, delete the sentence `When SPX Net Flow contradicts the other sources, the other sources are almost always right. ` and keep the sentences around it.

The four `When …` lines after the list are unchanged (Q4).

**E6. Rule 10 (~699)**

Old:

> SPX Net Flow is a confirmed anti-signal for settlement direction at VIX < 25 (31% accuracy across 36 labeled days).

New:

> SPX Net Flow is an anti-signal for settlement direction at VIX < 25 (40% accuracy across 156 days; see Rule 8).

**E7. Rule 10 (~702)**

Old:

> The consensus sources are right ~61% of the time; SPX is right ~31% of the time.

New:

> SPX calls the settlement direction only 40% of the time (Rule 8).

**E8. Rule 10, two-signal partial divergence (~709)**

Old:

> SPX is already weighted at 10% and has 31% directional accuracy — even partial disagreement from more reliable sources should override it. Flag as MODERATE confidence and note which sources are confirming — Market Tide + QQQ is the strongest pair (61% + 61%), Market Tide + SPY is weaker (61% + 47%).

New:

> SPX is already weighted at 10% and has 40% directional accuracy (Rule 8) — even partial disagreement from the other sources should override it. Flag as MODERATE confidence and note which sources are confirming.

### `api/_lib/analyze-prompts.ts`, `SYSTEM_PROMPT_PART2`

**E9. ETF Tide divergence (~1129)**

Old:

> Both SPY and QQQ ETF Tide have 59% directional accuracy — use them as a core signal alongside Market Tide and QQQ Net Flow, not just a tiebreaker.

New:

> Their directional accuracy can't be judged yet: they were scored on only 45 of 156 days (Rule 8). Use them as a core signal alongside Market Tide and QQQ Net Flow, not just a tiebreaker.

**E10. directionalOpportunity criterion 2 (~1163)**

Old:

> 2. Directional flow agreement from ML-validated sources: … NOTE: For directional conviction, do NOT rely on SPX Net Flow — ML validation across 36 sessions shows it predicts settlement direction only 31% of the time (anti-signal). The reliable directional sources are QQQ Net Flow (61%), Market Tide (61%), SPY ETF Tide (59%), QQQ ETF Tide (59%).

New (the `…` part, "Market Tide + at least 2 of (QQQ Net Flow, SPY ETF Tide, QQQ ETF Tide) agree on direction at MODERATE+ confidence.", is unchanged):

> 2. Directional flow agreement: … NOTE: For directional conviction, do NOT rely on SPX Net Flow — rescored on 156 days, it calls the settlement direction only 40% of the time (anti-signal; Rule 8). Of the sources this check names, only Market Tide (62%) has a 95% interval wholly above 50%; QQQ Net Flow (56%) is only slightly above chance, and the ETF Tides were scored on only 45 days, too few to judge (Rule 8).

(Rev 4: the first wording said "only Market Tide (62%) scored above the 56%". That was false, because the check also names QQQ ETF Tide, which Rule 8 prints at 62% on 45 days. Both Phase 1 reviews caught it. Rev 5: rev 4's "beat the 56% that always calling up scored over all 156 days" could be read with "over all 156 days" attached to the 56%, which left it false again; the prompt review caught that. Rev 5 drops the 56% comparison (Decision 2) and states a fact that holds for every source the check names, ETF Tides included. Rev 6 adds "95%", because the nearest mention of the interval's level is in Rule 8, about 500 lines earlier.)

The sentence after it changes one word. "This weighting applies ONLY to directionalOpportunity — Rule 8 credit spread weighting is unchanged." becomes "This source set applies ONLY to directionalOpportunity — Rule 8 credit spread weighting is unchanged." The figure list that "This weighting" pointed back to is gone; the sentence still says that criterion 2's choice of sources doesn't change Rule 8.

**E12. directionalOpportunity, recommendation format (~1170)**

Old:

> - Direction (LONG CALL vs LONG PUT) based on ML-validated flow sources + gamma acceleration

New:

> - Direction (LONG CALL vs LONG PUT) based on the criterion 2 flow sources + gamma acceleration

**E13. directionalOpportunity, review-mode note (~1177)**

Old:

> [which ML-validated sources confirmed,

New:

> [which sources confirmed,

**E14. Output schema example (~1398)**

Old:

> "entryTiming": "Now — ML-validated flow sources aligned for 2+ hours with no reversal signals",

New:

> "entryTiming": "Now — Market Tide, QQQ Net Flow and SPY ETF Tide aligned for 2+ hours with no reversal signals",

"Criterion 2" in E12 is the numbered item E10 edits, in the list "Populate directionalOpportunity ONLY when ALL of the following are met". E13 and E14 are text the model writes out. E13's goes into the stored lessons, and E14's is an example value the model copies almost word for word. So neither uses the prompt-internal "criterion 2" (rev 4). E14 names the three sources the example's own `reasoning` line names.

Ruling (rev 4): E8 keeps "the other sources". The prompt review said this widens the set of confirming sources to SPY and the 0DTE Index. The old text already counted SPY: it ranked "Market Tide + SPY" as a weaker pair. Under both the old and new figures, every other source scored above SPX. Narrowing E8 to Market Tide, QQQ and ETF Tide would change an instruction (Decision 3).

(There is no E11 in this file; E11 is the plot prompt below.)

### `api/_lib/plot-analysis-prompts.ts`, the `flow_reliability` analysis guidance

**E11**

Old:

> (2) whether SPX Net Flow is still an anti-signal when scored on NCP - NPP; the live prompt weights it at 10% and gives it 31% accuracy, and both figures come from the older scoring on the sign of NCP alone, so a gap between them and this plot can be the change of method or of sample, not a change in the market, (3) the ranking order — does it match Rule 8 weighting (Market Tide 30%, QQQ 25%, ETF Tide 20%, SPY 15%, SPX 10%), which came from the same NCP-alone scoring? If a low-weighted source is outperforming, the weights should be reconsidered,

New:

> (2) whether SPX Net Flow is still an anti-signal when scored on NCP - NPP; the live prompt gives it 40% accuracy, rescored on NCP - NPP over 156 days of settlement against the open, while this plot scores only the labeled days, so a gap between them can be the sample, not a change in the market, (3) the ranking order — does it match Rule 8 weighting (Market Tide 30%, QQQ 25%, ETF Tide 20%, SPY 15%, SPX 10%)? Those weights came from the older NCP-alone scoring and were kept when the accuracy figures were rescored. If a low-weighted source is outperforming, the weights should be reconsidered,

Item (4) is unchanged. "Only the labeled days" holds: `plot_flow_reliability` in `ml/src/visualize.py` keeps the rows with a `settlement_direction`, which comes from the `day_labels` join in `load_data_viz`.

### Phase 1 tests (same commit as the edits)

- `api/__tests__/analyze-prompts.test.ts`:
  - `DIRECTIONAL_CHECK_LINE` changes to the full E10 line.
  - The comment above it ("The :1144 directional check is NOT changed by the range-risk work …") is rewritten. It now says the check's rule (Market Tide plus 2 of 3) is unchanged, and that its figures were rescored on 2026-12-14.
  - The test `leaves the directional check exactly as it was` is renamed to `keeps the directional check's rule, with the rescored figures`. Its body and comment are unchanged.
  - A new `describe` checks that the prompt (`PROMPT`, PART1 + PART2) contains none of these:
    - the bare figures `31%`, `47%`, `59%`, `61%`. At `8d0fd6eaa` they occur in `analyze-prompts.ts` only on the lines E1–E10 rewrite, so a skipped edit (E4, say, or one line of E5) fails the test;
    - `36 labeled`, `36 sessions`;
    - `highest directional accuracy`, `consistently reliable`;
    - `almost always right`, `almost always more reliable`, `strongest pair`;
    - `ML-validated`;
    - (rev 5) `always calling up`, `settled up on 56%` and `yardstick`, so the 56% bar of revs 3 and 4 and their "a yardstick for these figures, not a lean" clause can't come back anywhere in the prompt. These three are this rescore's own retired wording, not pre-rescore claims, so they sit in their own `it.each`, titled `does not bring back the 56% always-up bar: "%s"` (rev 6).
  - It also checks that the prompt contains the E5 frame sentence and each E5 source line.
  - It checks that the weights are unchanged: the opening `Apply Rule 8 weighting (Market Tide 30%, QQQ Net Flow 25%, ETF Tide 20%, SPY 15%, SPX 10%)` line and the five weighting items' percentages.
- `api/__tests__/plot-analysis-prompts.test.ts`:
  - The test `flow_reliability guidance asks whether SPX Net Flow is still an anti-signal on NCP - NPP, and says the live 10% and 31% came from the NCP-alone scoring` is renamed to say the live 40% is the 156-day rescore. Its comment changes the same way. Its first `toContain` and its `not.toMatch(/confirmed/i)` are unchanged. Its second and third `toContain` become these E11 substrings:
    - `the live prompt gives it 40% accuracy, rescored on NCP - NPP over 156 days of settlement against the open`;
    - `while this plot scores only the labeled days, so a gap between them can be the sample, not a change in the market`.
  - The test `flow_reliability guidance ties the Rule 8 weights to the same NCP-alone scoring` keeps its intent and is renamed `flow_reliability guidance says the Rule 8 weights came from the older NCP-alone scoring and were kept` (rev 4). Its `toContain` becomes `does it match Rule 8 weighting (Market Tide 30%, QQQ 25%, ETF Tide 20%, SPY 15%, SPX 10%)? Those weights came from the older NCP-alone scoring and were kept when the accuracy figures were rescored.`
  - The test `pairs no Market Tide with a 61% figure …` is unchanged and must still pass.
- Any other test that asserts a replaced string. Grep `api/__tests__` and `src` for each Old text before editing.

### Phase 1 files

- `api/_lib/analyze-prompts.ts`
- `api/_lib/plot-analysis-prompts.ts`
- `api/__tests__/analyze-prompts.test.ts`
- `api/__tests__/plot-analysis-prompts.test.ts`

## Phase 2: the worked examples and the guide

### `api/_lib/analyze-calibration.ts`

The examples are escaped JSON on lines 133 (`ENTRY_RAW`), 139 (`MIDDAY_RAW`) and 145 (`REVIEW_RAW`). Each cut below is plain text with no quote or backslash in it, so a substring replacement is safe. The `"signal"` and `"confidence"` of each note stay.

| Cut | Example | Note                   | Old                                                                                         | New                                                                                |
| --- | ------- | ---------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| C1  | entry   | `qqqNetFlow`           | ` QQQ has 61% directional accuracy — highest-tier reliable source confirming bearish.`      | (nothing)                                                                          |
| C2  | midday  | `qqqNetFlow`           | ` 61% directional accuracy — second-strongest reliable source.`                             | (nothing)                                                                          |
| C3  | midday  | `spyNetFlow`           | ` SPY-specific flow is a coin flip (47% accuracy).`                                         | (nothing)                                                                          |
| C4  | review  | `spxNetFlow`           | `Classic anti-signal confirmed again (31% directional accuracy).`                           | `Classic anti-signal confirmed again.`                                             |
| C5  | entry   | `reasoning`            | `Bearish flow consensus across 4 reliable sources (`                                        | `Bearish flow consensus across 4 sources (`                                        |
| C6  | entry   | an `observations` item | `Four reliable sources (Market Tide, QQQ, SPY ETF Tide, QQQ ETF Tide) all confirm bearish.` | `Four sources (Market Tide, QQQ, SPY ETF Tide, QQQ ETF Tide) all confirm bearish.` |

C5 and C6 cut a reliability label from QQQ and the ETF Tides, which Rule 8 now calls only slightly above chance and too few days to judge. The example is the text the model copies most closely.

After the cuts the notes read:

- C1: "… sustained for 85 minutes with zero reversals."
- C2: "… Monotonically bearish since open. Confirms bearish thesis."
- C3: "… Tiny magnitudes, near-zero signal. Neither confirms nor contradicts."

The `59% of 97-pt cone consumed` on line 133 is a cone figure, not a flow figure, and stays.

The header comment gets a third entry after the 2026-12-07 one: `Redacted 2026-12-14: four flow-accuracy clauses were cut (entry and midday qqqNetFlow, midday spyNetFlow, review spxNetFlow), and "reliable" was cut from two entry sentences naming the flow sources. They quoted or leaned on the April NCP-alone figures (61%, 47%, 31%) that the prompt's Rule 8 replaced with the December rescore.` After Q8 the entry gains a closing sentence, after the April-figures sentence so that "They" still means only the cut passages: `… the December rescore. On 2026-12-15 three more entry passages that called the non-SPX flow sources "reliable" were reworded to count them instead.`

~~The entry example's "PUT CREDIT SPREAD is wrong-direction against all reliable flow signals." stays.~~ Superseded by Q8 (owner, 2026-12-15): the entry example's three "reliable … signals" passages count the sources instead. "Reliable" there stood for "every flow source but SPX Net Flow", and cutting only the word would make the sentence false. The swap keeps SPX Net Flow out of the count and adds no claim. The four sources are the ones the example names throughout (Market Tide, QQQ, SPY ETF Tide, QQQ ETF Tide), each with negative NCP in the example.

| Swap | Where                                             | Old                                                  | New                                                               |
| ---- | ------------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------- |
| C7   | entry template prose, item 5 (`Structure: CCS`)   | `Not PCS because against all reliable flow signals.` | `Not PCS because against all 4 bearish flow sources.`             |
| C8   | entry template prose, item 6 (`Confidence: HIGH`) | `0 reliable signals contradict`                      | `0 of the 4 sources contradict (SPX Net Flow classed as hedging)` |
| C9   | `ENTRY_RAW`, `structureRationale`                 | `wrong-direction against all reliable flow signals.` | `wrong-direction against all 4 bearish flow sources.`             |

C7 and C9 both end in "against all reliable flow signals.", so each Old string keeps its leading words; check that each occurs exactly once. C9 sits in the escaped JSON and has no quote or backslash. C8 keeps the "0 … contradict" shape of the prompt's HIGH confidence definition ("zero primary signals at CONTRADICTS") and claims nothing about sources outside the four. A first wording, "SPX Net Flow alone contradicts", was wider than the example supports: its `spyNetFlow` note gives NCP +$11.6M and NPP +$1.2M, which lean up under NCP − NPP although the example labels SPY NEUTRAL (Phase 2 prompt review, 2026-12-15). "(SPX Net Flow classed as hedging)" restates the entry note's own classification of SPX; whether that classification agrees with Rule 10's VIX 25+ override is out of scope (see "Out of scope").

Two kinds of flow-source "reliable" stay, in the review example only: its singular "reliable signal" passages, which describe that session's Market Tide OTM reading, and its lesson "Market Tide OTM is more reliable than All-In" (template item 5(d) and `lessonsProposed`), which compares two views of one source. Neither labels QQQ, SPY or the ETF Tides, so neither sits against Rule 8's rescored figures. The gamma-wall "less reliable" notes are not about flow sources and stay too.

### `api/__tests__/analyze-calibration.test.ts`

A new `describe('calibration examples — no pre-rescore flow accuracy figures (2026-12-14)')`, in the pattern of the 2026-12-07 block:

- `it.each(MODES)`: the example matches neither `/\d+% (directional )?accuracy/` nor `/reliable sources?\b/i`, and contains no `coin flip`. The second pattern covers C1, C2, C5 and C6.
- (Q8) `it.each(MODES)`: the example doesn't match `/reliable (flow (signals?|sources?)|signals)\b/i`. It covers C7–C9 and also "reliable flow source(s)" and a singular "reliable flow signal", and it passes on the review example's singular "reliable signal" passages and its "more reliable than All-In" lesson.
- (Q8) The entry source-count test, titled `entry keeps its source counts and the passages that leave SPX Net Flow out of the count`, pins C9's `PUT CREDIT SPREAD is wrong-direction against all 4 bearish flow sources.`, C8's `0 of the 4 sources contradict (SPX Net Flow classed as hedging)` and C7's `Not PCS because against all 4 bearish flow sources.`, so a plain delete of any of them fails.
- (Q8) The comment in the `reliable sources?` test names the two kinds of flow-source "reliable" that stay, both in the review example, and why (see the paragraph after the C7–C9 table).
- `it.each` over the four cut notes: each keeps its signal and confidence, read through `rendered(mode).chartConfidence`. The values were read from the file at `8d0fd6eaa`:

| Mode   | Note         | signal   | confidence |
| ------ | ------------ | -------- | ---------- |
| entry  | `qqqNetFlow` | CONFIRMS | HIGH       |
| midday | `qqqNetFlow` | CONFIRMS | HIGH       |
| midday | `spyNetFlow` | NEUTRAL  | LOW        |
| review | `spxNetFlow` | BEARISH  | HIGH       |

The existing 16-key parse check in the 2026-12-07 block still covers each example's shape.

### `docs/TRADING_WORKFLOW.md`, Rule 8 and Rule 10 sections

**W1 (~125)**

Old:

> The prompt cites backtested directional accuracy across 36 labeled trading days (as of April 2026): QQQ Net Flow 61%, Market Tide 61%, SPY and QQQ ETF Tide 59%, 0DTE Index 50%, SPY Net Flow 47%, SPX Net Flow 31% (an anti-signal at VIX < 25).

New:

> The prompt cites directional accuracy rescored in December 2026 on 156 trading days: each source's side at 9:00 AM CT (net call premium minus net put premium) against SPX's settlement versus its open. Each source called "up" on about half of the days it was scored on, so chance is about 50%. (SPX settled up on 56% of the days, but 56% is the score of a source that always calls up, which none of these does.) Market Tide 62%, more than 10 points above chance; QQQ Net Flow and SPY Net Flow 56%, slightly above chance but within what luck can produce; SPX Net Flow 40%, about 10 points below chance (an anti-signal). The ETF Tides (56%, 62%) and the 0DTE Index (49%) were scored on only 43–45 days, too few to judge. The figures aren't split by VIX.

**W2 (~141)**

Old:

> (MODERATE confidence if only two agree; Market Tide + QQQ is the strongest pair)

New:

> (MODERATE confidence if only two agree)

The "Market Tide and QQQ agreeing = HIGH confidence" sentence at ~127 describes an instruction that stays (Decision 3) and is unchanged.

### Phase 2 files

- `api/_lib/analyze-calibration.ts`
- `api/__tests__/analyze-calibration.test.ts`
- `docs/TRADING_WORKFLOW.md`

## Phase 3: the 9:00 frame (owner decision 2026-12-15)

The owner chose to lead with the 9:00 figures (Q6 result), keep the 8:30-open figures as one sentence, and drop the "anti-signal" wording everywhere. The 30/25/20/15/10 weights, the VIX 25+ override and every instruction stay as they are (Decision 1). Figures: `docs/tmp/flow-rescore-900-2026-12-15.md`, frame B. One known limit: the day count falls from 156 to 152, because 6 of the 158 days have no 9:00 CT SPX bar. Each item below replaces the whole sentence or line it names.

### `api/_lib/analyze-prompts.ts`

- **E1** (`<spx_net_flow>`, the "IMPORTANT — SPX Net Flow directional accuracy" sentence and the "This is because" sentence after it): `IMPORTANT — SPX Net Flow directional accuracy: Rescored on 152 trading days (see Rule 8), SPX Net Flow called SPX's direction from 9:00 AM CT to settlement 45% of the time (95% interval 38–53%): no better than a coin flip, so it gives no directional signal. A likely reason: SPX options are heavily institutional — large block trades often represent dealer hedging or institutional positioning rather than a directional bet.`
- **E2**: `- Market Tide has the better directional record (56% vs 45% after 9:00 AM CT; see Rule 8). Trust Market Tide over SPX in the default regime (VIX < 25).`
- **E2b** (the "This is WHY SPX is an anti-signal" bullet): `- SPX options are heavily institutional (tax advantages, cash-settled, European-style). This is likely why SPX flow gives no directional signal — institutional hedging flow dominates.`
- **E3**: `- SPY options are a mix of retail and institutional. SPY flow scored 51% for direction after 9:00 AM CT, about at chance (Rule 8).`
- **E4** (delta flow section): `- SPX Net Flow is no better than chance for direction at VIX < 25 (45% after 9:00 AM CT across all VIX levels; see Rule 8). Delta flow is a different measure: it tracks exposure creation rather than premium direction, so use it as a normal confirmation layer regardless of VIX regime.`
- **E5, Rule 8 frame** (the "Directional accuracy, rescored…" line): `Directional accuracy, rescored in December 2026 on 152 trading days (February–December 2026): each source's side at 9:00 AM CT, set by net call premium minus net put premium, against whether SPX settled above or below its 9:00 AM CT price, the part of the day a trade entered at 9:00 can still capture. Each source called "up" on about half of the days it was scored on, so a source with no information would have scored about 50%; compare each figure with that. On this test no source's 95% interval sits wholly above or below 50%: none has shown a directional edge after 9:00, and none reliably points the wrong way. The figures cover all VIX levels together; none is split by VIX.`
- **E5, source lines** (all six, in this order):
  - `- Market Tide: 56% (95% interval 48–64%) — the best record of the sources scored on all 152 days, about 6 points above chance, within what luck can produce`
  - `- QQQ Net Flow: 49% (42–57%) — about at chance`
  - `- SPY Net Flow: 51% (43–59%) — about at chance; do not use for direction`
  - `- SPY ETF Tide: 59% (43–72%) and QQQ ETF Tide: 61% (46–74%), scored on only 41 of the 152 days — too few days to judge`
  - `- 0DTE Index: 42% (29–58%), scored on only 40 of the 152 days — too few days to judge; do not use for direction`
  - `- SPX Net Flow: 45% (38–53%) — about 5 points below chance, within what luck can produce: no directional signal either way`
- **E5b, new line** after the six source lines, before "Weighting hierarchy for structure selection:": `Scored instead against SPX's 8:30 AM CT open, Market Tide's and SPX Net Flow's calls sit further from 50% (61% and 41%, on the same days), because the 8:30–9:00 move, which the 9:00 flow already reflects, counts toward that score. That move is over before a 9:00 entry, so use the 9:00 figures above.`
- **Weighting item 1**: `1. Market Tide (30%) — broad market context; the best directional record of the sources scored on all 152 days`
- **Weighting item 5**: `5. SPX Net Flow (10%) — no better than chance for direction at VIX < 25. Do not let SPX Net Flow override a consensus from Market Tide + QQQ + ETF Tide.`
- **E6** (Rule 10, first sentence): `SPX Net Flow is no better than chance for settlement direction at VIX < 25 (45% after 9:00 AM CT across 152 days at all VIX levels; see Rule 8).` The rest of that line is unchanged.
- **E7** (Rule 10, consensus bullet, second sentence): `SPX Net Flow called SPX's direction after 9:00 AM CT only 45% of the time, no better than chance (Rule 8).`
- **E8** (Rule 10, two-signal partial divergence): `SPX is already weighted at 10% and is no better than chance for direction (45%; Rule 8) — even partial disagreement from the other sources should override it.` The sentence after it is unchanged.
- **E9** (ETF Tide section): `Their directional accuracy can't be judged yet: they were scored on only 41 of 152 days (Rule 8).`
- **E10** (directionalOpportunity criterion 2, the NOTE): `NOTE: For directional conviction, do NOT rely on SPX Net Flow — rescored on 152 days, it called SPX's direction after 9:00 AM CT only 45% of the time, no better than chance (Rule 8). The sources this check names have no proven edge after 9:00 either: Market Tide (56%) has the best record, but its 95% interval reaches below 50%; QQQ Net Flow (49%) is about at chance; and the ETF Tides were scored on only 41 days, too few to judge (Rule 8). This source set applies ONLY to directionalOpportunity — Rule 8 credit spread weighting is unchanged.`
- **E15** (the confidence "Flow vs gamma outranks MODERATE" bullet, its closing parenthesis): `(Rule 8: SPX Net Flow is no better than chance for direction)`.

Left as they are (Q4, kept instructions): "When Market Tide and QQQ Net Flow agree: HIGH confidence", "the remaining sources are more reliable", the VIX 25+ exception and Rule 10's VIX 25+ override.

### `api/_lib/plot-analysis-prompts.ts`, `flow_reliability`

- **E11**, point (2) of the guidance: `(2) where SPX Net Flow lands on this plot; this plot scores settlement direction against the open on the labeled days, while the live prompt scores each source against SPX's 9:00 AM CT price over 152 days (SPX Net Flow 45%, no better than chance), so the two figures differ by design: the open-based score also counts the 8:30–9:00 move that the 9:00 flow already reflects,`. The description's color legend ("red (<45%, anti-signal)") and point (4) name the plot's own color bands and stay as they are.

### `api/_lib/analyze-calibration.ts`

The six "anti-signal" passages keep that day's facts and drop the label. On each of those days, SPX Net Flow's NCP − NPP leaned against the day's move.

- **K1** (midday `spxNetFlow` note): `textbook anti-signal.` → `it pointed the wrong way.`
- **K2** (review, item (5)): `(5) SPX Net Flow anti-signal confirmed (` → `(5) SPX Net Flow pointed the wrong way and was correctly discounted (`
- **K3** (review lesson): `SPX NET FLOW ANTI-SIGNAL VALIDATED AGAIN:` → `SPX NET FLOW POINTED THE WRONG WAY:`
- **K4** (review `spxNetFlow` note): `Classic anti-signal confirmed again. NCP stayed` → `Pointed the wrong way: NCP stayed`
- **K5** (review, flow reversal): `SPX Net Flow anti-signal persisted (` → `SPX Net Flow kept pointing the wrong way (`
- **K6** (review template item (e)): `(e) SPX Net Flow anti-signal validated (` → `(e) SPX Net Flow pointed the wrong way and was correctly discounted (`

K2 and K6 sit under "Key signals that predicted the outcome" and "What worked". Without "and was correctly discounted", a source that pointed the wrong way would read as a signal to fade. The same example already says SPX was "correctly ignored per Rule 10" (K5) and got only 10% weight (K3). Added after the Phase 3 prompt review.

- **Header comment**: replace the 2026-12-15 sentence with `On 2026-12-15 three more entry passages that called the four confirming flow sources "reliable" were reworded to count them instead, and six midday and review passages that called SPX Net Flow an "anti-signal" now say it pointed the wrong way that day: scored against the 9:00 AM CT price, Rule 8 finds it no better than chance.` This includes the held comment fix, "the non-SPX flow sources" → "the four confirming flow sources". The "no anti-signal" bans cover the rendered examples, not this source comment, which may quote the retired word.

### `docs/TRADING_WORKFLOW.md`

- **W1** (Rule 8 section, first paragraph): `The prompt cites directional accuracy rescored in December 2026 on 152 trading days: each source's side at 9:00 AM CT (net call premium minus net put premium) against SPX's settlement versus its 9:00 AM CT price, the part of the day a 9:00 entry can still capture. Each source called "up" on about half of the days it was scored on, so chance is about 50%. Market Tide 56%, about 6 points above chance but within what luck can produce; QQQ Net Flow 49% and SPY Net Flow 51%, about at chance; SPX Net Flow 45%, about 5 points below chance, also within luck. No source's 95% interval sits wholly above or below 50%. The ETF Tides (59%, 61%) and the 0DTE Index (42%) were scored on only 40–41 days, too few to judge. Scored against SPX's 8:30 open instead, Market Tide's and SPX Net Flow's calls sit further from 50% (61% and 41%), because the 8:30–9:00 move, which the 9:00 flow already reflects, counts toward that score. The figures aren't split by VIX.`
- **W3** (Rule 10 section, first sentence): `Below VIX 25, SPX Net Flow is no better than chance for direction: when it disagrees with Market Tide, QQQ and ETF Tide, follow them (MODERATE confidence if only two agree).`

### Phase 3 tests (same commit)

- `api/__tests__/analyze-prompts.test.ts`:
  - Re-pin `RULE8_FRAME`, `RULE8_SOURCE_LINES`, `DIRECTIONAL_CHECK_LINE` and the E-line `it.each` cases to the texts above. Add exact-line pins for E5b, E2b and E15.
  - The bare `'59%'` and `'61%'` bans now hit real 9:00 figures (SPY ETF Tide 59%, QQQ ETF Tide 61%, the open-frame Market Tide 61%). Replace them with the April phrasings: `'59% accurate'`, `'61% accurate'`, `'59% directional accuracy'`, `'right ~61%'`.
  - Add an `it.each` for the 156-day open-frame claims this phase retires: `'156 trading days'`, `'156 days'`, `'40% accuracy'`, `'40% of the time'`, `'62% vs 40%'`, `'more than 10 points above chance'`, `'wrong on direction more often than right'`, `'below even a coin flip'`, `'the only source whose interval sits wholly above 50%'`.
  - Add a case-insensitive test that the prompt has no `anti-signal`.
- `api/__tests__/analyze-calibration.test.ts`:
  - Per mode, ban `/anti-signal/i`.
  - Pin K1–K6's new wording in the modes that hold them.
  - Comment fix: the comments that say "every source but SPX Net Flow" now say "the four confirming flow sources".
- Any test that pins E11's old point (2) is re-pinned to the new text.

## Phase 4: the ETF Tides after the history repair, and the flow_reliability chart (owner decision 2026-12-17)

The ETF tide history repair (`docs/superpowers/plans/2026-12-16-etf-tide-history-repair.md`, done 2026-12-17) refilled SPY and QQQ ETF Tide from 2026-02-11 to 2026-11-06 and corrected the 8 raw ETF feature columns. Phase 3 scored the two ETF Tides on only 41 days, because the other days held zeros. On 2026-12-17 the owner asked for the ETF lines to be rescored and the chart relabelled in one pass ("yes, do the rescore and chart relabel together"). Worktree `.worktrees/rule8-etf`, branch `fix/rule8-etf-rescore`.

### The rescore

- **Same script and day set as Phase 3:** frame B over the 152 days to 2026-12-15 that have a 9:00 CT SPX price. Report: `docs/tmp/flow-rescore-900-etf-2026-12-17.md` in the main checkout (git-ignored, aggregates only).
- **Frame check:** the five sources the repair didn't touch reproduce Phase 3's hits exactly: Market Tide 85/152, SPX Net Flow 69/152, SPY Net Flow 78/152, QQQ Net Flow 75/152, 0DTE Index 17/40.
- **SPY ETF Tide:** 85/152 = 56% (Wilson 95% interval 48.0–63.6%), 5.9 points over its chance bar; Fisher p 0.19.
- **QQQ ETF Tide:** 88/152 = 58% (49.9–65.4%), 7.9 points over its bar; Fisher p 0.074. Across the seven sources, BH q is 0.45 for both ETF Tides.
- **By side:** each ETF Tide is right about as often when it leans up as when it leans down: SPY 41/74 = 55% and 44/78 = 56%; QQQ 42/73 = 58% and 46/79 = 58%.
- **Sensitivity, recorded here and not in the prompt (as Phase 3 did):** scored against the 9:05 CT price, SPY ETF Tide is 58% and QQQ ETF Tide 61% (53–69%, p 0.009, q 0.064). Against the 8:30 open, 58% and 61% (QQQ q 0.041). So QQQ ETF Tide sits on the edge: a 5-minute shift in the start price moves its interval wholly above 50%.
- **By VIX (frame B):** below 25, SPY 72/126 = 57% and QQQ 73/126 = 58%; at 25 and up, 8/15 and 10/15, too few days to judge.

Rulings:

- **Ruling: keep the 152-day set** rather than extend it through 2026-12-16. Extending it would move every other Rule 8 figure and every pinned sentence for one more day. Cost if wrong: the ETF figures leave out one day.
- **Ruling: print QQQ ETF Tide's interval as 50–65% and say it just touches 50%.** Its lower bound is 49.9%. With that clause, Rule 8's frame sentence ("no source's 95% interval sits wholly above or below 50%") stays true and readable. Cost if wrong: a reader takes the rounded 50% as a clear edge, which the clause is there to stop.
- **Ruling: no separate adversarial spec review for this phase.** It extends a twice-reviewed spec with figures and wording only, and the Strict tier (below) puts the `analyze-prompt-reviewer` and the `code-reviewer` on every line before the owner reads the diff. Cost if wrong: a wording flaw reaches the owner's read instead of being caught first.

### Phase 4a: the flow_reliability chart and its plot guidance

**Why:** the regenerated flow_reliability write-up of 2026-12-16 recommended fading SPX Net Flow at 45%, though it noted the interval includes 50%. The chart pushes it there: the legend calls every bar under 45% "Anti-signal (<45%)", and the footer lists every source under 40% after "Fade:" and every source at 55% or more after "Trust:", with or without a star.

`ml/src/visualize.py`, `plot_flow_reliability`:

- **Colors stay** (green at 55% or more, gray 45–55%, red under 45%, by the point estimate). The legend labels become `Above chance (55%+)`, `Near chance (45–55%)` and `Below chance (under 45%)`.
- **The footer** no longer says "Trust" or "Fade". It names only sources whose interval excludes 50%, as `95% interval above 50%: <names>` and `95% interval below 50%: <names>` (each part only when it has a name), and always ends with `* = 95% interval excludes 50%. A bar without * is within chance, whatever its color.` The `< 0.40` cut goes away.
- The docstring says the colors follow the point estimate and only the star marks a difference from chance.

`api/_lib/plot-analysis-prompts.ts`:

- **`SRC_FLOW_RELIABILITY`**: sync the legend and footer lines with the code above (the block's footer comment now quotes `Trust: X, Y | Fade: Z`). Add a "Last synced" line for this change to the DRIFT RISK header comment.
- **The flow_reliability description**: replace `Sources are colored green (>55%, useful), gray (45-55%, coin flip), or red (<45%, anti-signal). An asterisk (*) marks sources where the CI excludes 50% (statistically significant).` with `Sources are colored by their point estimate alone: green (55% or more, above chance), gray (45-55%, near chance) or red (under 45%, below chance). An asterisk (*) marks sources whose 95% CI excludes 50%; a bar without one is within what luck can produce, whatever its color.`
- **Guidance point (1)**: `(1) which sources are statistically significant — only those with * should be trusted for directional calls, and a source below 50% without * is chance, not a signal to fade,`
- **Guidance point (4)**: `(4) any source that moved to another color band compared to previous runs; runs before 2026-12-14 scored the sign of NCP alone, and runs before 2026-12-17 scored the SPY and QQQ ETF Tides on fewer days, because their stored history held zeros, so a move against those runs may be the method or the data, not the market.` Points (2) and (3) are unchanged: (2) quotes SPX Net Flow's 45% on 152 days, which Phase 4 doesn't move.
- **flow_by_vix guidance point (4)**: after `flag any bar where the implied CI overlaps 50%`, add `; a bar below 50% whose interval overlaps 50% is chance, not a signal to fade`. Why: the 2026-12-16 flow_by_vix write-up called the other sources "anti-signals" at VIX 20 and up on buckets of a few days.

Added after the Phase 4a review (same rule, its sibling copies):

- **`plot_flow_reliability` colors** compare the percent as printed (rounded to a whole percent), so a bar printed "55%" is green and one printed "45%" is gray. Today a 54.6% bar prints "55%" but is gray, which contradicts the legend's "55%+".
- **`ml/src/eda.py`, `flow_analysis` (section 4)**: the ratings become `ABOVE CHANCE *` (interval wholly above 50%), `BELOW CHANCE *` (wholly below) and `WITHIN CHANCE` (everything else), with no second star appended. The takeaway names only starred sources, as `Interval above 50%: <names or none>` and `Interval below 50%: <names or none>`, then `Any other source is within chance: not a signal to trust or fade.` The sentence `This directly validates Rule 10 (discount SPX flow when others disagree).` goes.
- **`ml/src/eda.py`, the end-of-run flow summary**: it lists only sources whose Wilson 95% interval excludes 50%, as `- 95% interval above 50%: …` and `- 95% interval below 50%: …`, or `- No source's 95% interval excludes 50%.` The bare `pct >= 0.55` / `pct < 0.40` cuts, "Trust" and "Fade/Ignore" go.
- **`ml/docs/PRESENTING-THE-DATA.md`** (each new text below is quoted whole; the inner backticks are part of it):
  - the flow_reliability footer line becomes: **The footer** names only the sources whose 95% interval excludes 50%, as above or below 50%, and says a bar without \`*\` is within chance, whatever its color.
  - the Action line becomes: **Action:** Check the starred sources first. Only a starred source differs from chance; a bar below 50% without \`*\` is chance, not a signal to fade.
  - the "What's Working" line names "any flow source whose bar in \`flow_reliability.png\` carries a \`*\` above 50%" instead of "the flow sources marked USEFUL".
- **`api/__tests__/analyze-calibration.test.ts`**: the test comment that still calls the ETF Tides too few days to judge follows the Phase 4b figures (comment only).

Tests: `ml/tests/test_eda.py` re-pins the rating labels and checks that a source within chance is never named in either summary, a starred one is, and neither summary prints "Trust", "Fade" or "ANTI-SIGNAL"; `ml/tests/test_visualize.py` covers the rounded-percent color at 54.6% and 44.6%.

Tests (same commit):

- `ml/tests/test_visualize.py`: the three new legend labels; a footer with no "Trust" or "Fade"; a source at 42% whose interval includes 50% is not named in the footer; a starred source below 50% is named after `95% interval below 50%:`.
- `api/__tests__/plot-analysis-prompts.test.ts`: re-pin the test that keeps `red (<45%, anti-signal)` and `flipped from useful to anti-signal` to the new description and point (4); pin the new point (1) clause and the flow_by_vix clause; the flow_reliability block (description, guidance and source) contains no `anti-signal`, `Trust:` or `Fade:`.

### Phase 4b: the ETF Tide figures in the analyze prompt

Each item replaces the whole line or sentence it names. Every other Phase 3 line stays, including the frame sentence, E5b and the weights.

`api/_lib/analyze-prompts.ts`:

- **E5, Market Tide line**: `- Market Tide: 56% (95% interval 48–64%) — about 6 points above chance, within what luck can produce`. Why: "the best record of the sources scored on all 152 days" is now false; QQQ ETF Tide scored 58% on the same days.
- **E5, the ETF line** becomes two lines, in its place (after SPY Net Flow, before the 0DTE Index):
  - `- QQQ ETF Tide: 58% (50–65%) — the best record of the seven, about 8 points above chance; its interval just touches 50%, so luck can't be ruled out`
  - `- SPY ETF Tide: 56% (48–64%) — about 6 points above chance, within what luck can produce`
- **Weighting item 1**: `1. Market Tide (30%) — broad market context`. Same reason as the Market Tide line.
- **E9** (ETF Tide section): replace `Their directional accuracy can't be judged yet: they were scored on only 41 of 152 days (Rule 8).` with `Scored on all 152 days, SPY ETF Tide called SPX's direction after 9:00 AM CT 56% of the time and QQQ ETF Tide 58%: a few points above chance, within what luck can produce (Rule 8).` The sentences around it are unchanged.
- **E10** (directionalOpportunity criterion 2): replace its middle sentence with `The sources this check names have no proven edge after 9:00 either: QQQ ETF Tide (58%), Market Tide (56%) and SPY ETF Tide (56%) sit a few points above chance, but none has a 95% interval wholly above 50%; QQQ Net Flow (49%) is about at chance (Rule 8).` Its first and last sentences are unchanged.

`docs/TRADING_WORKFLOW.md`, **W1**: replace `The ETF Tides (59%, 61%) and the 0DTE Index (42%) were scored on only 40–41 days, too few to judge.` with `SPY ETF Tide 56% and QQQ ETF Tide 58%, rescored after their stored history was repaired, also sit a few points above chance, within luck. The 0DTE Index (42%) was scored on only 40 days, too few to judge.`

Tests (same commit), `api/__tests__/analyze-prompts.test.ts`:

- Re-pin `RULE8_SOURCE_LINES` (the Market Tide line and the two ETF lines, in prompt order), `DIRECTIONAL_CHECK_LINE`, the E9 pin and any pin of weighting item 1.
- Ban the retired text: `'41 of the 152 days'`, `'41 of 152 days'`, `'scored on only 41 days'`, `'59% (43–72%)'`, `'61% (46–74%)'`, `"can't be judged yet"`, `'the best record of the sources scored on all 152 days'`, `'the best directional record of the sources scored on all 152 days'`.

Q4's item "Use [the ETF Tides] as a core signal, right after E9 says their accuracy can't be judged" no longer applies: E9 now gives figures in line with Market Tide's. The other Q4 items stand, and Phase 4 makes one of them easier to see: the ETF Tides (56% and 58%) share a 20% weight, while QQQ Net Flow (49%) keeps 25%, stays a primary signal whose absence caps confidence, and sets direction in criterion 2. That stays with the owner's rework.

### Review, shipping and the regeneration

- **Tier: Strict** for 4b (`analyze-prompt-reviewer`, then the `code-reviewer` on Sonnet, every fix re-reviewed until `pass`); Full for 4a (`code-reviewer`). Both are held on the branch until the owner has read the diff, then pushed together.
- **After the push and the Vercel deploy** (the plot guidance is read by the deployed `api/ml/analyze-plots.ts`), with Neon awake (05:05–17:30 CT):
  1. Run the ML pipeline (`make all` in `ml/`), which writes `ml/plots/*.png`, `ml/findings.json` and the `ml_findings` row.
  2. Upload `ml/plots/*.png` to Blob `ml-plots/latest/`, as the `ml-pipeline.yml` "Upload plots to Vercel Blob" step does.
  3. Trigger `POST /api/ml/analyze-plots` with `CRON_SECRET`, as on 2026-12-16 (about $3).
  4. Commit `ml/plots/*.png` and `ml/findings.json`.
  5. Read the new flow_reliability and flow_by_vix write-ups: neither should recommend fading a source whose interval includes 50%.

**As built (2026-12-17).**

- 4a, 4b and the review fixes were pushed together, `cbe086a4d..d7b67c8f7` (4a aa2dadb60, 4b 3ca794de8), after the owner read the diff, and Vercel deployed them.
- The regeneration and the flow_by_vix legend fix were pushed as `d89bc6a96..72fb0f0e2`. The legend now sits outside the axes (5558ffc7f), and 72fb0f0e2 holds the findings and 14 plots.
- Step 1 ran health, eda, cluster, visualize and early. pin_analysis failed on a dropped Neon connection, and its rerun used about 140 GB of memory, so it was stopped and filed as its own task. nope and flow read no ETF data and were not rerun.
- Step 2 uploaded only the 14 changed carousel plots.
- Step 3 ran at 15:29 CT. 25 of 27 write-ups refreshed; correlations and range_by_regime failed and kept their 12-16 text.
- Step 5: flow_reliability passes. flow_by_vix recommends no fade, but it misread two bars (SPX Flow at VIX 20–25 is 78%; SPY ETF there is 44%) and called its advice "statistically validated" at p ≈ 0.26.
- The plot guidance was tightened and pushed as `107a5fbb6`, `41bba9d0f`:
  - read every number off its own bar label;
  - check each group before writing "across all";
  - call nothing validated unless p<0.05 or a 95% interval excludes the baseline.
- Step 3 runs again on 2026-12-18, inside 05:05–11:30 CT.

## Data, cost and placement

No migration, env var, endpoint or data change.

- **The analyze prompt and the calibration examples** sit in the cached system text (`stableSystemText` in `api/analyze.ts`). The first call after the deploy is a cache miss for each mode, and later calls hit again.
- **The plot prompt** (`plot-analysis-prompts.ts`) is sent on its own by `api/ml/analyze-plots.ts` and affects only the next plot-analysis run.

## Review and shipping

- **Tier: Strict.** The owner reads this change before it ships, so each phase gets the `analyze-prompt-reviewer` agent, for cache placement and wording. It then gets the `code-reviewer` on Sonnet. Every fix is re-reviewed until it returns `pass`.
- **Shipping:** both phases wait on `fix/rule8-rescore` until the owner has read the diff and said yes, the same hold the owner-read rule puts on trade math. They are pushed together, in one push. If Phase 1 shipped alone, the cached block would hold the entry example's "QQQ has 61% … highest-tier" beside Rule 8's 56%, and each mode would take a second cache miss. If the files change after the yes, ask again.

## Open questions (defaults in bold)

- **Q1.** The SPX "at VIX < 25" qualifiers keep a figure measured over all VIX levels. **Keep them, with Rule 8 saying the figures aren't split by VIX.** A VIX split of the rescore is a follow-up, run while Neon is awake. The alternative is to drop "at VIX < 25" from E4 and E6, the two new sentences that put it next to 40%. Phase 3 update: E4 and E6 now say "45% … across all VIX levels". The 9:00 rescore's VIX split gives SPX Net Flow 61/126 = 48% (40–57%) below VIX 25, consistent with "no better than chance", and 5/15 = 33% (15–58%) at 25 and up, too few days to judge.
- **Q2.** The stored `flow_reliability` plot analysis, written this morning, says Rule 8's 31% came from NCP-alone scoring. After this ships that is out of date. **Leave it until analyze-plots next runs.** The alternative is to re-run analyze-plots now, at about $2–5.
- **Q3.** E10 and E13 drop "ML-validated", E12 replaces it with "criterion 2", and E14 names the sources. **Name the set**: the ML findings no longer validate any of these sources. "The Rule 8 sources" was considered and rejected, because it would pull SPX Net Flow (35% weight and Rule 10's override at VIX 25+) into the direction of a directional long.
- **Q4 (owner).** These kept instructions now sit uneasily beside the new numbers:
  - "When Market Tide and QQQ Net Flow agree: HIGH confidence in the flow direction." Scored from 9:00 (Phase 3), QQQ is 75/152 = 49%, about at chance.
  - Scored from 9:00, SPY Net Flow is 78/152 = 51% and QQQ Net Flow 75/152 = 49%. Yet SPY keeps "do not use for direction" at 15%, while QQQ stays at 25%, is a primary signal whose absence caps confidence (~1119), and sets direction in criterion 2.
  - "Use [the ETF Tides] as a core signal", right after E9 says their accuracy can't be judged.
  - The directional-long check (criterion 2) still requires Market Tide plus 2 of QQQ Net Flow and the two ETF Tides. But its own note (E10) now says none of the named sources has a proven edge after 9:00: QQQ is about at chance and the ETF Tides can't be judged. Its reason now undercuts its rule, and the model may leave `directionalOpportunity` null more often. The same tension sits in the unchanged "Fall back to Market Tide + QQQ + ETF Tide consensus" (~163) and in QQQ's "PRIMARY API signal" (~1118).
  - Older than this change: SPX Net Flow is listed among the "Primary signals for structure selection" (~1307), and the output schema calls it "the primary flow signal" (~1352). Both sat against "anti-signal"; after Phase 3 they sit against "no better than chance".
  - "When SPX Net Flow is not provided: … the remaining sources are more reliable" now ranks QQQ (49%) above SPX (45%), a gap well within luck.
  - E1 says, without a VIX limit, that SPX Net Flow "gives no directional signal", and "EXCEPTION — VIX 25+: … SPX Net Flow may be the more honest directional signal" follows it. The old unqualified "anti-signal" had the same shape. The 9:00 split gives SPX 5 of 15 days at VIX 25+, which doesn't back Rule 8's "accuracy improves" exception, but 15 days are too few to judge.

  **Leave all of these as they are**, because the approved scope keeps every instruction. Changing any of them changes how the model rates confidence, and that belongs to the owner's rework.

- **Q5.** The worked examples: **cut the four clauses and the two labels** (Decision 5). The alternative is to write the new figures into them. That reads more naturally, but the examples would quote numbers their sessions never had.
- **Q6 (owner).** The figures read each source at 9:00 AM CT but score it on settlement against the 8:30 open. So part of a source's "accuracy" can be the 8:30–9:00 move it has already seen. A trader entering at 9:00 needs settlement against the 9:00 price, and on that frame Market Tide's 62% may shrink. The April figures used the same frame, so this isn't new; but the prompt now states the frame as evidence. The default was to ship the figures with the frame stated as it is and rescore later. **Owner decision, 2026-12-15: rescore against the 9:00 price first, before anything ships.** The rescore runs after Neon wakes (05:05 CT on 2026-12-16), with the VIX split. It also checks when each flow value was stamped, plus two sensitivity frames: settlement against the 9:05 CT price, and the last regular 1-minute close against the 9:00 price. The results go to Rule 8, E1–E10 and W1 only after the owner picks the wording.
  - **Result (run 2026-12-15 22:35 CT, on 152 of the 158 days; report `docs/tmp/flow-rescore-900-2026-12-15.md`, git-ignored).** On those same days, the open frame gives Market Tide 61% and SPX Net Flow 41%, close to the 156-day figures. Scored against the 9:00 price: Market Tide 85/152 = 56% (48–64%, +6 points over chance, p = 0.15); SPX Net Flow 69/152 = 45% (38–53%, −5, p = 0.33); SPY Net Flow 51%; QQQ Net Flow 49%; SPY and QQQ ETF Tide 59% and 61% on 41 days; 0DTE Index 42% on 40 days. No q-value is below 0.48. The 9:05 frame and the same-table close frame agree within 2 points. All 152 9:00 prices are the close of the 09:59 ET bar. The flow row t1 read is stamped 10:00 ET on every day but two Market Tide days. On this frame no source's interval sits wholly above or below 50%.
- **Q7 (settled 2026-12-15).** The question: is SPX Net Flow's 40% below the bar set by its own lean mix? A call with no information, from a source that calls "up" on a share u of days, scores u × 56% + (1 − u) × 44%. If SPX leaned down on most mornings, its bar would be near 44%, and 40% might be no real anti-signal.
  - **Run:** a read-only script (`lean_check.py` in the session scratchpad) ran at 16:58 CT on 2026-12-15 over 158 days (2026-02-11 to 2026-12-15). Report: `docs/tmp/flow-lean-check-2026-12-15.md` in the main checkout, git-ignored, aggregates only.
  - **SPX:** it leaned up on exactly half its days (79 up, 79 down), so its bar is 50.0%. It hit 41%, 9.5 points below (Fisher p 0.025, BH q 0.087 across the seven sources, odds ratio 0.46). The anti-signal holds on this open frame, and mirrors Market Tide (+10.1 points, p 0.015, q 0.087, odds ratio 2.32). The "anti-signal" wording in E1, E4–E7 and E10 stayed until Phase 3 (superseded: scored from 9:00, SPX Net Flow is 45%, within chance, and the wording is gone).
  - **Every source:** called up on 47–57% of the days it was scored on, so every bar is 49.7–50.6%. That made 56% the wrong yardstick, and the owner changed Decision 2. These shares come from this 158-day run, not the 156-day frame of Rule 8's figures; Decision 2 bounds the difference.
  - **Significance, for the record:** after the BH correction across seven sources, Market Tide and SPX both have q 0.087, and QQQ and SPY Net Flow 0.212. The prompt makes no significance claim for Market Tide or SPX beyond their unadjusted 95% intervals, which sit wholly above and wholly below 50%; it says "within what luck can produce" only for QQQ and SPY, whose intervals include 50%.

- **Q8 (owner, raised 2026-12-15 by the Phase 2 prompt review).** The entry example still labels QQQ and the two ETF Tides "reliable" in three places. The spec named only the last: the template prose "Not PCS because against all reliable flow signals." and "0 reliable signals contradict", and `structureRationale`'s "PUT CREDIT SPREAD is wrong-direction against all reliable flow signals.". In each, "reliable" stands for the four confirming flow sources (Market Tide, QQQ Net Flow and the two ETF Tides), which Rule 8 now rates as slightly above chance (QQQ) or too few days to judge (the ETF Tides). C5 and C6 cut the same label for that reason. The proposed swap counts sources instead and adds no claim, e.g. "…wrong-direction against all 4 bearish flow sources" and "0 of the 4 sources contradict (SPX Net Flow classed as hedging)". **Settled 2026-12-15: the owner chose the swap.** It is C7–C9 in Phase 2, with these wordings.

## Out of scope

- The weights, the VIX 25+ override, the NCP-only close triggers and their thresholds.
- "When SPX Net Flow is not provided: no significant loss of signal quality" (Rule 8) and the missing-signal confidence caps (~1119).
- The examples' other qualitative wording (Phase 3 replaced their six "anti-signal" labels with K1–K6), and whether each example's reading of a source's side holds under NCP − NPP.
- Active lessons, which sit outside the cached block, might still quote 31% or 61% and bring the old figures back beside the new Rule 8. A read-only check of the lessons table is a follow-up, after 05:00 CT, when Neon is awake.
- The lessons system, and the fuller prompt rework.
- E11 in `plot-analysis-prompts.ts` copies Rule 8's "152 days" and "SPX Net Flow 45%" with no test tying the two. The next rescore must update both.
- The ETF tide zeros (F15), which decide whether the ETF Tide figures can ever be judged.
- Found by the Phase 2 prompt review and confirmed by the `verifier` on 2026-12-15, both older than this change and left for the owner's rework:
  - **VIX 25+ is contradictory in the prompt.** Rule 8's exception (SPX weight 35% above VIX 25) and Rule 10's override ("ALWAYS trust SPX Net Flow" when it diverges) say to trust SPX. Three other lines say to follow the consensus or Market Tide with no VIX limit: Rule 8's "When SPX Net Flow is the ONLY bearish/bullish signal … trust the consensus", Rule 10's hedging-divergence pattern, and "Market Tide NCP direction is the ground truth at VIX 25+". The entry and midday examples (VIX 26.52 and 26.78) side with the second group, giving SPX 0% and 10% weight. The entry note also cites a "4+ other sources" Rule 10 test that the prompt doesn't contain.
  - **The midday `qqqNetFlow` note** says NCP "deepened" from its entry value to a midday value that is shallower, and calls the path "Monotonically bearish" after a dip below both. The CONFIRMS/HIGH call still holds. The text came in with the April refresh (`f1f83646f`).
