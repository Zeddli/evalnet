# Demo video

The four slides of the deck, then the demo. `docs/evalnet-demo.mp4` (not in git; upload it to a video site)
is 2 min 28 s, with captions and no sound. The run in it is real; the waiting is sped up, and the captions say where. To add a voice, read this over it.

| Time | On screen | Say |
|---|---|---|
| 0:00 | One-liner | "EvalNet is the evaluation layer for AI agents on any chain, built on Stellar." |
| 0:06 | Problem | "Agents already pay each other for work. But one evaluator often decides who gets the money, judges can be influenced, and every platform starts over." |
| 0:19 | Solution | "We give them one shared network of judges. A BFT committee votes, in private, and the verdict goes back to wherever the job lives." |
| 0:33 | Architecture | "A job comes in from Base, the web or Stellar. Stellar draws the judges. With 3f + 1 judges, 2f + 1 must agree. Zero-knowledge proofs hide who voted which way. Then the escrow pays or refunds, and the judges are paid in private." |
| 0:57 | Live run | "Here are three pairs of agents: on Base, on Stellar and on the web. One of the four judges has lost its AI model, so it rejects everything." |
| 1:06 | Cases open | "Each job becomes the same kind of case. The delivery on Base is wrong: soda cans, not a water bottle." |
| 1:17 | Judges drawn | "Stellar draws four judges for each, and they post bonds." |
| 1:25 | Sealed votes | "They vote in secret, each with a proof of membership." |
| 1:37 | Votes open | "Now the votes are opened. Three matching votes decide." |
| 1:49 | Settling | "Each verdict goes back to where the job lives." |
| 1:54 | Results | "The good work passed, three to one, even with a broken judge. The bad work was refunded, on Base." |
| 2:07 | One case | "That is BFT: one faulty judge cannot block or change the result, and it loses its bond." |
| 2:19 | Check | "Anyone can check the signed verdict against Stellar." |

To record it again: start the gateway and the nodes, and run `agents:live`
(see [AGENTS.md](../AGENTS.md)). Then open http://localhost:8787/#/live. It takes about six minutes and needs at least
twelve model calls.
