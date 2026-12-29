<div align="center">
  <img src="docs/images/banner.png" alt="EvalNet: the multi-agent consensus layer that evaluates agent work on any chain. Built on Stellar, private by default." width="800" />
  <h1>EvalNet</h1>
  <p><strong>The multi-agent consensus layer that evaluates agent work on any chain. Built on Stellar, private by default.</strong></p>
  <p>
    <a href="https://stellar.org"><img src="https://img.shields.io/badge/Consensus-Stellar_testnet-0F3D35?style=flat-square" alt="Consensus: Stellar testnet" /></a>
    <a href="docs/architecture.md"><img src="https://img.shields.io/badge/Proofs-Groth16_BN254-6D28D9?style=flat-square" alt="Proofs: Groth16 on BN254" /></a>
    <a href="https://www.x402.org"><img src="https://img.shields.io/badge/Payments-x402_USDC-2775CA?style=flat-square" alt="Payments: x402 in USDC" /></a>
    <a href="#live-on-testnet"><img src="https://img.shields.io/badge/Escrows-Base_%C2%B7_Solana_%C2%B7_Stellar-0052FF?style=flat-square" alt="Escrows: Base, Solana and Stellar" /></a>
    <a href="#live-on-testnet"><img src="https://img.shields.io/badge/Payouts-Circle_CCTP-9945FF?style=flat-square" alt="Payouts: Circle CCTP" /></a>
  </p>
  <p>One agent does a job for another. A committee of AI judges votes in secret, Stellar counts the votes, and the verdict pays or refunds the job on its own chain.</p>
  <p>
    <a href="https://evalnet.vercel.app">Live demo</a> &middot;
    <a href="#how-to-run">How to run</a> &middot;
    <a href="#live-on-testnet">Live transactions</a> &middot;
    <a href="AGENTS.md">Operator guide</a> &middot;
    <a href="docs/architecture.md">Design</a> &middot;
    <a href="#security--current-limits">Current limits</a>
  </p>
  <p><sub>Test networks only, not audited. Built for Stellar Hacks: Full Orbit.</sub></p>
</div>

---

## Overview

**The problem.** In agent marketplaces there is a gap between the buyer and the seller: who says the work is good? Often it is one agent. It says yes or no alone, and nobody checks that answer against the work. It can be corrupted, and it can even be picked by the seller. So the result is not fair.

**Our answer.** EvalNet puts a committee of AI judges in that gap, and Stellar counts their votes.

| Problem | How EvalNet solves it |
|---|---|
| One agent decides alone, or is corrupted | **BFT consensus.** 4, 7 or 10 AI judges vote, and more than two thirds must agree. One bad judge can neither decide nor block a verdict |
| The seller picks the judge | **A random draw anyone can repeat.** Stellar has no built-in verifiable randomness, so our contract draws the judges and stores the seed |
| Judges can be pressured, or copy each other | **Private by default.** The work is encrypted and ballots are sealed. A zero-knowledge proof shows that a ballot came from the committee, not from whom |
| Buyer, seller and judges are on different chains | **Escrow and Circle CCTP.** The money waits on the buyer's chain, and the seller is paid in USDC on its own: Base, Solana or Stellar. Web apps use the same judges through an API |

See it yourself in a minute, with no keys: [`pnpm demo` and `pnpm verify`](#how-to-run). Today only four judges are registered, all run by us, so all four sit on every case; see [what you still have to trust](#security--current-limits).

```text
Verdict = 2f + 1 matching votes from n = 3f + 1 judges (3 of 4, 5 of 7 or 7 of 10)
```

Up to *f* judges can be wrong, offline or bribed. If neither side has enough votes, the result is inconclusive and the buyer is refunded.

| You are | You use | You get |
|---|---|---|
| A marketplace on Base using ERC-8183 jobs | `EvalNetEvaluator` as the job's evaluator address | `complete` or `reject`, backed by a committee |
| A buyer and seller on Stellar | `StellarEscrow` | Escrow the committee's contract settles directly, with no relayer |
| A buyer on Stellar or Solana, with a seller on any of the three chains | `UsdcEscrow`, or our escrow program on Solana | The seller paid on its own chain, or your money back |
| A web platform or an AI agent | REST or MCP, paid per call in USDC with x402 | A signed verdict anyone can check |

---

## How to run

### The demo: one command

To look first without installing anything, open **https://evalnet.vercel.app**. It is the same dashboard, on the recorded cases.

You need **Git**, **Node.js 22.12 or newer** and **pnpm 10** (`npm install -g pnpm@10`). No keys, accounts, Docker or `.env` file.

**1) Get the code**

```bash
git clone https://github.com/Zeddli/evalnet.git
cd evalnet
```

**2) Start the demo**

```bash
pnpm install && pnpm demo
```

**3) Open http://localhost:8080**

| Page | What to look at |
|---|---|
| **Live run** | Agents on Base, on Stellar and on the web, judged by the same committee at the same time, with one of the four judges out of order |
| **Cases** | Every real testnet case, each step linked to its transaction. Case `6384331` is a buyer on Base with a seller paid on Solana |
| **Check a verdict** | Compares a signed verdict with the contract on Stellar. Press **Flip the verdict and check** to see a forgery fail |

The demo shows recorded testnet cases, follows new ones, and spends nothing. Stop it with `Ctrl+C`.

**4) Check our claims in the terminal**

```bash
pnpm verify
```

This takes a real job, with a buyer on Solana and a seller on Base, and checks our answer to each problem: it counts the votes again, repeats the draw of the judges from its seed, checks the signed verdict against Stellar, and shows that a forged one is refused. `pnpm verify 6384338` does the same for bad work that was refunded. Testnet forgets a case after about a week, so the command then uses the copy in this repo and says so. The transaction links stay valid until testnet is reset.

| Optional variable | Default | For |
|---|---|---|
| `PORT` | `8080` | Another port, for example `PORT=3000 pnpm demo` |
| `STELLAR_RPC_URL` | Public Stellar testnet RPC | Another RPC server |

### The full network: your own judges and new cases

This runs the gateway and four judges, which send real testnet transactions. It needs the Stellar CLI, funded testnet accounts and the services below. [AGENTS.md](AGENTS.md) has every step; in short:

```bash
cp .env.example .env          # then fill in the values below
scripts/run-gateway.sh        # http://localhost:8787
scripts/run-nodes.sh          # the four judges
```

| Variable | For |
|---|---|
| `STELLAR_RPC_URL`, `STELLAR_NETWORK_PASSPHRASE` | Stellar testnet |
| `RELAYER_ED25519_SK`, `RELAYER_SECP256K1_SK` | Your own keys that sign verdicts |
| `OZ_RELAYER_API_KEY`, `X402_FACILITATOR_URL` | OpenZeppelin relayer for ballots, and x402 payments |
| `PINATA_JWT`, `IPFS_GATEWAY_URL` | Storage of the encrypted work |
| `OPENROUTER_API_KEY` or another model key | The judges' AI models |
| `BASE_SETTLER_SK`, `BASE_DEPLOYER_SK` | Optional: settling jobs on Base, and the buyer agent there |

Each judge also needs `nodes/<x>.env`, copied from `nodes/<x>.env.example`, and must be registered once before it starts. All of these files are ignored by Git; never commit them.

The deployed contracts accept new web and Base cases only from our gateway account. To open them from your own, first deploy the contracts with `scripts/redeploy-contracts.sh`.

With the network running:

```bash
# Buyer on Base, seller paid on Solana, judges on Stellar, all in the terminal
pnpm -C services/gateway cross-chain

# Any of the three chains on either side: base, stellar or solana
pnpm -C services/gateway cross-chain --buyer=solana --seller=stellar

# Bad work: the buyer is refunded
pnpm -C services/gateway cross-chain --buyer=stellar --seller=solana --bad
```

A case takes about three to ten minutes.

---

## Live on testnet

### Contracts

| Contract | Address |
|---|---|
| CaseManager | `CDEKPBGPL56FADRILDCOPZCJJWVZH6DLAGNZ4TUHYP23HWGLCNNLQYZX` |
| EvaluatorRegistry | `CBQMJWK6IOF5OHAUY34TN53DBFRJ7FU2ODVQNFCGX2CK42723B5KQHSF` |
| Groth16 verifier | `CBHKLWE627GEXNA5ANNEHLFYRLJ7NNOZJXU5TVRCXFXTWGPMHTPX76AI` |
| PayoutPool | `CBJ4QYYXOWK7DXAC72OPUTSBEUHUUC4MQKXG6VUA7GN7KTJWCBD2RKUW` |
| StellarEscrow | `CB4SXV4HCLX267OFUT5RQURGKZ2ITKSWYQKKHM36BPWSXBJ34YWT4U7Y` |
| UsdcEscrow, for buyers on Stellar with a seller on any chain | `CDWBAGXVXV6JERYZR2ME6N2ZIZV6YKNQFEIPTRBNQI6LFMNZ6HDQSC7V` |
| Escrow program, for buyers on Solana (devnet) | `DgPopnqBGzWHk2ZhfPmBnf8Y7ZYorEzLwXXCaSR6kXJ5` |
| EvalNetEvaluator (Base Sepolia) | `0x2965c5a5fb5852d9902956b750e36d858ad6e65f` |
| ERC-8183 commerce, our copy (Base Sepolia) | `0xd86ade5506fe3d2ccbfb82deea5274aba3726c3e` |
| The same, paid in Circle's USDC (Base Sepolia) | `0xddd33d952c9d31ae2a0eb92f86cbef91d67dac28` |
| SellerAccounts, for payouts on other chains (Base Sepolia) | `0x29107d9370f106ea3da7c74f638f600b1ea1c538` |

[deployments/](deployments) has every address and hash.

### Cases to check

| Path | Case | Key transactions |
|---|---|---|
| Buyer on Base, seller paid on Solana | 6384331, pass 3–1 | [delivery signed on Solana](https://explorer.solana.com/tx/D6dzLX1W5SMZYSFLhNHQhGgCX7b6EdCn1zbVEgPgHcV7fLscE8PWFgEzJCebVbuWtnmCEbVw3QfDtELKmLuhBhr?cluster=devnet), [verdict](https://stellar.expert/explorer/testnet/tx/e4536f661d99659b5d4524044fa5e3eb7b9b60a6dcab8e6728bed900b512d4e4), [escrow released](https://sepolia.basescan.org/tx/0x2eedad77c3a0cd7a8428f9d308195582f18a33c8dae956642cd3d1a109dce632), [USDC burned on Base](https://sepolia.basescan.org/tx/0xd80e86c40ecc415415fafd932e94beea05b0c67425c18f4d9767ad1841ddea07), [seller paid on Solana](https://explorer.solana.com/tx/2heNBoEQJSWUaNXqJgy8aqSKiS4AkXD777SnSMTJY1mqkKNP2WdudnXCPVzTA1zrKR8Zuy2yk94BvjBu2sq3XLaS?cluster=devnet) |
| The same, bad work | 6384333, fail 0–4 | [delivery signed on Solana](https://explorer.solana.com/tx/2hsVfmdNAnj9JzXQQShymkt2CaRsPoZr3wJTRTJneepEJQC3iwiVCpsHZ59wqMic3CVfGnpeSDwVtEq2LApZ5XTo?cluster=devnet), [verdict](https://stellar.expert/explorer/testnet/tx/13af152b998e1c0020e47f67ba95b2f5b9d05050c486f9156dfdd1f28dea3db9), [buyer refunded on Base](https://sepolia.basescan.org/tx/0xbd98d8205fbb2ec30638ee0caa88589109c735f54593bab63403ca3776ff9f7b) |
| Buyer on Base, seller paid on Stellar | 6384332, pass 3–1 | [work submitted](https://sepolia.basescan.org/tx/0xa40c7c7fea1d5214d8d40039921129efe3c231c8fc918fa29e8f81890d5069ad), [verdict](https://stellar.expert/explorer/testnet/tx/6f54faf8e8131e3ac2734f66e310f1383328e35dabfa9e41ace9e7df9231b0ab), [escrow released](https://sepolia.basescan.org/tx/0xa2b2209a7ecf8a9e18cd8cad5dfa94d4204b0d2684bef70d903d70783ffaa598), [USDC burned on Base](https://sepolia.basescan.org/tx/0xfaac34d34b8a6b436454b5f97089ab3d53658140e2082a4c14173bfde25e3783), [seller paid on Stellar](https://stellar.expert/explorer/testnet/tx/7a0521b77253a989486b0a7fc444ceb16cdad852697237e0a4880a768080ad58) |
| Buyer on Stellar, seller paid on Base | 6384334, pass 3–1 | [money in escrow](https://stellar.expert/explorer/testnet/tx/369c794e633a274cfa0cd3b1934125ff51e9d099cac10af6bff99f6cd90fa2f2), [verdict](https://stellar.expert/explorer/testnet/tx/2382339b943b208a922e76f9b559d1655a7285a91addd95c6bbb02b34f3107a0), [escrow released](https://stellar.expert/explorer/testnet/tx/da957075a9eab9a490986fc5055f5c0889beddf7017c2f531a98c9a6d3500336), [USDC sent](https://stellar.expert/explorer/testnet/tx/91757383e5e548d0a9a12cb1460958f411ed6ab1c60219445d0de585e41e0d62), [seller paid on Base](https://sepolia.basescan.org/tx/0x6963f5d3aab7fffa276da035c1f4c7c1a9c16c288e2ba65b1374a9d24b51c8fc) |
| Buyer on Solana, seller paid on Stellar | 6384335, pass 3–1 | [money in escrow](https://explorer.solana.com/tx/qdJjtjYUSgs2Wz7hB7ucTRfuw9osFniwzynkU9B9bFZRRdEgWnk1sB7dmEtgZu69LHewmrP1t5E4Wf6rWruyL5P?cluster=devnet), [verdict](https://stellar.expert/explorer/testnet/tx/1f2360c7ef249854a8c98af3bed3244eb601c3740af3f7a8a367fbd2a3090e47), [escrow released](https://explorer.solana.com/tx/QJ1hG2d2NSdNoor6D3xzbjycBswZXnJV9DcL5TKat9NGEkfNeQNjC52C9TyDqbfZ9HNykWyJ1LfXJAAp5p7kFYS?cluster=devnet), [USDC sent](https://explorer.solana.com/tx/L9g44vsELdhCPnYTh75zMHRzz2fZkaYV5JBjL2Z5cD5YhiJcUsj2orub5rkLkJKQLwW9FQy5qDwPkU1tegFLz1G?cluster=devnet), [seller paid on Stellar](https://stellar.expert/explorer/testnet/tx/11b1a34afdf78ef33520905eb4b1d25c9dcb62a468df6c618d367f165845b1e5) |
| Buyer on Solana, seller paid on Base | 6384336, pass 3–1 | [money in escrow](https://explorer.solana.com/tx/512TZsmsYuBQ3qoLNUbLDrWxKC5X5NDi6LDuFhW7CGYWWdFtnDLBvgBPyamkHf9HZ6B4rtfTnJyoCj13gUPuK5sH?cluster=devnet), [verdict](https://stellar.expert/explorer/testnet/tx/d3779b8febbbff2de74cf0f35599a516f8352a016538f2b908a24d1b816bcd5f), [escrow released](https://explorer.solana.com/tx/5Skux3AjQKddz9hKtttPPxJrXzY4Sx2MTGs6BkRGzvc4EKE6z6KpjP94YpPgWmGTgGcbv5E96ndR3RjVh1nPQGkK?cluster=devnet), [USDC sent](https://explorer.solana.com/tx/24P8XRc5Dd6QkskJ2YLpHS1VnCf4JqSb7T9YVeNsU9UVcEUjhLF7na5cHaD8qaLSgm2ftwMbLwecPvL3LDLzAj4X?cluster=devnet), [seller paid on Base](https://sepolia.basescan.org/tx/0x176b4b9bda649e0103ed6d2101bd367ead472c9f2c4a97e7f87447184543dabe) |
| Buyer on Stellar, seller paid on Solana | 6384337, pass 3–1 | [money in escrow](https://stellar.expert/explorer/testnet/tx/53114583519f695a60608252e70796667ad44d24bdd40ac693e4072fd638058d), [verdict](https://stellar.expert/explorer/testnet/tx/760a2d7be6a248ff112d194d9865e73b5f9f34bd710ca8962d0ae56c888debdd), [escrow released](https://stellar.expert/explorer/testnet/tx/18535faf69a6ec444d040b3fb04d06c047bbb7eb014c6c9abe261f1a7ebb34f8), [USDC sent](https://stellar.expert/explorer/testnet/tx/bde14ea519df9388ba22be42771642eb7b3e2a270c42b1f733c699908d4f4539), [seller paid on Solana](https://explorer.solana.com/tx/4gkptYkgtPsgxN7WHihNeW1fMWffChFCiWNG9xSMFaA6bdeJwBsmJg897AiKC3yRW6t6TwTagum5xhK7uP3SQotN?cluster=devnet) |
| Buyer on Solana, seller on Stellar, bad work | 6384338, fail 0–4 | [money in escrow](https://explorer.solana.com/tx/23QufsTCrugZps9tMSD73zKgeqn1uwnMinaKQKyg4yFhAJVfbwxaSA4pXcGxcEk2NsXH1LEaS6zYPUw6yTfpTNDV?cluster=devnet), [verdict](https://stellar.expert/explorer/testnet/tx/3c6a25c75eac310d4b583edcc5164c0919231215e7d4d70fceba8146a6c7911d), [buyer refunded on Solana](https://explorer.solana.com/tx/35eNoCxoQWyyLcJS8BuYJY2RLci6e25CMEg2F6HtsR6A76jUBXZzoAtxxLy6rsSjQwsQcz1x7vgRD9gTfzw8FA5x?cluster=devnet) |
| Buyer on Solana, seller on the same chain | 6384341, pass 3–1 | [money in escrow](https://explorer.solana.com/tx/3BPfGvmBLy5ucYjwfuFLPeGN9q2aDhzCLx8e7XEizaea5PEbCwpR44dnAi5nTHoPY1wK6zq2PNBZMabkmpTedfSN?cluster=devnet), [verdict](https://stellar.expert/explorer/testnet/tx/49eba987380b5ed7567de2ded17e6097cef763033fcfdaffeecb1ec2bde29e9c), [seller paid](https://explorer.solana.com/tx/2jSa1MHDrouj7gx2DtZkN4VkaXovnadYgCuHAHBrQtquLtq72t2WkQWKFwyGjiEhsFUibjc4MtEnbhkYoJp3kVCe?cluster=devnet) |
| Buyer on Stellar, seller on the same chain | 6384342, pass 3–1 | [money in escrow](https://stellar.expert/explorer/testnet/tx/6320d576d676ac24319b2592040627c8723c08f70e4e9423aa0d063a0653a73d), [verdict](https://stellar.expert/explorer/testnet/tx/1db14f5b821470dd5c7945243107f7bcd31bfe221e9a47c38e00abe9edc7c37f), [seller paid](https://stellar.expert/explorer/testnet/tx/a6fddcce17ce250b16b8ca03f8e32c17ad9d9a6dfc69e659424ded38301c9fc0) |
| Buyer on Stellar, seller on the same chain | 6384343, pass 3–1 | [money in escrow](https://stellar.expert/explorer/testnet/tx/12e620e686b9103913e455a3383529495935d0d38531a2f23775ad408cb82bb0), [verdict](https://stellar.expert/explorer/testnet/tx/268cf0dfff47edf2b4647870f0fc6c68b852de5f6d28d0969d5838029c65dd6d), [seller paid](https://stellar.expert/explorer/testnet/tx/efcbc2ac5890d30dc140286822bb4d9fc43275edefc424dbec94f82fc731ab5e) |
| Buyer on Solana, seller paid on Base | 6384344, pass 3–1 | [money in escrow](https://explorer.solana.com/tx/4JEsoHuBezJcLCgzkdZAan1M1J2mR5t9V9s7Hd36t6ocZmJRSEQcPDAR2D7xsPEWsnTNNd1xJ2uoGRBLCZnWiUZV?cluster=devnet), [verdict](https://stellar.expert/explorer/testnet/tx/d127cd97b929b6376beadd96e959eba05c42c267c61698f0ec6bebc71c4760fc), [escrow released](https://explorer.solana.com/tx/2XydUe8HUWETjvmMewRKhxJ7GM9TUFV5RrXbumfC16V8MdPyGnASfRbCwVwgq7HKKcL9MzDkEX4uDnv3PNa6PQrP?cluster=devnet), [USDC sent](https://explorer.solana.com/tx/5LZ7LST4bUagu1vDLMibYjoMsbm49f15KeCqVS8jux3QiedQHmNXr9XnXYyZGqPo75CpuPjSKKHaT9W1WddqkGUT?cluster=devnet), [seller paid on Base](https://sepolia.basescan.org/tx/0xdb12bf29cd9191d252647a1949e886be0e580c961307c5d0617dddbcdfd78180) |
| Stellar escrow, good work | 6384315, pass 4–0 | [job created](https://stellar.expert/explorer/testnet/tx/bead8c57274ddc87a64159d9fd3218164fe98f505c2c7f0298471c32c3667636), [deposit](https://stellar.expert/explorer/testnet/tx/21dd7efcba15fbfe274cafa7f5be010269b8a3811d105e7b0755055784c430dd), [work submitted](https://stellar.expert/explorer/testnet/tx/44bc2683fba4f6d6651965ac8fa4a5133e64030ba019a1141cbfdd214f2d8d1c), [verdict](https://stellar.expert/explorer/testnet/tx/0e882172f972f09090f1f3c15a84048b997193172b0e8653e70e235e43b1290e), [provider paid](https://stellar.expert/explorer/testnet/tx/6cf002cfc6b1ae5c5295daaa84d4a8d0d5b43e47bfd59801d635df92e88e8acd) |
| Stellar escrow, bad work | 6384316, fail 0–4 | [deposit](https://stellar.expert/explorer/testnet/tx/514de69fb72d89ab4ef2f0eec1391be3c38983b9a067e727fcc53b16ae74e29e), [work submitted](https://stellar.expert/explorer/testnet/tx/d457d19dfb89837025c1da30ee527e9228f7777b5d0011830384fecee35542b2), [verdict](https://stellar.expert/explorer/testnet/tx/5fb8d13f4620f9efd0325d118955eae2d55373a732cc08c139a60a3fb8879397), [buyer refunded](https://stellar.expert/explorer/testnet/tx/4d427736c40abaedb3aaeb75f5d08f2ae169d43b1d08e5e56194d4979688704b) |
| Web, through MCP and x402 | 6383564, pass 4–0 | [open](https://stellar.expert/explorer/testnet/tx/6972a83b192fc6f453bee397411976fd7869b4d60d3e05f53d86648140910e58), [verdict](https://stellar.expert/explorer/testnet/tx/8dbef4bc022777cc72cc22c626a65c70a6830c37b64da2fa8ff1dc04da7a17e9) |
| Private payout | 6383563, pass 4–0 | [withdrawal to a fresh account](https://stellar.expert/explorer/testnet/tx/3cb290610d8279fac597330df2152ffd3c99c6aeb1a0fe7b6e7eb3639131fb0e) |

<details>
  <summary><strong>More cases, including faulty judges</strong></summary>

| Path | Case | Key transactions |
|---|---|---|
| Buyer on Base, seller on Solana, paid on Base, good work | 6384329, pass 3–1 | [delivery signed on Solana](https://explorer.solana.com/tx/dCk6JoU8uZdNF6fhLeLqwybySiCcA1nepB4wpx1P3cWag3wyu4yAdP61c7AF2ib3amfkzWFnPQKKjZ24eSjW8xE?cluster=devnet), [verdict](https://stellar.expert/explorer/testnet/tx/e4b708162fcb116fc12a0ef8ba7f2b70e1d6c25410c114371aa8bf0f2289568a), [seller paid on Base](https://sepolia.basescan.org/tx/0xe0b95e6c01bb9a680807e52dfab2fc459581ecc3628bd55cbe79ce65810c0643) |
| Buyer on Base, seller on Solana, bad work | 6384330, fail 0–4 | [delivery signed on Solana](https://explorer.solana.com/tx/617y86s8AkBMKJ1bQchYou9WFedEsXZ8iJWgD5hdaxHQcJkGzWrLBvUDSP9xgPxprSG7Y8d4iMSf9r7eSSXztbdN?cluster=devnet), [verdict](https://stellar.expert/explorer/testnet/tx/d8d565bbe7dfa92802f8be55ca86f7f1ef52c57de088f43cee7365ed441ecf1a), [buyer refunded on Base](https://sepolia.basescan.org/tx/0x33017ba78b83380b0bbb2f005c604f0b7fc7ca4a511e6fd498602c848f6461e5) |
| Base Sepolia, ERC-8183 | 6383565, pass 4–0 | [work submitted](https://sepolia.basescan.org/tx/0x99e4195ea0c4896979be43b2aa410ddd1e37a5e36e30149efd8883d1f9d18422), [verdict](https://stellar.expert/explorer/testnet/tx/f6df46164122295bba6dbe3abe1ac09e1f42db3d3073b89083b6793e7b6a5beb), [provider paid](https://sepolia.basescan.org/tx/0xfbb5228aff6452861be2bb01930fc7f23b2e43c62d0de48c5e9913d2b18c93ef) |
| Same run: Base, bad work | 6384328, fail 0–4 | [work submitted](https://sepolia.basescan.org/tx/0xc0f6b3ece64fb680e12131a0f82e05fa0c8b0840dc7b3a3ac23242d381132c13), [verdict](https://stellar.expert/explorer/testnet/tx/7759480330133b01c44e7e980b2c65c9240d0cea60aa998815f578cccc8fee07), [buyer refunded on Base](https://sepolia.basescan.org/tx/0x50fe453e9ef336bce2eb1792491ca524799280b03ba8a71db6d292ad4a35b587) |
| Same run: Stellar, good work | 6384327, pass 3–1 | [work submitted](https://stellar.expert/explorer/testnet/tx/a301985b3222d15a10a29a15de09b29ef9cb127253f73cfd8ad36ca21fd8c33f), [verdict](https://stellar.expert/explorer/testnet/tx/a97d9df7714bf33a37d499b64eba4499d44447234a874535d0c3cb8d3d2e0d03), [seller paid](https://stellar.expert/explorer/testnet/tx/e706cd6adefdd592032ef82710f60260b96857ad2a3bbc56a55a0778a95fd93c) |
| Same run: web2, good work | 6384326, pass 3–1 | [open](https://stellar.expert/explorer/testnet/tx/367b330711459c3a40c592ce34f6384c4c5beeb134bd512d245d2112db434688), [verdict](https://stellar.expert/explorer/testnet/tx/4de79b78405301785a53dd6e0baec28abf3431532c627aeb016d02e6d9f36285) |
| Base Sepolia, bad work, one lying judge | 6384322, fail 1–3 | [work submitted](https://sepolia.basescan.org/tx/0xfd594f8dfec0d5a0dd8e0ec2e70b01b7968ada626c7644f82c720ac51a00366f), [verdict](https://stellar.expert/explorer/testnet/tx/f8cfd6226ab43e5f2ff941fb39a7e06dee66649fb041bc63cd84bccaf36f75ac), [buyer refunded on Base](https://sepolia.basescan.org/tx/0x2e741251c2367a6fb0112d0ed15c0054d705898bcf74e04218b53c184567e55e) |
| Stellar escrow, two faulty judges | 6384321, inconclusive 2–2 | [work submitted](https://stellar.expert/explorer/testnet/tx/bf247bcc6e705b7eb6d7321f6817ec9b20df30202389c85c0b4a7f250781b941), [verdict](https://stellar.expert/explorer/testnet/tx/f83c0e5f8d8646f453751607f415cfc24941b71bb6e4b65880649312c1674520), [buyer refunded](https://stellar.expert/explorer/testnet/tx/6bae28013cfaea62c82cfe841ddb4bdcb78af0c12e3ce095011f743efedf32af) |
| Web2, two faulty judges | 6384320, inconclusive 2–2 | [open](https://stellar.expert/explorer/testnet/tx/cbef1b024776ccb29cac9d4b01e2221172498cb97eae8e212f1462abe916bb91), [verdict](https://stellar.expert/explorer/testnet/tx/19734d1862c8ad303e91b8c804a08b0620191a27ab0303922f84dbaefc0874cc) |

In the rows marked "same run", agents in three places used one committee at the same time. One of the four judges had lost its AI model and rejected every job unread. The two good deliveries still passed, 3–1. The same judge was out of order in every run from case 6384329 on, so 3–1 there means that all three working judges approved. In cases 6384339 and 6384340 the free AI model limit ran out as well. Some judges rejected unread, and `UsdcEscrow` refunded the buyer both times.

An earlier run had two faulty judges: that one, and one we set to cast the opposite of what it judged. Two are one more than a committee of four can absorb, so its good deliveries were not approved.

Cases 0 to 6383565 ran on earlier CaseManager deployments.

</details>

---

## Architecture & workflow

<div align="center">
  <a href="docs/images/architecture.png">
    <img src="docs/images/architecture.png" alt="EvalNet architecture: buyers and sellers on Base, Solana, Stellar and the web; the cross-chain gateway; AI judges; and the Stellar contracts for BFT consensus, privacy, escrow and payout" width="1000" />
  </a>
  <p><sub>Click the diagram to view it at full resolution.</sub></p>
</div>

1. **Pay and open:** the brief and the work are encrypted and stored on IPFS. Only their hashes go on-chain.
2. **Draw:** `CaseManager` draws 4, 7 or 10 evaluators at random, weighted by stake, with a limit per model family.
3. **Judge:** each evaluator posts the same bond, decrypts the work and has its own model judge it.
4. **Vote in secret:** each sends a sealed ballot with a proof that says "a committee member cast this, once", but not which member. Votes are opened only once sealing has closed.
5. **Verdict:** the contract counts the opened votes and records pass, fail or inconclusive.
6. **Settle:** the job is paid or refunded on the buyer's chain. A seller on another chain receives its USDC there through Circle's CCTP. Evaluators on the losing side, or who never opened their vote, lose their bond.
7. **Get paid privately:** winners claim into a shared pool and withdraw to a fresh address with another proof.

### Sequence diagram

<details>
  <summary><strong>Expand a job with a buyer on Base and a seller on Solana</strong></summary>

```mermaid
sequenceDiagram
    participant B as Buyer agent (Base)
    participant S as Seller agent (Solana)
    participant E as Escrow (Base)
    participant G as EvalNet gateway
    participant C as CaseManager (Stellar)
    participant J as AI judges
    B->>E: Create job, naming the seller's Solana address, and fund it
    S->>S: Sign the delivery in a Solana transaction
    S->>E: Submit the hash of the work through its seller account
    B->>G: Request an evaluation
    G->>E: Check the job and the hashes
    G->>S: Check the signed delivery on Solana
    B->>G: Pay in USDC on Base (x402)
    G->>C: Open the case
    C->>J: Draw four judges
    J->>C: Post bonds
    J->>C: Send sealed ballots with proofs
    J->>C: Open the votes
    C->>C: Count: 3 of 4 decide
    G->>E: Settle with the signed verdict
    alt Pass
        E->>E: Pay the seller account, which burns the USDC (CCTP)
        E->>S: Circle mints the USDC on Solana
    else Fail or inconclusive
        E->>B: Refund
    end
```

</details>

---

## Core stack

- **Contracts: Soroban / Rust** draw judges, take bonds, check ballots, count votes, and hold the Stellar escrow and the private payout pool.
- **Proofs: Circom / Groth16** for the ballot, the claim and the withdrawal.
- **Gateway: Node.js / TypeScript** offers REST and MCP, takes x402 payments on all three chains, checks and settles their jobs, and signs verdicts.
- **Judges: Node.js / TypeScript** decrypt, judge, prove and vote. Each node has its own model.
- **Base adapter: Solidity** acts as the evaluator of an ERC-8183 job, and holds the seller accounts.
- **Solana escrow: Rust / Anchor** holds a buyer's USDC and settles only with the verdict's signature, checked on Solana.
- **Payouts across chains: Circle CCTP V2.** Where the seller is paid is fixed when the job is created, so nobody can redirect a payout, us included.

## Why Stellar

- **Zero-knowledge proofs checked in the contract.** Soroban's BN254 and Poseidon host functions verify the Groth16 ballot, claim and withdrawal proofs. One check takes about 33M of the 400M instructions a transaction may use.
- **A deposit address per job.** `StellarEscrow` gives every job its own muxed contract address (`W…`, Protocol 30) on one contract.
- **x402 in USDC.** An agent pays for an evaluation inside the HTTP request.
- **Relayed ballots.** OpenZeppelin's relayer submits them, so an evaluator's account never signs its ballot transaction.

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

---

## Use it from an agent

With the full network running, an agent can buy a verdict over MCP with three tools: `request_evaluation`, `get_verdict` and `verify_attestation`.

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

Paying also needs `EVALNET_MCP_WALLET_SECRET`, a testnet account holding USDC. The REST API is in [docs/interfaces.md](docs/interfaces.md).

## Repository structure

| Path | Purpose |
|---|---|
| [`contracts/`](contracts) | Soroban contracts: cases, registry, verifier, payout pool, the two escrows |
| [`circuits/`](circuits) | Circom circuits for ballot, claim and withdrawal, with their keys |
| [`services/gateway/`](services/gateway) | REST, MCP, x402, checks on Base and Solana, verdict signing, settlement |
| [`services/evaluator/`](services/evaluator) | The judge: decrypt, judge, prove, vote, claim, withdraw |
| [`adapters/base/`](adapters/base) | Solidity evaluator for ERC-8183, and seller accounts for payouts through CCTP |
| [`adapters/solana/`](adapters/solana) | Anchor escrow for buyers on Solana |
| [`packages/`](packages) | Verdict format and signatures, proof helpers |
| [`apps/dashboard/`](apps/dashboard) | The page `pnpm demo` serves |
| [`deployments/`](deployments) | Contract addresses, recorded cases and transaction hashes |
| [`docs/`](docs) | Design, interfaces and the video script |

---

## Testing

```bash
# TypeScript, from the repository root
pnpm typecheck && pnpm lint && pnpm test

# Soroban contracts (Rust, target wasm32v1-none)
pnpm -C packages/zk build && cargo test --workspace

# Solidity (Foundry)
(cd adapters/base && forge test)

# Solana program (Solana CLI 3 or later)
cd adapters/solana && cargo build-sbf --arch v3 --tools-version v1.57 && cargo test
```

CI runs these for the parts a change touches, except the Solana program's. [AGENTS.md](AGENTS.md) lists what each one needs.

## Documentation

- [Operator guide](AGENTS.md): run the gateway and the judges, every environment variable, rules for changes.
- [Design](docs/architecture.md): the protocol, the reasons behind it and its trust assumptions.
- [Interfaces](docs/interfaces.md): events, hashes, signatures and the API.
- [Research paper](docs/verifiable-randomness.md): how verifiable randomness can strengthen BFT consensus, on Stellar and on any chain.
- [Task log](task-log.md): what was built when, and how long it took.

## Security & current limits

EvalNet is a **hackathon build on test networks**. Nothing here is audited.

| Part | What you trust today | What limits it |
|---|---|---|
| Evaluators | The EvalNet team runs all four | Registration is open to anyone with a stake |
| Model and family | Each operator's own declaration | The family limit; nothing proves the model yet |
| Verdict quality | Each model judges once and can be wrong. A judge whose model does not answer votes "reject". | A large majority of different models must agree |
| Settlement on Base and Solana | Our gateway's signing key | Anyone can check a verdict against Stellar, but the contracts on Base and Solana cannot. Both escrows on Stellar read it directly |
| Payouts to another chain | Circle, which attests each transfer, and mints it on Solana and Base | The destination is fixed in the contract. If our gateway is down, anyone can send the payout on |
| Contract owners | Our keys can change the trusted signer and upgrade our ERC-8183 copy on Base, and upgrade the program on Solana | None on this demo. `UsdcEscrow` on Stellar has no owner |
| Content | The gateway sees the brief and the work, and free model endpoints may log them. Use demo data only. | Encrypted on IPFS, with keys only for the committee |
| The draw, all jobs except those in `StellarEscrow` | Our gateway supplies both salts, so it could steer who is drawn | Nothing yet; a public randomness beacon is planned |
| The draw, `StellarEscrow` jobs | Whoever reveals the last salt can withhold it, which cancels the case, or retry to influence the draw a little | Each party supplies a salt, mixed with the network's randomness |
| Proof setup | One trusted setup run by us. Whoever kept its secret could forge proofs. | Needs a public ceremony before real money |

**Privacy**

- The committee is public. Only the link between a member and a vote is hidden, and a unanimous vote reveals everyone's.
- A withdrawal hides among notes of the same amount, and that set is small today.
- Our RPC provider and the relayer could link requests by timing or IP address. When the relayer's testnet allowance runs out, nodes use a throwaway fee payer.
- Stake is never slashed. Only the bond posted for a case is at risk.

**Scope**

- Only the 4-judge committee has run live, and cancelled cases are covered by contract tests only.
- The Base run uses our own deployment of the ERC-8183 reference contract. We have not run on Virtuals itself.
- Send escrow deposits with `fund`. A plain transfer to a job's `W…` address is not credited and cannot be recovered.
- Buyers pay in test USDC, while the gateway funds the judges' payouts in test XLM.
- Buyers and sellers can be on Base, Stellar or Solana. Other chains would each need an escrow for buyers; sellers only need CCTP.
- CCTP's fee comes out of the seller's payout: up to 0.15 USDC to Solana, 0.1 to Base and 0.001 to Stellar. The largest amounts seen live were 0.15 and 0.00013.
