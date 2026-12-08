import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const elicitConfirmation = vi.fn();
const isElicitationAvailable = vi.fn();
const serviceProviderRequest = vi.fn();
const getCredentials = vi.fn();
const findCustomer = vi.fn();
const credentials = { clientId: "client-a", clientSecret: "x", subscriptionKey: "key-a" };

vi.mock("../utils/elicitation.js", () => ({ elicitConfirmation, isElicitationAvailable }));
vi.mock("../utils/client.js", () => ({ serviceProviderRequest, getCredentials }));
vi.mock("./customers.js", () => ({ findCustomer }));

const { __resetConfirmTokensForTests } = await import("../utils/confirm-token.js");
const { subscriptionsHandler } = await import("./subscriptions.js");

const args = { customerId: "c-1", subscriptionId: "s-1", quantity: 5 };

function parse(result: { content: Array<{ type: string; text?: string }> }) {
  return JSON.parse(result.content[0].text ?? "{}");
}

describe("sherweb_subscriptions_change_quantity confirmation", () => {
  beforeEach(() => {
    isElicitationAvailable.mockReturnValue(true);
    elicitConfirmation.mockReset();
    serviceProviderRequest.mockReset();
    serviceProviderRequest.mockResolvedValue({
      subscriptionsAmendmentId: "a-1",
      trackingId: { requestTrackingId: "t-1" },
    });
  });

  it.each([
    ["unavailable confirmation result", null],
    ["declined or dismissed prompt", null],
    ["explicit no", false],
  ])("does not submit the amendment on %s", async (_label, answer) => {
    elicitConfirmation.mockResolvedValue(answer);

    const result = await subscriptionsHandler.handleCall(
      "sherweb_subscriptions_change_quantity",
      args
    );

    expect(serviceProviderRequest).not.toHaveBeenCalled();
    expect(parse(result).cancelled).toBe(true);
  });

  it("submits the amendment on an explicit yes", async () => {
    elicitConfirmation.mockResolvedValue(true);

    const result = await subscriptionsHandler.handleCall(
      "sherweb_subscriptions_change_quantity",
      args
    );

    expect(serviceProviderRequest).toHaveBeenCalledTimes(1);
    expect(parse(result).subscriptionsAmendmentId).toBe("a-1");
  });

  it("still prompts when a confirm_token is supplied", async () => {
    elicitConfirmation.mockResolvedValue(null);
    const result = await changeQuantity({ confirm_token: "unused-token" });

    expect(elicitConfirmation).toHaveBeenCalledTimes(1);
    expect(serviceProviderRequest).not.toHaveBeenCalled();
    expect(parse(result).cancelled).toBe(true);
  });
});

function changeQuantity(overrides: Record<string, unknown> = {}) {
  return subscriptionsHandler.handleCall(
    "sherweb_subscriptions_change_quantity",
    { ...args, ...overrides }
  );
}

describe("subscription quantity confirmation without elicitation", () => {
  const detailsRequest = ["/billing/subscriptions/details", { params: { customerId: "c-1" } }];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    __resetConfirmTokensForTests();
    isElicitationAvailable.mockReturnValue(false);
    elicitConfirmation.mockReset();
    getCredentials.mockReturnValue(credentials);
    findCustomer.mockReset().mockResolvedValue({ name: "Fake Customer" });
    serviceProviderRequest.mockReset().mockResolvedValueOnce({
      items: [{ id: "s-1", productName: "Fake Product", quantity: 2 }],
    }).mockResolvedValue({
      subscriptionsAmendmentId: "a-1",
      trackingId: { requestTrackingId: "t-1" },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function previewToken(): Promise<string> {
    const { confirm_token } = parse(await changeQuantity());
    serviceProviderRequest.mockClear();
    return confirm_token;
  }

  async function expectCancellation(overrides: Record<string, unknown>, reason: string) {
    const result = await changeQuantity(overrides);

    expect(result.isError).toBeUndefined();
    expect(parse(result)).toMatchObject({ cancelled: true, reason: expect.stringContaining(reason) });
    expect(serviceProviderRequest).not.toHaveBeenCalled();
  }

  it("previews the change with only a details request", async () => {
    const result = await changeQuantity();

    expect(serviceProviderRequest).toHaveBeenCalledExactlyOnceWith(...detailsRequest);
    expect(findCustomer).toHaveBeenCalledExactlyOnceWith("c-1");
    expect(elicitConfirmation).not.toHaveBeenCalled();
    expect(parse(result)).toMatchObject({
      confirmationRequired: true,
      preview: {
        customerId: "c-1",
        customerName: "Fake Customer",
        subscriptionId: "s-1",
        productName: "Fake Product",
        currentQuantity: 2,
        newQuantity: 5,
      },
      confirm_token: expect.any(String),
      expiresAt: "2026-01-01T00:05:00.000Z",
      expiresInSeconds: 300,
    });
  });

  it("returns a preview when optional details are unavailable", async () => {
    serviceProviderRequest.mockReset().mockResolvedValue({
      items: [{ id: "s-1", quantity: "2" }],
    });
    findCustomer.mockRejectedValue(new Error("Lookup failed"));

    const { preview } = parse(await changeQuantity());
    expect(preview).toEqual({
      customerId: "c-1", subscriptionId: "s-1", currentQuantity: null, newQuantity: 5,
    });
  });

  it("returns an error without a token for an unknown subscription", async () => {
    const result = await changeQuantity({ subscriptionId: "s-2" });

    expect(result.isError).toBe(true);
    expect(result.content[0]).toEqual({
      type: "text",
      text: expect.stringContaining("Subscription 's-2' was not found"),
    });
    expect(serviceProviderRequest).toHaveBeenCalledExactlyOnceWith(...detailsRequest);
    expect(findCustomer).not.toHaveBeenCalled();
  });

  it.each([-1, 1.5, "5", NaN, Infinity])("rejects invalid quantity %j", async (quantity) => {
    expect((await changeQuantity({ quantity })).isError).toBe(true);
    expect(serviceProviderRequest).not.toHaveBeenCalled();
  });

  it.each([{ customerId: "" }, { subscriptionId: 5 }])("rejects invalid IDs %j", async (overrides) => {
    expect((await changeQuantity(overrides)).isError).toBe(true);
    expect(serviceProviderRequest).not.toHaveBeenCalled();
  });

  it.each([0, 299_000])("submits once with a valid token after %i ms", async (elapsed) => {
    const confirm_token = await previewToken();
    vi.advanceTimersByTime(elapsed);
    const result = await changeQuantity({ confirm_token });

    expect(serviceProviderRequest).toHaveBeenCalledExactlyOnceWith(
      "/billing/subscriptions/amendments",
      {
        method: "POST",
        params: { customerId: "c-1" },
        body: { subscriptionAmendmentParameters: [{ subscriptionId: "s-1", newQuantity: 5 }] },
      }
    );
    expect(parse(result)).toMatchObject({ subscriptionsAmendmentId: "a-1", trackingId: "t-1" });
  });

  it("rejects an expired token", async () => {
    const confirm_token = await previewToken();
    vi.advanceTimersByTime(300_001);
    await expectCancellation({ confirm_token }, "expired");
  });

  it("rejects a replay while the first submission is in flight", async () => {
    const confirm_token = await previewToken();
    const [first, second] = await Promise.all([
      changeQuantity({ confirm_token }),
      changeQuantity({ confirm_token }),
    ]);

    expect(parse(first).subscriptionsAmendmentId).toBe("a-1");
    expect(parse(second)).toMatchObject({ cancelled: true, reason: expect.stringContaining("already used") });
    expect(serviceProviderRequest).toHaveBeenCalledTimes(1);
  });

  it.each([{ customerId: "c-2" }, { subscriptionId: "s-2" }, { quantity: 6 }])(
    "rejects a token when the inputs change to %j",
    async (overrides) => {
      const confirm_token = await previewToken();
      await expectCancellation({ confirm_token, ...overrides }, "does not match");
    }
  );

  it("rejects a token issued with different credentials", async () => {
    const confirm_token = await previewToken();
    getCredentials.mockReturnValue({ ...credentials, subscriptionKey: "key-b" });
    await expectCancellation({ confirm_token }, "does not match");
  });

  it("rejects changes to the signature or to the encoded nonce", async () => {
    const [payload, signature] = (await previewToken()).split(".");
    const changedSignature = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
    await expectCancellation({ confirm_token: `${payload}.${changedSignature}` }, "does not match");

    const decoded = Buffer.from(payload, "base64url").toString();
    const changedNonce = decoded.slice(0, -1) + (decoded.endsWith("a") ? "b" : "a");
    const changedPayload = Buffer.from(changedNonce).toString("base64url");
    await expectCancellation({ confirm_token: `${changedPayload}.${signature}` }, "does not match");
    await expectCancellation({ confirm_token: `${payload}.${signature.slice(0, -1)}` }, "malformed");
  });

  it.each([42, {}, true, "garbage"])("rejects malformed token %j", async (confirm_token) => {
    await expectCancellation({ confirm_token }, "malformed");
  });

  it.each(["", null, undefined])("treats an absent token %j as a request for a preview", async (confirm_token) => {
    const result = await subscriptionsHandler.handleCall("sherweb_subscriptions_change_quantity", { ...args, confirm_token });
    const body = parse(result);
    expect(body.confirmationRequired).toBe(true);
    expect(serviceProviderRequest).not.toHaveBeenCalledWith("/billing/subscriptions/amendments", expect.anything());
  });

});

describe("sherweb_subscriptions_amendment_status trackingId validation", () => {
  beforeEach(() => {
    serviceProviderRequest.mockReset();
    serviceProviderRequest.mockResolvedValue({});
  });

  it.each([".", "..", "../customers", "abc?x=1", "a/b", "a b", "%2e%2e"])(
    "rejects %j without making a request",
    async (trackingId) => {
      const result = await subscriptionsHandler.handleCall(
        "sherweb_subscriptions_amendment_status",
        { trackingId }
      );

      expect(result.isError).toBe(true);
      expect(serviceProviderRequest).not.toHaveBeenCalled();
    }
  );

  it("requests the tracker for a GUID tracking ID", async () => {
    const trackingId = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";

    await subscriptionsHandler.handleCall(
      "sherweb_subscriptions_amendment_status",
      { trackingId }
    );

    expect(serviceProviderRequest).toHaveBeenCalledWith(
      `/tracking/${trackingId}`
    );
  });
});
