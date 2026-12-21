# T4-H2a (Lane C): evaluator node runtime, part 1 — watch, bond, fetch, decrypt, judge, keystore. Estimate 2h.
(T4-H2b, later: proving + commit/reveal/claim through the OpenZeppelin Relayer + docker compose for 4 nodes.)
Spec: docs/interfaces.md IF-2 (events, post_bond, get_case), IF-4 (envelope), IF-5, IF-6 (GET /v1/cases/:case_id/envelope), architecture §7. Existing: services/evaluator (judge engine, CodeBuddyAdapter, createAdapterFromEnv), packages/zk (Poseidon helpers, Merkle). Stellar JS SDK: @stellar/stellar-sdk 17.4.0 EXACT (rpc.Server, contract.Client or Contract + TransactionBuilder).

Build in services/evaluator/src/node/:
1. config.ts: zod-validated env: STELLAR_RPC_URL, STELLAR_NETWORK_PASSPHRASE, CASE_MANAGER_ID, REGISTRY_ID, GATEWAY_URL, NODE_KEYSTORE (path), NODE_SECRET (Stellar S… key of the operator, from env, never logged), EVALNET_MODEL, POLL_MS.
2. keystore.ts: JSON file at NODE_KEYSTORE, created with mode 0600 (refuse to start if group/other readable). Holds: zk sk (random < r, generated once), x25519 keypair (tweetnacl box keypair), and per-case {vote, salt (random < r), nullifier, vote_commit, note_secret, status}. Atomic writes (write temp + rename). id_commit = Poseidon(sk) via packages/zk. Never log secrets (add a redact helper + test).
3. register.ts: CLI `pnpm -C services/evaluator node:register --stake <n> --family <sym>`: calls registry.register(operator, stake, id_commit, family, x25519_pk, endpoint) signed with NODE_SECRET.
4. watcher.ts: poll rpc.getEvents (startLedger persisted in the keystore file; contractIds=[CASE_MANAGER_ID]; topic ("case","selected")). Decode with scValToNative. When this operator ∈ members: call post_bond (operator's own account — bonds are public by design), record the case. Handle re-emitted "selected" (replacement) idempotently. Exponential backoff on RPC errors.
5. fetch.ts: GET {GATEWAY_URL}/v1/cases/:case_id/envelope → IF-4 envelope (zod) → fetch ciphertext from IPFS gateway URL (IPFS_GATEWAY_URL/ipfs/<cid>, with a 10 MB cap and timeout) → unwrap content key with this node's x25519 secret (nacl.box.open with epk) → secretbox.open → parse content {brief, deliverable}. Recompute spec_hash = sha256(JCS(brief)) and deliverable_hash = sha256(bytes) and compare with BOTH the envelope and get_case (on-chain). Mismatch → vote 0 with evidence "hash mismatch" (IF-4).
6. run.ts: orchestrates selected → bond → fetch → judge (existing judge() with the CodeBuddy adapter) → store vote in the keystore with fresh salt; stops there (status "judged") — H2b proves and submits.
Tests (offline): keystore perms + atomic write + redaction; envelope decrypt round trip (encrypt with a test helper that implements IF-4 exactly — put it in src/envelope.ts so the gateway (T5) can import the same code: export sealEnvelope/openEnvelope); hash-mismatch path; watcher event decoding from recorded getEvents JSON (record one real response from testnet if CASE_MANAGER exists in deployments/testnet.json, else hand-build with scVal helpers); member filtering; idempotent replacement events.
Deps allowed: @stellar/stellar-sdk 17.4.0, tweetnacl, canonicalize, zod. Checks: pnpm -r typecheck, lint, test. Commit (exclude prompts/).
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
