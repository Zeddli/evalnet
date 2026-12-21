/**
 * Stellar side of the evaluator node: contract invocation with the
 * operator key and read-only calls (IF-2). Signing happens in-process with
 * NODE_SECRET; the tx sender is always the operator account itself (H2b
 * moves commit/reveal/claim behind the OpenZeppelin Relayer).
 */
import {
  Account,
  Contract,
  Keypair,
  nativeToScVal,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';

const TX_TIMEOUT_SECONDS = 60;
const BASE_FEE_STROOPS = '100000';
const POLL_INTERVAL_MS = 1000;
const MAX_POLL_ATTEMPTS = 60;

export class StellarSubmitError extends Error {}

/**
 * Invoke a contract entry point signed by `keypair` and wait for inclusion.
 * Resolves with the tx hash; throws on simulation errors, tx failure, or
 * poll timeout. Contract errors surface with their Soroban text, e.g.
 * `Error(Contract, #9)` for AlreadyBonded.
 */
export async function submitContractCall(opts: {
  server: Pick<rpc.Server, 'getAccount' | 'prepareTransaction' | 'sendTransaction' | 'getTransaction'>;
  networkPassphrase: string;
  contractId: string;
  fn: string;
  args: xdr.ScVal[];
  keypair: Keypair;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ txHash: string }> {
  const { server, networkPassphrase, contractId, fn, args, keypair } = opts;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));

  const source = await server.getAccount(keypair.publicKey());
  const tx = new TransactionBuilder(source, {
    fee: BASE_FEE_STROOPS,
    networkPassphrase,
  })
    .addOperation(new Contract(contractId).call(fn, ...args))
    .setTimeout(TX_TIMEOUT_SECONDS)
    .build();

  let prepared: ReturnType<TransactionBuilder['build']>;
  try {
    prepared = await server.prepareTransaction(tx);
  } catch (e) {
    throw new StellarSubmitError(
      `${fn} simulation failed: ${(e as Error).message}`,
    );
  }
  prepared.sign(keypair);

  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR') {
    throw new StellarSubmitError(`${fn}: send rejected: ${sent.errorResult?.toString() ?? 'unknown'}`);
  }
  // PENDING / DUPLICATE / TRY_AGREE_LATER all resolve through getTransaction.
  for (let i = 0; i < MAX_POLL_ATTEMPTS; i++) {
    await sleep(POLL_INTERVAL_MS);
    const res = await server.getTransaction(sent.hash);
    if (res.status === 'SUCCESS') return { txHash: sent.hash };
    if (res.status === 'FAILED') {
      throw new StellarSubmitError(`${fn}: tx failed: ${res.resultXdr?.toString() ?? ''}`);
    }
  }
  throw new StellarSubmitError(`${fn}: not included after ${MAX_POLL_ATTEMPTS}s (tx ${sent.hash})`);
}

/**
 * Read-only contract call via simulateTransaction (no auth, no fee spent).
 * Returns the scValToNative view of the return value, e.g. the CaseView
 * struct for `get_case` (Buffers for BytesN<32> fields).
 */
export async function readContractFn(opts: {
  server: Pick<rpc.Server, 'simulateTransaction'>;
  networkPassphrase: string;
  contractId: string;
  fn: string;
  args: xdr.ScVal[];
}): Promise<unknown> {
  const { server, networkPassphrase, contractId, fn, args } = opts;
  // Read-only simulation: the source account is never charged and need not
  // exist; any address works as the source. setTimeout(0) = no time bound.
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), '0'), {
    fee: BASE_FEE_STROOPS,
    networkPassphrase,
  })
    .addOperation(new Contract(contractId).call(fn, ...args))
    .setTimeout(0)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new StellarSubmitError(`${fn} read call failed: ${sim.error}`);
  }
  if (!sim.result) {
    throw new StellarSubmitError(`${fn} read call returned no result`);
  }
  // 17.4 parses retval into an ScVal for us.
  return scValToNative(sim.result.retval);
}

/** IF-2 CaseManager.get_case(case_id) -> native CaseView. */
export async function getCase(
  server: Pick<rpc.Server, 'simulateTransaction'>,
  networkPassphrase: string,
  caseManagerId: string,
  caseId: bigint,
): Promise<unknown> {
  return readContractFn({
    server,
    networkPassphrase,
    contractId: caseManagerId,
    fn: 'get_case',
    args: [nativeToScVal(caseId, { type: 'u64' })],
  });
}
