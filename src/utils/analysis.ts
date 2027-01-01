import type { AnalysisResult } from '../types/analysis.js';

/**
 * Build a concise previous recommendation string from a client-side analysis result:
 * the last analysis this tab received, whatever its date or time.
 *
 * It is a fallback. The server reads the previous recommendation from the database
 * (getPreviousRecommendation) and uses this copy only when that read fails on a
 * live call, never in a backtest.
 */
export function buildPreviousRecommendation(prev: AnalysisResult): string {
  const parts = [
    `Structure: ${prev.structure}, Delta: ${prev.suggestedDelta}, Confidence: ${prev.confidence}`,
    `Reasoning: ${prev.reasoning}`,
  ];
  const e1 = prev.entryPlan?.entry1;
  if (e1) {
    const timing = e1.timing || e1.condition || '';
    parts.push(`Entry 1: ${e1.structure} ${String(e1.delta)}Δ at ${timing}`);
  }
  if (prev.hedge) {
    parts.push(
      `Hedge: ${prev.hedge.recommendation} — ${prev.hedge.description}`,
    );
  }
  if (prev.managementRules?.profitTarget) {
    parts.push(`Profit target: ${prev.managementRules.profitTarget}`);
  }
  // A response that failed the server's schema arrives as parsed, so this may
  // not be a list, and a throw here would stop the next request being built.
  const stops = prev.managementRules?.stopConditions;
  if (Array.isArray(stops)) {
    parts.push(`Stop conditions: ${stops.join('; ')}`);
  }
  return parts.join('. ');
}
