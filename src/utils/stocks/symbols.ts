/**
 * The canonical stock symbol and its per-vendor forms, for the #stocks page.
 *
 * The browser's lookup box and the server's FMP, Schwab, UW and EDGAR calls
 * all go through here, so a multi-class ticker such as Berkshire's class B is
 * spelled one way in the app and converted at each vendor's edge. The canonical
 * form is hyphenated (`BRK-B`). Phase 0 probes found each vendor's form:
 *
 * - EDGAR `company_tickers.json`: `BRK-B` (524 hyphenated tickers, none with
 *   `.` or `/`).
 * - Unusual Whales: `BRK.B` (`BRK-B` and `BRK%2FB` return 422).
 * - Schwab: `BRK/B` (`BRK.B` and `BRK-B` land under `invalidSymbols`).
 *
 * FMP's form was not probed, because the Basic plan does not cover BRK-B. The
 * canonical form is used as is until Task 6b checks it at FMP.
 *
 * Pure and free of browser APIs: `api/` compiles this file.
 */

/** What the lookup box accepts: a letter, then up to nine letters, digits, `.` or `-`. */
export const SYMBOL_PATTERN = /^[A-Z][A-Z0-9.-]{0,9}$/;

/**
 * Trim, uppercase and turn a class separator (`.` or `/`) into `-`. Returns
 * null when the result fails `SYMBOL_PATTERN`.
 */
export function canonicalSymbol(input: string): string | null {
  const symbol = input.trim().toUpperCase().replaceAll(/[./]/g, '-');
  return SYMBOL_PATTERN.test(symbol) ? symbol : null;
}

/** Schwab quotes a class share with a slash: `BRK/B`. */
export function toSchwabSymbol(canonical: string): string {
  return canonical.replaceAll('-', '/');
}

/** Unusual Whales takes a dot: `BRK.B`. */
export function toUwSymbol(canonical: string): string {
  return canonical.replaceAll('-', '.');
}

/** EDGAR lists a class share with a hyphen, the canonical form: `BRK-B`. */
export function toEdgarTicker(canonical: string): string {
  return canonical;
}
