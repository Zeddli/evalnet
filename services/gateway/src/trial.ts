/**
 * Sample jobs that really run on testnet, for the "Try a case" page and the
 * escrow live check. The buyer and the seller are new accounts funded by
 * friendbot. They use StellarEscrow directly; the gateway only passes the
 * work to the judges.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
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

const TITLE = 'Invitation to a neighbourhood clean-up';
const CRITERIA = [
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
];

/** Same brief twice. The bad delivery has a time and the right words, so only judgement catches it. */
export const SAMPLES = {
  good: {
    label: 'Good delivery',
    work:
      'Join us for the Green Lane clean-up this Saturday. We meet at 9:30 in front of the community ' +
      'hall. Gloves and bags are provided, and there is tea for everyone afterwards.',
  },
  bad: {
    label: 'Bad delivery',
    work:
      'Big savings at Green Lane Cleaning Supplies! Our shop opens at 9:30 this Saturday with 20% off ' +
      'all gloves, bags and brooms. Order online today and get free delivery.',
  },
} as const;
export type SampleName = keyof typeof SAMPLES;

export const sampleList = () => ({
  brief: { title: TITLE, criteria: CRITERIA.map((c) => c.text) },
  samples: Object.entries(SAMPLES).map(([name, s]) => ({ name, label: s.label, work: s.work })),
});

/** What the escrow holds for the seller: 5 XLM. */
const BUDGET = 50_000_000n;
/** StellarEscrow job status after a payout to the provider. */
const STATUS_COMPLETED = 4;
const VERDICT_TIMEOUT_MS = 20 * 60_000;
const SEND_ATTEMPTS = 4;

export interface TrialStep {
  text: string;
  at: string;
  tx?: string;
}

export interface Trial {
  id: string;
  sample: SampleName;
  status: 'running' | 'paid' | 'refunded' | 'failed';
  steps: TrialStep[];
  case_id?: string;
}

export interface TrialDeps {
  server: rpc.Server;
  escrow: string;
  caseManager: string;
  gatewayUrl: string;
}

const u32 = (v: number) => nativeToScVal(v, { type: 'u32' });
const u64 = (v: bigint) => nativeToScVal(v, { type: 'u64' });
const bytes = (v: Uint8Array) => xdr.ScVal.scvBytes(Buffer.from(v));
const address = (v: string) => new Address(v).toScVal();
const sha256 = (v: Uint8Array) => createHash('sha256').update(v).digest();
const hash = (hex: string) => bytes(Buffer.from(hex.slice(2), 'hex'));

/** Runs one job from creation to payout or refund, reporting into `trial`. */
export async function runTrial(trial: Trial, deps: TrialDeps): Promise<void> {
  const { server, escrow, caseManager } = deps;
  const step = (text: string, tx?: string) =>
    trial.steps.push({ text, at: new Date().toISOString(), ...(tx === undefined ? {} : { tx }) });

  async function invoke(signer: Keypair, contract: string, fn: string, ...args: xdr.ScVal[]) {
    for (let attempt = 1; ; attempt++) {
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
      // Another case opened in the same ledger takes the simulated case id, and
      // the call fails without effect. Simulating again picks the next id.
      if (done.status === 'FAILED' && attempt < SEND_ATTEMPTS) continue;
      if (done.status !== 'SUCCESS') throw new Error(`${fn}: ${done.status} ${sent.hash}`);
      const value = done.returnValue === undefined ? undefined : (scValToNative(done.returnValue) as unknown);
      return { hash: sent.hash, value };
    }
  }
  const read = (contractId: string, fn: string, ...args: xdr.ScVal[]) =>
    readContractFn({ server, networkPassphrase: Networks.TESTNET, contractId, fn, args }) as Promise<
      Record<string, unknown>
    >;

  const [buyer, seller] = [Keypair.random(), Keypair.random()];
  for (const k of [buyer, seller]) await server.requestAirdrop(k.publicKey());
  step('Test accounts created for a buyer and a seller');

  const brief = {
    v: 1 as const,
    title: TITLE,
    criteria: CRITERIA,
    format: { mime: ['text/plain'], max_bytes: 4000 },
    deadline: Math.floor(Date.now() / 1000) + 7200,
  };
  const work = Buffer.from(SAMPLES[trial.sample].work);
  const [buyerSalt, sellerSalt] = [randomBytes(32), randomBytes(32)];

  const { sequence } = await server.getLatestLedger();
  const created = await invoke(
    buyer, escrow, 'create_job',
    address(buyer.publicKey()), address(seller.publicKey()), nativeToScVal(BUDGET, { type: 'i128' }),
    u32(sequence + 2000), hash(specHashOf(brief)), u32(1),
  );
  const jobId = created.value as bigint;
  step(`Job ${jobId} created`, created.hash);

  const id = Buffer.alloc(8);
  id.writeBigUInt64BE(jobId);
  const deposit = StrKey.encodeMuxedContract(Buffer.concat([StrKey.decodeContract(escrow), id]));
  const funded = await invoke(
    buyer, escrow, 'fund',
    u64(jobId), address(buyer.publicKey()), address(deposit), bytes(sha256(buyerSalt)),
  );
  step('Buyer deposited 5 XLM and the judges’ fee', funded.hash);

  const submitted = await invoke(
    seller, escrow, 'submit',
    u64(jobId), address(seller.publicKey()), hash(deliverableHashOf(work)), bytes(sha256(sellerSalt)),
  );
  const caseId = submitted.value as bigint;
  trial.case_id = caseId.toString();
  step('Seller delivered the work', submitted.hash);

  // Upload first, reveal after: the committee's keys are made when it is drawn.
  const upload = await fetch(`${deps.gatewayUrl}/v1/cases/${caseId}/content`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ brief, deliverable: { mime: 'text/plain', bytes_b64: work.toString('base64') } }),
  });
  if (!upload.ok) throw new Error(`upload: ${upload.status} ${await upload.text()}`);
  await invoke(buyer, caseManager, 'reveal_seed', u64(caseId), u32(1), bytes(buyerSalt));
  await invoke(seller, caseManager, 'reveal_seed', u64(caseId), u32(2), bytes(sellerSalt));
  step('Judges are deciding');

  const deadline = Date.now() + VERDICT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(5000);
    const view = await read(caseManager, 'get_case', u64(caseId)).catch(() => undefined);
    if (view === undefined || !view['outcome']) continue;
    const settled = await invoke(seller, escrow, 'settle', u64(jobId));
    const job = await read(escrow, 'get_job', u64(jobId));
    trial.status = job['status'] === STATUS_COMPLETED ? 'paid' : 'refunded';
    step(trial.status === 'paid' ? 'Seller paid 5 XLM' : 'Buyer refunded 5 XLM', settled.hash);
    return;
  }
  throw new Error('no verdict in time');
}

/** Runs sample jobs one at a time: each costs test funds and model calls. */
export class TrialRunner {
  private readonly trials = new Map<string, Trial>();
  private busy = false;

  constructor(
    private readonly run: (trial: Trial) => Promise<void>,
    private readonly log: (msg: string) => void,
  ) {}

  /** Undefined while another sample is running. */
  start(sample: SampleName): Trial | undefined {
    if (this.busy) return undefined;
    this.busy = true;
    const trial: Trial = { id: randomUUID(), sample, status: 'running', steps: [] };
    this.trials.set(trial.id, trial);
    void this.run(trial)
      .catch((e: unknown) => {
        this.log(`sample job failed: ${(e as Error).message}`);
        trial.status = 'failed';
      })
      .finally(() => {
        this.busy = false;
      });
    return trial;
  }

  get(id: string): Trial | undefined {
    return this.trials.get(id);
  }
}
