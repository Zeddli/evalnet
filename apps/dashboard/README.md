# apps/dashboard

Static, read-only page: cases, committees, anonymous ballots, verdicts and the
attestation checker. No build step and no dependencies. The gateway serves it
at `/`; `pnpm demo` serves it alone, without keys.

Everything shown comes from the chain and is inserted as text, never as HTML.
