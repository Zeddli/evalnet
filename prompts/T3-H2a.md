# T3-H2a: PayoutPool contract

You are implementing one Soroban contract in Rust. Read first:
`contracts/groth16-verifier/src/lib.rs`, `contracts/case-manager/src/lib.rs`
(client traits, `fr_u64`, `i128_be`, `is_canonical`, `poseidon2`, events),
`contracts/case-manager/tests/integration.rs` (test style),
`circuits/withdraw/withdraw.circom`, `packages/zk/src/withdraw.ts`.

Create ONLY these, and add `"contracts/payout-pool"` to the root `Cargo.toml` members:
- `contracts/payout-pool/Cargo.toml` (name `evalnet-payout-pool`, same shape as case-manager's)
- `contracts/payout-pool/src/lib.rs`
- `contracts/payout-pool/tests/pool.rs`

Do not edit any other file. No new dependencies beyond those case-manager uses. No `unsafe`.

## What it does
CaseManager inserts a winner's note commitment and funds it. Later anyone holding a valid
withdraw proof sends that amount to a fresh address, without revealing which note it was.

## Interface
```rust
fn __constructor(e, admin: Address, verifier: Address, token: Address);   // admin.require_auth
fn set_depositor(e, depositor: Address) -> Result<(), PoolError>;          // admin only, ONCE
fn insert(e, note_commit: BytesN<32>, amount: i128) -> Result<u32, PoolError>; // leaf index
fn withdraw(e, root: BytesN<32>, note_nullifier: BytesN<32>, recipient: Address, amount: i128, proof: Groth16Proof) -> Result<(), PoolError>;
fn recipient_hash(e, recipient: Address) -> BytesN<32>;
fn get_root(e) -> BytesN<32>;
fn is_known_root(e, root: BytesN<32>) -> bool;
fn is_spent(e, note_nullifier: BytesN<32>) -> bool;
fn next_index(e) -> u32;
fn get_leaves(e, start: u32, limit: u32) -> Vec<BytesN<32>>;   // limit capped at 100
fn total_notes(e) -> i128;                                      // sum of unspent note amounts
```
`PoolError` is this crate's own `#[contracterror]`, codes from 101:
NotAuthorized, DepositorAlreadySet, DepositorNotSet, InvalidAmount, NonCanonicalField,
TreeFull, Underfunded, UnknownRoot, NoteSpent, InvalidProof.

## Rules (security-critical; each needs a test)
1. `insert`: the stored depositor must `require_auth`. Reject amount <= 0, non-canonical or
   zero `note_commit`. The depositor transfers the tokens BEFORE calling; `insert` moves no
   tokens, but must check `token.balance(pool) >= total_notes + amount`, else `Underfunded`.
2. Tree: Poseidon binary tree, depth 16, `node = Poseidon(left, right)`, empty leaf = 0,
   exactly as `packages/zk/src/withdraw.ts::notePath`. Incremental insertion with a stored
   frontier (filled subtrees). Do not recompute the whole tree. `TreeFull` after 2^16 leaves.
3. Keep the last 32 roots in a ring buffer; a withdraw proof may use any of them. The zero
   value and never-filled slots must never count as a known root.
4. `withdraw` needs NO auth: the proof is the auth. Order of checks: amount > 0; `root` and
   `note_nullifier` canonical; root known; nullifier unspent; proof valid. Then effects
   (mark spent, reduce total_notes with checked arithmetic), THEN the token transfer last.
5. Public inputs, in this order: `[root, note_nullifier, recipient_hash(recipient), amount as
   32-byte big-endian]`, circuit selector 3, through the verifier's `verify`. `Ok(false)` and
   any verifier error both give `InvalidProof`.
6. `recipient_hash` = sha256(xdr(recipient) || xdr(this pool's own address)) with the first
   byte set to 0, so it is always canonical and a proof cannot be replayed on another pool.
7. Storage: config, frontier, roots, next index, totals in instance storage; one persistent
   entry per leaf and per spent nullifier. Never use temporary storage. Never extend TTLs:
   see the module comment of case-manager (rent would land on the relayed caller).
8. Events via `#[contractevent]`: NoteInserted { index, note_commit, amount, root } and
   NoteWithdrawn { note_nullifier, amount }. Do not emit the recipient.

## Tests (`tests/pool.rs`)
Use a small mock verifier contract in the test file that records the public inputs it received
and returns a configurable result. Cover every rule above, plus:
- roots after 1, 2 and 3 inserts equal an independent full-tree computation written in the test;
- a double withdraw fails and moves no money; a failed withdraw changes nothing;
- another caller cannot insert; `set_depositor` works once only;
- a root older than 32 inserts is rejected and the 32 newest are accepted;
- `recipient_hash` differs between two pools and two recipients.

## Done when
`cargo test --offline -p evalnet-payout-pool`, `cargo clippy --offline -p evalnet-payout-pool
--all-targets -- -D warnings` and `cargo fmt -p evalnet-payout-pool --check` all pass. Run them.
Comments: short, explain why, no restating of code. Finish with a list of anything you did
differently from this spec.
