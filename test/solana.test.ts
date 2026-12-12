import { describe, expect, it } from "vitest";
import {
  bytesToBase64,
  decodeBase58,
  decodeCompactU16,
  decodeSolanaPubkey,
  encodeBase58,
  encodeCompactU16,
  inspectUnsignedLegacyTransaction,
  isValidSolanaPubkey,
  serializeUnsignedMemoTransaction,
  verifyUnsignedMemoTransactionShape,
} from "../src/core/solanaTx.js";
import { redactRpcEndpoint, SolanaL1Client } from "../src/core/solana.js";
import {
  MEMO_PROGRAM_ID,
  PLACEHOLDER_SOLANA_PAY_TO,
  SOLANA_USDC_MINT,
  SOLANA_WSOL_MINT,
} from "../src/core/types.js";
import {
  FIXTURE_BLOCKHASH,
  FIXTURE_POOLS,
  makeMockDexPoolBase64,
  makeMockSplMintBase64,
} from "../src/core/fixtures.js";

describe("Module C.1 — Solana Wire Serialization, Memo v2 & L1 RPC Verification", () => {
  it("21. roundtrips Base58 byte arrays including leading zero bytes", () => {
    const samples = [
      Uint8Array.from([0, 0, 1, 2, 255]),
      new Uint8Array(32).fill(0),
      new Uint8Array(32).map((_, i) => (i * 19 + 7) & 0xff),
    ];
    for (const s of samples) {
      const b58 = encodeBase58(s);
      expect(decodeBase58(b58)).toEqual(s);
    }
    expect(() => decodeBase58("0OIlInvalid")).toThrow();
    expect(() => decodeBase58("")).toThrow();
  });

  it("22. validates 32-byte Solana public keys strictly", () => {
    expect(isValidSolanaPubkey(PLACEHOLDER_SOLANA_PAY_TO)).toBe(true);
    expect(isValidSolanaPubkey(MEMO_PROGRAM_ID)).toBe(true);
    expect(isValidSolanaPubkey("11111111111111111111111111111111")).toBe(true);
    expect(isValidSolanaPubkey("tooShortPubkey111")).toBe(false);
    expect(() => decodeSolanaPubkey(" " + PLACEHOLDER_SOLANA_PAY_TO)).toThrow();
  });

  it("23. roundtrips compact-u16 short_vec integers and rejects overlong or overflow encodings", () => {
    for (const n of [0, 1, 127, 128, 255, 16383, 16384, 65535]) {
      const enc = encodeCompactU16(n);
      const dec = decodeCompactU16(enc, 0);
      expect(dec.value).toBe(n);
      expect(dec.bytesRead).toBe(enc.length);
    }
    expect(() => encodeCompactU16(-1)).toThrow();
    expect(() => encodeCompactU16(65536)).toThrow();
    // Overlong encoding for 0: [0x80, 0x00] and overlong 3-byte for 128: [0x80, 0x81, 0x00] / [0x80, 0x80, 0x00]
    expect(() => decodeCompactU16(Uint8Array.from([0x80, 0x00]))).toThrow(/overlong/i);
    expect(() => decodeCompactU16(Uint8Array.from([0xff, 0xff, 0x04]))).toThrow(/overflow/i);
  });

  it("24. serializes and inspects a valid unsigned Base64 Solana Legacy Memo v2 transaction", () => {
    const memo = "solana-lp-quant:v1:lp-plan:3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv:SAFE:abcd";
    const txB64 = serializeUnsignedMemoTransaction({
      feePayer: PLACEHOLDER_SOLANA_PAY_TO,
      recentBlockhash: FIXTURE_BLOCKHASH,
      memoUtf8: memo,
    });

    const decoded = verifyUnsignedMemoTransactionShape(txB64, PLACEHOLDER_SOLANA_PAY_TO, memo);
    expect(decoded.isUnsigned).toBe(true);
    expect(decoded.signaturesCount).toBe(1);
    expect(decoded.header).toEqual({
      numRequiredSignatures: 1,
      numReadonlySignedAccounts: 0,
      numReadonlyUnsignedAccounts: 1,
    });
    expect(decoded.accountKeys).toEqual([PLACEHOLDER_SOLANA_PAY_TO, MEMO_PROGRAM_ID]);
    expect(decoded.recentBlockhash).toBe(FIXTURE_BLOCKHASH);
    expect(decoded.instructions).toHaveLength(1);
    expect(decoded.instructions[0].programId).toBe(MEMO_PROGRAM_ID);
    expect(decoded.instructions[0].accountIndexes).toEqual([]);
    expect(decoded.instructions[0].dataUtf8).toBe(memo);
    expect(() =>
      verifyUnsignedMemoTransactionShape(txB64, "11111111111111111111111111111111"),
    ).toThrow(/FeePayer mismatch/);
    expect(() =>
      verifyUnsignedMemoTransactionShape(txB64, PLACEHOLDER_SOLANA_PAY_TO, "tampered-memo"),
    ).toThrow(/Memo payload mismatch/);
    expect(inspectUnsignedLegacyTransaction(txB64).isUnsigned).toBe(true);

    // Reject a crafted Memo v2 tx that injects unexpected instruction account indexes ([0])
    const payerBytes = decodeSolanaPubkey(PLACEHOLDER_SOLANA_PAY_TO);
    const memoProgBytes = decodeSolanaPubkey(MEMO_PROGRAM_ID);
    const blockhashBytes = decodeSolanaPubkey(FIXTURE_BLOCKHASH);
    const memoBytes = new TextEncoder().encode(memo);
    const crafted = new Uint8Array(
      1 + 64 + 3 + 1 + 32 + 32 + 32 + 1 + 1 + 2 + 1 + memoBytes.length,
    );
    let p = 0;
    crafted[p++] = 1; // 1 sig
    p += 64; // zero sig
    crafted.set([1, 0, 1], p);
    p += 3;
    crafted[p++] = 2; // 2 keys
    crafted.set(payerBytes, p);
    p += 32;
    crafted.set(memoProgBytes, p);
    p += 32;
    crafted.set(blockhashBytes, p);
    p += 32;
    crafted[p++] = 1; // 1 ix
    crafted[p++] = 1; // programIdIndex = 1
    crafted[p++] = 1; // 1 account index
    crafted[p++] = 0; // accountIndexes = [0]
    crafted[p++] = memoBytes.length;
    crafted.set(memoBytes, p);
    expect(() =>
      verifyUnsignedMemoTransactionShape(bytesToBase64(crafted), PLACEHOLDER_SOLANA_PAY_TO, memo),
    ).toThrow(/account indexes/i);
  });

  it("25. rejects Memo program ID as feePayer and rejects oversized >566B memos", () => {
    expect(() =>
      serializeUnsignedMemoTransaction({
        feePayer: MEMO_PROGRAM_ID,
        recentBlockhash: FIXTURE_BLOCKHASH,
        memoUtf8: "test",
      }),
    ).toThrow(/cannot equal/i);

    expect(() =>
      serializeUnsignedMemoTransaction({
        feePayer: PLACEHOLDER_SOLANA_PAY_TO,
        recentBlockhash: FIXTURE_BLOCKHASH,
        memoUtf8: "x".repeat(567),
      }),
    ).toThrow(/566/);
  });

  it("26. redacts query parameters and credentials from custom Solana RPC URLs", () => {
    expect(redactRpcEndpoint("https://mainnet.helius-rpc.com/?api-key=SUPER_SECRET_123")).toBe(
      "https://mainnet.helius-rpc.com",
    );
    expect(redactRpcEndpoint("https://solana-rpc.publicnode.com")).toBe(
      "https://solana-rpc.publicnode.com",
    );
  });

  it("27. fails over from failing primary Solana RPC to backup RPC and maps DEX owner program", async () => {
    const calls: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      calls.push(u);
      if (u.includes("primary-broken")) {
        return new Response("gateway timeout", { status: 504 });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          context: { slot: 389_001_234 },
          value: [
            {
              lamports: 15_000_000,
              owner: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
              executable: false,
              data: [makeMockDexPoolBase64([SOLANA_WSOL_MINT, SOLANA_USDC_MINT]), "base64"],
            },
            {
              lamports: 5_000_000,
              owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
              executable: false,
              data: [makeMockSplMintBase64(true), "base64"],
            },
            {
              lamports: 5_000_000,
              owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
              executable: false,
              data: [makeMockSplMintBase64(true), "base64"],
            },
          ],
        },
      });
    }) as typeof fetch;

    const client = new SolanaL1Client({
      rpcUrl: "https://primary-broken.example.com/?api-key=hidden",
      fetcher: mockFetch,
    });
    const res = await client.verifyPoolAndMints({
      poolAddress: FIXTURE_POOLS.ORCA_SOL_USDC,
      baseMint: SOLANA_WSOL_MINT,
      quoteMint: SOLANA_USDC_MINT,
    });

    expect(calls.length).toBe(2);
    expect(res.verified).toBe(true);
    expect(res.poolOwnerLabel).toBe("Orca Whirlpool");
    expect(res.slot).toBe(389_001_234);
    expect(res.rpcEndpoint).toBe("https://solana-rpc.publicnode.com");
  });

  it("28. handles invalid Base58 pool address gracefully without throwing in L1 verifier", async () => {
    const client = new SolanaL1Client({
      fetcher: (async () => {
        throw new Error("should not call network");
      }) as typeof fetch,
    });
    const res = await client.verifyPoolAndMints({
      poolAddress: "not-a-valid-pubkey",
      baseMint: SOLANA_WSOL_MINT,
      quoteMint: SOLANA_USDC_MINT,
    });
    expect(res.checked).toBe(true);
    expect(res.verified).toBe(false);
    expect(res.error).toMatch(/not a valid 32-byte Base58/i);
  });

  it("29. rejects unrecognized DEX owners, 165B SPL Token Vault accounts impersonating Mints, and pools missing mint references", async () => {
    const clientUnrec = new SolanaL1Client({
      fetcher: (async () =>
        Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            context: { slot: 389_001_500 },
            value: [
              { lamports: 1_000_000, owner: "11111111111111111111111111111111", executable: false, data: ["", "base64"] },
              { lamports: 5_000_000, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", executable: false, data: [makeMockSplMintBase64(true), "base64"] },
              { lamports: 5_000_000, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", executable: false, data: [makeMockSplMintBase64(true), "base64"] },
            ],
          },
        })) as typeof fetch,
    });
    const res1 = await clientUnrec.verifyPoolAndMints({
      poolAddress: FIXTURE_POOLS.ORCA_SOL_USDC,
      baseMint: SOLANA_WSOL_MINT,
      quoteMint: SOLANA_USDC_MINT,
    });
    expect(res1.verified).toBe(false);
    expect(res1.error).toMatch(/not in recognized DEX program registry/i);

    // 165-byte SPL Token Account impersonating an 82-byte SPL Mint
    const fakeVault165B = new Uint8Array(165);
    fakeVault165B[45] = 1;
    const clientFakeMint = new SolanaL1Client({
      fetcher: (async () =>
        Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            context: { slot: 389_001_501 },
            value: [
              {
                lamports: 15_000_000,
                owner: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
                executable: false,
                data: [makeMockDexPoolBase64([SOLANA_WSOL_MINT, SOLANA_USDC_MINT]), "base64"],
              },
              {
                lamports: 5_000_000,
                owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
                executable: false,
                data: [bytesToBase64(fakeVault165B), "base64"],
              },
              {
                lamports: 5_000_000,
                owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
                executable: false,
                data: [makeMockSplMintBase64(true), "base64"],
              },
            ],
          },
        })) as typeof fetch,
    });
    const res2 = await clientFakeMint.verifyPoolAndMints({
      poolAddress: FIXTURE_POOLS.ORCA_SOL_USDC,
      baseMint: SOLANA_WSOL_MINT,
      quoteMint: SOLANA_USDC_MINT,
    });
    expect(res2.baseMintExists).toBe(false);
    expect(res2.verified).toBe(false);

    // Pool binary state does not reference quoteMint
    const clientUnlinkedPool = new SolanaL1Client({
      fetcher: (async () =>
        Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            context: { slot: 389_001_502 },
            value: [
              {
                lamports: 15_000_000,
                owner: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
                executable: false,
                data: [makeMockDexPoolBase64([SOLANA_WSOL_MINT]), "base64"],
              },
              { lamports: 5_000_000, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", executable: false, data: [makeMockSplMintBase64(true), "base64"] },
              { lamports: 5_000_000, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", executable: false, data: [makeMockSplMintBase64(true), "base64"] },
            ],
          },
        })) as typeof fetch,
    });
    const res3 = await clientUnlinkedPool.verifyPoolAndMints({
      poolAddress: FIXTURE_POOLS.ORCA_SOL_USDC,
      baseMint: SOLANA_WSOL_MINT,
      quoteMint: SOLANA_USDC_MINT,
    });
    expect(res3.verified).toBe(false);
    expect(res3.error).toMatch(/does not reference both/i);
  });
});
