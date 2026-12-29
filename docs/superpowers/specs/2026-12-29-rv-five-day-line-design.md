# Five-day realized vol on the RV / IV card (2026-12-29)

## Goal

Show SPX's realized volatility over the last five sessions as a second line on the RV / IV card, without changing the card's ratio, its label, any saved row or the analyze prompt.

## Why

`/api/yesterday` already returns `priorDays`, the last five completed sessions (`handler` in `api/yesterday.ts`). The app never reads it. The card's realized vol is one day's range, so a single quiet or wild session sets it. The five-day figure next to it shows whether yesterday was typical.

## Owner decision (2026-12-29)

"Yes, add the line": a second line on the card, with the current label left as it is. The owner sees the diff before it ships.

## Facts (read from the code, 2026-12-29)

- `RvIvCard` shows `rvAnnualized` (yesterday), `iv`, the ratio, a label and advice. `MarketRegimeSection` renders it, only when `signals.rvIvRatio`, `rvIvLabel` and `rvAnnualized` are all set.
- `MarketRegimeSection` also holds `liveYesterday`: the `/api/yesterday` body, or null on a history snapshot, on a past date, or when `currentYesterday` says the body's `yesterday` is not the last trading day before today.
- Today can have a history snapshot too: `useAutoFill` serves one when the picked time is more than `REPLAY_LAG_MINUTES` (5) behind the clock, so `liveYesterday` is null then, although the held body is still right for today.
- `YesterdayResponse` in `src/types/api.ts` has no `priorDays`. The endpoint omits the field when Schwab returns no candles, and sends fewer than five days when Schwab has fewer.
- `useRangeAnalysis` has an unused path: given `livePriorDays` (two or more days), it **replaces** yesterday's figure with `rollingParkinsonRV`. `useComputedSignals` passes the input through and `App.tsx` omits it. Wiring it up would change `rvAnnualized`, `rvIvRatio` and `rvIvLabel`, which `useSnapshotSave` stores and `useAnalysisContext` sends to the analyze prompt.

## Design

One branch, two commits. Commit A is item 5 and the move of `parkinsonRV`: no change in what the app shows or saves. Commit B is the line. Split this way, the owner can read the code that feeds saved rows on its own.

1. **`src/utils/realized-vol.ts` (new).** Two pure functions, moved out of `useRangeAnalysis.ts`:
   - `parkinsonRV(high: number, low: number): number`, unchanged.
   - `fiveDayRV(days: ReadonlyArray<{ high: number; low: number }> | null | undefined): number | null`. Annualized decimal: `sqrt(mean(ln(H/L)² / (4·ln 2)) × 252)`. It averages the variance, not the volatility. It returns null unless there are exactly five days and each has finite prices with `high > low > 0`, so a line that says "5-day" is always five days.
2. **`src/types/api.ts`.** `YesterdayResponse` gains `readonly priorDays?: readonly DaySummary[]`.
3. **`src/components/MarketRegimeSection.tsx`.** Passes `rvFiveDay` to `RvIvCard`: `fiveDayRV(market.data.yesterday?.priorDays)` when the selected date is not past and `currentYesterday(market.data.yesterday?.yesterday, etToday)` is not null, else null. It does not read `liveYesterday`, because the five sessions before today are the same at every time of day, so the line stays when the owner picks an earlier time today. It is worked out here and not added to `ComputedSignals`, so the saved snapshot and the analyze context cannot pick it up.
4. **`src/components/RvIvCard.tsx`.** New prop `rvFiveDay?: number | null`. When it is not null, a line under the "RV … IV …" row reads `5-day RV: 19.1%`, in the same style as that row. When it is null the card is exactly today's.
5. **Remove the unused path.** `livePriorDays` goes from `useRangeAnalysis` and `useComputedSignals`, with `rollingParkinsonRV` and the comments about it. The owner's decision settles what it was kept for: the label stays on yesterday's figure. The production result is the same, because no caller passes the input. `parkinsonRV` moves with its body unchanged, and `useRangeAnalysis` imports it.
6. **`api/yesterday.ts`.** Comments only: the one above `priorDays` says it feeds the card's five-day line, and the response in the file header lists `priorDays`.
7. **Guides.** `docs/FEATURES.md` ("Realized vs Implied Volatility" and "Accuracy & Limitations"), `docs/ARCHITECTURE.md` (the `useComputedSignals` bullet) and `docs/ONBOARDING.md` (the `RvIvCard` row) describe the unused path or the one-day card. Each is corrected in the commit that makes it wrong.

## Behavior to know

- **Past dates show no line.** A history snapshot carries only the day before it.
- **Today shows the line at any picked time**, including one that loads a history snapshot. After the close the card itself needs a picked time inside the session, as it does today.
- **Half days count as whole days.** 2026-12-24 closed early, so its smaller range pulls the five-day figure down until it leaves the window. Yesterday's figure has the same limit today.
- **Overnight gaps are not in either figure.** Both use each day's high and low.
- **A session missing from Schwab's list** would make the window reach one session further back. The figure is still five real sessions, so this is accepted.

## Tests

- `src/__tests__/utils/realized-vol.test.ts` (written first):
  - `parkinsonRV`: a known value, and 0 for `high <= low` and for a price of 0 or less.
  - `fiveDayRV`: five equal days give the one-day value. Four days with `ln(H/L)` = 0.01 and one with 0.04 give 0.1907, where averaging the volatilities would give 0.1525. Null for undefined, null, an empty list, four days, six days, and five days with one bad day (`high < low`, `high = low`, 0, NaN).
- `src/__tests__/components/RvIvCard.test.tsx`: the line shows with a value, and is absent for null and when the prop is left out. The ratio, label and advice are the same with and without it.
- `src/__tests__/components/MarketRegimeSection.test.tsx`: the line shows on today with a current body, live and with a history snapshot loaded for today. It is absent on a past date (with and without a snapshot), for a body from the wrong day, and for a body with no `priorDays`. Every case passes non-null `rvIvRatio`, `rvIvLabel` and `rvAnnualized`, because `defaultSignals` has them null and the card would not render. Every case but the last passes a full five-day `priorDays`. Each absent case also asserts the card's own `RV: …%` text is there, so it can't pass on a missing card.
- `src/__tests__/hooks/useRangeAnalysis.test.ts`: the "Rolling Parkinson RV (multi-day)" block goes with the path it tests. The `livePriorDays: undefined` line in `makeInputs` goes too, or the type-check fails. The one-day tests stay as they are and must pass unchanged.

## Risk

The figure is display only. A mistake would show a wrong percentage on one line of one card. It could reach a saved row or the prompt only through `ComputedSignals`, and it is not added there.

Commit A carries the other risk: it edits the file that computes `rvAnnualized`, `rvIvRatio` and `rvIvLabel`, which are saved and sent to the prompt. A slip in the move would change them. Two sets of existing tests pin the values and must pass untouched: the exact `parkinsonRV(…)` checks in `src/__tests__/hooks/liveSessionSave.test.ts`, and the one-day and annualization tests in `useRangeAnalysis.test.ts`.

## Open questions

None.
