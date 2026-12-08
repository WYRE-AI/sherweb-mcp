import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getCredentials } from "./client.js";

export const CONFIRM_TOKEN_TTL_MS = 5 * 60 * 1000;

const version = "v1";
const key = randomBytes(32);
const consumed = new Map<string, number>();

interface ConfirmFields {
  customerId: string;
  subscriptionId: string;
  quantity: number;
}

type ConsumeResult =
  | { ok: true }
  | { ok: false; reason: "malformed" | "invalid" | "expired" | "used" };

function pruneConsumed(now: number): void {
  for (const [nonce, expiry] of consumed) {
    if (expiry <= now) consumed.delete(nonce);
  }
}

function sign(fields: ConfirmFields, expiresAt: number, nonce: string): Buffer {
  const credentials = getCredentials();
  const scope = credentials
    ? createHash("sha256")
        .update(JSON.stringify([
          credentials.clientId,
          credentials.subscriptionKey,
          credentials.clientSecret ?? "",
        ]))
        .digest("hex")
    : "";
  const canonical = JSON.stringify([
    version, fields.customerId, fields.subscriptionId,
    String(fields.quantity), expiresAt, nonce, scope,
  ]);
  return createHmac("sha256", key).update(canonical).digest();
}

export function issueConfirmToken(
  fields: ConfirmFields,
  now = Date.now()
): { token: string; expiresAt: number } {
  pruneConsumed(now);
  const expiresAt = now + CONFIRM_TOKEN_TTL_MS;
  const nonce = randomBytes(16).toString("hex");
  const payload = Buffer.from(`${version}.${expiresAt}.${nonce}`).toString("base64url");
  const signature = sign(fields, expiresAt, nonce).toString("base64url");
  return { token: `${payload}.${signature}`, expiresAt };
}

export function consumeConfirmToken(
  token: unknown,
  fields: ConfirmFields,
  now = Date.now()
): ConsumeResult {
  try {
    pruneConsumed(now);
    if (typeof token !== "string") return { ok: false, reason: "malformed" };

    const parts = /^([A-Za-z0-9_-]{1,70})\.([A-Za-z0-9_-]{43})$/.exec(token);
    if (!parts || parts[0] !== token) return { ok: false, reason: "malformed" };

    const [, payload, signature] = parts;
    const decoded = Buffer.from(payload, "base64url");
    const supplied = Buffer.from(signature, "base64url");
    const parsed = /^v1\.(0|[1-9]\d*)\.([a-f0-9]{32})$/.exec(decoded.toString());
    if (!parsed || decoded.toString("base64url") !== payload ||
        supplied.toString("base64url") !== signature) {
      return { ok: false, reason: "malformed" };
    }

    const [, expiry, nonce] = parsed;
    const expiresAt = Number(expiry);
    if (!Number.isSafeInteger(expiresAt)) return { ok: false, reason: "malformed" };

    const expected = sign(fields, expiresAt, nonce);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return { ok: false, reason: "invalid" };
    }
    if (expiresAt <= now) return { ok: false, reason: "expired" };
    if (consumed.has(nonce)) return { ok: false, reason: "used" };
    consumed.set(nonce, expiresAt);
    return { ok: true };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

export function __resetConfirmTokensForTests(): void {
  consumed.clear();
}
