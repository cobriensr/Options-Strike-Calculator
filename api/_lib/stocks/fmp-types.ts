/**
 * What the FMP client and its record schemas share: the endpoint names and
 * the error classes. `fmp-client.ts` re-exports all of it, so callers import
 * from there. The schemas import from here because they throw
 * `FmpPayloadError` and key their map by `FmpEndpoint`, and they must not
 * depend on the client.
 */

/**
 * The FMP stable-API paths the stocks view calls, and no others. A path
 * outside this union can't be typed; the client also refuses a banned one at
 * runtime.
 *
 * There is no `enterprise-values`: its `numberOfShares` is the basic weighted
 * average, not the count at period end, and its EV holds operating leases
 * (spec "As found", Phase 0).
 */
export type FmpEndpoint =
  | 'profile'
  | 'sec-profile'
  | 'income-statement'
  | 'balance-sheet-statement'
  | 'cash-flow-statement'
  | 'splits'
  | 'dividends'
  | 'quote'
  | 'historical-price-eod/full'
  | 'earnings'
  | 'company-screener'
  | 'stock-peers'
  | 'financial-statement-symbol-list'
  | 'treasury-rates'
  | 'historical-employee-count'
  | 'shares-float';

/**
 * Every failure of an FMP call: an HTTP status, a malformed body, a timeout,
 * a network error. A caller that catches this one class can't miss a failure.
 * No message or property carries the request URL, which holds the API key.
 */
export class FmpError extends Error {
  readonly endpoint: FmpEndpoint;

  constructor(message: string, endpoint: FmpEndpoint) {
    super(message);
    this.name = 'FmpError';
    this.endpoint = endpoint;
  }
}

/** A non-2xx answer. The message is `FMP ${status} ${endpoint}`; FMP's own body is dropped. */
export class FmpHttpError extends FmpError {
  readonly status: number;

  constructor(status: number, endpoint: FmpEndpoint) {
    super(`FMP ${status} ${endpoint}`, endpoint);
    this.name = 'FmpHttpError';
    this.status = status;
  }
}

/** The most issues a `FmpPayloadError` message lists; the rest stay on `issues`. */
const MESSAGE_ISSUES = 3;

/** A body that isn't the shape the endpoint promises. `issues` names each bad field. */
export class FmpPayloadError extends FmpError {
  readonly issues: string[];

  constructor(endpoint: FmpEndpoint, issues: string[]) {
    const shown = issues.slice(0, MESSAGE_ISSUES).join('; ');
    const more =
      issues.length > MESSAGE_ISSUES
        ? ` (+${issues.length - MESSAGE_ISSUES} more)`
        : '';
    super(`FMP bad payload ${endpoint}: ${shown}${more}`, endpoint);
    this.name = 'FmpPayloadError';
    this.issues = issues;
  }
}

/** No answer: the 10 s timeout ran out, or the connection failed. */
export class FmpUnreachableError extends FmpError {
  readonly reason: 'timeout' | 'network';

  constructor(reason: 'timeout' | 'network', endpoint: FmpEndpoint) {
    super(`FMP ${reason} ${endpoint}`, endpoint);
    this.name = 'FmpUnreachableError';
    this.reason = reason;
  }
}
