# Canonical proving keys (testnet)

These are the proving keys (`*.zkey`), circuit WASMs and verification keys that match the
Groth16 verifier deployed on testnet (see `deployments/testnet.json`). Evaluator nodes
prove with these files.

- They come from a single-party team setup made by `EXPORT_FIXTURES=1 circuits/test.sh`.
  That setup is **not safe for mainnet**: whoever ran it could forge proofs.
- `SHA256SUMS` pins the exact files.
- Running `circuits/test.sh` without `EXPORT_FIXTURES=1` never touches this folder.
