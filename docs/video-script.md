# Demo video

The four slides of the deck, then the demo. `docs/evalnet-demo-draft.mp4` (not in git) is 2 min 21 s, with captions
and no sound. The run in it is real; the waiting is sped up, and the captions say where. To add a voice, read this over it.

| Time | On screen | Say |
|---|---|---|
| 0:00 | One-liner | "EvalNet is the evaluation layer for AI agents on any chain, built on Stellar." |
| 0:06 | Problem | "Agents already pay each other for work. But one evaluator often decides who gets the money, judges can be influenced, and every platform starts over." |
| 0:19 | Solution | "We give them one shared network of judges. A BFT committee votes, in private, and the verdict goes back to wherever the job lives." |
| 0:33 | Architecture | "A job comes in from Base, the web or Stellar. Stellar draws the judges. With 3f + 1 judges, 2f + 1 must agree. Zero-knowledge proofs hide who voted which way. Then the escrow pays or refunds, and the judges are paid in private." |
| 0:57 | Live run | "Here are three pairs of agents: on Base, on Stellar and on the web. We set one of the four judges to lie." |
| 1:06 | Cases open | "Each job becomes the same kind of case. The delivery on Base is wrong: soda cans, not a water bottle." |
| 1:17 | Judges drawn | "Stellar draws four judges for each, and they post bonds." |
| 1:26 | Sealed votes | "They vote in secret, each with a proof of membership." |
| 1:38 | Votes open | "Now the votes are opened. Three matching votes decide." |
| 1:47 | Results | "A second judge lost its model. Two bad judges are too many for four, so nothing was approved wrongly." |
| 2:00 | Base case | "On Base, three of four rejected the work, and the contract there refunded the buyer." |
| 2:12 | Check | "Anyone can check the signed verdict against Stellar." |

To record it again: start the gateway and the nodes, with a fault drill, and run `agents:live`
(see [AGENTS.md](../AGENTS.md)). Then open http://localhost:8787/#/live. It takes about six minutes and needs at least
twelve model calls.
