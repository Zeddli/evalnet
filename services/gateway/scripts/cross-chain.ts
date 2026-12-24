/**
 * One job across chains, in the terminal (NOT in CI): a buyer agent on one
 * chain hires a seller agent on another, and pays EvalNet to judge the work.
 * The money waits in an escrow on the buyer's chain; the seller is paid on its
 * own, through CCTP. The agents are scripts; the transactions, payments, judges
 * and verdict are real (testnet).
 *
 *   pnpm -C services/gateway cross-chain [--buyer=base|stellar|solana] [--seller=solana|stellar|base]
 *                                        [--check] [--bad | --work=<text>]
 *
 * --check only shows whether the two agents have funds. --bad delivers work
 * that does not fit the brief; --work delivers your own text.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { deliverableHashOf, specHashOf } from '@evalnet/evaluator';
import { formatUnits } from 'viem';
import { requestEvaluation } from '../src/client.js';
import { CHAIN_NAMES, type JobChain, txUrl } from '../src/lanes.js';
import { BOTTLE, briefOf, openedCase } from './agents-lib.js';
import { redraw } from './draw-lib.js';
import { BUDGET, buyerOn, type Place, PLACES, sellerOn } from './chains-lib.js';

const VERDICT_TIMEOUT_MS = 50 * 60_000;
const PAYOUT_TIMEOUT_MS = 30 * 60_000;
const POLL_MS = 3_000;
const GOOD_WORK =
  'Meet the Trail Bottle: a reusable steel water bottle that holds 750 ml. It keeps drinks cold for a ' +
  'whole day, fits a bike cage, and saves you from buying single-use plastic.';

const args = process.argv.slice(2).filter((a) => a !== '--');
const option = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const ownWork = option('work');
const [buyerPlace, sellerPlace] = [option('buyer') ?? 'base', option('seller') ?? 'solana'] as [Place, Place];
if (
  !args.every((a) => a === '--check' || a === '--bad' || /^--(work|buyer|seller)=/.test(a)) ||
  ownWork === '' ||
  !Object.hasOwn(PLACES, buyerPlace) ||
  !Object.hasOwn(PLACES, sellerPlace)
) {
  throw new Error(
    'usage: cross-chain [--buyer=base|stellar|solana] [--seller=solana|stellar|base] [--check] [--bad | --work=<text>]',
  );
}
const [HERE, THERE] = [PLACES[buyerPlace], PLACES[sellerPlace]];
const text = ownWork ?? (args.includes('--bad') ? BOTTLE.work : GOOD_WORK);

const paint = (code: number, s: string): string => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const [bold, dim, red, green, yellow, cyan] = [1, 2, 31, 32, 33, 36].map((c) => (s: string) => paint(c, s)) as [
  (s: string) => string,
  (s: string) => string,
  (s: string) => string,
  (s: string) => string,
  (s: string) => string,
  (s: string) => string,
];
const CHAIN_WIDTH = 9;
function say(chain: JobChain | '', line: string, tx?: string): void {
  const name = chain === '' ? '' : CHAIN_NAMES[chain];
  console.log(`${dim(new Date().toLocaleTimeString('en-GB'))}  ${bold(name.padEnd(CHAIN_WIDTH))}${line}`);
  if (tx !== undefined && chain !== '') console.log(`${' '.repeat(10 + CHAIN_WIDTH)}${dim(txUrl(chain, tx))}`);
}
const STELLAR = 'stellar-testnet';
let stages = 0;
/** Announces the next part of the protocol, once. */
function stage(title: string, how: string): void {
  console.log(`\n${bold(cyan(`${++stages}. ${title}`))}\n   ${dim(how)}`);
}
const short = (s: string): string => `${s.slice(0, 8)}…${s.slice(-4)}`;

const gatewayUrl = process.env['EVALNET_GATEWAY_URL'] ?? 'http://127.0.0.1:8787';
const [buyer, seller] = await Promise.all([buyerOn(buyerPlace), sellerOn(sellerPlace)]);
const sellerHad = await seller.usdc();
console.log(bold(`EvalNet: a buyer on ${CHAIN_NAMES[HERE]}, a seller on ${CHAIN_NAMES[THERE]}, judges on Stellar`) + '\n');
say(HERE, `Buyer agent   ${buyer.address}`);
say('', buyer.funds);
say(THERE, `Seller agent  ${seller.address}`);
say('', `${Number(sellerHad)} USDC`);
for (const m of buyer.missing) say('', red(m));
if (buyer.missing.length > 0) process.exit(1);
if (args.includes('--check')) {
  say('', green('Both agents have what they need'));
  process.exit(0);
}

const brief = briefOf(BOTTLE);
const work = Buffer.from(text);
console.log(`\n${bold('Job')}   ${brief.title}`);
for (const c of brief.criteria) console.log(`      - ${c.text}`);
console.log(`${bold('Work')}  ${text}\n`);

const deliverableHash = deliverableHashOf(work);
stage(`Escrow on ${CHAIN_NAMES[HERE]}`, 'Only a verdict moves this money. Without one, it goes back to the buyer after the deadline.');
const job_ref = await buyer.order({
  brief,
  deliverableHash,
  seller: { place: sellerPlace, agent: seller },
  onStep: say,
});
stage('The buyer asks EvalNet for a verdict', 'EvalNet answers "402 Payment Required". The agent pays by itself and gets a case.');
const answer = await requestEvaluation(
  { baseUrl: gatewayUrl, walletSecret: buyer.walletSecret, maxPayment: buyer.maxPayment },
  { brief, deliverable: { mime: 'text/plain', bytes_b64: work.toString('base64') }, tier: 'low', job_ref },
);
const { caseId, tx } = await openedCase(gatewayUrl, answer.body);
say(HERE, 'Buyer agent paid EvalNet 0.5 USDC (x402)');
say(STELLAR, `EvalNet checked the job on ${CHAIN_NAMES[HERE]} and opened case ${caseId}`, tx);
say('', `Brief ${short(specHashOf(brief))} and work ${short(deliverableHash)}: only their hashes are on-chain, the text is encrypted`);

const SETTLED_BY: Record<JobChain, string> = {
  'stellar-testnet': 'The escrow contract reads the verdict from the voting contract itself. No oracle, no signature.',
  'solana-devnet': "Solana cannot read Stellar, so the escrow program checks EvalNet's signature on the verdict.",
  'base-sepolia': "Base cannot read Stellar, so the evaluator contract checks EvalNet's signature on the verdict.",
};
interface CaseView {
  members?: string[];
  events?: { type: string; tx: string; vote?: number; nullifier?: string }[];
  approve?: number;
  reject?: number;
}
const get = async <T>(path: string): Promise<Partial<T>> =>
  (await fetch(`${gatewayUrl}${path}`, { signal: AbortSignal.timeout(10_000) })
    .then((r) => r.json())
    .catch(() => ({}))) as Partial<T>;

const seen = new Set<string>();
let decided = false;

/** Shows who was drawn, and checks it against the seed on this computer. */
async function showDraw(members: string[], tx: string): Promise<void> {
  const { seed, eligible, seats } = await redraw(caseId);
  stage('A random draw that anyone can check', 'The seed mixes two salts, committed before the draw, with the randomness of the network.');
  say(STELLAR, `Seed ${seed}`, tx);
  say(STELLAR, `${eligible} judges registered, 4 seats. Drawn by stake, at most one per AI model family:`);
  seats.forEach((j, i) => say('', `  ${i + 1}  ${j.address.slice(0, 6)}…${j.address.slice(-4)}  ${j.family}`));
  if (seats.map((j) => j.address).join() !== members.join()) throw new Error('the draw does not match its seed');
  say('', green('Drawn again on this computer from the same seed: same judges, same order'));
}

/** Prints what happened on Stellar since the last call. */
async function follow(c: CaseView): Promise<void> {
  const events = c.events ?? [];
  for (const e of events) {
    const nth = (type: string): number => [...seen].filter((k) => k.startsWith(type)).length + 1;
    const key = `${e.type} ${e.tx}`;
    if (seen.has(key)) continue;
    if (e.type === 'selected') {
      if (c.members === undefined) return;
      await showDraw(c.members, e.tx);
      stage('Every judge puts up a bond', 'A judge that ends up in the minority, or never opens its vote, loses it.');
    } else if (e.type === 'bonded') {
      say(STELLAR, `${nth('bonded')} of 4 judges posted a bond`);
    } else if (e.type === 'committed') {
      if (nth('committed') === 1) {
        stage('Secret ballots', 'A zero-knowledge proof shows that a drawn judge voted, once, but not which judge.');
      }
      say(STELLAR, `Ballot ${short(e.nullifier ?? '')}  ${yellow('sealed')}, proof checked by the contract`);
    } else if (e.type === 'revealed') {
      if (nth('revealed') === 1) {
        stage('BFT count', '4 = 3f + 1 judges, and 3 = 2f + 1 votes decide. So one judge can be wrong, offline or bribed.');
      }
      say(STELLAR, `Ballot ${short(e.nullifier ?? '')}  ${e.vote === 1 ? green('approve') : red('reject')}`);
    }
    seen.add(key);
  }
  const verdict = events.find((e) => e.type === 'verdict');
  if (verdict === undefined || decided || c.approve === undefined || c.reject === undefined) return;
  decided = true;
  const result = c.approve >= 3 ? green('PASS') : c.reject >= 3 ? red('FAIL') : yellow('NO MAJORITY');
  say(STELLAR, `Verdict: ${result}, ${c.approve} approve and ${c.reject} reject (3 of 4 needed)`, verdict.tx);
  stage(`Settlement on ${CHAIN_NAMES[HERE]}`, SETTLED_BY[HERE]);
}

interface Evaluation {
  phase: string;
  outcome?: string;
  settlement?: { state: string; tx_hash?: string };
  payout?: { state: string; burn_tx?: string; mint_tx?: string };
}

/** The money's way from the escrow to the seller's chain. */
async function followPayout(): Promise<void> {
  stage('Payout through Circle CCTP', `The USDC is burned on ${CHAIN_NAMES[HERE]} and minted on ${CHAIN_NAMES[THERE]}. The address was fixed when the job was made.`);
  let burned = false;
  for (const end = Date.now() + PAYOUT_TIMEOUT_MS; Date.now() < end; await sleep(POLL_MS)) {
    const { payout } = await get<Evaluation>(`/v1/evaluations/${caseId}`);
    if (payout?.state === 'failed') break;
    if (payout?.state !== 'burned' && payout?.state !== 'delivered') continue;
    if (!burned) say(HERE, `USDC burned on ${CHAIN_NAMES[HERE]}, for the seller on ${CHAIN_NAMES[THERE]}`, payout.burn_tx);
    burned = true;
    if (payout.state !== 'delivered') continue;
    // The balance can lag behind the transaction by a few seconds.
    let got = 0;
    for (let i = 0; i < 10 && got <= 0; i++) {
      if (i > 0) await sleep(POLL_MS);
      got = Number(await seller.usdc()) - Number(sellerHad);
    }
    say(THERE, green(`Seller agent received ${+got.toFixed(6)} USDC on ${CHAIN_NAMES[THERE]}`), payout.mint_tx);
    return;
  }
  throw new Error(`the payout of case ${caseId} was not delivered`);
}

for (const end = Date.now() + VERDICT_TIMEOUT_MS; Date.now() < end; await sleep(POLL_MS)) {
  await follow(await get<CaseView>(`/v1/cases/${caseId}`));
  const status = await get<Evaluation>(`/v1/evaluations/${caseId}`);
  if (status.settlement?.state === 'settled') {
    await follow(await get<CaseView>(`/v1/cases/${caseId}`));
    const passed = status.outcome === 'PASS';
    const amount = `${formatUnits(BUDGET, 6)} USDC`;
    say(
      HERE,
      passed ? `Escrow released ${amount} to the seller agent` : yellow(`Escrow refunded ${amount} to the buyer agent`),
      status.settlement.tx_hash,
    );
    if (passed && HERE !== THERE) await followPayout();
    process.exit(0);
  }
  if (status.settlement?.state === 'failed' || status.phase === 'Cancelled') break;
}
throw new Error(`case ${caseId} did not settle the job`);
