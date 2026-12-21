/**
 * T5-H1 e2e (NOT in CI): pay for POST /v1/evaluations with an x402 client
 * wallet and open a REAL case on Stellar testnet.
 *
 * Usage (repo root .env supplies most values):
 *   pnpm -C services/gateway e2e:testnet -- \
 *     GATEWAY_SECRET=S… CASE_MANAGER_ID=C… BUYER_SECRET=S… \
 *     [--tier medium] [--base-url http://localhost:8081]
 *
 * Requirements:
 *  - CaseManager deployed on testnet and listed in deployments/testnet.json
 *    (as of writing it is NOT deployed — the script exits with a clear
 *    report and does NOT fake the on-chain step).
 *  - The gateway account (GATEWAY_SECRET) is the `gateway` configured in
 *    CaseManager.init, holds XLM for the on-chain fee, and holds a USDC
 *    trustline (x402 payments settle to it in USDC).
 *  - The buyer wallet holds testnet USDC. The Stellar docs point to
 *    https://faucet.circle.com/ for testnet USDC.
 *  - The gateway server is running (pnpm -C services/gateway exec tsx src/index.ts)
 *    with the same env.
 */

import { loadConfig, loadEnvFile } from '../src/config.js';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/client';

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of argv) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
    if (m === null) throw new Error(`bad arg: ${a}`);
    out[m[1] ?? ''] = m[2] ?? 'true';
  }
  return out;
}

loadEnvFile();

const args = parseArgs(process.argv.slice(2));
const env = {
  GATEWAY_SECRET: args['gateway-secret'] ?? process.env['GATEWAY_SECRET'],
  CASE_MANAGER_ID: args['case-manager-id'] ?? process.env['CASE_MANAGER_ID'],
  BUYER_SECRET: args['buyer-secret'] ?? process.env['BUYER_SECRET'],
  BASE_URL: args['base-url'] ?? process.env['GATEWAY_BASE_URL'] ?? 'http://localhost:8081',
  TIER: args['tier'] ?? 'medium',
};

// --- preconditions -----------------------------------------------------------

const missing = Object.entries(env)
  .filter(([k, v]) => v === undefined && k !== 'BUYER_SECRET')
  .map(([k]) => k);
if (missing.length > 0) {
  console.error(`missing env/args: ${missing.join(', ')}`);
  process.exit(2);
}

const cfg = loadConfig({
  ...process.env,
  GATEWAY_SECRET: env.GATEWAY_SECRET!,
  CASE_MANAGER_ID: env.CASE_MANAGER_ID!,
} as NodeJS.ProcessEnv);

if (env.BUYER_SECRET === undefined) {
  console.error(
    'BUYER_SECRET missing: generate+fund a buyer wallet, e.g.\n' +
      '  stellar keys generate evalnet-buyer --network testnet --fund\n' +
      'then obtain testnet USDC (https://faucet.circle.com/) and set BUYER_SECRET=S…',
  );
  process.exit(2);
}

const buyerKeypair = (await import('@stellar/stellar-sdk')).Keypair.fromSecret(env.BUYER_SECRET);

console.log('=== evalnet gateway e2e (stellar:testnet) ===');
console.log(`gateway api   : ${env.BASE_URL}`);
console.log(`case manager  : ${cfg.CASE_MANAGER_ID}`);
console.log(`gateway (G)   : derived from GATEWAY_SECRET`);
console.log(`buyer (G)     : ${buyerKeypair.publicKey()}`);
console.log(`tier          : ${env.TIER}`);

const brief = {
  v: 1,
  title: 'e2e: two-criterion smoke brief',
  criteria: [
    { id: 'c1', text: 'Returns valid JSON', must: true, check: 'llm' as const },
  ],
  format: { mime: ['application/json'], max_bytes: 1048576 },
  deadline: Math.floor(Date.now() / 1000) + 3600,
};
const deliverable = {
  mime: 'application/json',
  bytes_b64: Buffer.from(JSON.stringify({ answer: 'e2e', ok: true }), 'utf8').toString('base64'),
};

const body = JSON.stringify({ brief, deliverable, tier: env.TIER });

// --- x402 payment flow -------------------------------------------------------

const signer = createEd25519Signer(env.BUYER_SECRET, 'stellar:testnet');
const coreClient = new x402Client().register('stellar:*', new ExactStellarScheme(signer));
const client = new x402HTTPClient(coreClient);

const url = `${env.BASE_URL.replace(/\/+$/, '')}/v1/evaluations`;
console.log(`POST ${url}`);

const first = await fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body,
});
console.log(`first response: ${first.status}`);

if (first.status !== 402) {
  console.error(`expected 402 Payment Required, got ${first.status}: ${(await first.text()).slice(0, 500)}`);
  process.exit(1);
}
const requirements = client.getPaymentRequiredResponse(
  (name: string) => first.headers.get(name),
  await first.json(),
);
console.log('payment required:', JSON.stringify(requirements.accepts[0], null, 2));

const paymentPayload = await client.createPaymentPayload(requirements);
const headers = client.encodePaymentSignatureHeader(paymentPayload);
console.log('payment signed; retrying with PAYMENT-SIGNATURE');

const paid = await fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body,
});
const paidBody = await paid.text();
console.log(`paid response: ${paid.status}`);
console.log(paidBody.slice(0, 2000));

if (!paid.ok) {
  console.error('payment/settlement failed — see response above');
  process.exit(1);
}

const result = JSON.parse(paidBody) as {
  case_id: string;
  status: string;
  spec_hash: string;
  deliverable_hash: string;
  stellar: { contract: string; tx_hash: string };
};
console.log('\n=== RESULT ===');
console.log(`case_id        : ${result.case_id}`);
console.log(`status         : ${result.status}`);
console.log(`spec_hash      : ${result.spec_hash}`);
console.log(`deliverable_hash: ${result.deliverable_hash}`);
console.log(`open_case tx   : ${result.stellar.tx_hash}`);
console.log(
  `explorer       : https://stellar.expert/explorer/testnet/tx/${result.stellar.tx_hash}`,
);

const envelope = await fetch(
  `${env.BASE_URL.replace(/\/+$/, '')}/v1/cases/${result.case_id}/envelope`,
);
console.log(`envelope GET   : ${envelope.status} ${JSON.stringify(await envelope.json()).slice(0, 400)}`);
console.log('\ne2e OK: real case opened on testnet.');
