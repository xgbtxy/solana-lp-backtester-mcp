import { SOLANA_USDC_MINT, SOLANA_WSOL_MINT } from "./types.js";
import { bytesToBase64, decodeSolanaPubkey, isValidSolanaPubkey } from "./solanaTx.js";

export function makeMockSplMintBase64(initialized = true): string {
  const buf = new Uint8Array(82);
  buf[44] = 9; // decimals
  buf[45] = initialized ? 1 : 0; // is_initialized
  return bytesToBase64(buf);
}

export function makeMockDexPoolBase64(mintKeys: readonly string[]): string {
  const buf = new Uint8Array(256);
  let offset = 64;
  for (const k of mintKeys) {
    if (isValidSolanaPubkey(k) && offset + 32 <= buf.byteLength) {
      buf.set(decodeSolanaPubkey(k), offset);
      offset += 32;
    }
  }
  return bytesToBase64(buf);
}

export const FIXTURE_POOLS = {
  RAYDIUM_CLMM_SOL_USDC: "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv",
  ORCA_SOL_USDC: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
  METEORA_SOL_USDC: "HTvjzsfX3yU6BUodCjZ5vZkUrAxMDTrBs3CJaq43ashR",
  RAYDIUM_AMM_SOL_USDC: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2",
  DEAD_MEME_RUG_POOL: "DeadMemePool1111111111111111111111111111111",
} as const;

export const FIXTURE_BLOCKHASH = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi";

function buildPoolJsonApi(opts: {
  address: string;
  name: string;
  dexId: string;
  dexName: string;
  baseMint: string;
  baseSym: string;
  quoteMint: string;
  quoteSym: string;
  basePriceUsd: number;
  quotePriceUsd: number;
  reserveUsd: number;
  vol24h: number;
  feePct: string | null;
  priceChange24h: number;
}) {
  return {
    id: `solana_${opts.address}`,
    type: "pool",
    attributes: {
      address: opts.address,
      name: opts.name,
      pool_name: opts.name,
      pool_fee_percentage: opts.feePct,
      base_token_price_usd: String(opts.basePriceUsd),
      quote_token_price_usd: String(opts.quotePriceUsd),
      base_token_price_quote_token: String(opts.basePriceUsd / opts.quotePriceUsd),
      reserve_in_usd: String(opts.reserveUsd),
      pool_created_at: "2025-02-15T00:00:00Z",
      fdv_usd: "35000000000",
      market_cap_usd: "29000000000",
      price_change_percentage: {
        h1: "0.45",
        h6: "1.2",
        h24: String(opts.priceChange24h),
      },
      transactions: {
        h24: { buys: 24200, sells: 22950, buyers: 6100, sellers: 5890 },
      },
      volume_usd: {
        h1: String(opts.vol24h / 22),
        h6: String(opts.vol24h / 3.8),
        h24: String(opts.vol24h),
      },
    },
    relationships: {
      base_token: { data: { id: `solana_${opts.baseMint}`, type: "token" } },
      quote_token: { data: { id: `solana_${opts.quoteMint}`, type: "token" } },
      dex: { data: { id: opts.dexId, type: "dex" } },
    },
    _included: [
      { id: `solana_${opts.baseMint}`, type: "token", attributes: { symbol: opts.baseSym, name: opts.baseSym } },
      { id: `solana_${opts.quoteMint}`, type: "token", attributes: { symbol: opts.quoteSym, name: opts.quoteSym } },
      { id: opts.dexId, type: "dex", attributes: { name: opts.dexName } },
    ],
  };
}

function makeSolOhlcvList(count = 45, stepSec = 86400): number[][] {
  const baseTs = 1765238400 - count * stepSec;
  const rows: number[][] = [];
  let price = 148.0;
  for (let i = 0; i < count; i++) {
    // Realistic cyclical wave + uptrend + pullbacks so SMA / RSI / Momentum all trigger cleanly
    const wave = Math.sin(i * 0.48) * 9.5 + Math.cos(i * 0.23) * 4.2 + i * 0.32;
    const close = Math.max(90, 148 + wave);
    const open = i === 0 ? price : price;
    const high = Math.max(open, close) * (1 + 0.022 + (i % 3) * 0.004);
    const low = Math.min(open, close) * (1 - 0.021 - (i % 4) * 0.003);
    const vol = 14_500_000 + (i % 5) * 2_100_000;
    rows.push([baseTs + i * stepSec, open, high, low, close, vol]);
    price = close;
  }
  return rows;
}

function makeDeadMemeOhlcvList(count = 45, stepSec = 86400): number[][] {
  // Crashes -93% from launch peak, triggers oversold RSI (<25) & SMA/Donchian dead-cat bounce (+55% paper bounce),
  // then bleeds out on $1,850 pool TVL where dynamic AMM slippage crushes paper alpha!
  const baseTs = 1765238400 - count * stepSec;
  const rows: number[][] = [];
  let prev = 0.032;
  for (let i = 0; i < count; i++) {
    let close: number;
    if (i < 2) {
      close = 0.032 + i * 0.003; // initial launch spike 0.035
    } else if (i < 15) {
      close = 0.035 * Math.pow(0.8, i - 1); // steady rug dump to ~0.0019 (drives Wilder RSI < 15)
    } else if (i < 22) {
      close = prev * 1.11; // dead-cat bounce (~2.0x off bottom -> paper Gross profit, RSI > 68 exit!)
    } else if (i < 32) {
      close = prev * 0.91; // secondary bleed
    } else if (i < 38) {
      close = prev * 1.09; // second dead-cat bounce
    } else {
      close = prev * 0.94;
    }
    const open = prev;
    const high = Math.max(open, close) * 1.05;
    const low = Math.min(open, close) * 0.95;
    const vol = i < 8 ? 160_000 : 380; // dried-up post-rug liquidity
    rows.push([baseTs + i * stepSec, open, high, low, close, vol]);
    prev = close;
  }
  return rows;
}

const POOL_NODES = [
  buildPoolJsonApi({
    address: FIXTURE_POOLS.RAYDIUM_CLMM_SOL_USDC,
    name: "SOL / USDC",
    dexId: "raydium-clmm",
    dexName: "Raydium CLMM",
    baseMint: SOLANA_WSOL_MINT,
    baseSym: "SOL",
    quoteMint: SOLANA_USDC_MINT,
    quoteSym: "USDC",
    basePriceUsd: 162.4,
    quotePriceUsd: 1.0,
    reserveUsd: 5_420_000,
    vol24h: 16_850_000,
    feePct: "0.04",
    priceChange24h: 2.35,
  }),
  buildPoolJsonApi({
    address: FIXTURE_POOLS.ORCA_SOL_USDC,
    name: "SOL / USDC",
    dexId: "orca",
    dexName: "Orca Whirlpool",
    baseMint: SOLANA_WSOL_MINT,
    baseSym: "SOL",
    quoteMint: SOLANA_USDC_MINT,
    quoteSym: "USDC",
    basePriceUsd: 162.38,
    quotePriceUsd: 1.0,
    reserveUsd: 14_600_000,
    vol24h: 48_200_000,
    feePct: "0.04",
    priceChange24h: 2.31,
  }),
  buildPoolJsonApi({
    address: FIXTURE_POOLS.METEORA_SOL_USDC,
    name: "SOL / USDC",
    dexId: "meteora",
    dexName: "Meteora DLMM",
    baseMint: SOLANA_WSOL_MINT,
    baseSym: "SOL",
    quoteMint: SOLANA_USDC_MINT,
    quoteSym: "USDC",
    basePriceUsd: 162.42,
    quotePriceUsd: 1.0,
    reserveUsd: 1_850_000,
    vol24h: 9_400_000,
    feePct: "0.10",
    priceChange24h: 2.4,
  }),
  buildPoolJsonApi({
    address: FIXTURE_POOLS.RAYDIUM_AMM_SOL_USDC,
    name: "SOL / USDC",
    dexId: "raydium",
    dexName: "Raydium AMM",
    baseMint: SOLANA_WSOL_MINT,
    baseSym: "SOL",
    quoteMint: SOLANA_USDC_MINT,
    quoteSym: "USDC",
    basePriceUsd: 162.35,
    quotePriceUsd: 1.0,
    reserveUsd: 9_640_000,
    vol24h: 3_120_000,
    feePct: "0.25",
    priceChange24h: 2.28,
  }),
  buildPoolJsonApi({
    address: FIXTURE_POOLS.DEAD_MEME_RUG_POOL,
    name: "DEADMEME / USDC",
    dexId: "raydium",
    dexName: "Raydium AMM",
    baseMint: "DeadMemeMint1111111111111111111111111111111",
    baseSym: "DEADMEME",
    quoteMint: SOLANA_USDC_MINT,
    quoteSym: "USDC",
    basePriceUsd: 0.0018,
    quotePriceUsd: 1.0,
    reserveUsd: 1_850, // collapsed liquidity -> high dynamic AMM slippage!
    vol24h: 680,
    feePct: "0.25",
    priceChange24h: -64.5,
  }),
];

function collectIncluded(nodes: typeof POOL_NODES) {
  const map = new Map<string, unknown>();
  for (const n of nodes) {
    for (const inc of n._included) {
      map.set(`${inc.type}:${inc.id}`, inc);
    }
  }
  return [...map.values()];
}

export function createFixtureFetcher(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(urlStr);

    // 1. Solana JSON-RPC mock
    if (init?.method === "POST" && (u.hostname.includes("solana") || u.pathname.includes("rpc"))) {
      const body = JSON.parse(String(init.body ?? "{}")) as {
        method?: string;
        params?: unknown[];
      };
      if (body.method === "getLatestBlockhash") {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            context: { slot: 388_420_111 },
            value: {
              blockhash: FIXTURE_BLOCKHASH,
              lastValidBlockHeight: 366_900_500,
            },
          },
        });
      }
      if (body.method === "getMultipleAccounts") {
        const keys = (Array.isArray(body.params?.[0]) ? body.params![0] : []) as string[];
        const poolDataB64 = makeMockDexPoolBase64(keys.slice(1));
        const mintDataB64 = makeMockSplMintBase64(true);
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            context: { slot: 388_420_111 },
            value: keys.map((k, idx) => ({
              lamports: 12_500_000,
              executable: false,
              owner:
                idx === 0 && k === FIXTURE_POOLS.ORCA_SOL_USDC
                  ? "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"
                  : idx === 0 && k === FIXTURE_POOLS.METEORA_SOL_USDC
                    ? "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"
                    : idx === 0 && k === FIXTURE_POOLS.RAYDIUM_CLMM_SOL_USDC
                      ? "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK"
                      : idx === 0
                        ? "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8"
                        : "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
              data: [idx === 0 ? poolDataB64 : mintDataB64, "base64"],
            })),
          },
        });
      }
    }

    // 2. Native DEX Enrichment mocks
    if (u.hostname === "api-v3.raydium.io") {
      const ids = (u.searchParams.get("ids") ?? "").split(",");
      const id = ids[0] ?? "";
      const isClmm = id === FIXTURE_POOLS.RAYDIUM_CLMM_SOL_USDC;
      if (id === FIXTURE_POOLS.RAYDIUM_CLMM_SOL_USDC || id === FIXTURE_POOLS.RAYDIUM_AMM_SOL_USDC || id === FIXTURE_POOLS.DEAD_MEME_RUG_POOL) {
        return Response.json({
          success: true,
          data: [
            {
              id,
              type: isClmm ? "Concentrated" : "Standard",
              feeRate: isClmm ? 0.0004 : 0.0025,
              tvl: id === FIXTURE_POOLS.DEAD_MEME_RUG_POOL ? 1850 : isClmm ? 5_420_000 : 9_640_000,
              day: { volume: id === FIXTURE_POOLS.DEAD_MEME_RUG_POOL ? 680 : isClmm ? 16_850_000 : 3_120_000 },
            },
          ],
        });
      }
    }
    if (u.hostname === "api.orca.so" && u.pathname.includes(FIXTURE_POOLS.ORCA_SOL_USDC)) {
      return Response.json({
        data: {
          address: FIXTURE_POOLS.ORCA_SOL_USDC,
          feeRate: 400,
          protocolFeeRate: 1300,
          tvlUsdc: "14600000",
        },
      });
    }
    if (u.hostname === "dlmm.datapi.meteora.ag" && u.pathname.includes(FIXTURE_POOLS.METEORA_SOL_USDC)) {
      return Response.json({
        address: FIXTURE_POOLS.METEORA_SOL_USDC,
        pool_config: { base_fee_pct: 0.1, protocol_fee_pct: 5, bin_step: 4 },
        dynamic_fee_pct: 0.12,
        tvl: 1_850_000,
        volume: { "24h": 9_400_000 },
      });
    }

    // 3. CoinGecko / GeckoTerminal pool OHLCV
    const ohlcvMatch = u.pathname.match(/\/networks\/solana\/pools\/([^/]+)\/ohlcv\/(day|hour)/);
    if (ohlcvMatch) {
      const addr = decodeURIComponent(ohlcvMatch[1]);
      const tf = ohlcvMatch[2];
      const lim = Math.min(120, Math.max(10, Number(u.searchParams.get("limit") ?? "45")));
      const step = tf === "hour" ? 3600 : 86400;
      const list =
        addr === FIXTURE_POOLS.DEAD_MEME_RUG_POOL
          ? makeDeadMemeOhlcvList(lim, step)
          : makeSolOhlcvList(lim, step);
      return Response.json({
        data: {
          id: addr,
          type: "ohlcv_request_response",
          attributes: { ohlcv_list: list },
        },
      });
    }

    // 4. Single pool info
    const singlePoolMatch = u.pathname.match(/\/networks\/solana\/pools\/([^/?]+)$/);
    if (singlePoolMatch) {
      const addr = decodeURIComponent(singlePoolMatch[1]);
      const found = POOL_NODES.find((p) => p.attributes.address === addr);
      if (!found) return new Response(JSON.stringify({ errors: [{ status: "404" }] }), { status: 404 });
      return Response.json({
        data: found,
        included: found._included,
      });
    }

    // 5. Token pools
    const tokPoolsMatch = u.pathname.match(/\/networks\/solana\/tokens\/([^/]+)\/pools/);
    if (tokPoolsMatch) {
      const mint = decodeURIComponent(tokPoolsMatch[1]);
      const matches = POOL_NODES.filter(
        (p) =>
          p.relationships.base_token.data.id === `solana_${mint}` ||
          p.relationships.quote_token.data.id === `solana_${mint}`,
      );
      return Response.json({
        data: matches,
        included: collectIncluded(matches),
      });
    }

    // 6. Search pools
    if (u.pathname.endsWith("/search/pools")) {
      const q = (u.searchParams.get("query") ?? "").toLowerCase();
      if (q.includes("notfound") || q.includes("nonexistent")) {
        return Response.json({ data: [], included: [] });
      }
      const matches = q.includes("dead")
        ? POOL_NODES.filter((p) => p.attributes.address === FIXTURE_POOLS.DEAD_MEME_RUG_POOL)
        : q.includes("orca")
          ? POOL_NODES.filter((p) => p.attributes.address === FIXTURE_POOLS.ORCA_SOL_USDC)
          : q.includes("meteora")
            ? POOL_NODES.filter((p) => p.attributes.address === FIXTURE_POOLS.METEORA_SOL_USDC)
            : POOL_NODES;
      return Response.json({
        data: matches,
        included: collectIncluded(matches),
      });
    }

    // 7. Top pools / megafilter
    if (u.pathname.endsWith("/networks/solana/pools") || u.pathname.includes("/pools/megafilter")) {
      return Response.json({
        data: POOL_NODES,
        included: collectIncluded(POOL_NODES),
      });
    }

    return new Response("fixture not found: " + urlStr, { status: 404 });
  }) as typeof fetch;
}
