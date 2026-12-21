import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { AdapterError, type ModelAdapter, type PromptParts } from './types.js';

/**
 * One recorded model response. `system` and `user` are stored for readability;
 * the replay key is sha256(system + "\n\x00\n" + user), matching how live
 * calls are keyed. `source: "handwritten"` marks responses authored without
 * API access; `source: "codebuddy:<model>"` marks responses recorded live
 * through the CodeBuddy CLI.
 */
export interface Recording {
  prompt_sha256?: string;
  system: string;
  user: string;
  response: string;
  source: 'recorded' | 'handwritten' | `codebuddy:${string}`;
  note?: string;
}

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * Replay key for a {system, user} prompt pair. The "\n\x00\n" separator cannot
 * appear in either part, so the concatenation is unambiguous.
 */
export function replayKey(system: string, user: string): string {
  return sha256(`${system}\n\x00\n${user}`);
}

/** Adapter for offline tests: replays recorded responses keyed by replayKey(system, user). */
export class ReplayAdapter implements ModelAdapter {
  readonly family: string;
  readonly id: string;
  private readonly byPromptHash = new Map<string, string>();

  constructor(recordings: Recording[], opts: { family?: string; id?: string } = {}) {
    for (const r of recordings) {
      const hash = r.prompt_sha256 ?? replayKey(r.system, r.user);
      if (r.prompt_sha256 !== undefined && r.prompt_sha256 !== replayKey(r.system, r.user)) {
        throw new AdapterError(`corrupt recording: prompt_sha256 does not match prompt (${r.prompt_sha256})`);
      }
      if (!this.byPromptHash.has(hash)) this.byPromptHash.set(hash, r.response);
    }
    this.family = opts.family ?? 'replay';
    this.id = opts.id ?? 'replay';
  }

  /** Load every *.json recording file in a directory (each holds a Recording[]). */
  static async loadDir(dir: string, opts: { family?: string; id?: string } = {}): Promise<ReplayAdapter> {
    const recordings: Recording[] = [];
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.json')).sort()) {
      const raw = await readFile(join(dir, file), 'utf8');
      recordings.push(...(JSON.parse(raw) as Recording[]));
    }
    return new ReplayAdapter(recordings, opts);
  }

  async complete({ system, user }: PromptParts): Promise<string> {
    const response = this.byPromptHash.get(replayKey(system, user));
    if (response === undefined) {
      throw new AdapterError(`no recording for prompt ${replayKey(system, user)}`);
    }
    return response;
  }
}
