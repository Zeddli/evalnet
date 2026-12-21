/**
 * Privacy-preserving submission for the post-bond phases (T4-H2b).
 *
 * commit_ballot, reveal_ballot, finalize, claim, and close_bonding are
 * no-auth Soroban calls (IF-2). They are submitted through the OpenZeppelin
 * Channels managed relayer so the operator key never signs the
 * privacy-sensitive calls. If Channels is unavailable or misconfigured, a
 * testnet-only friendbot-funded throwaway fee-payer acts as a fallback.
 */
import {
  Account,
  Contract,
  Keypair,
  rpc,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import type { Config } from './config.js';
import { redact } from './keystore.js';

const TX_TIMEOUT_SECONDS = 60;
const BASE_FEE_STROOPS = '100000';
const FRIENDBOT_FUND_ATTEMPTS = 30;
const FRIENDBOT_FUND_INTERVAL_MS = 1000;
const POLL_INTERVAL_MS = 1000;
const MAX_POLL_ATTEMPTS = 60;

/** A network-safe submitter: (contractId, fn, args) -> txHash. */
export type SubmitFn = (
  contractId: string,
  fn: string,
  args: xdr.ScVal[],
) => Promise<{ txHash: string }>;

export class RelayerError extends Error {}

/**
 * Build the Soroban function/auth payload the Channels relayer expects.
 *
 * The source account is irrelevant for read-only simulation; a random address
 * is used. We simulate only to confirm the operation parses as valid Soroban
 * XDR — a contract-level revert (e.g. CaseNotFound) is fine here. For the
 * no-auth calls used by the evaluator, auth is always empty.
 */
export async function buildSorobanFuncAuth(opts: {
  server: Pick<rpc.Server, 'simulateTransaction'>;
  networkPassphrase: string;
  contractId: string;
  fn: string;
  args: xdr.ScVal[];
}): Promise<{ func: string; auth: string[] }> {
  const { server, networkPassphrase, contractId, fn, args } = opts;
  const source = new Account(Keypair.random().publicKey(), '0');
  const tx = new TransactionBuilder(source, {
    fee: BASE_FEE_STROOPS,
    networkPassphrase,
  })
    .addOperation(new Contract(contractId).call(fn, ...args))
    .setTimeout(0)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    // Never send a transaction that simulation says will fail. The message
    // keeps the contract error (e.g. "Error(Contract, #10)") so the phase
    // driver can recognise "already done" outcomes and move on.
    throw new RelayerError(`${fn} simulation rejected: ${sim.error}`);
  }

  const op = tx.operations[0];
  if (!op || op.type !== 'invokeHostFunction') {
    throw new RelayerError(`${fn}: expected invokeHostFunction operation`);
  }
  return {
    func: op.func.toXDR('base64'),
    auth: (op.auth ?? []).map((a: xdr.SorobanAuthorizationEntry) =>
      a.toXDR('base64'),
    ),
  };
}

/**
 * Create the primary Channels relayer submitter.
 *
 * POSTs to `${OZ_RELAYER_BASE_URL}/` with `Authorization: Bearer <key>` and
 * body `{ params: { func, auth } }`. The service returns `{ success, data:
 * { transactionId, hash, status }, error?, metadata? }`; we return `hash` on
 * success and throw on failure.
 */
export function createRelayerSubmit(
  config: Pick<
    Config,
    'OZ_RELAYER_BASE_URL' | 'OZ_RELAYER_API_KEY' | 'OZ_RELAYER_TIMEOUT_MS'
  >,
  server: Pick<rpc.Server, 'simulateTransaction' | 'getTransaction'>,
  networkPassphrase: string,
  log?: (msg: string) => void,
): SubmitFn | null {
  if (!config.OZ_RELAYER_API_KEY) return null;

  const baseUrl = config.OZ_RELAYER_BASE_URL.replace(/\/$/, '');
  const timeoutMs = config.OZ_RELAYER_TIMEOUT_MS;

  return async (contractId, fn, args) => {
    const { func, auth } = await buildSorobanFuncAuth({
      server,
      networkPassphrase,
      contractId,
      fn,
      args,
    });
    const body = { params: { func, auth } };
    const url = `${baseUrl}/`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.OZ_RELAYER_API_KEY}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new RelayerError(
        `Channels relayer ${fn} transport error: ${(e as Error).message}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      throw new RelayerError(
        `Channels relayer ${fn} returned non-JSON (HTTP ${res.status})`,
      );
    }
    const resp = parsed as {
      success?: boolean;
      data?: { transactionId?: string; hash?: string; status?: string };
      error?: string;
    };
    if (!res.ok || resp.success === false) {
      const err = resp.error ?? `HTTP ${res.status}`;
      throw new RelayerError(`Channels relayer ${fn} rejected: ${err}`);
    }
    if (!resp.data?.hash) {
      throw new RelayerError(
        `Channels relayer ${fn} response missing hash: ${JSON.stringify(resp)}`,
      );
    }
    // The relayer's hash only means "accepted for submission". Count the call
    // as done only once the network reports the transaction SUCCESS.
    await waitForSuccess(server, fn, resp.data.hash);
    log?.(`relayer ${fn}: tx ${resp.data.hash}`);
    return { txHash: resp.data.hash };
  };
}

/** Poll getTransaction until SUCCESS; throw on FAILED or timeout. */
async function waitForSuccess(
  server: Pick<rpc.Server, 'getTransaction'>,
  fn: string,
  hash: string,
): Promise<void> {
  for (let i = 0; i < MAX_POLL_ATTEMPTS; i++) {
    const res = await server.getTransaction(hash);
    if (res.status === 'SUCCESS') return;
    if (res.status === 'FAILED') {
      throw new RelayerError(`${fn} relayed tx ${hash} failed on chain`);
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  throw new RelayerError(`${fn} relayed tx ${hash} not confirmed after ${MAX_POLL_ATTEMPTS}s`);
}

function isTestnet(networkPassphrase: string): boolean {
  return networkPassphrase.includes('Test SDF Network');
}

/**
 * Create the throwaway fee-payer fallback submitter.
 *
 * Each call generates a fresh random keypair, funds it via Friendbot, polls
 * until the account exists, then builds/signs/submits the Soroban invocation
 * with that account as source. Clearly flagged in logs as testnet-only.
 */
export function createFallbackSubmit(
  server: Pick<
    rpc.Server,
    | 'getAccount'
    | 'simulateTransaction'
    | 'prepareTransaction'
    | 'sendTransaction'
    | 'getTransaction'
  >,
  networkPassphrase: string,
  friendbotUrl: string,
  enabled: boolean,
  log?: (msg: string) => void,
): SubmitFn | null {
  if (!enabled) return null;

  return async (contractId, fn, args) => {
    if (!isTestnet(networkPassphrase)) {
      throw new RelayerError(
        'throwaway fee-payer fallback is only enabled on testnet',
      );
    }
    const keypair = Keypair.random();
    const publicKey = keypair.publicKey();
    log?.(
      `[THROWAWAY-FEE-PAYER-FALLBACK] ${fn}: source ${publicKey}`,
    );

    // Fund via Friendbot.
    const fundUrl = `${friendbotUrl}/?addr=${publicKey}`;
    let funded = false;
    for (let i = 0; i < FRIENDBOT_FUND_ATTEMPTS; i++) {
      try {
        const res = await fetch(fundUrl, { method: 'GET' });
        if (res.ok || res.status === 400) {
          funded = true;
          break;
        }
      } catch {
        /* retry */
      }
      await new Promise((r) => setTimeout(r, FRIENDBOT_FUND_INTERVAL_MS));
    }
    if (!funded) {
      throw new RelayerError(
        `${fn}: friendbot did not fund throwaway account ${publicKey}`,
      );
    }

    // Poll until the account exists on the RPC.
    let source: Account;
    for (let i = 0; i < FRIENDBOT_FUND_ATTEMPTS; i++) {
      try {
        source = await server.getAccount(publicKey);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, FRIENDBOT_FUND_INTERVAL_MS));
      }
    }
    if (!source!) {
      throw new RelayerError(
        `${fn}: throwaway account ${publicKey} not found after funding`,
      );
    }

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
      throw new RelayerError(
        `${fn} fallback simulation failed: ${(e as Error).message}`,
      );
    }
    prepared.sign(keypair);

    const sent = await server.sendTransaction(prepared);
    if (sent.status === 'ERROR') {
      throw new RelayerError(
        `${fn} fallback send rejected: ${sent.errorResult?.toString() ?? 'unknown'}`,
      );
    }
    for (let i = 0; i < MAX_POLL_ATTEMPTS; i++) {
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      const res = await server.getTransaction(sent.hash);
      if (res.status === 'SUCCESS') {
        log?.(`[THROWAWAY-FEE-PAYER-FALLBACK] ${fn}: tx ${sent.hash}`);
        return { txHash: sent.hash };
      }
      if (res.status === 'FAILED') {
        throw new RelayerError(
          `${fn} fallback tx failed: ${res.resultXdr?.toString() ?? ''}`,
        );
      }
    }
    throw new RelayerError(
      `${fn} fallback not included after ${MAX_POLL_ATTEMPTS}s (tx ${sent.hash})`,
    );
  };
}

/** Server surface needed by createSubmit (matches NodeRuntime['server']). */
type ServerLike = Pick<
  rpc.Server,
  | 'getAccount'
  | 'simulateTransaction'
  | 'prepareTransaction'
  | 'sendTransaction'
  | 'getTransaction'
>;

/**
 * Compose the two submitters: Channels first, fallback if Channels is not
 * configured or rejects the request. `secrets` is used to scrub any error
 * messages before they are logged.
 */
export function createSubmit(
  config: Config,
  server: ServerLike,
  networkPassphrase: string,
  secrets: string[],
  log?: (msg: string) => void,
): SubmitFn {
  const primary = createRelayerSubmit(
    config,
    server,
    networkPassphrase,
    log,
  );
  const fallback = createFallbackSubmit(
    server,
    networkPassphrase,
    config.FRIENDBOT_URL,
    config.THROWAWAY_FEE_PAYER_FALLBACK,
    log,
  );

  return async (contractId, fn, args) => {
    let primaryError: string | undefined;
    if (primary) {
      try {
        return await primary(contractId, fn, args);
      } catch (e) {
        primaryError = (e as Error).message;
        log?.(
          `Channels relayer ${fn} failed, trying fallback: ${redact(primaryError, secrets)}`,
        );
      }
    }
    if (fallback) {
      return await fallback(contractId, fn, args);
    }
    throw new RelayerError(
      primaryError ??
        `no relayer path available for ${fn}: set OZ_RELAYER_API_KEY or enable testnet fallback`,
    );
  };
}
