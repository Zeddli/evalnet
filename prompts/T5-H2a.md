# T5-H2a (Lane C): gateway — wrap the content key to the committee; one shared envelope module. Estimate 1h.
(T5-H2b later: webhook with signed attestation, GET status, MCP, MPP.)
Spec: IF-4, IF-2 events ("case","selected" (re-emitted on replacement)), registry.get_evaluator(x25519_pk).
1. Dedupe: make services/evaluator/src/envelope.ts the ONLY envelope implementation. Refactor it to export sealContent(content) -> {ciphertext, contentKey, contentNonce, spec_hash, deliverable_hash}, wrapKey(contentKey, memberPkHex) -> {epk, nonce, box}, buildEnvelope(...), openEnvelope(...) (keep sealEnvelope as a thin composition). Gateway imports from @evalnet/evaluator; delete services/gateway/src/envelope.ts. Byte-compatible with what is stored today (tests prove a gateway-sealed envelope opens with the node's openEnvelope).
2. Gateway watcher (persisted start ledger, backoff, like the node's watcher — reuse code if exportable): on ("case","selected") for a case it opened: read each member's x25519_pk from the registry, wrap the stored content key for each member, build the full IF-4 envelope, pin it to Pinata, store it, and serve it from GET /v1/cases/:case_id/envelope. On a re-emitted selected (replacement): add wraps for new members, keep existing ones (members removed for not bonding keep their wrap — acceptable; note it).
3. Content key at rest: stored in the gateway store (0600). Note in code docs: gateway sees plaintext (trusted, phase 2 = client-side encryption).
4. Tests: selected → envelope with exactly the members' keys; replacement adds keys; node openEnvelope succeeds for each member with its secret; unknown case ignored.
Checks: pnpm -r typecheck, lint, test. Commit (exclude prompts/).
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
