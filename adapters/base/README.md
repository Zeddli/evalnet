# adapters/base — ERC-8183 evaluator (Base Sepolia)

Foundry project implementing the ERC-8183 evaluator that settles jobs on a
signed EvalNet verdict attestation (docs/interfaces.md IF-1,
docs/architecture.md §8.1).

- `src/IERC8183.sol` — minimal ERC-8183 surface the evaluator calls
  (getJob / complete / reject) plus the `IERC8183Deliverable` extension
  (`deliverableOf`) our AgenticCommerce deployment exposes so the evaluator
  can check the submitted deliverable hash against the attestation.
- `src/EvalNetEvaluator.sol` — rebuilds the exact IF-1 struct hash on-chain,
  recovers the relayer's secp256k1 signer (EIP-191, 65-byte r||s||v low-s),
  enforces chain=base-sepolia, canonical decimal job id, lowercase
  `job_ref.contract` == `commerce`, evaluator and deliverable-hash match, and
  (commerce, jobId) replay protection. PASS → `complete(jobId, reason=case_id)`,
  FAIL/INCONCLUSIVE → `reject(...)`. The trusted signer is immutable at
  construction; the `Ownable2Step` owner may rotate it.
- `vendor/openzeppelin/` — the OpenZeppelin files this project needs, copied
  unmodified from the pinned tag v5.4.0 (each file carries its source URL).
  Not a submodule, to keep the monorepo free of nested git dependencies.

## Commands

```
~/.foundry/bin/forge build
~/.foundry/bin/forge test -vv
~/.foundry/bin/forge fmt --check
```

The tests read the repo-level `fixtures/` directory (GOLDEN vector from
`packages/attestation` and the TS-signed
`fixtures/attestation-base-vector.json` produced by
`packages/attestation/scripts/make-evm-vector.ts`).
