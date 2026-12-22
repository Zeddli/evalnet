# adapters/base — ERC-8183 evaluator (Base Sepolia)

Foundry project implementing the ERC-8183 evaluator that settles jobs on a
signed EvalNet verdict attestation (docs/interfaces.md IF-1,
docs/architecture.md §8.1).

- `src/IERC8183.sol` — minimal ERC-8183 surface the evaluator calls
  (getJob / complete / reject) plus the optional `IERC8183Deliverable` extension
  (`deliverableOf`). The reference contract does not have it, so there the
  gateway compares the submitted hash before it sells an evaluation.
- `src/EvalNetEvaluator.sol` — rebuilds the exact IF-1 struct hash on-chain,
  recovers the relayer's secp256k1 signer (EIP-191, 65-byte r||s||v low-s),
  enforces chain=base-sepolia, canonical decimal job id, lowercase
  `job_ref.contract` == `commerce`, evaluator and deliverable-hash match, and
  (commerce, jobId) replay protection. PASS → `complete(jobId, reason=case_id)`,
  FAIL/INCONCLUSIVE → `reject(...)`. The trusted signer is immutable at
  construction; the `Ownable2Step` owner may rotate it.
- `src/reference/` — the ERC-8183 reference `AgenticCommerce` and `IACPHook`,
  copied unmodified from the EIP (CC0). It is upgradeable, so it runs behind
  `src/CommerceProxy.sol`. Reference code: not audited, testnet only.
- `src/TestUSDC.sol` — the payment token of our deployment. Anyone may mint it.
- OpenZeppelin 5.4.0 comes from npm (`pnpm install`).

Live addresses: `deployments/base-sepolia.json`. The deployer owns the
evaluator (it may rotate the trusted signer) and administers the commerce
contract (fees, upgrades). The gateway settles with a separate key that only
pays gas.

## Commands

```
~/.foundry/bin/forge build
~/.foundry/bin/forge test -vv
~/.foundry/bin/forge fmt --check
pnpm --filter @evalnet/gateway test:base     # gateway against these contracts on anvil
pnpm --filter @evalnet/gateway base:deploy   # Base Sepolia, needs the BASE_* keys in .env
```

The tests read the repo-level `fixtures/` directory (GOLDEN vector from
`packages/attestation` and the TS-signed
`fixtures/attestation-base-vector.json` produced by
`packages/attestation/scripts/make-evm-vector.ts`).
