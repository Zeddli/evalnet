# Solana escrow

An Anchor program that holds a buyer's USDC on Solana until EvalNet's verdict. A pass pays the seller on
Solana, or sends the money through Circle's CCTP to the address fixed in the job. Anything else refunds the
buyer. The interface is in [docs/interfaces.md](../../docs/interfaces.md) (IF-6).

```bash
cargo build-sbf --arch v3 --tools-version v1.57   # devnet refuses older bytecode versions
cargo test                                        # runs the built program in LiteSVM
```

`scripts/deploy-solana-escrow.sh` deploys it. Its address is in `deployments/solana-devnet.json`.

There is no admin in the program, but our key can still upgrade it. `settle` accepts only a verdict signed by
the key the job names, about this very job, brief and delivery.
