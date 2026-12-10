import { MeshWallet, output, resolveScriptHash } from "@meshsdk/core";

import {
  hasBundledBlueprint,
  type LiveSubscription,
  openedPeriods,
  opensAt,
  pullable,
  subscriptionCode,
  subscriptionScript,
} from "./contract.js";
import { createSubscriptionContractFromEnv, loadEnv, topupOnDevnet } from "./node.js";

// Recur CLI. Run through the off-chain Justfile, e.g.
//   just -f off-chain/Justfile subscribe <merchant_addr> 5 2592000 12
// Connection and secrets come from ../.env and .env.local (see .env.example).

const USAGE = `Usage: tsx src/cli.ts <command>
  status                                   blueprint, script address, wallet
  new-wallet                               print a fresh test mnemonic
  deploy                                   publish the validator as a reference script
  subscribe <merchant> <ada> <secs> <n>    lock <ada> per period, <n> periods of <secs>
  list                                     subscriptions you pay or receive
  pull <txhash#index>                      merchant: take what has opened
  cancel <txhash#index>                    subscriber: end it, merchant gets earnings`;


function fmt(s: LiveSubscription, now: bigint): string {
  const d = s.datum;
  const opened = openedPeriods(d, now);
  const next = opened < d.periods ? new Date(Number(opensAt(d, opened + 1n))).toISOString() : "none";
  const unit = d.policyId === "" ? "ADA" : "units";
  const show = (q: bigint) => (d.policyId === "" ? `${Number(q) / 1e6}` : `${q}`);
  return [
    `${s.utxo.input.txHash}#${s.utxo.input.outputIndex}`,
    `  ${show(d.amount)} ${unit} every ${Number(d.periodMs) / 1000}s, ${opened}/${d.periods} periods opened`,
    `  locked ${show(s.held)} ${unit}, pullable now ${show(pullable(d, s.held, now))} ${unit}, next opens ${next}`,
  ].join("\n");
}

async function context() {
  const result = loadEnv();
  if (!result.ok) {
    console.error(`Missing configuration: ${result.missing.join(", ")}. See off-chain/.env.example.`);
    process.exit(1);
  }
  const ctx = await createSubscriptionContractFromEnv({ env: result.env });
  return { ...ctx, env: result.env };
}

async function find(ref: string): Promise<{ s: LiveSubscription; c: Awaited<ReturnType<typeof context>> }> {
  const [txHash, idx] = ref.split("#");
  const c = await context();
  const s = (await c.contract.list()).find(
    (x) => x.utxo.input.txHash === txHash && x.utxo.input.outputIndex === Number(idx ?? 0),
  );
  if (!s) throw new Error(`No subscription UTxO ${ref} at ${c.contract.address}`);
  return { s, c };
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const now = BigInt(Date.now());
  switch (cmd) {
    case "status":
    case undefined: {
      console.log(`Blueprint bundled: ${hasBundledBlueprint()}`);
      if (hasBundledBlueprint()) console.log(`Validator size: ${subscriptionCode().length / 2} bytes`);
      const result = loadEnv();
      if (!result.ok) {
        console.log(`Not ready to submit. Missing: ${result.missing.join(", ")}`);
        return;
      }
      const { contract, env } = await context();
      console.log(`Network: ${env.network} via ${env.provider.kind}`);
      console.log(`Script hash:    ${resolveScriptHash(subscriptionScript().code, "V3")}`);
      console.log(`Script address: ${contract.address}`);
      console.log(`Your address:   ${(await contract.me()).address}`);
      return;
    }
    case "new-wallet": {
      const words = MeshWallet.brew();
      console.log(Array.isArray(words) ? words.join(" ") : words);
      return;
    }
    case "deploy": {
      // Publishes the validator on chain as a reference script held at the
      // deployer's own address, so explorers and other builders can find it.
      const { contract } = await context();
      const me = (await contract.me()).address;
      const built = await contract.builder.build(
        [output({ address: me, value: { lovelace: 20_000_000n }, scriptRef: subscriptionScript(), label: "reference" })],
        { payer: contract.wallet },
      );
      await built.sign();
      await built.submit();
      console.log(`Deployed. Reference script UTxO: ${built.txHash}#0`);
      console.log(`Script hash:    ${resolveScriptHash(subscriptionScript().code, "V3")}`);
      console.log(`Script address: ${contract.address}`);
      return;
    }
    case "subscribe": {
      const [merchant, ada, secs, n] = args;
      if (!merchant || !ada || !secs || !n) throw new Error(USAGE);
      const { contract, wallet, provider } = await context();
      await topupOnDevnet(provider, await wallet.getChangeAddress(), "1000");
      const built = await contract.subscribe({
        merchantAddress: merchant,
        amount: BigInt(Math.round(Number(ada) * 1e6)),
        periodMs: BigInt(secs) * 1000n,
        periods: BigInt(n),
      });
      await built.sign();
      await built.submit();
      console.log(`Subscribed. Subscription: ${built.txHash}#0`);
      return;
    }
    case "list": {
      const { contract } = await context();
      const { asSubscriber, asMerchant } = await contract.mine();
      console.log(`You pay (${asSubscriber.length}):`);
      for (const s of asSubscriber) console.log(fmt(s, now));
      console.log(`You receive (${asMerchant.length}):`);
      for (const s of asMerchant) console.log(fmt(s, now));
      return;
    }
    case "pull":
    case "cancel": {
      if (!args[0]) throw new Error(USAGE);
      const { s, c } = await find(args[0]);
      const built = cmd === "pull" ? await c.contract.pull(s) : await c.contract.cancel(s);
      await built.sign();
      await built.submit();
      console.log(`${cmd === "pull" ? "Pulled" : "Cancelled"}: ${built.txHash}`);
      return;
    }
    default:
      console.log(USAGE);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

