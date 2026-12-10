import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, output, spend, validity, YaciProvider, mConStr0 } from "@meshsdk/core";
import { authorizationParts } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  hasBundledBlueprint,
  type LiveSubscription,
  SubscriptionContract,
  subscriptionScript,
  subscriptionToData,
} from "./contract.js";
import { resolveNetwork } from "./node.js";

// End-to-end on a real local devnet (Yaci DevKit): subscribe, the merchant
// pulls period 1, a tampered over-pull is rejected by the validator, period 2
// opens, and the subscriber cancels — the merchant is paid period 2 with the
// tagged output and the subscriber gets period 3 back.
//
// Runs only when a devnet is up (INDEXER_URL) and the blueprint is bundled;
// otherwise it skips. CARDANO_INIT_REQUIRE_DEVNET=1 turns a skip on a live
// devnet into a failure.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Recur on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint — build the on-chain component first.");
    });
  });
}

const ADA = 1_000_000n;
const PERIOD_MS = 60_000n;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 90, ms = 1000): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    try {
      last = await fn();
      if (ok(last)) return last;
    } catch {
      // not indexed yet
    }
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet");
}

const confirmed = (provider: YaciProvider, txHash: string) =>
  poll(() => provider.fetchUTxOs(txHash), (u) => u.length > 0);

/** The faucet refuses a top-up while its previous one is still landing: retry. */
async function topup(provider: YaciProvider, address: string, ada: string) {
  for (let i = 0; ; i++) {
    try {
      return await provider.addressTopup(address, ada);
    } catch (err) {
      if (i >= 15) throw err;
      await wait(2000);
    }
  }
}

async function fundedWallet(provider: YaciProvider) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await topup(provider, address, "10"); // collateral
  await topup(provider, address, "1000");
  await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 2);
  return { wallet, address, words };
}

const lovelaceAt = async (provider: YaciProvider, address: string) =>
  (await provider.fetchAddressUTxOs(address)).reduce(
    (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
    0n,
  );

(canRun ? describe : describe.skip)("Recur on a Yaci devnet", () => {
  it("subscribe → pull → tampered pull rejected → cancel pays the merchant", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const subscriber = await fundedWallet(provider);
    const merchant = await fundedWallet(provider);
    const network = await resolveNetwork(
      { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: subscriber.words },
      provider,
    );
    const asSubscriber = new SubscriptionContract({ provider, network, networkId: 0, wallet: subscriber.wallet });
    const asMerchant = new SubscriptionContract({ provider, network, networkId: 0, wallet: merchant.wallet });

    // Subscribe: 5 ADA per minute for 3 minutes, period 1 payable now.
    const start = BigInt(Date.now()) - 5_000n;
    const sub = await asSubscriber.subscribe({
      merchantAddress: merchant.address,
      amount: 5n * ADA,
      periodMs: PERIOD_MS,
      periods: 3n,
      start,
    });
    await sub.sign();
    await sub.submit();
    await confirmed(provider, sub.txHash);

    const find = async (): Promise<LiveSubscription | undefined> =>
      (await asMerchant.mine()).asMerchant.find((s) => s.datum.start === start);
    let live = await poll(find, (s) => s !== undefined);
    expect(live!.held).toBe(15n * ADA);
    expect((await asSubscriber.mine()).asSubscriber.some((s) => s.datum.start === start)).toBe(true);

    // A tampered pull that takes two periods at once must not validate: the
    // builder evaluates the script against the real ledger context and the
    // validator fails it.
    const tampered = await asMerchant.builder
      .build(
        [
          spend.plutus({ utxo: live!.utxo, script: subscriptionScript(), redeemer: { data: mConStr0([]) } }),
          authorizationParts(live!.datum.merchant, undefined),
          validity({ from: Number(start) }),
          output({
            address: asMerchant.address,
            value: { lovelace: 5n * ADA },
            datum: { type: "inline", data: subscriptionToData(live!.datum) },
          }),
        ],
        { payer: merchant.wallet },
      )
      .then(
        () => "built",
        (e: Error) => `${e.message} ${JSON.stringify((e as { details?: unknown }).details ?? "")}`,
      );
    expect(tampered).toMatch(/script evaluation failed/);

    // Pull period 1: 10 ADA stays locked.
    const pull = await asMerchant.pull(live!);
    await pull.sign();
    await pull.submit();
    await confirmed(provider, pull.txHash);
    live = await poll(find, (s) => s !== undefined && s.utxo.input.txHash === pull.txHash);
    expect(live!.held).toBe(10n * ADA);

    // Nothing more to pull until period 2 opens.
    await expect(asMerchant.pull(live!)).rejects.toThrow(/Nothing to pull/);

    // Wait for period 2, then the subscriber cancels.
    const periodTwo = Number(start + PERIOD_MS) + 3_000;
    await wait(Math.max(0, periodTwo - Date.now()));
    const merchantBefore = await lovelaceAt(provider, merchant.address);
    const cancel = await asSubscriber.cancel(live!);
    await cancel.sign();
    await cancel.submit();
    await confirmed(provider, cancel.txHash);

    // The merchant received period 2 (5 ADA) in an output tagged with the
    // cancelled subscription's reference; nothing is left at the script.
    const outs = await provider.fetchUTxOs(cancel.txHash);
    const paid = outs.find((u) => u.output.address === merchant.address && u.output.plutusData !== undefined);
    expect(paid, "a tagged payment to the merchant").toBeDefined();
    expect(BigInt(paid!.output.amount.find((a) => a.unit === "lovelace")!.quantity)).toBe(5n * ADA);
    expect(await lovelaceAt(provider, merchant.address)).toBe(merchantBefore + 5n * ADA);
    expect(await find()).toBeUndefined();
  }, 300_000);
});
