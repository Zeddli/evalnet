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
import { deliverableHashOf } from '@evalnet/evaluator';
import { formatUnits } from 'viem';
import { requestEvaluation } from '../src/client.js';
import { CHAIN_NAMES, type JobChain, txUrl } from '../src/lanes.js';
import { BOTTLE, briefOf, openedCase } from './agents-lib.js';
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
const [bold, dim, red, green, yellow] = [1, 2, 31, 32, 33].map((c) => (s: string) => paint(c, s)) as [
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

const job_ref = await buyer.order({
  brief,
  deliverableHash: deliverableHashOf(work),
  seller: { place: sellerPlace, agent: seller },
  onStep: say,
});
const answer = await requestEvaluation(
  { baseUrl: gatewayUrl, walletSecret: buyer.walletSecret, maxPayment: buyer.maxPayment },
  { brief, deliverable: { mime: 'text/plain', bytes_b64: work.toString('base64') }, tier: 'low', job_ref },
);
const { caseId, tx } = await openedCase(gatewayUrl, answer.body);
say(HERE, 'Buyer agent paid EvalNet 0.5 USDC (x402)');
say(STELLAR, `EvalNet checked the job on ${CHAIN_NAMES[HERE]} and opened case ${caseId}`, tx);

interface CaseView {
  events?: { type: string; tx: string; vote?: number }[];
  approve?: number;
  reject?: number;
}
const get = async <T>(path: string): Promise<Partial<T>> =>
  (await fetch(`${gatewayUrl}${path}`, { signal: AbortSignal.timeout(10_000) })
    .then((r) => r.json())
    .catch(() => ({}))) as Partial<T>;

let shown = '';
let decided = false;
/** Prints what changed on Stellar since the last call. */
function follow(c: CaseView): void {
  const events = c.events ?? [];
  const count = (type: string): number => events.filter((e) => e.type === type).length;
  const votes = events.filter((e) => e.type === 'revealed').map((e) => (e.vote === 1 ? green('approve') : red('reject')));
  const [bonds, sealed] = [count('bonded'), count('committed')];
  let line = '';
  if (sealed > 0) {
    const seats = [...votes, ...Array<string>(sealed - votes.length).fill(yellow('sealed'))];
    while (seats.length < 4) seats.push(dim('waiting'));
    line = `Votes  ${seats.join('  ')}`;
  } else if (bonds > 0) line = `${bonds} of 4 judges posted a bond`;
  else if (count('selected') > 0) line = 'Four judges drawn at random';
  if (line !== '' && line !== shown) say(STELLAR, line);
  shown = line || shown;
  const verdict = events.find((e) => e.type === 'verdict');
  if (verdict === undefined || decided || c.approve === undefined || c.reject === undefined) return;
  decided = true;
  const result = c.approve >= 3 ? green('PASS') : c.reject >= 3 ? red('FAIL') : yellow('NO MAJORITY');
  say(STELLAR, `Verdict: ${result}, ${c.approve} approve and ${c.reject} reject (3 of 4 needed)`, verdict.tx);
}

interface Evaluation {
  phase: string;
  outcome?: string;
  settlement?: { state: string; tx_hash?: string };
  payout?: { state: string; burn_tx?: string; mint_tx?: string };
}

/** The money's way from the escrow to the seller's chain. */
async function followPayout(): Promise<void> {
  let burned = false;
  for (const end = Date.now() + PAYOUT_TIMEOUT_MS; Date.now() < end; await sleep(POLL_MS)) {
    const { payout } = await get<Evaluation>(`/v1/evaluations/${caseId}`);
    if (payout?.state === 'failed') break;
    if (payout?.state !== 'burned' && payout?.state !== 'delivered') continue;
    if (!burned) say(HERE, `USDC sent to ${CHAIN_NAMES[THERE]} through Circle CCTP`, payout.burn_tx);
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
  follow(await get<CaseView>(`/v1/cases/${caseId}`));
  const status = await get<Evaluation>(`/v1/evaluations/${caseId}`);
  if (status.settlement?.state === 'settled') {
    follow(await get<CaseView>(`/v1/cases/${caseId}`));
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
