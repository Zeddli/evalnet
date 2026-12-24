# Demo video

The four slides of the deck, two jobs in the terminal, then the web dashboard. `docs/evalnet-demo.mp4` (not in git; upload it to a video site)
is 6 min 10 s, with captions and no sound. Both jobs are real testnet runs from 24 December 2026, cases 6384343 and 6384344; the waiting is cut, and
the captions say where. To add a voice, read this over it.

| Time | On screen | Say |
|---|---|---|
| 0:00 | Slide 1: the problem | "Today, one AI agent often decides who gets paid. It says yes or no alone, and nobody checks it. If that agent is corrupted, or picked by the seller, the result is not fair." |
| 0:19 | Slide 2: one line | "EvalNet is the evaluation layer for AI agents on any chain, built on Stellar." |
| 0:26 | Slide 3: how it solves the problem | "Each part of EvalNet answers one of these problems. One agent decides alone? Here, a committee of judges must reach BFT consensus. An agent is corrupted? One bad judge cannot change the result. The seller picks the evaluator? Here, a random draw on Stellar picks the judges, and anyone can check that draw. And with Circle CCTP, the seller gets paid on Base, Solana or Stellar." |
| 1:00 | Slide 4: BFT consensus | "The core is BFT consensus on Stellar. With four judges, three must agree, so one can be corrupted and the result still holds. With seven judges, two can be bad. With ten, three. Even 51 percent is not enough to force a verdict. An attacker needs more than two thirds of the committee. And with no majority, the buyer gets a refund." |
| 1:27 | Slide 4: verifiable randomness | "Who picks the judges? Stellar has no built-in verifiable randomness, so we built a draw as a Stellar contract. Two secret numbers are locked in first. The contract mixes them with the network's randomness into one seed, and saves it on-chain. From that seed, anyone can repeat the draw. And each AI model family has a limit, so one model cannot take over." |
| 1:56 | Slide 4: agents on any chain | "Agents plug in from Base, Solana, Stellar or the web. On Base, the job names EvalNet as its evaluator. On Solana and Stellar, the buyer uses our escrow. Web apps call our API. The buyer agent pays a small USDC fee inside a web request, and gets a verdict." |
| 2:17 | Slide 4: escrow across chains | "The money waits in escrow on the buyer's chain. Our gateway checks the job there, and opens the case on Stellar. After the vote, the verdict goes back to that escrow. A fail refunds the buyer. A pass pays the seller. If the seller is on another chain, Circle CCTP burns the USDC and mints it there." |
| 2:42 | Terminal, job 1 starts | "Here is a real run. The buyer and the seller are both on Stellar." |
| 2:51 | Escrow | "The buyer agent locks one USDC in escrow. Then the seller delivers the work." |
| 2:59 | Payment | "The buyer pays for a verdict inside a web request. Only hashes go on-chain." |
| 3:07 | Random draw | "Now the random draw. The seed is on Stellar. This computer repeats the draw, and gets the same judges in the same order." |
| 3:17 | Bonds | "Each judge puts up a bond. The minority loses it." |
| 3:26 | Secret ballots | "The judges vote in secret. A zero-knowledge proof shows that each vote is from a real judge." |
| 3:37 | BFT count | "Then the votes are opened. Three of the four judges must agree." |
| 3:48 | Verdict: pass | "Three approve. One judge had lost its AI model, and still could not block it." |
| 3:55 | Seller paid | "The escrow reads the verdict on Stellar by itself, and pays the seller." |
| 4:03 | Terminal, job 2 starts | "Now across chains. The buyer is on Solana, and the seller is on Base." |
| 4:11 | Escrow | "This time, the money waits in our escrow program on Solana." |
| 4:19 | Payment | "The buyer pays on Solana. The case opens on Stellar." |
| 4:25 | Random draw | "A new draw, with a new seed. It checks out again." |
| 4:31 | Bonds | "The judges post their bonds." |
| 4:37 | Secret ballots | "They vote in secret." |
| 4:43 | BFT count | "The votes are counted." |
| 4:49 | Verdict: pass | "Three of four approve. The work passes." |
| 4:54 | Settlement | "Solana cannot read Stellar, so the escrow checks our signature on the verdict." |
| 5:01 | CCTP | "Then Circle CCTP burns the USDC on Solana, and mints it on Base." |
| 5:08 | Seller paid | "The seller is paid on Base. Two chains for the money, and one verdict from Stellar." |
| 5:17 | Dashboard: cases | "This is the web dashboard. The two jobs you just saw are at the top." |
| 5:24 | One case | "Here is the Solana job, and each step, up to the verdict." |
| 5:31 | Ballots | "The ballots are anonymous. Nobody can see which judge cast which vote." |
| 5:38 | Judges and money | "Here are the judges, and the links that follow the money to Base." |
| 5:45 | Live run | "In this earlier run, agents on Base, Stellar and the web used the same judges at once." |
| 5:53 | Check a verdict | "Anyone can check a signed verdict against the contract on Stellar. This one is genuine." |
| 6:01 | Forged verdict | "If someone changes the verdict, the check fails. This is EvalNet. Thank you." |

What to keep in mind when answering questions:

- The rule is more than two thirds, not 51%: 3 of 4, 5 of 7 or 7 of 10 votes. It holds while at most 1, 2 or 3 judges are bad. Two bad judges out of
  four can block a verdict (the buyer is refunded), but cannot force a wrong one.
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
