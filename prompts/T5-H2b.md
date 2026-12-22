# T5-H2b: signed verdicts, status, webhook and MCP in the gateway

Read first: `docs/interfaces.md` (IF-1, IF-6), everything in `services/gateway/src` and
`services/gateway/test`, `packages/attestation/src`, `scripts/run-gateway.sh`.

You may edit only `services/gateway/**` and `scripts/run-gateway.sh`. All packages you need are
installed (`@evalnet/attestation`, `@modelcontextprotocol/sdk`); add no others. No network.

## 1. Verdict service (`src/verdicts.ts`)
- Every poll, for each stored case without an attestation: `get_case`. When phase is
  Finalized, find that case's `("case","verdict")` event (data vec: case_id, outcome, approve,
  reject, abstain) for the ledger and tx hash, and build an IF-1 body.
- `job_ref`, `spec_hash`, `deliverable_hash`, `tier`, `outcome` and counts come from the CHAIN,
  never from local records. If the chain's hashes differ from the stored ones, do not sign; log.
- `abstain = n(tier) - approve - reject`. The event must agree with `get_case` on outcome,
  approve and reject, otherwise do not sign.
- Sign with `signAttestation`; keys from `RELAYER_ED25519_SK` and `RELAYER_SECP256K1_SK` (32-byte
  hex, with or without 0x). Verify your own result with `verifyAttestation` before storing it.
  Persist it before any delivery. Each case is signed once: same attestation after a restart.
- `Cancelled` cases: status shows it, no attestation, no webhook.
- SDK note: BytesN decodes as `Uint8Array`, not Buffer (`instanceof Uint8Array`); a parsed
  event's `contractId` may be a Contract object (use `String()`). RPC keeps events ~7 days: page
  with the cursor and start at the case's opening ledger; a failed poll must not lose a case.

## 2. REST (IF-6)
- `GET /v1/evaluations/:case_id` → `{case_id, phase, outcome?, counts?, attestation?}`; phase as
  its IF enum name. Counts and outcome only after finalization. Keep the existing answer for
  paid-but-unopened request ids. Never return keys, salts, briefs or deliverables.
- `GET /v1/attestation/keys`; `POST /v1/attestations/verify` (body limit 32 KiB, always 200 with
  `{valid, reasons}` for well-formed JSON).

## 3. Webhook (`src/webhook.ts`)
- Persist `callback_url` with the case. POST the IF-6 body with `X-EvalNet-Signature` = hex
  ed25519 over sha256 of the exact raw body bytes sent. Up to 6 attempts with exponential
  backoff; attempts and next time are persisted, so a restart continues and never re-delivers a
  success.
- SSRF: the URL is attacker-chosen. https only, port 443 only, no credentials in the URL.
  Resolve DNS yourself and refuse if ANY address is not public (loopback, private, CGNAT,
  link-local, multicast, reserved, unspecified, IPv6 ULA, IPv4-mapped/NAT64/6to4 forms of
  those). Connect to the address you checked (custom `lookup` on `https.request`), so a second
  DNS answer cannot change it. Never follow redirects. 10 s total timeout, read at most 1 KiB
  of the answer, never log the body. Refuse a bad URL at POST time too, BEFORE payment.
  Resolver and requester are injectable so tests need no network.

## 4. MCP server (`src/mcp.ts`, `pnpm -C services/gateway mcp`)
- stdio only, tools exactly as IF-6: `request_evaluation`, `get_verdict`, `verify_attestation`.
- It is a CLIENT of the gateway's REST API (`EVALNET_GATEWAY_URL`), paying with x402 from
  `EVALNET_MCP_WALLET_SECRET`; reuse the client code in `scripts/e2e-testnet.ts` by moving it to
  `src/client.ts`. Without a wallet the two read-only tools still work and
  `request_evaluation` returns a clear tool error.
- Before signing a payment check scheme `exact`, network `stellar:testnet`, asset = the known
  USDC contract, and amount <= `EVALNET_MCP_MAX_PAYMENT` (default 15000000). Otherwise refuse.
- stdout carries only the MCP protocol; logs go to stderr. Never print the secret.

## 5. Config
`RELAYER_ED25519_SK` and `RELAYER_SECP256K1_SK` are required, checked for shape, never logged or
quoted in an error. Add both to the variables `scripts/run-gateway.sh` passes from `.env`.
MPP sessions and streamable HTTP are out of scope.

## Tests
Cover every rule above, in particular: tampered chain hash is not signed; event/get_case
mismatch is not signed; restart gives the identical attestation; webhook signature verifies
over the raw body; each blocked address class incl. `::ffff:127.0.0.1`; a DNS answer mixing a
public and a private address; redirect not followed; retry count and persistence; MCP refuses a
wrong asset, wrong network and too high amount; no secret in any log or error.
Existing tests must keep passing unweakened.

## Done when
`pnpm -C services/gateway typecheck`, `lint` and `test` pass; run them. Comments short, saying
why. Finish with a list of anything you did differently from this spec.
