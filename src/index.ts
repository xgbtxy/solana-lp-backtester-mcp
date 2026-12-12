import { createQuantApp } from "./app.js";
import { CoinGeckoSolanaClient } from "./core/coingecko.js";
import { QuantEngine } from "./core/engine.js";
import { createFixtureFetcher } from "./core/fixtures.js";
import { SolanaL1Client } from "./core/solana.js";

export interface WorkerEnv {
  COINGECKO_API_KEY?: string;
  COINGECKO_PLAN?: string;
  SOLANA_RPC_URL?: string;
  X402_PAY_TO?: string;
  X402_PRICE_USDC?: string;
  X402_FACILITATOR_URL?: string;
  X402_NETWORK?: string;
  X402_DEV_MODE?: string;
  PUBLIC_ORIGIN?: string;
  OFFLINE?: string;
}

let cachedDemoEngine: QuantEngine | null = null;
const cachedLiveEngines = new Map<string, QuantEngine>();

export function buildEnginesFromEnv(env: WorkerEnv = {}): {
  liveEngine: QuantEngine;
  demoEngine: QuantEngine;
} {
  if (!cachedDemoEngine) {
    const fixtureFetch = createFixtureFetcher();
    cachedDemoEngine = new QuantEngine({
      cg: new CoinGeckoSolanaClient({
        fetcher: fixtureFetch,
        cacheTtlMs: 0,
        edgeCache: false,
        dexEnrich: true,
        defaultDataSource: "offline-fixture",
      }),
      solana: new SolanaL1Client({
        fetcher: fixtureFetch,
        timeoutMs: 0,
      }),
    });
  }

  if (env.OFFLINE === "1") {
    return { liveEngine: cachedDemoEngine, demoEngine: cachedDemoEngine };
  }

  const keySig = JSON.stringify([
    env.COINGECKO_API_KEY ?? "",
    env.COINGECKO_PLAN ?? "pro",
    env.SOLANA_RPC_URL ?? "",
  ]);
  let liveEngine = cachedLiveEngines.get(keySig);
  if (!liveEngine) {
    liveEngine = new QuantEngine({
      cg: new CoinGeckoSolanaClient({
        apiKey: env.COINGECKO_API_KEY,
        plan: env.COINGECKO_PLAN?.toLowerCase() === "demo" ? "demo" : "pro",
        cacheTtlMs: 60_000,
        edgeCache: true,
        dexEnrich: true,
      }),
      solana: new SolanaL1Client({
        rpcUrl: env.SOLANA_RPC_URL,
      }),
    });
    if (cachedLiveEngines.size >= 6) {
      const first = cachedLiveEngines.keys().next().value;
      if (first !== undefined) cachedLiveEngines.delete(first);
    }
    cachedLiveEngines.set(keySig, liveEngine);
  }

  return { liveEngine, demoEngine: cachedDemoEngine };
}

export function handleWorkerFetch(request: Request, env: WorkerEnv = {}): Promise<Response> {
  const { liveEngine, demoEngine } = buildEnginesFromEnv(env);
  let isLocal = false;
  try {
    isLocal = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(new URL(request.url).hostname);
  } catch {
    isLocal = false;
  }

  const app = createQuantApp({
    liveEngine,
    demoEngine,
    publicOrigin: env.PUBLIC_ORIGIN,
    x402: {
      payTo: env.X402_PAY_TO,
      priceUsdc: env.X402_PRICE_USDC,
      facilitatorUrl: env.X402_FACILITATOR_URL,
      network: env.X402_NETWORK,
      devMode: isLocal && env.X402_DEV_MODE === "1",
    },
  });
  return Promise.resolve(app.fetch(request));
}

export default {
  fetch: (request: Request, env: WorkerEnv): Promise<Response> => handleWorkerFetch(request, env),
};
