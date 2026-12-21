# Task log

Times in agent-hours. Calibration: new frameworks ~2x over; threading an existing pattern 0.5–1x.
Roles: Claude (Opus) = architect, prompter, auditor. CodeBuddy CLI = implementer.

| Task | First est. | Split | Started (UTC+8) | Actual H1 | Lines H1 | Re-est. H2 | Actual H2 | Lines H2 | Notes |
|---|---|---|---|---|---|---|---|---|---|
| T0 | 2.0h | H1 interfaces.md (1h, Claude) / H2 types+sign/verify+fixtures+skeleton+CI (1h, CodeBuddy) | 2026-12-21 | ~0.7h | 286 (spec) | 1h | ~1.5h (2 CodeBuddy runs + audit fix run) | 1340 | Audit caught: verifier trusted embedded keys (forgery), no counts/outcome consistency. Fixed + tests. CodeBuddy looped once on cwd; prompts now say change approach after 2 identical failures. |
| T1 | 12h | H1 riskiest spike: Circom ballot BN254 → Soroban verifier on testnet, Poseidon match, CPU measured (6h) / H2 nullifiers, reveal check, claim circuit (6h) | 2026-12-21 | ~2.5h (1 run + 1 audit-fix run) | 6898 (incl. test snapshots) | 6h (H1 de-risked: BN254 + Poseidon confirmed) | | | GO on BN254. Verifier CC2CHJVA…V5X, verify tx ad2c5650…7f05, CPU 32.6M/400M (8%). 3626 constraints. Audit: init front-run -> __constructor; test.sh overwrote pinned fixtures -> scratch dir by default. |
| T2 | 10h | H1 building block: pure-Rust case_core (phases, tally, bonds, family cap) + property tests (4h) / H2 Soroban registry + CaseManager (6h) | 2026-12-21 | ~1.3h (1 run + 1 audit-fix run) | 1813 | 6h (unchanged; now wraps tested core) | | | Audit: settle silently clamped/saturated money and trusted caller outcome; fixed to Result + internal tally. Proptest caught a stuck-Bonding bug. Boundary convention: deadlines inclusive — contract must match. |
| T4 | 6h | H1 building block: judge engine, mech checks + 4 LLM adapters, golden fixtures (2.5h) / H2 watcher, decrypt, prove, submit (3.5h) | 2026-12-21 | ~2.2h (3 runs: 2 cwd loops + audit fix) | 2452 | 3.5h | | | Audit: fixed-delimiter prompt injection -> hash-tagged fence + system prompt, spoof golden case. Recordings handwritten (no API keys yet); re-record live when keys exist. |
| T4+ | 1h | CodeBuddyAdapter (no split, ~1h) | 2026-12-21 | ~1h (1 run + audit fix) | 615 | | | | Free-tier families: DeepSeek, Moonshot, Zhipu, MiniMax. --json-schema loops with tools off -> plain JSON. Audit: child env allowlist. Real deepseek recordings match all golden expectations. |
