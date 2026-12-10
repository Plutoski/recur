import { describe, expect, it } from "vitest";

import {
  decodeSubscription,
  hasBundledBlueprint,
  openedPeriods,
  owed,
  required,
  type Subscription,
  SubscriptionContract,
  subscriptionToData,
  wellFormed,
} from "./contract.js";
import { serializeData } from "@meshsdk/core";

// Pure tests: no wallet or network. The schedule cases are the same ones the
// on-chain tests use (on-chain/validators/subscription.ak), so the off-chain
// math the builders rely on matches the validator's.

const MERCHANT = "addr_test1vq3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygswahgq5";

const sub: Subscription = {
  subscriber: { kind: "key", hash: "11".repeat(28) },
  merchant: { kind: "key", hash: "22".repeat(28) }, // MERCHANT's payment key
  merchantAddress: MERCHANT,
  policyId: "44".repeat(28),
  assetName: "555344",
  amount: 10n,
  periodMs: 1000n,
  start: 1000n,
  periods: 3n,
};

describe("billing math mirrors on-chain recur/billing", () => {
  it("opens one period per interval, prepaid at start", () => {
    expect([999n, 1000n, 1999n, 2000n, 3000n, 99_000n].map((t) => openedPeriods(sub, t))).toEqual([
      0n, 1n, 1n, 2n, 3n, 3n,
    ]);
  });

  it("required never increases and never goes negative", () => {
    const reqs = [0n, 500n, 999n, 1000n, 1500n, 2000n, 2999n, 3000n, 5000n].map((t) => required(sub, t));
    for (let i = 1; i < reqs.length; i++) expect(reqs[i]! <= reqs[i - 1]! && reqs[i]! >= 0n).toBe(true);
  });

  it("owes the merchant opened-but-unpulled periods, capped at the total", () => {
    expect(owed(sub, 30n, 500n)).toBe(0n); // before start
    expect(owed(sub, 30n, 1000n)).toBe(10n); // period 1 unpulled
    expect(owed(sub, 20n, 1500n)).toBe(0n); // period 1 already pulled
    expect(owed(sub, 30n, 2100n)).toBe(20n); // periods 1 and 2 unpulled
    expect(owed(sub, 99n, 9000n)).toBe(30n); // surplus is not the merchant's
  });

  it("rejects malformed schedules", () => {
    expect(wellFormed(sub)).toBe(true);
    expect(wellFormed({ ...sub, periodMs: 0n })).toBe(false);
    expect(wellFormed({ ...sub, amount: -1n })).toBe(false);
  });
});

describe("datum encoding", () => {
  it("round-trips through CBOR", () => {
    const cbor = serializeData(subscriptionToData(sub));
    expect(decodeSubscription(cbor, 0)).toEqual(sub);
  });

  it("ignores datums that are not subscriptions", () => {
    expect(decodeSubscription(serializeData(42n), 0)).toBeNull();
  });
});

describe("script", () => {
  it.runIf(hasBundledBlueprint())("derives a preprod script address from the bundled blueprint", () => {
    const contract = new SubscriptionContract({
      provider: undefined as never,
      wallet: undefined as never,
      network: "preprod",
      networkId: 0,
    });
    expect(contract.address.startsWith("addr_test1w")).toBe(true);
  });
});
