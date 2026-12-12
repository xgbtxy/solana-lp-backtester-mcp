import {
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
      const res = await this.requestOnchainJson(usedEndpoint);
      rawPayload = res.json;
      source = res.dataSource;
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

  async resolvePool(rawTarget?: string): Promise<PoolSnapshot> {
    const cleaned = validatePoolTarget(rawTarget && rawTarget.trim() ? rawTarget : "SOL/USDC");
    const alias = CANONICAL_POOL_ALIASES[cleaned.toLowerCase()];
    const target = alias ?? cleaned;

    // 1. Direct Base58 Solana address (pool address first, then token mint pools)
    if (BASE58_ADDR_RE.test(target)) {
      const poolPath = `/networks/solana/pools/${encodeURIComponent(target)}?include=base_token,quote_token,dex`;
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
            return this.enrichPoolIfNeeded(p.snapshot, p.coingeckoFeePct);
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
          return this.enrichPoolIfNeeded(best.snapshot, best.coingeckoFeePct);
        }
      }
    }

    // 2. Search pools by ticker / pair query
    const searchPath = `/search/pools?query=${encodeURIComponent(target)}&network=solana&include=base_token,quote_token,dex`;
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
        return this.enrichPoolIfNeeded(best.snapshot, best.coingeckoFeePct);
      }
    }

    throw new Error(`No Solana liquidity pool found on CoinGecko Onchain for "${cleaned}"`);
  }

  async fetchPoolOhlcv(
    poolAddress: string,
    timeframe: "day" | "hour" = "day",
    limit = 45,
  ): Promise<{ candles: OhlcvCandle[]; dataSource: DataSource; endpoint: string }> {
    const safeTf = timeframe === "hour" ? "hour" : "day";
    const safeLim = Math.min(180, Math.max(10, Math.trunc(Number(limit) || 45)));
    const path = `/networks/solana/pools/${encodeURIComponent(poolAddress)}/ohlcv/${safeTf}?limit=${safeLim}`;
    const res = await this.requestOnchainJson(path);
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
