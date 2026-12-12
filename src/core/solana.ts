import {
  KNOWN_DEX_PROGRAMS,
  type SolanaL1PoolVerification,
} from "./types.js";
import { base64ToBytes, decodeSolanaPubkey, isValidSolanaPubkey } from "./solanaTx.js";
import { readBodyTextBounded, validateSafeOutboundHttpsUrl } from "./streamRead.js";

const MAX_RPC_RESPONSE_BYTES = 1_048_576; // 1 MiB
export const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const SPL_TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

export const DEFAULT_SOLANA_RPC_URLS = [
  "https://solana-rpc.publicnode.com",
  "https://api.mainnet-beta.solana.com",
] as const;

export function redactRpcEndpoint(endpoint: string): string {
  try {
    const u = new URL(endpoint);
    return `${u.protocol}//${u.host}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return "custom-solana-rpc";
  }
}

function normalizeEndpoints(customUrl?: string): string[] {
  const list: string[] = [];
  if (customUrl && customUrl.trim()) {
    list.push(validateSafeOutboundHttpsUrl(customUrl, "SOLANA_RPC_URL"));
  }
  for (const d of DEFAULT_SOLANA_RPC_URLS) {
    if (!list.includes(d)) list.push(d);
  }
  return list;
}

function extractAccountBytes(dataField: unknown): Uint8Array | null {
  if (Array.isArray(dataField) && typeof dataField[0] === "string") {
    try {
      return base64ToBytes(dataField[0]);
    } catch {
      return null;
    }
  }
  if (typeof dataField === "string") {
    try {
      return base64ToBytes(dataField);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Verifies binary SPL Token (82B) or Token-2022 (>=82B, AccountType::Mint = 1 at byte 165 when extended)
 * Mint layout with Mint.is_initialized === 1 at byte offset 45, preventing 165B SPL Token Vault accounts
 * from impersonating Mint accounts.
 */
export function isInitializedSplMintAccount(
  owner: string | null,
  data: Uint8Array | null,
): boolean {
  if (!owner || !data || data.byteLength < 82) return false;
  if (data[45] !== 1) return false;
  if (owner === SPL_TOKEN_PROGRAM) {
    return data.byteLength === 82;
  }
  if (owner === SPL_TOKEN_2022_PROGRAM) {
    if (data.byteLength === 82) return true;
    return data.byteLength > 165 && data[165] === 1;
  }
  return false;
}

/**
 * Checks whether `haystack` contains the exact 32-byte pubkey `needle32`, verifying that an on-chain
 * DEX pool state account binary buffer actually references the supplied base and quote mint pubkeys.
 */
export function containsPubkeyBytes(haystack: Uint8Array, needle32: Uint8Array): boolean {
  if (needle32.byteLength !== 32 || haystack.byteLength < 32) return false;
  const limit = haystack.byteLength - 32;
  outer: for (let i = 0; i <= limit; i++) {
    if (haystack[i] !== needle32[0]) continue;
    for (let j = 1; j < 32; j++) {
      if (haystack[i + j] !== needle32[j]) continue outer;
    }
    return true;
  }
  return false;
}

export class SolanaL1Client {
  private readonly endpoints: string[];
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts?: {
    rpcUrl?: string;
    fetcher?: typeof fetch;
    timeoutMs?: number;
  }) {
    this.endpoints = normalizeEndpoints(opts?.rpcUrl);
    this.fetcher = opts?.fetcher ?? ((i, n) => fetch(i, n));
    this.timeoutMs = opts?.timeoutMs ?? (opts?.fetcher ? 0 : 5000);
  }

  private async rpcCall<T>(
    endpoint: string,
    method: string,
    params: unknown[],
  ): Promise<T> {
    const ctl = this.timeoutMs > 0 ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), this.timeoutMs) : null;
    try {
      const res = await this.fetcher(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        redirect: "error",
        ...(ctl ? { signal: ctl.signal } : {}),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`RPC HTTP ${res.status}`);
      }
      const rawText = await readBodyTextBounded(res, MAX_RPC_RESPONSE_BYTES);
      const parsed = JSON.parse(rawText) as {
        result?: T;
        error?: { message?: string };
      };
      if (parsed.error) {
        throw new Error(parsed.error.message ?? "RPC error");
      }
      return parsed.result as T;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async callWithFailover<T>(
    method: string,
    params: unknown[],
  ): Promise<{ result: T; endpoint: string }> {
    let lastErr: unknown;
    for (const ep of this.endpoints) {
      try {
        const result = await this.rpcCall<T>(ep, method, params);
        return { result, endpoint: redactRpcEndpoint(ep) };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? "All Solana RPCs failed"));
  }

  async verifyPoolAndMints(params: {
    poolAddress: string;
    baseMint: string;
    quoteMint: string;
  }): Promise<SolanaL1PoolVerification> {
    const { poolAddress, baseMint, quoteMint } = params;
    const validPool = isValidSolanaPubkey(poolAddress);
    const validBase = isValidSolanaPubkey(baseMint);
    const validQuote = isValidSolanaPubkey(quoteMint);

    if (!validPool) {
      return {
        checked: true,
        verified: false,
        rpcEndpoint: null,
        slot: null,
        poolExists: false,
        poolOwnerProgram: null,
        poolOwnerLabel: null,
        poolExecutable: false,
        baseMintExists: false,
        quoteMintExists: false,
        error: "Pool address is not a valid 32-byte Base58 Solana public key",
      };
    }

    const keys = [
      poolAddress,
      ...(validBase ? [baseMint] : []),
      ...(validQuote ? [quoteMint] : []),
    ];

    try {
      const { result, endpoint } = await this.callWithFailover<{
        context?: { slot?: number };
        value?: Array<{
          lamports?: number;
          owner?: string;
          executable?: boolean;
          data?: unknown;
        } | null>;
      }>("getMultipleAccounts", [keys, { commitment: "confirmed", encoding: "base64" }]);

      const slot = typeof result?.context?.slot === "number" ? result.context.slot : null;
      const accounts = Array.isArray(result?.value) ? result.value : [];
      const poolAcc = accounts[0] ?? null;
      const baseAcc = validBase ? (accounts[1] ?? null) : null;
      const quoteAcc = validQuote ? (accounts[validBase ? 2 : 1] ?? null) : null;

      const poolExists = Boolean(poolAcc && (poolAcc.lamports ?? 0) > 0);
      const owner = typeof poolAcc?.owner === "string" ? poolAcc.owner : null;
      const ownerLabel = owner ? (KNOWN_DEX_PROGRAMS[owner] ?? null) : null;
      const poolBytes = extractAccountBytes(poolAcc?.data);

      const baseMintValid =
        validBase &&
        Boolean(baseAcc && (baseAcc.lamports ?? 0) > 0) &&
        isInitializedSplMintAccount(
          typeof baseAcc?.owner === "string" ? baseAcc.owner : null,
          extractAccountBytes(baseAcc?.data),
        );
      const quoteMintValid =
        validQuote &&
        Boolean(quoteAcc && (quoteAcc.lamports ?? 0) > 0) &&
        isInitializedSplMintAccount(
          typeof quoteAcc?.owner === "string" ? quoteAcc.owner : null,
          extractAccountBytes(quoteAcc?.data),
        );

      const poolReferencesMints =
        Boolean(poolBytes && poolBytes.byteLength >= 64) &&
        validBase &&
        validQuote &&
        containsPubkeyBytes(poolBytes!, decodeSolanaPubkey(baseMint)) &&
        containsPubkeyBytes(poolBytes!, decodeSolanaPubkey(quoteMint));

      const verified = Boolean(
        poolExists &&
          ownerLabel !== null &&
          !poolAcc?.executable &&
          baseMintValid &&
          quoteMintValid &&
          poolReferencesMints,
      );

      let verifyError: string | undefined;
      if (!verified && poolExists) {
        if (ownerLabel === null) {
          verifyError = `Pool account owner (${owner ?? "unknown"}) is not in recognized DEX program registry`;
        } else if (!baseMintValid || !quoteMintValid) {
          verifyError = "Base or quote account failed initialized SPL Mint binary layout check";
        } else if (!poolReferencesMints) {
          verifyError = "Pool account state data does not reference both supplied base and quote mint public keys";
        }
      }

      return {
        checked: true,
        verified,
        rpcEndpoint: endpoint,
        slot,
        poolExists,
        poolOwnerProgram: owner,
        poolOwnerLabel: ownerLabel,
        poolExecutable: Boolean(poolAcc?.executable),
        baseMintExists: baseMintValid,
        quoteMintExists: quoteMintValid,
        ...(verifyError ? { error: verifyError } : {}),
      };
    } catch (err) {
      return {
        checked: true,
        verified: false,
        rpcEndpoint: null,
        slot: null,
        poolExists: false,
        poolOwnerProgram: null,
        poolOwnerLabel: null,
        poolExecutable: false,
        baseMintExists: false,
        quoteMintExists: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getLatestBlockhash(): Promise<{
    blockhash: string;
    lastValidBlockHeight: number;
    rpcEndpoint: string;
  }> {
    const { result, endpoint } = await this.callWithFailover<{
      value?: { blockhash?: string; lastValidBlockHeight?: number };
    }>("getLatestBlockhash", [{ commitment: "confirmed" }]);

    const bh = typeof result?.value?.blockhash === "string" ? result.value.blockhash.trim() : "";
    decodeSolanaPubkey(bh);
    const height = Number(result?.value?.lastValidBlockHeight ?? 0);
    return {
      blockhash: bh,
      lastValidBlockHeight: Number.isFinite(height) ? height : 0,
      rpcEndpoint: endpoint,
    };
  }
}
