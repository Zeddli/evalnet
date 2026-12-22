/**
 * Content of Stellar-native cases (IF-6). A StellarEscrow job opens and pays
 * its case on-chain without the gateway, so one of the parties hands the brief
 * and the deliverable over here for the committee. Only content whose hashes
 * match the paid case is accepted, which makes the upload free and needs no
 * login: nobody can submit anything but the real thing.
 *
 * The committee is drawn once both salts are revealed, and its members get
 * their keys from what is stored at that moment. A party therefore uploads
 * first and reveals its salt after the answer.
 */
import { Chain, Phase } from '@evalnet/attestation';
import {
  buildEnvelope,
  bytesToHex,
  sealContent,
  type Envelope,
  type EnvelopeContent,
} from '@evalnet/evaluator';
import type { JsonStore } from './store.js';
import { tierName } from './tiers.js';
import type { ChainCase } from './verdicts.js';

/** The content cannot be accepted; the message is for the client. */
export class ContentRefused extends Error {}

export interface ContentDeps {
  store: JsonStore;
  caseManagerId: string;
  readCase: (caseId: string) => Promise<ChainCase>;
  getLatestLedger: () => Promise<number>;
  pinFile: (name: string, bytes: Uint8Array) => Promise<string>;
  pinJson: (name: string, value: object) => Promise<string>;
}

const uploading = new Set<string>();

export async function acceptContent(
  deps: ContentDeps,
  caseId: string,
  content: EnvelopeContent,
): Promise<void> {
  const sealed = sealContent(content);
  const matches = (c: { spec_hash: string; deliverable_hash: string }): boolean =>
    c.spec_hash === sealed.spec_hash && c.deliverable_hash === sealed.deliverable_hash;

  const known = deps.store.getCase(caseId);
  if (known !== undefined) {
    if (!matches(known)) throw new ContentRefused('the content does not match the case');
    return; // Keep the first copy: members may already hold keys to it.
  }

  const view = await deps.readCase(caseId);
  if (view.job_ref.chain !== Chain['stellar-testnet']) {
    throw new ContentRefused('only cases of Stellar escrow jobs take content here');
  }
  if (!matches({ spec_hash: bytesToHex(view.spec_hash), deliverable_hash: bytesToHex(view.deliverable_hash) })) {
    throw new ContentRefused('the content does not match the case');
  }
  if (view.phase !== Phase.Seeding) {
    throw new ContentRefused('too late: the committee has been drawn');
  }

  if (uploading.has(caseId)) throw new ContentRefused('this content is being uploaded already');
  uploading.add(caseId);
  try {
    const opened_ledger = await deps.getLatestLedger();
    const ciphertext_cid = await deps.pinFile('content.bin', sealed.ciphertext);
    const envelope: Envelope = buildEnvelope(sealed, ciphertext_cid);
    const envelope_cid = await deps.pinJson('envelope.json', envelope);
    deps.store.putCase({
      case_id: caseId,
      job_id: view.job_ref.job_id,
      tier: tierName(view.tier),
      spec_hash: sealed.spec_hash,
      deliverable_hash: sealed.deliverable_hash,
      ciphertext_cid,
      envelope_cid,
      envelope,
      content_key_hex: Buffer.from(sealed.contentKey).toString('hex'),
      content_nonce_hex: Buffer.from(sealed.contentNonce).toString('hex'),
      opened_ledger,
      created_at: Math.floor(Date.now() / 1000),
      contract: deps.caseManagerId,
    });
  } finally {
    uploading.delete(caseId);
  }
}
