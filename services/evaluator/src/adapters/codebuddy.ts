import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdapterError, type ModelAdapter, type PromptParts } from './types.js';
import { OpenRouterAdapter } from './openrouter.js';
import { AntigravityAdapter, DEFAULT_ANTIGRAVITY_MODEL } from './antigravity.js';

/**
 * Model adapter that runs judge prompts through the CodeBuddy CLI (free tier,
 * no API keys). One CLI process per completion:
 *
 *   codebuddy -p --model <id> --tools '' --strict-mcp-config \
 *     --mcp-config '{"mcpServers":{}}' --setting-sources '' \
 *     --no-session-persistence --max-turns 1 --output-format json \
 *     --system-prompt '<system>'          (user prompt via stdin)
 *
 * The lockdown flags disable every agentic capability of the CLI: no tools,
 * no MCP servers, no settings files, no session persistence, one turn. The
 * model text is the `result` field of the LAST stdout event with
 * `type: "result"`. Verified against codebuddy 2.191.3 (free tier,
 * deepseek-v4.1-flash): `codebuddy -p` reads the user prompt from stdin when
 * no prompt argument is given, and `--system-prompt` composes with stdin.
 */

/** Hard cap on the user prompt fed to the CLI (UTF-8 bytes). */
const MAX_PROMPT_BYTES = 100_000;
/** stdout cap; more than this means a runaway child, not a judge verdict. */
const STDOUT_CAP_BYTES = 4 * 1024 * 1024;
/** Time between SIGTERM and SIGKILL when a call exceeds its timeout. */
const KILL_GRACE_MS = 2_000;
const MCP_LOCKDOWN = '{"mcpServers":{}}';

/**
 * Allowlisted environment for the CLI child. The node process holds signing
 * keys and ballot secrets (RELAYER_*, OZ_*, sk); the judge child never needs
 * them, so it only gets what the CLI needs to run and find its login.
 */
const ENV_ALLOW = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];
export function childEnv(src: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(src)) {
    if (v !== undefined && (ENV_ALLOW.includes(k) || k.startsWith('CODEBUDDY_') || k.startsWith('AGY_'))) out[k] = v;
  }
  return out;
}

export const DEFAULT_CODEBUDDY_MODEL = 'deepseek-v4.1-flash';

const FAMILY_BY_PREFIX: readonly (readonly [string, string])[] = [
  ['deepseek-', 'deepseek'],
  ['kimi-', 'moonshot'],
  ['glm-', 'zhipu'],
  ['minimax-', 'minimax'],
  ['hy', 'hunyuan'],
  ['gpt-', 'openai'],
  ['gemini-', 'google'],
  ['grok-', 'xai'],
];

/** Infer the IF-5 model family from a CodeBuddy model id. */
export function familyFromModel(model: string): string {
  for (const [prefix, family] of FAMILY_BY_PREFIX) {
    if (model.startsWith(prefix)) return family;
  }
  return 'codebuddy';
}

export interface CodeBuddyAdapterOptions {
  model: string;
  /** Override the family inferred from the model id. */
  family?: string;
  /** Path to the CLI binary. Default "codebuddy" on PATH. */
  bin?: string;
  /** Kill the child after this long. Default 120000 ms. */
  timeoutMs?: number;
  /** Scratch cwd for the child. Default: one mkdtemp dir per adapter. */
  workdir?: string;
}

export class CodeBuddyAdapter implements ModelAdapter {
  readonly family: string;
  readonly id: string;
  private readonly bin: string;
  private readonly timeoutMs: number;
  private readonly workdir?: string;
  private cwdOnce?: Promise<string>;

  constructor(opts: CodeBuddyAdapterOptions) {
    if (!opts.model) throw new AdapterError('CodeBuddyAdapter requires a model id');
    this.id = opts.model;
    this.family = opts.family ?? familyFromModel(opts.model);
    this.bin = opts.bin ?? 'codebuddy';
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.workdir = opts.workdir;
  }

  async complete({ system, user }: PromptParts): Promise<string> {
    if (Buffer.byteLength(user, 'utf8') >= MAX_PROMPT_BYTES) {
      throw new AdapterError(`user prompt exceeds the ${MAX_PROMPT_BYTES}-byte limit`);
    }
    const stdout = await this.runCli(system, user);
    return parseCliOutput(stdout);
  }

  /**
   * The child runs in a dedicated empty directory, never the repo: the
   * deliverable is hostile and must not influence any project settings the
   * CLI might pick up from cwd.
   */
  private cwd(): Promise<string> {
    this.cwdOnce ??= this.workdir
      ? Promise.resolve(this.workdir)
      : mkdtemp(join(tmpdir(), 'evalnet-codebuddy-'));
    return this.cwdOnce;
  }

  /**
   * The exact lockdown argv. spawn() with an args ARRAY and no shell option:
   * the prompt never touches a shell, so no quoting or injection is possible.
   * The user prompt goes to stdin (see class doc), the system prompt is one
   * argv element behind --system-prompt.
   */
  private cliArgs(system: string): string[] {
    return [
      '-p',
      '--model', this.id,
      '--tools', '',
      '--strict-mcp-config',
      '--mcp-config', MCP_LOCKDOWN,
      '--setting-sources', '',
      '--no-session-persistence',
      '--max-turns', '1',
      '--output-format', 'json',
      '--system-prompt', system,
    ];
  }

  private async runCli(system: string, user: string): Promise<string> {
    const cwd = await this.cwd();
    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      const child = spawn(this.bin, this.cliArgs(system), {
        cwd,
        env: childEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS).unref();
      }, this.timeoutMs);

      const fail = (e: AdapterError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill('SIGKILL');
        reject(e);
      };

      let stdout = '';
      let stderr = '';
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (chunk: string) => {
        stdout += chunk;
        if (Buffer.byteLength(stdout, 'utf8') > STDOUT_CAP_BYTES) {
          fail(new AdapterError('codebuddy stdout exceeded the 4 MiB cap'));
        }
      });
      child.stderr!.setEncoding('utf8');
      child.stderr!.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', (e) => fail(new AdapterError(`failed to run ${this.bin}: ${e.message}`)));
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (timedOut) {
          reject(new AdapterError(`codebuddy timed out after ${this.timeoutMs}ms`));
        } else if (code !== 0) {
          // Short diagnostic only; the prompt travels via stdin and is never
          // echoed into error messages.
          reject(new AdapterError(`codebuddy exited with code ${code}: ${stderr.slice(0, 200)}`));
        } else {
          resolve(stdout);
        }
      });

      child.stdin!.end(user);
    });
  }
}

/** Shape of the result event in the CLI's --output-format json stream. */
interface ResultEvent {
  type?: unknown;
  is_error?: unknown;
  result?: unknown;
}

/** Extract the model text from the CLI's event array (fail closed). */
function parseCliOutput(stdout: string): string {
  let events: unknown;
  try {
    events = JSON.parse(stdout) as unknown;
  } catch {
    throw new AdapterError('codebuddy output is not JSON');
  }
  if (!Array.isArray(events)) {
    throw new AdapterError('codebuddy output is not an event array');
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i] as ResultEvent | null;
    if (typeof ev !== 'object' || ev === null || ev.type !== 'result') continue;
    if (ev.is_error === true) {
      throw new AdapterError('codebuddy result reported is_error');
    }
    if (typeof ev.result !== 'string') {
      throw new AdapterError('codebuddy result element has no result text');
    }
    return ev.result;
  }
  throw new AdapterError('codebuddy output has no result element');
}

export type ModelBackend = 'codebuddy' | 'antigravity' | 'openrouter' | 'api';

/**
 * Build the evaluator's model adapter from the environment.
 * - EVALNET_MODEL_BACKEND=codebuddy (default): CodeBuddy CLI, no API keys.
 *   EVALNET_MODEL picks the model (default deepseek-v4.1-flash).
 * - EVALNET_MODEL_BACKEND=antigravity: Antigravity CLI (Gemini plan), sandboxed;
 *   EVALNET_MODEL default gemini-helium-low.
 * - EVALNET_MODEL_BACKEND=openrouter: OpenRouter with OPENROUTER_API_KEY;
 *   EVALNET_MODEL is required (it fixes the node's model family).
 * - EVALNET_MODEL_BACKEND=api: returns null; callers fall back to the keyed
 *   API adapters for operators with keys.
 */
export function createAdapterFromEnv(
  opts: { backend?: string; model?: string } = {},
): ModelAdapter | null {
  const backend = opts.backend ?? process.env.EVALNET_MODEL_BACKEND ?? 'codebuddy';
  if (backend === 'antigravity') {
    return new AntigravityAdapter({
      model: opts.model ?? process.env.EVALNET_MODEL ?? DEFAULT_ANTIGRAVITY_MODEL,
    });
  }
  if (backend === 'openrouter') {
    const id = opts.model ?? process.env.EVALNET_MODEL;
    if (!id) throw new AdapterError('the openrouter backend requires EVALNET_MODEL');
    return new OpenRouterAdapter({ model: id });
  }
  const model = opts.model ?? process.env.EVALNET_MODEL ?? DEFAULT_CODEBUDDY_MODEL;
  if (backend === 'codebuddy') return new CodeBuddyAdapter({ model });
  if (backend === 'api') return null;
  throw new AdapterError(`unknown model backend: ${backend}`);
}
