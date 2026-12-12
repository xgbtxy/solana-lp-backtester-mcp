export class PayloadTooLargeError extends Error {
  readonly status = 413;
  constructor(maxBytes: number) {
    super(`Payload exceeds maximum allowed size of ${maxBytes} bytes`);
    this.name = "PayloadTooLargeError";
  }
}

/**
 * Enforces a strict HTTPS-only public-hostname outbound policy:
 * - Requires https:// scheme on default port 443 with zero embedded credentials
 * - Rejects ALL IPv4 and IPv6 literals (including mapped/hex/octal canonicalized forms),
 *   localhost, single-label internal hostnames, and .local/.internal/.localhost domains.
 */
export function validateSafeOutboundHttpsUrl(rawUrl: string, label: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label} URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${label} URL must use https:// scheme`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} URL must not contain embedded credentials`);
  }
  if (parsed.port && parsed.port !== "443") {
    throw new Error(`${label} URL must use standard HTTPS port 443`);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host.startsWith("[") ||
    /^\d+(\.\d+){3}$/.test(host) ||
    !host.includes(".") ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    throw new Error(`${label} URL must target a public multi-label HTTPS DNS hostname (no IP literals or local/internal domains)`);
  }
  return trimmed.replace(/\/$/, "");
}

/**
 * Reads a Fetch Request or Response body incrementally via ReadableStream chunks,
 * aborting and cancelling the underlying stream immediately if cumulative bytes exceed maxBytes.
 */
export async function readBodyTextBounded(
  msg: Request | Response,
  maxBytes: number,
): Promise<string> {
  const clRaw = msg.headers.get("content-length");
  if (clRaw !== null && clRaw.trim() !== "") {
    const cl = Number(clRaw);
    if (Number.isFinite(cl) && cl > maxBytes) {
      await msg.body?.cancel().catch(() => {});
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  if (!msg.body) {
    return "";
  }

  const reader = msg.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new PayloadTooLargeError(maxBytes);
        }
        chunks.push(value);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore if already released
    }
  }

  if (totalBytes === 0) return "";
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder("utf-8").decode(combined);
}
