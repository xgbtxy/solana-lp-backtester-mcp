import { MEMO_PROGRAM_ID, type MemoAttestation } from "./types.js";

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_MAP = new Map<string, bigint>(
  [...B58_ALPHABET].map((ch, idx) => [ch, BigInt(idx)]),
);

export const SOLANA_PACKET_MTU = 1232;
export const MAX_MEMO_BYTES = 566;

export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) {
    leadingZeros++;
  }
  let acc = 0n;
  for (const b of bytes) {
    acc = (acc << 8n) | BigInt(b);
  }
  const digits: string[] = [];
  while (acc > 0n) {
    digits.push(B58_ALPHABET[Number(acc % 58n)]);
    acc /= 58n;
  }
  digits.reverse();
  return "1".repeat(leadingZeros) + digits.join("");
}

export function decodeBase58(input: string): Uint8Array {
  if (typeof input !== "string" || input.length === 0) {
    throw new Error("Base58 string must be non-empty");
  }
  let leadingOnes = 0;
  while (leadingOnes < input.length && input[leadingOnes] === "1") {
    leadingOnes++;
  }
  let acc = 0n;
  for (let i = 0; i < input.length; i++) {
    const val = B58_MAP.get(input[i]);
    if (val === undefined) {
      throw new Error(`Invalid Base58 character "${input[i]}" at offset ${i}`);
    }
    acc = acc * 58n + val;
  }
  const tail: number[] = [];
  while (acc > 0n) {
    tail.push(Number(acc & 0xffn));
    acc >>= 8n;
  }
  tail.reverse();
  const out = new Uint8Array(leadingOnes + tail.length);
  for (let i = 0; i < tail.length; i++) {
    out[leadingOnes + i] = tail[i];
  }
  return out;
}

export function decodeSolanaPubkey(address: string): Uint8Array {
  if (typeof address !== "string") {
    throw new Error("Solana public key must be a string");
  }
  const trimmed = address.trim();
  if (!trimmed || trimmed !== address || trimmed.length < 32 || trimmed.length > 44) {
    throw new Error("Invalid Solana public key format or length");
  }
  const raw = decodeBase58(trimmed);
  if (raw.length !== 32) {
    throw new Error(`Invalid Solana public key byte length (expected 32, got ${raw.length})`);
  }
  return raw;
}

export function isValidSolanaPubkey(address: unknown): address is string {
  if (typeof address !== "string") return false;
  try {
    return decodeSolanaPubkey(address).length === 32;
  } catch {
    return false;
  }
}

export function encodeCompactU16(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new Error(`compact-u16 out of range: ${value}`);
  }
  const bytes: number[] = [];
  let rem = value;
  for (;;) {
    let elem = rem & 0x7f;
    rem >>= 7;
    if (rem === 0) {
      bytes.push(elem);
      break;
    }
    bytes.push(elem | 0x80);
  }
  return Uint8Array.from(bytes);
}

export function decodeCompactU16(
  buf: Uint8Array,
  offset = 0,
): { value: number; bytesRead: number } {
  let value = 0;
  let count = 0;
  for (;;) {
    if (offset + count >= buf.length) {
      throw new Error("Unexpected EOF while decoding compact-u16");
    }
    const elem = buf[offset + count];
    if (count === 2 && (elem & 0xfc) !== 0) {
      throw new Error("compact-u16 overflow beyond u16 range (65535)");
    }
    value |= (elem & 0x7f) << (count * 7);
    count++;
    if ((elem & 0x80) === 0) {
      if (count > 1 && elem === 0) {
        throw new Error("Non-canonical overlong compact-u16");
      }
      break;
    }
    if (count >= 3) {
      throw new Error("compact-u16 exceeded maximum 3-byte representation");
    }
  }
  if (value > 0xffff) {
    throw new Error(`compact-u16 decoded value exceeds 65535: ${value}`);
  }
  if ((count === 2 && value < 0x80) || (count === 3 && value < 0x4000)) {
    throw new Error("Non-canonical overlong compact-u16 encoding");
  }
  return { value, bytesRead: count };
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function utf8ToBase64(str: string): string {
  return bytesToBase64(new TextEncoder().encode(str));
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function concatUint8(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalJson).join(",") + "]";
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(rec)
        .sort()
        .filter((k) => rec[k] !== undefined)
        .map((k) => JSON.stringify(k) + ":" + canonicalJson(rec[k]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value ?? null);
}

export async function sha256Hex(payload: unknown): Promise<string> {
  const serialized = typeof payload === "string" ? payload : canonicalJson(payload);
  const hashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serialized));
  const bytes = new Uint8Array(hashBuf);
  let hex = "";
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return hex;
}

export async function buildMemoAttestation(
  kind: "lp-plan" | "backtest" | "compare",
  target: string,
  verdict: string,
  decisionPayload: Record<string, unknown>,
): Promise<MemoAttestation> {
  const digest = await sha256Hex(decisionPayload);
  const safeTarget = target.slice(0, 44);
  const dataUtf8 = `solana-lp-quant:v1:${kind}:${safeTarget}:${verdict}:${digest}`;
  return {
    schema: "solana-lp-backtester-memo-v1",
    decisionDigest: digest,
    instruction: {
      programId: MEMO_PROGRAM_ID,
      keys: [],
      dataUtf8,
      dataBase64: utf8ToBase64(dataUtf8),
      digestSha256: digest,
    },
  };
}

export interface UnsignedMemoTxParams {
  feePayer: string;
  recentBlockhash: string;
  memoUtf8: string;
  memoProgramId?: string;
}

/**
 * Builds an unsigned Base64 Solana Legacy Transaction anchoring a UTF-8 Memo v2 instruction.
 * Holds zero private keys: emits a single 64-byte zero signature slot for wallet signing via Blinks.
 */
export function serializeUnsignedMemoTransaction(params: UnsignedMemoTxParams): string {
  const programId = params.memoProgramId ?? MEMO_PROGRAM_ID;
  const payerBytes = decodeSolanaPubkey(params.feePayer);
  const memoProgBytes = decodeSolanaPubkey(programId);
  if (bytesEqual(payerBytes, memoProgBytes)) {
    throw new Error("feePayer cannot equal the Memo v2 program address");
  }
  const blockhashBytes = decodeSolanaPubkey(params.recentBlockhash);
  const memoBytes = new TextEncoder().encode(params.memoUtf8);
  if (memoBytes.length === 0 || memoBytes.length > MAX_MEMO_BYTES) {
    throw new Error(`Memo payload byte length must be 1..${MAX_MEMO_BYTES} (got ${memoBytes.length})`);
  }

  const wire = concatUint8([
    encodeCompactU16(1), // 1 required signature
    new Uint8Array(64), // unsigned 64-byte signature placeholder
    Uint8Array.from([1, 0, 1]), // header: 1 signer, 0 readonly signed, 1 readonly unsigned
    encodeCompactU16(2), // 2 account keys
    payerBytes,
    memoProgBytes,
    blockhashBytes,
    encodeCompactU16(1), // 1 instruction
    Uint8Array.from([1]), // programIdIndex = 1 (Memo v2)
    encodeCompactU16(0), // 0 instruction accounts
    encodeCompactU16(memoBytes.length),
    memoBytes,
  ]);

  if (wire.length > SOLANA_PACKET_MTU) {
    throw new Error(`Transaction size (${wire.length}B) exceeds Solana MTU (${SOLANA_PACKET_MTU}B)`);
  }
  return bytesToBase64(wire);
}

export interface DecodedUnsignedLegacyTx {
  byteLength: number;
  isUnsigned: boolean;
  signaturesCount: number;
  header: {
    numRequiredSignatures: number;
    numReadonlySignedAccounts: number;
    numReadonlyUnsignedAccounts: number;
  };
  accountKeys: string[];
  recentBlockhash: string;
  instructions: Array<{
    programIdIndex: number;
    programId: string;
    accountIndexes: number[];
    dataUtf8: string;
  }>;
}

export function inspectUnsignedLegacyTransaction(base64Tx: string): DecodedUnsignedLegacyTx {
  const bytes = base64ToBytes(base64Tx);
  let pos = 0;

  const sigCount = decodeCompactU16(bytes, pos);
  pos += sigCount.bytesRead;

  const sigs: Uint8Array[] = [];
  for (let i = 0; i < sigCount.value; i++) {
    if (pos + 64 > bytes.length) throw new Error("Truncated signature array");
    sigs.push(bytes.slice(pos, pos + 64));
    pos += 64;
  }

  if (pos >= bytes.length) throw new Error("Missing transaction message header");
  if ((bytes[pos] & 0x80) !== 0) {
    throw new Error("Expected Legacy Solana message, got versioned prefix");
  }
  if (pos + 3 > bytes.length) throw new Error("Truncated message header");
  const header = {
    numRequiredSignatures: bytes[pos],
    numReadonlySignedAccounts: bytes[pos + 1],
    numReadonlyUnsignedAccounts: bytes[pos + 2],
  };
  pos += 3;

  if (header.numRequiredSignatures < 1 || sigCount.value !== header.numRequiredSignatures) {
    throw new Error("Invalid signature header count");
  }
  if (header.numReadonlySignedAccounts >= header.numRequiredSignatures) {
    throw new Error("Invalid header: feePayer at index 0 must be a writable signer");
  }

  const keyCount = decodeCompactU16(bytes, pos);
  pos += keyCount.bytesRead;
  if (
    keyCount.value < header.numRequiredSignatures + header.numReadonlyUnsignedAccounts ||
    keyCount.value > 256
  ) {
    throw new Error("Invalid static account key table length");
  }
  const accountKeys: string[] = [];
  for (let i = 0; i < keyCount.value; i++) {
    if (pos + 32 > bytes.length) throw new Error("Truncated account keys");
    accountKeys.push(encodeBase58(bytes.slice(pos, pos + 32)));
    pos += 32;
  }
  if (new Set(accountKeys).size !== accountKeys.length) {
    throw new Error("Duplicate account keys in Solana Legacy Transaction message");
  }

  if (pos + 32 > bytes.length) throw new Error("Truncated recentBlockhash");
  const recentBlockhash = encodeBase58(bytes.slice(pos, pos + 32));
  pos += 32;

  const ixCount = decodeCompactU16(bytes, pos);
  pos += ixCount.bytesRead;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const instructions: DecodedUnsignedLegacyTx["instructions"] = [];

  for (let i = 0; i < ixCount.value; i++) {
    if (pos >= bytes.length) throw new Error("Truncated instruction");
    const programIdIndex = bytes[pos++];
    if (programIdIndex >= accountKeys.length) throw new Error("programIdIndex out of bounds");
    const accLen = decodeCompactU16(bytes, pos);
    pos += accLen.bytesRead;
    if (pos + accLen.value > bytes.length) throw new Error("Truncated instruction accounts");
    const accountIndexes: number[] = [];
    for (let j = 0; j < accLen.value; j++) {
      const idx = bytes[pos++];
      if (idx >= accountKeys.length) throw new Error("Instruction account index out of bounds");
      accountIndexes.push(idx);
    }
    const dataLen = decodeCompactU16(bytes, pos);
    pos += dataLen.bytesRead;
    if (pos + dataLen.value > bytes.length) throw new Error("Truncated instruction data");
    const data = bytes.slice(pos, pos + dataLen.value);
    pos += dataLen.value;
    instructions.push({
      programIdIndex,
      programId: accountKeys[programIdIndex],
      accountIndexes,
      dataUtf8: decoder.decode(data),
    });
  }

  if (pos !== bytes.length) {
    throw new Error(`Unexpected ${bytes.length - pos} trailing byte(s)`);
  }

  const isUnsigned = sigs.length > 0 && sigs.every((s) => s.every((b) => b === 0));
  return {
    byteLength: bytes.length,
    isUnsigned,
    signaturesCount: sigs.length,
    header,
    accountKeys,
    recentBlockhash,
    instructions,
  };
}

/**
 * Strictly validates that a Base64 transaction matches the exact single-signer unsigned Memo v2
 * transaction shape produced by serializeUnsignedMemoTransaction.
 */
export function verifyUnsignedMemoTransactionShape(
  base64Tx: string,
  expectedFeePayer?: string,
  expectedMemoUtf8?: string,
): DecodedUnsignedLegacyTx {
  const tx = inspectUnsignedLegacyTransaction(base64Tx);
  if (!tx.isUnsigned || tx.signaturesCount !== 1) {
    throw new Error("Expected unsigned single-signature Solana Memo transaction");
  }
  if (
    tx.header.numRequiredSignatures !== 1 ||
    tx.header.numReadonlySignedAccounts !== 0 ||
    tx.header.numReadonlyUnsignedAccounts !== 1
  ) {
    throw new Error("Unexpected message header for unsigned Memo v2 transaction");
  }
  if (tx.accountKeys.length !== 2 || tx.accountKeys[1] !== MEMO_PROGRAM_ID) {
    throw new Error("Expected [feePayer, MemoSq4g...] account key layout");
  }
  if (expectedFeePayer && tx.accountKeys[0] !== expectedFeePayer) {
    throw new Error(`FeePayer mismatch: expected ${expectedFeePayer}, got ${tx.accountKeys[0]}`);
  }
  if (tx.instructions.length !== 1) {
    throw new Error("Expected single Memo v2 instruction");
  }
  const ix = tx.instructions[0];
  if (ix.programIdIndex !== 1 || ix.programId !== MEMO_PROGRAM_ID) {
    throw new Error("Expected Memo v2 instruction targeting account key index 1");
  }
  if (ix.accountIndexes.length !== 0) {
    throw new Error(
      `Expected 0 instruction account indexes for Memo v2, got ${ix.accountIndexes.length}`,
    );
  }
  const memoBytes = new TextEncoder().encode(ix.dataUtf8);
  if (memoBytes.length === 0 || memoBytes.length > MAX_MEMO_BYTES) {
    throw new Error(
      `Memo payload byte length must be 1..${MAX_MEMO_BYTES} (got ${memoBytes.length})`,
    );
  }
  if (expectedMemoUtf8 !== undefined && ix.dataUtf8 !== expectedMemoUtf8) {
    throw new Error("Memo payload mismatch");
  }
  return tx;
}
