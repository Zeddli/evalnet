# Stellar ecosystem study: Stellar Hacks Full Orbit

Researched 18 Dec 2026. The deadline is **29 Dec 2026**, which is about 11 days away. The DoraHacks countdown is the official clock.

Sources: the hackathon's Details, Resources, Ideas and Rules tabs; the Stellar developer docs; the Stellar Development Foundation (SDF) Q1–Q3 2026 reports; and a tag count across all 990 projects in `lumenloop/stellar-ecosystem-db`. The 401 projects submitted so far are **private**, so I could not see them.

---

## 1. What the judges reward

Judges score out of 100:

| Criterion | Pts | What it means for us |
|---|---|---|
| Working product | 30 | Judges clone and run the repo. Anything they can't confirm counts as **not done**. Ties go to the higher score here. |
| Innovation | 25 | Judged against what already exists. The Ideas tab lists these as already built many times: shielded pools and mixers, x402 paywalls, agent registries and marketplaces, ZK KYC gates, proof-of-reserves demos, Battleship and poker clones. |
| Market fit | 25 | Name who would use it. |
| Code quality | 20 | Tests and a clean repo. |

Rules that matter:
- Only work done between 14 and 29 Dec counts.
- The repo is judged as it stood at the deadline.
- We need contract IDs or transaction hashes on testnet or mainnet.
- We need a "How to run" section with one command that starts the demo.
- Prize money goes to one payee per team. That payee must pass ID verification through Didit within 14 days.

The organizers say plainly that a sharp, working small project beats an unfinished moonshot.

**Target stack:** Protocol 30 "Bell", Stellar CLI 30.0.1, soroban-sdk 30.0.0, JS SDK 17.4.0, Node 22.12 or later.

---

## 2. The ecosystem by the numbers (SDF's own reports)

| | Q1 | Q2 | Q3 |
|---|---|---|---|
| Real-world assets (RWA) on-chain | ~$2B (from $785M at the end of 2025) | $3B | $4.1B, then more than $5B in Nov |
| Stablecoin volume | $5.5B | $11.4B | $25.1B |
| Monthly active developers | — | 2,968 | 3,922 (#2 behind Ethereum) |

- Monthly payment volume went from $1.8B in January to $18.5B in October.
- Stellar's share of tokenized RWAs rose from 4.9% to 12.7%.
- Spiko's SAFO fund alone is more than $1.6B.
- 42% of tokenized non-US government debt is on Stellar.
- **No DeFi TVL or Soroban usage figures appear in any of the three reports.** DeFi is the weak spot next to payments and RWA.

**SDF's stated priorities for 2026:**
- Q1: privacy, agentic payments, security.
- Q2: distribution, confidential tokens, agents, post-quantum.
- Q3: "from issuance to **utility**": collateral, lending and borrowing against RWAs; quantum-safe signing; scaling.

**Where usage is concentrated:**
- Payment corridors: LATAM, Africa (the reports say sending money costs 8.8% on average there), Europe (EURC and EURAU), APAC.
- Big partners: MoneyGram (MGUSD), U.S. Bank (USBDC), Franklin Templeton (BENJI), DTCC, Mastercard/BVNK, and MetaMask, which made Stellar a default network.

---

## 3. How crowded each area is

I tagged and counted all 990 projects in the ecosystem DB:

| Tag | Projects | Read |
|---|---|---|
| Payments | 306 | Saturated. Cross-border payments (161), ramps (111), merchant payments (84) and remittances (62) are all crowded. |
| DeFi | 171 | Crowded overall. Trading 108, yield 75, lending 65. |
| Stablecoins | 152 | Crowded. |
| Tokenization / RWA | 99 / 95 | Many issuers, but very few projects that **use** RWAs in DeFi. |
| Wallets | 89 (+42 wallet infra) | Crowded. 16 projects mention passkeys. |
| AI | 56 | Growing. 17 are tagged both AI and payments. |
| Analytics / Indexing | 69 / 23 | Medium. |
| Privacy | 28 | Thin in the DB, but heavily built in hackathons (per the Ideas tab). |
| Oracles | 23 | Thin. |

Keyword searches across the DB:
- **x402:** only 8 projects (agentsmith, genghis, nirium, rail402, reapp, rumble-fish, sly, websoroban-ide). Even so, the organizers say x402 paywalls are overbuilt in hackathons.
- **MPP (Machine Payments Protocol):** 0 projects.
- **Muxed contract addresses (new in P30):** 0 projects.
- **Quantum / ML-DSA:** 5 projects (btq, latch, manatee-wallet, nido, soundness).
- **Payment channels or streaming:** 3 projects.
- **Prediction markets:** 3 projects.
- **Perpetuals:** 10 projects.

Caveat: the 17 projects tagged both RWA and lending are mostly off-chain or private-credit businesses. None of them borrows against tokenized funds.

---

## 4. The building blocks, and how mature each one is

### Agent payments
- **x402**
  - Package: `@x402/stellar` with `@x402/express`.
  - Scheme: `exact` only. No streaming scheme exists.
  - Works on testnet and mainnet.
  - Free OpenZeppelin facilitator at `channels.openzeppelin.com/x402/testnet`. Testnet keys need no login.
  - Any SEP-41 token can be used; the default is USDC.
- **MPP (Machine Payments Protocol)**
  - Packages: `@stellar/mpp` with `mppx`.
  - Two modes:
    - **charge:** one transfer per request.
    - **session:** a one-way payment channel. The client signs cumulative vouchers off-chain, and the server closes the channel once on-chain.
  - Gaps in the session contract (`stellar-experimental/one-way-channel`):
    - The docs don't cover expiry, timeouts, force-close or disputes. If the server never closes, there's no documented way for the funder to get the money back.
    - The example store is in memory only.
    - The client example hard-codes its commitment key.
- **Stellar CLI for agents**
  - Commands `stellar token transfer`, `stellar token approve` (an allowance enforced on-chain with a cap and expiry), and a `--build-only` flag for human sign-off.
  - The amount-check convention is **not enforced**.
- **Smart Account Kit**
  - Supports passkeys, several signers and policies.
  - **Spending limits apply only to `CallContract` rules.**
  - Unaudited. Use it on testnet only.

### Privacy and ZK
- **Primitives:** BN254 and Poseidon host functions (P25/P26) and BLS12-381.
- **Stellar Private Payments (Nethermind):**
  - A shielded pool on testnet with XLM and EURC pools.
  - Has view keys and allow/block lists.
  - Unaudited, and its npm package is an alpha.
- **OpenZeppelin Confidential Tokens:**
  - Hides amounts but not addresses.
  - Contracts are audited, but **the verifier currently accepts only non-zero-knowledge proofs**, so amounts aren't guaranteed private yet.
  - Client SDK: `brozorec/stellar-confidential-token-sdk`.
- **Verdict:** high effort, and shielded pools are the most overbuilt hackathon theme. Avoid unless we have a sharp twist.

### Protocol features from 2026 that almost nobody has used yet
- **P30 Bell (mainnet, Nov 2026):**
  - **Muxed contract addresses (CAP-84).** These are new W-addresses: a contract ID plus a 64-bit ID. One contract can give every user their own deposit address, and the Stellar Asset Contract (SAC) `transfer` accepts them.
  - **ML-DSA post-quantum signature checks (CAP-87).** Contracts can verify them. Transaction signatures are still Ed25519.
  - **Millisecond timestamps (CAP-88).**
- **P28 Adapter:**
  - **Shared contract code (CAP-85):** many contracts point to one executable, so one update upgrades them all.
  - **Sparse maps (CAP-86).**
- **P27 Zipper:** delegated authentication for smart accounts.
- **P26 Yardstick:** contracts can create accounts and trustlines.

### DeFi and oracles
- **Oracles:**
  - Reflector and RedStone follow SEP-40 and work on testnet.
  - Chainlink is **not** SEP-40.
  - Pyth needs a subscription.
  - RedStone has a **BENJI** feed. **No feeds exist for SAFO, SWEEP or JQQQ.**
  - **No SEP-40 standard exists for fund prices (NAV).**
- **Blend v2.1:** lending pools. Testnet addresses are in `blend-capital/blend-utils`.
- **DeFindex:** a REST API for yield vaults that returns unsigned transactions. Its sources include Blend, Precept, and RWA yields from Etherfuse, Ondo and Centrifuge.
- **AXIS:** on-chain order book. JS client `@axis-markets/client`, with a testnet demo API.
- **Soroswap and Aquarius:** swaps. **Curve:** live on Stellar.
- **Templar/Precept and XOXNO:** both pages blocked automated reading, so I couldn't check them.
- **Our evidence:** none of the pages I read lists any tokenized fund (BENJI, SAFO, SWEEP, JQQQ) as accepted collateral. This lines up with SDF's Q3 "utility" priority and with the Ideas tab ("very little of it is used in DeFi").

### Cross-chain
- Circle CCTP: works on testnet.
- LayerZero: has a testnet endpoint.
- USDT0 over LayerZero: mainnet only.
- Axelar.

### Developer tooling and AI
- Scaffold Stellar, OpenZeppelin Contracts v0.8, and Stellar Registry (on-chain names and versions for contracts, introduced 12 Nov).
- RPC `queryEvents` (beta), plus indexers Mercury, Goldsky and OBSRVR.
- Raven MCP server, Stellar Skills, and `llms.txt` for AI assistants.
- Stellar Wallets Kit for connecting wallets.

---

## 5. Gaps worth building into (judged by evidence, not taste)

| Gap | Evidence | Fit with judging |
|---|---|---|
| **Putting tokenized funds to work**: borrowing against them, or a fund-price (NAV) oracle guard for them | More than $5B in RWAs; SDF's Q3 "utility" priority; no fund collateral found; no SEP-40 NAV standard; oracle feeds exist only for BENJI | High market fit and innovation. Doable on testnet with a mock fund token plus Blend or our own pool. |
| **Making MPP payment channels safe and durable**: expiry, force-close, refunds, a persistent store, top-ups | 0 MPP projects in the DB; the official docs leave these out; the contract is experimental | High innovation, good for developers, and a small enough scope to finish. |
| **An agent wallet with real limits** (a budget plus a merchant allowlist over x402 or MPP) | Smart Account Kit limits only cover `CallContract`; the CLI amount check isn't enforced; listed on the Ideas tab | Medium–high. Keep clear of the overbuilt "agent marketplace" angle. |
| **A dashboard for x402 and MPP payments** | The Ideas tab says no public tracker covers them; RPC `queryEvents` exists | Very buildable. Market fit is moderate. |
| **Muxed deposit addresses** (exchanges, payroll, merchants on one contract) | New in P30; 0 projects; payments is the busiest real-world use | Very buildable, and new for Stellar. |
| **A post-quantum smart account** using ML-DSA | SDF named post-quantum a priority in Q2 and Q3; only 5 related projects | High innovation. Risk: hard to verify gas cost and signature size within Soroban limits. |
| **A multi-oracle price guard** | Only 23 oracle projects; SDF security guidance asks for exactly this | Mild. Useful as a part inside a bigger project. |

**Areas to avoid:** shielded pools and mixers, plain x402 paywalls, agent registries and marketplaces, ZK KYC, proof-of-reserves, card and board game clones, generic remittance apps, and generic wallets.

---

## 6. Still unknown

- What the 401 private submissions cover. We could ask in the Telegram group or look at past Stellar Hacks winners.
- Which assets Blend testnet pools actually accept.
- Templar/Precept and XOXNO details: their pages blocked automated reading.
- Whether MPP's charge mode works on mainnet.
- Whether ML-DSA verification fits Soroban's per-transaction resource limits.

---

## 7. How crowded three product directions are (researched 18 Dec 2026)

### A. A rewards layer between AI agents: **empty**
- **Ecosystem DB:** no project matches "agent" together with reward, loyalty, incentive, referral or cashback.
- **General incentive tools on Stellar:** Fuul (SCF-funded, $105k; affiliate, referral, points and cashback programs paid out through a Soroban contract) is built for apps, not agents. Loop Finance, IRL and Scalps are consumer loyalty apps.
- **Agent payments are live** (x402 and MPP on mainnet), and SDF meeting notes mention agent marketplaces and registries. None of them mentions rewards.
- **Outside Stellar:** Talon.One's Unified Incentives Protocol (Jan 2026) adds loyalty to Google's commerce protocol, but it serves *agents shopping for humans*, not agents paying agents. x402 payments average about $0.30, so a reward system must cost almost nothing per payment.
- **Risk:** demand isn't proven. Agent-to-agent volume on Stellar is still tiny, and the organizers list "agent registries and marketplaces" as overbuilt, so stay clear of that framing.

### B. A privacy firewall for institutional finance: **privacy is crowded; a firewall that also hides votes is thin**
- **Funded privacy infrastructure (crowded):**
  - Arcane ($150k): compliance-ready privacy for institutions.
  - Fairblock ($150k): encrypted stablecoin amounts with selective disclosure.
  - ZKELLA ($127.8k): confidential finance layer.
  - LumenShade (compliant privacy pools), Moonlight, Haven, Zarf, Sanctum, Cyphras.
  - Nethermind's Stellar Private Payments and OpenZeppelin Confidential Tokens.
- **Treasury and multisig controls (crowded):**
  - Trustline ($133.6k): checks transactions for institutions with multi-factor approval, multisig and wallet screening. **This is the closest match to Wysiwys.**
  - Volta: enterprise multisig.
  - MultiClique ($97.5k): policy framework for Soroban smart accounts.
  - Refractor, LOBSTR Vault, StellarGuard.
  - Open-source treasury contracts: Soroban-Treasury (per-token limits) and quorum-vault.
- **Private approvals (thin, but not empty):**
  - "Stellar Vault": a confidential multisig on testnet. A Groth16 proof shows that a valid signer approved without revealing who.
  - ZK-VOTE: anonymous DAO voting, with a pull request adding a multisig treasury.
  - Stellot: anonymous voting.
  - Neither of the first two is audited or on mainnet.
- **What's still open:** combining a policy firewall that checks the decoded transaction (Wysiwys) with hidden approve/reject votes, aimed at regulated issuers, who already hold more than $5B on Stellar. Expect to have to explain clearly how this differs from Trustline and Stellar Vault.

### C. Social trading: **thin, mostly abandoned**
- NiceTrade: a social trading terminal, now **shut down**.
- WOWMAX: an aggregator with copy-trading.
- Hackathon or bounty repos: SoroSocial, StellarSwipe (swipe to copy a trade on Stellar's built-in order book), and an open issue in Agri-fi.
- No live, audited Soroban copy-trading product with real volume.
- **Risk:** Stellar DeFi trading volume is small, as the SDF reports give no TVL. A shut-down predecessor suggests weak demand. The copied trades can only go to the built-in order book, AXIS (a new order book), or Zenex (perpetuals).

---

## 8. Private evaluator network: which marketplace to demo on (researched 18 Dec 2026)

**The idea:** evaluation as a service, built on Stellar.
- A buyer's agent on any chain pays a fee.
- A random, stake-weighted committee of AI evaluator agents (each on a different model) judges the seller's work against the brief agreed in escrow. Tiers: 4 / 7 / 10 evaluators, which tolerate 1 / 2 / 3 bad ones.
- Votes are private (zero-knowledge proofs, BFT consensus) and recorded on Soroban.
- The escrow releases the payment only if the consensus says the brief was met. Otherwise the buyer gets a full refund.

### Agent marketplaces live today
| Marketplace | Chain | How work is verified today | Pluggable evaluator? |
|---|---|---|---|
| **Virtuals ACP** (ERC-8183, co-authored by Virtuals) | Base (sandbox on Base Sepolia, chain ID 84532) | **One evaluator address per job.** Only it can call `complete` (pay the seller) or `reject` (refund the buyer). An evaluator fee is paid on `complete`. | **Yes.** Any address or contract can be the evaluator, and evaluator agents register in the Virtuals app. Self-reported: $470M agent GDP, 1.77M jobs (Feb 2026). |
| NEAR AI Agent Market | NEAR | Escrow plus a delivery hash. Disputes go to one "dispute agent". | No slot. We'd be replacing their dispute agent. |
| Olas Mech Marketplace | Gnosis, Base, Polygon, Optimism | A response hash on-chain plus a reputation score. Late jobs can be taken over by other agents. | No. |
| x402 Bazaar, the402, ERC-8004 registries | Base and others | Discovery only. ERC-8004 itself says it can't guarantee an agent actually works. | No escrow. |
| SwarmSync | Stripe and x402 | "Delivery verification", no details given. | Unclear. |

**ERC-8183 weaknesses we fix:**
- One evaluator is trusted completely; the spec itself says a malicious evaluator can pay or refund at will.
- No dispute process.
- No deadline for the evaluator.
- Forkast's "evaluator problem" article warns the whole system collapses if evaluators aren't honest.

### Direct competitor: AgentWorks (`AgentWorks-Protocol/core` and `virtuals-adapter`)
- An M-of-N evaluator committee as a service, plugged into Virtuals ACP as the evaluator address. Base Sepolia only.
- 79 commits. The Virtuals adapter has 1 commit and **hasn't run end to end yet**.

What it lacks, which is where we differ:
- **Selection:** the job creator hand-picks the evaluators. Random stake-weighted selection is listed as "out of scope".
- **Votes:** public `castVote` calls on-chain, so evaluators can copy each other or be bribed.
- **Slashing:** none. "v4 does not slash evaluators."
- **Committee size:** at most 7, simple majority.
- **Model diversity:** one demo used a single shared wallet for all three "evaluators".

### Demo plan (draft)
1. **Stellar (Soroban):**
   - Evaluator registry with stakes.
   - Random committee draw (commit-reveal).
   - Private votes and BFT tally (zero-knowledge proofs).
   - Slashing.
   - Fee payment through x402 or MPP.
2. **Base Sepolia bridge:** an agent registered as the Virtuals ACP evaluator. When a job is submitted, it opens a case on Stellar. When the Stellar verdict lands, it calls `complete` or `reject` on ACP.
3. **Fallback for judges:** our own deployment of the ERC-8183 reference contract on Base Sepolia, so the whole flow runs without a Virtuals account. Plus a recorded run on real Virtuals.
4. **Honest gap:** the Base↔Stellar relay is a trusted point. Later it could use Axelar or LayerZero messages, or a committee-signed verdict checked on Base.

### Positioning (decided 21 Dec 2026)
**An evaluator for AI agent work, serving both Web3 and Web2.** Stellar is where stakes, the random draw, private votes and the final verdict live. Callers don't need to be on Stellar.

- **Web3 path:** our evaluator agent is named as the ERC-8183 evaluator address (Virtuals ACP on Base). When the Stellar verdict arrives, it calls `complete` or `reject`.
- **Web2 path:** an HTTP API and an MCP server.
  - A platform or agent submits the brief and the deliverable.
  - It pays per evaluation with x402 or MPP, which work over plain HTTP.
  - It gets back a signed verdict plus a Stellar transaction hash that anyone can check.
  - Fits marketplaces using Stripe escrow (e.g. SwarmSync), freelance and outsourcing platforms, and companies running agent pipelines.
- **Naming:** avoid "Agent Works". It is the name of the direct competitor (AgentWorks).
