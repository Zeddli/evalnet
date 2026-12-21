# EvalNet: reference links

Every link the build needs, grouped by build lane (see `build-plan.md`). Compiled 21 Dec 2026.

**How to read the links**
- ✅ Opened and read during research (18–21 Dec). The notes come from what the page said.
- ◻️ A standard project home page that we did not open this session. Check it before relying on it.

**Pinned versions** (from the hackathon Resources tab ✅): Protocol 30 "Bell" on testnet and mainnet, Stellar CLI 30.0.1, soroban-sdk 30.0.0, JS SDK `@stellar/stellar-sdk` 17.4.0, Node ≥ 22.12. The live list is at https://developers.stellar.org/docs/networks/software-versions

---

## 0. Hackathon

| Link | Why |
|---|---|
| ✅ https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail | Submission requirements and judging (working product 30, innovation 25, market fit 25, code quality 20) |
| ✅ https://dorahacks.io/hackathon/stellar-hacks-full-orbit/rules | Official rules: only work done 14–29 Dec counts; the repo is judged as it stood at the deadline; payee ID check through Didit |
| ✅ https://dorahacks.io/hackathon/stellar-hacks-full-orbit/resources | The organizers' list of 2026 Stellar docs |
| ✅ https://dorahacks.io/hackathon/stellar-hacks-full-orbit/ideas | Ideas plus the list of "already built a lot" themes to avoid |
| ✅ https://t.me/+xbR70co9lYU1YmQx | Stellar Hacks Telegram group (ask questions here) |
| ✅ https://discord.gg/stellardev | Stellar Dev Discord |
| ✅ https://github.com/briwylde08/stellar-hackathon-faq | Hackathon FAQ |

## 1. Stellar core (every lane)

| Link | Why |
|---|---|
| ✅ https://developers.stellar.org/ | Docs home |
| ✅ https://developers.stellar.org/llms.txt | Machine-readable docs index to give your AI coding assistant |
| ✅ https://developers.stellar.org/docs/build/building-with-ai | Connecting Raven MCP, the Docs MCP and Stellar Skills to your agent |
| ✅ https://skills.stellar.org/ | Stellar Skills (agent-readable guides) |
| ✅ https://raven.stellar.org/mcp | Raven MCP server (docs plus live ecosystem data) |
| ✅ https://developers.stellar.org/docs/tools/cli | Stellar CLI |
| ✅ https://developers.stellar.org/docs/tools/sdks | SDK list |
| ✅ https://developers.stellar.org/docs/tools/scaffold-stellar | Scaffold Stellar: contracts, frontend and typed clients in one project |
| ✅ https://developers.stellar.org/docs/tools/openzeppelin-contracts | OpenZeppelin Contracts for Stellar |
| ✅ https://lab.stellar.org | Stellar Lab: fund testnet accounts, inspect transactions |
| ✅ https://lab.stellar.org/network-limits | Live resource limits (check proof-verification cost against these) |
| ✅ https://developers.stellar.org/docs/data/apis/rpc/providers | RPC providers |
| ✅ https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/queryEvents | `queryEvents` (beta): evaluator nodes and the dashboard watch events through this |
| ✅ https://developers.stellar.org/docs/build/guides/testing/fuzzing | Fuzzing and property tests (for `case_core`) |
| ✅ https://developers.stellar.org/docs/learn/fundamentals/contract-development/environment-concepts.md | **PRNG warnings:** validators can bias `env.prng()`, and its output is public once the ledger is nominated, so never use it alone |
| ✅ https://stellar.org/protocol-upgrades | All protocol upgrades |
| ✅ https://github.com/lumenloop/stellar-ecosystem-db | Ecosystem database (for checking prior art) |

## 2. Privacy and ZK (Lane A)

| Link | Why |
|---|---|
| ✅ https://developers.stellar.org/docs/build/apps/zk | BN254 and Poseidon host functions (CAP-74/75/80). Poseidon needs the soroban-sdk `hazmat-crypto` feature. |
| ✅ https://developers.stellar.org/docs/build/apps/privacy | Hub page: Private Payments, Confidential Tokens, verifiers |
| ✅ https://stellar.org/blog/developers/stellar-x-ray-protocol-25-upgrade-guide | P25: BN254 + Poseidon |
| ✅ https://stellar.org/blog/foundation-news/stellar-yardstick-protocol-26-upgrade-guide | P26: more BN254 maths (MSM, field operations) |
| ✅ https://github.com/stellar/soroban-examples/tree/main/groth16_verifier | **Base for our verifier.** Has BN254 and BLS12-381 versions with `verify_proof(vk, proof, public_inputs)`. Takes snarkjs JSON. Its BN254 version is only tested with Gnark fixtures, so **Circom on BN254 is spike T1**. Demo only and not audited. |
| ✅ https://github.com/NethermindEth/stellar-private-payments | Stellar Private Payments (Option A for payouts). Circom + Groth16, proving in the browser via WASM. Testnet pools are XLM and EURC (no USDC) and use block-lists. Alpha and not audited. |
| ✅ https://github.com/NethermindEth/stellar-private-payments/blob/main/deployments/testnet/deployments.json | Testnet pool contract IDs (EURC pool `CC3ON5MX…`) |
| ✅ https://stellar.org/blog/developers/developer-preview-stellar-private-payments | Its model, view keys, allow/block lists, SDK calls |
| ✅ https://github.com/NethermindEth/rs-soroban-ultrahonk | Noir/UltraHonk verifier. **Not used:** it doesn't hide inputs yet. |
| ✅ https://stellar.org/blog/developers/risc-zero-verifier | RISC Zero verifier (phase 2: proven mechanical checks) |
| ✅ https://docs.openzeppelin.com/stellar-contracts/tokens/confidential/confidential | Confidential Tokens (phase 2; its verifier isn't zero-knowledge yet) |
| ◻️ https://docs.circom.io/ | Circom language and compiler |
| ◻️ https://github.com/iden3/circomlib | `poseidon.circom`, Merkle proof parts |
| ◻️ https://github.com/iden3/snarkjs | Groth16 setup, proving, `.zkey`, verification key export |
| ◻️ https://github.com/iden3/circomlibjs | Poseidon in JS (must match the host function; spike T1 checks this) |

## 3. Soroban contracts and Stellar-native escrow (Lane B)

| Link | Why |
|---|---|
| ✅ https://stellar.org/blog/developers/bell-protocol-30-upgrade-guide | P30: **muxed contract addresses** (CAP-84; W-addresses; use `MuxedAddress` arguments; can't be a storage key), ML-DSA, millisecond timestamps |
| ◻️ https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0023.md | SEP-23 strkeys (W-address format) |
| ✅ https://stellar.org/blog/developers/adapter-protocol-28-upgrade-guide | P28: shared contract code, sparse maps |
| ✅ https://stellar.org/blog/foundation-news/stellar-zipper-protocol-27-upgrade-guide | P27: delegated authentication |
| ✅ https://developers.stellar.org/docs/build/smart-contracts/example-contracts/delegate-auth | Delegated-auth example contract |
| ✅ https://developers.stellar.org/docs/tokens/asset-issuance-stack | How SAC and SEP-41 tokens behave (testnet USDC) |
| ✅ https://stellar.org/blog/ecosystem/stellar-defi-security-standards-and-best-practices | Security checklist to cite in the README |

## 4. Payments: x402, MPP, relayer (Lanes C and D)

| Link | Why |
|---|---|
| ✅ https://developers.stellar.org/docs/build/agentic-payments | Agentic payments overview |
| ✅ https://developers.stellar.org/docs/build/agentic-payments/x402 | x402 on Stellar: `@x402/stellar`, `exact` scheme, networks `stellar:testnet` / `stellar:pubnet` |
| ✅ https://developers.stellar.org/docs/build/agentic-payments/x402/built-on-stellar | OpenZeppelin facilitator. Testnet URL `https://channels.openzeppelin.com/x402/testnet`; get a key at `https://channels.openzeppelin.com/testnet/gen`. **Keys can't be retrieved later, so save them.** |
| ✅ https://github.com/stellar/x402-stellar | x402 Stellar repo |
| ✅ https://developers.stellar.org/docs/build/agentic-payments/mpp | MPP: `@stellar/mpp` + `mppx`; one-off charges and payment-channel sessions |
| ✅ https://developers.stellar.org/docs/build/agentic-payments/mpp/channel-guide.md | Channel flow (cumulative vouchers). The example store is in memory only, so make ours persistent. |
| ✅ https://github.com/stellar/stellar-mpp-sdk | MPP SDK repo |
| ✅ https://developers.stellar.org/docs/tools/openzeppelin-relayer | **OpenZeppelin Relayer (Channels):** submits ballots and claims so the operator's address never appears |
| ✅ https://developers.stellar.org/docs/tools/cli/agent-cli | Stellar CLI for agents (`stellar token …`, `--build-only`) |
| ✅ https://stellarwalletskit.dev | Stellar Wallets Kit (dashboard wallet connection) |

## 5. Cross-chain and fees (Lane D)

| Link | Why |
|---|---|
| ✅ https://developers.stellar.org/docs/tokens/cross-chain-transfers | Circle CCTP on Stellar (works on testnet) |
| ✅ https://developers.circle.com/cctp/references/stellar-contracts | CCTP contract addresses on Stellar |
| ✅ https://docs.axelar.dev/gmp/integrations/stellar/intro | **Phase 2:** Axelar GMP from Soroban (`pay_gas` → `call_contract`). Testnet chain `stellar-2026-q1-2`, gateway `CB2JYOOZ…`. Base and Solana as destinations are unconfirmed. |
| ✅ https://docs.layerzero.network/v2/developers/stellar/oapp/overview.md | Phase 2 alternative: LayerZero OApp (`__lz_send`, `set_peer`). CLI v25.1.0 has a bug, so use the JS SDK. |
| ✅ https://docs.layerzero.network/v2/developers/stellar/overview | LayerZero on Stellar overview |

## 6. Base Sepolia: Virtuals ACP / ERC-8183 (Lane D)

| Link | Why |
|---|---|
| ✅ https://eips.ethereum.org/EIPS/eip-8183 | **ERC-8183 spec + reference `AgenticCommerce.sol`:** one evaluator per job; `complete` / `reject(jobId, bytes32 reason, bytes optParams)`; `claimRefund` after `expiredAt`; evaluator fee only on complete |
| ✅ https://github.com/Virtual-Protocol/acp-node | Virtuals ACP Node SDK (`@virtuals-protocol/acp-node`) |
| ✅ https://raw.githubusercontent.com/Virtual-Protocol/acp-node-v2/main/README.md | ACP Node SDK v2 (`@virtuals-protocol/acp-node-v2`) |
| ✅ https://docs.base.org/ai-agents/skills/plugins/virtuals.md | Base docs on the Virtuals plugin. Sandbox is Base Sepolia, chain ID 84532. Evaluators sign up through the Virtuals app's Signers tab. |
| ✅ https://forkast.news/the-machine-as-buyer-virtuals-acp-and-the-evaluator-problem/ | "The evaluator problem" (for the pitch) |
| ✅ https://github.com/AgentWorks-Protocol/virtuals-adapter | **Competitor:** an evaluator committee plugged into ACP. Copy its integration pattern; set ours apart on privacy, random draw and slashing. |
| ✅ https://github.com/AgentWorks-Protocol/core | Competitor core: committee, escrow, UMA arbitration on Base Sepolia |
| ◻️ https://book.getfoundry.sh/ | Foundry (forge / cast / anvil) |
| ◻️ https://docs.base.org/ | Base docs (Sepolia RPC, faucets) |
| ◻️ https://github.com/coinbase/x402 | x402 on Base (Base USDC fees) |

## 7. Solana devnet (Lane D)

| Link | Why |
|---|---|
| ◻️ https://www.anchor-lang.com/docs | Anchor framework (escrow program) |
| ◻️ https://solana.com/docs | Solana docs. Look up the **Ed25519 signature-verification program** (the native program used to check attestation signatures) and the devnet faucet. |
| ◻️ https://docs.axelar.dev/gmp/integrations/solana/intro | Phase 2: Axelar GMP for Solana |

## 8. Gateway, MCP and storage (Lane C)

| Link | Why |
|---|---|
| ◻️ https://modelcontextprotocol.io/ | MCP spec and TypeScript SDK (`request_evaluation`, `get_verdict`, `verify_attestation` tools) |
| ◻️ https://docs.pinata.cloud/ | IPFS pinning (NoCap used Pinata) |
| ◻️ https://github.com/paulmillr/noble-curves | X25519 / ed25519 / secp256k1 in TypeScript (encryption keys and attestation signatures) |
| ◻️ https://drand.love/ | Phase 2 randomness beacon |

## 9. Market and competitors (for the pitch and README)

| Link | Note |
|---|---|
| ✅ https://near.ai/blog/introducing-near-ai-agent-market | NEAR: escrow plus a single "dispute agent" |
| ✅ https://stack.olas.network/mech-server/ | Olas Mech: response hash and reputation score, no evaluator slot |
| ✅ https://swarmsync.ai/state-of-a2a-commerce-2026 | SwarmSync: Stripe escrow; a Web2-side target |
| ✅ https://www.x402bazaar.org/ | x402 Bazaar (discovery only) |
| ✅ https://stellarvault-olive.vercel.app/ | Prior art: confidential multisig with ZK approvals (testnet) |
| ✅ https://github.com/cryptBeckley/ZK-VOTE | Prior art: anonymous voting on Soroban (BN254 + Poseidon). **Check its circuits** before writing ours. |
| ✅ https://stellar.org/blog/foundation-news/q3-2026-the-rail-put-to-work | SDF Q3 report: metrics and priorities |
