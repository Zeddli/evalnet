/**
 * Byte/hex helpers shared by the node runtime (IF-4 hex fields, IF-3 field
 * elements). All hex is lowercase "0x"-prefixed.
 */
import { randomBytes } from 'node:crypto';
import { FIELD_MODULUS } from '@evalnet/zk';

export type Hex = string; // "0x" + even-length lowercase hex

export function bytesToHex(b: Uint8Array): Hex {
  return '0x' + Buffer.from(b).toString('hex');
}

/** Accepts "0x"-prefixed or bare hex; throws on odd length or bad chars. */
export function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (h.length % 2 !== 0 || /[^0-9a-fA-F]/.test(h)) {
    throw new Error(`invalid hex string: ${hex.slice(0, 20)}...`);
  }
  return new Uint8Array(Buffer.from(h, 'hex'));
}

/**
 * Random BN254 field element: 32 random bytes with the top 3 bits cleared,
 * the same `fr(x)` rule IF-2 uses for seed salts. The mask keeps the value
 * < r by construction (r's top byte is 0x30); the canonical assert is a
 * belt-and-braces guard, never a rejection loop.
 */
export function randomFr(): bigint {
  const buf = randomBytes(32);
  buf[0] = (buf[0] ?? 0) & 0x1f;
  const v = BigInt('0x' + buf.toString('hex'));
  if (v >= FIELD_MODULUS) {
    throw new Error('randomFr: non-canonical value (unreachable)');
  }
  return v;
}
