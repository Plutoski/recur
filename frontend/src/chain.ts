import { BlockfrostProvider, KoiosProvider } from "@meshsdk/core";
import { SubscriptionContract, type SubscriptionContractInput, type SubscriptionProvider } from "recur-off-chain";

// Wallet and provider wiring for preprod. The contract itself is the same
// off-chain library the CLI and the devnet test use.

export type Cip30Api = SubscriptionContractInput["wallet"];

export type WalletInfo = { id: string; name: string; icon: string };

type Injected = { name: string; icon: string; enable(): Promise<Cip30Api> };

function injected(): Record<string, Injected> {
  return ((window as unknown as { cardano?: Record<string, Injected> }).cardano ?? {}) as Record<string, Injected>;
}

export function availableWallets(): WalletInfo[] {
  return Object.entries(injected())
    .filter(([, w]) => w && typeof w.enable === "function" && w.name)
    .map(([id, w]) => ({ id, name: w.name, icon: w.icon }));
}

export function makeProvider(): SubscriptionProvider | null {
  const bf = (import.meta.env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();
  if (bf) return new BlockfrostProvider(bf);
  const koios = (import.meta.env.VITE_KOIOS_TOKEN ?? "").trim();
  if (koios || import.meta.env.VITE_USE_KOIOS) return new KoiosProvider("preprod", koios);
  return null;
}

export async function connect(id: string, provider: SubscriptionProvider): Promise<SubscriptionContract> {
  const api = await injected()[id]!.enable();
  const networkId = await (api as { getNetworkId(): Promise<number> }).getNetworkId();
  if (networkId !== 0) throw new Error("Switch your wallet to the Preprod test network, then connect again.");
  return new SubscriptionContract({ provider, network: "preprod", networkId: 0, wallet: api });
}

export const txUrl = (hash: string) => `https://preprod.cardanoscan.io/transaction/${hash}`;
