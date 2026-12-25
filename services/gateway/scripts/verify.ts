/**
 * `pnpm verify [case]`: checks what EvalNet claims on one real testnet case.
 * It uses no keys. The case comes from the repo, so it also works after testnet
 * has forgotten it; while Stellar still has it, the two are compared.
 */
import { Networks, rpc } from '@stellar/stellar-sdk';
import { loadDeployments, RECORDED_CASES } from '../src/deployments.js';
import { caseReader, checkAttestation } from '../src/explorer.js';
import { loadHistory } from '../src/history.js';
import { drawFour, loadDraws, readDraw } from './draw-lib.js';

const DEFAULT_CASE = '6384344';
const CHAINS: Record<number, string> = { 1: 'Stellar', 2: 'Base', 3: 'Solana', 4: 'the web' };
const RESULTS: Record<number, string> = { 1: 'PASS', 2: 'FAIL', 3: 'INCONCLUSIVE' };

const colour = (code: number, s: string): string => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const short = (s: string): string => `${s.slice(0, 8)}…${s.slice(-4)}`;
let failed = 0;
const problem = (text: string, answer: string): void => console.log(`\n${colour(1, `Problem: ${text}`)}\n${colour(36, `Answer:  ${answer}`)}`);
const note = (text: string): void => console.log(`  ${colour(2, `-  ${text}`)}`);
const check = (ok: boolean, text: string): void => {
  if (!ok) failed++;
  console.log(`  ${ok ? colour(32, 'OK') : colour(31, 'NO')} ${text}`);
};

const id = process.argv[2] ?? DEFAULT_CASE;
const { info, keys, caseManagers } = loadDeployments();
const contract = info.contracts['case-manager']!;
const cases = loadHistory(RECORDED_CASES).cases;
const c = cases[`${contract}/${id}`];
if (c === undefined || c.phase !== 'Finalized') {
  const ids = Object.values(cases).filter((x) => x.contract === contract && x.phase === 'Finalized').map((x) => x.case_id);
  console.error(`No finished case ${id}. Try one of: ${ids.join(', ')}`);
  process.exit(2);
}

console.log(colour(1, 'EvalNet: the multi-agent consensus layer that evaluates agent work on any chain'));
console.log(`Case ${id}: a real testnet job on ${CHAINS[c.job_ref?.chain ?? 0] ?? 'another chain'}, judged on Stellar. No keys needed.`);

problem('one agent decides alone, and it can be corrupted.', 'BFT consensus. More than two thirds of a committee must agree.');
const votes = c.events.filter((e) => e.type === 'revealed');
const approve = votes.filter((e) => e.vote === 1).length;
const reject = votes.filter((e) => e.vote === 0).length;
const n = c.members.length;
const f = Math.floor((n - 1) / 3);
const need = 2 * f + 1;
const result = approve >= need ? 1 : reject >= need ? 2 : 3;
check(n === 3 * f + 1, `${n} judges sat on this case, so ${need} matching votes decide and ${f} bad judge cannot`);
check(result === c.outcome, `Counted again: ${approve} approve, ${reject} reject = ${RESULTS[result]}, as Stellar recorded`);
const ballots = c.events.filter((e) => e.nullifier !== undefined);
check(ballots.length > 0 && !c.members.some((m) => JSON.stringify(ballots).includes(m)), 'No ballot names its judge. The contract checked a zero-knowledge proof for each one');

problem('the seller can pick the judge.', 'a random draw on Stellar, which anyone can repeat.');
const saved = loadDraws()[id];
const live = await readDraw(id).catch(() => undefined);
const draw = saved ?? live;
if (draw === undefined) note('The seed of this case was not saved, and Stellar did not return it');
else {
  const seats = await drawFour(draw);
  check(seats.map((j) => j.address).join() === c.members.join(), `Drawn again from seed ${short(draw.seed)}: same judges, same order`);
  for (const [i, j] of seats.entries()) console.log(`       ${i + 1}  ${short(j.address)}  ${j.family}`);
  if (saved !== undefined && live !== undefined) check(saved.seed === live.seed, 'The seed is the one stored on Stellar');
  else if (live === undefined) note('Stellar did not return the seed now, so the copy in deployments/draws.json was used');
}

problem('the money is on another chain than the judges.', 'a signed verdict, and Circle CCTP to pay the seller on its own chain.');
if (c.attestation === undefined) note('This case has no signed verdict in the repo');
else {
  const deps = { keys, caseManagers };
  const server = new rpc.Server(process.env['STELLAR_RPC_URL'] ?? 'https://soroban-testnet.stellar.org', { timeout: 15_000 });
  const real = await checkAttestation(c.attestation, { ...deps, readCase: caseReader(server, Networks.TESTNET) });
  check(real.valid, `The signatures on the ${c.attestation.outcome} verdict are genuine`);
  if (real.onchain === 'unavailable') note('Stellar did not return the case now, so only the signatures were checked');
  else check(real.onchain === 'match', 'The contract on Stellar holds the same verdict, votes and job');
  const { counts } = c.attestation;
  const forged = {
    ...c.attestation,
    outcome: c.attestation.outcome === 'PASS' ? 'FAIL' : 'PASS',
    counts: { ...counts, approve: counts.reject, reject: counts.approve },
  };
  check(!(await checkAttestation(forged, deps)).valid, 'A forged copy with the opposite verdict is refused');
}
for (const l of c.links ?? []) console.log(`       ${l.label}: ${colour(2, l.url)}`);

console.log(`\n${failed === 0 ? colour(32, 'Every check passed.') : colour(31, `${failed} check(s) failed.`)}`);
console.log('Not shown here: only four judges are registered, all run by us, so all four sit on every case, and our gateway');
console.log('supplies both salts of most draws. More under "Security & current limits" in README.md.');
process.exit(failed === 0 ? 0 : 1);
