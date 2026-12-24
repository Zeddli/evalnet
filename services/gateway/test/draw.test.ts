import { describe, expect, it } from 'vitest';
import { drawCommittee } from '../scripts/draw-lib.js';

const judge = (address: string, family: string, stake = 100n) => ({ address, family, stake });

describe('drawCommittee', () => {
  it('is fixed by the seed, and takes nobody twice', async () => {
    const pool = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => judge(x, x));
    const first = await drawCommittee(7n, pool, 4, 1);
    expect(await drawCommittee(7n, pool, 4, 1)).toEqual(first);
    expect(new Set(first.map((j) => j.address)).size).toBe(4);
    const orders = new Set<string>();
    for (let s = 1n; s < 12n; s++) orders.add((await drawCommittee(s, pool, 4, 1)).map((j) => j.address).join());
    expect(orders.size).toBeGreaterThan(5);
  });

  it('keeps to the family limit and fails when it cannot be met', async () => {
    const pool = [judge('a', 'x', 10_000n), judge('b', 'x'), judge('c', 'y'), judge('d', 'z')];
    expect((await drawCommittee(3n, pool, 3, 1)).map((j) => j.family).sort()).toEqual(['x', 'y', 'z']);
    await expect(drawCommittee(3n, pool, 4, 1)).rejects.toThrow('not enough');
  });
});
