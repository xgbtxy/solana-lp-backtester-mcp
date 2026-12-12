import { Hono } from "hono";
import {
  ATTRIBUTION,
  MEMO_PROGRAM_ID,
  READ_ONLY_DISCLAIMER,
  SERVICE_NAME,
  SERVICE_VERSION,
  SOLANA_MAINNET,
  SOLANA_USDC_MINT,
  type BacktestInput,
  type LpPlanInput,
  type StrategyId,
} from "./core/types.js";
import type { QuantEngine } from "./core/engine.js";
import { validatePoolTarget } from "./core/coingecko.js";
import { decodeSolanaPubkey } from "./core/solanaTx.js";
import { readBodyTextBounded } from "./core/streamRead.js";
import {
  build402Response,
  buildPaymentRequirements,
  extractRawPaymentHeader,
  normalizePriceDisplay,
  parsePaymentHeaderPayload,
  resolveOptionalPayTo,
  resolveValidatedNetwork,
  usdToAtomicUsdc,
  verifyX402Payment,
  type PaymentRequirements,
  type X402Config,
} from "./core/x402.js";
import { handleMcpHttpRequest } from "./mcp.js";
import { prefersHtmlResponse, renderQuantTerminalHtml } from "./ui/terminal.js";

export const DEFAULT_PUBLIC_ORIGIN = "https://solana-lp-backtester-mcp.yan8925298.workers.dev";

export interface AppContextOptions {
  liveEngine: QuantEngine;
  demoEngine: QuantEngine;
  x402: X402Config;
  publicOrigin?: string;
}

/**
 * Validates the incoming request origin against configured PUBLIC_ORIGIN, localhost dev hosts,
 * and the canonical Workers deployment host to prevent Host-header origin injection in Blinks/x402 metadata.
 */
export function resolveTrustedOrigin(requestUrl: string, configuredPublicOrigin?: string): string {
  let canonical = DEFAULT_PUBLIC_ORIGIN;
  if (configuredPublicOrigin && configuredPublicOrigin.trim()) {
    try {
      const cu = new URL(configuredPublicOrigin.trim());
      if (cu.protocol === "https:" || cu.hostname === "localhost" || cu.hostname === "127.0.0.1") {
        canonical = cu.origin;
      }
    } catch {
      canonical = DEFAULT_PUBLIC_ORIGIN;
    }
  }

  try {
    const reqU = new URL(requestUrl);
    if (reqU.origin === canonical) return canonical;
    if (
      (reqU.protocol === "http:" || reqU.protocol === "https:") &&
      (reqU.hostname === "localhost" || reqU.hostname === "127.0.0.1")
    ) {
      return reqU.origin;
    }
    if (reqU.protocol === "https:" && reqU.hostname === "quant.test") {
      return reqU.origin;
    }
    if (
      reqU.protocol === "https:" &&
      reqU.hostname === "solana-lp-backtester-mcp.yan8925298.workers.dev"
    ) {
      return reqU.origin;
    }
  } catch {
    // fall back to canonical
  }
  return canonical;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, Accept-Encoding, Mcp-Session-Id, PAYMENT-SIGNATURE, X-PAYMENT, X-Action-Version, X-Blockchain-Ids",
  "Access-Control-Expose-Headers":
    "PAYMENT-REQUIRED, PAYMENT-RESPONSE, Mcp-Session-Id, X-Action-Version, X-Blockchain-Ids",
};

const ACTION_HEADERS: Record<string, string> = {
  "X-Action-Version": "2.1.3",
  "X-Blockchain-Ids": SOLANA_MAINNET,
};

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <rect width="128" height="128" rx="24" fill="#0b1220"/>
  <path d="M22 92 L46 62 L68 74 L104 32" fill="none" stroke="#10e898" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="104" cy="32" r="7" fill="#38bdf8"/>
  <text x="64" y="115" font-size="16" font-weight="bold" text-anchor="middle" fill="#e6eefc" font-family="monospace">LP-QUANT</text>
</svg>`;

function isDemoParam(v: unknown): boolean {
  if (v === true || v === 1) return true;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    return s === "1" || s === "true";
  }
  return false;
}

function parseOptionalFiniteNumber(
  raw: unknown,
  fieldName: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`${fieldName} must be a finite number between ${min} and ${max}`);
  }
  return n;
}

export function parseAndValidateLpInput(raw: Record<string, unknown>): LpPlanInput {
  const poolCandidate = raw.pool ?? raw.poolAddress ?? raw.q ?? raw.query;
  const query =
    poolCandidate !== undefined && poolCandidate !== null && String(poolCandidate).trim() !== ""
      ? validatePoolTarget(String(poolCandidate))
      : "SOL/USDC";

  const notionalUsd = parseOptionalFiniteNumber(raw.notionalUsd, "notionalUsd", 10, 10_000_000);
  const pMin = parseOptionalFiniteNumber(raw.pMin, "pMin", 1e-12, 1e12);
  const pMax = parseOptionalFiniteNumber(raw.pMax, "pMax", 1e-12, 1e12);
  if (pMin !== undefined && pMax !== undefined && pMax <= pMin) {
    throw new Error("pMax must be strictly greater than pMin");
  }
  if ((pMin !== undefined && pMax === undefined) || (pMin === undefined && pMax !== undefined)) {
    throw new Error("Both pMin and pMax must be provided together when specifying explicit bounds");
  }
  const rangePct = parseOptionalFiniteNumber(raw.rangePct, "rangePct", 1, 95);
  const horizonDays = parseOptionalFiniteNumber(raw.horizonDays, "horizonDays", 1, 365);
  const feeRateOverride = parseOptionalFiniteNumber(
    raw.feeRateOverride,
    "feeRateOverride",
    0.00001,
    0.1,
  );

  return {
    query,
    notionalUsd,
    pMin,
    pMax,
    rangePct,
    horizonDays: horizonDays !== undefined ? Math.round(horizonDays) : undefined,
    feeRateOverride,
    demo: isDemoParam(raw.demo),
  };
}

const VALID_STRATEGIES = new Set<StrategyId>([
  "sma_cross",
  "rsi_reversion",
  "momentum_breakout",
]);

export function parseAndValidateBacktestInput(raw: Record<string, unknown>): BacktestInput {
  const poolCandidate = raw.pool ?? raw.poolAddress ?? raw.q ?? raw.query;
  const query =
    poolCandidate !== undefined && poolCandidate !== null && String(poolCandidate).trim() !== ""
      ? validatePoolTarget(String(poolCandidate))
      : "SOL/USDC";

  let strategy: StrategyId = "sma_cross";
  if (raw.strategy !== undefined && raw.strategy !== null && String(raw.strategy).trim() !== "") {
    const s = String(raw.strategy).trim() as StrategyId;
    if (!VALID_STRATEGIES.has(s)) {
      throw new Error(
        "strategy must be one of: sma_cross, rsi_reversion, momentum_breakout",
      );
    }
    strategy = s;
  }

  let timeframe: "day" | "hour" = "day";
  if (raw.timeframe !== undefined && raw.timeframe !== null && String(raw.timeframe).trim() !== "") {
    const tf = String(raw.timeframe).trim().toLowerCase();
    if (tf !== "day" && tf !== "hour") {
      throw new Error("timeframe must be either 'day' or 'hour'");
    }
    timeframe = tf;
  }

  const limit = parseOptionalFiniteNumber(raw.limit, "limit", 15, 120);
  const initialCapitalUsd = parseOptionalFiniteNumber(
    raw.initialCapitalUsd,
    "initialCapitalUsd",
    10,
    10_000_000,
  );
  const tradeSizeFraction = parseOptionalFiniteNumber(
    raw.tradeSizeFraction,
    "tradeSizeFraction",
    0.1,
    1.0,
  );
  const feeRateOverride = parseOptionalFiniteNumber(
    raw.feeRateOverride,
    "feeRateOverride",
    0,
    0.1,
  );
  const fastPeriod = parseOptionalFiniteNumber(raw.fastPeriod, "fastPeriod", 2, 40);
  const slowPeriod = parseOptionalFiniteNumber(raw.slowPeriod, "slowPeriod", 3, 80);
  if (fastPeriod !== undefined && slowPeriod !== undefined && slowPeriod <= fastPeriod) {
    throw new Error("slowPeriod must be strictly greater than fastPeriod");
  }
  const rsiPeriod = parseOptionalFiniteNumber(raw.rsiPeriod, "rsiPeriod", 3, 40);
  const rsiOversold = parseOptionalFiniteNumber(raw.rsiOversold, "rsiOversold", 5, 49);
  const rsiOverbought = parseOptionalFiniteNumber(raw.rsiOverbought, "rsiOverbought", 51, 95);
  const breakoutLookback = parseOptionalFiniteNumber(
    raw.breakoutLookback,
    "breakoutLookback",
    3,
    50,
  );

  return {
    query,
    strategy,
    timeframe,
    limit: limit !== undefined ? Math.round(limit) : undefined,
    initialCapitalUsd,
    tradeSizeFraction,
    feeRateOverride,
    fastPeriod: fastPeriod !== undefined ? Math.round(fastPeriod) : undefined,
    slowPeriod: slowPeriod !== undefined ? Math.round(slowPeriod) : undefined,
    rsiPeriod: rsiPeriod !== undefined ? Math.round(rsiPeriod) : undefined,
    rsiOversold,
    rsiOverbought,
    breakoutLookback: breakoutLookback !== undefined ? Math.round(breakoutLookback) : undefined,
    demo: isDemoParam(raw.demo),
  };
}

async function readBoundedBodyObject(
  req: Request,
  maxBytes = 65_536,
): Promise<Record<string, unknown>> {
  const txt = await readBodyTextBounded(req, maxBytes);
  if (!txt.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(txt);
  } catch {
    throw new Error("Invalid JSON request body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function queryRecord(url: URL): Record<string, unknown> {
  const rec: Record<string, unknown> = {};
  for (const [k, v] of url.searchParams.entries()) {
    rec[k] = v;
  }
  return rec;
}

function classifyErrorStatus(msg: string, explicitStatus?: number): 400 | 404 | 413 | 503 {
  if (explicitStatus === 413) return 413;
  if (/No Solana liquidity pool found|No historical OHLCV/i.test(msg)) return 404;
  if (/Market data upstream failed|RPC HTTP|All Solana RPCs failed/i.test(msg)) return 503;
  return 400;
}

function buildX402Discovery(origin: string, x402: X402Config) {
  const priceDisplay = normalizePriceDisplay(x402.priceUsdc);
  const atomic = usdToAtomicUsdc(x402.priceUsdc);
  const payTo = resolveOptionalPayTo(x402.payTo);
  const network = resolveValidatedNetwork(x402.network);
  const facilitator = (x402.facilitatorUrl || "https://x402.org/facilitator").trim().replace(/\/$/, "");

  return {
    x402Version: 2,
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    attribution: ATTRIBUTION,
    network,
    asset: SOLANA_USDC_MINT,
    payTo,
    priceUsdc: priceDisplay,
    priceAtomic: atomic,
    memoProgramId: MEMO_PROGRAM_ID,
    mcpEndpoint: "/mcp",
    mcpUrl: `${origin}/mcp`,
    facilitator,
    resources: [`${origin}/premium/lp-plan`, `${origin}/premium/backtest`],
    endpoints: {
      terminal: `${origin}/`,
      health: `${origin}/health`,
      pools: `${origin}/api/pools`,
      lpPlan: `${origin}/api/lp-plan?pool=raydium-sol-usdc&notionalUsd=2500&rangePct=20&horizonDays=30`,
      backtest: `${origin}/api/backtest?pool=raydium-sol-usdc&strategy=sma_cross&timeframe=day&limit=45`,
      compare: `${origin}/api/compare?pools=raydium-sol-usdc,orca-sol-usdc,meteora-sol-usdc`,
      actionsManifest: `${origin}/actions.json`,
      actionLpAudit: `${origin}/api/actions/lp-audit?pool=raydium-sol-usdc`,
      premiumLpPlan: `${origin}/premium/lp-plan`,
      premiumBacktest: `${origin}/premium/backtest`,
      mcp: `${origin}/mcp`,
      openapi: `${origin}/openapi.json`,
      llmsTxt: `${origin}/llms.txt`,
    },
  };
}

function buildOpenApiSpec(origin: string, x402: X402Config) {
  const amountFixed = (Number(usdToAtomicUsdc(x402.priceUsdc)) / 1_000_000).toFixed(6);
  const lpInputSchema = {
    type: "object",
    properties: {
      pool: { type: "string", default: "SOL/USDC", description: "Solana pool address or query (e.g. raydium-sol-usdc, SOL/USDC)" },
      notionalUsd: { type: "number", minimum: 10, maximum: 10000000, default: 2500, description: "LP deposit size in USD" },
      rangePct: { type: "number", minimum: 1, maximum: 95, default: 20, description: "Symmetric +/- percentage range around spot price" },
      pMin: { type: "number", description: "Optional explicit lower bound price (USD)" },
      pMax: { type: "number", description: "Optional explicit upper bound price (USD)" },
      horizonDays: { type: "integer", minimum: 1, maximum: 365, default: 30, description: "Projection horizon in days" },
      demo: { type: "boolean", default: false, description: "Set true for deterministic offline fixture mode" },
    },
  };
  const backtestInputSchema = {
    type: "object",
    properties: {
      pool: { type: "string", default: "SOL/USDC", description: "Solana pool address or query (e.g. raydium-sol-usdc, SOL/USDC)" },
      strategy: { type: "string", enum: ["sma_cross", "rsi_reversion", "momentum_breakout"], default: "sma_cross", description: "Rule-based causal trading strategy" },
      timeframe: { type: "string", enum: ["day", "hour"], default: "day", description: "OHLCV candle timeframe" },
      limit: { type: "integer", minimum: 15, maximum: 120, default: 45, description: "Number of historical candles" },
      initialCapitalUsd: { type: "number", minimum: 10, maximum: 10000000, default: 1000, description: "Initial backtest capital in USD" },
      tradeSizeFraction: { type: "number", minimum: 0.1, maximum: 1.0, default: 0.5, description: "Fraction of equity deployed per entry" },
      demo: { type: "boolean", default: false, description: "Set true for deterministic offline fixture mode" },
    },
  };
  const lpQueryParams = [
    { name: "pool", in: "query", required: false, description: "Solana pool address or pair query", schema: { type: "string", default: "SOL/USDC" } },
    { name: "notionalUsd", in: "query", required: false, description: "LP deposit size in USD", schema: { type: "number", default: 2500 } },
    { name: "rangePct", in: "query", required: false, description: "Symmetric +/- percentage range", schema: { type: "number", default: 20 } },
    { name: "horizonDays", in: "query", required: false, description: "Projection horizon days", schema: { type: "integer", default: 30 } },
    { name: "demo", in: "query", required: false, description: "1 = offline fixtures", schema: { type: "string" } },
  ];
  const backtestQueryParams = [
    { name: "pool", in: "query", required: false, description: "Solana pool address or pair query", schema: { type: "string", default: "SOL/USDC" } },
    { name: "strategy", in: "query", required: false, description: "sma_cross | rsi_reversion | momentum_breakout", schema: { type: "string", default: "sma_cross" } },
    { name: "timeframe", in: "query", required: false, description: "day | hour", schema: { type: "string", default: "day" } },
    { name: "limit", in: "query", required: false, description: "Historical candle limit (15..120)", schema: { type: "integer", default: 45 } },
    { name: "initialCapitalUsd", in: "query", required: false, description: "Initial backtest capital USD", schema: { type: "number", default: 1000 } },
    { name: "demo", in: "query", required: false, description: "1 = offline fixtures", schema: { type: "string" } },
  ];
  const lpRequestBody = {
    required: false,
    content: { "application/json": { schema: lpInputSchema } },
  };
  const backtestRequestBody = {
    required: false,
    content: { "application/json": { schema: backtestInputSchema } },
  };
  const okJson = {
    "200": {
      description: "Successful quantitative JSON response with Solana Memo v2 SHA-256 attestation",
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: {
              schemaVersion: { type: "string" },
              attribution: { type: "string" },
              decisionDigest: { type: "string" },
            },
          },
        },
      },
    },
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "Solana LP Position Planner & Survivorship-Free DEX Backtester MCP",
      version: SERVICE_VERSION,
      description: `${ATTRIBUTION} — Raydium/Orca/Meteora CLMM & AMM Impermanent Loss stress planner, survivorship-bias-free historical OHLCV DEX backtester with dynamic AMM slippage, Solana Actions/Blinks v2, Streamable HTTP MCP, and x402 v2 Solana USDC server.`,
      contact: { email: "xgbtxy@users.noreply.github.com" },
    },
    servers: [{ url: origin }],
    paths: {
      "/health": { get: { summary: "Service health, network, and Solana USDC configuration", security: [], responses: okJson } },
      "/api/pools": { get: { summary: "List top Solana DEX pools from CoinGecko Onchain", security: [], responses: okJson } },
      "/api/lp-plan": {
        get: { summary: "Compute Fee APR, V2 & CLMM Impermanent Loss, time-in-range, and -50%..+100% stress matrix", security: [], parameters: lpQueryParams, responses: okJson },
        post: { summary: "Compute LP Position Plan from JSON payload", security: [], requestBody: lpRequestBody, responses: okJson },
      },
      "/api/backtest": {
        get: { summary: "Run survivorship-bias-free DEX rule strategy backtest with pool fee + dynamic AMM slippage", security: [], parameters: backtestQueryParams, responses: okJson },
        post: { summary: "Run survivorship-bias-free DEX strategy backtest from JSON payload", security: [], requestBody: backtestRequestBody, responses: okJson },
      },
      "/api/compare": {
        get: { summary: "Compare 2-5 Solana pools side by side across Raydium, Orca, and Meteora", security: [], responses: okJson },
      },
      "/actions.json": { get: { summary: "Solana Actions / Blinks v2 domain routing rules", security: [], responses: okJson } },
      "/api/actions/lp-audit": {
        get: { summary: "Solana Actions / Blinks v2 LP Audit metadata card", security: [], responses: okJson },
        post: { summary: "Build unsigned Base64 Solana Legacy Memo v2 LP Audit transaction", security: [], responses: okJson },
      },
      "/premium/lp-plan": {
        get: {
          summary: "x402 v2 Solana USDC paid institutional LP Position Plan & Memo v2 proof",
          parameters: lpQueryParams,
          "x-payment-info": {
            price: { mode: "fixed", currency: "USD", amount: amountFixed },
            protocols: [{ x402: {} }],
          },
          responses: { ...okJson, "402": { description: "Payment Required (x402 v2 Solana Mainnet USDC)" } },
        },
        post: {
          summary: "x402 v2 Solana USDC paid institutional LP Position Plan (POST)",
          requestBody: lpRequestBody,
          "x-payment-info": {
            price: { mode: "fixed", currency: "USD", amount: amountFixed },
            protocols: [{ x402: {} }],
          },
          responses: { ...okJson, "402": { description: "Payment Required (x402 v2 Solana Mainnet USDC)" } },
        },
      },
      "/premium/backtest": {
        get: {
          summary: "x402 v2 Solana USDC paid survivorship-bias-free DEX Backtest dossier & full trade ledger",
          parameters: backtestQueryParams,
          "x-payment-info": {
            price: { mode: "fixed", currency: "USD", amount: amountFixed },
            protocols: [{ x402: {} }],
          },
          responses: { ...okJson, "402": { description: "Payment Required (x402 v2 Solana Mainnet USDC)" } },
        },
        post: {
          summary: "x402 v2 Solana USDC paid survivorship-bias-free DEX Backtest dossier (POST)",
          requestBody: backtestRequestBody,
          "x-payment-info": {
            price: { mode: "fixed", currency: "USD", amount: amountFixed },
            protocols: [{ x402: {} }],
          },
          responses: { ...okJson, "402": { description: "Payment Required (x402 v2 Solana Mainnet USDC)" } },
        },
      },
      "/mcp": {
        post: {
          summary: "Streamable HTTP MCP JSON-RPC 2.0 endpoint (plan_solana_lp, backtest_dex_strategy, compare_solana_pools, get_lp_audit_blink)",
          security: [],
          responses: okJson,
        },
      },
    },
    "x-attribution": ATTRIBUTION,
  };
}

function buildLlmsTxt(origin: string, x402: X402Config): string {
  const price = normalizePriceDisplay(x402.priceUsdc);
  const payTo = resolveOptionalPayTo(x402.payTo) ?? "<unconfigured>";
  return [
    `# ${SERVICE_NAME} (v${SERVICE_VERSION})`,
    "",
    `> Quantitative Solana Raydium/Orca/Meteora CLMM & AMM LP Position Planner, Survivorship-Bias-Free Historical DEX Strategy Backtester with dynamic x*y=k AMM slippage, Solana Actions/Blinks v2 unsigned Memo v2 proofs, Streamable HTTP MCP, and x402 v2 Solana USDC endpoints. ${ATTRIBUTION}.`,
    "",
    "## Public & Quant Endpoints",
    `- Interactive Quant Terminal (HTML): GET ${origin}/`,
    `- Health & Metadata: GET ${origin}/health`,
    `- Top Solana Pools: GET ${origin}/api/pools`,
    `- LP Position Planner: GET/POST ${origin}/api/lp-plan?pool=raydium-sol-usdc&notionalUsd=2500&rangePct=20&horizonDays=30`,
    `- Survivorship-Free DEX Backtester: GET/POST ${origin}/api/backtest?pool=raydium-sol-usdc&strategy=sma_cross&timeframe=day&limit=45&initialCapitalUsd=1000`,
    `- Cross-DEX Pool Matrix: GET/POST ${origin}/api/compare?pools=raydium-sol-usdc,orca-sol-usdc,meteora-sol-usdc`,
    `- Solana Actions / Blinks v2: GET ${origin}/actions.json & GET/POST ${origin}/api/actions/lp-audit?pool=raydium-sol-usdc`,
    `- Streamable HTTP MCP: POST ${origin}/mcp (tools: plan_solana_lp, backtest_dex_strategy, compare_solana_pools, get_lp_audit_blink)`,
    "",
    "## x402 v2 Solana Mainnet USDC Paid Endpoints",
    `- Network: ${SOLANA_MAINNET} | Asset: ${SOLANA_USDC_MINT} | Recipient: ${payTo}`,
    `- GET/POST ${origin}/premium/lp-plan ($${price} USDC)`,
    `- GET/POST ${origin}/premium/backtest ($${price} USDC)`,
    `- Discovery Manifest: GET ${origin}/.well-known/x402`,
    "",
    "Append `?demo=1` (or `\"demo\": true`) on any route for deterministic offline fixtures.",
    `Disclaimer: ${READ_ONLY_DISCLAIMER}`,
  ].join("\n");
}

function withHeaders(res: Response, extra: Record<string, string>): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(extra)) {
    headers.set(k, v);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export function createQuantApp(opts: AppContextOptions): Hono {
  const app = new Hono();

  // Global CORS + Actions header middleware
  app.use("*", async (c, next) => {
    const path = new URL(c.req.url).pathname;
    const isAction = path === "/actions.json" || path.startsWith("/api/actions/");
    const mergedHeaders = isAction ? { ...CORS_HEADERS, ...ACTION_HEADERS } : CORS_HEADERS;

    if (c.req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: mergedHeaders });
    }
    await next();
    for (const [k, v] of Object.entries(mergedHeaders)) {
      c.res.headers.set(k, v);
    }
  });

  const pickEngine = (demo?: boolean) => (demo ? opts.demoEngine : opts.liveEngine);

  // Icons
  app.get("/favicon.ico", () =>
    new Response(ICON_SVG, {
      status: 200,
      headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" },
    }),
  );
  app.get("/icon.svg", () =>
    new Response(ICON_SVG, {
      status: 200,
      headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" },
    }),
  );

  const safeOrigin = (reqUrl: string) => resolveTrustedOrigin(reqUrl, opts.publicOrigin);

  // Root (HTML Terminal or JSON descriptor)
  app.get("/", (c) => {
    const origin = safeOrigin(c.req.url);
    const network = resolveValidatedNetwork(opts.x402.network);
    if (prefersHtmlResponse(c.req.raw)) {
      const html = renderQuantTerminalHtml({
        origin,
        priceUsdc: normalizePriceDisplay(opts.x402.priceUsdc),
        payTo: resolveOptionalPayTo(opts.x402.payTo) ?? "",
      });
      return new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", vary: "Accept" },
      });
    }
    return c.json(
      {
        ok: true,
        name: SERVICE_NAME,
        version: SERVICE_VERSION,
        attribution: ATTRIBUTION,
        network,
        asset: SOLANA_USDC_MINT,
        memoProgramId: MEMO_PROGRAM_ID,
        mcp: "/mcp",
        actions: "/actions.json",
        x402Discovery: "/.well-known/x402",
        openapi: "/openapi.json",
        read_only: true,
      },
      200,
      { vary: "Accept" },
    );
  });

  // Health
  app.get("/health", (c) =>
    c.json({
      ok: true,
      name: SERVICE_NAME,
      version: SERVICE_VERSION,
      attribution: ATTRIBUTION,
      network: resolveValidatedNetwork(opts.x402.network),
      asset: SOLANA_USDC_MINT,
      payTo: resolveOptionalPayTo(opts.x402.payTo),
      priceUsdc: normalizePriceDisplay(opts.x402.priceUsdc),
      memoProgramId: MEMO_PROGRAM_ID,
      mcp: "/mcp",
      actions: "/actions.json",
      read_only: true,
    }),
  );

  // Discovery manifests
  app.get("/.well-known/x402", (c) =>
    c.json(buildX402Discovery(safeOrigin(c.req.url), opts.x402)),
  );
  app.get("/openapi.json", (c) =>
    c.json(buildOpenApiSpec(safeOrigin(c.req.url), opts.x402)),
  );
  app.get("/llms.txt", (c) =>
    new Response(buildLlmsTxt(safeOrigin(c.req.url), opts.x402), {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    }),
  );

  // Top Solana Pools
  app.get("/api/pools", async (c) => {
    try {
      const u = new URL(c.req.url);
      const demo = isDemoParam(u.searchParams.get("demo"));
      const rawDex = (u.searchParams.get("dex") ?? "all").trim().toLowerCase();
      if (!["all", "raydium", "orca", "meteora"].includes(rawDex)) {
        return c.json({ error: "dex must be one of: all, raydium, orca, meteora", attribution: ATTRIBUTION }, 400);
      }
      const minReserveUsd = parseOptionalFiniteNumber(
        u.searchParams.get("minReserveUsd"),
        "minReserveUsd",
        0,
        1_000_000_000,
      );
      const limit = parseOptionalFiniteNumber(u.searchParams.get("limit"), "limit", 1, 30);

      const out = await pickEngine(demo).listTopPools({
        dexFilter: rawDex as "all" | "raydium" | "orca" | "meteora",
        minReserveUsd,
        limit,
      });
      return c.json(out);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg, attribution: ATTRIBUTION }, classifyErrorStatus(msg));
    }
  });

  // Module A: Free LP Position Planner (/api/lp-plan)
  app.on(["GET", "POST"], "/api/lp-plan", async (c) => {
    try {
      const u = new URL(c.req.url);
      const body = c.req.method === "POST" ? await readBoundedBodyObject(c.req.raw) : {};
      const merged = { ...queryRecord(u), ...body };
      const input = parseAndValidateLpInput(merged);
      const res = await pickEngine(input.demo).planLpPosition(input);
      return c.json(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const explicit = (err as { status?: number })?.status;
      return c.json({ error: msg, attribution: ATTRIBUTION }, classifyErrorStatus(msg, explicit));
    }
  });

  // Module B: Free Survivorship-Bias-Free DEX Backtester (/api/backtest)
  app.on(["GET", "POST"], "/api/backtest", async (c) => {
    try {
      const u = new URL(c.req.url);
      const body = c.req.method === "POST" ? await readBoundedBodyObject(c.req.raw) : {};
      const merged = { ...queryRecord(u), ...body };
      const input = parseAndValidateBacktestInput(merged);
      const res = await pickEngine(input.demo).backtestStrategy(input);
      return c.json(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const explicit = (err as { status?: number })?.status;
      return c.json({ error: msg, attribution: ATTRIBUTION }, classifyErrorStatus(msg, explicit));
    }
  });

  // Cross-DEX Pool Comparison (/api/compare)
  app.on(["GET", "POST"], "/api/compare", async (c) => {
    try {
      const u = new URL(c.req.url);
      const body = c.req.method === "POST" ? await readBoundedBodyObject(c.req.raw) : {};
      const merged = { ...queryRecord(u), ...body };
      const rawPools = merged.pools ?? merged.targets ?? merged.q;
      let targets: string[] | undefined;
      if (Array.isArray(rawPools)) {
        targets = rawPools.map((x) => validatePoolTarget(String(x)));
      } else if (typeof rawPools === "string" && rawPools.trim()) {
        targets = rawPools
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => validatePoolTarget(s));
      }
      const notionalUsd = parseOptionalFiniteNumber(merged.notionalUsd, "notionalUsd", 10, 10_000_000);
      const rangePct = parseOptionalFiniteNumber(merged.rangePct, "rangePct", 2, 90);
      const horizonDays = parseOptionalFiniteNumber(merged.horizonDays, "horizonDays", 1, 365);
      const demo = isDemoParam(merged.demo);

      const res = await pickEngine(demo).comparePools({
        targets,
        notionalUsd,
        rangePct,
        horizonDays: horizonDays !== undefined ? Math.round(horizonDays) : undefined,
      });
      return c.json(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const explicit = (err as { status?: number })?.status;
      return c.json({ error: msg, attribution: ATTRIBUTION }, classifyErrorStatus(msg, explicit));
    }
  });

  // Solana Actions / Blinks v2 Manifest (/actions.json)
  app.get("/actions.json", (c) =>
    c.json({
      rules: [
        { pathPattern: "/api/actions/**", apiPath: "/api/actions/**" },
        { pathPattern: "/lp-audit/**", apiPath: "/api/actions/lp-audit/**" },
      ],
    }),
  );

  // Solana Actions / Blinks v2 LP Audit Card & Unsigned Memo v2 Transaction (/api/actions/lp-audit)
  app.get("/api/actions/lp-audit", async (c) => {
    try {
      const u = new URL(c.req.url);
      const origin = safeOrigin(c.req.url);
      const demo = isDemoParam(u.searchParams.get("demo"));
      const demoSuffix = demo ? "&demo=1" : "";
      const cleanParam = (val: string | null, placeholder: string): string | undefined => {
        if (!val) return undefined;
        const t = val.trim();
        return !t || t === placeholder ? undefined : t;
      };

      const rawPool = cleanParam(u.searchParams.get("pool") ?? u.searchParams.get("q"), "{pool}");
      if (!rawPool) {
        return c.json({
          type: "action",
          icon: `${origin}/icon.svg`,
          title: `Solana LP Position Risk Auditor v${SERVICE_VERSION}`,
          description: `Audit Raydium, Orca, or Meteora concentrated LP Fee APR vs Impermanent Loss stress (-50% to +100%) and anchor the SHA-256 risk proof on-chain via Solana Memo v2. ${ATTRIBUTION}.`,
          label: "Audit LP & Anchor Proof",
          links: {
            actions: [
              {
                type: "transaction",
                label: "Audit LP & Anchor Proof",
                href: `${origin}/api/actions/lp-audit?pool={pool}&notionalUsd={notionalUsd}&rangePct={rangePct}${demoSuffix}`,
                parameters: [
                  {
                    name: "pool",
                    label: "Solana Pool Address or Alias (e.g. raydium-sol-usdc, orca-sol-usdc)",
                    required: true,
                    type: "text",
                  },
                  {
                    name: "notionalUsd",
                    label: "Deposit Size in USD (default 2500)",
                    required: false,
                    type: "number",
                  },
                  {
                    name: "rangePct",
                    label: "Concentrated Range Band +/- % (default 20)",
                    required: false,
                    type: "number",
                  },
                ],
              },
            ],
          },
        });
      }

      const cleanNotional = cleanParam(u.searchParams.get("notionalUsd"), "{notionalUsd}");
      const cleanRange = cleanParam(u.searchParams.get("rangePct"), "{rangePct}");
      const cleanHorizon = cleanParam(u.searchParams.get("horizonDays"), "{horizonDays}");

      const lpInput = parseAndValidateLpInput({
        pool: rawPool,
        notionalUsd: cleanNotional,
        rangePct: cleanRange,
        horizonDays: cleanHorizon,
        demo,
      });

      const plan = await pickEngine(demo).planLpPosition(lpInput);
      const yr = plan.yieldAndRisk;
      const pos = plan.position;
      const s25 = plan.stressMatrix.find((r) => r.shockPct === 25);

      return c.json({
        type: "action",
        icon: `${origin}/icon.svg`,
        title: `LP Audit [${yr.verdict}]: ${plan.pool.name} (${plan.pool.dexName})`,
        description: `Active Fee APR: ${yr.expectedActiveFeeAprPct}% · Range: [$${pos.pMin}, $${pos.pMax}] · Time-in-Range: ${yr.empiricalTimeInRangePct}% · +25% Shock Net vs HODL: ${s25 ? s25.netYieldVsHoldPct + "%" : "n/a"} · SHA-256: ${plan.decisionDigest.slice(0, 16)}... (${ATTRIBUTION})`,
        label: `Anchor ${yr.verdict} LP Proof`,
        links: {
          actions: [
            {
              type: "transaction",
              label: `Anchor ${yr.verdict} LP Proof ($${pos.notionalUsd})`,
              href: `${origin}/api/actions/lp-audit?pool=${encodeURIComponent(plan.pool.address)}&notionalUsd=${pos.notionalUsd}&rangePct=${lpInput.rangePct ?? 20}&horizonDays=${pos.horizonDays}${demoSuffix}`,
            },
            {
              type: "transaction",
              label: "Custom Range Band (+/- %)",
              href: `${origin}/api/actions/lp-audit?pool=${encodeURIComponent(plan.pool.address)}&notionalUsd=${pos.notionalUsd}&rangePct={rangePct}&horizonDays=${pos.horizonDays}${demoSuffix}`,
              parameters: [
                {
                  name: "rangePct",
                  label: "Enter Range Band +/- % (2..90)",
                  required: true,
                  type: "number",
                },
              ],
            },
          ],
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ message: msg }, classifyErrorStatus(msg));
    }
  });

  app.post("/api/actions/lp-audit", async (c) => {
    try {
      const u = new URL(c.req.url);
      const body = await readBoundedBodyObject(c.req.raw);
      const account = typeof body.account === "string" ? body.account.trim() : "";
      if (!account) {
        return c.json({ message: "Missing required Solana wallet 'account' public key" }, 400);
      }
      try {
        decodeSolanaPubkey(account);
      } catch (err) {
        return c.json(
          { message: err instanceof Error ? err.message : "Invalid Solana public key" },
          400,
        );
      }
      if (account === MEMO_PROGRAM_ID) {
        return c.json({ message: "account feePayer cannot equal Memo v2 program address" }, 400);
      }

      const dataObj =
        body.data && typeof body.data === "object" && !Array.isArray(body.data)
          ? (body.data as Record<string, unknown>)
          : {};
      const cleanVal = (v: unknown, ph: string) =>
        v !== undefined && v !== null && String(v).trim() !== "" && String(v).trim() !== ph
          ? v
          : undefined;

      const demo = isDemoParam(u.searchParams.get("demo") ?? dataObj.demo);
      const lpInput = parseAndValidateLpInput({
        pool:
          cleanVal(u.searchParams.get("pool"), "{pool}") ??
          cleanVal(u.searchParams.get("q"), "{pool}") ??
          cleanVal(dataObj.pool, "{pool}") ??
          "SOL/USDC",
        notionalUsd:
          cleanVal(u.searchParams.get("notionalUsd"), "{notionalUsd}") ??
          cleanVal(dataObj.notionalUsd, "{notionalUsd}"),
        rangePct:
          cleanVal(u.searchParams.get("rangePct"), "{rangePct}") ??
          cleanVal(dataObj.rangePct, "{rangePct}"),
        horizonDays:
          cleanVal(u.searchParams.get("horizonDays"), "{horizonDays}") ??
          cleanVal(dataObj.horizonDays, "{horizonDays}"),
        demo,
      });

      const built = await pickEngine(demo).buildUnsignedLpAuditTx({
        feePayer: account,
        lpInput,
      });

      return c.json({
        type: "transaction",
        transaction: built.transaction,
        message: `Unsigned Solana Memo v2 LP Audit proof ready for ${built.plan.pool.name} (${built.plan.pool.dexName}) [${built.plan.yieldAndRisk.verdict}, Active Fee APR ${built.plan.yieldAndRisk.expectedActiveFeeAprPct}%, SHA-256 ${built.plan.decisionDigest.slice(0, 16)}...]. (${ATTRIBUTION})`,
        lpAudit: {
          poolAddress: built.plan.pool.address,
          poolName: built.plan.pool.name,
          dexName: built.plan.pool.dexName,
          verdict: built.plan.yieldAndRisk.verdict,
          expectedActiveFeeAprPct: built.plan.yieldAndRisk.expectedActiveFeeAprPct,
          decisionDigest: built.plan.decisionDigest,
          memoUtf8: built.plan.attestation.instruction.dataUtf8,
          programId: MEMO_PROGRAM_ID,
          recentBlockhash: built.recentBlockhash,
          lastValidBlockHeight: built.lastValidBlockHeight,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const explicit = (err as { status?: number })?.status;
      return c.json({ message: msg }, classifyErrorStatus(msg, explicit));
    }
  });

  // x402 v2 Fail-Closed Solana USDC Gate Helper
  async function handlePremiumEndpoint(
    req: Request,
    description: string,
    parseFn: (merged: Record<string, unknown>) => unknown,
    execFn: (parsedInput: unknown) => Promise<Record<string, unknown>>,
  ): Promise<Response> {
    const reqUrl = new URL(req.url);
    const trustedResourceUrl = `${safeOrigin(req.url)}${reqUrl.pathname}${reqUrl.search}`;
    let reqSpec: PaymentRequirements;
    try {
      reqSpec = buildPaymentRequirements(opts.x402, trustedResourceUrl, description);
    } catch (err) {
      return withHeaders(
        Response.json(
          {
            error: `x402 paywall configuration invalid: ${err instanceof Error ? err.message : String(err)}`,
            attribution: ATTRIBUTION,
          },
          { status: 500 },
        ),
        CORS_HEADERS,
      );
    }

    // 1. Missing payment header -> immediate HTTP 402 + PAYMENT-REQUIRED
    if (extractRawPaymentHeader(req.headers) === null) {
      return withHeaders(build402Response(reqSpec), CORS_HEADERS);
    }

    // 2. Malformed Base64 / non-JSON / oversized payment header -> HTTP 402 before touching body or facilitator
    const parsedHdr = parsePaymentHeaderPayload(req.headers, Boolean(opts.x402.devMode));
    if (!parsedHdr.ok) {
      return withHeaders(
        build402Response(reqSpec, "invalid payment header", { verificationError: parsedHdr.error }),
        CORS_HEADERS,
      );
    }

    // 3. Parse & strictly validate user inputs BEFORE calling facilitator /verify
    let validatedInput: unknown;
    try {
      const u = new URL(req.url);
      const body = req.method === "POST" ? await readBoundedBodyObject(req) : {};
      validatedInput = parseFn({ ...queryRecord(u), ...body });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const explicit = (err as { status?: number })?.status;
      return withHeaders(
        Response.json(
          { error: msg, attribution: ATTRIBUTION },
          { status: explicit === 413 ? 413 : 400 },
        ),
        CORS_HEADERS,
      );
    }

    // 4. Fail-closed facilitator /verify
    const verified = await verifyX402Payment(req.headers, reqSpec, opts.x402);
    if (!verified.ok) {
      return withHeaders(
        build402Response(reqSpec, "payment verification failed", {
          verificationError: verified.error,
        }),
        CORS_HEADERS,
      );
    }

    // 5. Run quantitative engine; if execution errors, return error WITHOUT settling user payment
    let payload: Record<string, unknown>;
    try {
      payload = await execFn(validatedInput);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return withHeaders(
        Response.json({ error: msg, attribution: ATTRIBUTION }, { status: classifyErrorStatus(msg) }),
        CORS_HEADERS,
      );
    }

    // 6. Fail-closed facilitator /settle
    const settled = await verified.settle();
    if (!settled.ok) {
      return withHeaders(
        build402Response(reqSpec, "payment settlement failed", {
          settlementError: settled.error,
        }),
        CORS_HEADERS,
      );
    }

    // 7. Return HTTP 200 with Base64 PAYMENT-RESPONSE receipt header
    return withHeaders(
      Response.json({
        ...payload,
        tier: "x402-premium-solana-usdc",
        paymentSettlement: settled.receipt,
      }),
      {
        ...CORS_HEADERS,
        "PAYMENT-RESPONSE": settled.paymentResponseHeader,
      },
    );
  }

  // Paid x402 Endpoints (/premium/lp-plan & /premium/backtest)
  app.on(["GET", "POST"], "/premium/lp-plan", (c) =>
    handlePremiumEndpoint(
      c.req.raw,
      `Premium Solana LP Position Plan & Stress Matrix (${ATTRIBUTION})`,
      (m) => parseAndValidateLpInput(m),
      async (inp) => {
        const typed = inp as LpPlanInput;
        return (await pickEngine(typed.demo).planLpPosition(typed)) as unknown as Record<
          string,
          unknown
        >;
      },
    ),
  );

  app.on(["GET", "POST"], "/premium/backtest", (c) =>
    handlePremiumEndpoint(
      c.req.raw,
      `Premium Survivorship-Bias-Free Solana DEX Backtest Dossier (${ATTRIBUTION})`,
      (m) => parseAndValidateBacktestInput(m),
      async (inp) => {
        const typed = inp as BacktestInput;
        return (await pickEngine(typed.demo).backtestStrategy(typed)) as unknown as Record<
          string,
          unknown
        >;
      },
    ),
  );

  // Streamable HTTP MCP (/mcp)
  app.post("/mcp", async (c) => {
    const origin = safeOrigin(c.req.url);
    const res = await handleMcpHttpRequest(c.req.raw, {
      liveEngine: opts.liveEngine,
      demoEngine: opts.demoEngine,
      origin,
    });
    return withHeaders(res, CORS_HEADERS);
  });

  app.all("/mcp", () =>
    withHeaders(
      Response.json({ error: "Method not allowed; use POST /mcp for Streamable HTTP MCP" }, { status: 405 }),
      { ...CORS_HEADERS, Allow: "POST, OPTIONS" },
    ),
  );

  app.notFound((c) => c.json({ error: "not found", attribution: ATTRIBUTION }, 404));

  return app;
}
