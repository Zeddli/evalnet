# T3-H2c: private withdrawal in the evaluator node

Read first: `packages/zk/src/withdraw.ts`, `contracts/payout-pool/src/lib.rs`, and in
`services/evaluator`: `src/node/{phase,relayer,prover,keystore,config,register,stellar}.ts`,
`scripts/prove-worker.mjs`, `test/phase.test.ts`, `test/run.test.ts`.

You may edit only `services/evaluator/**`. No new dependencies, no network.

## 1. Prover
Add circuit `withdraw` to `prove-worker.mjs` (artifacts `circuits/keys/withdraw.*`, already in
SHA256SUMS), `prover.ts` (`ProveRequest`, the witness fake). Input: noteSecret, ballotNullifier,
amount, recipient, leaves (decimal strings).

## 2. `src/node/withdraw.ts` and `pnpm -C services/evaluator node:withdraw`
`node:withdraw --to <G… or C… address> [--case <id>] [--max <n>] [--dry-run]`
- Candidates: keystore cases with a real claim (`claim_tx` recorded) and no `withdraw_tx`.
- Read the pool's leaves with `get_leaves` (pages of 100) and its root with `get_root`; rebuild the
  tree with `notePath` and require our root == the contract's root, retrying when a new note
  landed in between. Amount = `per_winner_payout` from `get_case`.
- A note that is not in the pool (older deployment) is reported and skipped, not an error.
- `recipient` public input comes from the contract's `recipient_hash(to)`, and must equal your
  own computation: sha256(xdr(ScAddress ScVal of `to`) || xdr(ScVal of the pool)), first byte 0.
- Before proving, check `is_spent(note_nullifier)`; if already spent, record it and skip.
- Submit `withdraw(root, note_nullifier, recipient, amount, proof)` through the SAME relayer
  submit function as claims. Record `withdraw_tx` in the keystore (extend the schema; old
  files must still load) after success, and save.
- `--dry-run` proves and prints what would be sent, submits nothing.

## 3. Privacy (this is the point of the feature)
- The operator account must never appear: read-only simulations use a random throwaway
  keypair as source, never NODE_SECRET; refuse `--to` equal to the operator's own address.
- Withdraw in random order with a random pause between notes (`--max-delay <s>`, default 120).
- Warn, and require `--allow-small-set`, when fewer than 4 notes in the pool have the same
  amount: count them from `NoteInserted` events if available, otherwise from the leaf count,
  and say which was used.
- Never log a note secret, a ballot nullifier, a leaf index, or which case a withdrawal belongs
  to together with its transaction hash. Print only `withdrew <amount> (tx …)`.

## 4. Config
`PAYOUT_POOL_ID` (contract id), optional: the node runs without it, `node:withdraw` requires it.

## Tests
Fake server/prover/submit as in the existing tests. Cover: happy path; note missing; already
spent; root race then success; recipient-hash mismatch refuses; own address refused; relayer
failure keeps the note withdrawable; a rerun after success does nothing; dry run submits
nothing; small-set refusal; logs contain none of the forbidden values; an old keystore file
loads. One real proof through `prove-worker.mjs` with the canonical keys.
Existing tests must keep passing unweakened.

## Done when
`pnpm -C services/evaluator typecheck`, `lint` and `test` pass (run `pnpm -C packages/zk build`
first); run them. Finish with a list of anything you did differently from this spec.
