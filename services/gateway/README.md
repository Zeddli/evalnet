# @evalnet/gateway

Web2 gateway (IF-6, docs/interfaces.md): x402-paid `POST /v1/evaluations` that
seals the content (IF-4), pins it to IPFS, and opens a real CaseManager case on
Stellar testnet (IF-2, `caller = gateway`).

## T5-H1 scope

- `POST /v1/evaluations` — behind `paymentMiddleware` (`@x402/express` +
  `@x402/stellar`, `exact` scheme on `stellar:testnet`, OpenZeppelin
  facilitator `https://channels.openzeppelin.com/x402/testnet`). Per-tier
  USDC prices (IF-6): low `5000000`, medium `10000000`, high `15000000`
  base units (7 decimals), testnet USDC SAC
  `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`.
  `deliverable_url` is refused (`bad_request`) until T5-H2 (SSRF guard).
- `GET /v1/cases/:case_id/envelope` — the IF-4 envelope;
  `content_key_wrapped` is `{}` until T5-H2 (re-encryption to committee).
- Seeding (IF-2, Web2 row): party 2 = gateway (always). Party 1 = buyer salt —
  client-supplied `buyer_seed_commit`, else gateway-generated. After
  `open_case`, a persisted in-process scheduler reveals both held salts ≥ 1
  ledger later (survives restarts; see `src/revealer.ts`).

## Fee model

The buyer pays in USDC via x402. CaseManager's fee token on testnet is native
XLM, so the gateway pays the `fee` (same base-unit numbers: XLM also has 7
decimals) into the contract plus the XLM tx fee from its own balance.
`PAY_TO` must be the address derived from `GATEWAY_SECRET` (enforced at
startup).

## Env (zod-validated, see src/config.ts)

`STELLAR_RPC_URL`, `STELLAR_NETWORK_PASSPHRASE`, `CASE_MANAGER_ID`,
`GATEWAY_SECRET`, `PAY_TO`, `X402_FACILITATOR_URL`, `OZ_RELAYER_API_KEY`
(never logged), `PINATA_JWT`, `IPFS_GATEWAY_URL`, `DATA_DIR`, `PORT`.

Local state lives in `DATA_DIR/gateway-store.json` (atomic writes, mode
0600): content key, seed salts, tx hashes, reveal jobs. Never committed.

## Running

```sh
pnpm -C services/gateway exec tsx src/index.ts
```

## E2E on testnet (not in CI)

`scripts/e2e-testnet.ts` pays with an x402 client wallet
(`@x402/stellar.createEd25519Signer` + `@x402/core/client.x402Client`) and
opens a real case:

```sh
pnpm -C services/gateway e2e:testnet -- \
  GATEWAY_SECRET=S… CASE_MANAGER_ID=C… BUYER_SECRET=S… [--tier medium]
```

Requirements: CaseManager deployed on testnet (`deployments/testnet.json`),
the gateway account holding XLM + a USDC trustline, and a buyer wallet with
testnet USDC (e.g. https://faucet.circle.com/, per the Stellar x402 docs).

> Status: as of T5-H1, CaseManager is NOT yet in deployments/testnet.json, so
> the final on-chain step cannot run yet — the script reports this and exits
> instead of faking it.
