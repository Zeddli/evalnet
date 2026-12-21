import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { briefSchema, type Brief } from './judge/schema.js';
import type { Deliverable } from './judge/judge.js';

export interface JudgeCase {
  name: string;
  dir: string;
  brief: Brief;
  deliverable: Deliverable;
  expected: { vote: number; per_criterion: { id: string; pass: boolean }[] };
}

/** Load one golden case directory: brief.json, deliverable.*, expected.json. */
export async function loadCase(dir: string): Promise<JudgeCase> {
  const name = dir.split('/').pop() ?? dir;
  const brief = briefSchema.parse(JSON.parse(await readFile(join(dir, 'brief.json'), 'utf8')));
  const deliverableFile = (await readdir(dir)).find((f) => f.startsWith('deliverable.'));
  if (deliverableFile === undefined) {
    throw new Error(`case ${name}: no deliverable.* file`);
  }
  const bytes = await readFile(join(dir, deliverableFile));
  const expected = JSON.parse(await readFile(join(dir, 'expected.json'), 'utf8')) as JudgeCase['expected'];
  return {
    name,
    dir,
    brief,
    deliverable: { mime: mimeForFile(deliverableFile), bytes: new Uint8Array(bytes) },
    expected,
  };
}

const MIME_BY_EXT: Record<string, string> = {
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
};

function mimeForFile(file: string): string {
  const ext = file.slice(file.lastIndexOf('.'));
  const mime = MIME_BY_EXT[ext];
  if (mime === undefined) throw new Error(`no mime mapping for fixture file ${file}`);
  return mime;
}
