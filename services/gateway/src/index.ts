import { loadConfig, loadEnvFile } from './config.js';
import { buildGatewayApp, resumePendingOpens } from './app.js';
import { JsonStore } from './store.js';
import { RevealScheduler } from './revealer.js';
import { StellarSubmitter } from './stellar.js';

/** Server entry: validate env, wire the pieces, listen, start the reveal loop. */

loadEnvFile();
const config = loadConfig();

const store = new JsonStore(config.DATA_DIR);
const submitter = new StellarSubmitter({
  rpcUrl: config.STELLAR_RPC_URL,
  passphrase: config.STELLAR_NETWORK_PASSPHRASE,
  caseManagerId: config.CASE_MANAGER_ID,
  secret: config.GATEWAY_SECRET,
});
const scheduler = new RevealScheduler(submitter, store);

const app = buildGatewayApp({ config, store, submitter, scheduler });

const server = app.listen(config.PORT, () => {
  console.log(`evalnet gateway listening on :${config.PORT} (payTo ${config.PAY_TO})`);
  scheduler.start();
  // Paid-but-unopened requests from a previous run: keep retrying open_case.
  resumePendingOpens({ config, store, submitter, scheduler });
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    scheduler.stop();
    server.close(() => process.exit(0));
  });
}
