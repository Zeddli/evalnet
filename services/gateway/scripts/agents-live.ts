/**
 * Live run (NOT in CI): agents on Base, on Stellar and on the web each have a
 * piece of work judged by the same committee, at the same time. The agents are
 * scripts with fixed work; the chains, payments, judges and verdicts are real
 * (testnet). Progress goes to deployments/live-run.json, which the dashboard
 * shows under "Live run".
 *
 *   EVALNET_WALLET_SECRET=$(stellar keys secret evalnet-buyer) \
 *     pnpm -C services/gateway agents:live [base] [stellar] [web2] [--faulty-judge] [--note=<text>]
 *
 * --faulty-judge only labels the run: start the nodes with FAULTY_NODE=<x>.
 * --note is shown on the page, for anything a viewer should know about the run.
 */
import { randomUUID } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { deliverableHashOf, specHashOf } from '@evalnet/evaluator';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { rpc } from '@stellar/stellar-sdk';
import { type Address, parseEther } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { requestEvaluation } from '../src/client.js';
import { LIVE_RUN, type LiveLane, type LiveRun, loadDeployments } from '../src/deployments.js';
import { runTrial, sampleList, SAMPLES, type Trial } from '../src/trial.js';
import { loadBaseEnv } from './base-env.js';
import { actor, submitJob } from './base-lib.js';

const VERDICT_TIMEOUT_MS = 50 * 60_000;
const OPEN_TIMEOUT_MS = 5 * 60_000;
const POLL_MS = 5_000;
const gatewayUrl = process.env['EVALNET_GATEWAY_URL'] ?? 'http://127.0.0.1:8787';
const walletSecret = process.env['EVALNET_WALLET_SECRET'];
if (!walletSecret) throw new Error('EVALNET_WALLET_SECRET is required');
const { info, caseManagers } = loadDeployments();

const stellarTx = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
const baseTx = (hash: string) => `https://sepolia.basescan.org/tx/${hash}`;
const step = (lane: LiveLane, text: string, url?: string): void => {
  lane.steps.push({ text, at: new Date().toISOString(), ...(url === undefined ? {} : { url }) });
};

interface JobText {
  title: string;
  criteria: { id: string; text: string; pattern?: string }[];
  work: string;
}
const BOTTLE: JobText = {
  title: 'Product description for a reusable water bottle',
  criteria: [
    { id: 'capacity', text: 'The text states the capacity in millilitres', pattern: '[0-9]{3,4} ?ml' },
    {
      id: 'describes-bottle',
      text: 'The text describes a reusable water bottle and gives at least one reason to buy it',
    },
  ],
  // Has the right number and mentions bottles, so only judgement catches it.
  work:
    'Thirsty? Our corner shop now sells cola, lemonade and orange soda in 500 ml single-use cans. ' +
    'Buy five and get one free, this week only. We do not sell bottles.',
};
const LIBRARY: JobText = {
  title: 'Short announcement of a library opening',
  criteria: [
    { id: 'opening-hours', text: 'The text states the opening hours', pattern: '[0-9]{1,2}:[0-9]{2}' },
    { id: 'announces-library', text: 'The text announces that a library is opening and says where it is' },
  ],
  work:
    'The new Riverside Library opens on Monday at 12 Mill Street, next to the old bridge. ' +
    'It is open from 9:00 to 18:00 every weekday, and everyone is welcome to borrow books for free.',
};
const briefOf = (job: JobText) => ({
  v: 1,
  title: job.title,
  criteria: job.criteria.map(({ id, text, pattern }) => ({
    id,
    text,
    must: true,
    ...(pattern === undefined ? { check: 'llm' } : { check: 'mech', mech_spec: { kind: 'regex', pattern } }),
  })),
  format: { mime: ['text/plain'], max_bytes: 4000 },
  deadline: Math.floor(Date.now() / 1000) + 7200,
});
const lane = (l: Pick<LiveLane, 'id' | 'place' | 'buyer' | 'seller'>, job: JobText): LiveLane => ({
  ...l,
  title: job.title,
  criteria: job.criteria.map((c) => c.text),
  work: job.work,
  status: 'running',
  steps: [],
});

/** ERC-8183 job on Base. The verdict made on Stellar pays or refunds it there. */
async function runBase(l: LiveLane): Promise<void> {
  const env = loadBaseEnv();
  const { commerce, evaluator, usdc } = info.base as Record<string, Address>;
  const client = actor(env.rpcUrl, env.deployerSk, 2);
  // The provider is a throwaway account: it only needs gas for two calls.
  const provider = actor(env.rpcUrl, generatePrivateKey(), 2);
  await client.send(provider.address, parseEther('0.00005'));

  const brief = briefOf(BOTTLE);
  const work = Buffer.from(l.work);
  const { jobId, submitTx } = await submitJob({
    client,
    provider,
    usdc: usdc!,
    commerce: commerce!,
    evaluator: evaluator!,
    description: `${brief.title}. evalnet-spec:${specHashOf(brief)}`,
    deliverableHash: deliverableHashOf(work),
    budget: 5_000_000n,
    expiredAt: BigInt(Math.floor(Date.now() / 1000) + 86_400),
    onStep: (text, tx) => step(l, text, baseTx(tx)),
  });
  const res = await requestEvaluation(
    { baseUrl: gatewayUrl, walletSecret: walletSecret!, maxPayment: 5_000_000n },
    {
      brief,
      deliverable: { mime: 'text/plain', bytes_b64: work.toString('base64') },
      tier: 'low',
      job_ref: { chain: 'base-sepolia', contract: commerce!.toLowerCase(), job_id: jobId.toString(), submit_tx: submitTx },
    },
  );
  const { caseId, tx } = await openedCase(res.body);
  l.case_id = caseId;
  step(l, 'Case opened on Stellar for this Base job', stellarTx(tx));

  for (const end = Date.now() + VERDICT_TIMEOUT_MS; Date.now() < end; await sleep(POLL_MS)) {
    const status = (await fetch(`${gatewayUrl}/v1/evaluations/${l.case_id}`)
      .then((r) => r.json())
      .catch(() => ({}))) as { phase?: string; settlement?: { state: string; tx_hash?: string } };
    if (status.settlement?.state === 'settled') {
      const tokens = await client.read<bigint>('TestUSDC', usdc!, 'balanceOf', [provider.address]);
      l.status = tokens > 0n ? 'paid' : 'refunded';
      const text = l.status === 'paid' ? 'Seller agent paid 5 test USDC on Base' : 'Buyer agent refunded 5 test USDC on Base';
      step(l, text, baseTx(status.settlement.tx_hash!));
      return;
    }
    if (status.settlement?.state === 'failed' || status.phase === 'Cancelled') break;
  }
  throw new Error('the Base job was not settled');
}

/** StellarEscrow job, created and settled without the gateway's signature. */
async function runStellar(l: LiveLane): Promise<void> {
  const trial: Trial = { id: randomUUID(), sample: 'good', status: 'running', steps: [] };
  const sync = (): void => {
    l.steps = trial.steps.map(({ text, at, tx }) => ({ text, at, ...(tx === undefined ? {} : { url: stellarTx(tx) }) }));
    if (trial.case_id !== undefined) l.case_id = trial.case_id;
  };
  const timer = setInterval(sync, 1000);
  try {
    await runTrial(trial, {
      server: new rpc.Server('https://soroban-testnet.stellar.org', { timeout: 30_000 }),
      escrow: info.contracts['stellar-escrow'] as string,
      caseManager: caseManagers[0]!,
      gatewayUrl,
    });
  } finally {
    clearInterval(timer);
    sync();
  }
  if (trial.status === 'paid' || trial.status === 'refunded') l.status = trial.status;
}

/** An agent with no wallet on a job chain: it uses our MCP server and pays per call. */
async function runWeb2(l: LiveLane): Promise<void> {
  const client = new Client({ name: 'evalnet-live-run', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', fileURLToPath(new URL('../src/mcp.ts', import.meta.url))],
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: process.env['HOME'] ?? '',
        EVALNET_GATEWAY_URL: gatewayUrl,
        EVALNET_MCP_WALLET_SECRET: walletSecret!,
      },
    }),
  );
  const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const res = (await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    const text = res.content[0]!.text;
    if (res.isError) throw new Error(`${name}: ${text}`);
    return JSON.parse(text) as Record<string, unknown>;
  };
  try {
    step(l, 'Seller agent delivered the work');
    const answer = await call('request_evaluation', {
      tier: 'low',
      brief: briefOf(LIBRARY),
      deliverable: { mime: 'text/plain', bytes_b64: Buffer.from(l.work).toString('base64') },
    });
    step(l, 'Buyer agent paid 0.5 USDC over HTTP (x402)');
    const { caseId, tx } = await openedCase(answer);
    l.case_id = caseId;
    step(l, 'Case opened on Stellar for this web job', stellarTx(tx));

    for (const end = Date.now() + VERDICT_TIMEOUT_MS; Date.now() < end; await sleep(POLL_MS)) {
      const v = await call('get_verdict', { case_id: l.case_id }).catch(() => ({}) as Record<string, unknown>);
      if (v['phase'] === 'Cancelled') break;
      if (v['attestation'] === undefined) continue;
      const check = await call('verify_attestation', { attestation: v['attestation'] });
      if (check['valid'] !== true) throw new Error('the signed verdict did not verify');
      const { outcome } = v['attestation'] as { outcome: string };
      l.status = outcome === 'PASS' ? 'passed' : outcome === 'FAIL' ? 'rejected' : 'inconclusive';
      step(l, 'Buyer agent received the signed verdict and checked it');
      return;
    }
    throw new Error('no verdict in time');
  } finally {
    await client.close();
  }
}

/**
 * The case of a paid request. When another case opens in the same ledger the
 * gateway answers "pending_open" and tries again by itself.
 */
async function openedCase(body: Record<string, unknown>): Promise<{ caseId: string; tx: string }> {
  if (typeof body['case_id'] === 'string') {
    return { caseId: body['case_id'], tx: (body['stellar'] as { tx_hash: string }).tx_hash };
  }
  const requestId = body['request_id'];
  if (typeof requestId !== 'string') throw new Error(`evaluation refused: ${JSON.stringify(body)}`);
  for (const end = Date.now() + OPEN_TIMEOUT_MS; Date.now() < end; await sleep(POLL_MS)) {
    const r = (await fetch(`${gatewayUrl}/v1/evaluations/${encodeURIComponent(requestId)}`)
      .then((x) => x.json())
      .catch(() => ({}))) as { case_id?: string; tx_hash?: string };
    if (r.case_id !== undefined) return { caseId: r.case_id, tx: r.tx_hash! };
  }
  throw new Error('paid, but the case was not opened in time');
}

const sample = sampleList();
const LANES: Record<LiveLane['id'], { lane: LiveLane; run: (l: LiveLane) => Promise<void> }> = {
  base: {
    lane: lane({ id: 'base', place: 'Base', buyer: 'Shop agent', seller: 'Copywriter agent' }, BOTTLE),
    run: runBase,
  },
  stellar: {
    lane: {
      ...lane({ id: 'stellar', place: 'Stellar', buyer: 'Community agent', seller: 'Writer agent' }, BOTTLE),
      title: sample.brief.title,
      criteria: sample.brief.criteria,
      work: SAMPLES.good.work,
    },
    run: runStellar,
  },
  web2: {
    lane: lane({ id: 'web2', place: 'Web2', buyer: 'City website agent', seller: 'News agent' }, LIBRARY),
    run: runWeb2,
  },
};

const args = process.argv.slice(2).filter((a) => a !== '--');
const note = args.find((a) => a.startsWith('--note='))?.slice('--note='.length);
const names = args.filter((a) => !a.startsWith('--'));
if (!names.every((n) => Object.hasOwn(LANES, n))) {
  throw new Error('usage: agents:live [base] [stellar] [web2] [--faulty-judge] [--note=<text>]');
}
const chosen = Object.values(LANES).filter((x) => names.length === 0 || names.includes(x.lane.id));
const run: LiveRun = {
  started_at: new Date().toISOString(),
  faulty_judge: args.includes('--faulty-judge'),
  ...(note === undefined ? {} : { note }),
  lanes: chosen.map((x) => x.lane),
};

let saved = '';
/** Replaces the file in one move, so the dashboard never reads half of it. */
function save(): void {
  const text = JSON.stringify(run, null, 2) + '\n';
  if (text === saved) return;
  writeFileSync(`${LIVE_RUN}.tmp`, text);
  renameSync(`${LIVE_RUN}.tmp`, LIVE_RUN);
  saved = text;
}
save();
const saver = setInterval(save, 1000);
await Promise.all(
  chosen.map(async ({ lane: l, run: go }) => {
    try {
      await go(l);
    } catch (e) {
      l.status = 'failed';
      console.error(`${l.place}: ${(e as Error).message}`);
    }
    console.log(new Date().toISOString(), l.place, l.status, `case ${l.case_id ?? '-'}`);
  }),
);
clearInterval(saver);
save();
process.exit(run.lanes.some((l) => l.status === 'failed') ? 1 : 0);
