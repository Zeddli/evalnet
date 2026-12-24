# Demo video

The four slides of the deck, two jobs in the terminal, then the web dashboard. `docs/evalnet-demo.mp4` (not in git; upload it to a video site)
is 4 min 40 s, with captions and no sound. Both jobs are real testnet runs from 24 December 2026, cases 6384343 and 6384344; the waiting is cut, and
the captions say where. To add a voice, read this over it.

| Time | On screen | Say |
|---|---|---|
| 0:00 | Slide 1: the problem | "Today, one AI agent often decides who gets paid. It says yes or no alone, and nobody checks it. If that agent is corrupted, or picked by the seller, the result is not fair." |
| 0:19 | Slide 2: one line | "EvalNet is the evaluation layer for AI agents on any chain, built on Stellar." |
| 0:26 | Slide 3: the solution | "Instead of one agent, a committee decides, with BFT consensus. The judges are drawn at random. Stellar has no built-in verifiable randomness, so we built a draw on Stellar that anyone can check. And Circle CCTP pays the seller on any of three chains." |
| 0:50 | Slide 4: the architecture | "The money waits in escrow on the buyer's chain. Our gateway opens a case on Stellar. Stellar draws the judges, checks their secret votes, and counts them. Then the verdict goes back, and the escrow pays or refunds." |
| 1:12 | Terminal, job 1 starts | "Here is a real run. The buyer and the seller are both on Stellar." |
| 1:21 | Escrow | "The buyer agent locks one USDC in escrow. Then the seller delivers the work." |
| 1:29 | Payment | "The buyer pays for a verdict inside a web request. Only hashes go on-chain." |
| 1:37 | Random draw | "Now the random draw. The seed is on Stellar. This computer repeats the draw, and gets the same judges in the same order." |
| 1:47 | Bonds | "Each judge puts up a bond. The minority loses it." |
| 1:56 | Secret ballots | "The judges vote in secret. A zero-knowledge proof shows that each vote is from a real judge." |
| 2:07 | BFT count | "Then the votes are opened. Three of the four judges must agree." |
| 2:18 | Verdict: pass | "Three approve. One judge had lost its AI model, and still could not block it." |
| 2:25 | Seller paid | "The escrow reads the verdict on Stellar by itself, and pays the seller." |
| 2:33 | Terminal, job 2 starts | "Now across chains. The buyer is on Solana, and the seller is on Base." |
| 2:41 | Escrow | "This time, the money waits in our escrow program on Solana." |
| 2:49 | Payment | "The buyer pays on Solana. The case opens on Stellar." |
| 2:55 | Random draw | "A new draw, with a new seed. It checks out again." |
| 3:01 | Bonds | "The judges post their bonds." |
| 3:07 | Secret ballots | "They vote in secret." |
| 3:13 | BFT count | "The votes are counted." |
| 3:19 | Verdict: pass | "Three of four approve. The work passes." |
| 3:24 | Settlement | "Solana cannot read Stellar, so the escrow checks our signature on the verdict." |
| 3:31 | CCTP | "Then Circle CCTP burns the USDC on Solana, and mints it on Base." |
| 3:38 | Seller paid | "The seller is paid on Base. Two chains for the money, and one verdict from Stellar." |
| 3:47 | Dashboard: cases | "This is the web dashboard. The two jobs you just saw are at the top." |
| 3:54 | One case | "Here is the Solana job, and each step, up to the verdict." |
| 4:01 | Ballots | "The ballots are anonymous. Nobody can see which judge cast which vote." |
| 4:08 | Judges and money | "Here are the judges, and the links that follow the money to Base." |
| 4:15 | Live run | "In this earlier run, agents on Base, Stellar and the web used the same judges at once." |
| 4:23 | Check a verdict | "Anyone can check a signed verdict against the contract on Stellar. This one is genuine." |
| 4:31 | Forged verdict | "If someone changes the verdict, the check fails. This is EvalNet. Thank you." |

What to keep in mind when answering questions:

- The draw is random and anyone can recompute it from its on-chain seed. It is not a VRF. For most jobs our gateway supplies both salts today, so
  it could steer the draw; a public randomness beacon is planned.
- Only four judges are registered, and a small committee has four seats. So today all four sit on every case, and the draw only sets their order.
- One of the four judges had lost its AI model and rejected without reading. The other three did read the work.

To run the terminal part again: start the gateway and the nodes, then

```bash
pnpm -C services/gateway cross-chain --buyer=stellar --seller=stellar
pnpm -C services/gateway cross-chain --buyer=solana --seller=base
```

Each run takes about five minutes, 1.5 test USDC and at least three model calls (see [AGENTS.md](../AGENTS.md)). The dashboard is http://localhost:8787.
