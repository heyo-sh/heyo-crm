import { describe, expect, test } from "bun:test";

import { signPayload, verifySignature } from "../src/webhooks/sign";

describe("webhook signatures", () => {
  const body = JSON.stringify({ id: "evt_1", type: "client.assigned" });
  const secret = "whsec_test_secret";

  test("signs as t=<unix>,v1=<hmac> over `${t}.${body}` and verifies", async () => {
    const header = await signPayload(body, secret, 1_700_000_000);
    expect(header).toMatch(/^t=1700000000,v1=[0-9a-f]{64}$/);
    expect(await verifySignature({ body, header, secret, now: 1_700_000_010 })).toBe(true);
  });

  test("rejects a wrong secret, a changed body and a stale timestamp", async () => {
    const header = await signPayload(body, secret, 1_700_000_000);
    expect(await verifySignature({ body, header, secret: "other", now: 1_700_000_000 })).toBe(
      false,
    );
    expect(await verifySignature({ body: `${body} `, header, secret, now: 1_700_000_000 })).toBe(
      false,
    );
    // Five minutes is the receiver's default tolerance.
    expect(await verifySignature({ body, header, secret, now: 1_700_000_301 })).toBe(false);
    expect(await verifySignature({ body, header, secret, now: 1_700_000_299 })).toBe(true);
    expect(await verifySignature({ body, header: "garbage", secret })).toBe(false);
  });
});
