import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetConfirmTokensForTests,
  CONFIRM_TOKEN_TTL_MS,
  consumeConfirmToken,
  issueConfirmToken,
} from "./confirm-token.js";

vi.mock("./client.js", () => ({ getCredentials: () => null }));

const fields = { customerId: "c-1", subscriptionId: "s-1", quantity: 5 };
const now = 1_700_000_000_000;

describe("confirmation tokens", () => {
  beforeEach(__resetConfirmTokensForTests);

  it("issues unique tokens for the same fields and timestamp", () => {
    const first = issueConfirmToken(fields, now);
    const second = issueConfirmToken(fields, now);
    expect(first.token).not.toBe(second.token);
    expect(first.expiresAt).toBe(now + CONFIRM_TOKEN_TTL_MS);
  });

  it("consumes a token only once", () => {
    const { token } = issueConfirmToken(fields, now);
    expect(consumeConfirmToken(token, fields, now)).toEqual({ ok: true });
    expect(consumeConfirmToken(token, fields, now)).toEqual({ ok: false, reason: "used" });
  });

  it("rejects malformed tokens", () => {
    expect(consumeConfirmToken("garbage", fields, now)).toEqual({ ok: false, reason: "malformed" });
  });

  it("rejects mismatched fields without consuming the token", () => {
    const { token } = issueConfirmToken(fields, now);
    expect(consumeConfirmToken(token, { ...fields, quantity: 6 }, now)).toEqual({
      ok: false, reason: "invalid",
    });
    expect(consumeConfirmToken(token, fields, now)).toEqual({ ok: true });
  });

  it("checks the signature before expiry and rejects a token at its expiry", () => {
    const { token, expiresAt } = issueConfirmToken(fields, now);
    expect(consumeConfirmToken(token, { ...fields, quantity: 6 }, expiresAt)).toEqual({
      ok: false, reason: "invalid",
    });
    expect(consumeConfirmToken(token, fields, expiresAt)).toEqual({
      ok: false, reason: "expired",
    });
  });
});
