import { describe, expect, test } from "bun:test";

import { d1 } from "../src/db/d1";
import { databaseAdapterContract } from "./contract/database-adapter";
import { fakeD1 } from "./fake-d1";

databaseAdapterContract("d1 (fake binding)", () => d1(fakeD1()));

describe("the D1 adapter", () => {
  test("declares no interactive transactions and a batch", () => {
    const adapter = d1(fakeD1());
    expect(adapter.id).toBe("d1");
    expect(adapter.capabilities).toEqual({ transactions: false, batch: true });
  });

  test("hands the engine a non-real transaction handle", async () => {
    const adapter = d1(fakeD1());
    const real = await adapter.transaction(async (tx) => tx.real);
    expect(real).toBe(false);
  });
});
