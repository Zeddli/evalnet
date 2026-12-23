/**
 * The Solana lane: jobs in our escrow program (adapters/solana), whose sellers
 * may be paid on any of the three chains. The program checks the verdict's
 * ed25519 signature; the gateway only sends the transactions.
 */
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  AccountRole,
  type AccountMeta,
  type AccountSignerMeta,
  addCodecSizePrefix,
  type Address,
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createTransactionMessage,
  fixCodecSize,
  generateKeyPairSigner,
  getAddressCodec,
  getAddressEncoder,
  getArrayCodec,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getBooleanCodec,
  getBytesCodec,
  getDiscriminatedUnionCodec,
  getI64Codec,
  getNullableCodec,
  getProgramDerivedAddress,
  getSignatureFromTransaction,
  getStructCodec,
  getU16Codec,
  getU32Codec,
  getU64Codec,
  getU8Codec,
  getUtf8Codec,
  type Instruction,
  type KeyPairSigner,
  pipe,
  type Signature,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from '@solana/kit';
import { type Attestation, ed25519Digest, Outcome, Tier } from '@evalnet/attestation';
import { bytesToHex, hexToBytes } from '@evalnet/evaluator';
import { type Destination, PAYOUT_DOMAINS, usdcAccountOf, USDC_SOLANA } from './cctp.js';
import { checkExpiry, type JobLane, JobRefused } from './lanes.js';

const TOKEN = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const SYSTEM = address('11111111111111111111111111111111');
const ED25519 = address('Ed25519SigVerify111111111111111111111111111');
const COMPUTE_BUDGET = address('ComputeBudget111111111111111111111111111111');
const INSTRUCTIONS = address('Sysvar1nstructions1111111111111111111111111');
/** Circle's CCTP V2 programs, the same on devnet and mainnet. */
const MESSAGE_TRANSMITTER = address('CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC');
const TOKEN_MESSENGER = address('CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe');
const COMPUTE_UNITS = 400_000;
const CONFIRM_TIMEOUT_MS = 60_000;
const POLL_MS = 1_000;

const bytes32 = fixCodecSize(getBytesCodec(), 32);
const blob = addCodecSizePrefix(getBytesCodec(), getU32Codec());
/** `Payout` of the program. */
const payoutCodec = getDiscriminatedUnionCodec([
  ['Solana', getStructCodec([['wallet', getAddressCodec()]])],
  [
    'Cctp',
    getStructCodec([
      ['domain', getU32Codec()],
      ['mintRecipient', bytes32],
      ['destinationCaller', bytes32],
      ['maxFee', getU64Codec()],
      ['hookData', blob],
    ]),
  ],
]);
/** `Job` of the program, after the account's 8-byte discriminator. */
export const jobCodec = getStructCodec([
  ['discriminator', fixCodecSize(getBytesCodec(), 8)],
  ['id', getU64Codec()],
  ['client', getAddressCodec()],
  ['provider', getAddressCodec()],
  ['evaluator', getAddressCodec()],
  ['mint', getAddressCodec()],
  ['amount', getU64Codec()],
  ['expiresAt', getI64Codec()],
  ['specHash', bytes32],
  ['tier', getU8Codec()],
  ['status', getU8Codec()],
  ['bump', getU8Codec()],
  ['deliverableHash', getNullableCodec(bytes32)],
  ['payout', payoutCodec],
]);
const newJobCodec = getStructCodec([
  ['id', getU64Codec()],
  ['provider', getAddressCodec()],
  ['evaluator', getAddressCodec()],
  ['amount', getU64Codec()],
  ['expiresAt', getI64Codec()],
  ['specHash', bytes32],
  ['tier', getU8Codec()],
  ['payout', payoutCodec],
]);
const verdictCodec = getStructCodec([
  ['caseId', getU64Codec()],
  ['outcome', getU8Codec()],
  ['approve', getU16Codec()],
  ['reject', getU16Codec()],
  ['abstain', getU16Codec()],
  ['issuedAt', getU64Codec()],
  ['caseManager', addCodecSizePrefix(getUtf8Codec(), getU32Codec())],
  ['ledger', getU32Codec()],
  ['stellarTx', bytes32],
]);
/** `Status` of the program. */
const SUBMITTED = 1;
const PASSED = 2;

const discriminator = (name: string): Uint8Array =>
  createHash('sha256').update(name.includes(':') ? name : `global:${name}`).digest().subarray(0, 8);
const JOB_ACCOUNT = discriminator('account:Job');

type Meta = AccountMeta | AccountSignerMeta;
const read = (a: Address): Meta => ({ address: a, role: AccountRole.READONLY });
const write = (a: Address): Meta => ({ address: a, role: AccountRole.WRITABLE });
const signs = (signer: KeyPairSigner, role: AccountRole.READONLY_SIGNER | AccountRole.WRITABLE_SIGNER): Meta => ({
  address: signer.address,
  role,
  signer,
});
const pays = (signer: KeyPairSigner) => signs(signer, AccountRole.WRITABLE_SIGNER);

const raw = (a: Address): Uint8Array => new Uint8Array(getAddressEncoder().encode(a));
const pda = async (programAddress: Address, ...seeds: (string | Uint8Array)[]): Promise<Address> =>
  (await getProgramDerivedAddress({ programAddress, seeds }))[0];

/** Sends transactions for one key and waits until they are confirmed. */
export async function solanaSender(rpcUrl: string, seed: Uint8Array) {
  const rpc = createSolanaRpc(rpcUrl);
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);

  const statusOf = async (signature: string) =>
    (await rpc.getSignatureStatuses([signature as Signature], { searchTransactionHistory: true }).send()).value[0];
  async function send(instructions: Instruction[], onSent?: (tx: string) => void): Promise<string> {
    const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
    const units = new Uint8Array([2, ...getU32Codec().encode(COMPUTE_UNITS)]);
    const tx = await signTransactionMessageWithSigners(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(signer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
        (m) => appendTransactionMessageInstructions([{ programAddress: COMPUTE_BUDGET, data: units }, ...instructions], m),
      ),
    );
    const signature = getSignatureFromTransaction(tx);
    onSent?.(signature);
    const wire = getBase64EncodedWireTransaction(tx);
    const submit = () => rpc.sendTransaction(wire, { encoding: 'base64', preflightCommitment: 'confirmed' }).send();
    await submit().catch((e: unknown) => {
      // The program's own words are in the logs of the simulation.
      const logs = (e as { context?: { logs?: string[] } }).context?.logs ?? [];
      const said = logs.find((l) => l.includes('Error Message')) ?? logs.at(-1);
      throw said === undefined ? e : new Error(`Solana refused the transaction: ${said}`);
    });
    for (const end = Date.now() + CONFIRM_TIMEOUT_MS; Date.now() < end; await sleep(POLL_MS)) {
      const status = await statusOf(signature);
      if (status?.err) throw new Error(`Solana transaction ${signature} failed`);
      if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') return signature;
    }
    throw new Error(`Solana transaction ${signature} was not confirmed in time`);
  }
  return { rpc, signer, send, statusOf };
}
export type SolanaSender = Awaited<ReturnType<typeof solanaSender>>;

export const jobAddress = (program: Address, id: bigint): Promise<Address> =>
  pda(program, 'job', new Uint8Array(getU64Codec().encode(id)));
const vaultOf = (program: Address, job: Address): Promise<Address> => pda(program, 'vault', raw(job));

export async function readJob(rpc: SolanaSender['rpc'], program: Address, id: bigint) {
  const { value } = await rpc
    .getAccountInfo(await jobAddress(program, id), { encoding: 'base64', commitment: 'confirmed' })
    .send();
  if (value === null || value.owner !== program) return undefined;
  const data = getBase64Encoder().encode(value.data[0]);
  const job = jobCodec.decode(data);
  return Buffer.from(job.discriminator).equals(JOB_ACCOUNT) ? job : undefined;
}
type SolanaJob = NonNullable<Awaited<ReturnType<typeof readJob>>>;

/** Makes the wallet's USDC account, unless it exists. */
export async function openUsdcAccount(payer: KeyPairSigner, wallet: Address): Promise<Instruction> {
  return {
    programAddress: ATA,
    accounts: [
      pays(payer),
      write(address(await usdcAccountOf(wallet))),
      read(wallet),
      read(USDC_SOLANA),
      read(SYSTEM),
      read(TOKEN),
    ],
    data: new Uint8Array([1]),
  };
}

export async function createJobInstruction(
  program: Address,
  client: KeyPairSigner,
  o: {
    id: bigint;
    provider: Address;
    evaluator: Address;
    amount: bigint;
    expiresAt: bigint;
    specHash: string;
    tier: number;
    payout: { account: string } | Destination;
  },
): Promise<Instruction> {
  const job = await jobAddress(program, o.id);
  const p = o.payout;
  const payout =
    'account' in p
      ? ({ __kind: 'Solana', wallet: address(p.account) } as const)
      : ({
          __kind: 'Cctp',
          domain: p.domain,
          mintRecipient: hexToBytes(p.mintRecipient),
          destinationCaller: hexToBytes(p.destinationCaller),
          maxFee: p.maxFee,
          hookData: hexToBytes(p.hookData),
        } as const);
  return {
    programAddress: program,
    accounts: [
      pays(client),
      write(job),
      write(await vaultOf(program, job)),
      write(address(await usdcAccountOf(client.address))),
      read(USDC_SOLANA),
      read(TOKEN),
      read(SYSTEM),
    ],
    data: new Uint8Array([
      ...discriminator('create_job'),
      ...newJobCodec.encode({ ...o, specHash: hexToBytes(o.specHash), payout }),
    ]),
  };
}

export async function submitInstruction(
  program: Address,
  provider: KeyPairSigner,
  id: bigint,
  deliverableHash: string,
): Promise<Instruction> {
  return {
    programAddress: program,
    accounts: [signs(provider, AccountRole.READONLY_SIGNER), write(await jobAddress(program, id))],
    data: new Uint8Array([...discriminator('submit'), ...hexToBytes(deliverableHash)]),
  };
}

/** One check of `signature` by the key, in the layout the program expects. */
function ed25519Check(key: Uint8Array, signature: Uint8Array, message: Uint8Array): Instruction {
  const u16 = getArrayCodec(getU16Codec(), { size: 7 });
  const here = 0xffff;
  const offsets = u16.encode([48, here, 16, here, 112, 32, here]);
  return { programAddress: ED25519, data: new Uint8Array([1, 0, ...offsets, ...key, ...signature, ...message]) };
}

/** The verdict's signature check, then `settle`. */
export async function settleInstructions(
  program: Address,
  payer: KeyPairSigner,
  job: SolanaJob,
  att: Attestation,
): Promise<Instruction[]> {
  const at = await jobAddress(program, job.id);
  const passed = att.outcome === 'PASS';
  const payee = !passed ? job.client : job.payout.__kind === 'Solana' ? job.payout.wallet : undefined;
  const { sig, ...body } = att;
  const settle: Instruction = {
    programAddress: program,
    accounts: [
      write(at),
      write(await vaultOf(program, at)),
      // The program's own address stands for "none".
      payee === undefined ? read(program) : write(address(await usdcAccountOf(payee))),
      write(job.client),
      read(TOKEN),
      read(INSTRUCTIONS),
    ],
    data: new Uint8Array([
      ...discriminator('settle'),
      ...verdictCodec.encode({
        caseId: BigInt(att.case_id),
        outcome: Outcome[att.outcome] - 1,
        ...att.counts,
        issuedAt: BigInt(att.issued_at),
        caseManager: att.stellar.contract,
        ledger: att.stellar.ledger,
        stellarTx: hexToBytes(`0x${att.stellar.tx_hash}`),
      }),
    ]),
  };
  return [
    ...(payee === undefined ? [] : [await openUsdcAccount(payer, payee)]),
    ed25519Check(hexToBytes(sig.ed25519_pk), hexToBytes(sig.ed25519), ed25519Digest(body)),
    settle,
  ];
}

export async function forwardInstruction(program: Address, payer: KeyPairSigner, job: SolanaJob): Promise<Instruction> {
  if (job.payout.__kind !== 'Cctp') throw new Error('this job pays on Solana');
  const at = await jobAddress(program, job.id);
  const vault = await vaultOf(program, at);
  const of = (...seeds: (string | Uint8Array)[]) => pda(TOKEN_MESSENGER, ...seeds);
  // CCTP keeps its message in a new account, whose rent stays with Circle's program for now.
  const message = await generateKeyPairSigner();
  return {
    programAddress: program,
    accounts: [
      pays(payer),
      write(at),
      write(vault),
      write(job.client),
      read(TOKEN_MESSENGER),
      read(TOKEN),
      // CCTP's deposit_for_burn_with_hook, after its owner and payer:
      read(await of('sender_authority')),
      write(vault),
      read(await of('denylist_account', raw(at))),
      write(await pda(MESSAGE_TRANSMITTER, 'message_transmitter')),
      read(await of('token_messenger')),
      read(await of('remote_token_messenger', String(job.payout.domain))),
      read(await of('token_minter')),
      write(await of('local_token', raw(USDC_SOLANA))),
      write(USDC_SOLANA),
      pays(message),
      read(MESSAGE_TRANSMITTER),
      read(TOKEN_MESSENGER),
      read(TOKEN),
      read(SYSTEM),
      read(await of('__event_authority')),
      read(TOKEN_MESSENGER),
    ],
    data: new Uint8Array([...discriminator('forward'), ...getBooleanCodec().encode(false)]),
  };
}

export async function createSolanaLane(opts: {
  rpcUrl: string;
  program: string;
  /** Pays the fees of settlements; it has no other rights. */
  settlerSk: string;
  /** Our ed25519 attestation key (0x hex), which a job must name as its evaluator. */
  evaluatorPk: string;
  sender?: SolanaSender;
  now?: () => number;
}): Promise<JobLane> {
  const program = address(opts.program);
  const { rpc, signer, send, statusOf } = opts.sender ?? (await solanaSender(opts.rpcUrl, hexToBytes(opts.settlerSk)));
  const evaluator = getAddressCodec().decode(hexToBytes(opts.evaluatorPk));
  const jobOf = async (id: string): Promise<SolanaJob> => {
    const job = await readJob(rpc, program, BigInt(id));
    if (job === undefined) throw new JobRefused('the job does not exist');
    return job;
  };

  return {
    async checkJob(req) {
      if (req.contract !== program) throw new JobRefused(`job_ref.contract must be ${program}`);
      const job = await jobOf(req.jobId);
      if (job.evaluator !== evaluator) throw new JobRefused(`the job's evaluator must be ${evaluator}`);
      if (job.mint !== USDC_SOLANA) throw new JobRefused(`the job must be paid in USDC, ${USDC_SOLANA}`);
      if (job.status !== SUBMITTED || job.deliverableHash === null) {
        throw new JobRefused('the job has no submission to evaluate');
      }
      if (bytesToHex(new Uint8Array(job.specHash)) !== req.specHash) {
        throw new JobRefused(`the job was created for another brief; this one is ${req.specHash}`);
      }
      if (bytesToHex(new Uint8Array(job.deliverableHash)) !== req.deliverableHash) {
        throw new JobRefused('the deliverable is not the one submitted on-chain');
      }
      if (job.tier !== Tier[req.tier]) throw new JobRefused('the job asks for another tier');
      const p = job.payout;
      if (p.__kind === 'Cctp' && (PAYOUT_DOMAINS[p.domain] ?? 'solana-devnet') === 'solana-devnet') {
        throw new JobRefused('the job pays its seller on a chain this gateway does not serve');
      }
      checkExpiry(Number(job.expiresAt), req.tier, (opts.now ?? Date.now)());
    },

    async settle(att) {
      const job = await jobOf(att.job_ref.job_id);
      if (job.status !== SUBMITTED) return null;
      return send(await settleInstructions(program, signer, job, att));
    },

    async payoutOf(att) {
      if (att.outcome !== 'PASS') return undefined;
      const { payout } = await jobOf(att.job_ref.job_id);
      const chain = payout.__kind === 'Cctp' ? PAYOUT_DOMAINS[payout.domain] : undefined;
      return chain && { account: att.job_ref.job_id, chain };
    },

    async forward(jobId, onSent) {
      const job = await jobOf(jobId);
      if (job.status === PASSED) return send([await forwardInstruction(program, signer, job)], onSent);
      // Anyone may call forward, and nothing can touch the job after it: it was the last transaction.
      const [last] = (
        await rpc.getSignaturesForAddress(await jobAddress(program, job.id), { commitment: 'confirmed', limit: 50 }).send()
      ).filter((s) => s.err === null);
      if (last === undefined) throw new Error(`job ${jobId} was forwarded, but its transaction was not found`);
      return last.signature;
    },

    async forwarded(tx, jobId) {
      const status = await statusOf(tx);
      if (status === null || status === undefined) {
        if ((await jobOf(jobId)).status !== PASSED) throw new Error(`transaction ${tx} is not visible yet`);
        return false;
      }
      return status.err === null;
    },
  };
}
