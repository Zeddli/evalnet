/**
 * Live check (NOT in CI): one Stellar-native job from creation to payout.
 * The client and provider are new testnet accounts funded by friendbot. They
 * use StellarEscrow directly; the gateway only passes the work to the judges.
 *
 *   pnpm -C services/gateway escrow:live
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { deliverableHashOf, readContractFn, specHashOf } from '@evalnet/evaluator';
import {
  Address,
  Contract,
  Keypair,
  nativeToScVal,
  Networks,
  rpc,
  scValToNative,
  StrKey,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';

const deployments = JSON.parse(
  readFileSync(new URL('../../../deployments/testnet.json', import.meta.url), 'utf8'),
) as Record<string, { contract_id: string }>;
const ESCROW = deployments['stellar-escrow']!.contract_id;
const CASE_MANAGER = deployments['case-manager']!.contract_id;
const gatewayUrl = process.env['EVALNET_GATEWAY_URL'] ?? 'http://127.0.0.1:8787';
const server = new rpc.Server(process.env['STELLAR_RPC_URL'] ?? 'https://soroban-testnet.stellar.org');

const u32 = (v: number) => nativeToScVal(v, { type: 'u32' });
const u64 = (v: bigint) => nativeToScVal(v, { type: 'u64' });
const bytes = (v: Uint8Array) => xdr.ScVal.scvBytes(Buffer.from(v));
const address = (v: string) => new Address(v).toScVal();
const sha256 = (v: Uint8Array) => createHash('sha256').update(v).digest();

async function invoke(signer: Keypair, contract: string, fn: string, ...args: xdr.ScVal[]) {
  const account = await server.getAccount(signer.publicKey());
  const tx = await server.prepareTransaction(
    new TransactionBuilder(account, { fee: '1000000', networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(contract).call(fn, ...args))
      .setTimeout(60)
      .build(),
  );
  tx.sign(signer);
  const sent = await server.sendTransaction(tx);
  if (sent.status !== 'PENDING') throw new Error(`${fn}: ${sent.status}`);
  const done = await server.pollTransaction(sent.hash, { attempts: 60 });
  if (done.status !== 'SUCCESS') throw new Error(`${fn}: ${done.status} ${sent.hash}`);
  console.log(new Date().toISOString(), fn, sent.hash);
  return done.returnValue === undefined ? undefined : (scValToNative(done.returnValue) as unknown);
}
const read = (contractId: string, fn: string, ...args: xdr.ScVal[]) =>
  readContractFn({ server, networkPassphrase: Networks.TESTNET, contractId, fn, args }) as Promise<
    Record<string, unknown>
  >;

const [client, provider] = [Keypair.random(), Keypair.random()];
for (const k of [client, provider]) await server.requestAirdrop(k.publicKey());
console.log('client', client.publicKey(), 'provider', provider.publicKey());

const brief = {
  v: 1 as const,
  title: 'Invitation to a neighbourhood clean-up',
  criteria: [
    {
      id: 'start-time',
      text: 'The text states a start time',
      must: true,
      check: 'mech' as const,
      mech_spec: { kind: 'regex' as const, pattern: '[0-9]{1,2}:[0-9]{2}' },
    },
    {
      id: 'invites',
      text: 'The text invites people to a neighbourhood clean-up and says where to meet',
      must: true,
      check: 'llm' as const,
    },
  ],
  format: { mime: ['text/plain'], max_bytes: 4000 },
  deadline: Math.floor(Date.now() / 1000) + 7200,
};
const work = Buffer.from(
  'Join us for the Green Lane clean-up this Saturday. We meet at 9:30 in front of the community ' +
    'hall. Gloves and bags are provided, and there is tea for everyone afterwards.',
);
const hash = (hex: string) => bytes(Buffer.from(hex.slice(2), 'hex'));
const [clientSalt, providerSalt] = [randomBytes(32), randomBytes(32)];
const budget = 50_000_000n; // 5 XLM

const { sequence } = await server.getLatestLedger();
const jobId = (await invoke(
  client, ESCROW, 'create_job',
  address(client.publicKey()), address(provider.publicKey()), nativeToScVal(budget, { type: 'i128' }),
  u32(sequence + 2000), hash(specHashOf(brief)), u32(1),
)) as bigint;

const id = Buffer.alloc(8);
id.writeBigUInt64BE(jobId);
const deposit = StrKey.encodeMuxedContract(Buffer.concat([StrKey.decodeContract(ESCROW), id]));
console.log('job', jobId.toString(), 'deposit address', deposit);
await invoke(client, ESCROW, 'fund', u64(jobId), address(client.publicKey()), address(deposit), bytes(sha256(clientSalt)));

const caseId = (await invoke(
  provider, ESCROW, 'submit',
  u64(jobId), address(provider.publicKey()), hash(deliverableHashOf(work)), bytes(sha256(providerSalt)),
)) as bigint;
console.log('case', caseId.toString());

// Upload first, reveal after: the committee's keys are made when it is drawn.
const upload = await fetch(`${gatewayUrl}/v1/cases/${caseId}/content`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ brief, deliverable: { mime: 'text/plain', bytes_b64: work.toString('base64') } }),
});
if (!upload.ok) throw new Error(`upload: ${upload.status} ${await upload.text()}`);
await invoke(client, CASE_MANAGER, 'reveal_seed', u64(caseId), u32(1), bytes(clientSalt));
await invoke(provider, CASE_MANAGER, 'reveal_seed', u64(caseId), u32(2), bytes(providerSalt));

let phase: unknown;
for (const deadline = Date.now() + 60 * 60_000; Date.now() < deadline; await sleep(8000)) {
  const view = await read(CASE_MANAGER, 'get_case', u64(caseId)).catch(() => undefined);
  if (view === undefined) continue;
  if (view['phase'] !== phase) {
    phase = view['phase'];
    console.log(new Date().toISOString(), 'phase', phase);
  }
  if (view['outcome'] === 0) continue;
  console.log('outcome', view['outcome'], 'approve', view['approve'], 'reject', view['reject']);
  const before = (await server.getAccountEntry(provider.publicKey())).balance;
  await invoke(provider, ESCROW, 'settle', u64(jobId));
  const job = await read(ESCROW, 'get_job', u64(jobId));
  const after = (await server.getAccountEntry(provider.publicKey())).balance;
  console.log({ job_status: job['status'], provider_gained_after_settle_fee: (after - before).toString(), budget: budget.toString() });
  process.exit(0);
}
console.error('no verdict');
process.exit(1);
