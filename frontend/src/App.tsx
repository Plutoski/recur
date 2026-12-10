import { useCallback, useEffect, useMemo, useState } from "react";
import {
  type LiveSubscription,
  openedPeriods,
  opensAt,
  owed,
  pullable,
  type SubscriptionContract,
  unitOf,
} from "recur-off-chain";

import { availableWallets, connect, makeProvider, txUrl, type WalletInfo } from "./chain";

// ------------------------------------------------------------------ helpers

const LOVELACE = 1_000_000;
const ada = (q: bigint) => {
  const n = Number(q) / LOVELACE;
  return n.toLocaleString(undefined, { maximumFractionDigits: 6 });
};
const short = (s: string) => `${s.slice(0, 12)}…${s.slice(-6)}`;

const EVERY: { label: string; ms: number }[] = [
  { label: "minute (demo)", ms: 60_000 },
  { label: "hour", ms: 3_600_000 },
  { label: "day", ms: 86_400_000 },
  { label: "week", ms: 604_800_000 },
  { label: "30 days", ms: 2_592_000_000 },
];
const everyLabel = (ms: bigint) => EVERY.find((e) => BigInt(e.ms) === ms)?.label ?? `${Number(ms) / 1000}s`;

function when(t: bigint) {
  const d = new Date(Number(t));
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

type Checkout = { merchant: string; plan: string; amount: bigint; every: bigint; periods: bigint };

function readCheckout(): Checkout | null {
  const q = new URLSearchParams(location.search);
  const merchant = q.get("pay");
  if (!merchant) return null;
  try {
    return {
      merchant,
      plan: q.get("plan") ?? "Subscription",
      amount: BigInt(Math.round(Number(q.get("ada")) * LOVELACE)),
      every: BigInt(q.get("every") ?? "0"),
      periods: BigInt(q.get("n") ?? "0"),
    };
  } catch {
    return null;
  }
}

function useNow(ms = 1000) {
  const [now, setNow] = useState(() => BigInt(Date.now()));
  useEffect(() => {
    const id = setInterval(() => setNow(BigInt(Date.now())), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

type Toast = { kind: "ok" | "error" | "wait"; text: string; hash?: string };

// ---------------------------------------------------------------- the strip

type Stub = "paid" | "ready" | "locked";

/** Per-period state: paid (pulled), ready (opened, not pulled), locked. */
function stubs(s: { amount: bigint; periods: bigint; held: bigint; opened: bigint }): Stub[] {
  const total = s.amount * s.periods;
  const held = s.held < total ? s.held : total;
  const paid = (total - held) / s.amount;
  return Array.from({ length: Number(s.periods) }, (_, i) => {
    const n = BigInt(i + 1);
    if (n <= paid) return "paid";
    if (n <= s.opened) return "ready";
    return "locked";
  });
}

const STUB_LABEL: Record<Stub, string> = { paid: "paid", ready: "ready to pull", locked: "not yet open" };

function Strip({ states, max = 24 }: { states: Stub[]; max?: number }) {
  const shown = states.slice(0, max);
  return (
    <div className="strip" role="list" aria-label="Billing periods">
      {shown.map((st, i) => (
        <span key={i} role="listitem" className={`stub stub-${st}`} title={`Period ${i + 1}: ${STUB_LABEL[st]}`}>
          <span className="stub-n">{i + 1}</span>
        </span>
      ))}
      {states.length > max && <span className="strip-more">+{states.length - max}</span>}
    </div>
  );
}

// --------------------------------------------------------------------- app

export function App() {
  const provider = useMemo(makeProvider, []);
  const [wallets, setWallets] = useState<WalletInfo[]>([]);
  const [contract, setContract] = useState<SubscriptionContract | null>(null);
  const [me, setMe] = useState<string>("");
  const [mode, setMode] = useState<"pay" | "earn">("pay");
  const [mine, setMine] = useState<{ asSubscriber: LiveSubscription[]; asMerchant: LiveSubscription[] }>({
    asSubscriber: [],
    asMerchant: [],
  });
  const [loading, setLoading] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const [checkout] = useState(readCheckout);
  const now = useNow();

  // Wallet extensions inject themselves a moment after load.
  useEffect(() => {
    const read = () => setWallets(availableWallets());
    read();
    const id = setTimeout(read, 800);
    return () => clearTimeout(id);
  }, []);

  const refresh = useCallback(async () => {
    if (!contract) return;
    setLoading(true);
    try {
      setMine(await contract.mine());
    } catch (e) {
      setToast({ kind: "error", text: `Could not read subscriptions: ${(e as Error).message}` });
    } finally {
      setLoading(false);
    }
  }, [contract]);

  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), 20_000);
    return () => clearInterval(id);
  }, [refresh]);

  async function onConnect(id: string) {
    if (!provider) return;
    try {
      const c = await connect(id, provider);
      setContract(c);
      setMe((await c.me()).address);
    } catch (e) {
      setToast({ kind: "error", text: (e as Error).message });
    }
  }

  /** Build, sign and submit; the same flow for every action. */
  async function run(done: string, build: () => Promise<{ sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }>) {
    setToast({ kind: "wait", text: "Waiting for your wallet to sign…" });
    try {
      const tx = await build();
      await tx.sign();
      setToast({ kind: "wait", text: "Submitting…" });
      await tx.submit();
      setToast({ kind: "ok", text: `${done}. It shows here once the block lands, usually within a minute.`, hash: tx.txHash });
      setTimeout(() => void refresh(), 25_000);
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      setToast({ kind: "error", text: /declin|reject|cancel/i.test(msg) ? "You declined in your wallet. Nothing was sent." : msg });
    }
  }

  if (!provider) return <MissingKey />;

  return (
    <div className="page">
      <header className="top">
        <a className="mark" href="/" aria-label="Recur home">
          <Loop /> recur
        </a>
        <span className="net">Preprod</span>
        <div className="wallet">
          {contract ? (
            <span className="addr" title={me}>
              {short(me)}
            </span>
          ) : wallets.length === 0 ? (
            <span className="hint">Install a Cardano wallet (Lace, Eternl) to connect</span>
          ) : (
            wallets.map((w) => (
              <button key={w.id} className="btn btn-quiet" onClick={() => void onConnect(w.id)}>
                {w.icon && <img src={w.icon} alt="" width={18} height={18} />} Connect {w.name}
              </button>
            ))
          )}
        </div>
      </header>

      {checkout ? (
        <CheckoutCard c={checkout} contract={contract} now={now} run={run} />
      ) : (
        <>
          <section className="intro">
            <h1>Recurring payments, without a signature every month.</h1>
            <p>
              Lock a subscription once. The merchant pulls one period's payment as each period opens, never more.
              Cancel any time and get every unopened period back.
            </p>
          </section>

          <nav className="switch" aria-label="View">
            <button aria-pressed={mode === "pay"} onClick={() => setMode("pay")}>
              I pay
            </button>
            <button aria-pressed={mode === "earn"} onClick={() => setMode("earn")}>
              I get paid
            </button>
          </nav>

          {!contract ? (
            <p className="empty">Connect a wallet to see your subscriptions.</p>
          ) : mode === "pay" ? (
            <PayList items={mine.asSubscriber} now={now} loading={loading} contract={contract} run={run} />
          ) : (
            <>
              <LinkMaker me={me} />
              <EarnList items={mine.asMerchant} now={now} loading={loading} contract={contract} run={run} />
            </>
          )}
        </>
      )}

      {toast && (
        <div className={`toast toast-${toast.kind}`} role="status" aria-live="polite">
          <span>{toast.text}</span>
          {toast.hash && (
            <a href={txUrl(toast.hash)} target="_blank" rel="noreferrer">
              View transaction
            </a>
          )}
          {toast.kind !== "wait" && (
            <button className="toast-x" aria-label="Dismiss" onClick={() => setToast(null)}>
              ×
            </button>
          )}
        </div>
      )}

      <footer className="foot">
        Built on ContractsLibrary authorization. Script{" "}
        <code title={contract?.address}>{contract ? short(contract.address) : "connect to view"}</code>
      </footer>
    </div>
  );
}

type Run = (done: string, build: () => Promise<{ sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }>) => Promise<void>;

// ---------------------------------------------------------------- checkout

function CheckoutCard({ c, contract, now, run }: { c: Checkout; contract: SubscriptionContract | null; now: bigint; run: Run }) {
  const valid = c.amount > 0n && c.every > 0n && c.periods > 0n;
  const total = c.amount * c.periods;
  const preview = stubs({ amount: c.amount || 1n, periods: c.periods || 1n, held: total, opened: 1n });
  return (
    <section className="receipt">
      <p className="receipt-from">
        Pay <span title={c.merchant}>{short(c.merchant)}</span>
      </p>
      <h1 className="receipt-plan">{c.plan}</h1>
      {valid ? (
        <>
          <p className="price">
            <span className="price-n">{ada(c.amount)}</span> ADA every {everyLabel(c.every)}
          </p>
          <Strip states={preview} />
          <dl className="terms">
            <div>
              <dt>Periods</dt>
              <dd>{c.periods.toString()}</dd>
            </div>
            <div>
              <dt>Locked today</dt>
              <dd>{ada(total)} ADA</dd>
            </div>
            <div>
              <dt>First payment</dt>
              <dd>now</dd>
            </div>
            <div>
              <dt>Last payment</dt>
              <dd>{when(now + c.every * (c.periods - 1n))}</dd>
            </div>
          </dl>
          <p className="fine">
            The merchant can take one period's payment when each period opens. Cancel any time: unopened periods come
            straight back to you.
          </p>
          <button
            className="btn btn-primary btn-wide"
            disabled={!contract}
            onClick={() =>
              void run("Subscribed", () =>
                contract!.subscribe({ merchantAddress: c.merchant, amount: c.amount, periodMs: c.every, periods: c.periods }),
              )
            }
          >
            {contract ? `Subscribe for ${ada(c.amount)} ADA` : "Connect a wallet to subscribe"}
          </button>
        </>
      ) : (
        <p className="empty">This checkout link is incomplete. Ask the merchant for a new one.</p>
      )}
      <a className="back" href="/">
        Manage subscriptions
      </a>
    </section>
  );
}

// --------------------------------------------------------------- subscriber

function PayList({ items, now, loading, contract, run }: { items: LiveSubscription[]; now: bigint; loading: boolean; contract: SubscriptionContract; run: Run }) {
  if (items.length === 0)
    return <p className="empty">{loading ? "Reading the chain…" : "No subscriptions yet. Open a merchant's checkout link to subscribe."}</p>;
  return (
    <ul className="rows">
      {items.map((s) => {
        const d = s.datum;
        const opened = openedPeriods(d, now);
        const toMerchant = owed(d, s.held, now);
        const back = s.held - toMerchant;
        const next = opened < d.periods ? `Next payment ${when(opensAt(d, opened + 1n))}` : "All periods open";
        return (
          <li key={s.utxo.input.txHash + s.utxo.input.outputIndex} className="row">
            <div className="row-head">
              <span className="row-amt">
                {ada(d.amount)} ADA <span className="per">every {everyLabel(d.periodMs)}</span>
              </span>
              <span className="row-who" title={d.merchantAddress}>
                to {short(d.merchantAddress)}
              </span>
            </div>
            <Strip states={stubs({ ...d, held: s.held, opened })} />
            <div className="row-foot">
              <span>{next}</span>
              <button
                className="btn btn-quiet"
                onClick={() => void run("Cancelled", () => contract.cancel(s))}
                title={`Merchant receives ${ada(toMerchant)} ADA they have earned. You get ${ada(back)} ADA back.`}
              >
                Cancel and get {ada(back)} ADA back
              </button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

// ----------------------------------------------------------------- merchant

function LinkMaker({ me }: { me: string }) {
  const [plan, setPlan] = useState("Pro plan");
  const [amount, setAmount] = useState("5");
  const [every, setEvery] = useState(String(EVERY[4]!.ms));
  const [n, setN] = useState("12");
  const [copied, setCopied] = useState(false);
  const ok = Number(amount) >= 2 && Number(n) >= 1 && Number.isInteger(Number(n));
  const link = `${location.origin}/?${new URLSearchParams({ pay: me, plan, ada: amount, every, n }).toString()}`;
  return (
    <section className="maker">
      <h2>Checkout link</h2>
      <div className="fields">
        <label>
          Plan name
          <input value={plan} onChange={(e) => setPlan(e.target.value)} />
        </label>
        <label>
          ADA per period
          <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-invalid={!ok} />
        </label>
        <label>
          Every
          <select value={every} onChange={(e) => setEvery(e.target.value)}>
            {EVERY.map((e) => (
              <option key={e.ms} value={e.ms}>
                {e.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Periods
          <input inputMode="numeric" value={n} onChange={(e) => setN(e.target.value)} aria-invalid={!ok} />
        </label>
      </div>
      {ok ? (
        <div className="link">
          <code>{link}</code>
          <button
            className="btn btn-primary"
            onClick={() => {
              void navigator.clipboard.writeText(link);
              setCopied(true);
              setTimeout(() => setCopied(false), 1800);
            }}
          >
            {copied ? "Copied" : "Copy link"}
          </button>
        </div>
      ) : (
        <p className="fine">Use at least 2 ADA per period (the ledger's minimum per output) and a whole number of periods.</p>
      )}
    </section>
  );
}

function EarnList({ items, now, loading, contract, run }: { items: LiveSubscription[]; now: bigint; loading: boolean; contract: SubscriptionContract; run: Run }) {
  const total = items.reduce((sum, s) => sum + pullable(s.datum, s.held, now), 0n);
  return (
    <section>
      <h2 className="earn-h">
        Subscribers <span className="earn-total">{ada(total)} ADA ready to pull</span>
      </h2>
      {items.length === 0 ? (
        <p className="empty">{loading ? "Reading the chain…" : "No subscribers yet. Share your checkout link."}</p>
      ) : (
        <ul className="rows">
          {items.map((s) => {
            const d = s.datum;
            const opened = openedPeriods(d, now);
            const ready = pullable(d, s.held, now);
            return (
              <li key={s.utxo.input.txHash + s.utxo.input.outputIndex} className="row">
                <div className="row-head">
                  <span className="row-amt">
                    {ada(d.amount)} ADA <span className="per">every {everyLabel(d.periodMs)}</span>
                  </span>
                  <span className="row-who">
                    {opened.toString()} of {d.periods.toString()} periods open
                  </span>
                </div>
                <Strip states={stubs({ ...d, held: s.held, opened })} />
                <div className="row-foot">
                  <span>{unitOf(d) === "lovelace" ? `${ada(s.held)} ADA locked` : `${s.held} units locked`}</span>
                  <button className="btn btn-primary" disabled={ready === 0n} onClick={() => void run("Pulled", () => contract.pull(s))}>
                    {ready === 0n ? "Nothing ready" : `Pull ${ada(ready)} ADA`}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

// -------------------------------------------------------------------- misc

function MissingKey() {
  return (
    <div className="page">
      <section className="intro">
        <h1>Add a preprod provider key to start.</h1>
        <p>
          Copy <code>frontend/.env.example</code> to <code>frontend/.env.local</code> and set{" "}
          <code>VITE_BLOCKFROST_PROJECT_ID</code> (free at blockfrost.io, pick Preprod) or <code>VITE_KOIOS_TOKEN</code>.
          Then restart <code>just frontend</code>.
        </p>
      </section>
    </div>
  );
}

function Loop() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 12a8 8 0 0 1 14.5-4.6M20 12a8 8 0 0 1-14.5 4.6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M19.5 3.5v4.4h-4.4M4.5 20.5v-4.4h4.4" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
