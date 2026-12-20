/**
 * Record schemas for the FMP endpoints the stocks view reads.
 *
 * The client checks only that a body is an array of objects. It does not run
 * these schemas, because what to do with a bad record differs by caller:
 *
 *   - `partitionRecords` keeps the good records and returns the bad ones with
 *     their issues. The statements and the company screener use it, and decide
 *     for themselves what a bad record costs.
 *   - `parseRecords` throws `FmpPayloadError` on the first bad record. Every
 *     other caller uses it.
 *
 * Each schema is a `z.looseObject`: a field it doesn't name passes through
 * untouched, and only the fields the catalog reads are typed. Field names and
 * types are the ones Phase 0 found on the Basic key (design spec, "As found").
 *
 * What makes a record bad:
 *
 *   - A field the record means nothing without is required: a statement's
 *     dates and currency, a quote's price, a split's ratio.
 *   - Every other field is `nullish`. FMP sends nothing, or null, for a value
 *     it lacks, and that is "FMP sent no value", which the callers turn into a
 *     `missing` metric. It must not fail the whole lookup.
 *   - A value of the wrong type (a string where a number belongs) is bad.
 *
 * The statements never carry `capitalLeaseObligations*`, `totalDebt` or
 * `netDebt` here: each holds operating leases, so no code reads them (owner
 * decision, 2026-12-18). They still pass through as loose fields.
 */

import { z } from 'zod';

import { FmpPayloadError } from './fmp-types.js';
import type { FmpEndpoint } from './fmp-types.js';

const num = z.number().nullish();
const str = z.string().nullish();
const bool = z.boolean().nullish();

/** A required string. An empty one means nothing either. */
const required = z.string().min(1);

/** `num` for each name. */
function numbers(names: readonly string[]): Record<string, typeof num> {
  return Object.fromEntries(names.map((name) => [name, num]));
}

/** The five fields a statement record means nothing without, and the loose identity fields. */
function statementSchema(valueFields: readonly string[]) {
  return z.looseObject({
    date: required,
    period: required,
    acceptedDate: required,
    filingDate: required,
    reportedCurrency: required,
    symbol: str,
    cik: str,
    fiscalYear: str,
    ...numbers(valueFields),
  });
}

const INCOME_FIELDS = [
  'revenue',
  'costOfRevenue',
  'grossProfit',
  'researchAndDevelopmentExpenses',
  'generalAndAdministrativeExpenses',
  'sellingAndMarketingExpenses',
  'sellingGeneralAndAdministrativeExpenses',
  'otherExpenses',
  'operatingExpenses',
  'costAndExpenses',
  'netInterestIncome',
  'interestIncome',
  'interestExpense',
  'depreciationAndAmortization',
  'ebitda',
  'ebit',
  'nonOperatingIncomeExcludingInterest',
  'operatingIncome',
  'totalOtherIncomeExpensesNet',
  'incomeBeforeTax',
  'incomeTaxExpense',
  'netIncomeFromContinuingOperations',
  'netIncomeFromDiscontinuedOperations',
  'otherAdjustmentsToNetIncome',
  'netIncome',
  'netIncomeDeductions',
  'bottomLineNetIncome',
  'eps',
  'epsDiluted',
  'weightedAverageShsOut',
  'weightedAverageShsOutDil',
] as const;

const BALANCE_FIELDS = [
  'cashAndCashEquivalents',
  'shortTermInvestments',
  'cashAndShortTermInvestments',
  'netReceivables',
  'accountsReceivables',
  'otherReceivables',
  'inventory',
  'prepaids',
  'otherCurrentAssets',
  'totalCurrentAssets',
  'propertyPlantEquipmentNet',
  'goodwill',
  'intangibleAssets',
  'goodwillAndIntangibleAssets',
  'longTermInvestments',
  'taxAssets',
  'otherNonCurrentAssets',
  'totalNonCurrentAssets',
  'otherAssets',
  'totalAssets',
  'totalPayables',
  'accountPayables',
  'otherPayables',
  'accruedExpenses',
  'shortTermDebt',
  'taxPayables',
  'deferredRevenue',
  'otherCurrentLiabilities',
  'totalCurrentLiabilities',
  'longTermDebt',
  'deferredRevenueNonCurrent',
  'deferredTaxLiabilitiesNonCurrent',
  'otherNonCurrentLiabilities',
  'totalNonCurrentLiabilities',
  'otherLiabilities',
  'totalLiabilities',
  'treasuryStock',
  'preferredStock',
  'commonStock',
  'retainedEarnings',
  'additionalPaidInCapital',
  'accumulatedOtherComprehensiveIncomeLoss',
  'otherTotalStockholdersEquity',
  'totalStockholdersEquity',
  'totalEquity',
  'minorityInterest',
  'totalLiabilitiesAndTotalEquity',
  'totalInvestments',
] as const;

const CASH_FLOW_FIELDS = [
  'netIncome',
  'depreciationAndAmortization',
  'deferredIncomeTax',
  'stockBasedCompensation',
  'changeInWorkingCapital',
  'accountsReceivables',
  'inventory',
  'accountsPayables',
  'otherWorkingCapital',
  'otherNonCashItems',
  'netCashProvidedByOperatingActivities',
  'investmentsInPropertyPlantAndEquipment',
  'acquisitionsNet',
  'purchasesOfInvestments',
  'salesMaturitiesOfInvestments',
  'otherInvestingActivities',
  'netCashProvidedByInvestingActivities',
  'netDebtIssuance',
  'longTermNetDebtIssuance',
  'shortTermNetDebtIssuance',
  'netStockIssuance',
  'netCommonStockIssuance',
  'commonStockIssuance',
  'commonStockRepurchased',
  'netPreferredStockIssuance',
  'netDividendsPaid',
  'commonDividendsPaid',
  'preferredDividendsPaid',
  'otherFinancingActivities',
  'netCashProvidedByFinancingActivities',
  'effectOfForexChangesOnCash',
  'netChangeInCash',
  'cashAtEndOfPeriod',
  'cashAtBeginningOfPeriod',
  'operatingCashFlow',
  'capitalExpenditure',
  'freeCashFlow',
  'incomeTaxesPaid',
  'interestPaid',
] as const;

/**
 * One schema per endpoint, keyed by the same union the client takes, so a new
 * endpoint can't be added to the client without one.
 *
 * `company-screener` and `financial-statement-symbol-list` answered 402 on the
 * Basic key, so no record of either was seen in Phase 0. They require only
 * `symbol` and type the fields the spec names; Task 6b confirms the rest on
 * the Ultimate key.
 */
export const FMP_RECORD_SCHEMAS: Record<FmpEndpoint, z.ZodType> = {
  profile: z.looseObject({
    symbol: required,
    companyName: str,
    cik: str,
    isin: str,
    cusip: str,
    exchange: str,
    exchangeFullName: str,
    country: str,
    currency: str,
    sector: str,
    industry: str,
    ipoDate: str,
    price: num,
    marketCap: num,
    beta: num,
    lastDividend: num,
    volume: num,
    averageVolume: num,
    change: num,
    changePercentage: num,
    isEtf: bool,
    isFund: bool,
    isAdr: bool,
    isActivelyTrading: bool,
  }),
  'sec-profile': z.looseObject({
    symbol: required,
    cik: str,
    registrantName: str,
    sicCode: str,
    sicDescription: str,
    sicGroup: str,
    exchange: str,
    country: str,
    stateOfIncorporation: str,
    fiscalYearEnd: str,
    ipoDate: str,
    priceCurrency: str,
    marketSector: str,
    assetType: str,
    securityType: str,
    isActive: bool,
    isEtf: bool,
    isFund: bool,
    isAdr: bool,
  }),
  'income-statement': statementSchema(INCOME_FIELDS),
  'balance-sheet-statement': statementSchema(BALANCE_FIELDS),
  'cash-flow-statement': statementSchema(CASH_FLOW_FIELDS),
  splits: z.looseObject({
    date: required,
    numerator: z.number(),
    denominator: z.number(),
    symbol: str,
    splitType: str,
  }),
  dividends: z.looseObject({
    date: required,
    dividend: z.number(),
    symbol: str,
    adjDividend: num,
    recordDate: str,
    paymentDate: str,
    declarationDate: str,
    yield: num,
    frequency: str,
  }),
  quote: z.looseObject({
    symbol: required,
    price: z.number(),
    name: str,
    exchange: str,
    change: num,
    changePercentage: num,
    previousClose: num,
    open: num,
    dayLow: num,
    dayHigh: num,
    yearLow: num,
    yearHigh: num,
    priceAvg50: num,
    priceAvg200: num,
    volume: num,
    marketCap: num,
    timestamp: num,
  }),
  'historical-price-eod/full': z.looseObject({
    date: required,
    close: z.number(),
    symbol: str,
    open: num,
    high: num,
    low: num,
    volume: num,
    change: num,
    changePercent: num,
    vwap: num,
  }),
  earnings: z.looseObject({
    date: required,
    symbol: str,
    epsActual: num,
    revenueActual: num,
    lastUpdated: str,
  }),
  'company-screener': z.looseObject({
    symbol: required,
    companyName: str,
    cik: str,
    exchange: str,
    country: str,
    sector: str,
    industry: str,
    price: num,
    marketCap: num,
    isEtf: bool,
    isFund: bool,
    isActivelyTrading: bool,
  }),
  'stock-peers': z.looseObject({
    symbol: required,
    companyName: str,
    price: num,
    mktCap: num,
  }),
  'financial-statement-symbol-list': z.looseObject({
    symbol: required,
    companyName: str,
    reportingCurrency: str,
    tradingCurrency: str,
  }),
  'treasury-rates': z.looseObject({
    date: required,
    ...numbers([
      'month1',
      'month2',
      'month3',
      'month6',
      'year1',
      'year2',
      'year3',
      'year5',
      'year7',
      'year10',
      'year20',
      'year30',
    ]),
  }),
  'historical-employee-count': z.looseObject({
    periodOfReport: required,
    employeeCount: z.number(),
    symbol: str,
    cik: str,
    companyName: str,
    formType: str,
    filingDate: str,
    acceptanceTime: str,
    source: str,
  }),
  'shares-float': z.looseObject({
    symbol: required,
    outstandingShares: z.number(),
    date: str,
    freeFloat: num,
    floatShares: num,
    source: str,
  }),
};

/** One line per Zod issue: the field path, then why. Never the value. */
function describeIssues(error: z.ZodError): string[] {
  return error.issues.map(
    (issue) =>
      `${issue.path.map(String).join('.') || '(record)'}: ${issue.message}`,
  );
}

/**
 * Every record, parsed. The first bad record throws `FmpPayloadError`, whose
 * message names the endpoint, the record's position and the field. For callers
 * that can't use a lookup with a bad record in it.
 */
export function parseRecords<T>(
  endpoint: FmpEndpoint,
  records: unknown[],
): T[] {
  const schema = FMP_RECORD_SCHEMAS[endpoint];
  const out: T[] = [];
  for (const [index, record] of records.entries()) {
    const result = schema.safeParse(record);
    if (!result.success) {
      throw new FmpPayloadError(
        endpoint,
        describeIssues(result.error).map((line) => `record ${index}: ${line}`),
      );
    }
    out.push(result.data as T);
  }
  return out;
}

/**
 * The good records, and the bad ones with the issues found in each. Nothing
 * throws: the caller decides what a bad record costs (the statements drop an
 * old one and fail on a recent one).
 */
export function partitionRecords<T>(
  endpoint: FmpEndpoint,
  records: unknown[],
): { valid: T[]; invalid: { raw: unknown; issues: string[] }[] } {
  const schema = FMP_RECORD_SCHEMAS[endpoint];
  const valid: T[] = [];
  const invalid: { raw: unknown; issues: string[] }[] = [];
  for (const record of records) {
    const result = schema.safeParse(record);
    if (result.success) valid.push(result.data as T);
    else invalid.push({ raw: record, issues: describeIssues(result.error) });
  }
  return { valid, invalid };
}
