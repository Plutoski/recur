import {
  applyCborEncoding,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  mConStr0,
  mConStr1,
  type NetworkInput,
  output,
  type PartEntry,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  addressToData,
  authorizationParts,
  type Credential,
  credentialToData,
  type ScriptAuthorizer,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";

// Framework-agnostic bindings for the Recur subscription validator
// (spec/subscription.md). No Node-only imports: safe in a browser bundle.
// Authorization and the Credential/Address encoders come from ContractsLibrary.

export const LANGUAGE_VERSION = "V3" as const;

/** Billing math mirrors on-chain `recur/billing` exactly (see contract.test.ts). */
export type Subscription = {
  subscriber: Credential;
  merchant: Credential;
  /** bech32; Cancel pays the merchant's earnings here. */
  merchantAddress: string;
  /** "" for ada. */
  policyId: string;
  /** hex; "" for ada. */
  assetName: string;
  /** Per period, in the asset's smallest unit (lovelace for ada). */
  amount: bigint;
  periodMs: bigint;
  /** POSIX ms; period 1 opens here. */
  start: bigint;
  periods: bigint;
};

/** A subscription found on chain. */
export type LiveSubscription = {
  utxo: UTxO;
  datum: Subscription;
  /** Quantity of the subscription asset still locked. */
  held: bigint;
};

export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

export function findValidator(blueprint: Blueprint, suffix: string): string {
  const v = blueprint.validators.find(
    (x) => x.title === suffix || x.title.endsWith(`.${suffix}`),
  );
  if (!v) {
    const known = blueprint.validators.map((x) => x.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return v.compiledCode;
}

export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** The compiled `subscription.subscription.spend` validator, bundled at build time. */
export function subscriptionCode(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint bundled. Run the on-chain `just build`, then the off-chain build.",
    );
  }
  return findValidator(bundledBlueprint, "subscription.spend");
}

export function subscriptionScript() {
  return { code: applyCborEncoding(subscriptionCode()), version: LANGUAGE_VERSION };
}

// --------------------------------------------------------------- billing

export function wellFormed(d: Subscription): boolean {
  return d.amount > 0n && d.periodMs > 0n && d.periods > 0n;
}

export function openedPeriods(d: Subscription, t: bigint): bigint {
  if (t < d.start) return 0n;
  const n = (t - d.start) / d.periodMs + 1n;
  return n > d.periods ? d.periods : n;
}

export function required(d: Subscription, t: bigint): bigint {
  return d.amount * (d.periods - openedPeriods(d, t));
}

export function owed(d: Subscription, quantity: bigint, t: bigint): bigint {
  const total = d.amount * d.periods;
  const held = quantity < total ? quantity : total;
  const o = held - required(d, t);
  return o > 0n ? o : 0n;
}

/** POSIX ms at which period `i` (1-based) opens. */
export function opensAt(d: Subscription, i: bigint): bigint {
  return d.start + (i - 1n) * d.periodMs;
}

/** What the merchant can pull at `t` from a UTxO holding `held`. */
export function pullable(d: Subscription, held: bigint, t: bigint): bigint {
  return owed(d, held, t);
}

// --------------------------------------------------------------- encoding

export function subscriptionToData(d: Subscription): Data {
  return mConStr0([
    credentialToData(d.subscriber),
    credentialToData(d.merchant),
    addressToData(d.merchantAddress),
    d.policyId,
    d.assetName,
    d.amount,
    d.periodMs,
    d.start,
    d.periods,
  ]);
}

const PULL: Data = mConStr0([]);
const CANCEL: Data = mConStr1([]);

/** The tag Cancel puts on the merchant's payment: the spent UTxO's reference. */
export function outputReferenceToData(txHash: string, index: number): Data {
  return mConStr0([txHash, index]);
}

type Json = { constructor?: number | bigint; fields?: Json[]; bytes?: string; int?: number | bigint | string; list?: Json[] };

const tag = (j: Json) => Number(j.constructor);

function asCredential(j: Json): Credential {
  const hash = j.fields![0]!.bytes!;
  return tag(j) === 0 ? { kind: "key", hash } : { kind: "script", hash };
}

const big = (j: Json) => BigInt(j.int as number | bigint | string);

/** Decode an on-chain datum; null when it is not a Recur subscription. */
export function decodeSubscription(cbor: string, networkId: number): Subscription | null {
  try {
    const j = deserializeDatum<Json>(cbor);
    const f = j.fields!;
    if (tag(j) !== 0 || f.length !== 9) return null;
    return {
      subscriber: asCredential(f[0]!),
      merchant: asCredential(f[1]!),
      merchantAddress: addressFromData(f[2]!, networkId),
      policyId: f[3]!.bytes!,
      assetName: f[4]!.bytes!,
      amount: big(f[5]!),
      periodMs: big(f[6]!),
      start: big(f[7]!),
      periods: big(f[8]!),
    };
  } catch {
    return null;
  }
}

// Plutus Address -> bech32. Payment credential + optional inline stake key.
function addressFromData(j: Json, networkId: number): string {
  const [pay, stake] = j.fields!;
  const p = asCredential(pay!);
  let s: Credential | undefined;
  if (tag(stake!) === 0) {
    const inner = stake!.fields![0]!; // Inline(credential)
    if (tag(inner) === 0) s = asCredential(inner.fields![0]!);
  }
  const obj =
    p.kind === "key"
      ? pubKeyAddress(p.hash, s?.hash, s?.kind === "script")
      : scriptAddress(p.hash, s?.hash, s?.kind === "script");
  return serializeAddressObj(obj, networkId);
}

export function unitOf(d: Pick<Subscription, "policyId" | "assetName">): string {
  return d.policyId === "" ? "lovelace" : d.policyId + d.assetName;
}

function quantityIn(utxo: UTxO, unit: string): bigint {
  const a = utxo.output.amount.find((x) => x.unit === unit);
  return a ? BigInt(a.quantity) : 0n;
}

/** The key credential behind a bech32 address's payment part. */
export function paymentCredential(address: string): Credential {
  const { pubKeyHash, scriptHash } = deserializeAddress(address);
  return scriptHash ? { kind: "script", hash: scriptHash } : { kind: "key", hash: pubKeyHash };
}

// --------------------------------------------------------------- errors

/**
 * The whole story of a failed build or submit, as text: the message, the
 * builder's details (a ledger rejection reason lives there) and every cause
 * underneath, including a provider's HTTP response body.
 */
export function describeError(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && !seen.has(cur) && parts.length < 6) {
    seen.add(cur);
    const e = cur as { message?: unknown; details?: unknown; data?: unknown; response?: { data?: unknown }; cause?: unknown };
    if (typeof e.message === "string") parts.push(e.message);
    else if (typeof cur === "string") parts.push(cur);
    for (const extra of [e.details, e.data, e.response?.data]) {
      if (extra !== undefined && extra !== null && extra !== "") {
        parts.push(typeof extra === "string" ? extra : JSON.stringify(extra, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
      }
    }
    cur = e.cause;
  }
  return parts.join(" | ") || String(err);
}

// --------------------------------------------------------------- contract

export type SubscriptionProvider = IFetcher & ISubmitter;

export type SubscriptionContractInput = {
  provider: SubscriptionProvider;
  network: NetworkInput;
  /** 0 for test networks and devnets, 1 for mainnet. */
  networkId: 0 | 1;
  wallet: TxWallet;
};

/** Min-ada kept on a continuing or merchant output for a token subscription. */
const MIN_ADA = 2_000_000n;
/** How far back a Pull's lower bound may sit, to absorb node clock lag. */
const PULL_LAG_MS = 60_000n;
/** How long a Cancel stays valid. */
const CANCEL_TTL_MS = 10n * 60_000n;
/** Least time a Cancel must stay valid when cut short before the next period. */
const CANCEL_MIN_WINDOW_MS = 30_000n;

export class SubscriptionContract {
  readonly provider: SubscriptionProvider;
  readonly wallet: TxWallet;
  readonly networkId: 0 | 1;
  readonly builder: TxBuilder;
  readonly address: string;

  constructor(input: SubscriptionContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.networkId = input.networkId;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.address = this.builder.scriptAddress(subscriptionScript());
  }

  /** The connected wallet's change address and its payment credential. */
  async me(): Promise<{ address: string; credential: Credential }> {
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    return { address: changeAddress, credential: paymentCredential(changeAddress) };
  }

  /**
   * Lock `amount * periods` for a merchant. The wallet's payment key becomes
   * the subscriber. Rejects schedules the validator would refuse to pull.
   */
  subscribe = async (p: {
    merchantAddress: string;
    policyId?: string;
    assetName?: string;
    amount: bigint;
    periodMs: bigint;
    periods: bigint;
    /** Defaults to now: period 1 is payable immediately. */
    start?: bigint;
    /** Required only for a script merchant (multisig, DAO, smart wallet). */
    merchant?: Credential;
  }): Promise<BuiltTx> => {
    const me = await this.me();
    const d: Subscription = {
      subscriber: me.credential,
      merchant: p.merchant ?? paymentCredential(p.merchantAddress),
      merchantAddress: p.merchantAddress,
      policyId: p.policyId ?? "",
      assetName: p.assetName ?? "",
      amount: p.amount,
      periodMs: p.periodMs,
      start: p.start ?? BigInt(Date.now()),
      periods: p.periods,
    };
    if (!wellFormed(d)) throw new Error("amount, period and periods must all be positive");
    const total = d.amount * d.periods;
    const unit = unitOf(d);
    // Every continuation and merchant payment of an ada subscription is a
    // multiple of `amount`, so one period must cover the ledger's min-UTxO.
    if (unit === "lovelace" && d.amount < MIN_ADA) {
      throw new Error(`An ada subscription needs at least ${MIN_ADA} lovelace per period`);
    }
    const value =
      unit === "lovelace"
        ? { lovelace: total }
        : { lovelace: MIN_ADA, [unit]: total };
    return this.builder.build(
      [
        output({
          address: this.address,
          value,
          datum: { type: "inline", data: subscriptionToData(d) },
          label: "subscription",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /** Every subscription at the script address, decoded. */
  list = async (): Promise<LiveSubscription[]> => {
    const utxos = await this.provider.fetchAddressUTxOs(this.address);
    const out: LiveSubscription[] = [];
    for (const utxo of utxos) {
      const cbor = utxo.output.plutusData;
      if (!cbor) continue;
      const datum = decodeSubscription(cbor, this.networkId);
      if (!datum) continue;
      out.push({ utxo, datum, held: quantityIn(utxo, unitOf(datum)) });
    }
    return out;
  };

  /** Subscriptions where the connected wallet is the subscriber or the merchant. */
  mine = async () => {
    const { credential } = await this.me();
    const all = await this.list();
    const same = (c: Credential) => c.kind === credential.kind && c.hash === credential.hash;
    return {
      asSubscriber: all.filter((s) => same(s.datum.subscriber)),
      asMerchant: all.filter((s) => same(s.datum.merchant)),
    };
  };

  /** Merchant: take everything pullable now; the remainder goes back to the script. */
  pull = async (s: LiveSubscription, opts: { now?: bigint; authorizer?: ScriptAuthorizer } = {}): Promise<BuiltTx> => {
    const d = s.datum;
    const now = opts.now ?? BigInt(Date.now());
    const opened = openedPeriods(d, now);
    if (opened === 0n) throw new Error("No period has opened yet");
    // The lower bound is what the script calls "now". Put it at the opening of
    // the latest period (never later than now) so the full period counts,
    // but no further back than PULL_LAG_MS before now.
    const lastOpen = opensAt(d, opened);
    const from = lastOpen > now - PULL_LAG_MS ? lastOpen : now - PULL_LAG_MS;
    const take = pullable(d, s.held, from);
    if (take === 0n) throw new Error("Nothing to pull: every opened period is already paid");
    const keep = required(d, from);
    const unit = unitOf(d);
    const parts: PartEntry[] = [
      spend.plutus({ utxo: s.utxo, script: subscriptionScript(), redeemer: { data: PULL } }),
      authorizationParts(d.merchant, opts.authorizer),
      validity({ from: Number(from) }),
    ];
    if (keep > 0n) {
      parts.push(
        output({
          address: s.utxo.output.address,
          value: unit === "lovelace" ? { lovelace: keep } : { lovelace: MIN_ADA, [unit]: keep },
          datum: { type: "inline", data: subscriptionToData(d) },
          label: "continuation",
        }),
      );
    }
    return this.builder.build(parts, { payer: this.wallet });
  };

  /** Subscriber: end it now. The merchant is paid what it earned; the rest comes back. */
  cancel = async (s: LiveSubscription, opts: { now?: bigint; authorizer?: ScriptAuthorizer } = {}): Promise<BuiltTx> => {
    const d = s.datum;
    const now = opts.now ?? BigInt(Date.now());
    // The upper bound is what the script calls "now" for Cancel. Stop just
    // before the next period opens when that is comfortably ahead, so the
    // subscriber is not charged for it.
    const next = opensAt(d, openedPeriods(d, now) + 1n);
    let until = now + CANCEL_TTL_MS;
    if (openedPeriods(d, now) < d.periods && next - 1n < until && next - 1n - now >= CANCEL_MIN_WINDOW_MS) {
      until = next - 1n;
    }
    const due = wellFormed(d) ? owed(d, s.held, until) : 0n;
    const unit = unitOf(d);
    const parts: PartEntry[] = [
      spend.plutus({ utxo: s.utxo, script: subscriptionScript(), redeemer: { data: CANCEL } }),
      authorizationParts(d.subscriber, opts.authorizer),
      validity({ until: Number(until) }),
    ];
    if (due > 0n) {
      parts.push(
        output({
          address: d.merchantAddress,
          value: unit === "lovelace" ? { lovelace: due } : { lovelace: MIN_ADA, [unit]: due },
          datum: {
            type: "inline",
            data: outputReferenceToData(s.utxo.input.txHash, s.utxo.input.outputIndex),
          },
          label: "merchantPayment",
        }),
      );
    }
    return this.builder.build(parts, { payer: this.wallet });
  };
}
