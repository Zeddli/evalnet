# deployments

| File | What it holds |
|---|---|
| `testnet.json` | Stellar contracts, evaluators, attestation keys and live cases, with transaction hashes |
| `base-sepolia.json` | Base Sepolia contracts and live jobs |
| `cases.json` | Public event history of the live cases, for the dashboard. Written by `pnpm -C services/gateway record-cases`. |
| `live-run.json` | The last run of agents on Base, Stellar and the web at once. Written by `pnpm -C services/gateway agents:live`. |

Public data only. No keys.
