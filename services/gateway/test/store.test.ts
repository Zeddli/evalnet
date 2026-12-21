import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonStore, type CaseRecord, type RevealJob } from '../src/store.js';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'evalnet-gw-store-'));
}

const caseRec: CaseRecord = {
  case_id: '42',
  job_id: 'job-1',
  tier: 'medium',
  spec_hash: '0x' + 'a'.repeat(64),
  deliverable_hash: '0x' + 'b'.repeat(64),
  ciphertext_cid: 'bafy-test',
  envelope_cid: 'bafy-env',
  content_key_hex: 'cc'.repeat(32),
  content_nonce_hex: 'dd'.repeat(24),
  gateway_salt_hex: 'ee'.repeat(32),
  buyer_salt_hex: 'ff'.repeat(32),
  opened_ledger: 12345,
  tx_hash: 'ab'.repeat(32),
  created_at: 1766300000,
};

describe('JsonStore', () => {
  it('persists atomically: 0600 mode, no leftover tmp file, survives reopen', () => {
    const dir = tempDir();
    try {
      const store = new JsonStore(dir);
      store.putCase(caseRec);

      const file = join(dir, 'gateway-store.json');
      expect(existsSync(`${file}.tmp`)).toBe(false);
      expect(store.fileMode()).toBe(0o600);

      // Fresh instance reads the same data.
      const reopened = new JsonStore(dir);
      expect(reopened.getCase('42')).toEqual(caseRec);
      expect(reopened.getCase('43')).toBeUndefined();

      // Secrets (content key, salts) are inside the file, local only.
      const raw = readFileSync(file, 'utf8');
      expect(raw).toContain('cc'.repeat(32));
      expect(raw).toContain('"buyer_salt_hex"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reveals are listed pending and updated in place', () => {
    const dir = tempDir();
    try {
      const store = new JsonStore(dir);
      const job: RevealJob = {
        case_id: '7',
        gateway_salt_hex: '11'.repeat(32),
        not_before_ledger: 100,
        attempts: 0,
        pending_buyer: false,
        pending_gateway: true,
        status: 'pending',
      };
      store.putReveal(job);
      expect(store.listPendingReveals()).toHaveLength(1);

      job.pending_gateway = false;
      job.status = 'done';
      store.putReveal(job);
      expect(store.listPendingReveals()).toHaveLength(0);

      const reopened = new JsonStore(dir);
      expect(reopened.getReveal('7')?.status).toBe('done');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects an unknown store version instead of guessing', () => {
    const dir = tempDir();
    try {
      const file = join(dir, 'gateway-store.json');
      const store = new JsonStore(dir);
      store.putCase(caseRec);
      const broken = JSON.parse(readFileSync(file, 'utf8')) as { version: number };
      broken.version = 9;
      // Deliberately non-atomic write: this is the corruption case to detect.
      writeFileSync(file, JSON.stringify(broken), { mode: 0o600 });
      expect(() => new JsonStore(dir)).toThrow(/unknown store version/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
