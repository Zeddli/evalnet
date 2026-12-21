import { describe, expect, it } from 'vitest';
import canonicalize from 'canonicalize';
import { createHash } from 'node:crypto';
import nacl from 'tweetnacl';
import {
  deliverableHash,
  jcsBytes,
  sealContent,
  sha256Hex,
  specHash,
} from '../src/envelope.js';

const brief = {
  v: 1 as const,
  title: 'unit brief',
  criteria: [{ id: 'c1', text: 'Valid JSON', must: true, check: 'llm' as const }],
  format: { mime: ['application/json'], max_bytes: 1024 },
  deadline: 1766400000,
};

describe('IF-4 hashing', () => {
  it('spec_hash = sha256(JCS(brief)) matches an independent JCS computation', () => {
    const manual = sha256Hex(new TextEncoder().encode(canonicalize(brief) as string));
    expect(specHash(brief)).toBe(manual);
    // Key order in the input object must not matter (JCS sorts keys).
    const reordered = {
      deadline: brief.deadline,
      format: brief.format,
      criteria: brief.criteria,
      title: brief.title,
      v: brief.v,
    };
    expect(specHash(reordered)).toBe(specHash(brief));
  });

  it('deliverable_hash = sha256(raw bytes), independent of base64 wrapping', () => {
    const raw = new Uint8Array([1, 2, 3, 250, 251]);
    const manual = '0x' + createHash('sha256').update(raw).digest('hex');
    expect(deliverableHash(raw)).toBe(manual);
  });

  it('jcsBytes rejects NaN-style non-JCS values', () => {
    expect(() => jcsBytes({ x: NaN })).toThrow();
  });
});

describe('IF-4 sealContent', () => {
  it('seals with a 24-byte nonce, empty content_key_wrapped, and round-trips', () => {
    const deliverable = { mime: 'application/json', bytes_b64: Buffer.from('hi').toString('base64') };
    const s = specHash(brief);
    const d = deliverableHash(new Uint8Array([1]));
    const sealed = sealContent(brief, deliverable, s, d);

    expect(sealed.contentKeyHex).toMatch(/^[0-9a-f]{64}$/);
    expect(sealed.envelope.content_nonce).toMatch(/^0x[0-9a-f]{48}$/);
    expect(sealed.envelope.content_key_wrapped).toEqual({});
    expect(sealed.envelope.spec_hash).toBe(s);
    expect(sealed.envelope.deliverable_hash).toBe(d);
    expect(sealed.envelope.alg).toBe('x25519-xsalsa20poly1305');
    expect(sealed.envelope.ciphertext_cid).toBe('');

    // The ciphertext decrypts back to the exact content JSON.
    const opened = nacl.secretbox.open(
      sealed.ciphertext,
      Buffer.from(sealed.envelope.content_nonce.slice(2), 'hex'),
      Buffer.from(sealed.contentKeyHex, 'hex'),
    );
    expect(opened).not.toBeNull();
    // Byte-compatible with evaluator sealEnvelope on main: the encrypted
    // content uses JSON.stringify, while only spec_hash uses JCS.
    expect(Buffer.from(opened!).equals(Buffer.from(JSON.stringify({ brief, deliverable }), 'utf8'))).toBe(true);
    const content = JSON.parse(new TextDecoder().decode(opened!)) as {
      brief: unknown;
      deliverable: unknown;
    };
    expect(content.brief).toEqual(brief);
    expect(content.deliverable).toEqual(deliverable);
  });

  it('produces different ciphertexts for the same content (fresh key/nonce)', () => {
    const a = sealContent(brief, { mime: 'text/plain', bytes_b64: 'aGk=' }, specHash(brief), deliverableHash(new Uint8Array([1])));
    const b = sealContent(brief, { mime: 'text/plain', bytes_b64: 'aGk=' }, specHash(brief), deliverableHash(new Uint8Array([1])));
    expect(Buffer.from(a.ciphertext).equals(Buffer.from(b.ciphertext))).toBe(false);
    expect(a.contentKeyHex).not.toBe(b.contentKeyHex);
  });
});
