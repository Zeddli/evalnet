/**
 * `pnpm demo`: the dashboard on real testnet cases, with no keys or accounts.
 * It shows the recorded cases, follows new ones, and checks attestations
 * against the live contracts.
 */
import express from 'express';
import { Networks, rpc } from '@stellar/stellar-sdk';
import { mountAttestations, VERIFY_BODY_LIMIT } from './attestations.js';
import { loadDeployments, RECORDED_CASES } from './deployments.js';
import { caseReader, explorerRouter } from './explorer.js';
import { loadHistory, readEvents } from './history.js';

const port = Number(process.env['PORT'] ?? 8080);
const server = new rpc.Server(process.env['STELLAR_RPC_URL'] ?? 'https://soroban-testnet.stellar.org', {
  timeout: 20_000,
});
const { keys, caseManagers, info } = loadDeployments();
const history = loadHistory(RECORDED_CASES);

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: VERIFY_BODY_LIMIT }));
mountAttestations(app, { keys, caseManagers, readCase: caseReader(server, Networks.TESTNET) });
app.use(explorerRouter({ history, info }));
app.listen(port, '127.0.0.1', (error?: Error) => {
  if (error !== undefined) {
    const busy = (error as NodeJS.ErrnoException).code === 'EADDRINUSE';
    console.error(busy ? `Port ${port} is in use. Try another one: PORT=${port + 1} pnpm demo` : error.message);
    process.exit(1);
  }
  console.log(`EvalNet dashboard: http://localhost:${port}`);
  console.log(`${Object.keys(history.cases).length} recorded testnet cases. Press Ctrl+C to stop.`);
  console.log('To check one of them in the terminal, run: pnpm verify');
});

let failing = false;
for (;;) {
  try {
    await readEvents(history, server, caseManagers[0]!);
    failing = false;
  } catch (e) {
    if (!failing) console.log(`Live updates paused, recorded cases still work: ${(e as Error).message}`);
    failing = true;
  }
  await new Promise((r) => setTimeout(r, 10_000));
}
