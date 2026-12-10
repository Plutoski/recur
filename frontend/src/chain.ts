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

/**
 * The preprod provider, from the first key set in .env.local:
 * Blockfrost, then Demeter (Blockfrost-compatible), then a Koios token.
 * With none set, public Koios (no key, rate-limited) so the app still runs.
 */
export function makeProvider(): { provider: SubscriptionProvider; name: string } {
  const env = import.meta.env;
  const bf = (env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();
  if (bf) return { provider: new BlockfrostProvider(bf), name: "Blockfrost" };
  const demeter = (env.VITE_DEMETER_API_KEY ?? "").trim();
  if (demeter) {
    const url = `https://${demeter}.cardano-preprod.blockfrost-m1.demeter.run/api/v0`;
    return { provider: new BlockfrostProvider(url), name: "Demeter" };
  }
  const token = (env.VITE_KOIOS_TOKEN ?? "").trim();
  const koios = new KoiosProvider("preprod", (token || undefined) as string);
  // Call Koios through this site's own /koios path, which the dev server
  // (vite.config.ts) and Vercel (public/vercel.json) forward to
  // preprod.koios.rest. A same-origin request cannot be stopped by CORS or a
  // blocker extension, which is what a direct call ran into.
  (koios as unknown as { _axiosInstance: { defaults: { baseURL: string } } })._axiosInstance.defaults.baseURL =
    `${window.location.origin}/koios/api/v1`;
  return { provider: koios, name: token ? "Koios" : "public Koios" };
}

export async function connect(id: string, provider: SubscriptionProvider): Promise<SubscriptionContract> {
  const api = await injected()[id]!.enable();
  const networkId = await (api as { getNetworkId(): Promise<number> }).getNetworkId();
  if (networkId !== 0) throw new Error("Switch your wallet to the Preprod test network, then connect again.");
  return new SubscriptionContract({ provider, network: "preprod", networkId: 0, wallet: api });
}

export const txUrl = (hash: string) => `https://preprod.cardanoscan.io/transaction/${hash}`;
