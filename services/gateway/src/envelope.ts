import { createHash, randomBytes } from 'node:crypto';
import canonicalize from 'canonicalize';
import { utf8ToBytes } from './bytes.js';
import nacl from 'tweetnacl';
import type { Brief } from '@evalnet/evaluator';

/**
 * IF-4 encrypted payload envelope helpers (docs/interfaces.md §IF-4).
 *
 * Content = UTF-8 JSON {"brief": <IF-5 brief>, "deliverable": {mime, bytes_b64}},
 * sealed with tweetnacl secretbox(content_key, content_nonce).
 * TODO(T5-H2/T4-H2): services/evaluator needs the same seal/unseal logic —
 * move this module into a shared package and dedupe, keeping byte-for-byte
 * compatibility with already-pinned envelopes.
 */

export interface Envelope {
  v: 1;
  alg: 'x25519-xsalsa20poly1305';
  ciphertext_cid: string;
  /** 0x + 48 hex chars (24-byte secretbox nonce). */
  content_nonce: string;
  /** Per-member wrapped content keys; empty until T5-H2 re-encryption. */
  content_key_wrapped: Record<
    string,
    { epk: string; nonce: string; box: string }
  >;
  /** 0x + 64 hex chars, sha256(JCS(brief)). */
  spec_hash: string;
  /** 0x + 64 hex chars, sha256(raw deliverable bytes). */
  deliverable_hash: string;
}

export interface SealResult {
  envelope: Envelope;
  /** 32-byte content key, hex without 0x. Stored locally only (H2 wraps it per member). */
  contentKeyHex: string;
  /** Raw secretbox ciphertext (what got pinned to IPFS as ciphertext_cid). */
  ciphertext: Uint8Array;
}

export function sha256Hex(bytes: Uint8Array): string {
  return '0x' + createHash('sha256').update(bytes).digest('hex');
}

/** RFC 8785 JCS bytes of a JSON value (same canonicalize lib as @evalnet/attestation). */
export function jcsBytes(value: object): Uint8Array {
  const json = canonicalize(value);
  if (json === undefined) throw new Error('value is not JCS-serializable');
  return utf8ToBytes(json);
}

/** IF-4/IF-2 spec_hash = sha256(JCS(brief)). */
export function specHash(brief: object): string {
  return sha256Hex(jcsBytes(brief));
}

/** IF-4/IF-2 deliverable_hash = sha256(raw deliverable bytes). */
export function deliverableHash(rawBytes: Uint8Array): string {
  return sha256Hex(rawBytes);
}

/**
 * Seal the plaintext content and produce the IF-4 envelope skeleton.
 * `ciphertext_cid` is filled in by the caller after pinning.
 */
export function sealContent(
  brief: Brief,
  deliverable: { mime: string; bytes_b64: string },
  specHashHex: string,
  deliverableHashHex: string,
): SealResult {
  // Keep plaintext bytes identical to services/evaluator/src/envelope.ts on
  // main: JSON.stringify (not JCS) for the outer content object. JCS is used
  // only for spec_hash. Property order here is part of the pinned bytes.
  const content = utf8ToBytes(JSON.stringify({ brief, deliverable }));
  const contentKey = randomBytes(nacl.secretbox.keyLength);
  const nonce = randomBytes(nacl.secretbox.nonceLength);
  const ciphertext = nacl.secretbox(content, nonce, contentKey);
  return {
    contentKeyHex: Buffer.from(contentKey).toString('hex'),
    ciphertext,
    envelope: {
      v: 1,
      alg: 'x25519-xsalsa20poly1305',
      ciphertext_cid: '',
      content_nonce: '0x' + Buffer.from(nonce).toString('hex'),
      content_key_wrapped: {},
      spec_hash: specHashHex,
      deliverable_hash: deliverableHashHex,
    },
  };
}
