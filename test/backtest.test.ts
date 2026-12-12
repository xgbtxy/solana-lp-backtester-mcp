import { describe, expect, it } from "vitest";
import {
  computeAmmSwapExecution,
  computePoolInvariantK,
  computeSmaSeries,
  computeWilderRsiSeries,
  diagnosePoolMortality,
  executeAmmBaseToQuote,
  executeAmmQuoteToBase,
  runSurvivorshipFreeBacktest,
} from "../src/core/backtest.js";
import { buildEnginesFromEnv } from "../src/index.js";
import { FIXTURE_POOLS } from "../src/core/fixtures.js";
import type { OhlcvCandle, PoolSnapshot } from "../src/core/types.js";
import { SOLANA_USDC_MINT, SOLANA_WSOL_MINT } from "../src/core/types.js";

const BASE_POOL: PoolSnapshot = {
  address: FIXTURE_POOLS.RAYDIUM_CLMM_SOL_USDC,
  name: "SOL / USDC",
  dexId: "raydium-clmm",
  dexName: "Raydium CLMM",
  poolKind: "clmm",
  baseToken: { mint: SOLANA_WSOL_MINT, symbol: "SOL" },
  quoteToken: { mint: SOLANA_USDC_MINT, symbol: "USDC" },
  basePriceUsd: 150,
  quotePriceUsd: 1,
  priceQuotePerBase: 150,
  reserveUsd: 4_000_000,
  volume24hUsd: 12_000_000,
  volume6hUsd: 3_000_000,
  volume1hUsd: 500_000,
  buys24h: 10000,
  sells24h: 9800,
  priceChange24hPct: 2.1,
  priceChange1hPct: 0.3,
  fdvUsd: null,
  marketCapUsd: null,
  poolCreatedAt: "2025-01-01T00:00:00Z",
  feeRate: 0.0025,
  protocolFeeCut: 0.12,
  feeTierSource: "raydium-v3",
  dataSource: "offline-fixture",
  endpoint: "/networks/solana/pools/test",
};

const UNVERIFIED_L1 = {
  checked: false,
  verified: false,
  rpcEndpoint: null,
  slot: null,
  poolExists: false,
  poolOwnerProgram: null,
  poolOwnerLabel: null,
  poolExecutable: false,
  baseMintExists: false,
  quoteMintExists: false,
};

describe("Module B — Survivorship-Bias-Free DEX Backtester & Dynamic AMM Slippage", () => {
  it("14. satisfies exact x*y=k conservation of USD value on both Quote->Base and Base->Quote swaps across historical prices", () => {
    for (const [notional, fee, halfRes] of [
      [1000, 0.0025, 2_500_000],
      [25_000, 0.0004, 150_000],
      [1000, 0.0025, 925],
    ]) {
      const exec = computeAmmSwapExecution(notional, fee, halfRes);
      expect(exec.feeUsd + exec.slippageUsd + exec.netOutputUsd).toBeCloseTo(notional, 8);
    }

    const k = computePoolInvariantK(150, 4_000_000);
    const entry = executeAmmQuoteToBase(5000, 120, k, 0.0025);
    expect(entry.feeUsd + entry.slippageUsd + entry.baseUnitsOut * 120).toBeCloseTo(5000, 8);

    const exit = executeAmmBaseToQuote(entry.baseUnitsOut, 180, k, 0.0025);
    expect(exit.feeUsd + exit.slippageUsd + exit.netOutputUsd).toBeCloseTo(
      entry.baseUnitsOut * 180,
      8,
    );
  });

  it("15. increases dynamic AMM slippage monotonically as trade notional rises or reserveUsd shrinks", () => {
    const deep = computeAmmSwapExecution(2000, 0.0025, 2_000_000);
    const medium = computeAmmSwapExecution(2000, 0.0025, 50_000);
    const shallow = computeAmmSwapExecution(2000, 0.0025, 1_000);

    expect(deep.slippageBps).toBeLessThan(medium.slippageBps);
    expect(medium.slippageBps).toBeLessThan(shallow.slippageBps);
    expect(shallow.slippageBps).toBeGreaterThan(5000); // >50% impact when clip > half-reserve
  });

  it("16. computes causal SMA and Wilder RSI series accurately", () => {
    const sma = computeSmaSeries([10, 20, 30, 40, 50], 3);
    expect(sma).toEqual([null, null, 20, 30, 40]);

    const upRsi = computeWilderRsiSeries([10, 11, 12, 13, 14, 15], 4);
    expect(upRsi[3]).toBeNull();
    expect(upRsi[4]).toBe(100);
    expect(upRsi[5]).toBe(100);

    const mixedRsi = computeWilderRsiSeries([100, 102, 101, 104, 100, 103, 99], 4);
    expect(mixedRsi[5]).toBeGreaterThan(30);
    expect(mixedRsi[5]).toBeLessThan(70);
  });

  it("17. runs sma_cross, rsi_reversion, and momentum_breakout on liquid SOL/USDC fixture with netReturn < grossReturn", async () => {
    const { demoEngine } = buildEnginesFromEnv({ OFFLINE: "1" });
    for (const strategy of ["sma_cross", "rsi_reversion", "momentum_breakout"] as const) {
      const bt = await demoEngine.backtestStrategy({
        query: "raydium-sol-usdc",
        strategy,
        timeframe: "day",
        limit: 45,
        initialCapitalUsd: 2500,
        demo: true,
      });
      expect(bt.strategy.id).toBe(strategy);
      expect(bt.strategy.ammDepthModel).toBe("constant_current_k_counterfactual_per_fill_depth");
      expect(bt.metrics.directExecutionCostUsd).toBeCloseTo(
        bt.metrics.totalFeesPaidUsd + bt.metrics.totalSlippagePaidUsd,
        3,
      );
      expect(bt.equityCurve.length).toBe(45);
      expect(bt.metrics.totalTrades).toBeGreaterThanOrEqual(1);
      expect(bt.metrics.netReturnPct).toBeLessThan(bt.metrics.grossReturnPct);
      expect(bt.metrics.executionDragPct).toBeGreaterThan(0);
      expect(bt.metrics.totalFeesPaidUsd).toBeGreaterThan(0);
      expect(bt.metrics.totalSlippagePaidUsd).toBeGreaterThan(0);

      // Exact double-entry cash ledger identity: initialCapital + sum(realizedNetPnlUsd) === netFinalEquityUsd
      const sumNetPnl = bt.trades.reduce((acc, t) => acc + t.realizedNetPnlUsd, 0);
      const sumGrossPnl = bt.trades.reduce((acc, t) => acc + t.realizedGrossPnlUsd, 0);
      expect(2500 + sumNetPnl).toBeCloseTo(bt.metrics.netFinalEquityUsd, 1);
      expect(2500 + sumGrossPnl).toBeCloseTo(bt.metrics.grossFinalEquityUsd, 1);
    }
  });

  it("18. exposes survivorship-bias trap on collapsed/illiquid DEADMEME pool where AMM slippage destroys paper alpha", async () => {
    const { demoEngine } = buildEnginesFromEnv({ OFFLINE: "1" });
    const bt = await demoEngine.backtestStrategy({
      query: "deadmeme",
      strategy: "rsi_reversion",
      timeframe: "day",
      limit: 45,
      initialCapitalUsd: 1000,
      demo: true,
    });

    expect(bt.mortality.classification).toBe("ZOMBIE_OR_RUGGED");
    expect(bt.mortality.warnings.length).toBeGreaterThan(0);
    expect(bt.metrics.totalTrades).toBeGreaterThanOrEqual(1);
    // $1000 traded against $925 half-reserve incurs massive slippage drag (>35 percentage points!)
    expect(bt.metrics.executionDragPct).toBeGreaterThan(35);
    expect(bt.metrics.netReturnPct).toBeLessThan(bt.metrics.grossReturnPct - 35);
  });

  it("19. enforces strict zero-lookahead next-bar-open execution (future candle mutation cannot alter earlier fills)", async () => {
    const candlesA: OhlcvCandle[] = Array.from({ length: 24 }, (_, i) => {
      const c = i < 8 ? 100 - i * 1.5 : 88 + (i - 7) * 3.2;
      return {
        timestamp: 1760000000 + i * 86400,
        open: c * 0.99,
        high: c * 1.02,
        low: c * 0.98,
        close: c,
        volumeUsd: 5_000_000,
      };
    });
    const candlesB = candlesA.map((c, idx) =>
      idx >= 18 ? { ...c, open: c.open * 4, high: c.high * 4, close: c.close * 4 } : { ...c },
    );

    const resA = await runSurvivorshipFreeBacktest({
      pool: BASE_POOL,
      candles: candlesA,
      timeframe: "day",
      input: { strategy: "sma_cross", fastPeriod: 3, slowPeriod: 7 },
      solanaL1: UNVERIFIED_L1,
    });
    const resB = await runSurvivorshipFreeBacktest({
      pool: BASE_POOL,
      candles: candlesB,
      timeframe: "day",
      input: { strategy: "sma_cross", fastPeriod: 3, slowPeriod: 7 },
      solanaL1: UNVERIFIED_L1,
    });

    expect(resA.trades.length).toBeGreaterThanOrEqual(1);
    expect(resB.trades.length).toBeGreaterThanOrEqual(1);
    expect(resA.trades[0].entryTimestamp).toBe(resB.trades[0].entryTimestamp);
    expect(resA.trades[0].entryPrice).toBe(resB.trades[0].entryPrice);
  });

  it("20. classifies empty candles as INSUFFICIENT_DATA, healthy pools as HEALTHY_LIQUID, and rejects < 10 candles", async () => {
    const emptyDiag = diagnosePoolMortality(BASE_POOL, [], 1000);
    expect(emptyDiag.classification).toBe("INSUFFICIENT_DATA");

    const shortCandles: OhlcvCandle[] = Array.from({ length: 6 }, (_, i) => ({
      timestamp: 1760000000 + i * 3600,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volumeUsd: 100_000,
    }));

    const diagHealthy = diagnosePoolMortality(BASE_POOL, shortCandles, 1000);
    expect(diagHealthy.classification).toBe("HEALTHY_LIQUID");

    await expect(
      runSurvivorshipFreeBacktest({
        pool: BASE_POOL,
        candles: shortCandles,
        timeframe: "hour",
        input: { strategy: "sma_cross" },
        solanaL1: UNVERIFIED_L1,
      }),
    ).rejects.toThrow(/at least 10/);
  });

  it("21. guarantees <= 200 bps (2.00%) AMM entry and exit price impact at maxSafeTradeUsdUnder2PctSlippage across all OHLC prices", async () => {
    const { demoEngine } = buildEnginesFromEnv({ OFFLINE: "1" });
    const ohlcv = await demoEngine.cg.fetchPoolOhlcv(FIXTURE_POOLS.DEAD_MEME_RUG_POOL, "day", 45);
    const bt = await demoEngine.backtestStrategy({
      query: "deadmeme",
      strategy: "rsi_reversion",
      timeframe: "day",
      limit: 45,
      initialCapitalUsd: 1000,
      demo: true,
    });
    const safeClip = bt.metrics.maxSafeTradeUsdUnder2PctSlippage;
    expect(safeClip).toBeGreaterThan(0);
    const k = computePoolInvariantK(bt.pool.basePriceUsd, bt.pool.reserveUsd);
    for (const c of ohlcv.candles) {
      for (const p of [c.open, c.high, c.low, c.close]) {
        const entrySwap = executeAmmQuoteToBase(safeClip, p, k, bt.pool.feeRate);
        expect(entrySwap.slippageBps).toBeLessThanOrEqual(200);
        const exitSwap = executeAmmBaseToQuote(safeClip / p, p, k, bt.pool.feeRate);
        expect(exitSwap.slippageBps).toBeLessThanOrEqual(200);
      }
    }

    // Verify downward cent flooring even when exact Y_min / 49 is 10.009 USD at 0% fee
    const exactBoundaryReserve = 49 * 10.009 * 2; // Y_ref = 490.441 -> Y_ref / 49 = 10.009 -> floored to 10.00
    const flatCandles: OhlcvCandle[] = Array.from({ length: 12 }, (_, i) => ({
      timestamp: 1760000000 + i * 86400,
      open: 100,
      high: 100,
      low: 100,
      close: 100,
      volumeUsd: 10_000,
    }));
    const zeroFeeBt = await runSurvivorshipFreeBacktest({
      pool: { ...BASE_POOL, basePriceUsd: 100, reserveUsd: exactBoundaryReserve, feeRate: 0 },
      candles: flatCandles,
      timeframe: "day",
      input: { feeRateOverride: 0 },
      solanaL1: UNVERIFIED_L1,
    });
    expect(zeroFeeBt.metrics.maxSafeTradeUsdUnder2PctSlippage).toBe(10);
    const kBoundary = computePoolInvariantK(100, exactBoundaryReserve);
    expect(executeAmmQuoteToBase(10, 100, kBoundary, 0).slippageBps).toBeLessThanOrEqual(200);
  });

  it("22. rejects invalid, negative, NaN, or >20% AMM swap fee rates instead of silently swallowing errors", async () => {
    const k = computePoolInvariantK(100, 1_000_000);
    for (const badFee of [-0.001, Number.NaN, Number.POSITIVE_INFINITY, 0.25]) {
      expect(() => executeAmmQuoteToBase(100, 100, k, badFee)).toThrow(/Invalid AMM swap feeRate/i);
      expect(() => executeAmmBaseToQuote(1, 100, k, badFee)).toThrow(/Invalid AMM swap feeRate/i);
    }

    const candles: OhlcvCandle[] = Array.from({ length: 12 }, (_, i) => ({
      timestamp: 1760000000 + i * 86400,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volumeUsd: 10_000,
    }));

    await expect(
      runSurvivorshipFreeBacktest({
        pool: { ...BASE_POOL, feeRate: -0.01 },
        candles,
        timeframe: "day",
        input: {},
        solanaL1: UNVERIFIED_L1,
      }),
    ).rejects.toThrow(/Invalid AMM swap feeRate/i);

    await expect(
      runSurvivorshipFreeBacktest({
        pool: BASE_POOL,
        candles,
        timeframe: "day",
        input: { feeRateOverride: Number.NaN },
        solanaL1: UNVERIFIED_L1,
      }),
    ).rejects.toThrow(/Invalid feeRateOverride/i);
  });
});
