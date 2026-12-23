# EvalNet frozen interfaces (IF-1 … IF-6)

Frozen 21 Dec 2026 (T0). Changes only via a PR that touches this file, reviewed by every lane affected.
Items marked **TBC(T1-H1)** are confirmed or corrected by the ZK spike and then frozen.

## 0. Common encodings

| Thing | Encoding |
|---|---|
| 32-byte hash / field element in JSON | `0x` + 64 lowercase hex chars |
| `case_id` | u64. JSON: decimal **string** (no float loss). Soroban: `u64`. EVM: `uint64`. Circuit: field element `case_id` (< 2^64, so always canonical). CaseManager numbers cases from its deployment ledger, so ids (and the nullifiers derived from them) are not reused by a later deployment |
| Amounts | i128 in token base units. JSON: decimal string |
| Field element bytes | 32 bytes big-endian, must be `< r` (BN254 scalar modulus). Non-canonical inputs are rejected, never reduced |
| Booleans in circuits | `0` / `1` field elements |
| Time | Stellar ledgers (u32) on-chain; Unix seconds (integer) in JSON |

Enums (same numeric codes everywhere):

| Enum | Values |
|---|---|
| `Tier` | `low`=1 (n=4,f=1), `medium`=2 (n=7,f=2, default), `high`=3 (n=10,f=3) |
| `Outcome` | `PASS`=1, `FAIL`=2, `INCONCLUSIVE`=3 (0 is invalid) |
| `Chain` | `stellar-testnet`=1, `base-sepolia`=2, `solana-devnet`=3, `web2`=4 |
| `Party` | `buyer`=1, `gateway`=2 |
| `Phase` | `Seeding`=1, `Bonding`=2, `Committing`=3, `Revealing`=4, `Finalized`=5, `Cancelled`=6 |

BFT: `f = n_f(tier)`, threshold `t = 2f+1`. `abstain = n − approve − reject` (members that did not reveal). Family cap = f.

---

## IF-1 Verdict attestation

```json
{
  "v": 1,
  "case_id": "42",
  "job_ref": {"chain": "base-sepolia", "contract": "0xabc…", "job_id": "7"},
  "spec_hash": "0x…",
  "deliverable_hash": "0x…",
  "tier": "medium",
  "outcome": "PASS",
  "counts": {"approve": 5, "reject": 1, "abstain": 1},
  "stellar": {"network": "testnet", "contract": "C…", "ledger": 123456, "tx_hash": "…"},
  "issued_at": 1766300000,
  "sig": {"ed25519": "0x…", "secp256k1": "0x…", "ed25519_pk": "0x…", "secp256k1_addr": "0x…"}
}
```

Rules
- `job_ref.contract`: EVM → lowercase `0x` address; Solana → base58 program id; Stellar → `C…` strkey; Web2 → gateway origin, e.g. `https://gw.example`.
- `job_ref.job_id`: decimal string for EVM/Solana/Stellar; opaque string ≤ 64 bytes for Web2.
- `stellar.tx_hash`: 64 lowercase hex chars, no `0x` (Stellar convention).
- The **signed body** is the attestation with the `sig` key removed.

**ed25519 / Solana / Web2 digest**
1. Canonical JSON (RFC 8785 JCS: keys sorted by UTF-16 code units, no whitespace, UTF-8, integers only).
2. `digest = sha256("EvalNet/attestation/v1\n" || jcs_bytes)`.
3. `sig.ed25519 = ed25519_sign(relayer_ed25519_sk, digest)` (64 bytes). Solana verifies the same 32-byte `digest` message via the Ed25519 program.

**secp256k1 / EVM digest**
```solidity
bytes32 structHash = keccak256(abi.encode(
  keccak256("EvalNet/attestation/v1"),
  uint8(v),               // 1
  uint64(case_id),
  uint8(chain),           // Chain enum
  keccak256(bytes(job_ref.contract)),   // the exact JSON string, lowercase for EVM
  keccak256(bytes(job_ref.job_id)),
  bytes32(spec_hash),
  bytes32(deliverable_hash),
  uint8(tier),
  uint8(outcome),
  uint16(approve), uint16(reject), uint16(abstain),
  uint32(stellar.ledger),
  bytes32(stellar_tx_hash),
  uint64(issued_at)
));
digest = toEthSignedMessageHash(structHash)   // "\x19Ethereum Signed Message:\n32" || structHash
```
`sig.secp256k1` = 65 bytes `r||s||v` (v ∈ {27,28}), low-s. Verified with OpenZeppelin `ECDSA.recover`.
Fields not in the EVM digest (`stellar.network`, `stellar.contract`) are fixed per deployment and checked by configuration.

**Consistency rules** (part of the schema): `approve + reject + abstain == n(tier)`; `outcome == PASS` iff `approve ≥ 2f+1`, `FAIL` iff `reject ≥ 2f+1`, else `INCONCLUSIVE`.

**`verify-attestation`** (packages/attestation) accepts iff: schema valid; both signatures valid for the **configured trusted keys** (the keys embedded in `sig` are informational only and must equal the configured ones; verifying without configured keys is an error); and (when checked through the gateway or `pnpm demo`) `stellar.contract` is a known CaseManager whose `get_case` matches `outcome`, `counts.approve` and `counts.reject`, and the case's `spec_hash`/`deliverable_hash`/`job_ref`/`tier` match.

---

## IF-2 Soroban ABI (EvaluatorRegistry, CaseManager, Groth16Verifier)

Types
```rust
#[contracttype] pub struct JobRef { pub chain: u32, pub contract: String, pub job_id: String }
#[contracttype] pub struct Groth16Proof { pub a: BytesN<64>, pub b: BytesN<128>, pub c: BytesN<64> }
// G1 = x||y, G2 = x.c1||x.c0||y.c1||y.c0, each coord 32 B big-endian (EIP-197 order). CONFIRMED T1-H1 on testnet (snarkjs pi_b is [[c0,c1],[c0,c1]]: swap needed).
#[contracttype] pub struct CaseView {
  pub case_id: u64, pub job_ref: JobRef, pub spec_hash: BytesN<32>, pub deliverable_hash: BytesN<32>,
  pub tier: u32, pub phase: u32, pub members: Vec<Address>, pub committee_root: BytesN<32>,
  pub deadlines: Deadlines, pub approve: u32, pub reject: u32, pub outcome: u32, // 0 until finalized
  pub bond: i128, pub fee: i128, pub per_winner_payout: i128, // 0 until finalized; the claim proof's public amount (added 21 Dec, I-1)
}
#[contracttype] pub struct Deadlines { pub seed: u32, pub bond: u32, pub commit: u32, pub reveal: u32, pub claim: u32 }
```

EvaluatorRegistry
```rust
fn init(e, admin: Address, stake_token: Address, min_stake: i128, exit_delay_ledgers: u32);
fn register(e, operator: Address, stake: i128, id_commit: BytesN<32>, family: Symbol, x25519_pk: BytesN<32>, endpoint: String); // operator.require_auth
fn top_up(e, operator: Address, amount: i128);
fn request_exit(e, operator: Address);
fn withdraw_stake(e, operator: Address);       // after exit_delay and no open case
fn get_evaluator(e, operator: Address) -> EvaluatorView; // {stake, id_commit, family, x25519_pk, endpoint, status, strikes}
fn eligible(e) -> Vec<Address>;
```

CaseManager
```rust
fn __constructor(e, admin: Address, registry: Address, verifier: Address, fee_token: Address, gateway: Address, escrow: Address, treasury: Address, payout_pool: Address, bond_amount: i128);
fn open_case(e, caller: Address, job_ref: JobRef, spec_hash: BytesN<32>, deliverable_hash: BytesN<32>,
             tier: u32, fee: i128, buyer_seed_commit: BytesN<32>, gateway_seed_commit: BytesN<32>) -> u64;
             // caller ∈ {gateway, escrow}, require_auth; fee transferred in
             // one case per job_ref: DuplicateJob = 22, unless the previous case was cancelled
fn reveal_seed(e, case_id: u64, party: u32, salt: BytesN<32>);   // commit = sha256(salt); draws committee when both are in
fn post_bond(e, case_id: u64, operator: Address);                // operator.require_auth; amount = case.bond
fn commit_ballot(e, case_id: u64, nullifier: BytesN<32>, vote_commit: BytesN<32>, proof: Groth16Proof); // no auth: proof is the auth
fn reveal_ballot(e, case_id: u64, nullifier: BytesN<32>, vote: u32, salt: BytesN<32>);
fn finalize(e, case_id: u64) -> u32;                             // anyone, after reveal deadline or when all revealed
fn claim(e, case_id: u64, nullifier: BytesN<32>, note_commit: BytesN<32>, proof: Groth16Proof); // moves the payout into PayoutPool as note_commit
fn get_case(e, case_id: u64) -> CaseView;
```
- Seed salts: `buyer_seed_commit = sha256(buyer_salt)`; `seed = Poseidon(fr(buyer_salt), fr(gateway_salt), fr(prng_u256))` where `fr(x)` = 32 bytes with the top 3 bits cleared (fits < r). Who holds each salt (frozen 21 Dec):
  - **Web2 / Base / Solana** (`caller = gateway`): party 1 is the buyer's salt, which the client may commit itself; otherwise the gateway generates it on the buyer's behalf. Party 2 is the gateway.
  - **Stellar-native** (`caller = escrow`): party 1 is the client (buyer), committed at `fund`. Party 2 is the **provider (seller)**, committed at `submit`. Opposing interests, no gateway involved. `reveal_seed` needs no auth because knowing the salt preimage is the auth.
- Withholding: if the seed deadline passes with a salt missing, the case is `Cancelled`, the buyer is refunded; a missing gateway salt slashes the gateway operator bond.

Events (topics → data)
| Topics | Data |
|---|---|
| `("case","opened")` | `(case_id, job_ref, tier)` |
| `("case","selected")` | `(case_id, members: Vec<Address>, committee_root)` |
| `("case","bonded")` | `(case_id, operator)` |
| `("ballot","committed")` | `(case_id, nullifier)` |
| `("ballot","revealed")` | `(case_id, nullifier, vote)` |
| `("case","verdict")` | `(case_id, outcome, approve, reject, abstain)` |
| `("case","claimed")` | `(case_id, nullifier)` |
| `("case","cancelled")` | `(case_id, reason: u32)` |

Errors (`#[contracterror]`, shared numbering)
| Code | Name |
|---|---|
| 1 | `AlreadyInitialized` |
| 2 | `NotAuthorized` |
| 3 | `CaseNotFound` |
| 4 | `WrongPhase` |
| 5 | `DeadlinePassed` |
| 6 | `DeadlineNotReached` |
| 7 | `BadSeedReveal` |
| 8 | `NotCommitteeMember` |
| 9 | `AlreadyBonded` |
| 10 | `NullifierUsed` |
| 11 | `InvalidProof` |
| 12 | `NonCanonicalField` |
| 13 | `CommitmentMismatch` |
| 14 | `InvalidVote` |
| 15 | `NotWinner` |
| 16 | `AlreadyClaimed` |
| 17 | `InsufficientEligible` |
| 18 | `FamilyCapUnsatisfiable` |
| 19 | `InsufficientStake` |
| 20 | `ExitPending` |
| 21 | `InvalidTier` |

Groth16Verifier
```rust
fn __constructor(e, admin: Address, ballot_vk: VerificationKey, claim_vk: VerificationKey, withdraw_vk: VerificationKey); // set atomically at deploy (no init front-running)
fn verify(e, circuit: u32 /*1=ballot,2=claim,3=withdraw*/, proof: Groth16Proof, public_inputs: Vec<BytesN<32>>) -> bool;
```

PayoutPool (T3 Option B): claimed payouts become notes that are withdrawn to any address without naming the evaluator or the case.
```rust
fn __constructor(e, admin: Address, verifier: Address, token: Address);
fn set_depositor(e, depositor: Address);   // once, admin; the CaseManager
fn insert(e, note_commit: BytesN<32>, amount: i128) -> u32; // depositor only, after the transfer; returns the leaf index
fn withdraw(e, root: BytesN<32>, note_nullifier: BytesN<32>, recipient: Address, amount: i128, proof: Groth16Proof); // no auth: proof is the auth
fn recipient_hash(e, recipient: Address) -> BytesN<32>;
fn get_root(e) -> BytesN<32>;  fn is_known_root(e, root) -> bool;  // current and 32 latest roots
fn is_spent(e, note_nullifier) -> bool;  fn next_index(e) -> u32;  fn total_notes(e) -> i128;
fn get_leaves(e, start: u32, limit: u32 /*<=100*/) -> Vec<BytesN<32>>;
```
Events: `("note","inserted")` → `(index, note_commit, amount, root)`; `("note","withdrawn")` → `(note_nullifier, amount)`. Errors 101–110 (`PoolError`). Amounts are public, so a withdrawal hides only among notes of the same amount.

Deadlines per tier (ledgers, ~5 s each; demo values, configurable at init)
| Tier | seed | bond | commit | reveal | claim |
|---|---|---|---|---|---|
| low | +24 | +60 | +360 | +120 | +17280 |
| medium | +24 | +60 | +480 | +120 | +17280 |
| high | +24 | +60 | +600 | +120 | +17280 |
Each is relative to the end of the previous phase.

Bond and payout: every member posts `bond` (same for the case). Winners (vote == outcome, or any revealed vote on INCONCLUSIVE) claim `bond + fee_share`, `fee_share = floor(fee_evaluators / winners)`; remainder to treasury. Non-revealers' bonds and losers' bonds go to treasury. On INCONCLUSIVE the buyer's job escrow is refunded; the evaluation fee is still spent.

---

## IF-3 Circuit public inputs and Poseidon

Poseidon: circomlib BN254 Poseidon (`circomlibjs.buildPoseidon`), t = inputs + 1, full rounds 8, partial rounds per circomlib table (t=2:56, t=3:57, t=4:56). **CONFIRMED T1-H1:** the `soroban-poseidon` crate (v30.0.0, host `poseidon_permutation`, circomlib parameters) equals circomlibjs on 12 vectors (1–3 inputs incl. 0 and r−1), in unit tests and on testnet. It rejects inputs ≥ r.

| Value | Definition |
|---|---|
| `id_commit` | `Poseidon(sk)` |
| `nullifier` | `Poseidon(sk, case_id)` |
| `vote_commit` | `Poseidon(vote, salt, nullifier)` |
| `committee_root` | Poseidon binary Merkle, depth 4, `node = Poseidon(left, right)`, leaves = members' `id_commit` in `members[]` order, empty leaves = `0` |
| `note_commit` | `Poseidon(note_secret, amount, nullifier)` (amount = per-winner payout) |

Ballot circuit public inputs, in this order: `[case_id, committee_root, nullifier, vote_commit]`
Private: `sk, path_elements[4], path_index[4] (bits), vote, salt`.

Withdraw circuit public inputs, in this order: `[root, note_nullifier, recipient, amount]`
Private: `note_secret, ballot_nullifier (the claim's nullifier), path`. Proves `note_commit = Poseidon(note_secret, amount, ballot_nullifier)` is a leaf of the pool's depth-16 tree under `root`, and `note_nullifier = Poseidon(note_secret, ballot_nullifier)`. `recipient = sha256(xdr(address) || xdr(pool address))` with the first byte 0.

Claim circuit public inputs, in this order: `[case_id, nullifier, note_commit, amount]`
Private: `sk, note_secret`. Proves `nullifier = Poseidon(sk, case_id)` and `note_commit = Poseidon(note_secret, amount, nullifier)`.
- `amount` is public (frozen 21 Dec): the contract sets it to the case's `per_winner_payout` and checks the proof against it. Every winner of a case gets the same amount, so it reveals nothing about who voted how.
- Winner check is on-chain: the contract knows each revealed `(nullifier, vote)` from `reveal_ballot` and pays only nullifiers whose vote won (all revealed on INCONCLUSIVE). The proof only shows the submitter knows `sk`, so a relayer can't redirect the note.

### Sortition (CaseManager, deterministic; anyone can recompute it)
- `seed` as in IF-2. For draw `i = 0, 1, 2, …`: `r_i = Poseidon(seed, i)` as a 256-bit big-endian integer; `ticket = r_i mod total_stake_of_remaining`; walk the remaining eligible evaluators in registry order (ascending registration index), subtracting stakes, and pick the one where the ticket lands. Remove the pick and repeat (draw without replacement).
- The draw order is the candidate ranking passed to `case_core::select_with_cap`, which skips family-cap violations. Draw until `n` are selected or none remain (`InsufficientEligible`/`FamilyCapUnsatisfiable`).
- Bond refusers are replaced by continuing the same draw sequence (next `i`).
- `members[]` = selected operators in selection order. `committee_root` uses their `id_commit`s in that order.

Encoding into Soroban: each public input is `BytesN<32>` big-endian, checked `< r` (`NonCanonicalField`), then converted to `Bn254Fr`.

---

## IF-4 Encrypted payload envelope

```json
{
  "v": 1,
  "alg": "x25519-xsalsa20poly1305",
  "ciphertext_cid": "bafy…",
  "content_nonce": "0x…24 bytes",
  "content_key_wrapped": {
    "<member G… address>": {"epk": "0x…32", "nonce": "0x…24", "box": "0x…"}
  },
  "spec_hash": "0x…",
  "deliverable_hash": "0x…"
}
```
- Content = UTF-8 JSON `{"brief": <IF-5 brief>, "deliverable": {"mime": "...", "bytes_b64": "..."}}`, sealed with `secretbox(content_key, content_nonce)` (tweetnacl).
- `content_key` (32 random bytes) wrapped per member with `nacl.box` from a fresh ephemeral key `epk` to the member's registry `x25519_pk`.
- `spec_hash = sha256(JCS(brief))`; `deliverable_hash = sha256(deliverable raw bytes)`. Nodes recompute both after decrypting and vote reject (all criteria fail, evidence `"hash mismatch"`) on mismatch.
- The envelope itself is pinned to IPFS; its CID is delivered off-chain via `GET /v1/cases/:case_id/envelope` on the gateway (and later in an event).

---

## IF-5 Brief and evaluator output

Brief
```json
{
  "v": 1,
  "title": "string",
  "criteria": [
    {"id": "c1", "text": "Returns valid JSON matching schema S", "must": true, "check": "mech",
     "mech_spec": {"kind": "json_schema", "schema": {}}},
    {"id": "c2", "text": "Covers all 5 listed competitors", "must": true, "check": "llm"}
  ],
  "format": {"mime": ["application/json"], "max_bytes": 1048576},
  "deadline": 1766400000
}
```
`mech_spec.kind` ∈ `mime` | `max_bytes` | `json_schema` | `regex` | `contains` | `test_cmd` (sandboxed, phase 2 for untrusted code).

Evaluator output
```json
{
  "v": 1,
  "case_id": "42",
  "per_criterion": [{"id": "c1", "pass": true, "evidence": "≤ 500 chars"}],
  "vote": 1,
  "model": {"family": "claude", "id": "claude-sonnet-5-5"}
}
```
`vote = 1` (approve) iff every `must:true` criterion passes; else `0`. Format violations (mime, max_bytes, deadline) fail all criteria.

---

## IF-6 Gateway API and MCP tools

REST
| Route | Body / result |
|---|---|
| `POST /v1/evaluations` | Body `{brief, deliverable?: {mime, bytes_b64}, deliverable_url?, tier?: "low"\|"medium"\|"high", callback_url?, job_ref?, buyer_seed_commit?}`. No payment → `402` with x402 `PaymentRequired` (scheme `exact`, network `stellar:testnet`, asset USDC SAC, `amount` per tier). Paid → `202 {case_id, status:"opened", spec_hash, deliverable_hash, stellar:{contract, tx_hash}}`. If the case could not be opened at once, `202 {status:"pending_open", request_id, ...}`: the gateway keeps trying, so poll with the `request_id` until `case_id` appears |
| `GET /v1/evaluations/:case_id` | `200 {case_id, phase, outcome?, counts?, attestation?, settlement?}`; also accepts the `request_id` or `job_id` of a paid request, with `{status, case_id?, tx_hash?}` |
| `POST /v1/cases/:case_id/content` | Body `{brief, deliverable}`, free. Stellar escrow jobs only (see below) → `200 {case_id, status:"accepted"}` |
| `GET /v1/cases/:case_id/envelope` | `200 IF-4` (members only see their wrapped key work) |
| `GET /v1/attestation/keys` | `200 {ed25519_pk, secp256k1_addr}` |
| `POST /v1/attestations/verify` | Body IF-1 → `200 {valid: bool, reasons: [string], onchain: "match"\|"mismatch"\|"unavailable"\|"not_checked"}`. `valid` with `unavailable` means only the signatures were checked |
| `GET /v1/info` | Public contracts, evaluators and attestation keys |
| `GET /v1/cases` | `200 {cases: [...]}`, newest first, at most 200 |
| `GET /v1/samples`, `POST /v1/samples` `{sample: "good"\|"bad"}`, `GET /v1/samples/:id` | "Try a case": runs a sample escrow job on testnet, one at a time, and reports its steps. Only with `TRY_SAMPLES=1`, and only for callers on the same machine |
| `GET /v1/live` | The last cross-chain run (`deployments/live-run.json`, written by `agents:live`): `200 {started_at, faulty_judge, note?, lanes: [{id, place, buyer, seller, title, criteria, work, status, steps: [{text, at, url?}], case_id?}]}`, `404` if there is none. `status`: `running`, `paid`, `refunded`, `passed`, `rejected`, `inconclusive` or `failed` |
| `GET /v1/cases/:case_id` | Public history of one case from its events, with its attestation when there is one |

Fees per tier (USDC base units, 7 decimals on Stellar): low `5000000` (0.5), medium `10000000` (1.0), high `15000000` (1.5).

Webhook: `POST callback_url` with body `{"event": "verdict", "attestation": IF-1}` and header `X-EvalNet-Signature: <hex ed25519 over sha256 of raw body>`. Up to 6 attempts with backoff. `callback_url` must be https on port 443 at a public address; redirects are not followed.

`job_ref.job_id` (`[A-Za-z0-9][A-Za-z0-9._:-]{0,63}`) names one evaluation: repeating a request returns the same evaluation without charging again, reusing the id for other content is `bad_request`. For these web2 jobs `job_ref.contract` on-chain is always the gateway's configured `PUBLIC_ORIGIN`.

**Base jobs (ERC-8183).** `job_ref = {chain: "base-sepolia", contract, job_id, submit_tx, delivery_tx?}`: the lowercase address of our commerce contract, the decimal job id, and the transaction in which the provider submitted. Before asking for payment the gateway checks on-chain that:
- the job is `Submitted` and names our `EvalNetEvaluator` as evaluator;
- its `description` contains `evalnet-spec:<spec_hash>` exactly once (`spec_hash` as in IF-4). The client writes it when creating the job, so nobody can have the work judged against another brief;
- `submit_tx` submitted exactly this deliverable's hash;
- `expiredAt` leaves time for every phase of the tier plus 10 minutes;
- if the `description` contains `evalnet-seller:solana-devnet:<address>`, the seller works from Solana: see below.

The `402` for a Base job offers a second way to pay: USDC on Base Sepolia (network `eip155:84532`, 6 decimals, so low is `500000`), to the gateway's settler account. If the Base facilitator is down, only Stellar is offered.

**Sellers on Solana.** The client names the seller's Solana address in the job's `description`, exactly once. The seller then signs its delivery on Solana devnet: a transaction with one SPL Memo instruction (program `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) whose text is `evalnet-delivery:base-sepolia:<contract>:<job_id>:<deliverable_hash>`. `job_ref.delivery_tx` is its signature (base58). The gateway requires that the transaction is finalized, succeeded, was signed by the named address and carries exactly this memo. The escrow stays on Base, so the seller also needs a Base account, which submits there and receives the payout. No verdict is checked on Solana.

**Buyers on Stellar and Solana.** Two more escrows hold Circle's USDC on the buyer's chain and pay a seller on any of the three. In both, `job_ref = {chain, contract, job_id}`:

| `chain` | `contract` | Budget | Verdict |
|---|---|---|---|
| `stellar-testnet` | our `UsdcEscrow` | 7 decimals | `settle` reads it from `CaseManager`; no signature is involved |
| `solana-devnet` | our escrow program | 6 decimals | `settle` needs the IF-1 ed25519 signature of the key the job names |

The job itself stores both hashes, the tier and the payout, so there is nothing else to send. Before asking for payment the gateway checks that the job is submitted, that both hashes and the tier are those of the request, that the deadline leaves time (as on Base) and, on Solana, that the job names our key and holds Circle's USDC. The payout can never change once the job exists.

- `UsdcEscrow` (Soroban): `create_job(client, provider, payout, budget, expires_at, spec_hash, tier) -> u64` takes the money; `submit(job_id, deliverable_hash)` by the provider; `settle(job_id, case_id)` by anyone, if that case is about this contract, job, hashes and tier; `forward(job_id)` by anyone; `forward_with_max_fee(job_id, max_fee)` by the provider; `refund(job_id)` by anyone from `expires_at` on, and only to the client; `get_job(job_id)`. `payout` is `Stellar(Address)` or `Cctp(Destination)`.
- Solana program (Anchor): `create_job(NewJob)`, `submit(deliverable_hash)`, `settle(Verdict)`, `forward(max_fee?)`, `refund()`, with the same meaning. Job account: PDA `["job", id as u64 LE]`; its money: PDA `["vault", job]`. The instruction right before `settle` must be an Ed25519 check of the signature over the IF-1 digest, which the program rebuilds from its own job and the verdict.

In both, a PASS for a seller on another chain leaves the money in the escrow until `forward` sends it through CCTP, and it can no longer be refunded. `provider` is the seller's key on the buyer's chain: it delivers, and cannot redirect the money. FAIL and INCONCLUSIVE refund the client.

The `402` for a Solana job also offers USDC on Solana devnet (network `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`, 6 decimals), to the gateway's account there. If that facilitator is down, only Stellar is offered.

**Sellers paid on another chain (CCTP).** On Base, the escrow pays the job's `provider`. A seller who wants its money elsewhere uses a **seller account** as the provider: a contract made by our `SellerAccounts` factory, from an operator key and a destination `{domain, mintRecipient, destinationCaller, maxFee, hookData}` that can never change. The operator takes and delivers jobs. `forward()`, which anyone may call, burns all the account holds through Circle's CCTP V2 for that destination.

The two other escrows keep the same `Destination` in the job itself. Destinations are the same whatever the buyer's chain:

| Paid on | Domain | `mintRecipient` | `destinationCaller` | `hookData` |
|---|---|---|---|---|
| Solana devnet | 5 | the seller's USDC token account | none | `cctp-forward`, version 0, asking Circle to create that token account and mint |
| Stellar testnet | 27 | Circle's `CctpForwarder` | the same | the seller's address as text, in the `CctpForwarder` format |
| Base Sepolia | 6 | the seller's address | none | `cctp-forward`, version 0, asking Circle to mint |

On Base these jobs use a second commerce contract, whose payment token is Circle's USDC. Both contracts are accepted in `job_ref.contract`. If such a job names a seller on Solana, its provider must be a seller account that pays that same address, or the request gets a 400.

After a PASS is settled the gateway calls `forward`, waits for Circle's attestation and, for Stellar, submits the mint itself; Circle mints on Solana and Base. `GET /v1/evaluations/:case_id` then adds `payout: {state: "pending" | "burned" | "delivered" | "failed", chain, burn_tx?, mint_tx?}`; `chain` is where the seller is paid, and `burn_tx` is on the buyer's chain. The seller receives the budget less CCTP's fee, at most `maxFee`. If the gateway is down, anyone can do these steps.

One evaluation is ever sold per job, whoever pays. Once the verdict is signed the gateway settles the job on the buyer's chain, on Base through `EvalNetEvaluator.settle` (up to 6 attempts with backoff), and `GET /v1/evaluations/:case_id` adds `settlement: {state: "pending"|"settled"|"failed", tx_hash?}`. Anyone holding the attestation can also call `settle` themselves.

**Stellar escrow jobs.** `StellarEscrow` opens and pays the case itself, with no gateway involved. One of the parties then uploads the brief and the deliverable to `POST /v1/cases/:case_id/content`, so that the gateway can encrypt them for the committee. The gateway accepts them only if both hashes match the on-chain case and the case is still `Seeding`. The uploader must reveal its salt **after** the upload is accepted, because the committee's keys are made when both salts are out.

Escrow calls: `create_job(client, provider, budget, expired_at_ledger, spec_hash, tier) -> u64`, `fund(job_id, client, deposit: MuxedAddress, buyer_seed_commit)`, `submit(job_id, provider, deliverable_hash, provider_seed_commit) -> case_id`, `settle(job_id)` (anyone), `claim_refund(job_id)`, `get_job(job_id)`. `deposit` is the job's own address: the escrow's muxed `W…` address with id = `job_id`; any other address fails with `WrongDepositAddress = 23`. Deposit through `fund` only: a plain transfer to a `W…` address reaches the escrow but cannot be credited to a job.

Not built: `deliverable_url`, MPP sessions, MCP over streamable HTTP.

Errors: JSON `{"error": {"code": "string", "message": "string"}}`; codes `bad_request`, `payment_required`, `not_found`, `brief_invalid`, `too_large`, `upstream_unavailable`.

MCP tools (stdio and streamable HTTP)
| Tool | Input | Output |
|---|---|---|
| `request_evaluation` | `{brief, deliverable?, deliverable_url?, tier?}` (payment through the server's configured x402 wallet) | `{case_id, status}` |
| `get_verdict` | `{case_id}` | `{phase, outcome?, counts?, attestation?}` |
| `verify_attestation` | `{attestation}` | `{valid, reasons, onchain}` |
