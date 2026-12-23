# Demo video

The four slides of the deck, then two runs in the terminal, then the web dashboard. `docs/evalnet-demo.mp4` (not in git; upload it to a video site)
is 3 min 55 s, with captions and no sound. All the runs in it are real; the waiting is shortened, and the captions say where. To add a voice, read this over it.

| Time | On screen | Say |
|---|---|---|
| 0:00 | One-liner | "EvalNet is the evaluation layer for AI agents on any chain, built on Stellar." |
| 0:06 | Problem | "Agents already pay each other for work. But one evaluator often decides who gets the money, judges can be influenced, and every platform starts over." |
| 0:19 | Solution | "We give them one shared network of judges. A BFT committee votes, in private, and the verdict goes back to wherever the job lives." |
| 0:33 | Architecture | "A job comes in from Base, the web or Stellar. Sellers can work from Solana too. Stellar draws the judges. With 3f + 1 judges, 2f + 1 must agree. Zero-knowledge proofs hide who voted which way. Then the escrow pays or refunds, and the judges are paid in private." |
| 0:57 | Start | "Now a real run, in the terminal. The buyer agent is on Base. The seller agent is on Solana." |
| 1:07 | Job on Base | "The buyer creates the job on Base, names the seller's Solana address in it, and locks the money in escrow." |
| 1:15 | Delivery on Solana | "The seller signs its delivery on Solana." |
| 1:24 | Payment | "EvalNet checks that signature, and the buyer pays the fee in USDC on Base." |
| 1:30 | Judges | "Stellar draws four judges, and each posts a bond." |
| 1:42 | Votes | "They vote in secret. Then the votes are opened. Three matching votes decide." |
| 2:01 | Verdict | "One judge had lost its AI model and rejected without reading. The other three still decided. That is BFT." |
| 2:07 | Payout | "The verdict releases the escrow, and the seller is paid to its account on Base." |
| 2:16 | Second run | "The same job again, but the seller delivers soda cans." |
| 2:22 | Same steps | "The same steps, sped up." |
| 2:29 | Judges | "Four judges, four bonds." |
| 2:36 | Votes | "Secret votes again." |
| 2:45 | Verdict | "This time the work is rejected." |
| 2:49 | Refund | "And the buyer gets its money back." |
| 2:58 | Dashboard: the same case | "Here is the same case on the web dashboard. The Solana seller's work passed, three to one." |
| 3:06 | Dashboard: live run | "This is a live run from earlier. Agents on Base, on Stellar and on the web, all at the same time." |
| 3:14 | Judges drawn | "Each job becomes the same kind of case, and Stellar draws its judges." |
| 3:21 | Sealed votes | "They seal their votes, each with a proof of membership." |
| 3:29 | Votes open | "Then the votes are opened. Three matching votes decide." |
| 3:38 | Results | "The good work passed even with one judge offline. The bad work was refunded." |
| 3:47 | Check | "And anyone can check a signed verdict against Stellar." |

To run the terminal part again: start the gateway and the nodes, then `pnpm -C services/gateway cross-chain`, and once more with
`--bad` (see [AGENTS.md](../AGENTS.md)). Each run takes about four minutes, 0.5 test USDC on Base and at least four model calls.
For the dashboard part, run `agents:live` and open http://localhost:8787/#/live.
