# T6-H1a (Lane D): EvalNetEvaluator.sol — ERC-8183 evaluator that settles on a signed EvalNet attestation. Estimate 2h.
Spec: docs/interfaces.md IF-1 (EVM digest: exact abi.encode field list, EIP-191 prefix, 65-byte r||s||v low-s), architecture §8.1. ERC-8183: read https://eips.ethereum.org/EIPS/eip-8183 for the job struct and complete/reject signatures (clone references to /tmp/evalnet-refs). Foundry is installed at ~/.foundry/bin (forge 1.11).

Build adapters/base as a Foundry project (solc 0.8.28+, OpenZeppelin contracts via forge install or a remapping, pinned tag):
1. src/IERC8183.sol: the minimal interface we call (getJob/fields needed, complete, reject).
2. src/EvalNetEvaluator.sol:
   - immutable trusted signer (secp256k1 address) set in constructor; owner (Ownable2Step) may rotate the signer (emit event).
   - `settle(address commerce, Attestation calldata a, bytes calldata sig)`: rebuild the IF-1 struct hash on-chain (keccak256(abi.encode(...)) in EXACT IF-1 order, with keccak256(bytes(contract)) and keccak256(bytes(job_id)) — note job_ref.contract for base-sepolia is the lowercase 0x hex STRING of the commerce address; compute it on-chain from `commerce` and compare to keccak of the supplied string), ECDSA.recover over toEthSignedMessageHash; require signer; require chain==2 (base-sepolia); require v==1; require job_id string == decimal of the jobId and that the job's evaluator is this contract and its deliverable hash equals a.deliverable_hash; replay protection: each (commerce, jobId) settled once. PASS → complete(jobId, reason=bytes32(case_id), "") ; FAIL or INCONCLUSIVE → reject(...). Emit Settled(commerce, jobId, caseId, outcome).
   - No other state-changing functions callable by anyone.
3. test/: (a) GOLDEN: load fixtures/attestation-pass.json (repo root, via vm.readFile + vm.parseJson) and assert your on-chain struct hash equals the TS value 0x4e10…1cef asserted in packages/attestation tests (read it from that test file / fixture generator — find the exact full value) — this proves TS and Solidity agree byte for byte. Note the fixture job_ref may not be base-sepolia; the golden test is about the hash only. (b) a mock ERC-8183 commerce contract implementing the job lifecycle minimally; tests: valid PASS completes, FAIL rejects, INCONCLUSIVE rejects, tampered field → revert, wrong signer → revert, high-s sig → revert, replay → revert, wrong job / wrong evaluator / wrong deliverable hash → revert, wrong chain → revert. Generate signatures in-test with vm.sign using a TEST key and the same digest; plus one cross-language test vector produced by packages/attestation (add a tiny script packages/attestation/scripts/make-evm-vector.ts that signs a base-sepolia attestation with the TEST keys from fixtures/TEST_KEYS.md and writes fixtures/attestation-base-vector.json; the forge test verifies that signature).
4. CI: add a `foundry` job to .github/workflows/ci.yml (foundry-rs/foundry-toolchain@v1, forge test) gated on adapters/base/**.
Run forge test -vv, forge fmt --check, pnpm -r test. Commit (exclude prompts/).
## Common rules (all lanes)
- You are the implementer; a senior reviewer audits every line. Spec: docs/interfaces.md (frozen; do NOT edit docs/). Design: docs/architecture.md, docs/build-plan.md.
- Pinned: soroban-sdk =30.0.0, Stellar CLI 30.0.1 (installed at /usr/local/bin/stellar), Node >=22.12, pnpm 10, circom 2.2.3, snarkjs 0.8.1.
- Real, used code only. No stubs or fake passes. If something can't be done, stop and report precisely why.
- If a command fails twice the same way, change approach (read source/types/docs) instead of retrying.
- Clone any reference repo into /tmp/evalnet-refs/ (outside the repo). Never vendor large third-party trees; copy only the small files you need with their license header and a source URL comment.
- No secrets in git. Testnet identities: `stellar keys generate <name> --network testnet --fund` (stored outside the repo).
- Stay inside your lane's paths. If you must touch a shared file (root Cargo.toml members, pnpm-workspace), change only your line.
- Commit on the current branch with clear messages when checks pass (do not push, do not merge). End with: files + line counts, exact check outputs, open risks.
- Your shell working directory does NOT persist between tool calls. Start EVERY command with an absolute `cd /path/to/dir &&`.
- Never call ./node_modules/.bin/* directly. From the repo root use `pnpm -C <pkg-dir> exec tsc --noEmit`, `pnpm -C <pkg-dir> test`, `pnpm -r typecheck`, `cargo test -p <crate>` — these work regardless of cwd.
