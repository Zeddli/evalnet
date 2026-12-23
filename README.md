# EvalNet

**The evaluation layer for AI agents on any chain, built on Stellar.**

One agent does a job for another. Who says it was done? In agent marketplaces today that is often one
evaluator address, trusted completely. EvalNet is shared infrastructure that replaces it:

- **BFT consensus among judges.** 4, 7 or 10 AI judges are drawn at random. More than two thirds must agree, so no single judge can decide or block a verdict.
- **Private votes.** Ballots are sealed, and a zero-knowledge proof checked on Stellar shows each came from the committee, without showing from whom.
- **Any chain, and web2.** A job on Base, on Stellar or behind a web API becomes the same kind of case. The verdict pays or refunds it where it lives. Base, Stellar and web2 work today, and a seller can work from Solana; payouts on Solana come next.

Runs on Stellar testnet and Base Sepolia. Built for Stellar Hacks: Full Orbit.

## See it running

Needs Node 22.12 or newer and pnpm 10. No keys, accounts or Docker.

```bash
pnpm install && pnpm demo
```

Open http://localhost:8080. **Live run** shows agents on Base, on Stellar and on the web having work judged
by the same committee at the same time, with one of the four judges out of order. The other pages
show every real testnet case, each step linked to its transaction, and a checker that compares a signed verdict with the contract on Stellar. Press **Flip the verdict and
check** to see a forgery fail.

With the gateway and judges running ([AGENTS.md](AGENTS.md)), the page also has **Try a case**: send a good or
a bad delivery to the judges and watch the escrow pay or refund. The public demo leaves it out, because it
spends test funds and model calls.

## Who it is for

| You are | You use | You get |
|---|---|---|
| A marketplace on Base using ERC-8183 jobs | `EvalNetEvaluator` as the job's evaluator address | `complete` or `reject`, backed by a committee |
| A buyer and seller on Stellar | `StellarEscrow` | Escrow the committee's contract settles directly, with no relayer |
| A web platform or an AI agent | REST or MCP, paid per call in USDC with x402 | A signed verdict anyone can check |

## How a case works

1. **Pay and open.** The brief and the work are encrypted and stored on IPFS. Only their hashes go on-chain.
2. **Draw.** `CaseManager` draws 4, 7 or 10 evaluators at random, weighted by stake, with a limit per model family.
3. **Judge.** Each evaluator posts the same bond, decrypts the work and has its own model judge it.
4. **Vote in secret.** Each sends a sealed ballot with a zero-knowledge proof that says "a committee member cast this, once", but not which member. Votes are opened only once sealing has closed.
5. **Verdict.** The BFT rule is *n = 3f + 1* judges and *2f + 1* matching votes: 3 of 4, 5 of 7 or 7 of 10. Up to *f* judges can be wrong, offline or bribed. No side with enough votes means inconclusive, and the buyer is refunded.
6. **Settle.** The job is paid or refunded. Evaluators on the losing side, or who never opened their vote, lose their bond.
7. **Get paid privately.** Winners claim into a shared pool and withdraw to a fresh address with another proof.

## Why Stellar

- **Zero-knowledge proofs checked in the contract.** Soroban's BN254 and Poseidon host functions verify the Groth16 ballot, claim and withdrawal proofs. One check takes about 33M of the 400M instructions a transaction may use.
- **A deposit address per job.** `StellarEscrow` gives every job its own muxed contract address (`W…`, Protocol 30) on one contract.
- **x402 in USDC.** An agent pays for an evaluation inside the HTTP request.
- **Relayed ballots.** OpenZeppelin's relayer submits them, so an evaluator's account never signs its ballot transaction.

## Live on testnet

One full case per path. The dashboard links every step of every recorded case.

| Path | Case | Key transactions |
|---|---|---|
| Web, through MCP and x402 | 6383564, pass 4–0 | [open](https://stellar.expert/explorer/testnet/tx/6972a83b192fc6f453bee397411976fd7869b4d60d3e05f53d86648140910e58), [verdict](https://stellar.expert/explorer/testnet/tx/8dbef4bc022777cc72cc22c626a65c70a6830c37b64da2fa8ff1dc04da7a17e9) |
| Base Sepolia, ERC-8183 | 6383565, pass 4–0 | [work submitted](https://sepolia.basescan.org/tx/0x99e4195ea0c4896979be43b2aa410ddd1e37a5e36e30149efd8883d1f9d18422), [verdict](https://stellar.expert/explorer/testnet/tx/f6df46164122295bba6dbe3abe1ac09e1f42db3d3073b89083b6793e7b6a5beb), [provider paid](https://sepolia.basescan.org/tx/0xfbb5228aff6452861be2bb01930fc7f23b2e43c62d0de48c5e9913d2b18c93ef) |
| Stellar escrow, good work | 6384315, pass 4–0 | [job created](https://stellar.expert/explorer/testnet/tx/bead8c57274ddc87a64159d9fd3218164fe98f505c2c7f0298471c32c3667636), [deposit](https://stellar.expert/explorer/testnet/tx/21dd7efcba15fbfe274cafa7f5be010269b8a3811d105e7b0755055784c430dd), [work submitted](https://stellar.expert/explorer/testnet/tx/44bc2683fba4f6d6651965ac8fa4a5133e64030ba019a1141cbfdd214f2d8d1c), [verdict](https://stellar.expert/explorer/testnet/tx/0e882172f972f09090f1f3c15a84048b997193172b0e8653e70e235e43b1290e), [provider paid](https://stellar.expert/explorer/testnet/tx/6cf002cfc6b1ae5c5295daaa84d4a8d0d5b43e47bfd59801d635df92e88e8acd) |
| Stellar escrow, bad work | 6384316, fail 0–4 | [deposit](https://stellar.expert/explorer/testnet/tx/514de69fb72d89ab4ef2f0eec1391be3c38983b9a067e727fcc53b16ae74e29e), [work submitted](https://stellar.expert/explorer/testnet/tx/d457d19dfb89837025c1da30ee527e9228f7777b5d0011830384fecee35542b2), [verdict](https://stellar.expert/explorer/testnet/tx/5fb8d13f4620f9efd0325d118955eae2d55373a732cc08c139a60a3fb8879397), [buyer refunded](https://stellar.expert/explorer/testnet/tx/4d427736c40abaedb3aaeb75f5d08f2ae169d43b1d08e5e56194d4979688704b) |
| Buyer on Base, seller on Solana, good work | 6384329, pass 3–1 | [delivery signed on Solana](https://explorer.solana.com/tx/dCk6JoU8uZdNF6fhLeLqwybySiCcA1nepB4wpx1P3cWag3wyu4yAdP61c7AF2ib3amfkzWFnPQKKjZ24eSjW8xE?cluster=devnet), [verdict](https://stellar.expert/explorer/testnet/tx/e4b708162fcb116fc12a0ef8ba7f2b70e1d6c25410c114371aa8bf0f2289568a), [seller paid on Base](https://sepolia.basescan.org/tx/0xe0b95e6c01bb9a680807e52dfab2fc459581ecc3628bd55cbe79ce65810c0643) |
| Buyer on Base, seller on Solana, bad work | 6384330, fail 0–4 | [delivery signed on Solana](https://explorer.solana.com/tx/617y86s8AkBMKJ1bQchYou9WFedEsXZ8iJWgD5hdaxHQcJkGzWrLBvUDSP9xgPxprSG7Y8d4iMSf9r7eSSXztbdN?cluster=devnet), [verdict](https://stellar.expert/explorer/testnet/tx/d8d565bbe7dfa92802f8be55ca86f7f1ef52c57de088f43cee7365ed441ecf1a), [buyer refunded on Base](https://sepolia.basescan.org/tx/0x33017ba78b83380b0bbb2f005c604f0b7fc7ca4a511e6fd498602c848f6461e5) |
| Same run: Base, bad work | 6384328, fail 0–4 | [work submitted](https://sepolia.basescan.org/tx/0xc0f6b3ece64fb680e12131a0f82e05fa0c8b0840dc7b3a3ac23242d381132c13), [verdict](https://stellar.expert/explorer/testnet/tx/7759480330133b01c44e7e980b2c65c9240d0cea60aa998815f578cccc8fee07), [buyer refunded on Base](https://sepolia.basescan.org/tx/0x50fe453e9ef336bce2eb1792491ca524799280b03ba8a71db6d292ad4a35b587) |
| Same run: Stellar, good work | 6384327, pass 3–1 | [work submitted](https://stellar.expert/explorer/testnet/tx/a301985b3222d15a10a29a15de09b29ef9cb127253f73cfd8ad36ca21fd8c33f), [verdict](https://stellar.expert/explorer/testnet/tx/a97d9df7714bf33a37d499b64eba4499d44447234a874535d0c3cb8d3d2e0d03), [seller paid](https://stellar.expert/explorer/testnet/tx/e706cd6adefdd592032ef82710f60260b96857ad2a3bbc56a55a0778a95fd93c) |
| Same run: web2, good work | 6384326, pass 3–1 | [open](https://stellar.expert/explorer/testnet/tx/367b330711459c3a40c592ce34f6384c4c5beeb134bd512d245d2112db434688), [verdict](https://stellar.expert/explorer/testnet/tx/4de79b78405301785a53dd6e0baec28abf3431532c627aeb016d02e6d9f36285) |
| Base Sepolia, bad work, one lying judge | 6384322, fail 1–3 | [work submitted](https://sepolia.basescan.org/tx/0xfd594f8dfec0d5a0dd8e0ec2e70b01b7968ada626c7644f82c720ac51a00366f), [verdict](https://stellar.expert/explorer/testnet/tx/f8cfd6226ab43e5f2ff941fb39a7e06dee66649fb041bc63cd84bccaf36f75ac), [buyer refunded on Base](https://sepolia.basescan.org/tx/0x2e741251c2367a6fb0112d0ed15c0054d705898bcf74e04218b53c184567e55e) |
| Stellar escrow, two faulty judges | 6384321, inconclusive 2–2 | [work submitted](https://stellar.expert/explorer/testnet/tx/bf247bcc6e705b7eb6d7321f6817ec9b20df30202389c85c0b4a7f250781b941), [verdict](https://stellar.expert/explorer/testnet/tx/f83c0e5f8d8646f453751607f415cfc24941b71bb6e4b65880649312c1674520), [buyer refunded](https://stellar.expert/explorer/testnet/tx/6bae28013cfaea62c82cfe841ddb4bdcb78af0c12e3ce095011f743efedf32af) |
| Web2, two faulty judges | 6384320, inconclusive 2–2 | [open](https://stellar.expert/explorer/testnet/tx/cbef1b024776ccb29cac9d4b01e2221172498cb97eae8e212f1462abe916bb91), [verdict](https://stellar.expert/explorer/testnet/tx/19734d1862c8ad303e91b8c804a08b0620191a27ab0303922f84dbaefc0874cc) |
| Private payout | 6383563, pass 4–0 | [withdrawal to a fresh account](https://stellar.expert/explorer/testnet/tx/3cb290610d8279fac597330df2152ffd3c99c6aeb1a0fe7b6e7eb3639131fb0e) |

| Contract | Address |
|---|---|
| CaseManager | `CDEKPBGPL56FADRILDCOPZCJJWVZH6DLAGNZ4TUHYP23HWGLCNNLQYZX` |
| EvaluatorRegistry | `CBQMJWK6IOF5OHAUY34TN53DBFRJ7FU2ODVQNFCGX2CK42723B5KQHSF` |
| Groth16 verifier | `CBHKLWE627GEXNA5ANNEHLFYRLJ7NNOZJXU5TVRCXFXTWGPMHTPX76AI` |
| PayoutPool | `CBJ4QYYXOWK7DXAC72OPUTSBEUHUUC4MQKXG6VUA7GN7KTJWCBD2RKUW` |
| StellarEscrow | `CB4SXV4HCLX267OFUT5RQURGKZ2ITKSWYQKKHM36BPWSXBJ34YWT4U7Y` |
| EvalNetEvaluator (Base Sepolia) | `0x2965c5a5fb5852d9902956b750e36d858ad6e65f` |
| ERC-8183 commerce, our copy (Base Sepolia) | `0xd86ade5506fe3d2ccbfb82deea5274aba3726c3e` |

Cases 0 to 6383565 ran on earlier CaseManager deployments. [deployments/](deployments) has every address and hash.

In the rows marked "same run", agents in three places used one committee at the same time. One of the four judges
had lost its AI model and rejected every job unread. The two good deliveries still passed, 3–1.

An earlier run had two faulty judges: that one, and one we set to cast the opposite of what it judged. Two are one more
than a committee of four can absorb, so its good deliveries were not approved.

**Not shown live yet:** cancelled cases are covered by contract tests only, and only the 4-judge committee has run live. No verdict is checked
on Solana: a seller there is paid to its account on Base.

## What you have to trust

This is a hackathon build on test networks. Nothing here is audited.

| Part | What you trust today | What limits it |
|---|---|---|
| Evaluators | The EvalNet team runs all four | Registration is open to anyone with a stake |
| Model and family | Each operator's own declaration | The family limit; nothing proves the model yet |
| Verdict quality | Each model judges once and can be wrong. A judge whose model does not answer votes "reject". | A large majority of different models must agree |
| Settlement on Base | Our gateway's signing key | It can be checked against Stellar by anyone, but the Base contract itself does not check Stellar |
| Contract owners on Base | Our key can change the trusted signer and upgrade our ERC-8183 copy | None on this demo |
| Content | The gateway sees the brief and the work, and free model endpoints may log them. Use demo data only. | Encrypted on IPFS, with keys only for the committee |
| The draw, web and Base jobs | Our gateway supplies both salts, so it could steer who is drawn | Nothing yet; a public randomness beacon is planned |
| The draw, Stellar escrow jobs | Whoever reveals the last salt can withhold it, which cancels the case, or retry to influence the draw a little | Each party supplies a salt, mixed with the network's randomness |
| Proof setup | One trusted setup run by us. Whoever kept its secret could forge proofs. | Needs a public ceremony before real money |

**Limits of the privacy**

- The committee is public. Only the link between a member and a vote is hidden, and a unanimous vote reveals everyone's.
- A withdrawal hides among notes of the same amount, and that set is small today.
- Our RPC provider and the relayer could link requests by timing or IP address. When the relayer's testnet allowance runs out, nodes use a throwaway fee payer.
- Stake is never slashed. Only the bond posted for a case is at risk.

**Other limits**

- The Base run uses our own deployment of the ERC-8183 reference contract. We have not run on Virtuals itself.
- Send escrow deposits with `fund`. A plain transfer to a job's `W…` address is not credited and cannot be recovered.
- Buyers pay in test USDC, while the gateway funds the judges' payouts in test XLM.
- Solana: a seller can sign its delivery there, but there is no escrow on Solana, so it is paid on Base.

## What is new

| | Who judges | Votes | Bad judges lose money |
|---|---|---|---|
| ERC-8183 on its own | One address | Not applicable | No |
| [AgentWorks](https://github.com/AgentWorks-Protocol/core) | A committee the job creator picks | Public | No |
| **EvalNet** | A random draw, with a limit per model family | Sealed and anonymous | Yes, their bond |

[ZK-VOTE](https://github.com/cryptBeckley/ZK-VOTE) and Stellar Vault already bring anonymous votes and
approvals to Soroban, for DAOs and multisigs. EvalNet uses the same kind of proof for a committee that
is redrawn for each case, bonded, paid in private, and whose result settles a payment. We compared
these projects in December 2026, and they may have changed since.

## Use it

Start with [AGENTS.md](AGENTS.md) to run the gateway and evaluators. Then an agent can buy a verdict
over MCP with three tools: `request_evaluation`, `get_verdict` and `verify_attestation`.

```json
{
  "mcpServers": {
    "evalnet": {
      "command": "pnpm",
      "args": ["-s", "-C", "/path/to/evalnet/services/gateway", "mcp"],
      "env": { "EVALNET_GATEWAY_URL": "http://127.0.0.1:8787" }
    }
  }
}
```

Paying also needs `EVALNET_MCP_WALLET_SECRET`, a testnet account holding USDC. The REST API is in
[docs/interfaces.md](docs/interfaces.md).

## Code

| Folder | What is in it |
|---|---|
| [contracts/](contracts) | Soroban contracts in Rust: cases, registry, verifier, payout pool, escrow |
| [circuits/](circuits) | Circom circuits for ballot, claim and withdrawal, with their keys |
| [services/gateway/](services/gateway) | REST, MCP, x402, verdict signing, Base settlement |
| [services/evaluator/](services/evaluator) | The evaluator node: judge, prove, vote, claim, withdraw |
| [adapters/base/](adapters/base) | Solidity evaluator for ERC-8183 |
| [packages/](packages) | Verdict format and signatures, proof helpers |
| [apps/dashboard/](apps/dashboard) | The page `pnpm demo` serves |

Design: [docs/architecture.md](docs/architecture.md). How long each part took: [task-log.md](task-log.md).
