# T0-H2 audit fixes (from reviewer). docs/interfaces.md IF-1 was updated; re-read the "Consistency rules" and verify-attestation paragraphs.

1. SECURITY: verifyAttestation must require trusted keys. Change VerifyOptions so `ed25519Pk` and `secp256k1Addr` are REQUIRED (type-level). Verify the ed25519 signature against the CONFIGURED key (not the embedded one) and compare the recovered secp256k1 address against the CONFIGURED address. Embedded keys must still equal the configured ones (keep that reason). Add tests: an attestation re-signed with an attacker's own keys (embedded keys = attacker keys) is INVALID when verified with the fixture TEST keys.
2. Schema consistency (refine on both body and full schema): approve+reject+abstain == n(tier) (low 4, medium 7, high 10); outcome PASS iff approve >= 2f+1, FAIL iff reject >= 2f+1, else INCONCLUSIVE. Reuse one tier table from enums.ts. Tests for each violation. Make sure all three fixtures still satisfy it (regenerate with make-fixtures if needed, keeping them deterministic).
3. ed25519.verify with { zip215: false } (strict RFC 8032, matches Solana's Ed25519 program).
4. contracts/shared/Cargo.toml: crate-type = ["rlib"] only (it is a library, not a contract).

Then run pnpm -r typecheck, pnpm -r lint, pnpm -r test, cargo test --workspace and report the outputs. Don't touch docs/.
