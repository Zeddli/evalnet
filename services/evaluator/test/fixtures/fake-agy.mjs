#!/usr/bin/env node
// Stand-in for the Antigravity CLI in tests. Reads one stream-json user
// message from stdin and answers with a result event. AGY_FAKE_MODE picks
// failure modes; AGY_FAKE_RECORD writes argv + stdin for assertions.
import { writeFileSync } from 'node:fs';

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  if (process.env.AGY_FAKE_RECORD) {
    writeFileSync(
      process.env.AGY_FAKE_RECORD,
      JSON.stringify({ argv: process.argv.slice(2), stdin: input, env: Object.keys(process.env) }),
    );
  }
  const mode = process.env.AGY_FAKE_MODE ?? 'ok';
  const init = JSON.stringify({ event: 'init', init: { model: 'fake' } });
  if (mode === 'error') {
    console.log(init);
    console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', response: '', error: 'quota' } }));
    return;
  }
  if (mode === 'exit') {
    process.stderr.write('boom');
    process.exit(3);
  }
  if (mode === 'hang') {
    setTimeout(() => {}, 60_000);
    return;
  }
  const msg = JSON.parse(input.trim());
  console.log(init);
  console.log('not json diagnostics');
  console.log(
    JSON.stringify({
      event: 'result',
      result: { status: 'SUCCESS', response: `{"echo_len":${msg.message.content.length}}` },
    }),
  );
});
