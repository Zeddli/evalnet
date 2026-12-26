# AGENTS.md

How to understand, run, test and change EvalNet. [README.md](README.md) has the full description.

## What it solves

In agent marketplaces, often one agent decides whether a seller's work is good. It decides alone, it can be corrupted, and the
seller can pick it. EvalNet is a multi-agent consensus layer that evaluates agent work on any chain, built on Stellar.

| Problem | Answer | Where in the code |
|---|---|---|
| One agent decides, or is corrupted | BFT consensus: 3 of 4, 5 of 7 or 7 of 10 judges must agree | `contracts/case-manager` |
| The seller picks the judge | A random draw by stake, repeatable from its on-chain seed | `contracts/case-manager`, `services/gateway/scripts/draw-lib.ts` |
| Judges can be pressured or copy each other | Encrypted work, sealed ballots, a Groth16 proof per ballot | `circuits`, `packages/zk`, `contracts/groth16-verifier` |
| Money and judges are on different chains | Escrow on the buyer's chain, a signed verdict, payout through Circle CCTP | `contracts/usdc-escrow`, `adapters`, `services/gateway/src/cctp.ts` |

What is not solved yet is in README.md under "Security & current limits": we run all four judges, and our gateway supplies both
salts of most draws. The draw is not a VRF.

## Check it without keys

```bash
pnpm install && pnpm verify
```

`pnpm verify [case]` checks each answer above on a real testnet case, and exits with 1 if a check fails. `pnpm demo` shows the same
cases in a browser. Everything under "Run the network on testnet" needs funded accounts, and spends test money.

## Demo

```bash
pnpm install && pnpm demo
```

Node 22.12+ and pnpm 10. Serves http://localhost:8080 (`PORT` changes it) from the recorded cases in
`deployments/cases.json`, and follows new ones on testnet. It uses no keys.

https://evalnet.vercel.app is the same dashboard, on the recorded cases only. After a change to `apps/dashboard` or `deployments/`,
update it with `scripts/deploy-demo.sh` (needs `vercel login`).

## Test

| What | Command | Also needs |
|---|---|---|
| TypeScript | `pnpm typecheck && pnpm lint && pnpm test` | |
| Contracts | `cargo test --workspace` | Rust, target `wasm32v1-none`; run `pnpm -C packages/zk build` first for the real-proof tests |
| Solidity | `cd adapters/base && forge test` | Foundry 1.11 |
| Solana program | `cd adapters/solana && cargo build-sbf --arch v3 --tools-version v1.57 && cargo test` | Solana CLI 3 or later. Not in CI |
| Base settlement | `pnpm --filter @evalnet/gateway test:base` | anvil, and `forge build` in `adapters/base` |

CI runs the others, for the parts a change touches.

## Run the network on testnet

Needs the Stellar CLI 30, testnet accounts and the services below. The contracts are already deployed;
their ids are read from `deployments/`.

1. Copy `.env.example` to `.env` and fill it in.
2. Create the Stellar CLI identity `evalnet-gateway`. The deployed `CaseManager` accepts new cases only
   from our gateway account and our escrow, so with another account first deploy your own contracts with
   `scripts/redeploy-contracts.sh`.
3. For each evaluator, copy `nodes/<x>.env.example` to `nodes/<x>.env`, then register it:
   `pnpm -C services/evaluator node:register` with that file loaded.
4. `scripts/run-gateway.sh`, then `scripts/run-nodes.sh`. Both take `stop`. Logs are in `.run/`.
5. Open http://localhost:8787 and use **Try a case**, or run agents on Base, Stellar and the web at once and watch them on **Live run**:

```bash
EVALNET_WALLET_SECRET=$(stellar keys secret evalnet-buyer) pnpm -C services/gateway agents:live
```

   Name `base`, `stellar` or `web2` after it to run fewer. The Base and web2 jobs each cost 0.5 test USDC. For a fault drill,
   start the nodes with `FAULTY_NODE=<x> scripts/run-nodes.sh` (node x then casts the opposite of what it judged) and add
   `--faulty-judge` to the command. Do not publish which node it was: that would tie its account to its ballots.

For one job across chains, shown in the terminal:

```bash
pnpm -C services/gateway cross-chain --buyer=base --seller=solana
```

Both sides take `base`, `stellar` or `solana`; these two are the defaults. The money waits in an escrow on the buyer's chain. The output names each step,
and repeats the draw of the judges on your computer from the seed on Stellar.

`--check` only shows both agents' accounts and what they lack: a buyer needs
1.5 USDC per run (1 for the seller, 0.5 for EvalNet) and gas on its chain. Its key is `BASE_DEPLOYER_SK` on Base, the Stellar CLI
identity `evalnet-buyer`, or `.run/solana-buyer.key`. Sellers' keys are made on first use in `.run/`; the one on Solana needs a
little devnet SOL, and Stellar funds its own from friendbot. `--bad` delivers work that does not
fit the brief, `--work="<text>"` delivers your own.

A case takes about three to ten minutes, depending on the models.

A free OpenRouter key answers 50 requests a day, shared by every node that uses it, and starts again at 00:00 UTC. A case takes one
request per judge for each criterion a model must check. Once they are used up, judges vote "reject" without having read the work.

### Environment variables

| Name | For |
|---|---|
| `STELLAR_RPC_URL`, `STELLAR_NETWORK_PASSPHRASE` | Stellar network |
| `RELAYER_ED25519_SK`, `RELAYER_SECP256K1_SK` | Keys that sign verdicts |
| `OZ_RELAYER_API_KEY` | OpenZeppelin relayer, which submits ballots |
| `X402_FACILITATOR_URL` | Payment checks and settlement |
| `PINATA_JWT`, `IPFS_GATEWAY_URL` | Storage of encrypted content |
| `BASE_SETTLER_SK`, `BASE_DEPLOYER_SK` | Optional: settling on Base Sepolia, and deploying there |
| `STELLAR_USDC_ESCROW`, `SOLANA_ESCROW`, `SOLANA_SETTLER_SK` | Set by `scripts/run-gateway.sh`: the escrows for buyers on Stellar and Solana, and the key that pays for settlements on Solana |
| `SOLANA_RPC_URL`, `BASE_X402_FACILITATOR_URL` | Optional: other servers for checking Solana deliveries and settling payments on Base |
| `OPENROUTER_API_KEY` or another model key | The evaluators' models |

`.env`, `nodes/*.env` and `.run/` hold secrets and are ignored by git. Never print or commit them.

## Rules for changes

- `docs/interfaces.md` defines what crosses a boundary: events, hashes, signatures and the API. Change it first, then every side.
- The committed files in `circuits/keys` match the deployed verifier. Do not regenerate them without redeploying.
- Never link an evaluator's account to its nullifier, in logs, events or the dashboard.
- Money rounds down for payouts, and the remainder goes to the treasury. Do not clamp errors away.
- Treat a brief and a deliverable as hostile input to the model.

## Upkeep

- The RPC forgets events after about 7 days. After a new live case run `pnpm -C services/gateway record-cases`.
  It also saves the draw for `pnpm verify`.
- Contracts on testnet expire unless extended: `scripts/extend-ttl.sh`.
