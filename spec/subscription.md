# Recur: on-chain subscriptions

Recurring payments without a signature per payment. A subscriber locks funds
for a number of billing periods. The merchant pulls one period's payment when
each period opens. The subscriber can cancel at any time and takes back every
period that has not opened yet.

## Actors

| Actor | Authorizes by | Can |
| --- | --- | --- |
| Subscriber | `subscriber: Credential` | lock (off-chain), `Cancel` |
| Merchant | `merchant: Credential` | `Pull` |

Both are ContractsLibrary pluggable credentials
(`contracts_library/authorization`): a key signs, a script (multisig, DAO,
smart wallet) authorizes by running as a withdraw-0 in the same transaction.

## Asset

One asset per subscription, named by `policy` and `name`. ADA is `("", "")`
and is counted in lovelace. Stablecoins and other native tokens work the same
way.

## Datum (immutable)

```
SubscriptionDatum {
  subscriber: Credential,
  merchant: Credential,
  merchant_address: Address,  // where Cancel pays what the merchant has earned
  policy: PolicyId,
  name: AssetName,
  amount: Int,                // per period, > 0
  period_ms: Int,             // > 0
  start: Int,                 // POSIX ms; period 1 opens here
  periods: Int,               // > 0
}
```

The datum is written once at lock time and every continuing output must
reproduce it exactly. Nothing is counted on-chain: how much the merchant has
already taken follows from how much is left in the UTxO.

## Schedule

Billing is prepaid: period `i` (1-based) opens at `start + (i - 1) * period_ms`.

```
opened(t)   = 0                                          if t < start
            = min(periods, (t - start) / period_ms + 1)  otherwise
released(t) = amount * opened(t)
required(t) = amount * periods - released(t)             // must stay locked
```

## Actions

### Pull (merchant)

The merchant takes any amount up to what has been released and not yet taken.
`t` is the earliest moment the transaction can land: the validity range's
**lower** bound, plus 1 ms if that bound is exclusive. An earlier `t` releases less, so the subscriber is never
overcharged by when the merchant submits.

Rules:

- P1. The merchant credential is satisfied.
- P2. The datum is well-formed (`amount`, `period_ms`, `periods` > 0) and inline.
- P3. If `required(t) > 0`, there are at least `k` continuing outputs, where
  `k` is the number of inputs at the same address with the same datum. Each
  one, on its own, holds at least `required(t)` of the asset, sits at the same
  full address (payment and stake credential), carries the same inline datum,
  holds only ada and the subscription asset, and has no reference script.
- P4. If `required(t) == 0`, every period has opened and the merchant may take
  everything.

### Cancel (subscriber)

The subscriber ends the subscription and takes back every unopened period.
The merchant keeps everything already earned. `t` is the **upper** bound of the
validity range, the latest moment the transaction can land. A later `t` earns
the merchant more, so the subscriber cannot dodge a period that opens before
the transaction lands.

```
held = min(quantity of the asset in the spent UTxO, amount * periods)
owed = max(0, held - required(t))      // earned by the merchant, not yet pulled
```

Rules:

- C1. The subscriber credential is satisfied.
- C2. If the datum is well-formed and `owed > 0`, some output pays at least
  `owed` of the asset to `merchant_address` and carries the inline datum
  `OutputReference` of the spent UTxO. The tag ties each payment to exactly one
  cancelled subscription.
- C3. A malformed datum (one that decodes as a `SubscriptionDatum` but has a
  non-positive `amount`, `period_ms` or `periods`) puts no obligation on
  Cancel, so a bad schedule can never trap the subscriber's funds.

## Invariants

| # | Invariant | Enforced by |
| --- | --- | --- |
| I1 | Only the merchant can pull. | P1 |
| I2 | The merchant never takes more than the periods that have opened. | P3 |
| I3 | The merchant cannot pull a period early by choosing the validity range. | P3, lower bound |
| I4 | Two subscriptions spent together cannot be merged to free one's remainder. | P3, `k` continuations |
| I5 | A continuation cannot change address, stake credential, or datum. | P3 |
| I6 | Junk tokens or reference scripts cannot be pushed onto a continuation. | P3, clean output |
| I7 | Only the subscriber can cancel. | C1 |
| I8 | Cancel pays the merchant everything earned and unpulled. | C2 |
| I9 | The subscriber cannot dodge an opening period by choosing the validity range. | C2, upper bound |
| I10 | One merchant payment cannot settle two cancellations (double satisfaction). | C2, tag |
| I11 | A malformed schedule never traps the subscriber's funds. | C3 |

## Threat model and assumptions

- The lock is not checked on-chain. The off-chain `subscribe` builder rejects
  bad schedules and always writes an inline datum. Funds locked with a datum
  hash can be cancelled by the subscriber but never pulled.
- Value beyond `amount * periods` is not schedule-protected: the merchant can
  take surplus on the first pull, and the extra ada needed for min-UTxO is
  unprotected beyond the ledger minimum. The builder locks exactly
  `amount * periods` (plus min-ada for token subscriptions).
- A `Script` credential authorizes by its mere withdrawal being present (see
  the library's `authorization` caution): such a script must check what it
  approves.
- Validity-range bounds are trusted to the ledger's slot-to-time conversion.
- A UTxO sent to the script with **no datum**, or a datum that does not decode
  as a `SubscriptionDatum`, names no owner and is locked forever. Only the
  `subscribe` builder should send funds to the script.
- Cancel tags the merchant's payment with an `OutputReference` inline datum.
  If `merchant_address` is a script that requires a datum of its own shape,
  that payment may be unspendable there. Merchants should receive at a key
  address (or a smart wallet that accepts any datum) and may still authorize
  with a script `merchant` credential.

## Review

An independent adversarial review (December 2026) found no path to steal or
misroute funds. It proved two low-severity issues, both fixed: Cancel treated
the ledger's exclusive upper bound as reachable (now `upper - 1`, tests
`i9_cancel_ending_*`), and the no-datum case is now documented above.
