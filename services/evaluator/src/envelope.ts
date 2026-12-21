/**
 * IF-4 encrypted payload envelope (docs/interfaces.md §IF-4).
 *
 * Content = UTF-8 JSON {"brief": <IF-5 brief>, "deliverable": {"mime",
 * "bytes_b64"}}, sealed with secretbox(content_key, content_nonce). The
 * 32-byte content_key is wrapped per committee member with nacl.box from a
 * fresh ephemeral X25519 key to the member's registry x25519_pk.
 *
 * This module is the single implementation of the scheme: the gateway (T5)
 * seals with sealEnvelope, evaluator nodes open with openEnvelope. It also
 * owns the two payload hashes: spec_hash = sha256(JCS(brief)) and
 * deliverable_hash = sha256(raw deliverable bytes).
 */
import { createHash, randomBytes } from 'node:crypto';
import canonicalize from 'canonicalize';
import nacl from 'tweetnacl';
import { z } from 'zod';
import { briefSchema } from './judge/schema.js';
import { bytesToHex, hexToBytes, type Hex } from './node/bytes.js';

export const ALG = 'x25519-xsalsa20poly1305';
export const CONTENT_KEY_BYTES = 32;
export const NONCE_BYTES = 24;

const hex = (n: number) => z.string().regex(new RegExp(`^0x[0-9a-fA-F]{${2 * n}}$`));
const hexVar = z.string().regex(/^0x([0-9a-fA-F]{2})+$/);

export const wrappedKeySchema = z
  .object({
    epk: hex(32),
    nonce: hex(NONCE_BYTES),
    box: hexVar,
  })
  .strict();

export const envelopeSchema = z
  .object({
    v: z.literal(1),
    alg: z.literal(ALG),
    ciphertext_cid: z.string().min(1),
    content_nonce: hex(NONCE_BYTES),
    content_key_wrapped: z.record(z.string(), wrappedKeySchema),
    spec_hash: hex(32),
    deliverable_hash: hex(32),
  })
  .strict();

export const envelopeContentSchema = z
  .object({
    brief: briefSchema,
    deliverable: z
      .object({
        mime: z.string().min(1),
        bytes_b64: z.string().min(1),
      })
      .strict(),
  })
  .strict();

export type WrappedKey = z.infer<typeof wrappedKeySchema>;
export type Envelope = z.infer<typeof envelopeSchema>;
export type EnvelopeContent = z.infer<typeof envelopeContentSchema>;

// --- hashes (IF-4) ---

export function sha256Hex(data: Uint8Array): Hex {
  return '0x' + createHash('sha256').update(data).digest('hex');
}

/** RFC 8785 canonical JSON, then sha256. Throws on non-JSON values. */
export function jcsHash(value: unknown): Hex {
  const json = canonicalize(value);
  if (typeof json !== 'string') {
    throw new Error('jcsHash: value is not JSON-serializable');
  }
  return sha256Hex(new Uint8Array(Buffer.from(json, 'utf8')));
}

export function specHashOf(brief: unknown): Hex {
  return jcsHash(brief);
}

export function deliverableHashOf(bytes: Uint8Array): Hex {
  return sha256Hex(bytes);
}

// --- seal / open ---

export interface SealedContent {
  ciphertext: Uint8Array;
  contentKey: Uint8Array;
  contentNonce: Uint8Array;
  spec_hash: Hex;
  deliverable_hash: Hex;
}

/**
 * Seal the outer content JSON with a fresh secretbox key and nonce.
 * JSON.stringify preserves the gateway's existing plaintext byte layout;
 * JCS is used only for spec_hash.
 */
export function sealContent(content: EnvelopeContent): SealedContent {
  const contentKey = randomBytes(CONTENT_KEY_BYTES);
  const contentNonce = randomBytes(NONCE_BYTES);
  const contentBytes = new Uint8Array(Buffer.from(JSON.stringify(content), 'utf8'));
  return {
    ciphertext: nacl.secretbox(contentBytes, contentNonce, contentKey),
    contentKey,
    contentNonce,
    spec_hash: specHashOf(content.brief),
    deliverable_hash: deliverableHashOf(
      new Uint8Array(Buffer.from(content.deliverable.bytes_b64, 'base64')),
    ),
  };
}

/** Wrap a content key for one member using a fresh ephemeral X25519 key. */
export function wrapKey(contentKey: Uint8Array, memberPkHex: Hex): WrappedKey {
  const epk = nacl.box.keyPair();
  const nonce = randomBytes(NONCE_BYTES);
  const boxed = nacl.box(contentKey, nonce, hexToBytes(memberPkHex), epk.secretKey);
  if (boxed === null) {
    throw new Error('wrapKey: box failed');
  }
  return {
    epk: bytesToHex(epk.publicKey),
    nonce: bytesToHex(nonce),
    box: bytesToHex(boxed),
  };
}

/** Assemble an IF-4 envelope from sealed content and per-member wraps. */
export function buildEnvelope(
  sealed: Pick<SealedContent, 'contentNonce' | 'spec_hash' | 'deliverable_hash'>,
  ciphertextCid: string,
  contentKeyWrapped: Record<string, WrappedKey> = {},
): Envelope {
  return {
    v: 1,
    alg: ALG,
    ciphertext_cid: ciphertextCid,
    content_nonce: bytesToHex(sealed.contentNonce),
    content_key_wrapped: { ...contentKeyWrapped },
    spec_hash: sealed.spec_hash,
    deliverable_hash: sealed.deliverable_hash,
  };
}

/**
 * Seal content and wrap its key for the given committee members. The caller
 * pins the ciphertext, fills ciphertext_cid, and validates the final envelope.
 * This remains a thin composition for evaluator-node callers.
 */
export function sealEnvelope(
  content: EnvelopeContent,
  memberPks: Record<string, Hex>,
): { envelope: Envelope; ciphertext: Uint8Array } {
  const sealed = sealContent(content);
  const wrapped = Object.fromEntries(
    Object.entries(memberPks).map(([addr, pkHex]) => [addr, wrapKey(sealed.contentKey, pkHex)]),
  );
  return { envelope: buildEnvelope(sealed, '', wrapped), ciphertext: sealed.ciphertext };
}

/**
 * Open the content key wrapped for `memberAddress` with this node's X25519
 * secret key, then decrypt the ciphertext fetched from IPFS with the
 * envelope's content_nonce. Throws on any failure (missing wrap, wrong key,
 * tampered box, bad content JSON/schema).
 *
 * @param ciphertext the secretbox payload downloaded from
 *   `{IPFS_GATEWAY_URL}/ipfs/{ciphertext_cid}`.
 */
export function openEnvelope(
  envelope: Envelope,
  ciphertext: Uint8Array,
  memberAddress: string,
  x25519SkHex: Hex,
): EnvelopeContent {
  const wrap = envelope.content_key_wrapped[memberAddress];
  if (!wrap) {
    throw new Error(`openEnvelope: no wrapped key for member ${memberAddress}`);
  }
  const contentKey = nacl.box.open(
    hexToBytes(wrap.box),
    hexToBytes(wrap.nonce),
    hexToBytes(wrap.epk),
    hexToBytes(x25519SkHex),
  );
  if (contentKey === null) {
    throw new Error('openEnvelope: content key unwrap failed (wrong key or tampered)');
  }
  const contentBytes = nacl.secretbox.open(
    ciphertext,
    hexToBytes(envelope.content_nonce),
    contentKey,
  );
  if (contentBytes === null) {
    throw new Error('openEnvelope: content decryption failed (wrong nonce or tampered)');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(contentBytes).toString('utf8'));
  } catch (e) {
    throw new Error(`openEnvelope: content is not JSON: ${(e as Error).message}`, { cause: e });
  }
  const result = envelopeContentSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`openEnvelope: content schema mismatch: ${result.error.message.slice(0, 200)}`);
  }
  return result.data;
}
