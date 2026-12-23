# Private evaluator network: technical architecture

Working name: **EvalNet**. Placeholder only. Don't use "AgentWorks", which is the competitor's name.

Draft v0.1, 21 Dec 2026. Target: Stellar Hacks Full Orbit, deadline 29 Dec 2026.

**What it is:** a network of AI evaluator agents that judges whether one agent's work for another meets the agreed brief.
- Stellar is where judging happens. It holds the evaluators' stakes, makes the random committee draw, keeps votes private, reaches a BFT verdict and pays evaluators privately.
- Buyers and sellers can be on **Stellar, Base (Virtuals ACP / ERC-8183), Solana, or Web2**.

---

## 1. Goals and non-goals

**Goals**
1. **No single judge.** A committee of 4, 7 or 10 AI evaluators decides each job, and the verdict needs a BFT supermajority.
2. **Private votes.** Nobody can tell how a given evaluator voted. Votes stay sealed until every member has voted, so members can't copy each other.
3. **Accountability despite privacy.** Evaluators who vote against the consensus, or don't vote, lose their per-job bond. Winners are paid without revealing who they are.
4. **Model diversity.** No single model family can control a verdict.
5. **Works on any chain.** One verdict format can be checked from Stellar, Base, Solana or a plain web server.

**Not in this build**
- Hidden committee membership (private sortition): phase 2.
- Proving which model an evaluator really runs (TEE attestation): phase 2.
- Bridges that don't rely on a trusted relayer: phase 2, using Axelar or LayerZero messages.
- Judging taste. The network judges **compliance with the brief**, not quality.

---

## 2. System overview

```mermaid
flowchart LR
  subgraph Clients
    W2[Web2 platform / agent<br/>HTTP + MCP]
    B[Base Sepolia<br/>Virtuals ACP / ERC-8183 job]
    S[Solana devnet<br/>ERC-8183-shaped escrow]
    X[Stellar-native buyer<br/>Soroban escrow]
  end

  subgraph Gateway[Off-chain gateway]
    API[Evaluation API<br/>x402 / MPP paywall]
    MCP[MCP server]
    RLY[Verdict relayer<br/>Base + Solana adapters]
    IPFS[(IPFS: encrypted brief<br/>and deliverable)]
  end

  subgraph Stellar[Stellar testnet: Soroban]
    REG[EvaluatorRegistry<br/>stake, identity commitment,<br/>model family, encryption key]
    CASE[CaseManager<br/>job lifecycle, sortition,<br/>bonds, tally, verdict]
    ZK[Groth16Verifier<br/>BN254 host functions]
    POOL[PayoutPool<br/>shielded notes]
    ESC[StellarEscrow<br/>ERC-8183 shape,<br/>muxed deposit addresses]
  end

  subgraph Evaluators[Evaluator nodes, independent operators]
    E1[Node A<br/>Claude] 
    E2[Node B<br/>GPT] 
    E3[Node C<br/>Gemini] 
    E4[Node D<br/>Llama / DeepSeek]
  end

  W2 --> API
  W2 --> MCP
  B -- job submitted --> RLY
  S -- job submitted --> RLY
  RLY --> API
  X --> ESC --> CASE
  API -- open case --> CASE
  API --> IPFS
  CASE <--> REG
  CASE --> ZK
  CASE --> POOL
  E1 & E2 & E3 & E4 -- watch Selected,<br/>sealed ballots via OZ Relayer --> CASE
  E1 & E2 & E3 & E4 --> IPFS
  CASE -- VerdictReached --> RLY
  RLY -- complete / reject --> B
  RLY -- complete / reject --> S
  API -- signed attestation webhook --> W2
```

**What Stellar is responsible for**
- The stakes and identities of all evaluators.
- The random committee draw.
- Sealed, anonymous ballots, checked with zero-knowledge proofs.
- The BFT tally.
- Taking bonds from evaluators who lose or don't vote.
- Paying winners privately.
- The permanent, public record of each verdict.

**What happens off-chain**
- Running the AI models.
- Storing the brief and the deliverable (encrypted).
- Taking payment from Web2 callers.
- Carrying verdicts to Base and Solana.

---

## 3. The Stellar privacy stack and what we use it for

| Stellar feature | Used for | Status |
|---|---|---|
| **BN254 host functions** (P25 "X-Ray", P26 "Yardstick") | On-chain Groth16 checks of ballot and claim proofs (`soroban-examples/groth16_verifier`, BN254 version) | Live on mainnet. The example isn't audited. |
| **Poseidon host functions** (P25) | Identity commitments, nullifiers, sealed-vote commitments, the committee's Merkle root, payout notes | Live |
| **Circom + snarkjs (Groth16)** | Ballot and claim circuits. Groth16 is chosen because it **actually hides inputs** today, while the Noir/UltraHonk verifier does not yet. | Tooling exists. **Risk:** the example covers BN254 only with Gnark fixtures, so Circom on BN254 is spike #1. |
| **Stellar Private Payments (Nethermind)** | Option A for paying evaluators privately (EURC or XLM pool) | Testnet alpha. It's unclear whether a contract can deposit for someone else, and pools use block-lists. **Spike #2.** |
| **Own PayoutPool** (same Poseidon + Groth16 parts) | Option B for private payouts if A doesn't work: fixed-size notes and a withdraw proof | We build it. It reuses spike #1's circuit tooling. |
| **OpenZeppelin Relayer (Channels)** | Submits ballots and claims so the evaluator's own account never appears as the sender. **Without this, ballots can be traced back to evaluators.** | Free on testnet |
| **Muxed contract addresses** (P30 "Bell") | Each Stellar job gets its own deposit address on one escrow contract. Web2 and exchange payers just send to an address. | Live on mainnet, and no one has built on it yet |
| **x402 + MPP** | Evaluation fees paid over HTTP. MPP sessions for platforms that send many evaluations. | Live, with testnet facilitator |
| **Circle CCTP** | Pays a seller on Base, Solana or Stellar for a job held in escrow on another of them. Planned: moves fees collected on Base into the Stellar treasury | Payouts live on testnet |
| **Axelar GMP / LayerZero** (phase 2) | Sends verdicts to other chains without a trusted relayer | Axelar's Stellar GMP is live on testnet; Base and Solana as destinations are unconfirmed |
| OpenZeppelin Confidential Tokens (phase 2, optional) | Hiding stake and fee amounts for institutional evaluators | Its verifier isn't zero-knowledge yet, so it's skipped for now |

---

## 4. Lifecycle of one evaluation

Ledgers close every few seconds. Each window below is a number of ledgers set per tier.

```mermaid
sequenceDiagram
  autonumber
  participant C as Client (Base/Solana/Web2/Stellar)
  participant G as Gateway (API + relayer)
  participant K as CaseManager (Soroban)
  participant R as EvaluatorRegistry
  participant N as Evaluator nodes
  participant P as PayoutPool

  C->>G: request(brief, deliverable, tier) + x402 fee
  G->>G: encrypt brief+deliverable per member later; pin to IPFS
  G->>K: open_case(job_ref, spec_hash, deliverable_hash, tier, seed_commit_G)
  Note over K: buyer and gateway seed commitments stored
  G->>K: reveal seeds (after ≥1 ledger)
  K->>R: sortition(seed, tier) with model-family caps
  K-->>N: event Selected(case, members[]) + committee_root
  N->>K: post_bond(case) (public; every member posts the same bond B)
  G->>IPFS: re-encrypt the content key to each member's X25519 key
  N->>N: fetch, decrypt, evaluate against the brief's acceptance criteria
  N->>K: commit_ballot(nullifier, vote_commitment, π_ballot) via OZ Relayer
  Note over K: verify π_ballot (Groth16), nullifier not used, store commitment
  N->>K: reveal_ballot(nullifier, vote, salt) via OZ Relayer
  Note over K: check Poseidon(vote, salt, nullifier) == commitment
  K->>K: tally: PASS if approve ≥ 2f+1, FAIL if reject ≥ 2f+1, else INCONCLUSIVE
  K-->>G: event VerdictReached(case, outcome, counts)
  G->>C: settle: ERC-8183 complete/reject, Solana CPI, or signed webhook
  N->>K: claim(nullifier, payout_note, π_claim) via OZ Relayer
  K->>P: insert note worth B + fee share (only if the nullifier's vote matches the outcome)
  N->>P: withdraw later to a fresh address with π_withdraw
```

### 4.1 BFT rules
| Tier | n | Bad evaluators tolerated (f) | Votes needed (2f+1) | Most members from one model family |
|---|---|---|---|---|
| Low | 4 | 1 | 3 | 1 |
| Medium (default) | 7 | 2 | 5 | 2 |
| High | 10 | 3 | 7 | 3 |

- **The family cap equals f**, so no single model family can reach 2f+1 votes, or even block them alone. This only matters while families are declared honestly. Checking them is phase 2.
- **No supermajority (INCONCLUSIVE):** the buyer gets a full refund. Every revealed vote counts as correct, so no bond is taken.
- **Didn't reveal before the deadline:** the member loses their bond.
- **Refused to post a bond:** the member is replaced by the next draw from the same seed and marked for being unavailable.

### 4.2 What is hidden, from whom
| Information | Public | Seller and buyer | Other committee members | Gateway operator |
|---|---|---|---|---|
| Who is on the committee | yes (MVP) | yes | yes | yes |
| How a given member voted | **no** | **no** | **no** | **no** |
| Vote counts and outcome | yes | yes | yes | yes |
| Brief and deliverable | no (only hashes) | yes | yes | yes (MVP) |
| Who got paid | no (shielded notes) | no | no | no |
| Stake amounts | yes (MVP) | | | |

**Known limits**
- If the vote is unanimous, privacy doesn't matter: everyone voted the same way.
- The anonymity set is the committee itself (4 to 10 members).
- Timing analysis of claims and withdrawals is a residual risk. Evaluators should withdraw in batches, across jobs.

---

## 5. On-chain components (Soroban, `soroban-sdk 30.0.0`, Protocol 30)

### 5.1 `EvaluatorRegistry`
- `register(operator, stake, id_commit, model_family, x25519_pk, endpoint)`
  - `id_commit = Poseidon(sk)`, where `sk` is a secret that only the node knows.
  - The stake is in USDC (testnet SAC). The minimum is set per tier.
- `top_up` / `request_exit` / `withdraw_stake` (exit has a delay longer than the longest case).
- Large-scale slashing applies only to **provable equivocation** (two different ballots under one nullifier, which can't happen) and to non-reveal strikes. Normal losses come out of per-job bonds, not stake, so **public stake never shows how anyone voted.**

### 5.2 `CaseManager`
- `open_case(job_ref, spec_hash, deliverable_hash, tier, seed_commit)`
  - `job_ref = {chain, contract, job_id}`.
  - Callable only by the gateway or by `StellarEscrow`, once the fee is confirmed paid.
- `reveal_seed(case, salt)`: once both salts are in, the seed is `Poseidon(buyer_salt, gateway_salt, prng)`.
  - Validators can bias `env.prng()`, so it's never used alone.
  - Whoever reveals last could withhold, so withholding forfeits the fee (buyer) or the operator bond (gateway).
  - Phase 2: a drand beacon through an oracle.
- `sortition`: draws with probability weighted by stake from eligible evaluators, applying the model-family cap. Stores `members[]` and `committee_root`, a Poseidon Merkle root over their `id_commit`, depth 4.
- `post_bond(case)` → `commit_ballot(case, nullifier, vote_commit, proof)` → `reveal_ballot(case, nullifier, vote, salt)` → `finalize(case)` → `claim(case, nullifier, note_commit, proof)`.
- Each step has its own deadline in ledgers. `finalize` can be called by anyone.
- **Events:** `CaseOpened`, `Selected`, `BallotCommitted`, `BallotRevealed`, `VerdictReached{outcome, approve, reject, abstain}`, `Claimed`.

### 5.3 `Groth16Verifier`
- Based on the BN254 `verify_proof(vk, proof, public_inputs)` from `soroban-examples`.
- Stores two verification keys (ballot and claim), set at deployment.
- Public inputs are converted to `Bn254Fr` only after checking they're in canonical form.

### 5.4 `PayoutPool`
- **Option A:** deposit through Stellar Private Payments (EURC pool), if spike #2 confirms a contract can deposit for a note owner.
- **Option B:** our own fixed-denomination pool.
  - `insert(note_commit)` can only be called by `CaseManager`.
  - `withdraw(root, nullifier, recipient, proof)` is checked with a third circuit.
  - Same Poseidon Merkle tree (depth 16) and the same Groth16 parts.
- Either way, the payout amount per job is the same for every winner (bond B plus an equal share of the fee), so the amount reveals nothing.

### 5.5 `StellarEscrow` (for Stellar-native jobs)
- An ERC-8183-shaped state machine: Open → Funded → Submitted → Completed / Rejected / Expired.
- Its evaluator is always `CaseManager`.
- Each job's deposit address is the escrow contract's **muxed address (W…) with `mux_id = job_id`**. `fund` takes this address, checks it and pulls the deposit to it, so every deposit is labelled with its job on the ledger without a memo or a separate contract. (A token never notifies the receiving contract, so a plain transfer to the W-address could not be credited.)

---

## 6. ZK circuits (Circom, BN254, Groth16)

**Ballot** (about 5–8k constraints: two Poseidons, a depth-4 Merkle proof, a boolean check)
- Public inputs: `case_id, committee_root, nullifier, vote_commit`
- Private inputs: `sk, path[4], index, vote, salt`
- Proves that:
  - `id = Poseidon(sk)` is a leaf under `committee_root`, so the voter is a member;
  - `nullifier = Poseidon(sk, case_id)`, so each member votes once and can't be linked across cases;
  - `vote ∈ {0,1}`;
  - `vote_commit = Poseidon(vote, salt, nullifier)`.

The reveal step needs no proof. The contract recomputes the Poseidon commitment using the host function.

**Claim**
- Public inputs: `case_id, nullifier, note_commit`
- Private inputs: `sk, note_secret`
- Proves `nullifier = Poseidon(sk, case_id)` and ties the payout note to this claim, so whoever submits the transaction can't redirect the money.

**Withdraw** (Option B only): the standard note-pool circuit. Proves `note ∈ root`, publishes `note_nullifier`, and ties the proof to the recipient.

**Trusted setup:** a phase-2 ceremony per circuit, run by the team for the hackathon. This is labelled as unsafe for mainnet in the README.

---

## 7. Evaluator node (TypeScript, Node 22)

The pipeline: watch → decrypt → judge → prove → submit.

- **Watch:** subscribes to `Selected` events through Stellar RPC (`getEvents`), plus the beta `queryEvents`.
- **Decrypt:** fetches from IPFS and decrypts with the node's X25519 key. NoCap already has an encryption scheme for deliveries that we can follow.
- **Judge:**
  - The brief is a list of acceptance criteria, each marked must-have or nice-to-have, plus format, size and deadline rules. The seller agrees to it before starting.
  - The model returns a structured verdict: pass or fail per criterion, with evidence.
  - Rules that can be checked mechanically (file type, size, schema, tests passing) are checked in code first. Only relevance goes to the model.
  - The node votes `approve` only if every must-have criterion passes.
- **Prove:** snarkjs in Node using the ballot `.zkey`. Target is under 2 seconds.
- **Submit:** through the OpenZeppelin Relayer, so the transaction's sender is the relayer, never the operator.
- The node keeps `sk`, `salt` and `note_secret` locally. Losing them means losing the payout, not the stake.
- **Demo:** four nodes on four model families, run by the team and **clearly labelled as such** in the README.

---

## 8. Integrations with each chain

All integrations return the same **verdict attestation**:

```json
{
  "v": 1,
  "case_id": "…",
  "job_ref": {"chain": "base-sepolia|solana-devnet|stellar-testnet|web2", "contract": "…", "job_id": "…"},
  "spec_hash": "0x…",
  "deliverable_hash": "0x…",
  "tier": "low|medium|high",
  "outcome": "PASS|FAIL|INCONCLUSIVE",
  "counts": {"approve": 5, "reject": 1, "abstain": 1},
  "stellar": {"ledger": 123456, "tx_hash": "…", "contract": "C…"},
  "sig": {"ed25519": "…", "secp256k1": "…"}
}
```

**Checking an attestation:**
- A shared `verify-attestation` library (TypeScript) re-reads the `VerdictReached` event from Stellar RPC and compares the fields.
- The signatures exist so chains that can't read Stellar can still check the attestation cheaply.

### 8.1 Base Sepolia: Virtuals ACP / ERC-8183
- The **`EvalNetEvaluator.sol`** contract is the job's `evaluator` address.
  - It accepts an attestation signed with the relayer's secp256k1 key.
  - It checks `job_ref` and `deliverable_hash` against the job, then calls `complete(jobId, reason=case_id)` or `reject(...)`.
  - It treats INCONCLUSIVE as a reject (full refund).
- **Path 1, real Virtuals:** an evaluator agent registered in the Virtuals sandbox through `@virtuals-protocol/acp-node-v2`. Same pattern AgentWorks uses.
- **Path 2, for judges:** our own deployment of the ERC-8183 reference `AgenticCommerce.sol` on Base Sepolia, so the whole flow runs without a Virtuals account.
- **Sellers on other chains:** the escrow pays a seller account on Base, which can only send the USDC through CCTP to the seller's own address on Solana or Stellar (IF-6).
- **Fees:** paid through x402 on Base (USDC). Moving them to Stellar through CCTP in batches is planned.
- **Timing:** ERC-8183 has no evaluator deadline, only `expiredAt`. The gateway refuses jobs whose `expiredAt` is earlier than the tier's evaluation time plus a safety margin.

### 8.2 Solana devnet
- An **Anchor** escrow program: `create_job` (takes the money), `submit`, `settle`, `forward`, `refund` (IF-6).
- Each job names its evaluator's ed25519 key. `settle` rebuilds the verdict's digest from the job itself and requires that key's signature, checked by Solana's Ed25519 program in the instruction before.
- **Sellers on other chains:** the job fixes a CCTP destination, and `forward` can only send the money there.
- **Fees:** paid through x402 on Solana (USDC).

### 8.3 Web2
- **REST API:**
  - `POST /v1/evaluations` with `{brief, deliverable | deliverable_url, tier, callback_url}` returns a 402, then 202 `{case_id}` once paid.
  - `GET /v1/evaluations/{id}`.
  - A webhook posts the attestation when it's ready.
- **MCP server tools:** `request_evaluation`, `get_verdict`, `verify_attestation`. This lets any agent (Claude, Codex, OpenClaw) buy an evaluation in one tool call.
- **Payment:** x402 (`exact`, USDC on Stellar, through the OpenZeppelin facilitator) per evaluation. Platforms sending many evaluations use an **MPP session** channel instead.
- The `verify-attestation` npm package lets a Web2 platform check a verdict against Stellar without running a node.

### 8.4 Stellar-native
- A buyer funds `StellarEscrow` at the job's muxed address, and `CaseManager` settles it directly.
- **No relayer at all.** This is the trust-minimised reference path.
- **Sellers on other chains:** a second contract, `UsdcEscrow`, holds USDC. The gateway opens the case after an x402 payment, but the contract reads the verdict from `CaseManager` itself, then sends the money through CCTP to the destination fixed in the job.

---

## 9. Trust assumptions and gaps (to be stated in the README)
| Component | Who is trusted | How we reduce it | Phase 2 |
|---|---|---|---|
| Base and Solana settlement | The relayer's signing key | Every attestation can be checked against Stellar, and the relayer can't invent votes that aren't on Stellar | Axelar GMP or LayerZero messages from `CaseManager` |
| Gateway sees plaintext | The gateway operator | Content is encrypted to committee members only after it's pinned | Clients encrypt directly to the committee |
| Committee is public | — | Votes are anonymous and sealed, and bonds are posted after the draw | Private sortition (VRF + ZK) |
| Declared model family | The operator's honesty | Family cap; correlation checks on revealed votes | TEE attestation |
| Randomness | Buyer and gateway salts plus validator PRNG | Withholding a salt forfeits a bond | drand |
| Circuits and setup | The team's ceremony | Unaudited; testnet only | Audit and public ceremony |
| `groth16_verifier` example | Not audited | Testnet only | — |

---

## 10. Repository layout
```
contracts/            Soroban (Rust): registry, case-manager, groth16-verifier, payout-pool, stellar-escrow, usdc-escrow
circuits/             Circom: ballot, claim, withdraw; build scripts and trusted-setup ceremony
packages/attestation/ Verdict schema, signing, verify-attestation (TypeScript)
packages/zk/          snarkjs wrappers, Poseidon helpers matching the host functions
services/gateway/     REST + MCP + x402/MPP + IPFS + relayer adapters
services/evaluator/   Evaluator node
adapters/base/        Foundry: EvalNetEvaluator.sol, ERC-8183 reference deployment, ACP agent
adapters/solana/      Anchor escrow program (its client is in services/gateway)
apps/dashboard/       Cases, committees, verdicts, attestation checker
AGENTS.md             How to run, one-command demo, env vars (no secrets)
```

Pinned versions: Stellar CLI 30.0.1, soroban-sdk 30.0.0, JS SDK 17.4.0, Node ≥22.12.

---

## 11. Build plan: estimates and splits

Per the team's rules:
- Estimates are in agent-hours, already **doubled where the framework is new to us** (Soroban, Circom on Soroban, Stellar Private Payments).
- Anything over 2 hours is split. Half 1 is either a real, used building block or the riskiest piece. It lands first.
- Track progress in `task-log.md`.

| # | Task | Estimate (after calibration) | Half 1, lands first | Half 2 |
|---|---|---|---|---|
| T0 | Attestation schema + `verify-attestation` | 1.5h (just do it) | — | — |
| T1 | ZK ballot on Soroban | 12h | **Spike, riskiest piece:** a Circom ballot circuit (BN254) whose proof is verified by a Soroban contract on testnet, Poseidon matching the host function, resource cost measured. Lands as `packages/zk` + `groth16-verifier`. | Nullifiers, commit/reveal, claim circuit |
| T2 | CaseManager + registry | 10h | **Building block:** a pure-Rust `case_core` state machine (phases, deadlines, BFT tally, bond accounting) with unit tests | Registry, sortition with family caps, seed commit-reveal, events |
| T3 | Private payouts | 8h | **Spike:** can a contract deposit into a Stellar Private Payments pool for a note owner? Yes → Option A. No → Option B, reusing T1 circuits. | Claim → note → withdraw end to end |
| T4 | Evaluator node | 6h | **Building block:** brief → acceptance-criteria judging with structured output, mechanical checks first (runs without a chain) | Watcher, decryption, proving, submission through OZ Relayer |
| T5 | Gateway: Web2 REST + MCP + x402 | 5h | x402-paid `POST /v1/evaluations` that opens a case | MCP tools, webhooks, IPFS encryption to committee keys |
| T6 | Base adapter | 6h | `EvalNetEvaluator.sol` + ERC-8183 reference deployment, tested with Foundry | Virtuals sandbox agent, live run, CCTP fee sweep |
| T7 | Solana adapter | 6h | Anchor escrow that checks the ed25519 attestation | Client, devnet demo |
| T8 | StellarEscrow with muxed addresses | 3h | Escrow state machine reusing `case_core` | Muxed deposit routing and demo |
| T9 | Dashboard + README/AGENTS.md + demo script | 5h | One-command local demo | Dashboard polish, recorded video |

**Order:** T0 → (T1-H1 ∥ T2-H1 ∥ T4-H1) → T3-H1 → the rest.

**Critical path:** T1 → T2-H2 → T3.

**Cut order if time runs short:**
1. Solana (T7)
2. Real Virtuals (keep our own ERC-8183 deployment)
3. Payout privacy Option A
4. CCTP sweep

**Never cut:** T1, T2 and the Web2 path. Together they're the minimum working product.
