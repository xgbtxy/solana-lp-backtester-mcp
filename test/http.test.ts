import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import serverManifest from "../server.json" with { type: "json" };
import { createQuantApp, DEFAULT_PUBLIC_ORIGIN, resolveTrustedOrigin } from "../src/app.js";
import { defaultDexFeeProfile, enrichSolanaDexFeeProfile } from "../src/core/dexEnrich.js";
import { CoinGeckoSolanaClient } from "../src/core/coingecko.js";
import { QuantEngine } from "../src/core/engine.js";
import { createFixtureFetcher, FIXTURE_POOLS } from "../src/core/fixtures.js";
import { SolanaL1Client } from "../src/core/solana.js";
import { inspectUnsignedLegacyTransaction, utf8ToBase64 } from "../src/core/solanaTx.js";
import {
  PayloadTooLargeError,
  readBodyTextBounded,
  validateSafeOutboundHttpsUrl,
} from "../src/core/streamRead.js";
import {
  ATTRIBUTION,
  MEMO_PROGRAM_ID,
  PLACEHOLDER_SOLANA_PAY_TO,
  SERVICE_NAME,
  SERVICE_VERSION,
  SOLANA_MAINNET,
  SOLANA_USDC_MINT,
} from "../src/core/types.js";
import { resolveValidatedNetwork, usdToAtomicUsdc } from "../src/core/x402.js";
import { handleWorkerFetch } from "../src/index.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
async function readJson<T = any>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

function buildTestHarness(facilitatorOpts?: {
  verifyOk?: boolean;
  verifyHttpStatus?: number;
  settleOk?: boolean;
  settleHttpStatus?: number;
}) {
  const calls: string[] = [];
  const fixtureFetch = createFixtureFetcher();
  const engine = new QuantEngine({
    cg: new CoinGeckoSolanaClient({
      fetcher: fixtureFetch,
      cacheTtlMs: 0,
      edgeCache: false,
      defaultDataSource: "offline-fixture",
    }),
    solana: new SolanaL1Client({ fetcher: fixtureFetch }),
  });

  const facilitatorFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input);
    calls.push(u);
    if (u.endsWith("/verify")) {
      const status = facilitatorOpts?.verifyHttpStatus ?? 200;
      const isValid = facilitatorOpts?.verifyOk ?? true;
      return new Response(
        JSON.stringify({
          isValid,
          payer: isValid ? PLACEHOLDER_SOLANA_PAY_TO : undefined,
          invalidReason: isValid ? undefined : "invalid_solana_usdc_signature",
        }),
        { status, headers: { "content-type": "application/json" } },
      );
    }
    if (u.endsWith("/settle")) {
      const status = facilitatorOpts?.settleHttpStatus ?? 200;
      const ok = facilitatorOpts?.settleOk ?? true;
      return new Response(
        JSON.stringify(
          ok
            ? {
                success: true,
                transaction: "5SolanaTxSettledSig1111111111111111111111111",
                network: SOLANA_MAINNET,
              }
            : {
                success: false,
                errorReason: "insufficient_usdc_ata_balance",
              },
        ),
        { status, headers: { "content-type": "application/json" } },
      );
    }
    return fixtureFetch(input, init);
  }) as typeof fetch;

  const app = createQuantApp({
    liveEngine: engine,
    demoEngine: engine,
    x402: {
      payTo: PLACEHOLDER_SOLANA_PAY_TO,
      priceUsdc: "0.02",
      facilitatorUrl: "https://facilitator.test",
      fetcher: facilitatorFetch,
    },
  });

  return { app, calls };
}

const VALID_PAYMENT_HDR = utf8ToBase64(
  JSON.stringify({
    x402Version: 2,
    scheme: "exact",
    network: SOLANA_MAINNET,
    payload: { transaction: "AQAB..." },
  }),
);

describe("Module C.2 — Hono HTTP Routes, Solana Blinks v2, Fail-Closed x402 & Streamable MCP", () => {
  it("29. keeps package.json, server.json, and SERVICE_VERSION synchronized (description <= 100c)", () => {
    expect(pkg.name).toBe(SERVICE_NAME);
    expect(pkg.version).toBe(SERVICE_VERSION);
    expect(serverManifest.name).toBe(`io.github.xgbtxy/${SERVICE_NAME}`);
    expect(serverManifest.version).toBe(SERVICE_VERSION);
    expect(serverManifest.description.length).toBeLessThanOrEqual(100);
  });

  it("30. converts USD decimal strings to exact 6-decimal atomic Solana USDC and rejects malformed/over-precision/mismatched-network configs", () => {
    expect(usdToAtomicUsdc("0.02")).toBe("20000");
    expect(usdToAtomicUsdc("$0.005")).toBe("5000");
    expect(usdToAtomicUsdc(0.05)).toBe("50000");
    expect(usdToAtomicUsdc("1.25")).toBe("1250000");

    expect(() => usdToAtomicUsdc("0")).toThrow();
    expect(() => usdToAtomicUsdc(1e-13)).toThrow(/bounds|minimum/i);
    expect(() => usdToAtomicUsdc("-0.01")).toThrow();
    expect(() => usdToAtomicUsdc("0.0000001")).toThrow(/precision|6 fractional/i);
    expect(() => usdToAtomicUsdc("5000")).toThrow(/bounds/i);
    expect(() => usdToAtomicUsdc("abc")).toThrow();

    expect(resolveValidatedNetwork(undefined)).toBe(SOLANA_MAINNET);
    expect(resolveValidatedNetwork(SOLANA_MAINNET)).toBe(SOLANA_MAINNET);
    expect(() => resolveValidatedNetwork("eip155:8453")).toThrow(/Unsupported x402 network/i);
  });

  it("31. serves GET /health and content-negotiated GET / (JSON vs dark Quant Terminal HTML with CoinGecko attribution)", async () => {
    const { app } = buildTestHarness();

    const health = await app.request("https://quant.test/health");
    expect(health.status).toBe(200);
    const hj = await readJson(health);
    expect(hj).toMatchObject({
      ok: true,
      name: SERVICE_NAME,
      attribution: ATTRIBUTION,
      network: SOLANA_MAINNET,
      asset: SOLANA_USDC_MINT,
      memoProgramId: MEMO_PROGRAM_ID,
      read_only: true,
    });

    const rootJson = await app.request("https://quant.test/", {
      headers: { accept: "application/json" },
    });
    expect(rootJson.status).toBe(200);
    expect(rootJson.headers.get("content-type")).toContain("application/json");

    const rootHtml = await app.request("https://quant.test/", {
      headers: { accept: "text/html,application/xhtml+xml" },
    });
    expect(rootHtml.status).toBe(200);
    expect(rootHtml.headers.get("content-type")).toContain("text/html");
    const html = await rootHtml.text();
    expect(html).toContain("Data powered by CoinGecko API");
    expect(html).toContain("Survivorship-Free Backtester");
  });

  it("32. serves /.well-known/x402, /openapi.json, /llms.txt, and /icon.svg discovery resources", async () => {
    const { app } = buildTestHarness();

    const wk = await app.request("https://quant.test/.well-known/x402");
    expect(wk.status).toBe(200);
    const wkj = await readJson(wk);
    expect(wkj.x402Version).toBe(2);
    expect(wkj.network).toBe(SOLANA_MAINNET);
    expect(wkj.asset).toBe(SOLANA_USDC_MINT);
    expect(wkj.resources).toEqual([
      "https://quant.test/premium/lp-plan",
      "https://quant.test/premium/backtest",
    ]);

    const oa = await app.request("https://quant.test/openapi.json");
    expect(oa.status).toBe(200);
    const oaj = await readJson(oa);
    expect(oaj.openapi).toBe("3.1.0");
    expect(oaj.paths["/premium/lp-plan"].get["x-payment-info"].price.amount).toBe("0.020000");

    const llms = await app.request("https://quant.test/llms.txt");
    expect(llms.status).toBe(200);
    expect(await llms.text()).toContain(ATTRIBUTION);

    const icon = await app.request("https://quant.test/icon.svg");
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toContain("image/svg+xml");
  });

  it("33. serves GET /api/pools with DEX filtering and rejects unknown DEX filter with 400", async () => {
    const { app } = buildTestHarness();
    const res = await app.request("https://quant.test/api/pools?dex=orca&demo=1");
    expect(res.status).toBe(200);
    const j = await readJson(res);
    expect(j.count).toBe(1);
    expect(j.pools[0].address).toBe(FIXTURE_POOLS.ORCA_SOL_USDC);

    const bad = await app.request("https://quant.test/api/pools?dex=uniswap");
    expect(bad.status).toBe(400);
  });

  it("34. executes GET & POST /api/lp-plan and validates pMin/pMax bounds strictly", async () => {
    const { app } = buildTestHarness();
    const getRes = await app.request(
      "https://quant.test/api/lp-plan?pool=orca-sol-usdc&notionalUsd=5000&rangePct=15&horizonDays=30&demo=1",
    );
    expect(getRes.status).toBe(200);
    const plan = await readJson(getRes);
    expect(plan.pool.address).toBe(FIXTURE_POOLS.ORCA_SOL_USDC);
    expect(plan.position.notionalUsd).toBe(5000);
    expect(plan.stressMatrix).toHaveLength(9);

    const postBad = await app.request("https://quant.test/api/lp-plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pool: "raydium-sol-usdc", pMin: 200, pMax: 150 }),
    });
    expect(postBad.status).toBe(400);

    const halfBound = await app.request("https://quant.test/api/lp-plan?pMin=100");
    expect(halfBound.status).toBe(400);
  });

  it("35. executes GET & POST /api/backtest and /api/compare with strict parameter checks", async () => {
    const { app } = buildTestHarness();
    const btRes = await app.request("https://quant.test/api/backtest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pool: "meteora-sol-usdc",
        strategy: "momentum_breakout",
        timeframe: "hour",
        limit: 48,
        initialCapitalUsd: 2000,
        demo: true,
      }),
    });
    expect(btRes.status).toBe(200);
    const bt = await readJson(btRes);
    expect(bt.pool.address).toBe(FIXTURE_POOLS.METEORA_SOL_USDC);
    expect(bt.strategy.timeframe).toBe("hour");

    const badStrat = await app.request("https://quant.test/api/backtest?strategy=martingale");
    expect(badStrat.status).toBe(400);

    const cmpRes = await app.request(
      "https://quant.test/api/compare?pools=raydium-sol-usdc,orca-sol-usdc,meteora-sol-usdc&demo=1",
    );
    expect(cmpRes.status).toBe(200);
    const cmp = await readJson(cmpRes);
    expect(cmp.count).toBe(3);
    expect(cmp.recommendedPool).not.toBeNull();
    expect(typeof cmp.entries[0].netYieldAtMinus20Pct).toBe("number");

    // Rejects comparison when two aliases resolve to the exact same pool address
    const dupAliasCmp = await app.request(
      "https://quant.test/api/compare?pools=sol/usdc,raydium-sol-usdc&demo=1",
    );
    expect(dupAliasCmp.status).toBe(400);
  });

  it("35b. preserves amm_v2 constant-product architecture for Meteora DAMM pools when native enrichment is unavailable", async () => {
    expect(defaultDexFeeProfile("meteora-damm").poolKind).toBe("amm_v2");
    const enriched = await enrichSolanaDexFeeProfile({
      poolAddress: "11111111111111111111111111111111",
      dexId: "meteora-damm",
      coingeckoFeePct: null,
      enabled: false,
    });
    expect(enriched.poolKind).toBe("amm_v2");
    expect(enriched.dexDisplayName).toBe("Meteora DAMM");
  });

  it("36. blocks SSRF URLs, path traversal, and oversized >64KB POST bodies", async () => {
    const { app } = buildTestHarness();
    const ssrf = await app.request("https://quant.test/api/lp-plan?pool=https://evil.example/p");
    expect(ssrf.status).toBe(400);
    const trav = await app.request("https://quant.test/api/lp-plan?pool=../../etc/passwd");
    expect(trav.status).toBe(400);

    const huge = await app.request("https://quant.test/api/lp-plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "a".repeat(70_000) }),
    });
    expect(huge.status).toBe(413);
  });

  it("37. serves Solana Actions / Blinks v2 (/actions.json + GET/POST /api/actions/lp-audit) with valid unsigned Memo v2 tx", async () => {
    const { app } = buildTestHarness();

    const manifest = await app.request("https://quant.test/actions.json");
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("X-Action-Version")).toBe("2.1.3");
    expect(manifest.headers.get("X-Blockchain-Ids")).toBe(SOLANA_MAINNET);

    const rootCard = await app.request("https://quant.test/api/actions/lp-audit");
    expect(rootCard.status).toBe(200);
    const rc = await readJson(rootCard);
    expect(rc.type).toBe("action");
    expect(rc.links.actions[0].parameters.length).toBe(3);

    const poolCard = await app.request(
      "https://quant.test/api/actions/lp-audit?pool=raydium-sol-usdc&demo=1",
    );
    expect(poolCard.status).toBe(200);
    const pc = await readJson(poolCard);
    expect(pc.title).toContain("LP Audit");

    const postTx = await app.request(
      "https://quant.test/api/actions/lp-audit?pool=raydium-sol-usdc&demo=1",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ account: PLACEHOLDER_SOLANA_PAY_TO }),
      },
    );
    expect(postTx.status).toBe(200);
    const txJson = await readJson(postTx);
    expect(txJson.type).toBe("transaction");
    const inspected = inspectUnsignedLegacyTransaction(txJson.transaction);
    expect(inspected.isUnsigned).toBe(true);
    expect(inspected.accountKeys).toEqual([PLACEHOLDER_SOLANA_PAY_TO, MEMO_PROGRAM_ID]);
    expect(inspected.instructions[0].dataUtf8).toContain("solana-lp-quant:v1:lp-plan:");
  });

  it("38. rejects invalid wallet account or Memo program ID feePayer on POST /api/actions/lp-audit", async () => {
    const { app } = buildTestHarness();
    const badKey = await app.request("https://quant.test/api/actions/lp-audit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: "invalid-key" }),
    });
    expect(badKey.status).toBe(400);

    const memoAsPayer = await app.request("https://quant.test/api/actions/lp-audit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: MEMO_PROGRAM_ID }),
    });
    expect(memoAsPayer.status).toBe(400);
  });

  it("39. enforces HTTP 402 + Base64 PAYMENT-REQUIRED on unpaid /premium/lp-plan and /premium/backtest", async () => {
    const { app, calls } = buildTestHarness();
    for (const path of ["/premium/lp-plan", "/premium/backtest"]) {
      const res = await app.request(`https://quant.test${path}`);
      expect(res.status).toBe(402);
      const prHeader = res.headers.get("PAYMENT-REQUIRED");
      expect(prHeader).toBeTruthy();
      const decoded = JSON.parse(atob(prHeader!));
      expect(decoded.x402Version).toBe(2);
      expect(decoded.accepts[0]).toMatchObject({
        scheme: "exact",
        network: SOLANA_MAINNET,
        amount: "20000",
        asset: SOLANA_USDC_MINT,
        payTo: PLACEHOLDER_SOLANA_PAY_TO,
      });
    }
    expect(calls).toHaveLength(0);
  });

  it("40. rejects malformed payment headers (402) and invalid params (400) BEFORE calling facilitator /verify", async () => {
    const { app, calls } = buildTestHarness();

    const malformed = await app.request("https://quant.test/premium/lp-plan", {
      headers: { "PAYMENT-SIGNATURE": "!!!not-base64!!!" },
    });
    expect(malformed.status).toBe(402);
    expect(calls).toHaveLength(0);

    const badParam = await app.request("https://quant.test/premium/lp-plan?notionalUsd=-50", {
      headers: { "PAYMENT-SIGNATURE": VALID_PAYMENT_HDR },
    });
    expect(badParam.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("41. fails closed (HTTP 402) when facilitator /verify rejects or returns HTTP 500", async () => {
    const hReject = buildTestHarness({ verifyOk: false });
    const r1 = await hReject.app.request("https://quant.test/premium/lp-plan?demo=1", {
      headers: { "PAYMENT-SIGNATURE": VALID_PAYMENT_HDR },
    });
    expect(r1.status).toBe(402);
    expect(await readJson(r1)).toMatchObject({
      verificationError: "invalid_solana_usdc_signature",
    });

    const h500 = buildTestHarness({ verifyHttpStatus: 502 });
    const r2 = await h500.app.request("https://quant.test/premium/backtest?demo=1", {
      headers: { "X-PAYMENT": VALID_PAYMENT_HDR },
    });
    expect(r2.status).toBe(402);
  });

  it("42. skips facilitator /settle when pool lookup returns 404, and fails closed (402) if /settle rejects", async () => {
    const hOk = buildTestHarness({ verifyOk: true, settleOk: true });
    const notFound = await hOk.app.request(
      "https://quant.test/premium/lp-plan?pool=nonexistent_pool_xyz",
      {
        headers: { "PAYMENT-SIGNATURE": VALID_PAYMENT_HDR },
      },
    );
    expect(notFound.status).toBe(404);
    expect(hOk.calls.some((u) => u.endsWith("/verify"))).toBe(true);
    expect(hOk.calls.some((u) => u.endsWith("/settle"))).toBe(false);

    const hSettleFail = buildTestHarness({ verifyOk: true, settleOk: false });
    const sFail = await hSettleFail.app.request("https://quant.test/premium/lp-plan?demo=1", {
      headers: { "PAYMENT-SIGNATURE": VALID_PAYMENT_HDR },
    });
    expect(sFail.status).toBe(402);
    expect(await readJson(sFail)).toMatchObject({
      settlementError: "insufficient_usdc_ata_balance",
    });
  });

  it("43. returns HTTP 200 with Base64 PAYMENT-RESPONSE header when /verify and /settle both succeed", async () => {
    const { app } = buildTestHarness({ verifyOk: true, settleOk: true });
    const res = await app.request(
      "https://quant.test/premium/backtest?pool=raydium-sol-usdc&strategy=sma_cross&demo=1",
      {
        headers: { "PAYMENT-SIGNATURE": VALID_PAYMENT_HDR },
      },
    );
    expect(res.status).toBe(200);
    const pr = res.headers.get("PAYMENT-RESPONSE");
    expect(pr).toBeTruthy();
    const receipt = JSON.parse(atob(pr!));
    expect(receipt.success).toBe(true);
    expect(receipt.transaction).toContain("5SolanaTxSettledSig");
    const body = await readJson(res);
    expect(body.tier).toBe("x402-premium-solana-usdc");
  });

  it("44. disables X402_DEV_MODE bypass on non-localhost production origins", async () => {
    const prodBlocked = await handleWorkerFetch(
      new Request("https://solana-lp-backtester-mcp.yan8925298.workers.dev/premium/lp-plan?demo=1", {
        headers: { "X-PAYMENT": "dev-paid" },
      }),
      { OFFLINE: "1", X402_DEV_MODE: "1", X402_PAY_TO: PLACEHOLDER_SOLANA_PAY_TO },
    );
    expect(prodBlocked.status).toBe(402);

    const localAllowed = await handleWorkerFetch(
      new Request("http://localhost:8787/premium/lp-plan?demo=1", {
        headers: { "X-PAYMENT": "dev-paid" },
      }),
      { OFFLINE: "1", X402_DEV_MODE: "1", X402_PAY_TO: PLACEHOLDER_SOLANA_PAY_TO },
    );
    expect(localAllowed.status).toBe(200);
  });

  it("45. falls back from CoinGecko Pro 429/401 to GeckoTerminal v2 seamlessly", async () => {
    const fixture = createFixtureFetcher();
    const seenHosts: string[] = [];
    const fallbackFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      seenHosts.push(u.hostname);
      if (u.hostname === "pro-api.coingecko.com") {
        return new Response(JSON.stringify({ status: { error_code: 429 } }), { status: 429 });
      }
      return fixture(input, init);
    }) as typeof fetch;

    const cg = new CoinGeckoSolanaClient({
      apiKey: "test-key",
      plan: "pro",
      fetcher: fallbackFetch,
      cacheTtlMs: 0,
      edgeCache: false,
    });
    const pool = await cg.resolvePool("raydium-sol-usdc");
    expect(seenHosts[0]).toBe("pro-api.coingecko.com");
    expect(seenHosts).toContain("api.geckoterminal.com");
    expect(pool.address).toBe(FIXTURE_POOLS.RAYDIUM_CLMM_SOL_USDC);
    expect(pool.dataSource).toBe("geckoterminal-v2");
  });

  it("46. serves Streamable HTTP MCP (initialize, tools/list, and tools/call for all 4 tools)", async () => {
    const { app } = buildTestHarness();
    const mcpPost = (payload: unknown, accept = "application/json") =>
      app.request("https://quant.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept },
        body: JSON.stringify(payload),
      });

    const initRes = await mcpPost({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "vitest", version: "1.0.0" },
      },
    });
    expect(initRes.status).toBe(200);
    const initJson = await readJson(initRes);
    expect(initJson.result.serverInfo.name).toBe(SERVICE_NAME);

    const listRes = await mcpPost(
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      "application/json, text/event-stream",
    );
    expect(listRes.status).toBe(200);
    const listJson = await readJson(listRes);
    const toolNames = listJson.result.tools.map((t: { name: string }) => t.name).sort();
    expect(toolNames).toEqual([
      "backtest_dex_strategy",
      "compare_solana_pools",
      "get_lp_audit_blink",
      "plan_solana_lp",
    ]);

    const c1 = await readJson(
      await mcpPost({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "plan_solana_lp", arguments: { pool: "raydium-sol-usdc", demo: true } },
      }),
    );
    expect(JSON.parse(c1.result.content[0].text).yieldAndRisk.verdict).toBe("SAFE");

    const c2 = await readJson(
      await mcpPost({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "backtest_dex_strategy",
          arguments: { pool: "deadmeme", strategy: "rsi_reversion", demo: true },
        },
      }),
    );
    expect(JSON.parse(c2.result.content[0].text).mortality.classification).toBe("ZOMBIE_OR_RUGGED");

    const c3 = await readJson(
      await mcpPost({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "compare_solana_pools", arguments: { demo: true } },
      }),
    );
    expect(JSON.parse(c3.result.content[0].text).count).toBe(3);

    const c4 = await readJson(
      await mcpPost({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "get_lp_audit_blink",
          arguments: { pool: "orca-sol-usdc", feePayer: PLACEHOLDER_SOLANA_PAY_TO, demo: true },
        },
      }),
    );
    expect(JSON.parse(c4.result.content[0].text).unsignedTransactionBase64).toBeTruthy();
  });

  it("47. enforces 405 on GET /mcp, 400 -32700 on malformed MCP JSON, and 404 on unknown routes", async () => {
    const { app } = buildTestHarness();
    const getMcp = await app.request("https://quant.test/mcp");
    expect(getMcp.status).toBe(405);

    const badJson = await app.request("https://quant.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{broken",
    });
    expect(badJson.status).toBe(400);
    expect((await readJson(badJson)).error.code).toBe(-32700);

    const nf = await app.request("https://quant.test/unknown-route");
    expect(nf.status).toBe(404);
  });

  it("48. prevents Host-header origin injection in Blinks action cards and x402 manifests", async () => {
    expect(resolveTrustedOrigin("https://evil.phishing.example/api/actions/lp-audit")).toBe(
      DEFAULT_PUBLIC_ORIGIN,
    );
    expect(resolveTrustedOrigin("http://localhost:8787/api/actions/lp-audit")).toBe(
      "http://localhost:8787",
    );

    const { app } = buildTestHarness();
    const spoofed = await app.request("https://evil.phishing.example/api/actions/lp-audit");
    expect(spoofed.status).toBe(200);
    const card = await readJson(spoofed);
    expect(card.icon).toBe(`${DEFAULT_PUBLIC_ORIGIN}/icon.svg`);
    expect(card.links.actions[0].href.startsWith(DEFAULT_PUBLIC_ORIGIN)).toBe(true);
  });

  it("49. aborts chunked streams exceeding maxBytes even when Content-Length header is omitted", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(600).fill(65));
        controller.enqueue(new Uint8Array(600).fill(66));
        controller.close();
      },
    });
    const fakeRes = new Response(stream);
    await expect(readBodyTextBounded(fakeRes, 1000)).rejects.toBeInstanceOf(PayloadTooLargeError);
  });

  it("50. blocks non-HTTPS, credentialed, non-443, and private/localhost SSRF URLs in SOLANA_RPC_URL and X402_FACILITATOR_URL", async () => {
    expect(validateSafeOutboundHttpsUrl("https://x402.org/facilitator/", "FACILITATOR")).toBe(
      "https://x402.org/facilitator",
    );
    expect(() => validateSafeOutboundHttpsUrl("http://x402.org/facilitator", "FACILITATOR")).toThrow(/https/i);
    expect(() => validateSafeOutboundHttpsUrl("https://user:pass@x402.org", "FACILITATOR")).toThrow(/credentials/i);
    expect(() => validateSafeOutboundHttpsUrl("https://x402.org:8443/f", "FACILITATOR")).toThrow(/443/i);
    expect(() => validateSafeOutboundHttpsUrl("https://127.0.0.1/rpc", "RPC")).toThrow(/IP literals|local/i);
    expect(() => validateSafeOutboundHttpsUrl("https://[::ffff:127.0.0.1]/rpc", "RPC")).toThrow(/IP literals|local/i);
    expect(() => validateSafeOutboundHttpsUrl("https://0x7f000001/rpc", "RPC")).toThrow(/IP literals|local/i);
    expect(() => validateSafeOutboundHttpsUrl("https://169.254.169.254/latest", "RPC")).toThrow(/IP literals|local/i);
    expect(() => validateSafeOutboundHttpsUrl("https://metadata.internal/rpc", "RPC")).toThrow(/internal|local/i);
    expect(() => new SolanaL1Client({ rpcUrl: "http://10.0.0.5:8899" })).toThrow();

    // Fail-closed 500 on /premium/lp-plan when X402_PAY_TO is omitted instead of settling to a placeholder
    const missingPayToRes = await handleWorkerFetch(
      new Request("https://solana-lp-backtester-mcp.yan8925298.workers.dev/premium/lp-plan?demo=1"),
      { OFFLINE: "1", X402_PAY_TO: "" },
    );
    expect(missingPayToRes.status).toBe(500);
  });

  it("51. reads Edge Cache responses via bounded JSON reader and rejects oversized (>2 MiB) cached payloads", async () => {
    const fixtureFetch = createFixtureFetcher();
    const g = globalThis as unknown as { caches?: unknown };
    const prevCaches = g.caches;
    let fetcherCalled = false;
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(512 * 1024).fill(32);
        for (let i = 0; i < 5; i++) controller.enqueue(chunk); // 2.5 MiB > MAX_JSON_BYTES (2 MiB)
        controller.close();
      },
    });
    g.caches = {
      default: {
        match: async () => new Response(oversizedStream, { status: 200 }),
        put: async () => {},
      },
    };
    try {
      const client = new CoinGeckoSolanaClient({
        fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
          fetcherCalled = true;
          return fixtureFetch(input, init);
        }) as typeof fetch,
        cacheTtlMs: 60_000,
        edgeCache: true,
        dexEnrich: false,
      });
      const pool = await client.resolvePool("raydium-sol-usdc");
      expect(fetcherCalled).toBe(true);
      expect(pool?.address).toBe(FIXTURE_POOLS.RAYDIUM_CLMM_SOL_USDC);
    } finally {
      if (prevCaches === undefined) {
        delete g.caches;
      } else {
        g.caches = prevCaches;
      }
    }
  });

  it("52. falls back to DexScreener Solana API, Raydium v3, and spot OHLCV when both CoinGecko and GeckoTerminal return HTTP 429", async () => {
    const fixture = createFixtureFetcher();
    const seenHosts: string[] = [];

    const makeCbCandles = () =>
      Array.from({ length: 30 }, (_, i) => {
        const ts = 1794528000 + i * 86400;
        const close = 58 + Math.sin(i * 0.4) * 3;
        return [ts, close * 0.98, close * 1.02, close * 0.99, close, 120000];
      });

    const dsPairPayload = {
      schemaVersion: "1.0.0",
      pairs: [
        {
          chainId: "solana",
          dexId: "raydium",
          pairAddress: FIXTURE_POOLS.RAYDIUM_CLMM_SOL_USDC,
          labels: ["CLMM"],
          baseToken: {
            address: "So11111111111111111111111111111111111111112",
            name: "Wrapped SOL",
            symbol: "SOL",
          },
          quoteToken: {
            address: SOLANA_USDC_MINT,
            name: "USD Coin",
            symbol: "USDC",
          },
          priceNative: "58.25",
          priceUsd: "58.25",
          txns: { h24: { buys: 22000, sells: 20000 } },
          volume: { h24: 10_500_000, h6: 2_500_000, h1: 420_000 },
          priceChange: { h1: 0.4, h24: -0.5 },
          liquidity: { usd: 4_800_000 },
          pairCreatedAt: 1723699295000,
        },
      ],
    };

    // Case A: CoinGecko + GeckoTerminal 429 -> DexScreener + Coinbase Exchange fallback
    const dsFallbackFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      seenHosts.push(u.hostname);
      if (u.hostname === "api.coingecko.com" || u.hostname === "api.geckoterminal.com") {
        return new Response(JSON.stringify({ error: "rate limited" }), { status: 429 });
      }
      if (u.hostname === "api.dexscreener.com") {
        return Response.json(dsPairPayload);
      }
      if (u.hostname === "api.exchange.coinbase.com") {
        return Response.json(makeCbCandles());
      }
      return fixture(input, init);
    }) as typeof fetch;

    const engineA = new QuantEngine({
      cg: new CoinGeckoSolanaClient({
        fetcher: dsFallbackFetch,
        cacheTtlMs: 0,
        edgeCache: false,
      }),
      solana: new SolanaL1Client({ fetcher: fixture }),
    });

    const plan = await engineA.planLpPosition({ query: "SOL/USDC" });
    expect(plan.attribution).toBe(ATTRIBUTION);
    expect(plan.pool.address).toBe(FIXTURE_POOLS.RAYDIUM_CLMM_SOL_USDC);
    expect(plan.pool.dataSource).toBe("dexscreener-solana");
    expect(plan.stressMatrix).toHaveLength(9);
    expect(seenHosts).toContain("api.geckoterminal.com");
    expect(seenHosts).toContain("api.dexscreener.com");
    expect(seenHosts).toContain("api.exchange.coinbase.com");

    const topPools = await engineA.cg.topSolanaPools({ dexFilter: "raydium", limit: 5 });
    expect(topPools.dataSource).toBe("dexscreener-solana");
    expect(topPools.pools[0].address).toBe(FIXTURE_POOLS.RAYDIUM_CLMM_SOL_USDC);

    const searched = await engineA.cg.searchPools("SOL/USDC");
    expect(searched.length).toBeGreaterThan(0);
    expect(searched[0].dataSource).toBe("dexscreener-solana");

    // Case B: CoinGecko + GeckoTerminal + DexScreener all 429 -> Raydium v3 + Kraken fallback
    const rayFallbackFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      if (
        u.hostname === "api.coingecko.com" ||
        u.hostname === "api.geckoterminal.com" ||
        u.hostname === "api.dexscreener.com" ||
        u.hostname === "api.exchange.coinbase.com"
      ) {
        return new Response(JSON.stringify({ error: "rate limited" }), { status: 429 });
      }
      if (u.hostname === "api.kraken.com") {
        return Response.json({
          error: [],
          result: {
            SOLUSD: makeCbCandles().map(([ts, l, h, o, c]) => [
              ts,
              String(o),
              String(h),
              String(l),
              String(c),
              String(c),
              "1500",
              100,
            ]),
          },
        });
      }
      if (u.hostname === "api-v3.raydium.io" && u.pathname.includes("/pools/info/ids")) {
        return Response.json({
          success: true,
          data: [
            {
              id: FIXTURE_POOLS.RAYDIUM_CLMM_SOL_USDC,
              type: "Concentrated",
              mintA: { address: "So11111111111111111111111111111111111111112", symbol: "WSOL", name: "Wrapped SOL" },
              mintB: { address: SOLANA_USDC_MINT, symbol: "USDC", name: "USD Coin" },
              price: 58.1,
              mintAmountA: 50000,
              mintAmountB: 1800000,
              feeRate: 0.0004,
              tvl: 4_705_000,
              day: { volume: 11_200_000 },
            },
          ],
        });
      }
      return fixture(input, init);
    }) as typeof fetch;

    const cgB = new CoinGeckoSolanaClient({
      fetcher: rayFallbackFetch,
      cacheTtlMs: 0,
      edgeCache: false,
    });
    const rayPool = await cgB.getPoolByAddress(FIXTURE_POOLS.RAYDIUM_CLMM_SOL_USDC);
    expect(rayPool?.dataSource).toBe("raydium-v3");
    expect(rayPool?.feeTierSource).toBe("raydium-v3");
    const krOhlcv = await cgB.fetchPoolOhlcv(FIXTURE_POOLS.RAYDIUM_CLMM_SOL_USDC, "day", 30);
    expect(krOhlcv.dataSource).toBe("kraken-spot");
    expect(krOhlcv.candles.length).toBeGreaterThanOrEqual(10);
  });
});
