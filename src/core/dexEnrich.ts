import type { FeeTierSource, PoolKind } from "./types.js";
import { clamp } from "./math.js";
import { readBodyTextBounded } from "./streamRead.js";

export interface DexFeeEnrichment {
  feeRate: number;
  protocolFeeCut: number;
  feeTierSource: FeeTierSource;
  poolKind: PoolKind;
  dlmmBinStepBps?: number;
  dexDisplayName?: string;
  tvlOverrideUsd?: number;
  volume24hOverrideUsd?: number;
}

const MAX_ENRICH_BYTES = 1_048_576; // 1 MiB

async function fetchBoundedJson(
  url: string,
  fetcher: typeof fetch,
  timeoutMs: number,
): Promise<unknown | null> {
  const ctl = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    const res = await fetcher(url, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: ctl.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const txt = await readBodyTextBounded(res, MAX_ENRICH_BYTES);
    return JSON.parse(txt);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function inferPoolKindFromDexId(dexId: string): PoolKind {
  const d = dexId.toLowerCase();
  if (d.includes("meteora") && !d.includes("damm")) return "dlmm";
  if (
    d.includes("clmm") ||
    d.includes("orca") ||
    d.includes("whirlpool") ||
    d.includes("v3")
  ) {
    return "clmm";
  }
  return "amm_v2";
}

export function defaultDexFeeProfile(dexId: string): DexFeeEnrichment {
  const d = dexId.toLowerCase();
  const poolKind = inferPoolKindFromDexId(d);
  if (d.includes("raydium") && d.includes("clmm")) {
    return {
      feeRate: 0.0004,
      protocolFeeCut: 0.16,
      feeTierSource: "dex-default-tier",
      poolKind: "clmm",
      dexDisplayName: "Raydium CLMM",
    };
  }
  if (d.includes("raydium")) {
    return {
      feeRate: 0.0025,
      protocolFeeCut: 0.12,
      feeTierSource: "dex-default-tier",
      poolKind: "amm_v2",
      dexDisplayName: "Raydium AMM",
    };
  }
  if (d.includes("orca")) {
    return {
      feeRate: 0.0004,
      protocolFeeCut: 0.13,
      feeTierSource: "dex-default-tier",
      poolKind: "clmm",
      dexDisplayName: "Orca Whirlpool",
    };
  }
  if (d.includes("meteora") && d.includes("damm")) {
    return {
      feeRate: 0.0025,
      protocolFeeCut: 0.2,
      feeTierSource: "dex-default-tier",
      poolKind: "amm_v2",
      dexDisplayName: "Meteora DAMM",
    };
  }
  if (d.includes("meteora")) {
    return {
      feeRate: 0.0015,
      protocolFeeCut: 0.05,
      feeTierSource: "dex-default-tier",
      poolKind: "dlmm",
      dlmmBinStepBps: 20,
      dexDisplayName: "Meteora DLMM",
    };
  }
  if (d.includes("pancakeswap")) {
    return {
      feeRate: 0.0005,
      protocolFeeCut: 0.32,
      feeTierSource: "dex-default-tier",
      poolKind: "clmm",
      dexDisplayName: "PancakeSwap V3 (Solana)",
    };
  }
  return {
    feeRate: 0.0025,
    protocolFeeCut: 0.15,
    feeTierSource: "dex-default-tier",
    poolKind,
  };
}

/**
 * Queries native Raydium v3, Orca Whirlpools v2, or Meteora DLMM APIs to retrieve exact on-chain
 * pool fee tier, protocol fee cut, and pool architecture when CoinGecko omits pool_fee_percentage.
 */
export async function enrichSolanaDexFeeProfile(params: {
  poolAddress: string;
  dexId: string;
  coingeckoFeePct: number | null;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  enabled?: boolean;
}): Promise<DexFeeEnrichment> {
  const {
    poolAddress,
    dexId,
    coingeckoFeePct,
    fetcher = fetch,
    timeoutMs = 3200,
    enabled = true,
  } = params;

  const fallback = defaultDexFeeProfile(dexId);

  if (!enabled) {
    if (coingeckoFeePct !== null && Number.isFinite(coingeckoFeePct) && coingeckoFeePct > 0) {
      return {
        ...fallback,
        feeRate: clamp(coingeckoFeePct / 100, 0.00001, 0.1),
        feeTierSource: "coingecko-pool-info",
      };
    }
    return fallback;
  }

  const lowerDex = dexId.toLowerCase();

  // 1. Raydium v3
  if (lowerDex.includes("raydium")) {
    const raw = (await fetchBoundedJson(
      `https://api-v3.raydium.io/pools/info/ids?ids=${encodeURIComponent(poolAddress)}`,
      fetcher,
      timeoutMs,
    )) as { data?: Array<Record<string, unknown> | null> } | null;
    const item = raw?.data?.[0];
    if (item && typeof item === "object") {
      const feeRate = Number(item.feeRate);
      const pType = String(item.type ?? "").toLowerCase();
      const isClmm = pType.includes("concentrated") || lowerDex.includes("clmm");
      if (Number.isFinite(feeRate) && feeRate > 0 && feeRate <= 0.1) {
        const tvl = Number(item.tvl);
        const dayObj = item.day as Record<string, unknown> | undefined;
        const dayVol = Number(dayObj?.volume);
        return {
          feeRate,
          protocolFeeCut: isClmm ? 0.16 : 0.12,
          feeTierSource: "raydium-v3",
          poolKind: isClmm ? "clmm" : "amm_v2",
          dexDisplayName: isClmm ? "Raydium CLMM" : "Raydium AMM",
          ...(Number.isFinite(tvl) && tvl > 0 ? { tvlOverrideUsd: tvl } : {}),
          ...(Number.isFinite(dayVol) && dayVol > 0 ? { volume24hOverrideUsd: dayVol } : {}),
        };
      }
    }
  }

  // 2. Orca Whirlpools v2
  if (lowerDex.includes("orca")) {
    const raw = (await fetchBoundedJson(
      `https://api.orca.so/v2/solana/pools/${encodeURIComponent(poolAddress)}`,
      fetcher,
      timeoutMs,
    )) as { data?: Record<string, unknown> } | null;
    const d = raw?.data;
    if (d && typeof d === "object") {
      const feePpm = Number(d.feeRate); // in 1e-6 units (e.g. 400 => 0.0004)
      const protoBps = Number(d.protocolFeeRate); // in 1e-4 units of LP fee (e.g. 1300 => 13%)
      if (Number.isFinite(feePpm) && feePpm > 0 && feePpm <= 100_000) {
        const tvl = Number(d.tvlUsdc);
        return {
          feeRate: feePpm / 1_000_000,
          protocolFeeCut:
            Number.isFinite(protoBps) && protoBps >= 0 && protoBps <= 10_000
              ? protoBps / 10_000
              : 0.13,
          feeTierSource: "orca-v2",
          poolKind: "clmm",
          dexDisplayName: "Orca Whirlpool",
          ...(Number.isFinite(tvl) && tvl > 0 ? { tvlOverrideUsd: tvl } : {}),
        };
      }
    }
  }

  // 3. Meteora DLMM (skip for Meteora DAMM constant-product pools)
  if (lowerDex.includes("meteora") && !lowerDex.includes("damm")) {
    const raw = (await fetchBoundedJson(
      `https://dlmm.datapi.meteora.ag/pools/${encodeURIComponent(poolAddress)}`,
      fetcher,
      timeoutMs,
    )) as Record<string, unknown> | null;
    if (raw && typeof raw === "object" && typeof raw.address === "string") {
      const cfg = (raw.pool_config ?? {}) as Record<string, unknown>;
      const dynFeePct = Number(raw.dynamic_fee_pct);
      const baseFeePct = Number(cfg.base_fee_pct);
      const effPct =
        Number.isFinite(dynFeePct) && dynFeePct > 0
          ? dynFeePct
          : Number.isFinite(baseFeePct) && baseFeePct > 0
            ? baseFeePct
            : NaN;
      if (Number.isFinite(effPct) && effPct > 0 && effPct <= 15) {
        const protoPct = Number(cfg.protocol_fee_pct);
        const binStep = Number(cfg.bin_step);
        const tvl = Number(raw.tvl);
        const volObj = (raw.volume ?? {}) as Record<string, unknown>;
        const vol24 = Number(volObj["24h"]);
        return {
          feeRate: effPct / 100,
          protocolFeeCut:
            Number.isFinite(protoPct) && protoPct >= 0 && protoPct <= 80
              ? protoPct / 100
              : 0.05,
          feeTierSource: "meteora-dlmm",
          poolKind: "dlmm",
          dlmmBinStepBps:
            Number.isFinite(binStep) && binStep >= 1 && binStep <= 500 ? binStep : 20,
          dexDisplayName: "Meteora DLMM",
          ...(Number.isFinite(tvl) && tvl > 0 ? { tvlOverrideUsd: tvl } : {}),
          ...(Number.isFinite(vol24) && vol24 > 0 ? { volume24hOverrideUsd: vol24 } : {}),
        };
      }
    }
  }

  // 4. CoinGecko pool_fee_percentage fallback
  if (coingeckoFeePct !== null && Number.isFinite(coingeckoFeePct) && coingeckoFeePct > 0) {
    return {
      ...fallback,
      feeRate: clamp(coingeckoFeePct / 100, 0.00001, 0.1),
      feeTierSource: "coingecko-pool-info",
    };
  }

  return fallback;
}
