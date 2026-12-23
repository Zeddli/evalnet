/**
 * One job across chains, in the terminal (NOT in CI): a buyer agent on Base
 * hires a seller agent on Solana or Stellar, and pays EvalNet to judge the work.
 * The escrow is on Base; the seller is paid on its own chain through CCTP. The
 * agents are scripts; the transactions, payments, judges and verdict are real
 * (testnet).
 *
 *   pnpm -C services/gateway cross-chain [--seller=solana|stellar] [--check] [--bad | --work=<text>]
 *
 * --check only shows whether the two agents have funds. --bad delivers work
 * that does not fit the brief; --work delivers your own text.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { deliverableHashOf, specHashOf } from '@evalnet/evaluator';
import { type Address, erc20Abi, formatUnits, parseEther } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { solanaDestination, stellarDestination } from '../src/cctp.js';
import { requestEvaluation } from '../src/client.js';
import { loadDeployments } from '../src/deployments.js';
import { deliveryMemo, sellerTag, SOLANA_RPC } from '../src/solana.js';
import { feeOnBase, USDC_BASE } from '../src/tiers.js';
import { BOTTLE, briefOf, openedCase } from './agents-lib.js';
import { loadBaseEnv } from './base-env.js';
import { actor, sellerAccount, submitJob } from './base-lib.js';
import { solanaSeller } from './solana-lib.js';
import { stellarSeller } from './stellar-seller.js';

const VERDICT_TIMEOUT_MS = 50 * 60_000;
const PAYOUT_TIMEOUT_MS = 30 * 60_000;
const POLL_MS = 3_000;
const BUDGET = 1_000_000n;
/** Two transfers and five calls of the buyer, with room for a higher gas price. */
const MIN_ETH = parseEther('0.0003');
/** The seller's account must stay above Solana's rent minimum after paying the fee. */
const MIN_LAMPORTS = 1_000_000n;
const GOOD_WORK =
  'Meet the Trail Bottle: a reusable steel water bottle that holds 750 ml. It keeps drinks cold for a ' +
  'whole day, fits a bike cage, and saves you from buying single-use plastic.';

const args = process.argv.slice(2).filter((a) => a !== '--');
const ownWork = args.find((a) => a.startsWith('--work='))?.slice('--work='.length);
const sellerOn = args.find((a) => a.startsWith('--seller='))?.slice('--seller='.length) ?? 'solana';
if (
  !args.every((a) => a === '--check' || a === '--bad' || /^--(work|seller)=/.test(a)) ||
  ownWork === '' ||
  (sellerOn !== 'solana' && sellerOn !== 'stellar')
) {
  throw new Error('usage: cross-chain [--seller=solana|stellar] [--check] [--bad | --work=<text>]');
}
const SELLER_CHAIN = sellerOn === 'solana' ? 'Solana' : 'Stellar';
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
function say(chain: string, line: string, url?: string): void {
  console.log(`${dim(new Date().toLocaleTimeString('en-GB'))}  ${bold(chain.padEnd(CHAIN_WIDTH))}${line}`);
  if (url !== undefined) console.log(`${' '.repeat(10 + CHAIN_WIDTH)}${dim(url)}`);
}
const baseTx = (h: string) => `https://sepolia.basescan.org/tx/${h}`;
const solanaTx = (h: string) => `https://explorer.solana.com/tx/${h}?cluster=devnet`;
const stellarTx = (h: string) => `https://stellar.expert/explorer/testnet/tx/${h}`;

/** The seller keeps one account, so it needs funding only once. */
function sellerSeed(): Uint8Array {
  const file = new URL(`../../../.run/${sellerOn}-seller.key`, import.meta.url);
  if (!existsSync(file)) {
    mkdirSync(new URL('.', file), { recursive: true, mode: 0o700 });
    writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  }
  return new Uint8Array(Buffer.from(readFileSync(file, 'utf8').trim(), 'hex'));
}

const gatewayUrl = process.env['EVALNET_GATEWAY_URL'] ?? 'http://127.0.0.1:8787';
const env = loadBaseEnv();
const { info } = loadDeployments();
const { usdc_commerce: commerce, seller_accounts, evaluator } = info.base as Record<string, Address>;
if (commerce === undefined) throw new Error('deploy the USDC lane first: base:deploy-cctp');
const buyer = actor(env.rpcUrl, env.deployerSk, 2);
const onSolana =
  sellerOn === 'solana' ? await solanaSeller(process.env['SOLANA_RPC_URL'] || SOLANA_RPC, sellerSeed()) : undefined;
const seller = onSolana ?? (await stellarSeller(sellerSeed()));
const fee = BigInt(feeOnBase('low'));

const usdcOf = (who: Address) =>
  buyer.reader.readContract({ address: USDC_BASE, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
const [eth, funds, lamports, sellerHad] = await Promise.all([
  buyer.reader.getBalance({ address: buyer.address }),
  usdcOf(buyer.address),
  onSolana?.lamports(),
  seller.usdc(),
]);
console.log(bold(`EvalNet: a buyer on Base, a seller on ${SELLER_CHAIN}, judges on Stellar`) + '\n');
say('Base', `Buyer agent   ${buyer.address}`);
say('', `${formatUnits(eth, 18)} ETH, ${formatUnits(funds, 6)} USDC`);
say(SELLER_CHAIN, `Seller agent  ${seller.address}`);
say('', `${lamports === undefined ? '' : `${formatUnits(lamports, 9)} SOL, `}${Number(sellerHad)} USDC`);
const missing = [
  ...(eth < MIN_ETH ? [`Buyer needs ${formatUnits(MIN_ETH, 18)} ETH on Base Sepolia for gas`] : []),
  ...(funds < fee + BUDGET
    ? [`Buyer needs ${formatUnits(fee + BUDGET, 6)} USDC on Base Sepolia (https://faucet.circle.com)`]
    : []),
  ...(lamports !== undefined && lamports < MIN_LAMPORTS ? ['Seller needs a little SOL on Solana devnet (https://faucet.solana.com)'] : []),
];
for (const m of missing) say('', red(m));
if (missing.length > 0) process.exit(1);
if (args.includes('--check')) {
  say('', green('Both agents have what they need'));
  process.exit(0);
}

const brief = briefOf(BOTTLE);
const work = Buffer.from(text);
const deliverableHash = deliverableHashOf(work);
console.log(`\n${bold('Job')}   ${brief.title}`);
for (const c of brief.criteria) console.log(`      - ${c.text}`);
console.log(`${bold('Work')}  ${text}\n`);

// The seller's key on Base only takes and delivers the job, and needs gas for
// that. The money goes to an account that can only send it to the seller's chain.
const operator = actor(env.rpcUrl, generatePrivateKey(), 2);
await buyer.send(operator.address, parseEther('0.00005'));
const destination = onSolana ? await solanaDestination(seller.address) : stellarDestination(seller.address);
const account = await sellerAccount(operator, seller_accounts!, destination);
say('Base', `Seller agent opened an account that pays out on ${SELLER_CHAIN}`, baseTx(account.tx));
let deliveryTx: string | undefined;
const { jobId, submitTx } = await submitJob({
  client: buyer,
  provider: operator,
  account: account.address,
  mint: false,
  usdc: USDC_BASE,
  commerce,
  evaluator: evaluator!,
  description: `${brief.title}. evalnet-spec:${specHashOf(brief)}${onSolana ? ` ${sellerTag(seller.address)}` : ''}`,
  deliverableHash,
  budget: BUDGET,
  expiredAt: BigInt(Math.floor(Date.now() / 1000) + 86_400),
  onStep: (t, tx) => say('Base', t, baseTx(tx)),
  beforeSubmit: async (id) => {
    if (onSolana === undefined) return;
    deliveryTx = await onSolana.sign(deliveryMemo(commerce, id.toString(), deliverableHash));
    say('Solana', 'Seller agent signed the delivery', solanaTx(deliveryTx));
  },
});

const answer = await requestEvaluation(
  { baseUrl: gatewayUrl, walletSecret: env.deployerSk, maxPayment: fee },
  {
    brief,
    deliverable: { mime: 'text/plain', bytes_b64: work.toString('base64') },
    tier: 'low',
    job_ref: {
      chain: 'base-sepolia',
      contract: commerce.toLowerCase(),
      job_id: jobId.toString(),
      submit_tx: submitTx,
      ...(deliveryTx === undefined ? {} : { delivery_tx: deliveryTx }),
    },
  },
);
const { caseId, tx } = await openedCase(gatewayUrl, answer.body);
say('Base', `Buyer agent paid EvalNet ${formatUnits(fee, 6)} USDC (x402)`);
say('Stellar', `EvalNet checked the delivery${onSolana ? ' on Solana' : ''} and opened case ${caseId}`, stellarTx(tx));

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
  if (line !== '' && line !== shown) say('Stellar', line);
  shown = line || shown;
  const verdict = events.find((e) => e.type === 'verdict');
  if (verdict === undefined || decided || c.approve === undefined || c.reject === undefined) return;
  decided = true;
  const result = c.approve >= 3 ? green('PASS') : c.reject >= 3 ? red('FAIL') : yellow('NO MAJORITY');
  say('Stellar', `Verdict: ${result}, ${c.approve} approve and ${c.reject} reject (3 of 4 needed)`, stellarTx(verdict.tx));
}

interface Evaluation {
  phase: string;
  outcome?: string;
  settlement?: { state: string; tx_hash?: string };
  payout?: { state: string; burn_tx?: string; mint_tx?: string };
}

/** The money's way from Base to the seller's chain. */
async function followPayout(): Promise<void> {
  let burned = false;
  for (const end = Date.now() + PAYOUT_TIMEOUT_MS; Date.now() < end; await sleep(POLL_MS)) {
    const { payout } = await get<Evaluation>(`/v1/evaluations/${caseId}`);
    if (payout?.state === 'failed') break;
    if (payout?.state !== 'burned' && payout?.state !== 'delivered') continue;
    if (!burned) say('Base', `USDC sent to ${SELLER_CHAIN} through Circle CCTP`, baseTx(payout.burn_tx!));
    burned = true;
    if (payout.state !== 'delivered') continue;
    // The balance can lag behind the transaction by a few seconds.
    let got = 0;
    for (let i = 0; i < 10 && got <= 0; i++) {
      if (i > 0) await sleep(POLL_MS);
      got = Number(await seller.usdc()) - Number(sellerHad);
    }
    const mint = payout.mint_tx!;
    say(SELLER_CHAIN, green(`Seller agent received ${+got.toFixed(6)} USDC on ${SELLER_CHAIN}`), onSolana ? solanaTx(mint) : stellarTx(mint));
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
      'Base',
      passed ? `Escrow released ${amount} to the seller agent` : yellow(`Escrow refunded ${amount} to the buyer agent`),
      status.settlement.tx_hash === undefined ? undefined : baseTx(status.settlement.tx_hash),
    );
    if (passed) await followPayout();
    process.exit(0);
  }
  if (status.settlement?.state === 'failed' || status.phase === 'Cancelled') break;
}
throw new Error(`case ${caseId} did not settle the Base job`);
