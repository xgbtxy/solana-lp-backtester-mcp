import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import {
  ATTRIBUTION,
  MEMO_PROGRAM_ID,
  SERVICE_NAME,
  SERVICE_VERSION,
} from "./core/types.js";
import type { QuantEngine } from "./core/engine.js";
import { PayloadTooLargeError, readBodyTextBounded } from "./core/streamRead.js";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

function jsonTextContent(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
  };
}

function errorTextContent(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: msg, attribution: ATTRIBUTION }),
      },
    ],
    isError: true,
  };
}

export function buildQuantMcpServer(opts: {
  liveEngine: QuantEngine;
  demoEngine: QuantEngine;
  origin: string;
}): McpServer {
  const server = new McpServer({
    name: SERVICE_NAME,
    version: SERVICE_VERSION,
  });

  const pickEngine = (demo?: boolean) => (demo ? opts.demoEngine : opts.liveEngine);

  // 1. plan_solana_lp
  server.registerTool(
    "plan_solana_lp",
    {
      title: "Raydium, Orca & Meteora Solana LP Position Planner",
      description:
        "Compute exact Fee APR, Constant-Product and Concentrated-Liquidity Impermanent Loss, historical OHLCV volatility, empirical time-in-range, out-of-range breach risk, Solana Mainnet L1 pool account verification, and a -50% to +100% price shock stress matrix for any Raydium, Orca, or Meteora Solana pool. Powered by CoinGecko Onchain API.",
      inputSchema: z.strictObject({
        pool: z
          .string()
          .min(1)
          .max(96)
          .optional()
          .describe(
            "Solana pool Base58 address, SPL token mint, or pair alias such as SOL/USDC, raydium-sol-usdc, orca-sol-usdc, or meteora-sol-usdc. Defaults to SOL/USDC.",
          ),
        notionalUsd: z
          .number()
          .min(10)
          .max(10_000_000)
          .optional()
          .describe("LP capital deposit size in USD from 10 to 10000000. Defaults to 2500."),
        pMin: z
          .number()
          .positive()
          .optional()
          .describe("Lower concentrated liquidity price bound in USD. Uses symmetric rangePct when omitted."),
        pMax: z
          .number()
          .positive()
          .optional()
          .describe("Upper concentrated liquidity price bound in USD. Uses symmetric rangePct when omitted."),
        rangePct: z
          .number()
          .min(1)
          .max(95)
          .optional()
          .describe("Symmetric percentage price band around current spot price when pMin or pMax is omitted. Defaults to 20."),
        horizonDays: z
          .number()
          .int()
          .min(1)
          .max(365)
          .optional()
          .describe("Holding horizon in days for fee accrual vs Impermanent Loss projection. Defaults to 30."),
        feeRateOverride: z
          .number()
          .min(0.00001)
          .max(0.1)
          .optional()
          .describe("Optional decimal swap fee tier override such as 0.0004 for 4 bps or 0.0025 for 25 bps."),
        demo: z
          .boolean()
          .optional()
          .describe("Set true to evaluate deterministic offline Solana pool fixtures."),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        const res = await pickEngine(args.demo).planLpPosition({
          query: args.pool,
          notionalUsd: args.notionalUsd,
          pMin: args.pMin,
          pMax: args.pMax,
          rangePct: args.rangePct,
          horizonDays: args.horizonDays,
          feeRateOverride: args.feeRateOverride,
          demo: args.demo,
        });
        return jsonTextContent(res);
      } catch (err) {
        return errorTextContent(err);
      }
    },
  );

  // 2. backtest_dex_strategy
  server.registerTool(
    "backtest_dex_strategy",
    {
      title: "Survivorship-Bias-Free Solana DEX Strategy Backtester",
      description:
        "Simulate rule-based DEX trading strategies across historical CoinGecko Solana pool OHLCV candles including low-liquidity, decayed, or rugged pools with zero lookahead bias. Deducts real pool swap fees and dynamic constant-product AMM price impact from reserveUsd on every entry and exit, comparing Gross Return vs Net Return, Max Drawdown, Sharpe, Win Rate, Break-Even Horizon, and trade-by-trade execution ledger.",
      inputSchema: z.strictObject({
        pool: z
          .string()
          .min(1)
          .max(96)
          .optional()
          .describe(
            "Solana pool Base58 address, SPL token mint, or alias such as SOL/USDC, orca-sol-usdc, or deadmeme in demo mode. Defaults to SOL/USDC.",
          ),
        strategy: z
          .enum(["sma_cross", "rsi_reversion", "momentum_breakout"])
          .optional()
          .describe("Rule strategy to simulate: sma_cross, rsi_reversion, or momentum_breakout. Defaults to sma_cross."),
        timeframe: z
          .enum(["day", "hour"])
          .optional()
          .describe("Historical OHLCV candle resolution: day or hour. Defaults to day."),
        limit: z
          .number()
          .int()
          .min(15)
          .max(120)
          .optional()
          .describe("Number of historical candles to backtest from 15 to 120. Defaults to 45."),
        initialCapitalUsd: z
          .number()
          .min(10)
          .max(10_000_000)
          .optional()
          .describe("Starting portfolio capital in USD from 10 to 10000000. Defaults to 1000."),
        tradeSizeFraction: z
          .number()
          .min(0.1)
          .max(1.0)
          .optional()
          .describe("Fraction of marked portfolio equity (capped by available quote cash) deployed per entry from 0.1 to 1.0. Defaults to 1.0."),
        fastPeriod: z.number().int().min(2).max(40).optional().describe("Fast SMA period for sma_cross. Defaults to 4."),
        slowPeriod: z.number().int().min(3).max(80).optional().describe("Slow SMA period for sma_cross. Defaults to 10."),
        rsiPeriod: z.number().int().min(3).max(40).optional().describe("Wilder RSI period for rsi_reversion. Defaults to 10."),
        breakoutLookback: z
          .number()
          .int()
          .min(3)
          .max(50)
          .optional()
          .describe("Donchian channel lookback bars for momentum_breakout. Defaults to 7."),
        demo: z
          .boolean()
          .optional()
          .describe("Set true to run against deterministic offline fixtures including the survivorship-bias deadmeme pool."),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        const res = await pickEngine(args.demo).backtestStrategy({
          query: args.pool,
          strategy: args.strategy,
          timeframe: args.timeframe,
          limit: args.limit,
          initialCapitalUsd: args.initialCapitalUsd,
          tradeSizeFraction: args.tradeSizeFraction,
          fastPeriod: args.fastPeriod,
          slowPeriod: args.slowPeriod,
          rsiPeriod: args.rsiPeriod,
          breakoutLookback: args.breakoutLookback,
          demo: args.demo,
        });
        return jsonTextContent(res);
      } catch (err) {
        return errorTextContent(err);
      }
    },
  );

  // 3. compare_solana_pools
  server.registerTool(
    "compare_solana_pools",
    {
      title: "Cross-DEX Solana Liquidity Pool Matrix Comparator",
      description:
        "Compare 2 to 5 Solana DEX liquidity pools side by side across Raydium, Orca, and Meteora on Fee APR, active range-adjusted APR, realized volatility, empirical time-in-range, -20% and +25% stress net yield vs HODL, and risk verdict.",
      inputSchema: z.strictObject({
        targets: z
          .array(z.string().min(1).max(96))
          .min(2)
          .max(5)
          .optional()
          .describe(
            "Array of 2 to 5 Solana pool addresses or aliases. Defaults to raydium-sol-usdc, orca-sol-usdc, and meteora-sol-usdc.",
          ),
        notionalUsd: z
          .number()
          .min(10)
          .max(10_000_000)
          .optional()
          .describe("Deposit size in USD from 10 to 10000000. Defaults to 2500."),
        rangePct: z
          .number()
          .min(2)
          .max(90)
          .optional()
          .describe("Symmetric concentrated price band percentage around spot. Defaults to 20."),
        horizonDays: z
          .number()
          .int()
          .min(1)
          .max(365)
          .optional()
          .describe("Projection horizon in days. Defaults to 30."),
        demo: z
          .boolean()
          .optional()
          .describe("Set true to compare deterministic offline Raydium, Orca, and Meteora fixtures."),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        const res = await pickEngine(args.demo).comparePools({
          targets: args.targets,
          notionalUsd: args.notionalUsd,
          rangePct: args.rangePct,
          horizonDays: args.horizonDays,
        });
        return jsonTextContent(res);
      } catch (err) {
        return errorTextContent(err);
      }
    },
  );

  // 4. get_lp_audit_blink
  server.registerTool(
    "get_lp_audit_blink",
    {
      title: "Solana Actions & Blinks v2 LP Audit Transaction Builder",
      description:
        "Generate Solana Actions and Blinks v2 shareable metadata URLs plus an optional unsigned Base64 Solana Legacy Memo v2 transaction anchoring an LP position risk audit digest on-chain with zero server private keys.",
      inputSchema: z.strictObject({
        pool: z
          .string()
          .min(1)
          .max(96)
          .optional()
          .describe("Solana pool Base58 address or pair alias. Defaults to SOL/USDC."),
        notionalUsd: z
          .number()
          .min(10)
          .max(10_000_000)
          .optional()
          .describe("LP deposit size in USD. Defaults to 2500."),
        rangePct: z
          .number()
          .min(1)
          .max(95)
          .optional()
          .describe("Symmetric price range percentage around spot. Defaults to 20."),
        horizonDays: z
          .number()
          .int()
          .min(1)
          .max(365)
          .optional()
          .describe("Holding horizon in days. Defaults to 30."),
        feePayer: z
          .string()
          .min(32)
          .max(44)
          .optional()
          .describe(
            "Optional 32-byte Base58 Solana wallet public key. When provided, builds and returns a serialized unsigned Base64 Solana Memo v2 transaction.",
          ),
        demo: z
          .boolean()
          .optional()
          .describe("Set true to build using deterministic offline fixtures."),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        const engine = pickEngine(args.demo);
        const q = args.pool ?? "SOL/USDC";
        const notional = args.notionalUsd ?? 2500;
        const rangePct = args.rangePct ?? 20;
        const horizonDays = args.horizonDays ?? 30;
        const demoQs = args.demo ? "&demo=1" : "";
        const actionUrl = `${opts.origin}/api/actions/lp-audit?pool=${encodeURIComponent(q)}&notionalUsd=${notional}&rangePct=${rangePct}&horizonDays=${horizonDays}${demoQs}`;
        const dialBlinkUrl = `https://dial.to/?action=${encodeURIComponent(`solana-action:${actionUrl}`)}`;

        if (args.feePayer) {
          const built = await engine.buildUnsignedLpAuditTx({
            feePayer: args.feePayer,
            lpInput: {
              query: q,
              notionalUsd: notional,
              rangePct,
              horizonDays,
              demo: args.demo,
            },
          });
          return jsonTextContent({
            attribution: ATTRIBUTION,
            actionUrl,
            dialBlinkUrl,
            actionsManifestUrl: `${opts.origin}/actions.json`,
            memoProgramId: MEMO_PROGRAM_ID,
            feePayer: args.feePayer,
            recentBlockhash: built.recentBlockhash,
            lastValidBlockHeight: built.lastValidBlockHeight,
            unsignedTransactionBase64: built.transaction,
            verdict: built.plan.yieldAndRisk.verdict,
            expectedActiveFeeAprPct: built.plan.yieldAndRisk.expectedActiveFeeAprPct,
            decisionDigest: built.plan.decisionDigest,
            memoUtf8: built.plan.attestation.instruction.dataUtf8,
          });
        }

        const plan = await engine.planLpPosition({
          query: q,
          notionalUsd: notional,
          rangePct,
          horizonDays,
          demo: args.demo,
        });
        return jsonTextContent({
          attribution: ATTRIBUTION,
          actionUrl,
          dialBlinkUrl,
          actionsManifestUrl: `${opts.origin}/actions.json`,
          memoProgramId: MEMO_PROGRAM_ID,
          pool: plan.pool.address,
          poolName: plan.pool.name,
          dexName: plan.pool.dexName,
          verdict: plan.yieldAndRisk.verdict,
          expectedActiveFeeAprPct: plan.yieldAndRisk.expectedActiveFeeAprPct,
          decisionDigest: plan.decisionDigest,
          memoUtf8: plan.attestation.instruction.dataUtf8,
          note: "Pass feePayer (Base58 Solana wallet pubkey) or POST { account } to actionUrl to receive an unsigned Base64 Solana Memo v2 transaction.",
        });
      } catch (err) {
        return errorTextContent(err);
      }
    },
  );

  return server;
}

export async function handleMcpHttpRequest(
  rawRequest: Request,
  opts: {
    liveEngine: QuantEngine;
    demoEngine: QuantEngine;
    origin: string;
  },
): Promise<Response> {
  let rawText: string;
  try {
    rawText = await readBodyTextBounded(rawRequest, 65_536);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return Response.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "MCP payload exceeds 64KB limit" },
        },
        { status: 413 },
      );
    }
    throw err;
  }

  try {
    JSON.parse(rawText);
  } catch {
    return Response.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      },
      { status: 400 },
    );
  }

  // Ensure Accept header includes both application/json and text/event-stream so plain HTTP JSON-RPC clients never hit 406
  const headers = new Headers(rawRequest.headers);
  headers.set("content-type", "application/json");
  const accept = headers.get("accept") ?? "";
  if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
    headers.set("accept", "application/json, text/event-stream");
  }

  const normalizedReq = new Request(rawRequest.url, {
    method: "POST",
    headers,
    body: rawText,
  });

  const mcpServer = buildQuantMcpServer(opts);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await mcpServer.connect(transport);
  return transport.handleRequest(normalizedReq);
}
