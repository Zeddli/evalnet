import {
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { CCTP_FORWARDER } from './cctp.js';

/**
 * Soroban side of the gateway (IF-2): `open_case` and `reveal_seed` on CaseManager.
 *
 * Fee model: the buyer pays the evaluation fee in USDC via x402; the gateway
 * then submits `open_case` itself, paying the XLM transaction fee AND the
 * `fee` (native XLM, base units per tier — see src/tiers.ts) from its own
 * balance. `caller.require_auth()` is satisfied because caller == tx source
 * account (SOURCE_ACCOUNT credential, signed by the tx signer).
 *
 * `reveal_seed` needs no auth by design (knowing the salt preimage IS the
 * auth, IF-2); the gateway account still pays the XLM tx fee.
 */

export interface OpenCaseArgs {
  /** Chain enum code: web2 = 4 (IF-0). */
  chain: number;
  /** job_ref.contract: the gateway origin, e.g. "https://gw.example". */
  jobRefContract: string;
  jobRefJobId: string;
  /** 32 raw bytes. */
  specHash: Uint8Array;
  /** 32 raw bytes. */
  deliverableHash: Uint8Array;
  /** IF-2 tier code 1..3. */
  tier: number;
  /** Fee in base units (XLM stroops on testnet), decimal string. */
  fee: string;
  /** 32 raw bytes. */
  buyerSeedCommit: Uint8Array;
  /** 32 raw bytes. */
  gatewaySeedCommit: Uint8Array;
}

export interface SubmitResult {
  /** Lowercase hex, no 0x (IF-0 Stellar convention). */
  txHash: string;
  /** Ledger in which the tx was included. */
  ledger: number;
  /** Contract function return value (u64 case_id for open_case), if any. */
  returnValue?: bigint;
}

/** Signed transaction identity persisted durably before sendTransaction. */
export interface TransactionSubmission {
  signed_tx_hash: string;
  /** Transaction TimeBounds maxTime, in Unix seconds. */
  max_time: number;
}

export type TransactionLookup =
  | { status: 'SUCCESS'; result: SubmitResult }
  | { status: 'FAILED' | 'NOT_FOUND' };

export type BeforeSend = (submission: TransactionSubmission) => void | Promise<void>;

/** Subset of StellarSubmitter the rest of the gateway depends on (mockable in tests). */
export interface CaseSubmitter {
  get address(): string;
  getLatestLedger(): Promise<number>;
  lookupTransaction(hash: string): Promise<TransactionLookup>;
  openCase(
    args: OpenCaseArgs,
    beforeSend?: BeforeSend,
  ): Promise<{ txHash: string; ledger: number; caseId?: string }>;
  revealSeed(
    caseId: string,
    party: number,
    salt: Uint8Array,
    beforeSend?: BeforeSend,
  ): Promise<SubmitResult>;
}

function bytes32(val: Uint8Array, name: string): xdr.ScVal {
  if (val.length !== 32) throw new Error(`${name} must be exactly 32 bytes`);
  return nativeToScVal(val, { type: 'bytes' });
}

function jobRefScVal(chain: number, contract: string, jobId: string): xdr.ScVal {
  // #[contracttype] struct with named fields encodes as a ScVal map with symbol keys.
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('chain'), val: xdr.ScVal.scvU32(chain) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('contract'), val: xdr.ScVal.scvString(contract) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('job_id'), val: xdr.ScVal.scvString(jobId) }),
  ]);
}

/** Extract the contract return value from a successful tx (soroban meta). */
function extractReturnValue(res: rpc.Api.GetSuccessfulTransactionResponse): bigint | undefined {
  try {
    const scval = res.returnValue;
    if (scval === undefined) return undefined;
    const native = scValToNative(scval);
    return typeof native === 'bigint' ? native : undefined;
  } catch {
    return undefined;
  }
}

export class StellarSubmitter implements CaseSubmitter {
  private readonly server: rpc.Server;
  private readonly keypair: Keypair;
  private readonly passphrase: string;
  private readonly contractId: string;
  /** Base tx fee in stroops; simulation tops the resource fee up. */
  private readonly baseFee = '1000000';
  /** Settles when the latest queued transaction has finished. */
  private last: Promise<unknown> = Promise.resolve();

  constructor(opts: {
    rpcUrl: string;
    passphrase: string;
    caseManagerId: string;
    secret: string;
    /** Injectable RPC for tests; production constructs a server from rpcUrl. */
    server?: rpc.Server;
  }) {
    this.server =
      opts.server ?? new rpc.Server(opts.rpcUrl, { allowHttp: opts.rpcUrl.startsWith('http://'), timeout: 30_000 });
    this.keypair = Keypair.fromSecret(opts.secret);
    this.passphrase = opts.passphrase;
    this.contractId = opts.caseManagerId;
  }

  /** G… address of the gateway account. */
  get address(): string {
    return this.keypair.publicKey();
  }

  async getLatestLedger(): Promise<number> {
    const res = await this.server.getLatestLedger();
    return res.sequence;
  }

  /**
   * One transaction at a time: they all use this account's sequence number, so
   * two built together would share one and the network would drop the second.
   */
  private submit(ops: xdr.Operation[], beforeSend?: BeforeSend): Promise<SubmitResult> {
    const result = this.last.then(() => this.submitNow(ops, beforeSend));
    this.last = result.catch(() => {});
    return result;
  }

  /** Build, simulate, assemble, sign, persist identity, then send and poll. */
  private async submitNow(ops: xdr.Operation[], beforeSend?: BeforeSend): Promise<SubmitResult> {
    const source = await this.server.getAccount(this.address);
    const maxTime = Math.floor(Date.now() / 1000) + 60;
    const builder = new TransactionBuilder(source, {
      fee: this.baseFee,
      networkPassphrase: this.passphrase,
    }).setTimebounds(0, maxTime);
    for (const op of ops) builder.addOperation(op);
    const tx = builder.build();

    const prepared = await this.server.prepareTransaction(tx);
    prepared.sign(this.keypair);
    const hash = Buffer.from(prepared.hash()).toString('hex');
    // The caller's atomic store write MUST finish before the RPC send. If the
    // response is lost, this hash is the only safe way to recover the result.
    await beforeSend?.({ signed_tx_hash: hash, max_time: maxTime });
    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === 'ERROR') {
      throw new Error(`tx rejected by RPC: ${sent.hash}`);
    }
    return this.poll(sent.hash);
  }

  /** One-shot status lookup used by durable retry loops before any rebuild. */
  async lookupTransaction(hash: string): Promise<TransactionLookup> {
    const res = await this.server.getTransaction(hash);
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return {
        status: 'SUCCESS',
        result: { txHash: hash, ledger: res.ledger ?? 0, returnValue: extractReturnValue(res) },
      };
    }
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) return { status: 'FAILED' };
    return { status: 'NOT_FOUND' };
  }

  private async poll(hash: string, timeoutMs = 120000): Promise<SubmitResult> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const res = await this.server.getTransaction(hash);
      if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return { txHash: hash, ledger: res.ledger ?? 0, returnValue: extractReturnValue(res) };
      }
      if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error(`tx ${hash} failed on-chain`);
      }
      if (Date.now() > deadline) {
        throw new Error(`tx ${hash} not confirmed within ${timeoutMs} ms`);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  /** IF-2 `open_case` signed by the gateway (caller = gateway). */
  async openCase(
    args: OpenCaseArgs,
    beforeSend?: BeforeSend,
  ): Promise<{ txHash: string; ledger: number; caseId?: string }> {
    const contract = new Contract(this.contractId);
    const res = await this.submit([
      contract.call(
        'open_case',
        new Address(this.address).toScVal(), // caller = gateway = tx source
        jobRefScVal(args.chain, args.jobRefContract, args.jobRefJobId),
        bytes32(args.specHash, 'specHash'),
        bytes32(args.deliverableHash, 'deliverableHash'),
        nativeToScVal(args.tier, { type: 'u32' }),
        nativeToScVal(args.fee, { type: 'i128' }),
        bytes32(args.buyerSeedCommit, 'buyerSeedCommit'),
        bytes32(args.gatewaySeedCommit, 'gatewaySeedCommit'),
      ),
    ], beforeSend);
    return {
      txHash: res.txHash,
      ledger: res.ledger,
      caseId: res.returnValue !== undefined ? res.returnValue.toString() : undefined,
    };
  }

  /** Mints an attested CCTP transfer to Stellar and passes it to its recipient. */
  async mintAndForward(message: string, attestation: string, beforeSend?: BeforeSend): Promise<SubmitResult> {
    const bytes = (h: string) => nativeToScVal(Buffer.from(h.slice(2), 'hex'), { type: 'bytes' });
    return this.invoke(CCTP_FORWARDER, 'mint_and_forward', [bytes(message), bytes(attestation)], beforeSend);
  }

  /** Any other contract call, signed by the gateway. */
  invoke(contractId: string, fn: string, args: xdr.ScVal[], beforeSend?: BeforeSend): Promise<SubmitResult> {
    return this.submit([new Contract(contractId).call(fn, ...args)], beforeSend);
  }

  /** IF-2 `reveal_seed` (party: 1 = buyer, 2 = gateway); no auth entry needed. */
  async revealSeed(
    caseId: string,
    party: number,
    salt: Uint8Array,
    beforeSend?: BeforeSend,
  ): Promise<SubmitResult> {
    const contract = new Contract(this.contractId);
    return this.submit([
      contract.call(
        'reveal_seed',
        nativeToScVal(BigInt(caseId), { type: 'u64' }),
        nativeToScVal(party, { type: 'u32' }),
        bytes32(salt, 'salt'),
      ),
    ], beforeSend);
  }
}
