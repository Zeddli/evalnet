import canonicalize from 'canonicalize';
import { utf8ToBytes } from '@noble/hashes/utils.js';

/**
 * The attestation with the `sig` key removed — this is the signed body (IF-1).
 * Accepts either a full attestation or an already sig-less body.
 */
export function signedBody(att: object): Record<string, unknown> {
  const { sig: _sig, ...body } = att as Record<string, unknown>;
  return body;
}

/**
 * Canonical signed body bytes: RFC 8785 (JCS) JSON of the attestation
 * with the `sig` key removed — keys sorted by UTF-16 code units, no
 * whitespace, UTF-8, integers only.
 */
export function canonicalBody(att: object): Uint8Array {
  const json = canonicalize(signedBody(att));
  if (json === undefined) {
    throw new Error('attestation body is not JCS-serializable');
  }
  return utf8ToBytes(json);
}
