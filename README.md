# Recur

**On-chain subscriptions for Cardano: pay monthly without signing every month.**

Cardano has no way to do card-style recurring payments. Every payment needs the
payer's signature, so a SaaS app, newsletter or creator cannot bill a customer
on a schedule. Recur fixes that with one validator. The subscriber locks a
number of billing periods once. The merchant pulls one period's payment as each
period opens, and never more. The subscriber can cancel any time and gets every
unopened period back, while the merchant keeps what it already earned.

Built for the Cardano DevX Hackathon, starting from `cardano-init` and composed
on ContractsLibrary.

![Recur](docs/landing.png)

| | |
| --- | --- |
| Network | Preprod for the validator and app; a local Yaci devnet for the end-to-end test |
| Script hash | `eb61063e713db839d63324784772e84aa1b8433624123a7f8422babe` |
| Preprod script address | `addr_test1wr4kzp37wy7mswwkxvj8s3mjap92rwzrxcjpywnlss3t40szl5ccn` |
| Preprod reference script | [`aff82af8eee7ccf2ca8f4803a32f90095dbe23d1d88f96d8a13f2fbbd45c3ec8`](https://preprod.cardanoscan.io/transaction/aff82af8eee7ccf2ca8f4803a32f90095dbe23d1d88f96d8a13f2fbbd45c3ec8) |
| Tests | 33 Aiken checks, 7 off-chain unit tests, 1 devnet end-to-end test |
| Mutation check | 13 of 13 weakened rules caught (`just -f on-chain/Justfile mutate`) |
| Team | lhordkrane |

## Verify in two minutes

Needs Node 22+, [`just`](https://just.systems), Aiken v1.1.24 and Yaci DevKit
0.12 (Linux x64 or macOS arm64). `npx cardano-init doctor` checks them and
prints the install command for anything missing.

```bash
just build                                # aiken build + off-chain + frontend
just test                                 # 33 Aiken checks, unit tests, then a throwaway Yaci devnet
CARDANO_INIT_REQUIRE_DEVNET=1 just test   # same, but fails instead of skipping if the devnet is not up
just -f on-chain/Justfile mutate          # breaks each validator rule in turn; a test must catch it
```

The devnet test (`off-chain/src/contract.integration.test.ts`) runs the whole
story on a real local chain:

| Step | Who | Expected | Result |
| --- | --- | --- | --- |
| Lock 3 periods × 5 ADA, period 1 open | subscriber | 15 ADA at the script | passes |
| Pull 2 periods at once (hand-built tx) | merchant | **rejected**: `script evaluation failed` | rejected |
| Pull period 1 | merchant | 10 ADA stays locked, same datum | passes |
| Pull again before period 2 | merchant | **refused**: nothing to pull | refused |
| Cancel after period 2 opens | subscriber | merchant gets 5 ADA in a tagged output, subscriber the rest | passes |

## Try it on preprod

You need a Cardano wallet (Lace, Eternl) on **Preprod** with test ADA from the
[faucet](https://docs.cardano.org/cardano-testnets/tools/faucet). No API key
is required: with none set, the app and CLI use public Koios. For higher
limits, set one preprod key in `frontend/.env.local`: a
[Demeter](https://demeter.run) key (Blockfrost-compatible), a Koios token, or
an existing Blockfrost project id. Blockfrost stopped new sign-ups on
1 December 2026 and closes preprod on 30 December.

```bash
cp frontend/.env.example frontend/.env.local   # optional: add a Demeter, Koios or Blockfrost key
just frontend                                  # http://localhost:5173
```

1. Connect as the **merchant**, open **I get paid**, set a plan (pick "minute
   (demo)" to watch periods open live) and copy the checkout link.
2. Open the link with a **second wallet**, review the terms and press
   **Subscribe**.
3. Back as the merchant, press **Pull** when a period is ready.
4. As the subscriber, press **Cancel**: the merchant is paid what it earned and
   the rest returns to you.

| Merchant dashboard | Checkout link | Subscriber |
| --- | --- | --- |
| ![](docs/merchant.png) | ![](docs/checkout.png) | ![](docs/subscriber.png) |

_Screenshots are the real UI rendered with a test wallet against fixture
subscriptions encoded by the off-chain library._ Each period is a tile: teal is
paid, amber is ready to pull, outlined is not open yet.

The same actions are in the CLI (`off-chain/.env.example` explains the keys):

```bash
just -f off-chain/Justfile new-wallet                       # throwaway mnemonic
just deploy                                                 # publish the validator as a reference script
just -f off-chain/Justfile subscribe <merchant_addr> 5 60 3 # 5 ADA every 60 s, 3 periods
just -f off-chain/Justfile list
just -f off-chain/Justfile pull <txhash#index>
just -f off-chain/Justfile cancel <txhash#index>
```

## What is ContractsLibrary, and what is new

Recur uses ContractsLibrary in the "compose" layer: it imports the library's
building blocks and adds a contract the library does not have (its catalog has
vesting, DAO, settings, smart wallet and event-triggered assets, but no
subscription or escrow).

| From ContractsLibrary (unchanged dependency) | Built for this hackathon |
| --- | --- |
| `contracts_library/authorization` (Aiken): pluggable `Credential` check, so subscriber and merchant can each be a key, a multisig, a DAO or a smart wallet | `on-chain/lib/recur/billing.ak`: stepped per-period schedule, `Pull` and `Cancel` rules |
| `@contracts-library/meshjs`: `authorizationParts`, `credentialToData`, `addressToData` | `on-chain/validators/subscription.ak`: validator and 33 tests, one per invariant |
| Pattern adapted, not copied: linear vesting's continuation rule (k separate, clean, same-address-and-datum outputs) | `off-chain/src/contract.ts`: subscribe / list / pull / cancel builders, CLI, devnet test |
| | `frontend/`: checkout links and dashboards; `spec/subscription.md`; the mutation check |

Without the library's authorization, a merchant could only be a single key.
With it, a business can bill into a multisig treasury or a smart wallet with no
change to Recur.

Dependencies: `contracts-library-aiken v0.2.0` (in `on-chain/aiken.toml`) and
`@contracts-library/meshjs 0.2.0` (in `off-chain/package.json`). The scaffold
is the first commit (`chore: scaffold project with cardano-init`).

## How it works

One UTxO per subscription, with an immutable inline datum:

```
SubscriptionDatum { subscriber, merchant: Credential, merchant_address,
                    policy, name, amount, period_ms, start, periods }
```

Billing is prepaid: period `i` opens at `start + (i-1)·period_ms`. At time `t`
the amount that must stay locked is `amount · (periods − opened(t))`. Nothing
is counted on-chain: what the merchant has taken follows from what is left.

- **Pull** (merchant): spends the UTxO and must recreate it with at least the
  locked amount. `t` is the validity range's **lower** bound, so a merchant
  cannot pull early by choosing the range.
- **Cancel** (subscriber): must pay the merchant what it earned and has not
  pulled, in an output tagged with the cancelled UTxO's reference. `t` is the
  **upper** bound, so a subscriber cannot dodge a period that opens before the
  transaction lands.

Works for ADA or any native token (stablecoins included). Full rules, state
model and threat model: [`spec/subscription.md`](spec/subscription.md).

## Security

Every invariant in the spec has a test named after it (`i1_…` to `i11_…` in
`on-chain/validators/subscription.ak`):

| # | Attack or failure | Defence |
| --- | --- | --- |
| I1 / I7 | Someone else pulls or cancels | library `authorization` on merchant / subscriber |
| I2 / I3 | Merchant pulls early, or backdates the tx | remainder check at the lower bound |
| I4 | Two identical subscriptions merged to free one's funds | `k` separate continuations |
| I5 / I6 | Continuation moved, re-staked, datum changed, junk tokens or a reference script added | exact address + datum, clean value |
| I8 / I9 | Subscriber underpays or dodges an opening period on cancel | owed amount at the latest reachable time (exclusive upper bound − 1 ms) |
| I10 | One merchant payment settles two cancellations (double satisfaction) | output tagged with the spent `OutputReference` |
| I11 | A malformed lock traps funds or lets the merchant sweep them | Cancel always open; Pull requires a well-formed datum |

`on-chain/scripts/mutate.py` removes or weakens each of these checks in turn
and runs `aiken check`. All 13 mutations make a test fail.

## Real, simplified, and not done

| Piece | Status |
| --- | --- |
| Validator, rules, tests | Real; run with `just test` |
| End-to-end flow | Real, on a local Yaci devnet |
| Preprod deployment | Script address fixed by the hash above; reference-script tx deployed (linked above) |
| Frontend | Real, preprod-only; tested in a headless browser with a test wallet |
| Plan names | Off-chain only (in the checkout link); the chain stores amount and schedule |
| Top-ups and plan changes | Not built: cancel and resubscribe |
| Audit | None. An independent adversarial review found no theft path and two low-severity issues, both fixed (see `spec/subscription.md`, Review) |
| Lock validation | Not checked on-chain (as in the library's vesting); the builder refuses bad schedules |

## Project layout

```
on-chain/    Aiken validator (validators/), logic (lib/recur/), mutation check (scripts/)
off-chain/   MeshJS builders, CLI, unit + devnet tests
frontend/    Vite + React app (`just frontend`)
devnet/      Yaci DevKit harness from cardano-init
spec/        Protocol specification and threat model
blueprint/   CIP-57 blueprint written by `aiken build`
```

## Business model

A small fee on each pull, or a hosted checkout widget for merchants: Stripe
Billing for Cardano. See the pitch in [`docs/pitch.pdf`](docs/pitch.pdf) once
published.

---

Cardano DevX Hackathon, December 2026. Scaffolded with
[cardano-init](https://github.com/input-output-hk/cardano-init), built on
[ContractsLibrary](https://github.com/input-output-hk/contracts-library).
Licensed Apache-2.0, as declared in `on-chain/aiken.toml`.
