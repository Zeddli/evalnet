# Demo video

The four slides of the deck, then two runs in the terminal, then the web dashboard. `docs/evalnet-demo.mp4` (not in git; upload it to a video site)
is 3 min 55 s, with captions and no sound. All the runs in it are real; the waiting is shortened, and the captions say where. To add a voice, read this over it.

| Time | On screen | Say |
|---|---|---|
| 0:00 | Title slide | "EvalNet is the evaluation layer for AI agents, built on Stellar." |
| 0:06 | Problem slide | "AI agents already pay each other for work. But often, one evaluator decides who gets the money. It can be wrong, or bribed. And every platform builds its own." |
| 0:19 | Solution slide | "EvalNet is one shared network of AI judges. A committee votes in private, so no single judge decides. Then the verdict goes back to where the job lives." |
| 0:33 | Architecture slide | "A job comes in from Base, the web, or Stellar. Sellers can work from Solana too. Stellar picks the judges. With four judges, three must agree, so one can be faulty. Zero-knowledge proofs hide who cast each vote. Then the escrow pays the seller, or refunds the buyer." |
| 0:57 | Terminal starts | "This is a real run on test networks. The buyer is on Base. The seller is on Solana." |
| 1:07 | Job on Base | "The buyer creates the job on Base and locks the money in escrow." |
| 1:15 | Delivery on Solana | "The seller signs the delivery on Solana, so the work cannot be swapped." |
| 1:24 | Payment | "EvalNet checks that signature. The buyer pays in USDC." |
| 1:30 | Judges post bonds | "Now Stellar draws four judges at random. Each one posts a bond, and loses it if it votes against the majority." |
| 1:42 | Votes | "Each judge reads the work and votes in secret, so nobody can copy another vote. When the votes are sealed, they are opened. Three matching votes decide." |
| 2:01 | Verdict: pass | "Three approve, one rejects. The work passes. That is BFT." |
| 2:07 | Seller paid | "The judge that rejected had lost its AI model. The seller still gets paid, on Base." |
| 2:16 | Second run | "Same job again. This time, the seller delivers soda cans." |
| 2:22 | Same steps | "The steps are the same: escrow, signature, and payment." |
| 2:29 | Judges | "Stellar draws the judges, and they post their bonds." |
| 2:36 | Votes | "They vote in secret again. Then the votes are opened." |
| 2:45 | Verdict: fail | "All four reject the work." |
| 2:49 | Buyer refunded | "So the escrow on Base sends the money back to the buyer." |
| 2:58 | Dashboard: first case | "Here is the first case on our web dashboard. It passed, three to one." |
| 3:06 | Dashboard: live run | "This earlier run has three jobs at once: Base, Stellar, and the web." |
| 3:14 | Judges drawn | "Each job becomes a case, with judges drawn by Stellar." |
| 3:21 | Votes sealed | "The judges seal their votes, each with a zero-knowledge proof." |
| 3:29 | Votes opened | "Then the votes are opened. Again, three matching votes decide each case." |
| 3:38 | Results | "The good work passed, even with one judge offline. The bad work was refunded." |
| 3:47 | Check a verdict | "And anyone can check the signed verdict against Stellar. This is EvalNet. Thank you." |

To run the terminal part again: start the gateway and the nodes, then `pnpm -C services/gateway cross-chain`, and once more with
`--bad` (see [AGENTS.md](../AGENTS.md)). Each run takes about four minutes, 0.5 test USDC on Base and at least four model calls.
For the dashboard part, run `agents:live` and open http://localhost:8787/#/live.
