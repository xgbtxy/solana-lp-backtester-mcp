import {
  ATTRIBUTION,
  READ_ONLY_DISCLAIMER,
  type BacktestInput,
  type BacktestResult,
  type LpPlanInput,
  type LpPlanResult,
  type PoolCompareResult,
  type PoolComparisonEntry,
  type PoolSnapshot,
} from "./types.js";
import { CoinGeckoSolanaClient } from "./coingecko.js";
import { SolanaL1Client } from "./solana.js";
import { buildLpPositionPlan, clamp, round } from "./math.js";
import { runSurvivorshipFreeBacktest } from "./backtest.js";
import { buildMemoAttestation, serializeUnsignedMemoTransaction } from "./solanaTx.js";

export class QuantEngine {
  readonly cg: CoinGeckoSolanaClient;
  readonly solana: SolanaL1Client;

  constructor(opts: { cg: CoinGeckoSolanaClient; solana: SolanaL1Client }) {
    this.cg = opts.cg;
    this.solana = opts.solana;
  }

  async listTopPools(opts?: {
    dexFilter?: "all" | "raydium" | "orca" | "meteora";
    minReserveUsd?: number;
    limit?: number;
  }): Promise<{
    attribution: string;
    generatedAt: string;
    dataSource: string;
    endpoint: string;
    count: number;
    pools: PoolSnapshot[];
  }> {
    const res = await this.cg.topSolanaPools(opts);
    return {
      attribution: ATTRIBUTION,
      generatedAt: new Date().toISOString(),
      dataSource: res.dataSource,
      endpoint: res.endpoint,
      count: res.pools.length,
      pools: res.pools,
    };
  }

  async planLpPosition(input: LpPlanInput): Promise<LpPlanResult> {
    const target = input.poolAddress?.trim() || input.query?.trim() || "SOL/USDC";
    const pool = await this.cg.resolvePool(target);
    const horizonDays = clamp(Math.round(Number(input.horizonDays ?? 30)), 1, 365);
    const timeframe: "day" | "hour" = horizonDays <= 3 ? "hour" : "day";
    const limit = timeframe === "hour" ? 72 : Math.max(30, Math.min(90, horizonDays + 15));

    const [ohlcvRes, solanaL1] = await Promise.all([
      this.cg.fetchPoolOhlcv(pool.address, timeframe, limit),
      this.solana.verifyPoolAndMints({
        poolAddress: pool.address,
        baseMint: pool.baseToken.mint,
        quoteMint: pool.quoteToken.mint,
      }),
    ]);

    return buildLpPositionPlan({
      pool,
      candles: ohlcvRes.candles,
      candlesTimeframe: timeframe,
      input,
      solanaL1,
    });
  }

  async backtestStrategy(input: BacktestInput): Promise<BacktestResult> {
    const target = input.poolAddress?.trim() || input.query?.trim() || "SOL/USDC";
    const pool = await this.cg.resolvePool(target);
    const timeframe: "day" | "hour" = input.timeframe === "hour" ? "hour" : "day";
    const limit = clamp(Math.round(Number(input.limit ?? 45)), 15, 120);

    const [ohlcvRes, solanaL1] = await Promise.all([
      this.cg.fetchPoolOhlcv(pool.address, timeframe, limit),
      this.solana.verifyPoolAndMints({
        poolAddress: pool.address,
        baseMint: pool.baseToken.mint,
        quoteMint: pool.quoteToken.mint,
      }),
    ]);

    return runSurvivorshipFreeBacktest({
      pool,
      candles: ohlcvRes.candles,
      timeframe,
      input,
      solanaL1,
    });
  }

  async comparePools(input?: {
    targets?: string[];
    notionalUsd?: number;
    rangePct?: number;
    horizonDays?: number;
  }): Promise<PoolCompareResult> {
    const defaultTargets = [
      "raydium-sol-usdc",
      "orca-sol-usdc",
      "meteora-sol-usdc",
    ];
    const rawTargets =
      input?.targets && input.targets.length > 0 ? input.targets : defaultTargets;
    const uniqueTargets = [...new Set(rawTargets.map((t) => t.trim()).filter(Boolean))];
    if (uniqueTargets.length < 2 || uniqueTargets.length > 5) {
      throw new Error("compare_solana_pools requires between 2 and 5 distinct pool targets");
    }

    const notionalUsd = clamp(Number(input?.notionalUsd ?? 2500), 10, 10_000_000);
    const rangePct = clamp(Number(input?.rangePct ?? 20), 2, 90);
    const horizonDays = clamp(Math.round(Number(input?.horizonDays ?? 30)), 1, 365);

    const rawPlans = await Promise.all(
      uniqueTargets.map((t) =>
        this.planLpPosition({
          query: t,
          notionalUsd,
          rangePct,
          horizonDays,
        }),
      ),
    );

    // Deduplicate by resolved on-chain pool address so two aliases for one pool cannot masquerade as two distinct pools
    const byPoolAddress = new Map<string, (typeof rawPlans)[number]>();
    for (const p of rawPlans) {
      if (!byPoolAddress.has(p.pool.address)) {
        byPoolAddress.set(p.pool.address, p);
      }
    }
    const plans = [...byPoolAddress.values()];
    if (plans.length < 2) {
      throw new Error(
        "compare_solana_pools requires at least 2 distinct resolved Solana pool addresses",
      );
    }

    const rawEntries = plans.map((p) => {
      const plus25 = p.stressMatrix.find((r) => r.shockPct === 25)?.netYieldVsHoldPct ?? 0;
      const minus20 = p.stressMatrix.find((r) => r.shockPct === -20)?.netYieldVsHoldPct ?? 0;
      const score =
        (p.yieldAndRisk.verdict === "SAFE" ? 100 : p.yieldAndRisk.verdict === "CAUTION" ? 50 : 0) +
        Math.min(60, p.yieldAndRisk.expectedActiveFeeAprPct * 0.4) +
        (plus25 + minus20);
      return { plan: p, plus25, minus20, score };
    });

    rawEntries.sort((a, b) => b.score - a.score);

    const entries: PoolComparisonEntry[] = rawEntries.map((item, i) => ({
      rank: i + 1,
      address: item.plan.pool.address,
      name: item.plan.pool.name,
      dexName: item.plan.pool.dexName,
      poolKind: item.plan.pool.poolKind,
      valuationMode: item.plan.position.valuationMode,
      priceUsd: item.plan.position.currentPriceUsd,
      reserveUsd: round(item.plan.pool.reserveUsd, 2),
      volume24hUsd: round(item.plan.pool.volume24hUsd, 2),
      feeRateBps: item.plan.yieldAndRisk.feeRateBps,
      poolWideFeeApr24hPct: item.plan.yieldAndRisk.poolWideFeeApr24hPct,
      expectedActiveFeeAprPct: item.plan.yieldAndRisk.expectedActiveFeeAprPct,
      annualizedVolatilityPct: item.plan.yieldAndRisk.annualizedVolatilityPct,
      empiricalTimeInRangePct: item.plan.yieldAndRisk.empiricalTimeInRangePct,
      netYieldAtPlus25Pct: item.plus25,
      netYieldAtMinus20Pct: item.minus20,
      verdict: item.plan.yieldAndRisk.verdict,
    }));

    const recommendedPool =
      entries.find((e) => e.verdict !== "AVOID") ?? entries[0] ?? null;
    const highestRiskPool = entries.length > 0 ? entries[entries.length - 1] : null;

    const citations = [...new Set(plans.flatMap((p) => p.citations))];
    const attestation = await buildMemoAttestation(
      "compare",
      recommendedPool?.address ?? "multi",
      recommendedPool?.verdict ?? "CAUTION",
      {
        targets: entries.map((e) => e.address),
        notionalUsd,
        rangePct,
        horizonDays,
        recommended: recommendedPool?.address ?? null,
      },
    );

    return {
      schemaVersion: "1.0.0",
      attribution: ATTRIBUTION,
      generatedAt: new Date().toISOString(),
      notionalUsd,
      rangePct,
      horizonDays,
      count: entries.length,
      recommendedPool,
      highestRiskPool,
      entries,
      citations,
      decisionDigest: attestation.decisionDigest,
      attestation,
      disclaimer: READ_ONLY_DISCLAIMER,
    };
  }

  async buildUnsignedLpAuditTx(params: {
    feePayer: string;
    lpInput: LpPlanInput;
  }): Promise<{
    transaction: string;
    plan: LpPlanResult;
    recentBlockhash: string;
    lastValidBlockHeight: number;
  }> {
    const [plan, bh] = await Promise.all([
      this.planLpPosition(params.lpInput),
      this.solana.getLatestBlockhash(),
    ]);
    const transaction = serializeUnsignedMemoTransaction({
      feePayer: params.feePayer,
      recentBlockhash: bh.blockhash,
      memoUtf8: plan.attestation.instruction.dataUtf8,
    });
    return {
      transaction,
      plan,
      recentBlockhash: bh.blockhash,
      lastValidBlockHeight: bh.lastValidBlockHeight,
    };
  }
}
