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

/**
 * The shape of a symbol after normalization: a letter, then up to nine
 * letters, digits, `.` or `-`. Raw lookup-box input such as `ko` or `BRK/B`
 * fails it until `canonicalSymbol` has normalized it. The pattern also allows
 * `.`, which `canonicalSymbol` never returns, so a validator (a Zod request
 * schema, say) checks `canonicalSymbol(x) === x`, not the bare pattern.
 */
export const SYMBOL_PATTERN = /^[A-Z][A-Z0-9.-]{0,9}$/;

/** A doubled or trailing separator, in a symbol whose `.` and `/` are already `-`. */
const MALFORMED_SEPARATOR = /--|(?:-$)/;

/**
 * Trim, uppercase and turn a class separator (`.` or `/`) into `-`. Returns
 * null when the result fails `SYMBOL_PATTERN`, ends in a separator or has two
 * in a row (`KO.`, `BRK--B`, `BRK.-B`). No ticker in the SEC's
 * `company_tickers.json` has either.
 */
export function canonicalSymbol(input: string): string | null {
  const symbol = input.trim().toUpperCase().replaceAll(/[./]/g, '-');
  if (!SYMBOL_PATTERN.test(symbol) || MALFORMED_SEPARATOR.test(symbol)) {
    return null;
  }
  return symbol;
}

/**
 * Schwab quotes a class share with a slash: `BRK/B`. The argument must be a
 * `canonicalSymbol` result. The result can hold a `/`, so a caller that puts
 * it in a URL path segment must `encodeURIComponent` it.
 */
export function toSchwabSymbol(canonical: string): string {
  return canonical.replaceAll('-', '/');
}

/**
 * Unusual Whales takes a dot: `BRK.B`. The argument must be a
 * `canonicalSymbol` result.
 */
export function toUwSymbol(canonical: string): string {
  return canonical.replaceAll('-', '.');
}

/**
 * EDGAR lists a class share with a hyphen, the canonical form: `BRK-B`. The
 * argument must be a `canonicalSymbol` result.
 */
export function toEdgarTicker(canonical: string): string {
  return canonical;
}
