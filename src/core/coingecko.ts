import {
  SOLANA_WSOL_MINT,
  type DataSource,
  type OhlcvCandle,
  type PoolSnapshot,
} from "./types.js";
import {
  defaultDexFeeProfile,
  enrichSolanaDexFeeProfile,
} from "./dexEnrich.js";
import { readBodyTextBounded } from "./streamRead.js";

const MAX_JSON_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_MEM_CACHE = 128;
const BASE58_ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const PLAN_KEY_ERR_RE = /api[_\s-]?key|pro-api|demo|10002|10010|10011|plan|unauthorized|forbidden/i;

export const CANONICAL_POOL_ALIASES: Record<string, string> = {
  "sol/usdc": "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv",
  "sol-usdc": "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv",
  "raydium-sol-usdc": "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv",
  "raydium-clmm-sol-usdc": "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv",
  "orca-sol-usdc": "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
  "meteora-sol-usdc": "HTvjzsfX3yU6BUodCjZ5vZkUrAxMDTrBs3CJaq43ashR",
  "raydium-amm-sol-usdc": "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2",
};

export function validatePoolTarget(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("Pool target or query must be a non-empty string");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 96) {
    throw new Error("Pool target or query must be 1 to 96 characters");
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error("Pool query contains invalid control characters");
  }
  if (/^https?:\/\//i.test(trimmed) || /[?#\\]|(\.\.)/.test(trimmed)) {
    throw new Error("Pool query must be a Solana address or ticker pair, not a URL or path");
  }
  return trimmed;
}

interface EdgeCacheLike {
  match(req: Request | string): Promise<Response | undefined>;
  put(req: Request | string, res: Response): Promise<void>;
}

function getEdgeCache(): EdgeCacheLike | null {
  const g = globalThis as unknown as { caches?: { default?: EdgeCacheLike } };
  const c = g.caches?.default;
  return c && typeof c.match === "function" && typeof c.put === "function" ? c : null;
}

function toNum(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toNumOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

interface IncludedIndex {
  tokens: Map<string, { symbol: string; name: string | null }>;
  dexes: Map<string, string>;
}

function buildIncludedIndex(included: unknown): IncludedIndex {
  const tokens = new Map<string, { symbol: string; name: string | null }>();
  const dexes = new Map<string, string>();
  if (!Array.isArray(included)) return { tokens, dexes };

  for (const raw of included) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id : "";
    const type = typeof item.type === "string" ? item.type : "";
    const attrs = (item.attributes ?? {}) as Record<string, unknown>;
    if (!id) continue;
    if (type === "token") {
      const sym = typeof attrs.symbol === "string" && attrs.symbol.trim() ? attrs.symbol.trim() : "";
      const name = typeof attrs.name === "string" && attrs.name.trim() ? attrs.name.trim() : null;
      if (sym) tokens.set(id, { symbol: sym, name });
    } else if (type === "dex") {
      const dName = typeof attrs.name === "string" && attrs.name.trim() ? attrs.name.trim() : "";
      if (dName) dexes.set(id, dName);
    }
  }
  return { tokens, dexes };
}

function splitPairSymbols(poolName: string): { baseSym: string; quoteSym: string } {
  const clean = poolName.replace(/\s+\d+(\.\d+)?%\s*$/, "").trim();
  const parts = clean.split(/\s*\/\s*|\s*-\s*/);
  return {
    baseSym: parts[0]?.trim() || "BASE",
    quoteSym: parts[1]?.trim() || "QUOTE",
  };
}

function parseRawPoolNode(
  node: Record<string, unknown>,
  idx: IncludedIndex,
  dataSource: DataSource,
  endpoint: string,
): { snapshot: PoolSnapshot; coingeckoFeePct: number | null } | null {
  const attrs = node.attributes as Record<string, unknown> | undefined;
  if (!attrs || typeof attrs !== "object") return null;

  const address = typeof attrs.address === "string" ? attrs.address.trim() : "";
  if (!address) return null;

  const rels = (node.relationships ?? {}) as Record<string, Record<string, Record<string, unknown>>>;
  const baseRelId = String(rels?.base_token?.data?.id ?? "");
  const quoteRelId = String(rels?.quote_token?.data?.id ?? "");
  const dexId = String(rels?.dex?.data?.id ?? "solana-dex");

  const baseMint = baseRelId.startsWith("solana_") ? baseRelId.slice(7) : baseRelId;
  const quoteMint = quoteRelId.startsWith("solana_") ? quoteRelId.slice(7) : quoteRelId;

  const rawName = String(attrs.name ?? attrs.pool_name ?? "UNKNOWN / UNKNOWN");
  const pairSyms = splitPairSymbols(rawName);
  const baseMeta = idx.tokens.get(baseRelId);
  const quoteMeta = idx.tokens.get(quoteRelId);

  const feePctFromNameMatch = rawName.match(/(\d+(?:\.\d+)?)%\s*$/);
  const explicitCgFeePct =
    toNumOrNull(attrs.pool_fee_percentage) ??
    (feePctFromNameMatch ? toNumOrNull(feePctFromNameMatch[1]) : null);

  const defFee = defaultDexFeeProfile(dexId);
  const feeRate =
    explicitCgFeePct !== null && explicitCgFeePct > 0 && explicitCgFeePct <= 10
      ? explicitCgFeePct / 100
      : defFee.feeRate;
  const feeTierSource =
    explicitCgFeePct !== null && explicitCgFeePct > 0 && explicitCgFeePct <= 10
      ? ("coingecko-pool-info" as const)
      : defFee.feeTierSource;

  const volObj = (attrs.volume_usd ?? {}) as Record<string, unknown>;
  const txObj = ((attrs.transactions as Record<string, unknown> | undefined)?.h24 ?? {}) as Record<
    string,
    unknown
  >;
  const pctObj = (attrs.price_change_percentage ?? {}) as Record<string, unknown>;

  const basePriceUsd = toNum(attrs.base_token_price_usd);
  const quotePriceUsd = toNum(attrs.quote_token_price_usd, 1);
  const priceQuotePerBase =
    toNum(attrs.base_token_price_quote_token) ||
    (quotePriceUsd > 0 ? basePriceUsd / quotePriceUsd : basePriceUsd);

  return {
    coingeckoFeePct: explicitCgFeePct,
    snapshot: {
      address,
      name: rawName,
      dexId,
      dexName: idx.dexes.get(dexId) ?? defFee.dexDisplayName ?? dexId,
      poolKind: defFee.poolKind,
      baseToken: {
        mint: baseMint,
        symbol: baseMeta?.symbol ?? pairSyms.baseSym,
        name: baseMeta?.name ?? null,
      },
      quoteToken: {
        mint: quoteMint,
        symbol: quoteMeta?.symbol ?? pairSyms.quoteSym,
        name: quoteMeta?.name ?? null,
      },
      basePriceUsd,
      quotePriceUsd,
      priceQuotePerBase,
      reserveUsd: Math.max(0, toNum(attrs.reserve_in_usd)),
      volume24hUsd: Math.max(0, toNum(volObj.h24)),
      volume6hUsd: Math.max(0, toNum(volObj.h6)),
      volume1hUsd: Math.max(0, toNum(volObj.h1)),
      buys24h: Math.max(0, Math.trunc(toNum(txObj.buys))),
      sells24h: Math.max(0, Math.trunc(toNum(txObj.sells))),
      priceChange24hPct: toNum(pctObj.h24),
      priceChange1hPct: toNum(pctObj.h1),
      fdvUsd: toNumOrNull(attrs.fdv_usd),
      marketCapUsd: toNumOrNull(attrs.market_cap_usd),
      poolCreatedAt: typeof attrs.pool_created_at === "string" ? attrs.pool_created_at : null,
      feeRate,
      protocolFeeCut: defFee.protocolFeeCut,
      dlmmBinStepBps: defFee.dlmmBinStepBps ?? null,
      feeTierSource,
      dataSource,
      endpoint,
    },
  };
}

export function parseOhlcvResponse(payload: unknown): OhlcvCandle[] {
  const obj = payload as { data?: { attributes?: { ohlcv_list?: unknown } } } | null;
  const rows = obj?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(rows)) return [];

  const dedup = new Map<number, OhlcvCandle>();
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 6) continue;
    const timestamp = Math.trunc(Number(r[0]));
    const open = Number(r[1]);
    const high = Number(r[2]);
    const low = Number(r[3]);
    const close = Number(r[4]);
    const volumeUsd = Number(r[5]);
    if (
      ![timestamp, open, high, low, close, volumeUsd].every(Number.isFinite) ||
      timestamp <= 0 ||
      close <= 0 ||
      open <= 0 ||
      high <= 0 ||
      low <= 0
    ) {
      continue;
    }
    dedup.set(timestamp, {
      timestamp,
      open,
      high: Math.max(high, open, close, low),
      low: Math.min(low, open, close, high),
      close,
      volumeUsd: Math.max(0, volumeUsd),
    });
  }
  return [...dedup.values()].sort((a, b) => a.timestamp - b.timestamp);
}

export interface MarketDataClientConfig {
  apiKey?: string;
  plan?: "pro" | "demo";
  fetcher?: typeof fetch;
  cacheTtlMs?: number;
  edgeCache?: boolean;
  dexEnrich?: boolean;
  defaultDataSource?: DataSource;
  timeoutMs?: number;
}

export class CoinGeckoSolanaClient {
  private readonly apiKey: string;
  private readonly isPro: boolean;
  private readonly fetcher: typeof fetch;
  private readonly ttlMs: number;
  private readonly useEdgeCache: boolean;
  private readonly enableDexEnrich: boolean;
  private readonly explicitSource?: DataSource;
  private readonly timeoutMs: number;
  private readonly memCache = new Map<string, { exp: number; val: unknown }>();
  private readonly lastPoolByAddress = new Map<string, PoolSnapshot>();

  constructor(cfg: MarketDataClientConfig = {}) {
    this.apiKey = (cfg.apiKey ?? "").trim();
    this.isPro = (cfg.plan ?? "pro") === "pro" && Boolean(this.apiKey);
    this.fetcher = cfg.fetcher ?? ((i, n) => fetch(i, n));
    this.ttlMs = cfg.cacheTtlMs ?? 60_000;
    this.useEdgeCache = cfg.edgeCache ?? (this.ttlMs > 0 && !cfg.fetcher);
    this.enableDexEnrich = cfg.dexEnrich ?? true;
    this.explicitSource = cfg.defaultDataSource;
    this.timeoutMs = cfg.timeoutMs ?? (cfg.fetcher ? 0 : 8_000);
  }

  clearCache(): void {
    this.memCache.clear();
  }

  private setMemCache(key: string, val: unknown): void {
    if (this.ttlMs <= 0) return;
    if (this.memCache.size >= MAX_MEM_CACHE) {
      const oldest = this.memCache.keys().next().value;
      if (oldest !== undefined) this.memCache.delete(oldest);
    }
    this.memCache.set(key, { exp: Date.now() + this.ttlMs, val });
  }

  private edgeCacheKey(key: string): string {
    const mode = this.isPro ? "pro" : this.apiKey ? "demo" : "pub";
    return `https://cache.solana-lp-backtester.internal/v1/${mode}/${encodeURIComponent(key)}`;
  }

  private async readCached<T>(key: string): Promise<T | null> {
    if (this.ttlMs <= 0) return null;
    const hit = this.memCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.val as T;

    if (this.useEdgeCache) {
      const edge = getEdgeCache();
      if (edge) {
        try {
          const res = await edge.match(this.edgeCacheKey(key));
          if (res) {
            if (res.ok) {
              const parsed = (await this.readBoundedJson(res)) as T;
              this.setMemCache(key, parsed);
              return parsed;
            }
            await res.body?.cancel().catch(() => {});
          }
        } catch {
          // ignore edge cache miss/error
        }
      }
    }
    return null;
  }

  private async writeCached<T>(key: string, val: T): Promise<T> {
    if (this.ttlMs <= 0) return val;
    this.setMemCache(key, val);
    if (this.useEdgeCache) {
      const edge = getEdgeCache();
      if (edge) {
        try {
          const maxAge = Math.max(1, Math.round(this.ttlMs / 1000));
          await edge.put(
            this.edgeCacheKey(key),
            new Response(JSON.stringify(val), {
              status: 200,
              headers: {
                "content-type": "application/json",
                "cache-control": `public, max-age=${maxAge}`,
              },
            }),
          );
        } catch {
          // ignore edge cache write failure
        }
      }
    }
    return val;
  }

  private async fetchRawWithTimeout(url: string, headers: Record<string, string>): Promise<Response> {
    if (!this.timeoutMs) {
      return this.fetcher(url, { headers, redirect: "error" });
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      return await this.fetcher(url, { headers, redirect: "error", signal: ctl.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private async readBoundedJson(res: Response): Promise<unknown> {
    const text = await readBodyTextBounded(res, MAX_JSON_BYTES);
    return JSON.parse(text);
  }

  /**
   * Executes a CoinGecko Onchain API request with automatic fallback across:
   * 1. CoinGecko Pro (`pro-api.coingecko.com/api/v3/onchain`) when Pro key configured
   * 2. CoinGecko Public/Demo (`api.coingecko.com/api/v3/onchain`)
   * 3. GeckoTerminal v2 (`api.geckoterminal.com/api/v2`)
   */
  private async requestOnchainJson(
    path: string,
  ): Promise<{ json: unknown; dataSource: DataSource; status: number }> {
    const cacheKey = `json:${path}`;
    const cached = await this.readCached<{ json: unknown; dataSource: DataSource; status: number }>(
      cacheKey,
    );
    if (cached) return cached;

    const candidates: Array<{
      base: string;
      headers: Record<string, string>;
      source: DataSource;
      skipOnProOnly?: boolean;
    }> = [];

    if (this.apiKey && this.isPro) {
      candidates.push({
        base: "https://pro-api.coingecko.com/api/v3/onchain",
        headers: {
          accept: "application/json",
          "x-cg-pro-api-key": this.apiKey,
          "user-agent": "solana-lp-backtester-mcp/0.1.0",
        },
        source: this.explicitSource ?? "coingecko-pro",
      });
    } else if (this.apiKey) {
      candidates.push({
        base: "https://api.coingecko.com/api/v3/onchain",
        headers: {
          accept: "application/json",
          "x-cg-demo-api-key": this.apiKey,
          "user-agent": "solana-lp-backtester-mcp/0.1.0",
        },
        source: this.explicitSource ?? "coingecko-onchain",
      });
    }

    // Public GeckoTerminal v2 + CoinGecko Onchain public fallback (skip megafilter on public tiers since Pro-only)
    const isMegafilter = path.startsWith("/pools/megafilter");
    if (!isMegafilter) {
      if (!this.apiKey) {
        candidates.push({
          base: "https://api.coingecko.com/api/v3/onchain",
          headers: {
            accept: "application/json",
            "user-agent": "solana-lp-backtester-mcp/0.1.0",
          },
          source: this.explicitSource ?? "coingecko-onchain",
        });
      }
      candidates.push({
        base: "https://api.geckoterminal.com/api/v2",
        headers: { accept: "application/json;version=20230302" },
        source: this.explicitSource ?? "geckoterminal-v2",
      });
    }

    let lastStatus = 503;
    let lastError = "No upstream candidates configured";

    for (const c of candidates) {
      try {
        const res = await this.fetchRawWithTimeout(c.base + path, c.headers);
        if (res.ok) {
          const json = await this.readBoundedJson(res);
          const out = { json, dataSource: c.source, status: 200 };
          return await this.writeCached(cacheKey, out);
        }
        lastStatus = res.status;
        if (res.status === 404) {
          await res.body?.cancel().catch(() => {});
          return { json: null, dataSource: c.source, status: 404 };
        }
        const errBody = await readBodyTextBounded(res, 8192).catch(() => "");
        const recoverable =
          res.status === 401 ||
          res.status === 403 ||
          res.status === 429 ||
          res.status >= 500 ||
          (res.status === 400 && PLAN_KEY_ERR_RE.test(errBody));
        lastError = `${c.source} HTTP ${res.status}`;
        if (!recoverable) break;
      } catch (err) {
        lastError = `${c.source} error (${err instanceof Error ? err.message : String(err)})`;
      }
    }

    throw new Error(`Market data upstream failed for ${path.split("?")[0]}: ${lastError} (HTTP ${lastStatus})`);
  }

  private rememberPool(snapshot: PoolSnapshot): PoolSnapshot {
    if (this.lastPoolByAddress.size >= MAX_MEM_CACHE) {
      const oldest = this.lastPoolByAddress.keys().next().value;
      if (oldest !== undefined) this.lastPoolByAddress.delete(oldest);
    }
    this.lastPoolByAddress.set(snapshot.address, snapshot);
    return snapshot;
  }

  private async fetchPublicJson(url: string, headers: Record<string, string> = {}): Promise<unknown | null> {
    const cacheKey = `pubjson:${url}`;
    const cached = await this.readCached<unknown>(cacheKey);
    if (cached !== null) return cached;

    try {
      const res = await this.fetchRawWithTimeout(url, {
        accept: "application/json",
        "user-agent": "solana-lp-backtester-mcp/0.1.0",
        ...headers,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const json = await this.readBoundedJson(res);
      return await this.writeCached(cacheKey, json);
    } catch {
      return null;
    }
  }

  private parseDexScreenerPair(
    raw: unknown,
    endpoint: string,
  ): PoolSnapshot | null {
    if (!raw || typeof raw !== "object") return null;
    const p = raw as Record<string, unknown>;
    if (String(p.chainId ?? "").toLowerCase() !== "solana") return null;
    const address = typeof p.pairAddress === "string" ? p.pairAddress.trim() : "";
    if (!address) return null;

    const rawDexId = String(p.dexId ?? "solana-dex").toLowerCase();
    const labels = Array.isArray(p.labels)
      ? p.labels.map((l) => String(l).toLowerCase())
      : [];
    const dexId =
      rawDexId === "raydium" && labels.some((l) => l.includes("clmm") || l.includes("concentrated"))
        ? "raydium-clmm"
        : rawDexId === "meteora" && labels.some((l) => l.includes("damm"))
          ? "meteora-damm"
          : rawDexId;
    const defFee = defaultDexFeeProfile(dexId);

    const baseObj = (p.baseToken ?? {}) as Record<string, unknown>;
    const quoteObj = (p.quoteToken ?? {}) as Record<string, unknown>;
    const baseSym = String(baseObj.symbol ?? "BASE").trim() || "BASE";
    const quoteSym = String(quoteObj.symbol ?? "QUOTE").trim() || "QUOTE";

    const basePriceUsd = toNum(p.priceUsd);
    const priceNative = toNum(p.priceNative);
    const quotePriceUsd =
      priceNative > 0 && basePriceUsd > 0 ? basePriceUsd / priceNative : 1;
    const priceQuotePerBase =
      priceNative > 0
        ? priceNative
        : quotePriceUsd > 0
          ? basePriceUsd / quotePriceUsd
          : basePriceUsd;

    const liqObj = (p.liquidity ?? {}) as Record<string, unknown>;
    const volObj = (p.volume ?? {}) as Record<string, unknown>;
    const tx24 = ((p.txns as Record<string, unknown> | undefined)?.h24 ?? {}) as Record<
      string,
      unknown
    >;
    const pctObj = (p.priceChange ?? {}) as Record<string, unknown>;
    const createdMs = toNumOrNull(p.pairCreatedAt);

    return {
      address,
      name: `${baseSym} / ${quoteSym}`,
      dexId,
      dexName: defFee.dexDisplayName ?? dexId,
      poolKind: defFee.poolKind,
      baseToken: {
        mint: String(baseObj.address ?? "").trim(),
        symbol: baseSym,
        name: typeof baseObj.name === "string" ? baseObj.name : null,
      },
      quoteToken: {
        mint: String(quoteObj.address ?? "").trim(),
        symbol: quoteSym,
        name: typeof quoteObj.name === "string" ? quoteObj.name : null,
      },
      basePriceUsd,
      quotePriceUsd,
      priceQuotePerBase,
      reserveUsd: Math.max(0, toNum(liqObj.usd)),
      volume24hUsd: Math.max(0, toNum(volObj.h24)),
      volume6hUsd: Math.max(0, toNum(volObj.h6)),
      volume1hUsd: Math.max(0, toNum(volObj.h1)),
      buys24h: Math.max(0, Math.trunc(toNum(tx24.buys))),
      sells24h: Math.max(0, Math.trunc(toNum(tx24.sells))),
      priceChange24hPct: toNum(pctObj.h24),
      priceChange1hPct: toNum(pctObj.h1),
      fdvUsd: toNumOrNull(p.fdv),
      marketCapUsd: toNumOrNull(p.marketCap),
      poolCreatedAt: createdMs !== null && createdMs > 0 ? new Date(createdMs).toISOString() : null,
      feeRate: defFee.feeRate,
      protocolFeeCut: defFee.protocolFeeCut,
      dlmmBinStepBps: defFee.dlmmBinStepBps ?? null,
      feeTierSource: defFee.feeTierSource,
      dataSource: this.explicitSource ?? "dexscreener-solana",
      endpoint,
    };
  }

  private parseRaydiumV3Pool(raw: unknown, endpoint: string): PoolSnapshot | null {
    if (!raw || typeof raw !== "object") return null;
    const item = raw as Record<string, unknown>;
    const address = typeof item.id === "string" ? item.id.trim() : "";
    if (!address) return null;

    const pType = String(item.type ?? "").toLowerCase();
    const isClmm = pType.includes("concentrated");
    const dexId = isClmm ? "raydium-clmm" : "raydium";
    const defFee = defaultDexFeeProfile(dexId);

    const mintA = (item.mintA ?? {}) as Record<string, unknown>;
    const mintB = (item.mintB ?? {}) as Record<string, unknown>;
    const baseSym = String(mintA.symbol ?? "BASE").trim() || "BASE";
    const quoteSym = String(mintB.symbol ?? "QUOTE").trim() || "QUOTE";

    const tvl = Math.max(0, toNum(item.tvl));
    const price = toNum(item.price);
    const amtA = toNum(item.mintAmountA);
    const amtB = toNum(item.mintAmountB);
    const denom = amtA * price + amtB;
    const quotePriceUsd = tvl > 0 && denom > 0 ? tvl / denom : 1;
    const basePriceUsd = price > 0 ? price * quotePriceUsd : 0;

    const rawFeeRate = toNum(item.feeRate);
    const hasFeeRate = rawFeeRate > 0 && rawFeeRate <= 0.1;
    const dayObj = (item.day ?? {}) as Record<string, unknown>;

    return {
      address,
      name: `${baseSym === "WSOL" ? "SOL" : baseSym} / ${quoteSym}`,
      dexId,
      dexName: defFee.dexDisplayName ?? "Raydium",
      poolKind: isClmm ? "clmm" : "amm_v2",
      baseToken: {
        mint: String(mintA.address ?? "").trim(),
        symbol: baseSym === "WSOL" ? "SOL" : baseSym,
        name: typeof mintA.name === "string" ? mintA.name : null,
      },
      quoteToken: {
        mint: String(mintB.address ?? "").trim(),
        symbol: quoteSym,
        name: typeof mintB.name === "string" ? mintB.name : null,
      },
      basePriceUsd,
      quotePriceUsd,
      priceQuotePerBase: price > 0 ? price : basePriceUsd,
      reserveUsd: tvl,
      volume24hUsd: Math.max(0, toNum(dayObj.volume)),
      volume6hUsd: 0,
      volume1hUsd: 0,
      buys24h: 0,
      sells24h: 0,
      priceChange24hPct: 0,
      priceChange1hPct: 0,
      fdvUsd: null,
      marketCapUsd: null,
      poolCreatedAt: null,
      feeRate: hasFeeRate ? rawFeeRate : defFee.feeRate,
      protocolFeeCut: defFee.protocolFeeCut,
      dlmmBinStepBps: null,
      feeTierSource: hasFeeRate ? "raydium-v3" : defFee.feeTierSource,
      dataSource: this.explicitSource ?? "raydium-v3",
      endpoint,
    };
  }

  private sortFallbackPools(pools: PoolSnapshot[], preferReserve = false): PoolSnapshot[] {
    return [...pools].sort((a, b) => {
      const aMajor = /raydium|orca|meteora/i.test(a.dexId) ? 1 : 0;
      const bMajor = /raydium|orca|meteora/i.test(b.dexId) ? 1 : 0;
      if (aMajor !== bMajor) return bMajor - aMajor;
      return preferReserve ? b.reserveUsd - a.reserveUsd : b.volume24hUsd - a.volume24hUsd;
    });
  }

  private async fallbackPoolByAddress(target: string): Promise<PoolSnapshot | null> {
    const pairEndpoint = `/latest/dex/pairs/solana/${target}`;
    const pairJson = (await this.fetchPublicJson(
      `https://api.dexscreener.com/latest/dex/pairs/solana/${encodeURIComponent(target)}`,
    )) as { pairs?: unknown[] } | null;
    const pairCandidates = (Array.isArray(pairJson?.pairs) ? pairJson.pairs : [])
      .map((item) => this.parseDexScreenerPair(item, pairEndpoint))
      .filter((x): x is PoolSnapshot => x !== null);
    if (pairCandidates.length > 0) {
      const sorted = this.sortFallbackPools(pairCandidates, true);
      return this.rememberPool(await this.enrichPoolIfNeeded(sorted[0], null));
    }

    const tokEndpoint = `/latest/dex/tokens/${target}`;
    const tokJson = (await this.fetchPublicJson(
      `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(target)}`,
    )) as { pairs?: unknown[] } | null;
    const tokCandidates = (Array.isArray(tokJson?.pairs) ? tokJson.pairs : [])
      .map((item) => this.parseDexScreenerPair(item, tokEndpoint))
      .filter((x): x is PoolSnapshot => x !== null);
    if (tokCandidates.length > 0) {
      const sorted = this.sortFallbackPools(tokCandidates, true);
      return this.rememberPool(await this.enrichPoolIfNeeded(sorted[0], null));
    }

    const rayJson = (await this.fetchPublicJson(
      `https://api-v3.raydium.io/pools/info/ids?ids=${encodeURIComponent(target)}`,
    )) as { data?: unknown[] } | null;
    const rayFirst = Array.isArray(rayJson?.data) ? rayJson.data[0] : null;
    const raySnap = this.parseRaydiumV3Pool(rayFirst, "/pools/info/ids");
    if (raySnap) {
      return this.rememberPool(raySnap);
    }

    return null;
  }

  private async fallbackSearchPools(query: string): Promise<PoolSnapshot[]> {
    const searchEndpoint = "/latest/dex/search";
    const dsJson = (await this.fetchPublicJson(
      `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(query)}`,
    )) as { pairs?: unknown[] } | null;
    const dsPools = (Array.isArray(dsJson?.pairs) ? dsJson.pairs : [])
      .map((item) => this.parseDexScreenerPair(item, searchEndpoint))
      .filter((x): x is PoolSnapshot => x !== null);
    if (dsPools.length > 0) {
      return this.sortFallbackPools(dsPools, false);
    }

    const rayJson = (await this.fetchPublicJson(
      "https://api-v3.raydium.io/pools/info/list?poolType=all&poolSortField=volume24h&sortType=desc&pageSize=30&page=1",
    )) as { data?: { data?: unknown[] } } | null;
    const rayItems = Array.isArray(rayJson?.data?.data) ? rayJson.data.data : [];
    const tokens = query
      .toLowerCase()
      .split(/[\s/\-_]+/)
      .filter(Boolean);
    const rayPools = rayItems
      .map((item) => this.parseRaydiumV3Pool(item, "/pools/info/list"))
      .filter((x): x is PoolSnapshot => {
        if (!x) return false;
        if (tokens.length === 0) return true;
        const hay = `${x.name} ${x.baseToken.symbol} ${x.quoteToken.symbol} ${x.dexId}`.toLowerCase();
        return tokens.every((t) => hay.includes(t) || (t === "sol" && hay.includes("wsol")));
      });
    return this.sortFallbackPools(rayPools, false);
  }

  private async fallbackTopSolanaPools(
    dexFilter: "all" | "raydium" | "orca" | "meteora",
    minReserve: number,
    limit: number,
  ): Promise<{ pools: PoolSnapshot[]; dataSource: DataSource; endpoint: string } | null> {
    const dsEndpoint = `/latest/dex/tokens/${SOLANA_WSOL_MINT}`;
    const dsJson = (await this.fetchPublicJson(
      `https://api.dexscreener.com/latest/dex/tokens/${SOLANA_WSOL_MINT}`,
    )) as { pairs?: unknown[] } | null;
    const dsPools = this.sortFallbackPools(
      (Array.isArray(dsJson?.pairs) ? dsJson.pairs : [])
        .map((item) => this.parseDexScreenerPair(item, dsEndpoint))
        .filter((x): x is PoolSnapshot => {
          if (!x) return false;
          if (x.reserveUsd < minReserve) return false;
          if (dexFilter !== "all" && !x.dexId.toLowerCase().includes(dexFilter)) return false;
          return true;
        }),
      false,
    );
    if (dsPools.length > 0) {
      for (const p of dsPools) this.rememberPool(p);
      return {
        pools: dsPools.slice(0, limit),
        dataSource: dsPools[0].dataSource,
        endpoint: dsEndpoint,
      };
    }

    if (dexFilter === "all" || dexFilter === "raydium") {
      const rayEndpoint = "/pools/info/list";
      const rayJson = (await this.fetchPublicJson(
        "https://api-v3.raydium.io/pools/info/list?poolType=all&poolSortField=volume24h&sortType=desc&pageSize=30&page=1",
      )) as { data?: { data?: unknown[] } } | null;
      const rayItems = Array.isArray(rayJson?.data?.data) ? rayJson.data.data : [];
      const rayPools = this.sortFallbackPools(
        rayItems
          .map((item) => this.parseRaydiumV3Pool(item, rayEndpoint))
          .filter((x): x is PoolSnapshot => x !== null && x.reserveUsd >= minReserve),
        false,
      );
      if (rayPools.length > 0) {
        for (const p of rayPools) this.rememberPool(p);
        return {
          pools: rayPools.slice(0, limit),
          dataSource: rayPools[0].dataSource,
          endpoint: rayEndpoint,
        };
      }
    }

    return null;
  }

  async topSolanaPools(opts?: {
    dexFilter?: "all" | "raydium" | "orca" | "meteora";
    minReserveUsd?: number;
    limit?: number;
  }): Promise<{ pools: PoolSnapshot[]; dataSource: DataSource; endpoint: string }> {
    const dexFilter = opts?.dexFilter ?? "all";
    const minReserve = Math.max(0, Number(opts?.minReserveUsd ?? 10_000));
    const limit = Math.min(30, Math.max(1, Math.trunc(Number(opts?.limit ?? 12))));

    let rawPayload: unknown = null;
    let source: DataSource = this.explicitSource ?? (this.isPro ? "coingecko-pro" : "coingecko-onchain");
    let usedEndpoint = "/networks/solana/pools?include=base_token,quote_token,dex&page=1";

    if (this.isPro) {
      try {
        const megaPath = `/pools/megafilter?networks=solana&include=base_token,quote_token,dex&sort=h24_volume_usd_desc&reserve_in_usd_min=${Math.round(minReserve)}`;
        const res = await this.requestOnchainJson(megaPath);
        if (res.status === 200 && res.json) {
          rawPayload = res.json;
          source = res.dataSource;
          usedEndpoint = `/onchain${megaPath}`;
        }
      } catch {
        // graceful fallback to /networks/solana/pools
      }
    }

    if (!rawPayload) {
      try {
        const res = await this.requestOnchainJson(usedEndpoint);
        rawPayload = res.json;
        source = res.dataSource;
      } catch (err) {
        const fb = await this.fallbackTopSolanaPools(dexFilter, minReserve, limit);
        if (fb) return fb;
        throw err;
      }
    }

    const body = (rawPayload ?? {}) as { data?: unknown; included?: unknown };
    const idx = buildIncludedIndex(body.included);
    const items = Array.isArray(body.data) ? body.data : [];

    const parsed: PoolSnapshot[] = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const p = parseRawPoolNode(item as Record<string, unknown>, idx, source, usedEndpoint.split("?")[0]);
      if (!p) continue;
      if (p.snapshot.reserveUsd < minReserve) continue;
      if (dexFilter !== "all" && !p.snapshot.dexId.toLowerCase().includes(dexFilter)) {
        continue;
      }
      parsed.push(p.snapshot);
    }

    // Prefer Raydium / Orca / Meteora pools at top when dexFilter === "all"
    parsed.sort((a, b) => {
      const aMajor = /raydium|orca|meteora/i.test(a.dexId) ? 1 : 0;
      const bMajor = /raydium|orca|meteora/i.test(b.dexId) ? 1 : 0;
      if (aMajor !== bMajor) return bMajor - aMajor;
      return b.volume24hUsd - a.volume24hUsd;
    });

    for (const p of parsed) this.rememberPool(p);

    return {
      pools: parsed.slice(0, limit),
      dataSource: source,
      endpoint: usedEndpoint.split("?")[0],
    };
  }

  private async enrichPoolIfNeeded(
    snapshot: PoolSnapshot,
    coingeckoFeePct: number | null,
  ): Promise<PoolSnapshot> {
    const enrichCacheKey = `dexenrich:${snapshot.address}`;
    let enrich = await this.readCached<Awaited<ReturnType<typeof enrichSolanaDexFeeProfile>>>(
      enrichCacheKey,
    );
    if (!enrich) {
      enrich = await enrichSolanaDexFeeProfile({
        poolAddress: snapshot.address,
        dexId: snapshot.dexId,
        coingeckoFeePct,
        fetcher: this.fetcher,
        enabled: this.enableDexEnrich,
        timeoutMs: this.timeoutMs > 0 ? Math.min(3200, this.timeoutMs) : 0,
      });
      await this.writeCached(enrichCacheKey, enrich);
    }
    return {
      ...snapshot,
      feeRate: enrich.feeRate,
      protocolFeeCut: enrich.protocolFeeCut,
      dlmmBinStepBps: enrich.dlmmBinStepBps ?? snapshot.dlmmBinStepBps ?? null,
      feeTierSource: enrich.feeTierSource,
      poolKind: enrich.poolKind,
      dexName: enrich.dexDisplayName ?? snapshot.dexName,
      reserveUsd:
        snapshot.reserveUsd > 0 ? snapshot.reserveUsd : (enrich.tvlOverrideUsd ?? snapshot.reserveUsd),
      volume24hUsd:
        snapshot.volume24hUsd > 0
          ? snapshot.volume24hUsd
          : (enrich.volume24hOverrideUsd ?? snapshot.volume24hUsd),
    };
  }

  async getPoolByAddress(poolAddress: string): Promise<PoolSnapshot | null> {
    const target = validatePoolTarget(poolAddress);
    if (!BASE58_ADDR_RE.test(target)) return null;

    const poolPath = `/networks/solana/pools/${encodeURIComponent(target)}?include=base_token,quote_token,dex`;
    try {
      const poolRes = await this.requestOnchainJson(poolPath);
      if (poolRes.status === 200 && poolRes.json) {
        const body = poolRes.json as { data?: Record<string, unknown>; included?: unknown };
        if (body.data && typeof body.data === "object" && !Array.isArray(body.data)) {
          const idx = buildIncludedIndex(body.included);
          const p = parseRawPoolNode(
            body.data,
            idx,
            poolRes.dataSource,
            `/networks/solana/pools/${target}`,
          );
          if (p) {
            return this.rememberPool(await this.enrichPoolIfNeeded(p.snapshot, p.coingeckoFeePct));
          }
        }
      }

      // Try as SPL token mint
      const tokPoolsPath = `/networks/solana/tokens/${encodeURIComponent(target)}/pools?include=base_token,quote_token,dex&sort=h24_volume_usd_desc`;
      const tokRes = await this.requestOnchainJson(tokPoolsPath);
      if (tokRes.status === 200 && tokRes.json) {
        const body = tokRes.json as { data?: unknown[]; included?: unknown };
        const idx = buildIncludedIndex(body.included);
        const candidates = (Array.isArray(body.data) ? body.data : [])
          .map((n) =>
            n && typeof n === "object"
              ? parseRawPoolNode(
                  n as Record<string, unknown>,
                  idx,
                  tokRes.dataSource,
                  `/networks/solana/tokens/${target}/pools`,
                )
              : null,
          )
          .filter((x): x is NonNullable<typeof x> => x !== null);

        if (candidates.length > 0) {
          candidates.sort((a, b) => {
            const aPref = /raydium|orca|meteora/i.test(a.snapshot.dexId) ? 1 : 0;
            const bPref = /raydium|orca|meteora/i.test(b.snapshot.dexId) ? 1 : 0;
            if (aPref !== bPref) return bPref - aPref;
            return b.snapshot.reserveUsd - a.snapshot.reserveUsd;
          });
          const best = candidates[0];
          return this.rememberPool(
            await this.enrichPoolIfNeeded(best.snapshot, best.coingeckoFeePct),
          );
        }
      }
      return null;
    } catch (err) {
      const fb = await this.fallbackPoolByAddress(target);
      if (fb) return fb;
      throw err;
    }
  }

  async searchPools(query: string): Promise<PoolSnapshot[]> {
    const target = validatePoolTarget(query);
    const searchPath = `/search/pools?query=${encodeURIComponent(target)}&network=solana&include=base_token,quote_token,dex`;
    try {
      const searchRes = await this.requestOnchainJson(searchPath);
      if (searchRes.status === 200 && searchRes.json) {
        const body = searchRes.json as { data?: unknown[]; included?: unknown };
        const idx = buildIncludedIndex(body.included);
        const candidates = (Array.isArray(body.data) ? body.data : [])
          .map((n) =>
            n && typeof n === "object"
              ? parseRawPoolNode(
                  n as Record<string, unknown>,
                  idx,
                  searchRes.dataSource,
                  "/search/pools",
                )
              : null,
          )
          .filter((x): x is NonNullable<typeof x> => x !== null);

        if (candidates.length > 0) {
          candidates.sort((a, b) => {
            const aPref = /raydium|orca|meteora/i.test(a.snapshot.dexId) ? 1 : 0;
            const bPref = /raydium|orca|meteora/i.test(b.snapshot.dexId) ? 1 : 0;
            if (aPref !== bPref) return bPref - aPref;
            return b.snapshot.volume24hUsd - a.snapshot.volume24hUsd;
          });
          const best = candidates[0];
          const enriched = this.rememberPool(
            await this.enrichPoolIfNeeded(best.snapshot, best.coingeckoFeePct),
          );
          return [enriched, ...candidates.slice(1).map((c) => this.rememberPool(c.snapshot))];
        }
      }
      return [];
    } catch (err) {
      const fb = await this.fallbackSearchPools(target);
      if (fb.length > 0) {
        const best = this.rememberPool(await this.enrichPoolIfNeeded(fb[0], null));
        return [best, ...fb.slice(1).map((p) => this.rememberPool(p))];
      }
      throw err;
    }
  }

  async resolvePool(rawTarget?: string): Promise<PoolSnapshot> {
    const cleaned = validatePoolTarget(rawTarget && rawTarget.trim() ? rawTarget : "SOL/USDC");
    const alias = CANONICAL_POOL_ALIASES[cleaned.toLowerCase()];
    const target = alias ?? cleaned;

    // 1. Direct Base58 Solana address (pool address first, then token mint pools)
    if (BASE58_ADDR_RE.test(target)) {
      const byAddr = await this.getPoolByAddress(target);
      if (byAddr) return byAddr;
    }

    // 2. Search pools by ticker / pair query
    const found = await this.searchPools(target);
    if (found.length > 0) {
      return found[0];
    }

    throw new Error(`No Solana liquidity pool found on CoinGecko Onchain for "${cleaned}"`);
  }

  private async fallbackOhlcv(
    poolAddress: string,
    timeframe: "day" | "hour",
    limit: number,
  ): Promise<{ candles: OhlcvCandle[]; dataSource: DataSource; endpoint: string } | null> {
    const pool = this.lastPoolByAddress.get(poolAddress);

    // 1. Meteora DLMM native OHLCV endpoint
    if (
      (pool && pool.dexId.toLowerCase().includes("meteora") && !pool.dexId.toLowerCase().includes("damm")) ||
      poolAddress === CANONICAL_POOL_ALIASES["meteora-sol-usdc"]
    ) {
      const tfParam = timeframe === "hour" ? "1h" : "24h";
      const metEndpoint = `/pools/${poolAddress}/ohlcv?timeframe=${tfParam}`;
      const metJson = (await this.fetchPublicJson(
        `https://dlmm.datapi.meteora.ag/pools/${encodeURIComponent(poolAddress)}/ohlcv?timeframe=${tfParam}`,
      )) as { data?: Array<Record<string, unknown>> } | null;
      const rows = Array.isArray(metJson?.data) ? metJson.data : [];
      const candles = rows
        .map((r) => {
          const timestamp = Math.trunc(Number(r.timestamp));
          const open = Number(r.open);
          const high = Number(r.high);
          const low = Number(r.low);
          const close = Number(r.close);
          const volumeUsd = Math.max(0, Number(r.volume ?? 0));
          if (![timestamp, open, high, low, close].every(Number.isFinite) || timestamp <= 0 || close <= 0) {
            return null;
          }
          return {
            timestamp,
            open,
            high: Math.max(high, open, close, low),
            low: Math.min(low, open, close, high),
            close,
            volumeUsd,
          };
        })
        .filter((c): c is OhlcvCandle => c !== null)
        .sort((a, b) => a.timestamp - b.timestamp)
        .slice(-limit);
      if (candles.length >= 2) {
        return {
          candles,
          dataSource: this.explicitSource ?? "meteora-dlmm",
          endpoint: metEndpoint,
        };
      }
    }

    // 2. Spot CEX USD OHLCV fallback for USD/USDC/USDT-quoted Solana bluechip pairs
    const isCanonicalSol = Object.values(CANONICAL_POOL_ALIASES).includes(poolAddress);
    const rawBase = pool?.baseToken.symbol ?? (isCanonicalSol ? "SOL" : "");
    const rawQuote = pool?.quoteToken.symbol ?? (isCanonicalSol ? "USDC" : "");
    const normBase = rawBase.toUpperCase() === "WSOL" ? "SOL" : rawBase.toUpperCase();
    const normQuote = rawQuote.toUpperCase();
    const isUsdQuote = ["USDC", "USDT", "USD", "PYUSD", "USDS"].includes(normQuote);

    if (normBase && /^[A-Z0-9]{2,12}$/.test(normBase) && isUsdQuote) {
      // 2a. Coinbase Exchange candles: [time, low, high, open, close, baseVolume]
      const gran = timeframe === "hour" ? 3600 : 86400;
      const cbEndpoint = `/products/${normBase}-USD/candles?granularity=${gran}`;
      const cbJson = await this.fetchPublicJson(
        `https://api.exchange.coinbase.com${cbEndpoint}`,
      );
      if (Array.isArray(cbJson)) {
        const dedup = new Map<number, OhlcvCandle>();
        for (const r of cbJson) {
          if (!Array.isArray(r) || r.length < 6) continue;
          const timestamp = Math.trunc(Number(r[0]));
          const low = Number(r[1]);
          const high = Number(r[2]);
          const open = Number(r[3]);
          const close = Number(r[4]);
          const baseVol = Number(r[5]);
          if (
            ![timestamp, open, high, low, close, baseVol].every(Number.isFinite) ||
            timestamp <= 0 ||
            open <= 0 ||
            high <= 0 ||
            low <= 0 ||
            close <= 0
          ) {
            continue;
          }
          dedup.set(timestamp, {
            timestamp,
            open,
            high: Math.max(high, open, close, low),
            low: Math.min(low, open, close, high),
            close,
            volumeUsd: Math.max(0, baseVol * close),
          });
        }
        const candles = [...dedup.values()]
          .sort((a, b) => a.timestamp - b.timestamp)
          .slice(-limit);
        if (candles.length >= 2) {
          return {
            candles,
            dataSource: this.explicitSource ?? "coinbase-exchange",
            endpoint: `/products/${normBase}-USD/candles`,
          };
        }
      }

      // 2b. Kraken Spot OHLC: [time, open, high, low, close, vwap, baseVolume, count]
      const krInterval = timeframe === "hour" ? 60 : 1440;
      const krEndpoint = `/0/public/OHLC?pair=${normBase}USD&interval=${krInterval}`;
      const krJson = (await this.fetchPublicJson(
        `https://api.kraken.com${krEndpoint}`,
      )) as { error?: unknown[]; result?: Record<string, unknown> } | null;
      const resObj = krJson?.result;
      if (resObj && typeof resObj === "object") {
        const pairKey = Object.keys(resObj).find((k) => k !== "last");
        const rows = pairKey && Array.isArray(resObj[pairKey]) ? (resObj[pairKey] as unknown[]) : [];
        const dedup = new Map<number, OhlcvCandle>();
        for (const r of rows) {
          if (!Array.isArray(r) || r.length < 7) continue;
          const timestamp = Math.trunc(Number(r[0]));
          const open = Number(r[1]);
          const high = Number(r[2]);
          const low = Number(r[3]);
          const close = Number(r[4]);
          const baseVol = Number(r[6]);
          if (
            ![timestamp, open, high, low, close, baseVol].every(Number.isFinite) ||
            timestamp <= 0 ||
            open <= 0 ||
            high <= 0 ||
            low <= 0 ||
            close <= 0
          ) {
            continue;
          }
          dedup.set(timestamp, {
            timestamp,
            open,
            high: Math.max(high, open, close, low),
            low: Math.min(low, open, close, high),
            close,
            volumeUsd: Math.max(0, baseVol * close),
          });
        }
        const candles = [...dedup.values()]
          .sort((a, b) => a.timestamp - b.timestamp)
          .slice(-limit);
        if (candles.length >= 2) {
          return {
            candles,
            dataSource: this.explicitSource ?? "kraken-spot",
            endpoint: "/0/public/OHLC",
          };
        }
      }
    }

    return null;
  }

  async fetchPoolOhlcv(
    poolAddress: string,
    timeframe: "day" | "hour" = "day",
    limit = 45,
  ): Promise<{ candles: OhlcvCandle[]; dataSource: DataSource; endpoint: string }> {
    const safeTf = timeframe === "hour" ? "hour" : "day";
    const safeLim = Math.min(180, Math.max(10, Math.trunc(Number(limit) || 45)));
    const path = `/networks/solana/pools/${encodeURIComponent(poolAddress)}/ohlcv/${safeTf}?limit=${safeLim}`;

    let res: { json: unknown; dataSource: DataSource; status: number };
    try {
      res = await this.requestOnchainJson(path);
    } catch (err) {
      const fb = await this.fallbackOhlcv(poolAddress, safeTf, safeLim);
      if (fb) return fb;
      throw err;
    }

    const candles = res.status === 200 && res.json ? parseOhlcvResponse(res.json) : [];
    if (candles.length === 0) {
      throw new Error(`No historical OHLCV candles returned for Solana pool ${poolAddress}`);
    }
    return {
      candles,
      dataSource: res.dataSource,
      endpoint: `/networks/solana/pools/${poolAddress}/ohlcv/${safeTf}`,
    };
  }
}
