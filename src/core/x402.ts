import {
  ATTRIBUTION,
  SOLANA_MAINNET,
  SOLANA_USDC_MINT,
} from "./types.js";
import { isValidSolanaPubkey, utf8ToBase64 } from "./solanaTx.js";
import { readBodyTextBounded, validateSafeOutboundHttpsUrl } from "./streamRead.js";

export const DEFAULT_PRICE_USDC = "0.02";
const MAX_FACILITATOR_RESPONSE_BYTES = 262_144; // 256 KiB
const MAX_PRICE_ATOMIC_USDC = 1_000_000_000n; // $1,000.00 hard policy ceiling per request
const MAX_PAYMENT_HEADER_LEN = 16_384;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DEFAULT_FACILITATOR_TIMEOUT_MS = 8_000;

export interface X402Config {
  payTo?: string;
  priceUsdc?: string | number;
  facilitatorUrl?: string;
  network?: string;
  devMode?: boolean;
  timeoutMs?: number;
  fetcher?: typeof fetch;
}

export interface PaymentRequirements {
  scheme: "exact";
  network: string;
  amount: string; // atomic USDC units (6 decimals)
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  resource: string;
  description: string;
  extra: { name: string; decimals: number; version: string };
}

/**
 * Validates that the configured CAIP-2 network matches Solana Mainnet so the advertised
 * Solana Mainnet USDC mint (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`) is never paired
 * with a mismatched chain identifier.
 */
export function resolveValidatedNetwork(network?: string): string {
  const trimmed = (network ?? "").trim();
  if (!trimmed) return SOLANA_MAINNET;
  if (trimmed !== SOLANA_MAINNET) {
    throw new Error(
      `Unsupported x402 network "${trimmed}": must be ${SOLANA_MAINNET} for Mainnet USDC`,
    );
  }
  return SOLANA_MAINNET;
}

/**
 * Strictly converts a USD decimal price ("0.02" or 0.02) into 6-decimal atomic USDC units ("20000").
 * Rejects malformed, non-positive, >6-decimal precision, or out-of-policy (>$1,000) values instead
 * of silently truncating or coercing.
 */
export function usdToAtomicUsdc(price: string | number | undefined): string {
  if (price === undefined || price === null || (typeof price === "string" && price.trim() === "")) {
    return "20000";
  }

  let normalized: string;
  if (typeof price === "number") {
    if (!Number.isFinite(price) || price <= 0 || price > 1000) {
      throw new Error(`Invalid x402 priceUsdc number: ${price} (must be > 0 and <= 1000)`);
    }
    const scaled = price * 1_000_000;
    if (Math.abs(scaled - Math.round(scaled)) > 1e-6) {
      throw new Error(`x402 priceUsdc exceeds 6-decimal USDC precision: ${price}`);
    }
    const atomicNum = BigInt(Math.round(scaled));
    if (atomicNum < 1n || atomicNum > MAX_PRICE_ATOMIC_USDC) {
      throw new Error(`x402 priceUsdc out of policy bounds: ${price} USD (minimum 0.000001)`);
    }
    return atomicNum.toString();
  }

  normalized = String(price).trim().replace(/^\$/, "");
  if (normalized.length === 0 || normalized.length > 14 || !/^\d+(\.\d{1,6})?$/.test(normalized)) {
    throw new Error(
      `Invalid x402 priceUsdc "${String(price)}": must be a positive decimal with at most 6 fractional digits`,
    );
  }

  const [whole, frac = ""] = normalized.split(".");
  const atomic = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
  if (atomic <= 0n || atomic > MAX_PRICE_ATOMIC_USDC) {
    throw new Error(
      `x402 priceUsdc out of policy bounds: ${normalized} USD (allowed 0.000001..1000.00)`,
    );
  }
  return atomic.toString();
}

export function normalizePriceDisplay(price: string | number | undefined): string {
  const atomic = BigInt(usdToAtomicUsdc(price));
  const whole = atomic / 1_000_000n;
  const rem = (atomic % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  if (!rem) return `${whole}.00`;
  return `${whole}.${rem.length === 1 ? rem + "0" : rem}`;
}

/**
 * Returns a validated 32-byte Base58 Solana recipient address or null if unconfigured/invalid
 * (for informational discovery surfaces). Never falls back to a hardcoded placeholder address.
 */
export function resolveOptionalPayTo(payTo?: string): string | null {
  const trimmed = (payTo ?? "").trim();
  return isValidSolanaPubkey(trimmed) ? trimmed : null;
}

/**
 * Fail-closed recipient validator for paid x402 endpoints: throws if X402_PAY_TO is missing
 * or invalid so payments can never be advertised or settled to a placeholder address.
 */
export function requireConfiguredPayTo(payTo?: string): string {
  const valid = resolveOptionalPayTo(payTo);
  if (!valid) {
    throw new Error("X402_PAY_TO recipient Solana public key is not configured or invalid");
  }
  return valid;
}

export function buildPaymentRequirements(
  cfg: X402Config,
  resourceUrl: string,
  description: string,
): PaymentRequirements {
  return {
    scheme: "exact",
    network: resolveValidatedNetwork(cfg.network),
    amount: usdToAtomicUsdc(cfg.priceUsdc),
    asset: SOLANA_USDC_MINT,
    payTo: requireConfiguredPayTo(cfg.payTo),
    maxTimeoutSeconds: 60,
    resource: resourceUrl,
    description,
    extra: { name: "USD Coin", decimals: 6, version: "2" },
  };
}

export function build402Response(
  req: PaymentRequirements,
  errorMessage = "payment required",
  extraFields: Record<string, unknown> = {},
): Response {
  const canonicalPayload = {
    x402Version: 2,
    error: errorMessage,
    attribution: ATTRIBUTION,
    resource: {
      url: req.resource,
      description: req.description,
      mimeType: "application/json",
    },
    accepts: [req],
    ...extraFields,
  };
  const headerPayload = {
    x402Version: 2,
    error: errorMessage,
    resource: canonicalPayload.resource,
    accepts: [req],
  };
  return new Response(JSON.stringify(canonicalPayload), {
    status: 402,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "PAYMENT-REQUIRED": utf8ToBase64(JSON.stringify(headerPayload)),
    },
  });
}

export function extractRawPaymentHeader(headers: Headers): string | null {
  const val = headers.get("PAYMENT-SIGNATURE") ?? headers.get("X-PAYMENT");
  return val !== null ? val : null;
}

export function parsePaymentHeaderPayload(
  headers: Headers,
  devMode = false,
): { ok: true; rawHeader: string; decodedPayload: unknown } | { ok: false; error: string } {
  const raw = extractRawPaymentHeader(headers);
  if (raw === null || !raw.trim()) {
    return { ok: false, error: "missing payment header" };
  }
  const clean = raw.trim();
  if (clean.length > MAX_PAYMENT_HEADER_LEN) {
    return { ok: false, error: "payment header exceeds 16KB limit" };
  }
  if (CTRL_CHAR_RE.test(clean)) {
    return { ok: false, error: "payment header contains invalid control characters" };
  }
  if (devMode && clean === "dev-paid") {
    return { ok: true, rawHeader: clean, decodedPayload: { devPaid: true } };
  }
  try {
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const jsonStr = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed: unknown = JSON.parse(jsonStr);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "decoded payment header must be a JSON object" };
    }
    return { ok: true, rawHeader: clean, decodedPayload: parsed };
  } catch {
    return { ok: false, error: "malformed Base64 JSON payment header" };
  }
}

export type SettleOutcome =
  | { ok: true; receipt: Record<string, unknown>; paymentResponseHeader: string }
  | { ok: false; error: string };

export type VerifyOutcome =
  | { ok: true; payer?: string; settle: () => Promise<SettleOutcome> }
  | { ok: false; error: string };

async function callFacilitator(
  url: string,
  body: string,
  cfg: X402Config,
): Promise<Response> {
  const f = cfg.fetcher ?? ((i: RequestInfo | URL, n?: RequestInit) => fetch(i, n));
  const timeoutMs = cfg.timeoutMs ?? (cfg.fetcher ? 0 : DEFAULT_FACILITATOR_TIMEOUT_MS);
  if (!timeoutMs) {
    return f(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      redirect: "error",
    });
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await f(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      redirect: "error",
      signal: ctl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function parseBoundedFacilitatorJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readBodyTextBounded(res, MAX_FACILITATOR_RESPONSE_BYTES);
    const j: unknown = JSON.parse(raw);
    if (j && typeof j === "object" && !Array.isArray(j)) {
      return j as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Fail-closed x402 v2 payment verification against facilitator /verify, returning a deferred
 * /settle closure so downstream analytics failures never charge the user.
 */
export async function verifyX402Payment(
  headers: Headers,
  req: PaymentRequirements,
  cfg: X402Config,
): Promise<VerifyOutcome> {
  const parsed = parsePaymentHeaderPayload(headers, Boolean(cfg.devMode));
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }

  if (cfg.devMode && parsed.rawHeader === "dev-paid") {
    return {
      ok: true,
      payer: "localhost-dev",
      settle: async () => {
        const receipt = {
          success: true,
          transaction: "dev-mode-settled",
          network: req.network,
          payer: "localhost-dev",
        };
        return {
          ok: true,
          receipt,
          paymentResponseHeader: utf8ToBase64(JSON.stringify(receipt)),
        };
      },
    };
  }

  let facilitatorBase: string;
  try {
    facilitatorBase = validateSafeOutboundHttpsUrl(
      cfg.facilitatorUrl || "https://x402.org/facilitator",
      "X402_FACILITATOR_URL",
    );
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "invalid facilitator URL",
    };
  }

  const wireBody = JSON.stringify({
    x402Version: 2,
    paymentPayload: parsed.decodedPayload,
    paymentHeader: parsed.rawHeader,
    paymentRequirements: req,
  });

  try {
    const res = await callFacilitator(`${facilitatorBase}/verify`, wireBody, cfg);
    const data = await parseBoundedFacilitatorJson(res);

    if (!res.ok) {
      const reason =
        data && typeof (data.invalidReason ?? data.errorReason ?? data.error) === "string"
          ? `: ${String(data.invalidReason ?? data.errorReason ?? data.error)}`
          : "";
      return { ok: false, error: `facilitator /verify HTTP ${res.status}${reason}` };
    }

    if (data?.isValid !== true) {
      const reason =
        data && typeof (data.invalidReason ?? data.errorReason ?? data.error) === "string"
          ? String(data.invalidReason ?? data.errorReason ?? data.error)
          : "payment rejected by facilitator";
      return { ok: false, error: reason };
    }

    return {
      ok: true,
      payer: typeof data.payer === "string" ? data.payer : undefined,
      settle: async (): Promise<SettleOutcome> => {
        try {
          const sRes = await callFacilitator(`${facilitatorBase}/settle`, wireBody, cfg);
          const sData = await parseBoundedFacilitatorJson(sRes);

          if (!sRes.ok) {
            const reason =
              sData && typeof (sData.errorReason ?? sData.error) === "string"
                ? `: ${String(sData.errorReason ?? sData.error)}`
                : "";
            return { ok: false, error: `facilitator /settle HTTP ${sRes.status}${reason}` };
          }

          const errField =
            sData && typeof (sData.errorReason ?? sData.error) === "string"
              ? String(sData.errorReason ?? sData.error).trim()
              : "";
          const settledOk =
            Boolean(sData) &&
            !errField &&
            sData!.success !== false &&
            sData!.settled !== false &&
            (sData!.success === true || sData!.settled === true);

          if (!settledOk || !sData) {
            return {
              ok: false,
              error: errField || "facilitator did not confirm on-chain settlement",
            };
          }

          const receipt: Record<string, unknown> = {
            ...sData,
            success: true,
            network:
              typeof sData.network === "string" && sData.network.trim()
                ? sData.network.trim()
                : req.network,
          };
          return {
            ok: true,
            receipt,
            paymentResponseHeader: utf8ToBase64(JSON.stringify(receipt)),
          };
        } catch (err) {
          return {
            ok: false,
            error: `facilitator /settle unreachable: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: `facilitator /verify unreachable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
