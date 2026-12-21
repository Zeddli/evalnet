/**
 * IF-4 envelope tests: seal/open round trip, hash helpers, tampering.
 */
import { describe, expect, it } from 'vitest';
import { box } from 'tweetnacl';
import {
  envelopeSchema,
  envelopeContentSchema,
  openEnvelope,
  sealEnvelope,
  sha256Hex,
  specHashOf,
  deliverableHashOf,
  type Envelope,
} from '../src/envelope.js';
import { bytesToHex } from '../src/node/bytes.js';
import type { Brief } from '../src/judge/schema.js';

export const testBrief: Brief = {
  v: 1,
  title: 'Competitor analysis',
  criteria: [
    {
      id: 'c1',
      text: 'Returns valid JSON',
      must: true,
      check: 'mech',
      mech_spec: { kind: 'json_schema', schema: { type: 'object' } },
    },
  ],
  format: { mime: ['application/json'], max_bytes: 1024 },
  deadline: 4102444800,
};

const content = {
  brief: testBrief,
  deliverable: { mime: 'application/json', bytes_b64: Buffer.from('{"answer":42}').toString('base64') },
};

const memberKeys = (n: number) =>
  Array.from({ length: n }, () => {
    const kp = box.keyPair();
    return { pk: bytesToHex(kp.publicKey), sk: bytesToHex(kp.secretKey) };
  });

/** Seal + complete the CID, as the gateway does before pinning. */
function sealedFor(keys: { pk: string }[]): { envelope: Envelope; ciphertext: Uint8Array } {
  const { envelope, ciphertext } = sealEnvelope(
    content,
    Object.fromEntries(keys.map((k, i) => [`GADDR${i}`, k.pk])),
  );
  envelope.ciphertext_cid = 'bafytestcid';
  envelopeSchema.parse(envelope);
  return { envelope, ciphertext };
}

describe('IF-4 seal/open round trip', () => {
  it('opens for every member with the right key', async () => {
    const keys = memberKeys(3);
    const { envelope, ciphertext } = sealedFor(keys);
    for (let i = 0; i < keys.length; i++) {
      const opened = openEnvelope(envelope, ciphertext, `GADDR${i}`, keys[i]!.sk);
      expect(opened.brief).toEqual(testBrief);
      expect(opened.deliverable.mime).toBe('application/json');
      expect(Buffer.from(opened.deliverable.bytes_b64, 'base64').toString()).toBe('{"answer":42}');
    }
  });

  it('rejects a member with no wrapped key or a wrong key', () => {
    const keys = memberKeys(1);
    const { envelope, ciphertext } = sealedFor(keys);
    expect(() => openEnvelope(envelope, ciphertext, 'GADDR-unknown', keys[0]!.sk)).toThrow(
      /no wrapped key/,
    );
    const wrong = memberKeys(1)[0]!;
    expect(() => openEnvelope(envelope, ciphertext, 'GADDR0', wrong.sk)).toThrow(/unwrap failed/);
  });

  it('detects tampered ciphertext and tampered wrapped key', () => {
    const keys = memberKeys(1);
    const { envelope, ciphertext } = sealedFor(keys);
    const flipped = new Uint8Array(ciphertext);
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    expect(() => openEnvelope(envelope, flipped, 'GADDR0', keys[0]!.sk)).toThrow(/decryption failed/);

    const tamperedWrap: Envelope = {
      ...envelope,
      content_key_wrapped: {
        GADDR0: {
          ...envelope.content_key_wrapped.GADDR0!,
          box: envelope.content_key_wrapped.GADDR0!.box.slice(0, -2) + '00',
        },
      },
    };
    expect(() => openEnvelope(tamperedWrap, ciphertext, 'GADDR0', keys[0]!.sk)).toThrow(/unwrap failed/);
  });

  it('rejects structurally invalid envelopes', () => {
    expect(envelopeSchema.safeParse({ v: 2 }).success).toBe(false);
    const { envelope } = sealedFor(memberKeys(1));
    const badNonce = { ...envelope, content_nonce: '0x' + 'aa'.repeat(23) };
    expect(envelopeSchema.safeParse(badNonce).success).toBe(false);
    expect(envelopeContentSchema.safeParse({ brief: {}, deliverable: { mime: 'x', bytes_b64: 'a' } }).success).toBe(false);
  });
});

describe('IF-4 hashes', () => {
  it('spec_hash is sha256 over JCS(brief) and deliverable_hash over raw bytes', () => {
    const { envelope } = sealedFor(memberKeys(1));
    expect(envelope.spec_hash).toBe(specHashOf(testBrief));
    const bytes = new Uint8Array(Buffer.from(content.deliverable.bytes_b64, 'base64'));
    expect(envelope.deliverable_hash).toBe(deliverableHashOf(bytes));

    // JCS canonicalization: key order in the JSON must not matter.
    const reordered = {
      criteria: testBrief.criteria,
      deadline: testBrief.deadline,
      format: testBrief.format,
      title: testBrief.title,
      v: testBrief.v,
    };
    expect(specHashOf(reordered)).toBe(specHashOf(testBrief));
  });

  it('sha256Hex is the standard digest', () => {
    expect(sha256Hex(new Uint8Array(Buffer.from('abc')))).toBe(
      '0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('randomBytes sanity for seal', () => {
  it('produces distinct content keys per seal', () => {
    const a = sealEnvelope(content, {});
    const b = sealEnvelope(content, {});
    expect(a.envelope.content_nonce).not.toBe(b.envelope.content_nonce);
  });
});
