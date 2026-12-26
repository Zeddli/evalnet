/**
 * `pnpm demo`: the dashboard on real testnet cases, with no keys or accounts.
 * It shows the recorded cases, follows new ones, and checks attestations
 * against the live contracts.
 */
import { demoApp } from './demo-app.js';
import { readEvents } from './history.js';

const port = Number(process.env['PORT'] ?? 8080);
const { app, server, history, caseManagers } = demoApp();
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
