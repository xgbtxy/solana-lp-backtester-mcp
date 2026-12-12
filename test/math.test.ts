import { describe, expect, it } from "vitest";
import {
  buildLpPositionPlan,
  CLMM_BENCHMARK_EFFICIENCY,
  computeAnnualizedVolatility,
  computeCapitalEfficiencyMultiplier,
  computeClmmUnitAmounts,
  computeDlmmUniformBinAmounts,
  computeHistoricalRangeCoverage,
  computeV2ImpermanentLossRatio,
  doesPriceIntervalIntersectRange,
  evaluateClmmPosition,
  evaluateDlmmUniformPosition,
} from "../src/core/math.js";
import { ATTRIBUTION, SOLANA_USDC_MINT, SOLANA_WSOL_MINT, type OhlcvCandle, type PoolSnapshot } from "../src/core/types.js";

const SAMPLE_POOL: PoolSnapshot = {
  address: "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv",
  name: "SOL / USDC",
  dexId: "raydium-clmm",
  dexName: "Raydium CLMM",
  poolKind: "clmm",
  baseToken: { mint: SOLANA_WSOL_MINT, symbol: "SOL", name: "Wrapped SOL" },
  quoteToken: { mint: SOLANA_USDC_MINT, symbol: "USDC", name: "USD Coin" },
  basePriceUsd: 100,
  quotePriceUsd: 1,
  priceQuotePerBase: 100,
  reserveUsd: 5_000_000,
  volume24hUsd: 15_000_000,
  volume6hUsd: 4_000_000,
  volume1hUsd: 700_000,
  buys24h: 15000,
  sells24h: 14500,
  priceChange24hPct: 1.5,
  priceChange1hPct: 0.2,
  fdvUsd: 50_000_000_000,
  marketCapUsd: 45_000_000_000,
  poolCreatedAt: "2025-01-01T00:00:00Z",
  feeRate: 0.0004,
  protocolFeeCut: 0.16,
  feeTierSource: "raydium-v3",
  dataSource: "coingecko-pro",
  endpoint: "/networks/solana/pools/3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv",
};

const SAMPLE_CANDLES: OhlcvCandle[] = Array.from({ length: 30 }, (_, i) => {
  const close = 96 + Math.sin(i * 0.4) * 6;
  return {
    timestamp: 1760000000 + i * 86400,
    open: close * 0.995,
    high: close * 1.02,
    low: close * 0.98,
    close,
    volumeUsd: 14_000_000,
  };
});

describe("Module A — Exact V2 & CLMM LP Quantitative Math", () => {
  it("1. computes exact Constant-Product (x*y=k) Impermanent Loss across textbook ratios", () => {
    expect(computeV2ImpermanentLossRatio(1)).toBeCloseTo(0, 12);
    expect(computeV2ImpermanentLossRatio(2)).toBeCloseTo((2 * Math.SQRT2) / 3 - 1, 10); // -5.7191%
    expect(computeV2ImpermanentLossRatio(0.5)).toBeCloseTo(computeV2ImpermanentLossRatio(2), 10);
    expect(computeV2ImpermanentLossRatio(4)).toBeCloseTo(-0.2, 10); // -20.00%
    expect(computeV2ImpermanentLossRatio(0.25)).toBeCloseTo(-0.2, 10);
  });

  it("2. rejects non-positive or non-finite price ratios in V2 IL", () => {
    expect(() => computeV2ImpermanentLossRatio(0)).toThrow();
    expect(() => computeV2ImpermanentLossRatio(-1.5)).toThrow();
    expect(() => computeV2ImpermanentLossRatio(Number.NaN)).toThrow();
  });

  it("3. enforces single-sided CLMM asset boundaries below pMin and above pMax", () => {
    const below = computeClmmUnitAmounts(75, 80, 125);
    expect(below.base).toBeGreaterThan(0);
    expect(below.quote).toBe(0);

    const above = computeClmmUnitAmounts(130, 80, 125);
    expect(above.base).toBe(0);
    expect(above.quote).toBeGreaterThan(0);

    const inside = computeClmmUnitAmounts(100, 80, 125);
    expect(inside.base).toBeGreaterThan(0);
    expect(inside.quote).toBeGreaterThan(0);
  });

  it("4. rejects degenerate or inverted CLMM price bounds", () => {
    expect(() => computeClmmUnitAmounts(100, 120, 100)).toThrow();
    expect(() => computeClmmUnitAmounts(100, 0, 120)).toThrow();
    expect(() => computeClmmUnitAmounts(-10, 80, 120)).toThrow();
  });

  it("5. preserves exact initial USD notional and 0% IL at zero shock", () => {
    const v = evaluateClmmPosition(5000, 100, 100, 80, 125);
    expect(v.initialBase * 100 + v.initialQuote).toBeCloseTo(5000, 8);
    expect(v.lpValueUsd).toBeCloseTo(5000, 8);
    expect(v.holdValueUsd).toBeCloseTo(5000, 8);
    expect(v.ilRatio).toBeCloseTo(0, 12);
  });

  it("6. amplifies Impermanent Loss in Concentrated Liquidity relative to Constant-Product V2", () => {
    const v2Up = computeV2ImpermanentLossRatio(1.2); // +20%
    const clmmTight = evaluateClmmPosition(2500, 100, 120, 85, 115);
    const clmmWide = evaluateClmmPosition(2500, 100, 120, 50, 200);

    expect(clmmTight.ilRatio).toBeLessThan(clmmWide.ilRatio);
    expect(clmmWide.ilRatio).toBeLessThan(v2Up);
    expect(clmmTight.lpValueUsd).toBeLessThan(clmmTight.holdValueUsd);
  });

  it("7. matches theoretical capital efficiency multiplier at [P0/1.25, P0*1.25] and returns 1 out-of-range", () => {
    const eff = computeCapitalEfficiencyMultiplier(100, 80, 125);
    expect(eff).toBeCloseTo(CLMM_BENCHMARK_EFFICIENCY, 6);
    expect(computeCapitalEfficiencyMultiplier(75, 80, 125)).toBe(1);
    expect(computeCapitalEfficiencyMultiplier(130, 80, 125)).toBe(1);
  });

  it("8. computes positive annualized volatility from historical OHLCV log returns", () => {
    const volDay = computeAnnualizedVolatility(SAMPLE_CANDLES, "day");
    const volHour = computeAnnualizedVolatility(SAMPLE_CANDLES, "hour");
    expect(volDay).toBeGreaterThan(0.1);
    expect(volHour).toBeCloseTo(volDay * Math.sqrt(24), 5);
    expect(computeAnnualizedVolatility(SAMPLE_CANDLES.slice(0, 2), "day")).toBe(0);
  });

  it("9. computes discrete bar-close range containment and boundary breach counts accurately", () => {
    const full = computeHistoricalRangeCoverage(SAMPLE_CANDLES, 50, 150);
    expect(full.empiricalTimeInRangePct).toBe(100);
    expect(full.empiricalCloseInRangePct).toBe(100);
    expect(full.outOfRangeBreaches).toBe(0);

    const none = computeHistoricalRangeCoverage(SAMPLE_CANDLES, 200, 250);
    expect(none.empiricalTimeInRangePct).toBe(0);
    expect(none.empiricalCloseInRangePct).toBe(0);

    const tight = computeHistoricalRangeCoverage(SAMPLE_CANDLES, 95, 100);
    expect(tight.empiricalCloseInRangePct).toBeGreaterThan(0);
    expect(tight.empiricalCloseInRangePct).toBeLessThan(100);
    expect(tight.outOfRangeBreaches).toBeGreaterThan(0);
  });

  it("10. checks price interval intersection with [pMin, pMax] and reconciles amm_v2 50/50 stress rows", async () => {
    expect(doesPriceIntervalIntersectRange(100, 110, 80, 120)).toBe(true);
    expect(doesPriceIntervalIntersectRange(100, 150, 80, 120)).toBe(true);
    expect(doesPriceIntervalIntersectRange(100, 80, 120, 140)).toBe(false);

    const v2Plan = await buildLpPositionPlan({
      pool: { ...SAMPLE_POOL, poolKind: "amm_v2", dexId: "raydium", dexName: "Raydium AMM" },
      candles: SAMPLE_CANDLES,
      candlesTimeframe: "day",
      input: { notionalUsd: 2000, rangePct: 10, horizonDays: 30 },
      solanaL1: {
        checked: true,
        verified: true,
        rpcEndpoint: "https://solana-rpc.publicnode.com",
        slot: 388000000,
        poolExists: true,
        poolOwnerProgram: null,
        poolOwnerLabel: null,
        poolExecutable: false,
        baseMintExists: true,
        quoteMintExists: true,
      },
    });
    expect(v2Plan.position.baseWeightPct).toBe(50);
    expect(v2Plan.position.quoteWeightPct).toBe(50);
    for (const row of v2Plan.stressMatrix) {
      expect(row.clmmImpermanentLossPct).toBe(row.v2ImpermanentLossPct);
    }
  });

  it("11. builds full LP Position Plan with 9-point stress matrix (-50% to +100%) and CoinGecko attribution", async () => {
    const plan = await buildLpPositionPlan({
      pool: SAMPLE_POOL,
      candles: SAMPLE_CANDLES,
      candlesTimeframe: "day",
      input: { notionalUsd: 2500, rangePct: 20, horizonDays: 30 },
      solanaL1: {
        checked: true,
        verified: true,
        rpcEndpoint: "https://solana-rpc.publicnode.com",
        slot: 388000000,
        poolExists: true,
        poolOwnerProgram: "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
        poolOwnerLabel: "Raydium CLMM",
        poolExecutable: false,
        baseMintExists: true,
        quoteMintExists: true,
      },
    });

    expect(plan.attribution).toBe(ATTRIBUTION);
    expect(plan.stressMatrix).toHaveLength(9);
    expect(plan.stressMatrix[0].shockPct).toBe(-50);
    expect(plan.stressMatrix[4].shockPct).toBe(0);
    expect(plan.stressMatrix[8].shockPct).toBe(100);
    expect(plan.yieldAndRisk.expectedActiveFeeAprPct).toBeGreaterThan(0);
    expect(plan.yieldAndRisk.verdict).toBe("SAFE");
    expect(plan.decisionDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("12. flags OUT_OF_RANGE_ALREADY and AVOID verdict when spot starts outside [pMin, pMax]", async () => {
    const plan = await buildLpPositionPlan({
      pool: SAMPLE_POOL,
      candles: SAMPLE_CANDLES,
      candlesTimeframe: "day",
      input: { notionalUsd: 2500, pMin: 120, pMax: 150, horizonDays: 30 },
      solanaL1: {
        checked: true,
        verified: true,
        rpcEndpoint: "https://solana-rpc.publicnode.com",
        slot: 388000000,
        poolExists: true,
        poolOwnerProgram: null,
        poolOwnerLabel: null,
        poolExecutable: false,
        baseMintExists: true,
        quoteMintExists: true,
      },
    });

    expect(plan.position.startedInRange).toBe(false);
    expect(plan.yieldAndRisk.expectedActiveFeeAprPct).toBe(0);
    expect(plan.yieldAndRisk.verdict).toBe("AVOID");
    expect(plan.yieldAndRisk.riskFlags.some((f) => f.code === "OUT_OF_RANGE_ALREADY")).toBe(true);
  });

  it("13. flags LOW_TVL_ILLIQUID and EXTREME_TURNOVER_TRAP on thin high-turnover pools", async () => {
    const thinPool: PoolSnapshot = {
      ...SAMPLE_POOL,
      reserveUsd: 2_200,
      volume24hUsd: 180_000,
    };
    const plan = await buildLpPositionPlan({
      pool: thinPool,
      candles: SAMPLE_CANDLES,
      candlesTimeframe: "day",
      input: { notionalUsd: 1000, rangePct: 25 },
      solanaL1: {
        checked: true,
        verified: false,
        rpcEndpoint: null,
        slot: null,
        poolExists: false,
        poolOwnerProgram: null,
        poolOwnerLabel: null,
        poolExecutable: false,
        baseMintExists: false,
        quoteMintExists: false,
        error: "RPC timeout",
      },
    });

    expect(plan.yieldAndRisk.verdict).toBe("AVOID");
    const codes = plan.yieldAndRisk.riskFlags.map((f) => f.code);
    expect(codes).toContain("LOW_TVL_ILLIQUID");
    expect(codes).toContain("EXTREME_TURNOVER_TRAP");
    expect(codes).toContain("SOLANA_L1_UNVERIFIED");
  });

  it("14. dilutes pro-rata fee share on large deposits into thin pools and caps projected fees at 100% of pool fees", async () => {
    const microPool: PoolSnapshot = {
      ...SAMPLE_POOL,
      reserveUsd: 2_000,
      volume24hUsd: 10_000,
      feeRate: 0.0025,
      protocolFeeCut: 0,
    };
    const plan = await buildLpPositionPlan({
      pool: microPool,
      candles: SAMPLE_CANDLES.map((c) => ({ ...c, volumeUsd: 10_000 })),
      candlesTimeframe: "day",
      input: { notionalUsd: 50_000, rangePct: 5, horizonDays: 30 },
      solanaL1: {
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
      },
    });
    // Total 30d pool fees = $10,000 * 0.0025 * 30 = $750; single LP position cannot exceed $750
    expect(plan.yieldAndRisk.feeProjectionModel).toBe("heuristic_post_deposit_pro_rata_tvl_share");
    expect(plan.yieldAndRisk.projectedFeeEarnedUsd).toBeLessThanOrEqual(750);
  });

  it("15. values Meteora DLMM pools using discrete uniform constant-sum bins (discrete_dlmm_uniform_bins_bounded)", async () => {
    const below = computeDlmmUniformBinAmounts(70, 80, 120, 25);
    expect(below.base).toBeGreaterThan(0);
    expect(below.quote).toBe(0);
    const above = computeDlmmUniformBinAmounts(130, 80, 120, 25);
    expect(above.base).toBe(0);
    expect(above.quote).toBeCloseTo(1, 8);

    const dlmmEval = evaluateDlmmUniformPosition(2500, 100, 118, 80, 120, 25);
    expect(dlmmEval.initialBase * 100 + dlmmEval.initialQuote).toBeCloseTo(2500, 8);
    expect(dlmmEval.ilRatio).toBeLessThan(0);
    expect(dlmmEval.lpValueUsd).toBeLessThan(dlmmEval.holdValueUsd);

    const dlmmPlan = await buildLpPositionPlan({
      pool: {
        ...SAMPLE_POOL,
        poolKind: "dlmm",
        dexId: "meteora",
        dexName: "Meteora DLMM",
        dlmmBinStepBps: 10,
      },
      candles: SAMPLE_CANDLES,
      candlesTimeframe: "day",
      input: { notionalUsd: 2500, rangePct: 20, horizonDays: 30 },
      solanaL1: {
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
      },
    });
    expect(dlmmPlan.position.valuationMode).toBe("discrete_dlmm_uniform_bins_bounded");

    // Rejects DLMM ranges requiring > 5000 bins instead of silently distorting binStepBps
    expect(() => computeDlmmUniformBinAmounts(100, 1, 1000, 1)).toThrow(/5000/);

    // Flags spoofed 'USDC' symbol with non-canonical mint address as VOLATILE_QUOTE_PAIR (CAUTION)
    const spoofedStablePlan = await buildLpPositionPlan({
      pool: {
        ...SAMPLE_POOL,
        quoteToken: { mint: "11111111111111111111111111111111", symbol: "USDC", name: "Fake USDC" },
      },
      candles: SAMPLE_CANDLES,
      candlesTimeframe: "day",
      input: { notionalUsd: 2500, rangePct: 20, horizonDays: 30 },
      solanaL1: {
        checked: true,
        verified: true,
        rpcEndpoint: "https://solana-rpc.publicnode.com",
        slot: 388000000,
        poolExists: true,
        poolOwnerProgram: "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
        poolOwnerLabel: "Raydium CLMM",
        poolExecutable: false,
        baseMintExists: true,
        quoteMintExists: true,
      },
    });
    expect(spoofedStablePlan.yieldAndRisk.riskFlags.some((f) => f.code === "VOLATILE_QUOTE_PAIR")).toBe(true);
    expect(spoofedStablePlan.yieldAndRisk.verdict).toBe("CAUTION");
  });

  it("15b. validates and clamps pool.feeRate and feeRateOverride without silent NaN/negative propagation", async () => {
    const l1 = {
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
    for (const badFee of [0, -0.005, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        buildLpPositionPlan({
          pool: { ...SAMPLE_POOL, feeRate: badFee },
          candles: SAMPLE_CANDLES,
          candlesTimeframe: "day",
          input: { notionalUsd: 2500, rangePct: 20 },
          solanaL1: l1,
        }),
      ).rejects.toThrow(/invalid feeRate/i);
    }
    await expect(
      buildLpPositionPlan({
        pool: SAMPLE_POOL,
        candles: SAMPLE_CANDLES,
        candlesTimeframe: "day",
        input: { notionalUsd: 2500, rangePct: 20, feeRateOverride: -0.01 },
        solanaL1: l1,
      }),
    ).rejects.toThrow(/Invalid feeRateOverride/i);

    const clampedHigh = await buildLpPositionPlan({
      pool: { ...SAMPLE_POOL, feeRate: 0.5 },
      candles: SAMPLE_CANDLES,
      candlesTimeframe: "day",
      input: { notionalUsd: 2500, rangePct: 20 },
      solanaL1: l1,
    });
    expect(clampedHigh.yieldAndRisk.feeRateBps).toBe(1000); // clamped to 0.1 (1000 bps)

    const clampedLow = await buildLpPositionPlan({
      pool: { ...SAMPLE_POOL, feeRate: 0.000001 },
      candles: SAMPLE_CANDLES,
      candlesTimeframe: "day",
      input: { notionalUsd: 2500, rangePct: 20 },
      solanaL1: l1,
    });
    expect(clampedLow.yieldAndRisk.feeRateBps).toBe(0.1); // clamped to 0.00001 (0.1 bps)
  });
});
