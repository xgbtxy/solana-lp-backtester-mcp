import {
  ATTRIBUTION,
  READ_ONLY_DISCLAIMER,
  type BacktestCurvePoint,
  type BacktestInput,
  type BacktestResult,
  type BacktestTrade,
  type OhlcvCandle,
  type PoolMortalityDiagnostics,
  type PoolSnapshot,
  type SolanaL1PoolVerification,
  type StrategyId,
} from "./types.js";
import { clamp, round } from "./math.js";
import { buildMemoAttestation } from "./solanaTx.js";

export interface AmmSwapCost {
  inputUsd: number;
  feeUsd: number;
  slippageUsd: number;
  slippageBps: number;
  netOutputUsd: number;
}

export interface QuoteToBaseExecution extends AmmSwapCost {
  baseUnitsOut: number;
  poolBaseReserve: number;
  poolQuoteReserveUsd: number;
}

export interface BaseToQuoteExecution extends AmmSwapCost {
  baseUnitsIn: number;
  poolBaseReserve: number;
  poolQuoteReserveUsd: number;
}

/**
 * Calibrates the reference constant-product depth parameter k = X_ref * Y_ref from the pool's
 * observed spot price P_ref and total USD liquidity reserve R_ref (Y_ref = R_ref / 2, X_ref = Y_ref / P_ref).
 */
export function computePoolInvariantK(referencePriceUsd: number, referenceReserveUsd: number): number {
  const safePrice =
    Number.isFinite(referencePriceUsd) && referencePriceUsd > 0 ? referencePriceUsd : 1;
  const quoteReserveRef = Math.max(1, Number.isFinite(referenceReserveUsd) ? referenceReserveUsd * 0.5 : 1);
  const baseReserveRef = quoteReserveRef / safePrice;
  return baseReserveRef * quoteReserveRef;
}

/**
 * Validates that an AMM swap fee rate is finite and within [0, 0.2] (0-2000 bps).
 * Rejects NaN, Infinity, negative fees, or >20% fees instead of silently substituting defaults.
 */
export function validateSwapFeeRate(feeRate: number): number {
  if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate > 0.2) {
    throw new Error(
      `Invalid AMM swap feeRate (${feeRate}): must be finite and within [0, 0.2]`,
    );
  }
  return feeRate;
}

/**
 * Per-fill constant-product equilibrium-depth ENTRY swap approximation: Quote USD -> Base Token units.
 *
 * Economic assumption: Because historical CoinGecko OHLCV bars reflect external market prices restored
 * by market-wide arbitrage between bars, pre-trade pool reserves at bar execution price P are modeled at
 * equilibrium depth X(P) = sqrt(k / P), Y(P) = sqrt(k * P) rather than persisting a single simulated
 * trader's reserve distortion across subsequent historical bars.
 *
 * Within each fill at spot P, exact single-swap value accounting holds:
 *   quoteInUsd === feeUsd + slippageUsd + (baseUnitsOut * P).
 */
export function executeAmmQuoteToBase(
  quoteInUsd: number,
  executionPriceUsd: number,
  invariantK: number,
  feeRate: number,
): QuoteToBaseExecution {
  const safeFee = validateSwapFeeRate(feeRate);
  if (
    !Number.isFinite(quoteInUsd) ||
    quoteInUsd <= 0 ||
    !Number.isFinite(executionPriceUsd) ||
    executionPriceUsd <= 0
  ) {
    return {
      inputUsd: 0,
      feeUsd: 0,
      slippageUsd: 0,
      slippageBps: 0,
      netOutputUsd: 0,
      baseUnitsOut: 0,
      poolBaseReserve: 0,
      poolQuoteReserveUsd: 0,
    };
  }
  const safeK = Math.max(1e-12, Number.isFinite(invariantK) && invariantK > 0 ? invariantK : 1);

  const poolQuoteReserveUsd = Math.sqrt(safeK * executionPriceUsd);
  const poolBaseReserve = Math.sqrt(safeK / executionPriceUsd);

  const feeUsd = quoteInUsd * safeFee;
  const quoteAfterFee = quoteInUsd - feeUsd;
  const baseUnitsOut = (poolBaseReserve * quoteAfterFee) / (poolQuoteReserveUsd + quoteAfterFee);
  const acquiredSpotValueUsd = baseUnitsOut * executionPriceUsd;
  const slippageUsd = Math.max(0, quoteAfterFee - acquiredSpotValueUsd);
  const slippageFraction = quoteAfterFee > 0 ? slippageUsd / quoteAfterFee : 0;

  return {
    inputUsd: quoteInUsd,
    feeUsd,
    slippageUsd,
    slippageBps: round(slippageFraction * 10000, 2),
    netOutputUsd: acquiredSpotValueUsd,
    baseUnitsOut,
    poolBaseReserve,
    poolQuoteReserveUsd,
  };
}

/**
 * Per-fill constant-product equilibrium-depth EXIT swap approximation: Base Token units -> Quote USD
 * against pre-trade equilibrium reserves X(P) = sqrt(k / P), Y(P) = sqrt(k * P) at bar price P.
 *
 * Within each fill at spot P, exact single-swap value accounting holds:
 *   (baseUnitsIn * P) === feeUsd + slippageUsd + quoteUsdOut.
 */
export function executeAmmBaseToQuote(
  baseUnitsIn: number,
  executionPriceUsd: number,
  invariantK: number,
  feeRate: number,
): BaseToQuoteExecution {
  const safeFee = validateSwapFeeRate(feeRate);
  if (
    !Number.isFinite(baseUnitsIn) ||
    baseUnitsIn <= 0 ||
    !Number.isFinite(executionPriceUsd) ||
    executionPriceUsd <= 0
  ) {
    return {
      baseUnitsIn: 0,
      inputUsd: 0,
      feeUsd: 0,
      slippageUsd: 0,
      slippageBps: 0,
      netOutputUsd: 0,
      poolBaseReserve: 0,
      poolQuoteReserveUsd: 0,
    };
  }
  const safeK = Math.max(1e-12, Number.isFinite(invariantK) && invariantK > 0 ? invariantK : 1);

  const poolQuoteReserveUsd = Math.sqrt(safeK * executionPriceUsd);
  const poolBaseReserve = Math.sqrt(safeK / executionPriceUsd);

  const preSwapSpotUsd = baseUnitsIn * executionPriceUsd;
  const feeBaseUnits = baseUnitsIn * safeFee;
  const feeUsd = feeBaseUnits * executionPriceUsd;
  const baseAfterFee = baseUnitsIn - feeBaseUnits;
  const afterFeeSpotUsd = baseAfterFee * executionPriceUsd;

  const quoteUsdOut = (poolQuoteReserveUsd * baseAfterFee) / (poolBaseReserve + baseAfterFee);
  const slippageUsd = Math.max(0, afterFeeSpotUsd - quoteUsdOut);
  const slippageFraction = afterFeeSpotUsd > 0 ? slippageUsd / afterFeeSpotUsd : 0;

  return {
    baseUnitsIn,
    inputUsd: preSwapSpotUsd,
    feeUsd,
    slippageUsd,
    slippageBps: round(slippageFraction * 10000, 2),
    netOutputUsd: quoteUsdOut,
    poolBaseReserve,
    poolQuoteReserveUsd,
  };
}

/**
 * Convenience single-point swap evaluator at unit reference price (P = 1, k = halfReserveUsd^2).
 */
export function computeAmmSwapExecution(
  inputUsd: number,
  feeRate: number,
  halfReserveUsd: number,
): AmmSwapCost {
  const safeHalf = Math.max(1, Number.isFinite(halfReserveUsd) ? halfReserveUsd : 1);
  const res = executeAmmQuoteToBase(inputUsd, 1, safeHalf * safeHalf, feeRate);
  return {
    inputUsd: res.inputUsd,
    feeUsd: res.feeUsd,
    slippageUsd: res.slippageUsd,
    slippageBps: res.slippageBps,
    netOutputUsd: res.netOutputUsd,
  };
}

export function computeSmaSeries(closes: readonly number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(closes.length).fill(null);
  if (period < 1 || closes.length < period) return out;
  let windowSum = 0;
  for (let i = 0; i < closes.length; i++) {
    windowSum += closes[i];
    if (i >= period) {
      windowSum -= closes[i - period];
    }
    if (i >= period - 1) {
      out[i] = windowSum / period;
    }
  }
  return out;
}

export function computeWilderRsiSeries(
  closes: readonly number[],
  period: number,
): Array<number | null> {
  const out: Array<number | null> = new Array(closes.length).fill(null);
  if (period < 2 || closes.length <= period) return out;

  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function computeMaxDrawdownPct(equities: readonly number[]): number {
  let peak = -Infinity;
  let maxDd = 0;
  for (const eq of equities) {
    if (eq > peak) peak = eq;
    if (peak > 0) {
      const dd = ((eq - peak) / peak) * 100;
      if (dd < maxDd) maxDd = dd;
    }
  }
  return round(Math.abs(maxDd), 2);
}

function computeAnnualizedSharpe(
  equities: readonly number[],
  timeframe: "day" | "hour",
): number {
  if (equities.length < 3) return 0;
  const rets: number[] = [];
  for (let i = 1; i < equities.length; i++) {
    if (equities[i - 1] > 0) {
      rets.push(equities[i] / equities[i - 1] - 1);
    }
  }
  if (rets.length < 2) return 0;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / (rets.length - 1);
  const std = Math.sqrt(Math.max(0, variance));
  if (std <= 1e-12) return 0;
  const factor = Math.sqrt(timeframe === "day" ? 365 : 365 * 24);
  return round((mean / std) * factor, 2);
}

function sanitizeOhlcvCandles(rawCandles: readonly OhlcvCandle[]): OhlcvCandle[] {
  return rawCandles
    .filter(
      (c) =>
        Number.isFinite(c.timestamp) &&
        c.timestamp > 0 &&
        Number.isFinite(c.open) &&
        c.open > 0 &&
        Number.isFinite(c.high) &&
        c.high > 0 &&
        Number.isFinite(c.low) &&
        c.low > 0 &&
        Number.isFinite(c.close) &&
        c.close > 0 &&
        Number.isFinite(c.volumeUsd) &&
        c.volumeUsd >= 0,
    )
    .map((c) => ({
      timestamp: c.timestamp,
      open: c.open,
      high: Math.max(c.high, c.open, c.close, c.low),
      low: Math.min(c.low, c.open, c.close, c.high),
      close: c.close,
      volumeUsd: c.volumeUsd,
    }))
    .sort((a, b) => a.timestamp - b.timestamp);
}

export function diagnosePoolMortality(
  pool: PoolSnapshot,
  rawCandles: readonly OhlcvCandle[],
  deployedCapitalUsd: number,
): PoolMortalityDiagnostics {
  const candles = sanitizeOhlcvCandles(rawCandles);
  const reserveUsd = Math.max(0, pool.reserveUsd);
  const halfReserveUsd = Math.max(1, reserveUsd * 0.5);
  const capitalToReservePct =
    reserveUsd > 0 ? round((deployedCapitalUsd / reserveUsd) * 100, 2) : 9999;

  if (candles.length === 0) {
    return {
      classification: "INSUFFICIENT_DATA",
      survivorshipBiasIncluded: true,
      peakClosePrice: 0,
      troughClosePrice: 0,
      finalClosePrice: round(pool.basePriceUsd, pool.basePriceUsd < 0.01 ? 9 : 6),
      peakToFinalDrawdownPct: 0,
      maxHistoricalDrawdownPct: 0,
      currentReserveUsd: round(reserveUsd, 2),
      effectiveAmmHalfReserveUsd: round(halfReserveUsd, 2),
      avgCandleVolumeUsd: 0,
      capitalToReservePct,
      warnings: ["Insufficient valid historical OHLCV observations for mortality classification."],
    };
  }

  let peakClose = 0;
  let troughClose = Infinity;
  let runningPeak = 0;
  let maxHistDd = 0;
  let totalVol = 0;

  for (const c of candles) {
    if (c.close > peakClose) peakClose = c.close;
    if (c.close < troughClose) troughClose = c.close;
    if (c.close > runningPeak) runningPeak = c.close;
    if (runningPeak > 0) {
      const dd = ((c.close - runningPeak) / runningPeak) * 100;
      if (dd < maxHistDd) maxHistDd = dd;
    }
    totalVol += c.volumeUsd;
  }

  const finalClose = candles[candles.length - 1].close;
  const peakToFinalDrawdownPct =
    peakClose > 0 ? round(((finalClose - peakClose) / peakClose) * 100, 2) : 0;
  const avgCandleVolumeUsd = round(totalVol / candles.length, 2);

  let classification: PoolMortalityDiagnostics["classification"] = "HEALTHY_LIQUID";
  if (
    reserveUsd < 5_000 ||
    (peakToFinalDrawdownPct <= -85 && reserveUsd < 25_000) ||
    (candles.length >= 5 && avgCandleVolumeUsd < 300 && reserveUsd < 25_000)
  ) {
    classification = "ZOMBIE_OR_RUGGED";
  } else if (peakToFinalDrawdownPct <= -60 || reserveUsd < 25_000) {
    classification = "DISTRESSED_DECAYED";
  } else if (reserveUsd < 250_000 || avgCandleVolumeUsd < 25_000) {
    classification = "THIN_LONGTAIL";
  }

  const warnings: string[] = [];
  if (classification === "ZOMBIE_OR_RUGGED") {
    warnings.push(
      `Survivorship-bias alert: pool is classified ZOMBIE_OR_RUGGED (reserve $${round(reserveUsd, 2)}, drawdown ${peakToFinalDrawdownPct}% from peak); AMM slippage dominates paper signals.`,
    );
  } else if (classification === "DISTRESSED_DECAYED") {
    warnings.push(
      `Distressed pool: price decayed ${peakToFinalDrawdownPct}% from window peak with $${round(reserveUsd, 2)} remaining TVL.`,
    );
  }
  if (deployedCapitalUsd > halfReserveUsd * 0.0204) {
    warnings.push(
      `Clip size ($${round(deployedCapitalUsd, 2)}) exceeds 2% one-way AMM slippage threshold ($${round(halfReserveUsd / 49, 2)}) for current pool depth.`,
    );
  }

  return {
    classification,
    survivorshipBiasIncluded: true,
    peakClosePrice: round(peakClose, peakClose < 0.01 ? 9 : 6),
    troughClosePrice: round(troughClose, troughClose < 0.01 ? 9 : 6),
    finalClosePrice: round(finalClose, finalClose < 0.01 ? 9 : 6),
    peakToFinalDrawdownPct,
    maxHistoricalDrawdownPct: round(Math.abs(maxHistDd), 2),
    currentReserveUsd: round(reserveUsd, 2),
    effectiveAmmHalfReserveUsd: round(halfReserveUsd, 2),
    avgCandleVolumeUsd,
    capitalToReservePct,
    warnings,
  };
}

/**
 * Simulates causal rule strategies using an explicit double-entry (Quote USD Cash, Base Token Units)
 * portfolio ledger:
 *   - On ENTRY: quoteSpentUsd is debited from netCashUsd; executeAmmQuoteToBase books entryFeeUsd
 *     and entrySlippageUsd immediately as execution losses by crediting baseUnitsOut (< quoteSpentUsd / P)
 *     to netBaseUnits, so immediate post-entry spot equity equals preEntryEquity - entryFeeUsd - entrySlippageUsd.
 *   - While OPEN: mark-to-market equity at bar close C_t is netCashUsd + netBaseUnits * C_t.
 *   - On EXIT: netBaseUnits is debited to 0; executeAmmBaseToQuote deducts exitFeeUsd and exitSlippageUsd
 *     and credits quoteProceedsUsd to netCashUsd.
 *   - Trade realized net cash PnL is realizedNetPnlUsd = quoteProceedsUsd - quoteSpentUsd, satisfying the
 *     exact terminal cash identity: finalNetCashUsd === initialCapitalUsd + sum(trades.realizedNetPnlUsd).
 */
export async function runSurvivorshipFreeBacktest(params: {
  pool: PoolSnapshot;
  candles: OhlcvCandle[];
  timeframe: "day" | "hour";
  input: BacktestInput;
  solanaL1: SolanaL1PoolVerification;
}): Promise<BacktestResult> {
  const { pool, timeframe, input, solanaL1 } = params;
  const candles = sanitizeOhlcvCandles(params.candles);
  if (candles.length < 10) {
    throw new Error(`Backtest requires at least 10 valid positive OHLCV candles (got ${candles.length})`);
  }

  const strategyId: StrategyId = input.strategy ?? "sma_cross";
  if (
    strategyId !== "sma_cross" &&
    strategyId !== "rsi_reversion" &&
    strategyId !== "momentum_breakout"
  ) {
    throw new Error(`Unsupported strategy "${String(strategyId)}"`);
  }

  const initialCapitalUsd = clamp(Number(input.initialCapitalUsd ?? 1000), 10, 10_000_000);
  const tradeSizeFraction = clamp(Number(input.tradeSizeFraction ?? 1.0), 0.1, 1.0);
  let feeRate: number;
  if (input.feeRateOverride !== undefined) {
    if (!Number.isFinite(input.feeRateOverride) || input.feeRateOverride < 0 || input.feeRateOverride > 0.1) {
      throw new Error(
        `Invalid feeRateOverride (${input.feeRateOverride}): must be finite and within [0, 0.1]`,
      );
    }
    feeRate = input.feeRateOverride;
  } else {
    feeRate = validateSwapFeeRate(pool.feeRate);
  }

  const fastPeriod = clamp(Math.round(Number(input.fastPeriod ?? 4)), 2, 40);
  const slowPeriod = clamp(
    Math.round(Number(input.slowPeriod ?? 10)),
    fastPeriod + 1,
    Math.max(fastPeriod + 2, Math.min(80, candles.length - 2)),
  );
  const rsiPeriod = clamp(
    Math.round(Number(input.rsiPeriod ?? 10)),
    3,
    Math.max(4, Math.min(40, candles.length - 3)),
  );
  const rsiOversold = clamp(Number(input.rsiOversold ?? 35), 5, 49);
  const rsiOverbought = clamp(Number(input.rsiOverbought ?? 65), 51, 95);
  const breakoutLookback = clamp(
    Math.round(Number(input.breakoutLookback ?? 7)),
    3,
    Math.max(4, Math.min(50, candles.length - 3)),
  );

  const strategyParams: Record<string, number> =
    strategyId === "sma_cross"
      ? { fastPeriod, slowPeriod }
      : strategyId === "rsi_reversion"
        ? { rsiPeriod, rsiOversold, rsiOverbought }
        : { breakoutLookback };

  const closes = candles.map((c) => c.close);
  const fastSma = strategyId === "sma_cross" ? computeSmaSeries(closes, fastPeriod) : [];
  const slowSma = strategyId === "sma_cross" ? computeSmaSeries(closes, slowPeriod) : [];
  const rsi = strategyId === "rsi_reversion" ? computeWilderRsiSeries(closes, rsiPeriod) : [];

  const refPrice = pool.basePriceUsd > 0 ? pool.basePriceUsd : candles[candles.length - 1].close;
  const invariantK = computePoolInvariantK(refPrice, pool.reserveUsd);
  const refHalfReserveUsd = Math.max(1, pool.reserveUsd * 0.5);
  const mortality = diagnosePoolMortality(pool, candles, initialCapitalUsd * tradeSizeFraction);

  let grossCashUsd = initialCapitalUsd;
  let grossBaseUnits = 0;
  let netCashUsd = initialCapitalUsd;
  let netBaseUnits = 0;
  let inPosition = false;

  let activeEntry: {
    barIndex: number;
    timestamp: number;
    price: number;
    grossQuoteSpentUsd: number;
    netQuoteSpentUsd: number;
    baseUnitsAcquired: number;
    entryFeeUsd: number;
    entrySlippageUsd: number;
    entrySlippageBps: number;
  } | null = null;

  let pendingAction: { kind: "ENTER" | "EXIT"; reason: string } | null = null;
  let totalFeesPaidUsd = 0;
  let totalSlippagePaidUsd = 0;
  const trades: BacktestTrade[] = [];
  const rawGrossEquities: number[] = [];
  const rawNetEquities: number[] = [];
  const equityCurve: BacktestCurvePoint[] = [];

  const firstOpen = candles[0].open;

  const closeOpenPosition = (exitPrice: number, exitTimestamp: number, holdingBars: number, reason: string) => {
    if (!activeEntry) return;
    const grossProceedsUsd = grossBaseUnits * exitPrice;
    grossCashUsd += grossProceedsUsd;
    grossBaseUnits = 0;

    const exitExec = executeAmmBaseToQuote(netBaseUnits, exitPrice, invariantK, feeRate);
    const netProceedsUsd = exitExec.netOutputUsd;
    netCashUsd += netProceedsUsd;
    netBaseUnits = 0;

    totalFeesPaidUsd += exitExec.feeUsd;
    totalSlippagePaidUsd += exitExec.slippageUsd;

    const realizedGrossPnlUsd = grossProceedsUsd - activeEntry.grossQuoteSpentUsd;
    const realizedNetPnlUsd = netProceedsUsd - activeEntry.netQuoteSpentUsd;
    const grossPnlPct =
      activeEntry.grossQuoteSpentUsd > 0
        ? (realizedGrossPnlUsd / activeEntry.grossQuoteSpentUsd) * 100
        : 0;
    const netPnlPct =
      activeEntry.netQuoteSpentUsd > 0
        ? (realizedNetPnlUsd / activeEntry.netQuoteSpentUsd) * 100
        : 0;

    trades.push({
      tradeIndex: trades.length + 1,
      entryTimestamp: activeEntry.timestamp,
      entryIso: new Date(activeEntry.timestamp * 1000).toISOString(),
      exitTimestamp,
      exitIso: new Date(exitTimestamp * 1000).toISOString(),
      entryPrice: round(activeEntry.price, activeEntry.price < 0.01 ? 9 : 6),
      exitPrice: round(exitPrice, exitPrice < 0.01 ? 9 : 6),
      grossCapitalInUsd: round(activeEntry.grossQuoteSpentUsd, 4),
      netCapitalInUsd: round(activeEntry.netQuoteSpentUsd, 4),
      baseUnitsAcquired: round(activeEntry.baseUnitsAcquired, 8),
      entryFeeUsd: round(activeEntry.entryFeeUsd, 4),
      entrySlippageUsd: round(activeEntry.entrySlippageUsd, 4),
      entrySlippageBps: activeEntry.entrySlippageBps,
      exitFeeUsd: round(exitExec.feeUsd, 4),
      exitSlippageUsd: round(exitExec.slippageUsd, 4),
      exitSlippageBps: exitExec.slippageBps,
      grossCapitalOutUsd: round(grossProceedsUsd, 4),
      netCapitalOutUsd: round(netProceedsUsd, 4),
      realizedGrossPnlUsd: round(realizedGrossPnlUsd, 4),
      realizedNetPnlUsd: round(realizedNetPnlUsd, 4),
      grossPnlPct: round(grossPnlPct, 4),
      netPnlPct: round(netPnlPct, 4),
      holdingCandles: Math.max(1, holdingBars),
      exitReason: reason,
    });

    inPosition = false;
    activeEntry = null;
  };

  for (let i = 0; i < candles.length; i++) {
    const bar = candles[i];
    const fillOpen = bar.open;

    // 1. Execute causal signal from bar (i - 1) close at bar i OPEN
    if (pendingAction) {
      if (pendingAction.kind === "ENTER" && !inPosition) {
        // Compute target spend from current marked portfolio equity at fillOpen, capped by available quote cash
        const currentGrossEquity = grossCashUsd + grossBaseUnits * fillOpen;
        const currentNetEquity = netCashUsd + netBaseUnits * fillOpen;
        const grossQuoteSpentUsd = Math.min(grossCashUsd, currentGrossEquity * tradeSizeFraction);
        const netQuoteSpentUsd = Math.min(netCashUsd, currentNetEquity * tradeSizeFraction);
        if (grossQuoteSpentUsd > 0 && netQuoteSpentUsd > 0) {
          grossCashUsd -= grossQuoteSpentUsd;
          grossBaseUnits = grossQuoteSpentUsd / fillOpen;

          netCashUsd -= netQuoteSpentUsd;
          const entryExec = executeAmmQuoteToBase(netQuoteSpentUsd, fillOpen, invariantK, feeRate);
          netBaseUnits = entryExec.baseUnitsOut;
          totalFeesPaidUsd += entryExec.feeUsd;
          totalSlippagePaidUsd += entryExec.slippageUsd;

          inPosition = true;
          activeEntry = {
            barIndex: i,
            timestamp: bar.timestamp,
            price: fillOpen,
            grossQuoteSpentUsd,
            netQuoteSpentUsd,
            baseUnitsAcquired: entryExec.baseUnitsOut,
            entryFeeUsd: entryExec.feeUsd,
            entrySlippageUsd: entryExec.slippageUsd,
            entrySlippageBps: entryExec.slippageBps,
          };
        }
      } else if (pendingAction.kind === "EXIT" && inPosition && activeEntry) {
        closeOpenPosition(fillOpen, bar.timestamp, i - activeEntry.barIndex, pendingAction.reason);
      }
      pendingAction = null;
    }

    // 2. Terminal window close convention: liquidate any remaining open inventory at final bar close
    if (i === candles.length - 1 && inPosition && activeEntry) {
      closeOpenPosition(
        bar.close,
        bar.timestamp,
        i - activeEntry.barIndex + 1,
        "end_of_window_close",
      );
    }

    // 3. Record end-of-bar marked equity curve point (unrounded arrays drive Sharpe & Drawdown)
    const markGross = grossCashUsd + grossBaseUnits * bar.close;
    const markNet = netCashUsd + netBaseUnits * bar.close;
    const buyHold = initialCapitalUsd * (bar.close / firstOpen);
    rawGrossEquities.push(markGross);
    rawNetEquities.push(markNet);
    equityCurve.push({
      timestamp: bar.timestamp,
      close: round(bar.close, bar.close < 0.01 ? 9 : 6),
      grossEquityUsd: round(markGross, 2),
      netEquityUsd: round(markNet, 2),
      buyHoldEquityUsd: round(buyHold, 2),
      inPosition,
    });

    // 4. Evaluate causal signal at bar i close for execution at bar (i + 1) open
    if (i < candles.length - 1) {
      if (strategyId === "sma_cross") {
        const fPrev = i > 0 ? fastSma[i - 1] : null;
        const sPrev = i > 0 ? slowSma[i - 1] : null;
        const fCurr = fastSma[i];
        const sCurr = slowSma[i];
        if (fPrev !== null && sPrev !== null && fCurr !== null && sCurr !== null) {
          if (!inPosition && fPrev <= sPrev && fCurr > sCurr) {
            pendingAction = { kind: "ENTER", reason: "sma_bullish_cross" };
          } else if (inPosition && fPrev >= sPrev && fCurr < sCurr) {
            pendingAction = { kind: "EXIT", reason: "sma_bearish_cross" };
          }
        }
      } else if (strategyId === "rsi_reversion") {
        const rCurr = rsi[i];
        if (rCurr !== null) {
          if (!inPosition && rCurr <= rsiOversold) {
            pendingAction = { kind: "ENTER", reason: "rsi_oversold_entry" };
          } else if (inPosition) {
            if (rCurr >= rsiOverbought) {
              pendingAction = { kind: "EXIT", reason: "rsi_overbought_exit" };
            } else if (activeEntry && bar.close <= activeEntry.price * 0.78) {
              pendingAction = { kind: "EXIT", reason: "protective_22pct_stop" };
            }
          }
        }
      } else if (strategyId === "momentum_breakout") {
        if (i >= breakoutLookback) {
          let prevHigh = -Infinity;
          for (let k = i - breakoutLookback; k < i; k++) {
            if (candles[k].high > prevHigh) prevHigh = candles[k].high;
          }
          const exitLb = Math.max(2, Math.floor(breakoutLookback / 2));
          let prevLow = Infinity;
          for (let k = i - exitLb; k < i; k++) {
            if (candles[k].low < prevLow) prevLow = candles[k].low;
          }
          if (!inPosition && bar.close > prevHigh) {
            pendingAction = { kind: "ENTER", reason: "donchian_high_breakout" };
          } else if (inPosition && bar.close < prevLow) {
            pendingAction = { kind: "EXIT", reason: "trailing_channel_breakdown" };
          }
        }
      }
    }
  }

  const rawBuyHoldFinal = initialCapitalUsd * (candles[candles.length - 1].close / firstOpen);
  const grossFinalEquityUsd = round(grossCashUsd, 2);
  const netFinalEquityUsd = round(netCashUsd, 2);
  const buyHoldFinalEquityUsd = round(rawBuyHoldFinal, 2);

  const grossReturnPct = round(((grossCashUsd - initialCapitalUsd) / initialCapitalUsd) * 100, 4);
  const netReturnPct = round(((netCashUsd - initialCapitalUsd) / initialCapitalUsd) * 100, 4);
  const buyHoldReturnPct = round(((rawBuyHoldFinal - initialCapitalUsd) / initialCapitalUsd) * 100, 4);
  const executionDragPct = round(grossReturnPct - netReturnPct, 4);

  const maxDrawdownGrossPct = computeMaxDrawdownPct(rawGrossEquities);
  const maxDrawdownNetPct = computeMaxDrawdownPct(rawNetEquities);
  const annualizedSharpeNet = computeAnnualizedSharpe(rawNetEquities, timeframe);

  const winningTrades = trades.filter((t) => t.realizedNetPnlUsd > 0).length;
  const losingTrades = trades.filter((t) => t.realizedNetPnlUsd <= 0).length;
  const winRatePct = trades.length > 0 ? round((winningTrades / trades.length) * 100, 2) : 0;

  let grossProfitSum = 0;
  let grossLossAbsSum = 0;
  let totalHoldBars = 0;
  let totalFrictionPct = 0;

  for (const t of trades) {
    if (t.realizedNetPnlUsd > 0) grossProfitSum += t.realizedNetPnlUsd;
    else grossLossAbsSum += Math.abs(t.realizedNetPnlUsd);
    totalHoldBars += t.holdingCandles;
    totalFrictionPct += Math.max(0, t.grossPnlPct - t.netPnlPct);
  }

  const profitFactorNet =
    grossLossAbsSum > 0
      ? round(grossProfitSum / grossLossAbsSum, 3)
      : grossProfitSum > 0
        ? 999
        : null;
  const avgRoundTripFrictionPct =
    trades.length > 0 ? round(totalFrictionPct / trades.length, 4) : 0;

  // Worst-case bar equilibrium-depth 2% price-impact threshold across all historical bars in the window:
  // Because CoinGecko OHLCV provides historical price/volume without historical reserve snapshots, invariant k
  // is a constant-current-depth counterfactual calibrated to current observed reserveUsd at refPrice.
  // Under per-fill equilibrium depth Y(P_t) = sqrt(k * P_t), impact fraction is afterFee / (Y(P_t) + afterFee) <= Q / (Y_min + Q).
  // Setting Q <= Y_min / 49 guarantees <= 2% price impact across every OHLC bar price (open/high/low/close) under that counterfactual k.
  let minObservedBarPrice = Infinity;
  for (const c of candles) {
    const lowFill = Math.min(c.open, c.high, c.low, c.close);
    if (lowFill > 0 && lowFill < minObservedBarPrice) {
      minObservedBarPrice = lowFill;
    }
  }
  if (!Number.isFinite(minObservedBarPrice) || minObservedBarPrice <= 0) {
    minObservedBarPrice = refPrice;
  }
  const minBarEquilibriumQuoteReserveUsd = Math.sqrt(invariantK * minObservedBarPrice);
  // Floor downward to nearest cent so the returned USD clip never exceeds Y_min / 49 even at 0% swap fee
  const maxSafeTradeUsdUnder2PctSlippage =
    Math.floor((minBarEquilibriumQuoteReserveUsd / 49) * 100) / 100;
  const directExecutionCostUsd = round(totalFeesPaidUsd + totalSlippagePaidUsd, 4);

  let breakEvenHorizonCandles: number | null = null;
  if (trades.length > 0 && totalHoldBars > 0) {
    const totalGrossGainPct = trades.reduce((s, t) => s + t.grossPnlPct, 0);
    const avgGrossDriftPerBar = totalGrossGainPct / totalHoldBars;
    if (avgGrossDriftPerBar > 0) {
      breakEvenHorizonCandles = round(avgRoundTripFrictionPct / avgGrossDriftPerBar, 1);
    }
  }

  const generatedAt = new Date().toISOString();
  const verdictTag =
    netReturnPct > 0 && mortality.classification !== "ZOMBIE_OR_RUGGED"
      ? "POSITIVE_NET_EDGE"
      : grossReturnPct > 0 && netReturnPct <= 0
        ? "FRICTION_WIPED_ALPHA"
        : "NEGATIVE_EXPECTANCY";

  const citations = [
    `CoinGecko Onchain Pool (${pool.dataSource}): ${pool.endpoint}`,
    `CoinGecko Survivorship-Bias-Free Pool OHLCV (${timeframe}, ${candles.length} bars): /networks/solana/pools/${pool.address}/ohlcv/${timeframe}`,
    `Counterfactual Constant-Current-Depth Friction Model: ${round(feeRate * 10000, 2)} bps swap fee + per-fill equilibrium depth impact calibrated to current $${round(pool.reserveUsd, 2)} @ $${round(refPrice, 6)} (historical reserve snapshots unavailable in OHLCV; Gross vs Net compares independent zero-friction compounding portfolio against net ledger alongside matched-fill directExecutionCostUsd)`,
    ...(solanaL1.rpcEndpoint
      ? [`Solana Mainnet L1 RPC (${solanaL1.rpcEndpoint}): slot ${solanaL1.slot ?? "n/a"}`]
      : []),
  ];

  const attestation = await buildMemoAttestation("backtest", pool.address, verdictTag, {
    poolAddress: pool.address,
    strategy: strategyId,
    timeframe,
    candlesCount: candles.length,
    initialCapitalUsd: round(initialCapitalUsd, 2),
    grossReturnPct,
    netReturnPct,
    totalTrades: trades.length,
  });

  return {
    schemaVersion: "1.0.0",
    attribution: ATTRIBUTION,
    generatedAt,
    pool,
    strategy: {
      id: strategyId,
      params: strategyParams,
      timeframe,
      candlesCount: candles.length,
      executionModel: "next_bar_open_zero_lookahead",
      ammDepthModel: "constant_current_k_counterfactual_per_fill_depth",
      grossComparisonModel:
        "independent_zero_friction_compounding_portfolio_plus_direct_cost_ledger",
      initialCapitalUsd: round(initialCapitalUsd, 2),
      tradeSizeFraction: round(tradeSizeFraction, 2),
      feeRateBps: round(feeRate * 10000, 2),
    },
    metrics: {
      grossFinalEquityUsd,
      netFinalEquityUsd,
      buyHoldFinalEquityUsd,
      grossReturnPct,
      netReturnPct,
      buyHoldReturnPct,
      executionDragPct,
      directExecutionCostUsd,
      totalFeesPaidUsd: round(totalFeesPaidUsd, 4),
      totalSlippagePaidUsd: round(totalSlippagePaidUsd, 4),
      maxDrawdownGrossPct,
      maxDrawdownNetPct,
      annualizedSharpeNet,
      totalTrades: trades.length,
      winningTrades,
      losingTrades,
      winRatePct,
      profitFactorNet,
      avgRoundTripFrictionPct,
      maxSafeTradeUsdUnder2PctSlippage,
      breakEvenHorizonCandles,
    },
    mortality,
    trades,
    equityCurve,
    solanaL1,
    citations,
    decisionDigest: attestation.decisionDigest,
    attestation,
    disclaimer: READ_ONLY_DISCLAIMER,
  };
}
