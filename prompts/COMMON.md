## Common rules (all lanes)
- You are the implementer; a senior reviewer audits every line. Spec: docs/interfaces.md (frozen; do NOT edit docs/). Design: docs/architecture.md, docs/build-plan.md.
- Pinned: soroban-sdk =30.0.0, Stellar CLI 30.0.1 (installed at /usr/local/bin/stellar), Node >=22.12, pnpm 10, circom 2.2.3, snarkjs 0.8.1.
- Real, used code only. No stubs or fake passes. If something can't be done, stop and report precisely why.
- If a command fails twice the same way, change approach (read source/types/docs) instead of retrying.
- Clone any reference repo into /tmp/evalnet-refs/ (outside the repo). Never vendor large third-party trees; copy only the small files you need with their license header and a source URL comment.
- No secrets in git. Testnet identities: `stellar keys generate <name> --network testnet --fund` (stored outside the repo).
- Stay inside your lane's paths. If you must touch a shared file (root Cargo.toml members, pnpm-workspace), change only your line.
- Commit on the current branch with clear messages when checks pass (do not push, do not merge). End with: files + line counts, exact check outputs, open risks.
