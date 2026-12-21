/**
 * Keystore tests: perms, atomic writes, redaction, vote commitments.
 */
import { chmod, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { box } from 'tweetnacl';
import { describe, expect, it } from 'vitest';
import { poseidon, toFieldBytes, FIELD_MODULUS } from '@evalnet/zk';
import { Keystore, keystoreSecrets, redact, KeystoreError } from '../src/node/keystore.js';
import { hexToBytes } from '../src/node/bytes.js';

const tmpDir = () => mkdtemp(join(tmpdir(), 'evalnet-ks-'));
const validOperator = 'GCA7IUL5HJO7SULKDMZF2UQOSQKXT6QBMUAX2ETL23A7FZL4NLV5MJUB';
const other = 'GAA7IUL5HJO7SULKDMZF2UQOSQKXT6QBMUAX2ETL23A7FZL4NLV5AAQXG';

/** IF-3 field-element hex from a bigint. */
const frHex = (v: bigint) => '0x' + v.toString(16).padStart(64, '0');

describe('keystore creation', () => {
  it('creates the file with mode 0600 and a valid identity', async () => {
    const path = join(await tmpDir(), 'ks.json');
    const ks = await Keystore.loadOrCreate(path);

    const st = await stat(path);
    expect(st.mode & 0o777).toBe(0o600);

    const sk = BigInt(ks.snapshot().sk);
    expect(sk).toBeLessThan(FIELD_MODULUS);
    // IF-3: id_commit = Poseidon(sk)
    expect(ks.idCommit).toBe(toFieldBytes(await poseidon([sk])));
  });

  it('generates an X25519 keypair usable by tweetnacl', async () => {
    const ks = await Keystore.loadOrCreate(join(await tmpDir(), 'ks.json'));
    const epk = box.keyPair();
    const nonce = new Uint8Array(24);
    const msg = new Uint8Array([1, 2, 3]);
    const boxed = box(msg, nonce, hexToBytes(ks.x25519Pk), epk.secretKey);
    const opened = box.open(boxed!, nonce, epk.publicKey, ks.x25519SkBytes);
    expect(opened).toEqual(msg);
  });
});

describe('keystore permissions', () => {
  it('refuses to load a group/other-readable keystore', async () => {
    const path = join(await tmpDir(), 'ks.json');
    await Keystore.loadOrCreate(path);
    await chmod(path, 0o644);
    await expect(Keystore.loadOrCreate(path)).rejects.toThrow(KeystoreError);
    await chmod(path, 0o664);
    await expect(Keystore.loadOrCreate(path)).rejects.toThrow(KeystoreError);
    await chmod(path, 0o600);
    await expect(Keystore.loadOrCreate(path)).resolves.toBeInstanceOf(Keystore);
  });

  it('refuses to load a corrupted keystore', async () => {
    const path = join(await tmpDir(), 'ks.json');
    await Keystore.loadOrCreate(path);
    const text = await readFile(path, 'utf8');
    await writeFile(path, text.replace('"sk"', '"secret"'));
    await expect(Keystore.loadOrCreate(path)).rejects.toThrow(KeystoreError);
  });
});

describe('keystore atomic write', () => {
  it('leaves no temp files behind and round-trips on reload', async () => {
    const dir = await tmpDir();
    const path = join(dir, 'ks.json');
    const ks = await Keystore.loadOrCreate(path);
    await ks.upsertSelected(1n, [validOperator], '0x' + 'ab'.repeat(32), validOperator);
    ks.markBonded(1n);
    await ks.save();
    await ks.setVote(1n, 0);
    await ks.save();

    const files = await readdir(dir);
    expect(files.filter((f) => f.includes('.tmp-'))).toEqual([]);

    const reloaded = await Keystore.loadOrCreate(path);
    const rec = reloaded.getCase(1n);
    expect(rec?.status).toBe('judged');
    expect(rec?.vote).toBe(0);
    // vote_commit survives the reload and recomputes consistently (IF-3).
    const expected = frHex(await poseidon([0n, BigInt(rec!.salt!), BigInt(rec!.nullifier)]));
    expect(rec!.vote_commit).toBe(expected);
  });

  it('is idempotent for the same selected event and handles replacement', async () => {
    const ks = await Keystore.loadOrCreate(join(await tmpDir(), 'ks.json'));
    const root = '0x' + 'cd'.repeat(32);

    const first = await ks.upsertSelected(7n, [validOperator, other], root, validOperator);
    expect(first.created).toBe(true);
    const again = await ks.upsertSelected(7n, [validOperator, other], root, validOperator);
    expect(again.created).toBe(false);
    expect(again.replaced).toBe(false);
    expect(again.record).toBe(first.record); // same object, nothing reset

    // Replacement draw: same case, new committee without us.
    const replaced = await ks.upsertSelected(7n, [other], '0x' + 'ef'.repeat(32), validOperator);
    expect(replaced.replaced).toBe(true);
    expect(replaced.record.status).toBe('replaced_out');
    expect(replaced.record.committee_root).toBe('0x' + 'ef'.repeat(32));

    // A replacement that re-adds us resets to "selected" (bond needed
    // again). The nullifier derives from (sk, case_id), so it is stable.
    const back = await ks.upsertSelected(
      7n,
      [other, validOperator],
      '0x' + '11'.repeat(32),
      validOperator,
    );
    expect(back.record.status).toBe('selected');
    expect(back.record.nullifier).toBe(replaced.record.nullifier);
  });

  it('marks bonded then judged, and setVote computes vote_commit', async () => {
    const ks = await Keystore.loadOrCreate(join(await tmpDir(), 'ks.json'));
    await ks.upsertSelected(42n, [validOperator], '0x' + '22'.repeat(32), validOperator);
    await expect(ks.setVote(42n, 1)).rejects.toThrow(/cannot judge from status selected/);
    ks.markBonded(42n);
    expect(() => ks.markBonded(42n)).toThrow(/cannot mark bonded/);
    const rec = await ks.setVote(42n, 1);
    expect(rec.status).toBe('judged');
    expect(rec.vote).toBe(1);
    const expected = frHex(await poseidon([1n, BigInt(rec.salt!), BigInt(rec.nullifier)]));
    expect(rec.vote_commit).toBe(expected);
  });
});

describe('redact', () => {
  it('scrubs every secret occurrence', () => {
    const msg = 'error near sk=deadbeef01 salt=1234567890abcdef and x25519 sk=ffeeddccbbaa9988';
    const out = redact(msg, ['deadbeef01', '1234567890abcdef', 'ffeeddccbbaa9988']);
    expect(out).not.toContain('deadbeef01');
    expect(out).not.toContain('1234567890abcdef');
    expect(out).not.toContain('ffeeddccbbaa9988');
    expect(out).toContain('[redacted]');
  });

  it('keystoreSecrets covers sk, x25519 sk and per-case secrets', async () => {
    const ks = await Keystore.loadOrCreate(join(await tmpDir(), 'ks.json'));
    await ks.upsertSelected(9n, [validOperator], '0x' + '33'.repeat(32), validOperator);
    ks.markBonded(9n);
    await ks.setVote(9n, 0);
    const snap = ks.snapshot();
    const secrets = keystoreSecrets(snap);
    expect(secrets).toContain(snap.sk);
    expect(secrets).toContain(snap.x25519.sk);
    const json = JSON.stringify(snap);
    const scrubbed = redact(json, secrets);
    expect(scrubbed).not.toBe(json);
    for (const s of secrets) {
      expect(scrubbed).not.toContain(s);
    }
  });
});
