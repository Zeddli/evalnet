#!/usr/bin/env node
/**
 * Fake `codebuddy` CLI for offline adapter tests.
 *
 * Records its argv, stdin and cwd as JSON to the file named by
 * CODEBUDDY_FAKE_RECORD, then emits a canned stdout event stream chosen by
 * CODEBUDDY_FAKE_MODE. The unit test deep-equals the recorded argv against
 * the exact expected args array: with a real args-array spawn every element
 * (including the empty-string `--tools ''` value and the unquoted JSON)
 * arrives intact, which cannot happen if a shell were involved.
 */
import { writeFileSync } from 'node:fs';

const recordPath = process.env.CODEBUDDY_FAKE_RECORD;
const stdin = await new Promise((resolve) => {
  let data = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => {
    data += c;
  });
  process.stdin.on('end', () => resolve(data));
});

if (recordPath) {
  writeFileSync(recordPath, JSON.stringify({ argv: process.argv.slice(2), stdin, cwd: process.cwd() }));
}

const VERDICT = '{"pass": true, "evidence": "ok"}';
const result = (text, isError = false) => ({
  type: 'result',
  subtype: isError ? 'error_during_execution' : 'success',
  is_error: isError,
  result: text,
  num_turns: 1,
});

switch (process.env.CODEBUDDY_FAKE_MODE ?? 'success') {
  case 'success':
    console.log(JSON.stringify([{ type: 'message', role: 'assistant' }, result(VERDICT)]));
    break;
  // The adapter must take the LAST element with type "result".
  case 'multi_result':
    console.log(JSON.stringify([result('FIRST'), { type: 'message' }, result('LAST')]));
    break;
  case 'is_error':
    console.log(JSON.stringify([result('model call failed', true)]));
    break;
  case 'no_result':
    console.log(JSON.stringify([{ type: 'message', role: 'assistant' }]));
    break;
  case 'garbage':
    process.stdout.write('<html>not json</html>\n');
    break;
  case 'flood':
    process.stdout.write('x'.repeat(5 * 1024 * 1024));
    break;
  case 'slow':
    await new Promise((r) => setTimeout(r, 30_000));
    console.log(JSON.stringify([result(VERDICT)]));
    break;
  case 'exit':
    process.stderr.write('simulated failure\n');
    process.exit(3);
    break;
  default:
    console.log(JSON.stringify([result(VERDICT)]));
}
