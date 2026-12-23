# AGENTS.md

How to run, test and change EvalNet. For what it is, see [README.md](README.md).

## Demo

```bash
pnpm install && pnpm demo
```

Node 22.12+ and pnpm 10. Serves http://localhost:8080 (`PORT` changes it) from the recorded cases in
`deployments/cases.json`, and follows new ones on testnet. It uses no keys.

## Test

| What | Command | Also needs |
|---|---|---|
| TypeScript | `pnpm typecheck && pnpm lint && pnpm test` | |
| Contracts | `cargo test --workspace` | Rust, target `wasm32v1-none`; run `pnpm -C packages/zk build` first for the real-proof tests |
| Solidity | `cd adapters/base && forge test` | Foundry 1.11 |
| Base settlement | `pnpm --filter @evalnet/gateway test:base` | anvil, and `forge build` in `adapters/base` |

CI runs all of these, for the parts a change touches.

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

For one job across three chains, shown in the terminal (buyer and escrow on Base, seller paid on Solana, judges on Stellar):

```bash
pnpm -C services/gateway cross-chain
```

`--check` only shows both agents' accounts and what they lack: the buyer (`BASE_DEPLOYER_SK`) needs Base Sepolia ETH and
1.5 USDC per run (1 for the seller, 0.5 for EvalNet), the seller (key made on first use in `.run/`) a little devnet SOL. `--seller=stellar` pays a seller on Stellar instead. `--bad` delivers work that does not
fit the brief, `--work="<text>"` delivers your own.

A case takes about three to ten minutes, depending on the models.

### Environment variables

| Name | For |
|---|---|
| `STELLAR_RPC_URL`, `STELLAR_NETWORK_PASSPHRASE` | Stellar network |
| `RELAYER_ED25519_SK`, `RELAYER_SECP256K1_SK` | Keys that sign verdicts |
| `OZ_RELAYER_API_KEY` | OpenZeppelin relayer, which submits ballots |
| `X402_FACILITATOR_URL` | Payment checks and settlement |
| `PINATA_JWT`, `IPFS_GATEWAY_URL` | Storage of encrypted content |
| `BASE_SETTLER_SK`, `BASE_DEPLOYER_SK` | Optional: settling on Base Sepolia, and deploying there |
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
- Contracts on testnet expire unless extended: `scripts/extend-ttl.sh`.
