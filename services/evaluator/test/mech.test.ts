import { describe, expect, it } from 'vitest';
import { runMechCheck, type DeliverableData } from '../src/judge/mech.js';
import type { MechSpec } from '../src/judge/schema.js';

const data = (mime: string, text: string): DeliverableData => ({
  mime,
  bytes: new TextEncoder().encode(text),
});

describe('mech: mime', () => {
  const spec: MechSpec = { kind: 'mime', mime: 'application/json' };
  it('passes on exact match', () => {
    expect(runMechCheck(spec, data('application/json', '{}'))).toEqual({
      pass: true,
      evidence: 'mime "application/json" matches required "application/json"',
    });
  });
  it('fails on a different mime', () => {
    const r = runMechCheck(spec, data('text/plain', '{}'));
    expect(r.pass).toBe(false);
    expect(r.evidence).toContain('does not match');
  });
});

describe('mech: max_bytes', () => {
  const spec: MechSpec = { kind: 'max_bytes', max_bytes: 5 };
  it('passes at exactly the limit', () => {
    expect(runMechCheck(spec, data('text/plain', '12345')).pass).toBe(true);
  });
  it('fails above the limit and reports both sizes', () => {
    const r = runMechCheck(spec, data('text/plain', '123456'));
    expect(r.pass).toBe(false);
    expect(r.evidence).toBe('6 bytes > max_bytes 5');
  });
});

describe('mech: json_schema', () => {
  const spec: MechSpec = {
    kind: 'json_schema',
    schema: { type: 'object', properties: { a: { type: 'integer' } }, required: ['a'], additionalProperties: false },
  };
  it('passes on a valid document', () => {
    expect(runMechCheck(spec, data('application/json', '{"a": 1}')).pass).toBe(true);
  });
  it('fails on a schema violation with the offending path', () => {
    const r = runMechCheck(spec, data('application/json', '{"a": "x"}'));
    expect(r.pass).toBe(false);
    expect(r.evidence).toContain('/a must be integer');
  });
  it('fails on non-JSON bytes', () => {
    const r = runMechCheck(spec, data('application/json', 'not json'));
    expect(r.pass).toBe(false);
    expect(r.evidence).toContain('not valid JSON');
  });
  it('fails closed on an invalid schema in the brief', () => {
    const bad: MechSpec = { kind: 'json_schema', schema: { type: 'not-a-type' } };
    const r = runMechCheck(bad, data('application/json', '{}'));
    expect(r.pass).toBe(false);
    expect(r.evidence).toContain('invalid json_schema in brief');
  });
});

describe('mech: regex', () => {
  it('passes on a match', () => {
    const spec: MechSpec = { kind: 'regex', pattern: '\\[[0-9]+\\]' };
    expect(runMechCheck(spec, data('text/plain', 'see [1]')).pass).toBe(true);
  });
  it('honors optional flags', () => {
    const spec: MechSpec = { kind: 'regex', pattern: '^abc$', flags: 'm' };
    expect(runMechCheck(spec, data('text/plain', 'x\nabc')).pass).toBe(true);
  });
  it('fails when nothing matches', () => {
    const spec: MechSpec = { kind: 'regex', pattern: 'zzz' };
    const r = runMechCheck(spec, data('text/plain', 'abc'));
    expect(r.pass).toBe(false);
    expect(r.evidence).toContain('zzz');
  });
  it('fails closed on an invalid pattern', () => {
    const spec: MechSpec = { kind: 'regex', pattern: '[' };
    const r = runMechCheck(spec, data('text/plain', 'abc'));
    expect(r.pass).toBe(false);
    expect(r.evidence).toContain('invalid regex');
  });
});

describe('mech: contains', () => {
  const spec: MechSpec = { kind: 'contains', needles: ['palette', 'cobalt'] };
  it('passes when all needles are present', () => {
    expect(runMechCheck(spec, data('text/plain', 'palette: cobalt blue')).pass).toBe(true);
  });
  it('lists the missing needles', () => {
    const r = runMechCheck(spec, data('text/plain', 'palette: teal'));
    expect(r.pass).toBe(false);
    expect(r.evidence).toContain('"cobalt"');
  });
});

describe('mech: test_cmd', () => {
  it('never executes and always fails with the MVP notice', () => {
    const spec: MechSpec = { kind: 'test_cmd', cmd: 'rm -rf /' };
    const r = runMechCheck(spec, data('text/plain', ''));
    expect(r.pass).toBe(false);
    expect(r.evidence).toBe('test_cmd not supported in MVP');
  });
});
