/**
 * Saves the seed and judge pool of our live cases to deployments/draws.json,
 * for `pnpm verify`. Testnet forgets a case after about a week. A draw is only
 * saved if it gives the committee that Stellar recorded.
 *
 *   pnpm -C services/gateway record-draws
 */
import { loadDeployments, RECORDED_CASES } from '../src/deployments.js';
import { loadHistory } from '../src/history.js';
import { drawFour, loadDraws, readDraw, saveDraws } from './draw-lib.js';

const draws = loadDraws();
const current = loadDeployments().info.contracts['case-manager'];
const cases = Object.values(loadHistory(RECORDED_CASES).cases);
for (const c of cases.filter((x) => x.contract === current && x.members.length === 4 && draws[x.case_id] === undefined)) {
  try {
    const input = await readDraw(c.case_id);
    if ((await drawFour(input)).map((j) => j.address).join() !== c.members.join()) throw new Error('the judges have changed since');
    draws[c.case_id] = input;
    console.log(c.case_id, 'saved');
  } catch (e) {
    console.log(c.case_id, 'not saved:', (e as Error).message.slice(0, 160));
  }
}
saveDraws(draws);
