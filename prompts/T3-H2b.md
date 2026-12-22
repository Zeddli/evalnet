# T3-H2b: connect the PayoutPool to the verifier and CaseManager

Read first: `contracts/payout-pool/src/lib.rs`, `contracts/groth16-verifier/src/lib.rs` and its
tests, `contracts/case-manager/src/lib.rs` (`claim`, `sweep_unclaimed`, constructor),
`contracts/case-manager/tests/{e2e.rs,integration.rs,support/mod.rs}`,
`contracts/stellar-escrow/tests/`, `fixtures/zk/*.json`, `packages/zk/scripts/make-fixtures.ts`,
`packages/zk/src/withdraw.ts`, `circuits/keys/README.md`.

You may edit only: `contracts/{groth16-verifier,case-manager,payout-pool,stellar-escrow}/**`,
`packages/zk/scripts/**`, `fixtures/zk/withdraw-fixture.json` (new). NEVER change
`circuits/keys/*`, `fixtures/zk/ballot-fixture.json` or `fixtures/zk/claim-fixture.json`.

## 1. Verifier: its own withdraw key
Today selector 3 (withdraw) falls back to the CLAIM key. That is a security hole once a pool
exists. Add a third constructor argument `withdraw_vk`, store it under its own key, and make
selector 3 use only that. Test: a valid claim proof with its own public inputs is accepted
under selector 2 and NOT accepted under selector 3, and the reverse for a withdraw proof.

## 2. Withdraw fixture
Add `packages/zk/scripts/make-withdraw-fixture.mjs` (plain node, no tsx: snarkjs hangs under
tsx). It proves with the canonical `circuits/keys/withdraw.{wasm,zkey}` and writes
`fixtures/zk/withdraw-fixture.json` in the same shape as the claim fixture (including
`soroban.vk`). If you cannot run node in your sandbox, write the script, say so, and write the
Rust tests against the fixture shape; the reviewer will generate the file.

## 3. CaseManager pays claims into the pool
- New constructor argument `payout_pool: Address`, placed after `treasury`.
- In `claim`, after the proof is verified and `Claimed` is written: transfer
  `per_winner_payout` of the fee token from this contract to the pool, THEN call
  `pool.insert(note_commit, per_winner_payout)`. Any failure must fail the whole claim.
- If `per_winner_payout` is 0, skip both (nothing to pay) but still mark the claim.
- Remove `DataKey::PayoutNotes`, the `PayoutNote` type and any getter: the pool now holds the
  leaves. `sweep_unclaimed` must still pay the treasury exactly the UNclaimed winners' amounts.
- Use a local `#[contractclient]` trait for the pool, as for the registry and verifier.

## 4. Tests
- Update all constructor callers. Do not weaken or delete existing assertions; where a test
  read PayoutNotes, assert the pool's leaves, `total_notes` and token balance instead.
- `case-manager/tests/e2e.rs`: after the claims, the pool holds winners x payout, the
  CaseManager keeps nothing of the claimed part, and the losers' bonds are in the treasury.
- Tokens are conserved over the whole case (sum of all balances before equals after).
- Double claim still fails and inserts no second leaf; a claim whose pool insert fails (pool
  depositor not set) leaves the claim unclaimed and moves no money.

## Done when
`cargo test --offline --workspace`, `cargo clippy --offline --workspace --all-targets -- -D
warnings` pass and the files you touched are formatted (`cargo fmt -p <crate>`; never `--all`).
Finish with a list of anything you did differently from this spec.
