//// Recur subscription validator: a thin wrapper over `recur/billing`,
//// in the same shape as ContractsLibrary's reference validators.

use aiken/collection/list
use aiken/interval
use cardano/address.{
  Address, Script, VerificationKey, from_script, from_verification_key,
  with_delegation_key,
}
use cardano/assets.{Assets, add, from_asset}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use recur/billing.{
  Cancel, Pull, SubscriptionDatum, SubscriptionRedeemer, opened_periods,
  required, validate_cancel, validate_pull,
}

validator subscription {
  spend(
    datum: Option<SubscriptionDatum>,
    redeemer: SubscriptionRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(d) = datum
    expect Some(own_input) = find_input(self.inputs, own_ref)
    when redeemer is {
      Pull -> validate_pull(d, own_input.output, self)
      Cancel -> validate_cancel(d, own_ref, own_input.output, self)
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------------------------------------------- tests
// One test per invariant in spec/subscription.md. Names start with the
// invariant they cover.

const own_script = #"99999999999999999999999999999999999999999999999999999999"

const subscriber_key =
  #"11111111111111111111111111111111111111111111111111111111"

const merchant_key = #"22222222222222222222222222222222222222222222222222222222"

const merchant_script =
  #"33333333333333333333333333333333333333333333333333333333"

const usd_policy = #"44444444444444444444444444444444444444444444444444444444"

const junk_policy = #"55555555555555555555555555555555555555555555555555555555"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

// 10 USD per period, 3 periods of 1000 ms, starting at 1000.
// Period 1 opens at 1000, period 2 at 2000, period 3 at 3000.
fn sub() -> SubscriptionDatum {
  SubscriptionDatum {
    subscriber: VerificationKey(subscriber_key),
    merchant: VerificationKey(merchant_key),
    merchant_address: from_verification_key(merchant_key),
    policy: usd_policy,
    name: "USD",
    amount: 10,
    period_ms: 1000,
    start: 1000,
    periods: 3,
  }
}

fn usd(q: Int) -> Assets {
  from_asset(usd_policy, "USD", q) |> add("", "", 2_000_000)
}

fn ref(i: Int) -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: i }
}

fn script_address() -> Address {
  from_script(own_script)
}

fn locked(d: SubscriptionDatum, v: Assets, i: Int) -> Input {
  Input {
    output_reference: ref(i),
    output: Output {
      address: script_address(),
      value: v,
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn continuing(d: SubscriptionDatum, v: Assets) -> Output {
  Output {
    address: script_address(),
    value: v,
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn to_merchant(v: Assets, tag: OutputReference) -> Output {
  Output {
    address: from_verification_key(merchant_key),
    value: v,
    datum: InlineDatum(tag),
    reference_script: None,
  }
}

fn pull_tx(
  inputs: List<Input>,
  outputs: List<Output>,
  lo: Int,
  hi: Int,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    validity_range: interval.between(lo, hi),
    extra_signatories: [merchant_key],
  }
}

fn cancel_tx(outputs: List<Output>, lo: Int, hi: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [locked(sub(), usd(30), 0)],
    outputs,
    validity_range: interval.between(lo, hi),
    extra_signatories: [subscriber_key],
  }
}

fn pull(tx: Transaction) -> Bool {
  subscription.spend(Some(sub()), Pull, ref(0), tx)
}

fn cancel(tx: Transaction) -> Bool {
  subscription.spend(Some(sub()), Cancel, ref(0), tx)
}

// --- schedule

test schedule_opens_one_period_per_interval() {
  let d = sub()
  and {
    opened_periods(d, 999) == 0,
    opened_periods(d, 1000) == 1,
    opened_periods(d, 1999) == 1,
    opened_periods(d, 2000) == 2,
    opened_periods(d, 3000) == 3,
    opened_periods(d, 99_000) == 3,
  }
}

test schedule_required_never_increases() {
  let d = sub()
  let times = [0, 500, 999, 1000, 1500, 2000, 2999, 3000, 5000]
  let reqs = list.map(times, fn(t) { required(d, t) })
  expect Some(first) = list.head(reqs)
  let (_, ok) = list.foldl(
    reqs,
    (first, True),
    fn(r, acc) {
      let (prev, good) = acc
      (r, good && r <= prev && r >= 0)
    },
  )
  ok
}

// --- Pull

test pull_first_period_ok() {
  pull(
    pull_tx(
      [locked(sub(), usd(30), 0)],
      [continuing(sub(), usd(20))],
      1000,
      1500,
    ),
  )
}

test pull_second_period_ok() {
  pull(
    pull_tx(
      [locked(sub(), usd(20), 0)],
      [continuing(sub(), usd(10))],
      2000,
      2500,
    ),
  )
}

test pull_last_period_takes_everything() {
  pull(pull_tx([locked(sub(), usd(10), 0)], [], 3000, 3500))
}

test i1_pull_without_merchant_fails() fail {
  let tx = Transaction {
    ..pull_tx(
      [locked(sub(), usd(30), 0)],
      [continuing(sub(), usd(20))],
      1000,
      1500,
    ),
    extra_signatories: [subscriber_key],
  }
  pull(tx)
}

test i1_pull_by_merchant_script_ok() {
  let d = SubscriptionDatum { ..sub(), merchant: Script(merchant_script) }
  let tx = Transaction {
    ..pull_tx([locked(d, usd(30), 0)], [continuing(d, usd(20))], 1000, 1500),
    extra_signatories: [],
    withdrawals: [Pair(Script(merchant_script), 0)],
  }
  subscription.spend(Some(d), Pull, ref(0), tx)
}

test i2_pull_two_periods_early_fails() fail {
  pull(
    pull_tx(
      [locked(sub(), usd(30), 0)],
      [continuing(sub(), usd(10))],
      1000,
      1500,
    ),
  )
}

test i2_pull_before_start_fails() fail {
  pull(
    pull_tx([locked(sub(), usd(30), 0)], [continuing(sub(), usd(20))], 500, 900),
  )
}

test i3_pull_with_open_lower_bound_fails() fail {
  let tx = Transaction {
    ..pull_tx([locked(sub(), usd(30), 0)], [continuing(sub(), usd(20))], 0, 0),
    validity_range: interval.before(5000),
  }
  pull(tx)
}

test i4_pull_merging_two_subscriptions_fails() fail {
  // Two identical subscriptions, one continuation: the second remainder
  // would be freed.
  pull(
    pull_tx(
      [locked(sub(), usd(30), 0), locked(sub(), usd(30), 1)],
      [continuing(sub(), usd(20))],
      1000,
      1500,
    ),
  )
}

test i4_pull_two_subscriptions_kept_apart_ok() {
  pull(
    pull_tx(
      [locked(sub(), usd(30), 0), locked(sub(), usd(30), 1)],
      [continuing(sub(), usd(20)), continuing(sub(), usd(20))],
      1000,
      1500,
    ),
  )
}

test i5_pull_changing_stake_credential_fails() fail {
  let moved = Output {
    ..continuing(sub(), usd(20)),
    address: script_address()
      |> with_delegation_key(merchant_key),
  }
  pull(pull_tx([locked(sub(), usd(30), 0)], [moved], 1000, 1500))
}

test i5_pull_changing_datum_fails() fail {
  let longer = SubscriptionDatum { ..sub(), periods: 30 }
  pull(
    pull_tx(
      [locked(sub(), usd(30), 0)],
      [continuing(longer, usd(20))],
      1000,
      1500,
    ),
  )
}

test i6_pull_adding_junk_token_fails() fail {
  let junk = Output {
    ..continuing(sub(), usd(20)),
    value: usd(20) |> add(junk_policy, "JUNK", 1),
  }
  pull(pull_tx([locked(sub(), usd(30), 0)], [junk], 1000, 1500))
}

test i6_pull_adding_reference_script_fails() fail {
  let with_script = Output {
    ..continuing(sub(), usd(20)),
    reference_script: Some(own_script),
  }
  pull(pull_tx([locked(sub(), usd(30), 0)], [with_script], 1000, 1500))
}

// --- Cancel

test cancel_before_start_needs_no_merchant_payment() {
  cancel(cancel_tx([], 0, 900))
}

test cancel_pays_merchant_opened_period_ok() {
  // Period 1 opened and was never pulled: merchant gets 10, subscriber 20.
  cancel(cancel_tx([to_merchant(usd(10), ref(0))], 1000, 1500))
}

test cancel_after_pulls_owes_nothing_ok() {
  let tx = Transaction {
    ..cancel_tx([], 1000, 1500),
    inputs: [locked(sub(), usd(20), 0)],
  }
  cancel(tx)
}

test i7_cancel_without_subscriber_fails() fail {
  let tx = Transaction {
    ..cancel_tx([to_merchant(usd(10), ref(0))], 1000, 1500),
    extra_signatories: [merchant_key],
  }
  cancel(tx)
}

test i8_cancel_underpaying_merchant_fails() fail {
  cancel(cancel_tx([to_merchant(usd(9), ref(0))], 1000, 1500))
}

test i8_cancel_skipping_merchant_fails() fail {
  cancel(cancel_tx([], 1000, 1500))
}

test i9_cancel_spanning_next_period_owes_both_ok() {
  // The tx may land at 2100, after period 2 opens: merchant is owed 20.
  cancel(cancel_tx([to_merchant(usd(20), ref(0))], 1000, 2100))
}

test i9_cancel_spanning_next_period_paying_one_fails() fail {
  cancel(cancel_tx([to_merchant(usd(10), ref(0))], 1000, 2100))
}

test i9_cancel_with_open_upper_bound_fails() fail {
  let tx = Transaction {
    ..cancel_tx([to_merchant(usd(30), ref(0))], 0, 0),
    validity_range: interval.after(1000),
  }
  cancel(tx)
}

test i10_cancel_payment_tagged_for_other_subscription_fails() fail {
  cancel(cancel_tx([to_merchant(usd(10), ref(7))], 1000, 1500))
}

test i10_cancel_untagged_payment_fails() fail {
  let untagged = Output { ..to_merchant(usd(10), ref(0)), datum: NoDatum }
  cancel(cancel_tx([untagged], 1000, 1500))
}

test i11_cancel_malformed_lock_recovers_everything() {
  let bad = SubscriptionDatum { ..sub(), period_ms: 0 }
  let tx = Transaction {
    ..cancel_tx([], 1000, 1500),
    inputs: [locked(bad, usd(30), 0)],
  }
  subscription.spend(Some(bad), Cancel, ref(0), tx)
}

test i11_pull_malformed_lock_fails() fail {
  let bad = SubscriptionDatum { ..sub(), period_ms: 0 }
  subscription.spend(
    Some(bad),
    Pull,
    ref(0),
    pull_tx([locked(bad, usd(30), 0)], [], 1000, 1500),
  )
}

test i11_pull_negative_amount_lock_fails() fail {
  // Without the well-formed check, a negative amount makes `required` negative
  // and lets the merchant sweep the whole UTxO.
  let bad = SubscriptionDatum { ..sub(), amount: -10 }
  subscription.spend(
    Some(bad),
    Pull,
    ref(0),
    pull_tx([locked(bad, usd(30), 0)], [], 1000, 1500),
  )
}

// --- Exclusive bounds, as the ledger actually passes them (audit A1)

fn ledger_range(lo: Int, hi: Int) -> interval.Interval {
  // [lo, hi): invalid-before inclusive, invalid-hereafter exclusive.
  interval.Interval {
    lower_bound: interval.IntervalBound {
      bound_type: interval.Finite(lo),
      is_inclusive: True,
    },
    upper_bound: interval.IntervalBound {
      bound_type: interval.Finite(hi),
      is_inclusive: False,
    },
  }
}

test i9_cancel_ending_exactly_at_next_period_owes_one_ok() {
  // Valid until 2000 exclusive: the tx lands by 1999, period 2 is not open.
  let tx = Transaction {
    ..cancel_tx([to_merchant(usd(10), ref(0))], 0, 0),
    validity_range: ledger_range(1500, 2000),
  }
  cancel(tx)
}

test i9_cancel_ending_after_next_period_opens_owes_two() fail {
  // Valid until 2001 exclusive: the tx can land at 2000, when period 2 opens.
  let tx = Transaction {
    ..cancel_tx([to_merchant(usd(10), ref(0))], 0, 0),
    validity_range: ledger_range(1500, 2001),
  }
  cancel(tx)
}

test i3_pull_with_exclusive_lower_bound_counts_from_next_ms() {
  // (999, ...]: earliest landing is 1000, when period 1 opens.
  let tx = Transaction {
    ..pull_tx([locked(sub(), usd(30), 0)], [continuing(sub(), usd(20))], 0, 0),
    validity_range: interval.Interval {
      lower_bound: interval.IntervalBound {
        bound_type: interval.Finite(999),
        is_inclusive: False,
      },
      upper_bound: interval.IntervalBound {
        bound_type: interval.PositiveInfinity,
        is_inclusive: True,
      },
    },
  }
  pull(tx)
}
