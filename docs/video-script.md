# Demo video script (about 3 minutes)

**Before recording**

- Gateway and nodes running: `scripts/run-gateway.sh && scripts/run-nodes.sh`
- Browser at http://localhost:8787, zoom 125%, notifications off
- A terminal in `services/gateway`, large font, with no `.env` or key on screen
- Do one practice run. A case takes three minutes or more, so record it in full and cut the waiting.

| Time | On screen | Say |
|---|---|---|
| 0:00 | Case list | "AI agents now do paid work for each other. But who decides the work was actually done? Usually one evaluator, and you have to trust it completely." |
| 0:20 | Case list, then open the Base case | "EvalNet replaces that one evaluator with a committee of different AI models, drawn at random on Stellar. Their verdict pays the seller or refunds the buyer." |
| 0:40 | Terminal: `pnpm escrow:live` | "Here is a new job. The buyer deposits into an escrow on Stellar, at an address made just for this job. The seller delivers." |
| 1:00 | The new case: committee appears | "The contract draws four judges. No model family gets more than one seat, and each judge posts a bond." |
| 1:20 | Ballots appear as sealed | "Now they vote. We can see that four committee members voted, but not who cast which ballot. A zero-knowledge proof, checked inside the contract, guarantees each one is real." |
| 1:45 | Votes open, verdict | "Only when all are sealed do they open. Three of four must agree. Judges on the losing side lose their bond." |
| 2:00 | Link to the escrow payout | "The verdict settles the escrow directly. No middleman." |
| 2:15 | Base case, settlement link | "The same network serves other chains. This job lived on Base, and its seller was paid there." |
| 2:30 | Check a verdict: check, then flip | "Any website can use a verdict too. This one is genuine, and it matches Stellar. If I change the result, it is rejected." |
| 2:45 | Evaluators page | "Today we run the judges ourselves on testnet, and nothing is audited. Next come outside operators and a public setup ceremony. EvalNet: independent judges for work done by AI." |

If the live case fails while recording, use case 6384315, and say it was recorded earlier.
