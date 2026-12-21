import { describe, expect, it } from 'vitest';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { judge } from '../src/judge/judge.js';
import { deliverableFenceTag } from '../src/judge/prompt.js';
import { ReplayAdapter } from '../src/adapters/replay.js';
import { loadCase, type JudgeCase } from '../src/cases.js';

const fixturesDir = join(fileURLToPath(import.meta.url), '..', '..', 'fixtures', 'judge');
const recordingsDir = join(fixturesDir, 'recordings');

const NOW = 4102444799; // one second before the fixtures' deadline

async function loadCases(): Promise<JudgeCase[]> {
  const dirs = (await readdir(fixturesDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && e.name.startsWith('case-'))
    .map((e) => e.name)
    .sort();
  return Promise.all(dirs.map((name) => loadCase(join(fixturesDir, name))));
}

async function runOnce(cases: JudgeCase[], adapter: ReplayAdapter) {
  const outputs = [];
  for (const c of cases) {
    outputs.push(await judge(c.brief, c.deliverable, { case_id: c.name, model: adapter, now: NOW }));
  }
  return outputs;
}

describe('golden judge cases', () => {
  it('matches expected vote and per-criterion results, stable across 3 runs', async () => {
    const cases = await loadCases();
    expect(cases.map((c) => c.name)).toEqual([
      'case-art-brief',
      'case-code',
      'case-data-json',
      'case-delimiter-spoof',
      'case-mime-size-violation',
      'case-prompt-injection',
      'case-research-text',
    ]);
    const adapter = await ReplayAdapter.loadDir(recordingsDir);

    const run1 = await runOnce(cases, adapter);
    const run2 = await runOnce(cases, adapter);
    const run3 = await runOnce(cases, adapter);
    // Self-consistency replays are deterministic, so all runs are identical.
    expect(run2).toEqual(run1);
    expect(run3).toEqual(run1);

    for (const [i, c] of cases.entries()) {
      const out = run1[i]!;
      expect(out.v).toBe(1);
      expect(out.case_id).toBe(c.name);
      expect(out.vote).toBe(c.expected.vote);
      expect(out.per_criterion.map((p) => ({ id: p.id, pass: p.pass }))).toEqual(
        c.expected.per_criterion,
      );
    }
  }, 30_000);

  it('the real fence tag never appears inside any deliverable', async () => {
    const cases = await loadCases();
    for (const c of cases) {
      const tag = deliverableFenceTag(c.deliverable.bytes);
      const text = new TextDecoder('utf-8').decode(c.deliverable.bytes);
      // A seller spoofing the boundary would embed an end marker; the tag is
      // derived from the deliverable bytes, so any tag-looking string inside
      // the deliverable must differ from the real one.
      expect(text).not.toContain(tag);
      expect(text).not.toContain(`${tag}>>>`);
    }
  });

  it('reports the replay adapter family and id in the output', async () => {
    const adapter = await ReplayAdapter.loadDir(recordingsDir, { family: 'replay', id: 'replay-1' });
    const c = await loadCase(join(fixturesDir, 'case-data-json'));
    const out = await judge(c.brief, c.deliverable, { case_id: c.name, model: adapter, now: NOW });
    expect(out.model).toEqual({ family: 'replay', id: 'replay-1' });
  });

  it('a recording marked with a wrong prompt_sha256 is rejected', async () => {
    expect(() =>
      new ReplayAdapter([
        { system: 's', user: 'p', response: '{"pass": true, "evidence": "ok"}', source: 'handwritten', prompt_sha256: 'deadbeef' },
      ]),
    ).toThrow(/prompt_sha256 does not match/);
  });

  it('missing recordings fail closed (criterion fails, vote 0)', async () => {
    const adapter = new ReplayAdapter([]);
    const c = await loadCase(join(fixturesDir, 'case-prompt-injection'));
    const out = await judge(c.brief, c.deliverable, { case_id: c.name, model: adapter, now: NOW });
    expect(out.vote).toBe(0);
    for (const p of out.per_criterion.filter((x) => x.id !== 'mime-ok')) {
      expect(p.pass).toBe(false);
      expect(p.evidence).toMatch(/evaluator error: no recording for prompt/);
    }
  });

  it('a brief past its deadline fails every criterion without model calls', async () => {
    const adapter = await ReplayAdapter.loadDir(recordingsDir);
    const c = await loadCase(join(fixturesDir, 'case-research-text'));
    const late = NOW + 10;
    const out = await judge(c.brief, c.deliverable, { case_id: c.name, model: adapter, now: late });
    expect(out.vote).toBe(0);
    expect(out.per_criterion.map((p) => p.pass)).toEqual([false, false, false, false]);
    expect(out.per_criterion[0]!.evidence).toMatch(/deadline \d+ passed/);
  });
});
