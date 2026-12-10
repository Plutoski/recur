//// Recur subscription logic. See `spec/subscription.md`.
////
//// Composes ContractsLibrary: authorization is the library's pluggable
//// `Credential` check, and the continuation rule (k separate, clean,
//// same-address-and-datum outputs) follows the library's linear-vesting
//// `remainders_preserved` pattern, adapted to a stepped per-period schedule.

use aiken/collection/list
use aiken/interval.{Finite}
use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{
  Datum, InlineDatum, Input, Output, OutputReference, Transaction, ValidityRange,
}
use contracts_library/authorization

/// Immutable subscription state. Times are POSIX milliseconds.
pub type SubscriptionDatum {
  subscriber: Credential,
  merchant: Credential,
  merchant_address: Address,
  policy: PolicyId,
  name: AssetName,
  amount: Int,
  period_ms: Int,
  start: Int,
  periods: Int,
}

pub type SubscriptionRedeemer {
  Pull
  Cancel
}

/// `amount`, `period_ms` and `periods` are all positive.
pub fn well_formed(d: SubscriptionDatum) -> Bool {
  d.amount > 0 && d.period_ms > 0 && d.periods > 0
}

/// Periods opened by time `t`. Prepaid: period 1 opens at `start`.
/// Assumes `well_formed(d)`.
pub fn opened_periods(d: SubscriptionDatum, t: Int) -> Int {
  if t < d.start {
    0
  } else {
    let n = ( t - d.start ) / d.period_ms + 1
    if n > d.periods {
      d.periods
    } else {
      n
    }
  }
}

/// Quantity that must stay locked at time `t`.
pub fn required(d: SubscriptionDatum, t: Int) -> Int {
  d.amount * ( d.periods - opened_periods(d, t) )
}

/// Earned by the merchant and still held in a UTxO holding `quantity`.
pub fn owed(d: SubscriptionDatum, quantity: Int, t: Int) -> Int {
  let total = d.amount * d.periods
  let held = if quantity < total {
    quantity
  } else {
    total
  }
  let o = held - required(d, t)
  if o > 0 {
    o
  } else {
    0
  }
}

/// Full validation of a `Pull`. `own_input` is the spent subscription UTxO.
pub fn validate_pull(
  d: SubscriptionDatum,
  own_input: Output,
  tx: Transaction,
) -> Bool {
  let  
      Transaction {
        inputs,
        outputs,
        validity_range,
        extra_signatories,
        withdrawals,
        ..
      }
    = tx
  // P1
  expect authorization.is_authorized(d.merchant, extra_signatories, withdrawals)
  // P2
  expect well_formed(d)
  expect InlineDatum(_) = own_input.datum
  // Earliest possible inclusion time (an exclusive bound adds 1 ms).
  let t = earliest(validity_range)
  let still_locked = required(d, t)
  // P4
  if still_locked <= 0 {
    True
  } else {
    // P3
    let k = count_instances(inputs, own_input.address, own_input.datum)
    let continuations = list.filter(
      outputs,
      fn(o) { same_instance(o, own_input.address, own_input.datum) },
    )
    list.length(continuations) >= k && list.all(
      continuations,
      fn(o) {
        is_clean(o, d) && assets.quantity_of(o.value, d.policy, d.name) >= still_locked
      },
    )
  }
}

/// Full validation of a `Cancel`. `own_ref` / `own_input` are the spent UTxO.
pub fn validate_cancel(
  d: SubscriptionDatum,
  own_ref: OutputReference,
  own_input: Output,
  tx: Transaction,
) -> Bool {
  let  
      Transaction {
        outputs,
        validity_range,
        extra_signatories,
        withdrawals,
        ..
      }
    = tx
  // C1
  expect
    authorization.is_authorized(d.subscriber, extra_signatories, withdrawals)
  // C3
  if !well_formed(d) {
    True
  } else {
    // Latest possible inclusion time. The ledger gives Plutus V3 an exclusive
    // upper bound (invalid-hereafter), so the last reachable ms is one less.
    let t = latest(validity_range)
    let due = owed(d, assets.quantity_of(own_input.value, d.policy, d.name), t)
    // C2
    due == 0 || list.any(
      outputs,
      fn(o) {
        o.address == d.merchant_address && o.datum == InlineDatum(own_ref) && assets.quantity_of(
          o.value,
          d.policy,
          d.name,
        ) >= due
      },
    )
  }
}

/// Earliest time the transaction can be valid at. Fails on an open bound.
pub fn earliest(range: ValidityRange) -> Int {
  expect Finite(lo) = range.lower_bound.bound_type
  if range.lower_bound.is_inclusive {
    lo
  } else {
    lo + 1
  }
}

/// Latest time the transaction can be valid at. Fails on an open bound.
pub fn latest(range: ValidityRange) -> Int {
  expect Finite(hi) = range.upper_bound.bound_type
  if range.upper_bound.is_inclusive {
    hi
  } else {
    hi - 1
  }
}

fn same_instance(o: Output, address: Address, datum: Datum) -> Bool {
  o.address == address && o.datum == datum
}

fn count_instances(inputs: List<Input>, address: Address, datum: Datum) -> Int {
  list.count(inputs, fn(i) { same_instance(i.output, address, datum) })
}

/// Only ada and the subscription asset, and no reference script.
fn is_clean(o: Output, d: SubscriptionDatum) -> Bool {
  o.reference_script == None && list.all(
    assets.flatten(o.value),
    fn(entry) {
      let (policy, name, _) = entry
      policy == assets.ada_policy_id || policy == d.policy && name == d.name
    },
  )
}
