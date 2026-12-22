# Demo video

`docs/evalnet-demo.mp4` (not in git; upload it to a video site) is 2 min 31 s, with captions and no sound. The case in it is a real testnet run;
the waiting is sped up, and the captions say where. To add a voice, read this over it.

| Time | On screen | Say |
|---|---|---|
| 0:00 | Title | "EvalNet: independent AI judges decide whether AI-delivered work meets its brief, and the verdict pays or refunds the job." |
| 0:05 | The problem | "AI agents already pay each other for work. But often a single evaluator decides who gets the money. Where there is a committee, one side can pick it, and everyone can see the votes." |
| 0:17 | Case list | "We replace that with a committee nobody chooses." |
| 0:24 | Try a case | "Here is a job: write an invitation to a clean-up. This bad delivery has a start time and the right words. But it is an advert." |
| 0:34 | Escrow steps | "The buyer's money goes into escrow on Stellar, and the seller sends the bad delivery." |
| 0:44 | Judges drawn | "A contract draws four judges at random, and each posts a bond." |
| 0:54 | Committee | "Four different model families, so no single model can decide." |
| 1:00 | Sealed votes | "They vote in secret. A zero-knowledge proof shows each vote is from a real member, without showing which one." |
| 1:11 | All sealed | "All four are in, and still secret." |
| 1:16 | Votes open | "Only now are they opened. Three of four must agree." |
| 1:26 | Verdict | "Rejected." |
| 1:33 | Refund | "And the escrow refunds the buyer, straight from the verdict." |
| 1:39 | Base case | "The same judges work for other chains. This seller was paid on Base." |
| 1:48 | Genuine verdict | "Any website can check a verdict against Stellar." |
| 1:56 | Altered verdict | "Change the result, and it is refused." |
| 2:04 | Evaluators | "Today we run the judges ourselves, on testnet." |
| 2:10 | Architecture | "Everything that decides the outcome is a contract on Stellar: the draw, the proofs, the count and the bonds." |
| 2:22 | What is next | "Next: outside judges, a public setup and an audit. EvalNet." |

To record it again: start the gateway and nodes (see [AGENTS.md](../AGENTS.md)), open
http://localhost:8787 and use **Try a case**. A case takes three minutes or more.
