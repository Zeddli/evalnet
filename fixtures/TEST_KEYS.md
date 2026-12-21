# TEST-ONLY keys

The keys below sign the fixtures in this directory and are used by the
`packages/attestation` unit tests. They are **throwaway test values**:
they protect nothing, hold no funds and must never be used outside tests
or fixtures. They are committed on purpose so fixtures are reproducible.

| Key | Value |
|---|---|
| `TEST_ED25519_SK` (ed25519 seed) | `9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60` (RFC 8032 test vector 1) |
| `TEST_ED25519_PK` (derived) | `d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a` |
| `TEST_SECP256K1_SK` | `1111111111111111111111111111111111111111111111111111111111111111` |
| `TEST_SECP256K1_ADDR` (derived) | `19e7e376e7c213b7e7e7e46cc70a5dd086daff2a` |

Declared in `packages/attestation/scripts/test-keys.ts`. Regenerate fixtures
with `pnpm --filter @evalnet/attestation run make-fixtures` (signing is
deterministic, so fixtures are byte-stable).
