import {
  ATTRIBUTION,
  READ_ONLY_DISCLAIMER,
  SOLANA_USDC_MINT,
  type LpPlanInput,
  type LpPlanResult,
  type LpRiskFlag,
  type LpStressRow,
  type OhlcvCandle,
  type PoolSnapshot,
  type SolanaL1PoolVerification,
} from "./types.js";
import { buildMemoAttestation } from "./solanaTx.js";

export const MAX_DLMM_BINS = 5000;

const CANONICAL_SOLANA_STABLE_MINTS = new Set<string>([
  SOLANA_USDC_MINT, // Circle USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // Tether USDT
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", // PayPal PYUSD
  "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdabaBcFcKR9", // Sky USDS
]);
const DEFAULT_STRESS_SHOCKS_PCT = [-50, -35, -20, -10, 0, 10, 25, 50, 100] as const;
// Standard CLMM benchmark concentration: [P0 / 1.25, P0 * 1.25] => 1 / (1 - 1/sqrt(1.25)) ≈ 9.472135955
export const CLMM_BENCHMARK_EFFICIENCY = 1 / (1 - 1 / Math.sqrt(1.25));

export function round(value: number, digits = 4): number {
  if (!Number.isFinite(value)) return 0;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Exact Constant-Product (x * y = k) Impermanent Loss ratio for price ratio r = P1 / P0 > 0.
 * Returns a non-positive number (e.g. -0.057190958 for r = 2.0 or r = 0.5).
 */
export function computeV2ImpermanentLossRatio(priceRatio: number): number {
  if (!Number.isFinite(priceRatio) || priceRatio <= 0) {
    throw new Error(`priceRatio must be finite and > 0 (got ${priceRatio})`);
  }
  return (2 * Math.sqrt(priceRatio)) / (1 + priceRatio) - 1;
}

/**
 * Exact Uniswap v3 / Raydium CLMM / Orca Whirlpool token amounts per unit of liquidity (L = 1)
 * at price P within range [pMin, pMax].
 */
export function computeClmmUnitAmounts(
  price: number,
  pMin: number,
  pMax: number,
): { base: number; quote: number } {
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`price must be > 0 (got ${price})`);
  }
  if (!Number.isFinite(pMin) || !Number.isFinite(pMax) || pMin <= 0 || pMax <= pMin) {
    throw new Error(`Invalid price range [${pMin}, ${pMax}]: require 0 < pMin < pMax`);
  }
  const sqrtMin = Math.sqrt(pMin);
  const sqrtMax = Math.sqrt(pMax);

  if (price <= pMin) {
    return {
      base: 1 / sqrtMin - 1 / sqrtMax,
      quote: 0,
    };
  }
  if (price >= pMax) {
    return {
      base: 0,
      quote: sqrtMax - sqrtMin,
    };
  }
  const sqrtP = Math.sqrt(price);
  return {
    base: 1 / sqrtP - 1 / sqrtMax,
    quote: sqrtP - sqrtMin,
  };
}

export interface ClmmPositionValuation {
  liquidityL: number;
  initialBase: number;
  initialQuote: number;
  shockedBase: number;
  shockedQuote: number;
  lpValueUsd: number;
  holdValueUsd: number;
  ilRatio: number; // (lpValueUsd / holdValueUsd) - 1 <= 0
}

/**
 * Computes exact Concentrated Liquidity position valuation and Impermanent Loss vs holding the
 * initial (base0, quote0) basket when price moves from p0 to p1.
 */
export function evaluateClmmPosition(
  notionalUsd: number,
  p0: number,
  p1: number,
  pMin: number,
  pMax: number,
): ClmmPositionValuation {
  if (!Number.isFinite(notionalUsd) || notionalUsd <= 0) {
    throw new Error(`notionalUsd must be > 0 (got ${notionalUsd})`);
  }
  const u0 = computeClmmUnitAmounts(p0, pMin, pMax);
  const unitVal0 = u0.base * p0 + u0.quote;
  if (unitVal0 <= 0) {
    throw new Error("Degenerate CLMM unit valuation at initial price");
  }
  const liquidityL = notionalUsd / unitVal0;
  const initialBase = liquidityL * u0.base;
  const initialQuote = liquidityL * u0.quote;

  const u1 = computeClmmUnitAmounts(p1, pMin, pMax);
  const shockedBase = liquidityL * u1.base;
  const shockedQuote = liquidityL * u1.quote;

  const lpValueUsd = shockedBase * p1 + shockedQuote;
  const holdValueUsd = initialBase * p1 + initialQuote;
  const ilRatio = holdValueUsd > 0 ? lpValueUsd / holdValueUsd - 1 : 0;

  return {
    liquidityL,
    initialBase,
    initialQuote,
    shockedBase,
    shockedQuote,
    lpValueUsd,
    holdValueUsd,
    ilRatio,
  };
}

/**
 * Exact discrete-bin Meteora DLMM Spot-Uniform distribution amounts anchored at pMin using
 * exact geometric bin spacing `stepFactor = 1 + binStepBps / 10000`.
 * Rejects ranges requiring > MAX_DLMM_BINS (5,000) rather than distorting the configured bin step.
 */
export function computeDlmmUniformBinAmounts(
  price: number,
  pMin: number,
  pMax: number,
  binStepBps = 20,
): { base: number; quote: number; binCount: number } {
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`price must be > 0 (got ${price})`);
  }
  if (!Number.isFinite(pMin) || !Number.isFinite(pMax) || pMin <= 0 || pMax <= pMin) {
    throw new Error(`Invalid DLMM price range [${pMin}, ${pMax}]: require 0 < pMin < pMax`);
  }
  const safeStepBps = clamp(
    Number.isFinite(binStepBps) && binStepBps > 0 ? binStepBps : 20,
    1,
    500,
  );
  const stepFactor = 1 + safeStepBps / 10_000;
  const rawBins = Math.max(1, Math.ceil(Math.log(pMax / pMin) / Math.log(stepFactor)));
  if (rawBins > MAX_DLMM_BINS) {
    throw new Error(
      `Requested DLMM range [${pMin}, ${pMax}] spans ${rawBins} discrete bins at ${safeStepBps} bps step (max ${MAX_DLMM_BINS}); narrow the price range or use a wider bin-step pool`,
    );
  }
  const binCount = rawBins;
  const w = 1 / binCount;

  let base = 0;
  let quote = 0;
  let pLow = pMin;
  for (let j = 0; j < binCount; j++) {
    const pHigh = Math.min(pMax, pLow * stepFactor);
    const pBin = Math.sqrt(pLow * pHigh);
    if (price < pBin) {
      base += w / pBin;
    } else if (price > pBin) {
      quote += w;
    } else {
      base += (0.5 * w) / pBin;
      quote += 0.5 * w;
    }
    pLow *= stepFactor;
  }
  return { base, quote, binCount };
}

export function evaluateDlmmUniformPosition(
  notionalUsd: number,
  p0: number,
  p1: number,
  pMin: number,
  pMax: number,
  binStepBps = 20,
): ClmmPositionValuation & { binCount: number } {
  if (!Number.isFinite(notionalUsd) || notionalUsd <= 0) {
    throw new Error(`notionalUsd must be > 0 (got ${notionalUsd})`);
  }
  const u0 = computeDlmmUniformBinAmounts(p0, pMin, pMax, binStepBps);
  const unitVal0 = u0.base * p0 + u0.quote;
  if (unitVal0 <= 0) {
    throw new Error("Degenerate DLMM unit valuation at initial price");
  }
  const scale = notionalUsd / unitVal0;
  const initialBase = scale * u0.base;
  const initialQuote = scale * u0.quote;

  const u1 = computeDlmmUniformBinAmounts(p1, pMin, pMax, binStepBps);
  const shockedBase = scale * u1.base;
  const shockedQuote = scale * u1.quote;

  const lpValueUsd = shockedBase * p1 + shockedQuote;
  const holdValueUsd = initialBase * p1 + initialQuote;
  const ilRatio = holdValueUsd > 0 ? lpValueUsd / holdValueUsd - 1 : 0;

  return {
    liquidityL: scale,
    initialBase,
    initialQuote,
    shockedBase,
    shockedQuote,
    lpValueUsd,
    holdValueUsd,
    ilRatio,
    binCount: u0.binCount,
  };
}

/**
 * Computes theoretical liquidity concentration multiplier relative to full-range x*y=k
 * for an active position where pMin < p0 < pMax. Returns 1 when out-of-range.
 */
export function computeCapitalEfficiencyMultiplier(
  p0: number,
  pMin: number,
  pMax: number,
): number {
  if (!Number.isFinite(p0) || p0 <= 0 || pMin <= 0 || pMax <= pMin) {
    throw new Error("Invalid inputs for capital efficiency");
  }
  if (p0 <= pMin || p0 >= pMax) return 1;
  const u0 = computeClmmUnitAmounts(p0, pMin, pMax);
  const unitVal0 = u0.base * p0 + u0.quote;
  if (unitVal0 <= 0) return 1;
  const v2UnitVal0 = 2 * Math.sqrt(p0);
  return clamp(v2UnitVal0 / unitVal0, 1, 200);
}

/**
 * Computes annualized log-return volatility from historical OHLCV close prices.
 */
export function computeAnnualizedVolatility(
  candles: readonly OhlcvCandle[],
  timeframe: "day" | "hour",
): number {
  if (candles.length < 3) return 0;
  const logReturns: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const prev = candles[i - 1].close;
    const curr = candles[i].close;
    if (prev > 0 && curr > 0 && Number.isFinite(prev) && Number.isFinite(curr)) {
      logReturns.push(Math.log(curr / prev));
    }
  }
  if (logReturns.length < 2) return 0;
  const mean = logReturns.reduce((s, x) => s + x, 0) / logReturns.length;
  const variance =
    logReturns.reduce((s, x) => s + (x - mean) ** 2, 0) / (logReturns.length - 1);
  const periodsPerYear = timeframe === "day" ? 365 : 365 * 24;
  return Math.sqrt(Math.max(0, variance) * periodsPerYear);
}

export interface RangeCoverageStats {
  /** Uniformly sampled bar-close containment percentage: (count(pMin <= close <= pMax) / N) * 100. */
  empiricalTimeInRangePct: number;
  /** Alias for discrete bar-close containment percentage. */
  empiricalCloseInRangePct: number;
  /** Count of bar transitions where high/low excursions breached outside [pMin, pMax]. */
  outOfRangeBreaches: number;
  /** Raw count of historical bar closes inside [pMin, pMax]. */
  closesInCount: number;
}

/**
 * Estimates historical range containment via discrete uniform bar-close sampling
 * (`count(pMin <= close_t <= pMax) / N`) and counts high/low boundary breach episodes.
 * Avoids treating intra-candle [low, high] price spans as elapsed time.
 */
export function computeHistoricalRangeCoverage(
  candles: readonly OhlcvCandle[],
  pMin: number,
  pMax: number,
): RangeCoverageStats {
  if (candles.length === 0) {
    return {
      empiricalTimeInRangePct: 100,
      empiricalCloseInRangePct: 100,
      outOfRangeBreaches: 0,
      closesInCount: 0,
    };
  }
  let closesIn = 0;
  let breaches = 0;
  let wasIn = true;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const lo = Math.min(c.low, c.high);
    const hi = Math.max(c.low, c.high);
    const closeIn = c.close >= pMin && c.close <= pMax;
    if (closeIn) closesIn++;

    const barTouchedOutside = lo < pMin || hi > pMax;
    if (i === 0) {
      wasIn = !barTouchedOutside;
      if (barTouchedOutside) breaches++;
    } else {
      if (wasIn && barTouchedOutside) breaches++;
      wasIn = closeIn && !barTouchedOutside;
    }
  }

  const sampledPct = round((closesIn / candles.length) * 100, 2);
  return {
    empiricalTimeInRangePct: sampledPct,
    empiricalCloseInRangePct: sampledPct,
    outOfRangeBreaches: breaches,
    closesInCount: closesIn,
  };
}

/**
 * Returns true when the price interval between p0 and p1 intersects [pMin, pMax].
 */
export function doesPriceIntervalIntersectRange(
  p0: number,
  p1: number,
  pMin: number,
  pMax: number,
): boolean {
  const lo = Math.min(p0, p1);
  const hi = Math.max(p0, p1);
  return Math.max(lo, pMin) <= Math.min(hi, pMax);
}

export function isVerifiedSolanaStablecoinMint(mint: string): boolean {
  return CANONICAL_SOLANA_STABLE_MINTS.has(mint.trim());
}

export async function buildLpPositionPlan(params: {
  pool: PoolSnapshot;
  candles: OhlcvCandle[];
  candlesTimeframe: "day" | "hour";
  input: LpPlanInput;
  solanaL1: SolanaL1PoolVerification;
}): Promise<LpPlanResult> {
  const { pool, candles, candlesTimeframe, input, solanaL1 } = params;
  const notionalUsd = clamp(Number(input.notionalUsd ?? 2500), 10, 10_000_000);
  const horizonDays = clamp(Math.round(Number(input.horizonDays ?? 30)), 1, 365);

  const p0 = pool.basePriceUsd;
  if (!Number.isFinite(p0) || p0 <= 0) {
    throw new Error(`Pool "${pool.name}" (${pool.address}) has invalid spot price (${p0})`);
  }

  const rangePct = clamp(Number(input.rangePct ?? 20), 1, 95);
  const pMin =
    input.pMin !== undefined && Number.isFinite(input.pMin)
      ? Number(input.pMin)
      : p0 * (1 - rangePct / 100);
  const pMax =
    input.pMax !== undefined && Number.isFinite(input.pMax)
      ? Number(input.pMax)
      : p0 * (1 + rangePct / 100);

  if (!Number.isFinite(pMin) || !Number.isFinite(pMax) || pMin <= 0 || pMax <= pMin) {
    throw new Error(`Invalid LP price bounds: require 0 < pMin < pMax (got [${pMin}, ${pMax}])`);
  }

  let feeRate: number;
  if (input.feeRateOverride !== undefined) {
    if (!Number.isFinite(input.feeRateOverride) || input.feeRateOverride <= 0) {
      throw new Error(
        `Invalid feeRateOverride (${input.feeRateOverride}): must be finite and > 0`,
      );
    }
    feeRate = clamp(input.feeRateOverride, 0.00001, 0.1);
  } else {
    if (!Number.isFinite(pool.feeRate) || pool.feeRate <= 0) {
      throw new Error(
        `Pool "${pool.name}" (${pool.address}) has invalid feeRate (${pool.feeRate})`,
      );
    }
    feeRate = clamp(pool.feeRate, 0.00001, 0.1);
  }
  const protocolCut = Number.isFinite(pool.protocolFeeCut)
    ? clamp(pool.protocolFeeCut, 0, 0.8)
    : 0;
  const netLpFeeRate = feeRate * (1 - protocolCut);

  const isAmmV2 = pool.poolKind === "amm_v2";
  const isDlmm = pool.poolKind === "dlmm";
  const dlmmBinStepBps = pool.dlmmBinStepBps ?? 20;
  const startedInRange = isAmmV2 ? true : p0 > pMin && p0 < pMax;

  const evaluateBounded = (targetPrice: number) =>
    isDlmm
      ? evaluateDlmmUniformPosition(notionalUsd, p0, targetPrice, pMin, pMax, dlmmBinStepBps)
      : evaluateClmmPosition(notionalUsd, p0, targetPrice, pMin, pMax);

  let initialBaseAmount: number;
  let initialQuoteUsdValue: number;
  let baseWeightPct: number;
  let quoteWeightPct: number;

  if (isAmmV2) {
    initialQuoteUsdValue = notionalUsd * 0.5;
    initialBaseAmount = initialQuoteUsdValue / p0;
    baseWeightPct = 50;
    quoteWeightPct = 50;
  } else {
    const baseEval = evaluateBounded(p0);
    initialBaseAmount = baseEval.initialBase;
    initialQuoteUsdValue = baseEval.initialQuote;
    baseWeightPct = round(((initialBaseAmount * p0) / notionalUsd) * 100, 2);
    quoteWeightPct = round((initialQuoteUsdValue / notionalUsd) * 100, 2);
  }

  const rawEfficiency = isAmmV2 ? 1 : computeCapitalEfficiencyMultiplier(p0, pMin, pMax);
  const relativeConcentration = isAmmV2
    ? 1
    : startedInRange
      ? clamp(rawEfficiency / CLMM_BENCHMARK_EFFICIENCY, 0.15, 4.0)
      : 0;

  const tvlUsd = Math.max(0, pool.reserveUsd);
  const postDepositTvlUsd = tvlUsd + notionalUsd;
  // Unadjusted pool-wide 24h Fee APR (per $1 of existing TVL) vs post-deposit dilution-adjusted pro-rata share
  const poolWideFeeApr24hPct =
    tvlUsd > 0 ? ((Math.max(0, pool.volume24hUsd) * netLpFeeRate) / tvlUsd) * 365 * 100 : 0;
  const postDilutionApr24hPct =
    postDepositTvlUsd > 0
      ? ((Math.max(0, pool.volume24hUsd) * netLpFeeRate) / postDepositTvlUsd) * 365 * 100
      : 0;

  let poolWideFeeAprOhlcvAvgPct: number | null = null;
  let postDilutionAprOhlcvPct: number | null = null;
  let avgDailyVolForCap = Math.max(0, pool.volume24hUsd);
  if (candles.length >= 2 && tvlUsd > 0) {
    if (candlesTimeframe === "day") {
      const slice = candles.slice(-Math.min(7, candles.length));
      const avgDailyVol = slice.reduce((s, c) => s + Math.max(0, c.volumeUsd), 0) / slice.length;
      avgDailyVolForCap = Math.min(avgDailyVolForCap, avgDailyVol > 0 ? avgDailyVol : avgDailyVolForCap);
      poolWideFeeAprOhlcvAvgPct = ((avgDailyVol * netLpFeeRate) / tvlUsd) * 365 * 100;
      postDilutionAprOhlcvPct = ((avgDailyVol * netLpFeeRate) / postDepositTvlUsd) * 365 * 100;
    } else {
      const slice = candles.slice(-Math.min(168, candles.length));
      const avgHourlyVol = slice.reduce((s, c) => s + Math.max(0, c.volumeUsd), 0) / slice.length;
      const dailyEq = avgHourlyVol * 24;
      avgDailyVolForCap = Math.min(avgDailyVolForCap, dailyEq > 0 ? dailyEq : avgDailyVolForCap);
      poolWideFeeAprOhlcvAvgPct = ((dailyEq * netLpFeeRate) / tvlUsd) * 365 * 100;
      postDilutionAprOhlcvPct = ((dailyEq * netLpFeeRate) / postDepositTvlUsd) * 365 * 100;
    }
  }

  // Heuristic pro-rata post-deposit TVL-share baseline APR (dampened when 24h volume > 2.5x multi-day average)
  const baselinePoolApr =
    postDilutionAprOhlcvPct !== null &&
    postDilutionAprOhlcvPct > 0 &&
    postDilutionApr24hPct > 2.5 * postDilutionAprOhlcvPct
      ? 0.4 * postDilutionApr24hPct + 0.6 * postDilutionAprOhlcvPct
      : postDilutionApr24hPct;

  const annVol = computeAnnualizedVolatility(candles, candlesTimeframe);
  const horizonSigma = annVol * Math.sqrt(horizonDays / 365);
  const coverage = isAmmV2
    ? {
        empiricalTimeInRangePct: 100,
        empiricalCloseInRangePct: 100,
        outOfRangeBreaches: 0,
        closesInCount: candles.length,
      }
    : computeHistoricalRangeCoverage(candles, pMin, pMax);

  // Price-range eligibility factor:
  // - For amm_v2: 1.0 denotes theoretical full-range [0, inf) price eligibility under the pro-rata TVL-share heuristic (not a measured capture rate).
  // - For clmm/dlmm: discrete bar-close containment frequency heuristic (without tick-level active liquidity distribution data).
  const sampledActiveFraction = isAmmV2
    ? 1
    : startedInRange
      ? candles.length > 0
        ? (coverage.closesInCount + 1) / (candles.length + 1)
        : 1
      : 0;

  const totalPoolHorizonLpFeesCapUsd =
    Math.max(Math.max(0, pool.volume24hUsd), avgDailyVolForCap) * netLpFeeRate * horizonDays;
  const rawFullActiveFeeAprPct = baselinePoolApr * relativeConcentration;
  const uncappedFeeUsd =
    notionalUsd * ((rawFullActiveFeeAprPct * sampledActiveFraction) / 100) * (horizonDays / 365);
  // Position fees can never exceed 100% of total projected pool-wide LP fees over horizonDays
  const projectedFeeEarnedUsd = Math.min(uncappedFeeUsd, totalPoolHorizonLpFeesCapUsd);
  const expectedActiveFeeAprPct =
    notionalUsd > 0 && horizonDays > 0
      ? (projectedFeeEarnedUsd / notionalUsd) * (365 / horizonDays) * 100
      : 0;

  const recHalfWidth = clamp(horizonSigma > 0 ? 1.5 * horizonSigma : 0.2, 0.05, 0.75);
  const recommendedRangeUsd = {
    pMin: round(p0 * Math.exp(-recHalfWidth), p0 < 0.01 ? 8 : 4),
    pMax: round(p0 * Math.exp(recHalfWidth), p0 < 0.01 ? 8 : 4),
    rationale:
      horizonSigma > 0
        ? `Log-normal +/-1.5x ${horizonDays}d realized volatility band (${round(horizonSigma * 100, 2)}% 1-sigma move)`
        : "Default +/-20% symmetric liquidity band (insufficient historical candles for volatility fit)",
  };

  let breakEvenDaysAt1Sigma: number | null = null;
  const dailyFeeRatePct = expectedActiveFeeAprPct / 365;
  if (dailyFeeRatePct > 0 && horizonSigma > 0) {
    const upPrice = p0 * Math.exp(horizonSigma);
    const downPrice = p0 * Math.exp(-horizonSigma);
    const ilUpPct = Math.abs(
      (isAmmV2
        ? computeV2ImpermanentLossRatio(upPrice / p0)
        : evaluateBounded(upPrice).ilRatio) * 100,
    );
    const ilDownPct = Math.abs(
      (isAmmV2
        ? computeV2ImpermanentLossRatio(downPrice / p0)
        : evaluateBounded(downPrice).ilRatio) * 100,
    );
    const worst1SigmaIlPct = Math.max(ilUpPct, ilDownPct);
    breakEvenDaysAt1Sigma = round(worst1SigmaIlPct / dailyFeeRatePct, 1);
  }

  const halfWidthDown = (p0 - pMin) / p0;
  const halfWidthUp = (pMax - p0) / p0;
  const minEdgePct = Math.min(halfWidthDown, halfWidthUp);
  let outOfRangeRiskLevel: LpPlanResult["yieldAndRisk"]["outOfRangeRiskLevel"] = "LOW";
  if (!isAmmV2) {
    if (!startedInRange) {
      outOfRangeRiskLevel = "CRITICAL";
    } else if (
      (horizonSigma > 0 && minEdgePct < 0.75 * horizonSigma) ||
      coverage.empiricalCloseInRangePct < 45
    ) {
      outOfRangeRiskLevel = "HIGH";
    } else if (
      (horizonSigma > 0 && minEdgePct < 1.35 * horizonSigma) ||
      coverage.empiricalCloseInRangePct < 75
    ) {
      outOfRangeRiskLevel = "MODERATE";
    }
  }

  const riskFlags: LpRiskFlag[] = [];
  if (!startedInRange) {
    riskFlags.push({
      code: "OUT_OF_RANGE_ALREADY",
      severity: "CRITICAL",
      message: `Current spot price ($${round(p0, 6)}) is already outside [${round(pMin, 6)}, ${round(pMax, 6)}]; position is 100% single-sided and earning 0 fees.`,
    });
  } else if (outOfRangeRiskLevel === "HIGH") {
    riskFlags.push({
      code: "HIGH_OUT_OF_RANGE_RISK",
      severity: "WARN",
      message: `Range edge (${round(minEdgePct * 100, 1)}%) is narrower than 0.75x ${horizonDays}d sigma (${round(horizonSigma * 100, 1)}%) or sampled bar-close containment (${coverage.empiricalCloseInRangePct}%) < 45%.`,
    });
  }
  if (tvlUsd < 25_000) {
    riskFlags.push({
      code: "LOW_TVL_ILLIQUID",
      severity: tvlUsd < 5_000 ? "CRITICAL" : "WARN",
      message: `Pool TVL ($${round(tvlUsd, 2)}) is thin; LP entry/exit price impact and rug risk are elevated.`,
    });
  }
  if (tvlUsd > 0 && pool.volume24hUsd / tvlUsd > 20) {
    riskFlags.push({
      code: "EXTREME_TURNOVER_TRAP",
      severity: "WARN",
      message: `24h Volume/TVL turnover is ${round(pool.volume24hUsd / tvlUsd, 1)}x (>20x), indicating transient meme frenzy, wash flow, or depleted post-dump liquidity.`,
    });
  }
  if (!isVerifiedSolanaStablecoinMint(pool.quoteToken.mint)) {
    riskFlags.push({
      code: "VOLATILE_QUOTE_PAIR",
      severity: "WARN",
      message: `Quote mint (${pool.quoteToken.mint || "unknown"}, symbol ${pool.quoteToken.symbol}) is not a verified Solana Mainnet USD stablecoin mint; USD stress matrix holds quote USD constant as a single-leg counterfactual while true pair IL tracks ${pool.baseToken.symbol}/${pool.quoteToken.symbol}.`,
    });
  }
  if (pool.feeTierSource === "dex-default-tier" && input.feeRateOverride === undefined) {
    riskFlags.push({
      code: "FEE_TIER_ESTIMATED",
      severity: "INFO",
      message: `Exact on-chain fee tier was not returned by upstream API; defaulted to ${round(feeRate * 10000, 2)} bps for ${pool.dexName}.`,
    });
  }
  if (solanaL1.checked && !solanaL1.verified) {
    riskFlags.push({
      code: "SOLANA_L1_UNVERIFIED",
      severity: "WARN",
      message: solanaL1.error
        ? `Solana L1 verification degraded: ${solanaL1.error}`
        : "Pool account could not be confirmed on Solana Mainnet L1.",
    });
  }

  // Stress Matrix (-50% .. +100%):
  // Combines exact terminal price-shock IL (pureImpermanentLossUsd) with an explicitly
  // scenario-independent baseline horizon fee estimate (projectedFeeEarnedUsd = fullInRangeHorizonFeeUsd * activeFeeCaptureFraction).
  const priceDigits = p0 < 0.001 ? 9 : p0 < 1 ? 6 : 4;
  const roundedCaptureFraction = round(sampledActiveFraction, 4);
  const roundedBaselineFeeUsd = round(projectedFeeEarnedUsd, 2);

  const stressMatrix: LpStressRow[] = DEFAULT_STRESS_SHOCKS_PCT.map((shockPct) => {
    const ratio = 1 + shockPct / 100;
    const p1 = p0 * ratio;
    const v2IlPct = computeV2ImpermanentLossRatio(ratio) * 100;

    if (isAmmV2) {
      const lpVal = notionalUsd * Math.sqrt(ratio);
      const holdVal = notionalUsd * ((1 + ratio) / 2);
      const pureIlUsd = lpVal - holdVal;
      const netVsHoldUsd = pureIlUsd + projectedFeeEarnedUsd;
      const netYieldVsHoldPct = holdVal > 0 ? (netVsHoldUsd / holdVal) * 100 : 0;
      const totalPnlVsInitialUsd = lpVal + projectedFeeEarnedUsd - notionalUsd;

      return {
        shockPct,
        shockedPriceUsd: round(p1, priceDigits),
        inRange: true,
        rangePosition: "IN_RANGE",
        activeFeeCaptureFraction: 1,
        v2ImpermanentLossPct: round(v2IlPct, 4),
        clmmImpermanentLossPct: round(v2IlPct, 4),
        clmmPositionValueUsd: round(lpVal, 2),
        holdValueUsd: round(holdVal, 2),
        pureImpermanentLossUsd: round(pureIlUsd, 2),
        projectedFeeEarnedUsd: roundedBaselineFeeUsd,
        netVsHoldUsd: round(netVsHoldUsd, 2),
        netYieldVsHoldPct: round(netYieldVsHoldPct, 4),
        totalPnlVsInitialUsd: round(totalPnlVsInitialUsd, 2),
      };
    }

    const bounded = evaluateBounded(p1);
    const inRange = p1 >= pMin && p1 <= pMax;
    const rangePosition: LpStressRow["rangePosition"] =
      p1 < pMin ? "BELOW_MIN" : p1 > pMax ? "ABOVE_MAX" : "IN_RANGE";

    const pureIlUsd = bounded.lpValueUsd - bounded.holdValueUsd;
    const netVsHoldUsd = pureIlUsd + projectedFeeEarnedUsd;
    const netYieldVsHoldPct =
      bounded.holdValueUsd > 0 ? (netVsHoldUsd / bounded.holdValueUsd) * 100 : 0;
    const totalPnlVsInitialUsd = bounded.lpValueUsd + projectedFeeEarnedUsd - notionalUsd;

    return {
      shockPct,
      shockedPriceUsd: round(p1, priceDigits),
      inRange,
      rangePosition,
      activeFeeCaptureFraction: roundedCaptureFraction,
      v2ImpermanentLossPct: round(v2IlPct, 4),
      clmmImpermanentLossPct: round(bounded.ilRatio * 100, 4),
      clmmPositionValueUsd: round(bounded.lpValueUsd, 2),
      holdValueUsd: round(bounded.holdValueUsd, 2),
      pureImpermanentLossUsd: round(pureIlUsd, 2),
      projectedFeeEarnedUsd: roundedBaselineFeeUsd,
      netVsHoldUsd: round(netVsHoldUsd, 2),
      netYieldVsHoldPct: round(netYieldVsHoldPct, 4),
      totalPnlVsInitialUsd: round(totalPnlVsInitialUsd, 2),
    };
  });

  const hasCritical = riskFlags.some((f) => f.severity === "CRITICAL");
  const shock25Up = stressMatrix.find((r) => r.shockPct === 25);
  const shock20Down = stressMatrix.find((r) => r.shockPct === -20);
  const worstModNet = Math.min(
    shock25Up?.netYieldVsHoldPct ?? 0,
    shock20Down?.netYieldVsHoldPct ?? 0,
  );

  let verdict: LpPlanResult["yieldAndRisk"]["verdict"] = "SAFE";
  if (hasCritical || tvlUsd < 5_000 || expectedActiveFeeAprPct <= 0) {
    verdict = "AVOID";
  } else if (
    outOfRangeRiskLevel === "HIGH" ||
    tvlUsd < 25_000 ||
    worstModNet < -8 ||
    riskFlags.some((f) => f.severity === "WARN")
  ) {
    verdict = "CAUTION";
  }

  const generatedAt = new Date().toISOString();
  const rangeWidthPct = round(((pMax - pMin) / p0) * 100, 2);

  const citations = [
    `CoinGecko Onchain Pool (${pool.dataSource}): ${pool.endpoint}`,
    `CoinGecko Historical OHLCV (${candlesTimeframe}, ${candles.length} bars): /networks/solana/pools/${pool.address}/ohlcv/${candlesTimeframe}`,
    `Heuristic Fee Scenario (${pool.feeTierSource}): ${round(feeRate * 10000, 2)} bps gross (${round(protocolCut * 100, 1)}% protocol cut); assumes post-deposit pro-rata TVL share (${round((notionalUsd / Math.max(1, postDepositTvlUsd)) * 100, 3)}%) and ${isAmmV2 ? "theoretical full-range V2 price eligibility (activeFeeCaptureFraction=1.0 assumption, not measured capture)" : `sampled bar-close containment heuristic (${coverage.empiricalCloseInRangePct}%) without tick-level active liquidity data`}`,
    ...(solanaL1.rpcEndpoint
      ? [`Solana Mainnet L1 RPC (${solanaL1.rpcEndpoint}): slot ${solanaL1.slot ?? "n/a"}, owner ${solanaL1.poolOwnerLabel ?? solanaL1.poolOwnerProgram ?? "unverified"}`]
      : []),
  ];

  const attestation = await buildMemoAttestation("lp-plan", pool.address, verdict, {
    poolAddress: pool.address,
    notionalUsd: round(notionalUsd, 2),
    pMin: round(pMin, priceDigits),
    pMax: round(pMax, priceDigits),
    horizonDays,
    expectedActiveFeeAprPct: round(expectedActiveFeeAprPct, 2),
    verdict,
  });

  return {
    schemaVersion: "1.0.0",
    attribution: ATTRIBUTION,
    generatedAt,
    pool,
    candlesCount: candles.length,
    candlesTimeframe,
    position: {
      valuationMode: isAmmV2
        ? "full_range_amm_v2_ignores_bounds"
        : isDlmm
          ? "discrete_dlmm_uniform_bins_bounded"
          : "concentrated_clmm_bounded",
      notionalUsd: round(notionalUsd, 2),
      horizonDays,
      currentPriceUsd: round(p0, priceDigits),
      pMin: round(pMin, priceDigits),
      pMax: round(pMax, priceDigits),
      rangeWidthPct,
      startedInRange,
      initialBaseAmount: round(initialBaseAmount, 6),
      initialQuoteUsdValue: round(initialQuoteUsdValue, 2),
      baseWeightPct,
      quoteWeightPct,
      capitalEfficiencyMultiplier: round(rawEfficiency, 4),
      relativeConcentrationFactor: round(relativeConcentration, 4),
    },
    yieldAndRisk: {
      feeProjectionModel: "heuristic_post_deposit_pro_rata_tvl_share",
      feeRateBps: round(feeRate * 10000, 2),
      protocolFeeCutPct: round(protocolCut * 100, 2),
      netLpFeeBps: round(netLpFeeRate * 10000, 2),
      poolWideFeeApr24hPct: round(poolWideFeeApr24hPct, 2),
      poolWideFeeAprOhlcvAvgPct:
        poolWideFeeAprOhlcvAvgPct !== null ? round(poolWideFeeAprOhlcvAvgPct, 2) : null,
      expectedActiveFeeAprPct: round(expectedActiveFeeAprPct, 2),
      projectedFeeEarnedUsd: roundedBaselineFeeUsd,
      annualizedVolatilityPct: round(annVol * 100, 2),
      horizonSigmaPct: round(horizonSigma * 100, 2),
      empiricalTimeInRangePct: coverage.empiricalTimeInRangePct,
      empiricalCloseInRangePct: coverage.empiricalCloseInRangePct,
      outOfRangeBreaches: coverage.outOfRangeBreaches,
      outOfRangeRiskLevel,
      breakEvenDaysAt1Sigma,
      recommendedRangeUsd,
      verdict,
      riskFlags,
    },
    stressMatrix,
    solanaL1,
    citations,
    decisionDigest: attestation.decisionDigest,
    attestation,
    disclaimer: READ_ONLY_DISCLAIMER,
  };
}
