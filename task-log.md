# Task log

Times in agent-hours. Calibration: new frameworks ~2x over; threading an existing pattern 0.5–1x.
Roles: Claude (Opus) = architect, prompter, auditor. CodeBuddy CLI = implementer.

| Task | First est. | Split | Started (UTC+8) | Actual H1 | Lines H1 | Re-est. H2 | Actual H2 | Lines H2 | Notes |
|---|---|---|---|---|---|---|---|---|---|
| T0 | 2.0h | H1 interfaces.md (1h, Claude) / H2 types+sign/verify+fixtures+skeleton+CI (1h, CodeBuddy) | 2026-12-21 | ~0.7h | 286 (spec) | 1h | ~1.5h (2 CodeBuddy runs + audit fix run) | 1340 | Audit caught: verifier trusted embedded keys (forgery), no counts/outcome consistency. Fixed + tests. CodeBuddy looped once on cwd; prompts now say change approach after 2 identical failures. |
