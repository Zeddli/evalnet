/**
 * Live e2e (NOT in CI): pay for POST /v1/evaluations with an x402 client
 * wallet and open a REAL case on Stellar testnet.
 *
 *   BUYER_SECRET=$(stellar keys secret evalnet-buyer) \
 *     pnpm -C services/gateway e2e:testnet --tier=low --base-url=http://127.0.0.1:8787
 *
 * The buyer wallet needs testnet USDC (faucet.circle.com, or swap testnet XLM
 * with a path payment). The gateway must be running (scripts/run-gateway.sh)
 * and its account needs a USDC trustline. Secrets come from the environment
 * only, never from argv.
 */

import { requestEvaluation } from '../src/client.js';

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of argv) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
    if (m === null) throw new Error(`bad arg: ${a}`);
    out[m[1] ?? ''] = m[2] ?? 'true';
  }
  return out;
}

const args = parseArgs(process.argv.slice(2).filter((a) => a !== '--'));
const env = {
  BUYER_SECRET: process.env['BUYER_SECRET'],
  BASE_URL: args['base-url'] ?? process.env['GATEWAY_BASE_URL'] ?? 'http://127.0.0.1:8787',
  TIER: args['tier'] ?? 'low',
};
if (!env.BUYER_SECRET) {
  console.error('BUYER_SECRET is not set (see the header of this script)');
  process.exit(2);
}

const buyerKeypair = (await import('@stellar/stellar-sdk')).Keypair.fromSecret(env.BUYER_SECRET);

console.log('=== evalnet gateway e2e (stellar:testnet) ===');
console.log(`gateway api   : ${env.BASE_URL}`);
console.log(`buyer (G)     : ${buyerKeypair.publicKey()}`);
console.log(`tier          : ${env.TIER}`);

const brief = {
  v: 1,
  title: 'Product description for a reusable water bottle',
  criteria: [
    {
      id: 'states-capacity',
      text: 'The text states the capacity in millilitres',
      must: true,
      check: 'mech' as const,
      mech_spec: { kind: 'regex', pattern: '[0-9]+ ?ml' },
    },
    {
      id: 'describes-product',
      text: 'The text describes a reusable water bottle, names its material and gives at least one benefit for the buyer',
      must: true,
      check: 'llm' as const,
    },
  ],
  format: { mime: ['text/plain'], max_bytes: 4000 },
  deadline: Math.floor(Date.now() / 1000) + 7200,
};
const deliverable = {
  mime: 'text/plain',
  bytes_b64: Buffer.from(
    'The Tide bottle holds 750 ml and is made from double-walled stainless steel. ' +
      'It keeps water cold for a full working day, and its wide mouth makes it easy to clean, ' +
      'so you can stop buying single-use plastic.',
    'utf8',
  ).toString('base64'),
};

const paid = await requestEvaluation(
  { baseUrl: env.BASE_URL, walletSecret: env.BUYER_SECRET, maxPayment: 15_000_000n },
  { brief, deliverable, tier: env.TIER },
);
console.log(`paid response: ${paid.status}`);
console.log(JSON.stringify(paid.body).slice(0, 2000));
if (paid.status !== 202 || paid.body['status'] !== 'opened') {
  console.error('payment or opening failed — see response above');
  process.exit(1);
}

const result = paid.body as {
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
