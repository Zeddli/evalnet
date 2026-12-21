# EvalNet: parallel build plan

Companion to `architecture.md` (what we build) and `references.md` (links). Written 21 Dec 2026.

**Deadline:** the DoraHacks countdown says **30 Dec 04:00 UTC+8**, which is 29 Dec 20:00 UTC. The countdown is the official clock.
- Our code freeze: **29 Dec 12:00 UTC+8**.
- The judges score the repo exactly as it stood at the deadline.
- Only work done between 14 and 29 Dec counts.

---

## 1. Rules every person and agent follows

1. **Estimate before starting.** Write it in agent-hours in `task-log.md`. Anything under about 30 minutes: just do it.
2. **Split anything over about 2 hours.**
   - **Half 1** is a real, used building block that makes the rest easy. Never a stub.
   - If there's no natural building block, Half 1 is the **riskiest piece**, done as a spike that lands as real, reusable code.
   - **Half 2** is the rest.
3. **Half 1 lands first.** Push it to `main` as soon as its checks pass, before touching Half 2.
4. **Recurse.**
   - Once Half 1 is on `main`, re-estimate Half 2, and split it again if it's still big.
   - If Half 1 overruns, split Half 1.
5. **Checkpoints, not cancellation.** At each budget boundary (the estimate, then every 2 hours after), the watchdog pushes whatever is green and re-estimates. Nothing is thrown away.
6. **Log everything in `task-log.md`:** first estimate, the split, actual time and lines per half, and the re-estimate after Half 1.
   - Calibration seed: new frameworks run about **2x over**; threading an existing pattern runs **0.5–1x**.
   - The estimates below already include that.

**Git**
- `main` must always pass CI.
- Use short-lived branches named `<lane>/<task>-h1` and `<lane>/<task>-h2`.
- Use squash merges, and keep each PR to one half.

**CI checks:** `cargo test` (contracts), `circuits/test.sh`, `pnpm -r typecheck && pnpm -r test`, `forge test`, `anchor test`. A lane's checks only run when its paths change.

**Secrets:** no keys in git. `.env.example` lists every variable. Testnet keys come from Friendbot, faucets and the OpenZeppelin Channels key generator.

---

## 2. Lanes (5 parallel workstreams)

| Lane | Area | Tasks | Main skills |
|---|---|---|---|
| **A: ZK** | Circuits, verifier, private payouts | T1, T3 | Circom, snarkjs, Soroban (Rust) |
| **B: Soroban** | `case_core`, registry, CaseManager, StellarEscrow | T2, T8 | Rust, soroban-sdk 30 |
| **C: Off-chain** | Evaluator node, gateway (REST + MCP + x402/MPP + IPFS) | T4, T5 | TypeScript, LLM APIs |
| **D: Cross-chain** | Base (ERC-8183 / Virtuals), Solana, CCTP | T6, T7 | Solidity/Foundry, Anchor |
| **E: Integration** | Interfaces, repo/CI, deploy scripts, dashboard, README, demo | T0, T9, I-x | TypeScript, Next.js, writing |

With fewer than 5 people, merge **D into C** and **E into B**. Lane E always has an owner; with no one free, the lead owns it.

---

## 3. Day 0 (21 Dec): freeze the interfaces before anyone starts parallel work

This is **T0**, owned by Lane E with every lane reviewing. Estimate: **2.0h** (split it). It produces `docs/interfaces.md` and shared types in `packages/attestation`.

**T0, Half 1 (1h): the documents themselves**

| ID | Interface | Contents | Used by |
|---|---|---|---|
| IF-1 | Verdict attestation | The JSON from architecture §8. Canonical encoding: sorted keys, UTF-8, `keccak256` for EVM and `sha256` for ed25519. Field order for the EVM `abi.encode`. | C, D, E |
| IF-2 | CaseManager ABI | Function signatures, error codes, events and their topics (below) | A, B, C, D, E |
| IF-3 | Circuit public inputs | Order and encoding of `case_id, committee_root, nullifier, vote_commit` (ballot) and `case_id, nullifier, note_commit` (claim). Poseidon parameters: circomlib BN254, width 3 for 2 inputs and width 4 for 3 inputs, **to be confirmed against the host function in T1-H1**. | A, B, C |
| IF-4 | Encrypted payload envelope | `{v, alg:"x25519-xsalsa20poly1305", content_key_wrapped:{member_id: …}, ciphertext_cid}` | C |
| IF-5 | Brief schema and evaluator output | Brief: `{criteria:[{id, text, must:true|false, check:"llm"|"mech", mech_spec?}], format, max_bytes, deadline}`. Evaluator output: `{per_criterion:[{id, pass, evidence}], vote}` | C, E |
| IF-6 | Gateway API and MCP tools | REST routes, 402 payloads, webhook body, the three MCP tool schemas | C, D, E |

**IF-2 draft (Soroban)**
```rust
// EvaluatorRegistry
fn register(e, operator: Address, stake: i128, id_commit: BytesN<32>, family: Symbol, x25519_pk: BytesN<32>, endpoint: String);
fn top_up(e, operator: Address, amount: i128);
fn request_exit(e, operator: Address);  fn withdraw_stake(e, operator: Address);
// CaseManager
fn open_case(e, caller: Address, job_ref: JobRef, spec_hash: BytesN<32>, deliverable_hash: BytesN<32>, tier: Tier, seed_commit: BytesN<32>) -> u64;
fn reveal_seed(e, case_id: u64, party: Party, salt: BytesN<32>);     // draws the committee when both salts are in
fn post_bond(e, case_id: u64, operator: Address);
fn commit_ballot(e, case_id: u64, nullifier: BytesN<32>, vote_commit: BytesN<32>, proof: Groth16Proof); // no auth: the proof is the auth
fn reveal_ballot(e, case_id: u64, nullifier: BytesN<32>, vote: u32, salt: BytesN<32>);
fn finalize(e, case_id: u64) -> Outcome;                              // anyone, after the reveal deadline
fn claim(e, case_id: u64, nullifier: BytesN<32>, note_commit: BytesN<32>, proof: Groth16Proof);
fn get_case(e, case_id: u64) -> CaseView;
// Events (topics → data)
("case","opened") → (case_id, job_ref, tier) | ("case","selected") → (case_id, members: Vec<Address>, committee_root)
("case","bonded") → (case_id, operator) | ("ballot","committed") → (case_id, nullifier) | ("ballot","revealed") → (case_id, nullifier, vote)
("case","verdict") → (case_id, outcome, approve, reject, abstain) | ("case","claimed") → (case_id, nullifier)
```

**T0, Half 2 (1h): code from the documents**
- Rust types in `contracts/shared` and TypeScript types in `packages/attestation`.
- `sign/verify` for the attestation (ed25519 and secp256k1).
- Fixture files under `fixtures/` (one attestation per outcome, one brief, one evaluator output).
- **Checks:** `pnpm --filter attestation test` signs a fixture, verifies it, and rejects a tampered one.

> Interfaces can change after Day 0 only through a PR that touches `docs/interfaces.md`, with a review from every lane affected.

---

## 4. Schedule

```mermaid
gantt
  dateFormat  YYYY-MM-DD
  axisFormat  %d
  title EvalNet build (UTC+8)
  section E Integration
  T0 interfaces + repo/CI        :e0, 2026-12-21, 1d
  I-1 Stellar-only integration    :e1, 2026-12-23, 1d
  I-2 Web2 + Base integration     :e2, 2026-12-25, 1d
  T9 dashboard + README + demo    :e3, 2026-12-26, 3d
  Freeze + submit                 :crit, e4, 2026-12-29, 1d
  section A ZK
  T1-H1 spike Circom→Soroban      :crit, a1, 2026-12-21, 2d
  T1-H2 nullifier/commit/claim    :a2, after a1, 1d
  T3-H1 spike SPP contract deposit :a3, 2026-12-24, 1d
  T3-H2 claim→note→withdraw       :a4, after a3, 2d
  section B Soroban
  T2-H1 case_core state machine   :b1, 2026-12-21, 1d
  T2-H2 registry+sortition+events :b2, after b1, 2d
  T8 StellarEscrow + muxed        :b3, 2026-12-25, 2d
  section C Off-chain
  T4-H1 judging engine            :c1, 2026-12-21, 1d
  T4-H2 node: watch/prove/submit  :c2, 2026-12-22, 2d
  T5-H1 x402 open-case API        :c3, 2026-12-24, 1d
  T5-H2 MCP + webhooks + IPFS     :c4, after c3, 1d
  section D Cross-chain
  T6-H1 EvalNetEvaluator.sol + ERC-8183 :d1, 2026-12-22, 2d
  T6-H2 Virtuals sandbox + CCTP   :d2, 2026-12-26, 1d
  T7-H1 Anchor escrow + ed25519   :d3, 2026-12-24, 2d
  T7-H2 Solana client + demo      :d4, 2026-12-27, 1d
```

**Milestones (each one is a demo you can actually run, checked by Lane E)**

| ID | When (UTC+8) | Done when |
|---|---|---|
| **M0** | 21 Dec, 23:00 | Interfaces frozen. Repo skeleton with CI green on `main`. Every lane's Half 1 has started and is logged. |
| **M1** | 23 Dec, 23:00 | **Stellar-only loop on testnet:** `open_case` → random draw → 4 nodes judge, commit with **real Groth16 proofs**, reveal → `verdict` event. Contract IDs in `deployments/testnet.json`. |
| **M2** | 25 Dec, 23:00 | **Web2 path:** a `curl` or MCP call pays with x402 and gets a signed attestation that `verify-attestation` accepts. **Base path:** a job on our ERC-8183 deployment on Base Sepolia is settled by `EvalNetEvaluator`. |
| **M3** | 27 Dec, 23:00 | Private payouts (Option A or B). Solana devnet path. Virtuals sandbox run recorded. StellarEscrow with muxed deposit addresses. |
| **M4** | 28 Dec, 23:00 | **Feature freeze.** README and AGENTS.md "How to run" with one command, all contract IDs and transaction hashes, demo video, honest list of gaps. |
| **Submit** | 29 Dec, 12:00 | Final tag `v0.1-hackathon`. DoraHacks entry submitted. Buffer until the 30 Dec 04:00 deadline. |

**Twice-daily check-ins** (10:00 and 21:00, UTC+8; 15 minutes):
1. Read `task-log.md`.
2. Each lane covers what landed, what's blocking it, and its re-estimate.
3. Apply the cut list (§8) if a milestone is at risk.

---

## 5. Task cards

Each card lists: estimate (already calibrated), lane, dependencies, Half 1, Half 2, and the **check that must pass before pushing**.

### T1: ZK ballot on Soroban (Lane A, 12h, critical path)
- **Depends on:** T0 (IF-3).
- **Half 1, riskiest-piece spike (6h). Lands as `circuits/ballot` + `contracts/groth16-verifier` + `packages/zk`:**
  1. Write `ballot.circom` on BN254: Poseidon identity, depth-4 Merkle membership, nullifier, sealed-vote commitment, boolean vote.
  2. Run a team Groth16 setup and export the `.zkey` and verification key.
  3. Port the BN254 `groth16_verifier` from `soroban-examples` and **store the verification key on-chain once**, not per call.
  4. **Poseidon match test:** the circomlibjs output must equal the Soroban Poseidon host function on the same inputs. If not, set our parameters to match the host function and record the result in IF-3.
  5. Deploy to testnet and verify one real proof. **Record the CPU and memory used** against https://lab.stellar.org/network-limits.
  - **Check:** `circuits/test.sh` (witness + proof + local verification), and `cargo test -p groth16-verifier` with a snarkjs fixture. A testnet transaction hash goes in `task-log.md`.
  - **If it fails:**
    - If the BN254 proof won't verify within 4h → switch to **BLS12-381**, which the example tests with Circom (circom `-p bls12381`).
    - If CPU is over the limit → split verification across a precompute call (store the vk-input MSM). The last resort is moving Poseidon Merkle checks out of the circuit onto the chain.
- **Half 2 (6h):** nullifier storage and replay rejection, `vote_commit` check on reveal, the `claim.circom` circuit, and proving helpers in `packages/zk` for the evaluator node.
  - **Check:** contract tests cover a double vote (rejected), a wrong committee root (rejected), and a reveal that doesn't match its commitment (rejected).

### T2: CaseManager + EvaluatorRegistry (Lane B, 10h)
- **Depends on:** T0 (IF-2).
- **Half 1, building block (4h): `contracts/case_core`**, a pure Rust crate with no Soroban calls inside.
  - Phases and deadlines in ledgers.
  - `tally(n, approve, reject) -> Outcome` using the 2f+1 rule for n = 4, 7, 10.
  - Bond accounting: losers and non-revealers forfeit; on INCONCLUSIVE, no bond is taken.
  - Model-family cap check.
  - **Check:** unit tests plus a property test that no assignment of f bad votes can flip an otherwise-unanimous honest outcome.
- **Half 2 (6h): Soroban contracts.**
  - The registry.
  - `open_case` / `reveal_seed` (seed = `Poseidon(buyer_salt, gateway_salt, prng)`).
  - Stake-weighted draw with the family cap and next-in-line replacement.
  - `post_bond`, wiring to T1's verifier through `commit_ballot`, `finalize`, and every IF-2 event.
  - While T1-H1 is still running, use **T1's fixture proofs** in tests. These are real proofs, not mocks.
  - **Check:** `cargo test` with a full 4-member case in the Soroban test environment. Deployed to testnet by the `scripts/deploy-testnet.sh` that Lane E maintains.

### T3: Private payouts (Lane A, 8h)
- **Depends on:** T1-H2.
- **Half 1, riskiest-piece spike (3h):** can a Soroban contract deposit into the Stellar Private Payments EURC pool (`CC3ON5MX…`) **for a note commitment it's given**? Read `contracts/pool`, try it on testnet, and check the block-list condition.
  - **Yes →** Option A; the spike lands as `payout_spp` adapter code.
  - **No →** Option B; it lands as `circuits/withdraw` + `contracts/payout-pool`, reusing T1's Poseidon and Merkle code.
  - **Check:** one payout note inserted by `CaseManager.claim` on testnet.
- **Half 2 (5h):** claim → note → withdraw end to end, equal payout amounts, and a batched-withdraw helper in the node.
  - **Check:** an integration test shows the winners' notes can be withdrawn to fresh addresses, and the losers' bonds stay in the treasury.

### T4: Evaluator node (Lane C, 6h)
- **Depends on:** T0 (IF-4, IF-5).
- **Half 1, building block (2.5h): `services/evaluator/judge`.**
  - Takes a brief and a deliverable and returns the IF-5 output.
  - Runs mechanical checks first (mime type, size, JSON schema, optional test command in a sandbox).
  - Then one LLM call per criterion with structured output.
  - `vote = all must-have criteria pass`.
  - Adapters for 4 model families.
  - **Check:** golden tests on 6 fixtures (code, data, research, and one art brief judged only on format and brief compliance). Results are stable across 3 runs.
- **Half 2 (3.5h):**
  - Event watcher (`queryEvents`) → fetch from IPFS → decrypt.
  - Proving with `packages/zk` → commit and reveal through the OpenZeppelin Relayer.
  - Keystore for `sk`, salts and note secrets, plus `claim`.
  - `docker compose` runs 4 nodes with different families.
  - **Check:** M1.

### T5: Gateway (Lane C, 5h)
- **Depends on:** T0 (IF-1, IF-6), T2-H2.
- **Half 1 (2.5h):** `POST /v1/evaluations` behind x402 (`@x402/express` + `@x402/stellar`, OpenZeppelin testnet facilitator) → pin encrypted content to IPFS → `open_case` → the gateway's salt is committed and later revealed.
  - **Check:** a `curl` with an x402 client opens a real case on testnet.
- **Half 2 (2.5h):**
  - Re-encrypt to committee keys once a `selected` event arrives.
  - Webhook with the signed attestation.
  - `GET /v1/evaluations/:id`.
  - MCP server (3 tools).
  - MPP session option.
  - **Check:** M2 Web2 path; `verify-attestation` passes.

### T6: Base adapter (Lane D, 6h)
- **Depends on:** T0 (IF-1).
- **Half 1 (3.5h, threads an existing pattern):**
  - Deploy the ERC-8183 reference `AgenticCommerce.sol` to Base Sepolia with MockUSDC.
  - Write `EvalNetEvaluator.sol`: it checks the secp256k1 attestation and `job_ref`/`deliverable_hash`, then calls `complete` or `reject`, treating INCONCLUSIVE as reject.
  - Relayer adapter: listen for `submit` → call the gateway → settle.
  - **Check:** `forge test`, covering tampered signature, wrong job, replay, and an expired job.
- **Half 2 (2.5h):**
  - Sign the evaluator agent up in the Virtuals sandbox (`acp-node-v2`, Base Sepolia 84532) and do one live run.
  - Fee sweep from x402 on Base, through CCTP, to the Stellar treasury.
  - **Cuttable:** keep our own ERC-8183 deployment if Virtuals sign-up blocks.
  - **Check:** transaction hashes in `deployments/base-sepolia.json`.

### T7: Solana adapter (Lane D, 6h, cut first)
- **Depends on:** T0 (IF-1).
- **Half 1 (4h, new framework for this design):**
  - Anchor escrow shaped like ERC-8183 (`create_job`, `fund`, `submit`, `complete`, `reject`, `claim_refund`).
  - `complete` and `reject` require an Ed25519 signature-verification instruction over the IF-1 hash, from the relayer key.
  - **Check:** `anchor test`, covering a valid attestation, a tampered one, a wrong job, and an expired job.
- **Half 2 (2h):** TypeScript client, relayer adapter, a devnet run, and x402 fees on Solana.
  - **Check:** devnet signatures in `deployments/solana-devnet.json`.

### T8: StellarEscrow with muxed addresses (Lane B, 3h)
- **Depends on:** T2-H1.
- **Half 1 (1.5h):** an ERC-8183-shaped escrow reusing the `case_core` phase rules. `CaseManager` is the only evaluator.
- **Half 2 (1.5h):** a W-address (muxed contract address) per job, with `mux_id = job_id`. SAC `transfer` deposits land in the right job; use `MuxedAddress` arguments, not storage keys.
  - **Check:** a testnet deposit to a W-address funds the right job, and settles on the verdict.

### T9: Dashboard, docs and demo (Lane E, 5h)
- **Half 1 (2.5h):** `pnpm demo:local` runs everything with one command. It runs Quickstart or uses testnet contracts, starts 4 nodes and the gateway, and opens and settles one case per path.
  - **Check:** a clean clone on a fresh machine works by following README steps only.
- **Half 2 (2.5h):**
  - Dashboard: cases, committee, sealed/revealed ballots (anonymous), verdict, attestation checker.
  - README with: what it is, who it's for, how to run, contract IDs and transaction hashes, trust assumptions, what's mocked or labelled.
  - AGENTS.md.
  - A 3-minute video.

### Integration tasks (Lane E)
- **I-1** (23 Dec, 3h): put A+B+C together for **M1**. Fix the gaps between lanes and record the hashes.
- **I-2** (25 Dec, 3h): put C+D together for **M2**.
- **I-3** (27 Dec, 2h): payouts, Solana and Virtuals for **M3**.

---

## 6. Dependency graph

```mermaid
flowchart LR
  T0[T0 interfaces] --> T1a[T1-H1 ZK spike]
  T0 --> T2a[T2-H1 case_core]
  T0 --> T4a[T4-H1 judge]
  T0 --> T6a[T6-H1 Base evaluator]
  T0 --> T7a[T7-H1 Solana escrow]
  T1a --> T1b[T1-H2 nullifier/claim]
  T1a -. fixture proofs .-> T2b
  T2a --> T2b[T2-H2 contracts]
  T2a --> T8[T8 StellarEscrow]
  T1b --> T2b
  T4a --> T4b[T4-H2 node]
  T1b --> T4b
  T2b --> T4b
  T2b --> T5a[T5-H1 x402 API]
  T5a --> T5b[T5-H2 MCP/webhook]
  T4b --> M1((M1))
  T2b --> M1
  T5b --> M2((M2))
  T6a --> M2
  T1b --> T3a[T3-H1 payout spike]
  T3a --> T3b[T3-H2 payouts]
  T3b --> M3((M3))
  T6a --> T6b[T6-H2 Virtuals+CCTP] --> M3
  T7a --> T7b[T7-H2 Solana demo] --> M3
  T8 --> M3
  M3 --> T9[T9 docs/demo] --> M4((M4))
```

**Critical path:** T0 → T1-H1 → T1-H2 → T2-H2 → T4-H2 → M1 → T5 → M2.

If T1-H1 isn't on `main` by **22 Dec 23:00**, Lane B takes over the BLS12-381 fallback while Lane A keeps working on BN254.

---

## 7. Totals

| Lane | Hours | Spread over |
|---|---|---|
| A | 20 (T1 12 + T3 8) | 21–26 Dec |
| B | 13 (T2 10 + T8 3) | 21–26 Dec |
| C | 11 (T4 6 + T5 5) | 21–25 Dec |
| D | 12 (T6 6 + T7 6) | 22–27 Dec |
| E | 15 (T0 2 + T9 5 + I-1..3 8) | 21–29 Dec |
| **Total** | **71 agent-hours** | About 14h per lane over 8 days, leaving about 2x slack for overruns |

---

## 8. Cut list (apply in order when a milestone slips)

1. **T7 Solana** (show it in the architecture slide only).
2. **T6-H2 Virtuals live run** (keep our own ERC-8183 deployment; record the Virtuals run after submission).
3. **T3 Option A** (go straight to B), or ship payouts without privacy and **say so in the README**.
4. **CCTP fee sweep** (fees stay on the chain they were paid on).
5. **MPP sessions** (x402 only).
6. **Dashboard polish** (keep the attestation checker).

**Never cut:** T1 (ZK ballots), T2 (CaseManager), T4 (nodes), T5-H1 (Web2 x402 path), the README "How to run" section.

---

## 9. Risk register

| Risk | Warning sign | Owner | Response |
|---|---|---|---|
| Groth16 verification over Soroban's CPU limit | T1-H1 cost measurement | A | Store the verification key once; precompute; BLS12-381; move Merkle checks to the contract |
| circomlib Poseidon ≠ host-function Poseidon | T1-H1 step 4 | A | Match parameters to the host function; update IF-3 |
| Stellar Private Payments can't take deposits from a contract | T3-H1 | A | Option B |
| OpenZeppelin facilitator or relayer rate limits on testnet | 429s in T5 or T4 | C | Self-host the OZ Relayer plugin; fall back to a funded fee-payer account (privacy note in README) |
| Virtuals sandbox sign-up stuck | T6-H2 | D | Our own ERC-8183 deployment is the judged path |
| LLM non-determinism flips votes | T4-H1 golden tests | C | Temperature 0, structured output, mechanical checks first, majority of 3 samples inside each node |
| Testnet reset or outage | RPC errors | E | `scripts/deploy-testnet.sh` redeploys everything in one go; record new IDs |
| Time overrun | Twice-daily log review | Lead | Apply the cut list; re-split |

---

## 10. Submission checklist (M4)

- [ ] Public repo. The README covers what it is, who it's for, and how to run it (**one command**), plus env vars without secrets.
- [ ] `deployments/*.json` and README list every Stellar contract ID and testnet transaction hash for one full case per path.
- [ ] Trust assumptions and phase-2 items listed honestly (relayer, public committee, unaudited circuits and setup, declared model families).
- [ ] Demo nodes and agents labelled as run by the team.
- [ ] AGENTS.md.
- [ ] Demo video (optional, but do it).
- [ ] The README compares us with AgentWorks, Stellar Vault and ZK-VOTE, so judges see what's new.
- [ ] Tag `v0.1-hackathon`. DoraHacks entry submitted before **29 Dec 12:00 UTC+8**.
- [ ] `task-log.md` complete: predicted versus actual for every task.
