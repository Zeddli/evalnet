import { Ajv, type ValidateFunction } from 'ajv';
import type { MechSpec } from './schema.js';

/** Inputs a mechanical check sees. `mime` is what the deliverable claims to be. */
export interface MechInput {
  mime: string;
  bytes: Uint8Array;
}

export interface MechResult {
  pass: boolean;
  evidence: string;
}

const EVIDENCE_MAX = 500;

const clip = (s: string): string => (s.length <= EVIDENCE_MAX ? s : `${s.slice(0, 497)}...`);

/** Fields mech checks may read; everything else stays opaque. */
export interface DeliverableData {
  mime: string;
  bytes: Uint8Array;
}

/**
 * Run one mechanical check against the deliverable. Never executes anything:
 * `test_cmd` always fails with a fixed MVP notice.
 */
export function runMechCheck(spec: MechSpec, d: DeliverableData): MechResult {
  switch (spec.kind) {
    case 'mime':
      return d.mime === spec.mime
        ? { pass: true, evidence: `mime "${d.mime}" matches required "${spec.mime}"` }
        : { pass: false, evidence: `mime "${d.mime}" does not match required "${spec.mime}"` };

    case 'max_bytes': {
      const size = d.bytes.byteLength;
      return size <= spec.max_bytes
        ? { pass: true, evidence: `${size} bytes <= max_bytes ${spec.max_bytes}` }
        : { pass: false, evidence: `${size} bytes > max_bytes ${spec.max_bytes}` };
    }

    case 'json_schema':
      return checkJsonSchema(spec.schema, d);

    case 'regex': {
      let re: RegExp;
      try {
        re = new RegExp(spec.pattern, spec.flags ?? '');
      } catch (e) {
        return { pass: false, evidence: clip(`invalid regex: ${(e as Error).message}`) };
      }
      const text = utf8(d.bytes);
      return re.test(text)
        ? { pass: true, evidence: `matches regex ${spec.pattern}` }
        : { pass: false, evidence: `does not match regex ${spec.pattern}` };
    }

    case 'contains': {
      const text = utf8(d.bytes);
      const missing = spec.needles.filter((n) => !text.includes(n));
      return missing.length === 0
        ? { pass: true, evidence: `contains all ${spec.needles.length} required string(s)` }
        : { pass: false, evidence: `missing required string(s): ${missing.map((m) => JSON.stringify(m)).join(', ')}` };
    }

    case 'test_cmd':
      // Deliberate: executing seller-supplied commands is phase 2.
      return { pass: false, evidence: 'test_cmd not supported in MVP' };
  }
}

function checkJsonSchema(schema: unknown, d: DeliverableData): MechResult {
  let value: unknown;
  try {
    value = JSON.parse(utf8(d.bytes));
  } catch (e) {
    return { pass: false, evidence: clip(`deliverable is not valid JSON: ${(e as Error).message}`) };
  }
  const ajv = new Ajv();
  let validate: ValidateFunction;
  try {
    validate = ajv.compile(schema as object);
  } catch (e) {
    return { pass: false, evidence: clip(`invalid json_schema in brief: ${(e as Error).message}`) };
  }
  if (validate(value)) {
    return { pass: true, evidence: 'deliverable is valid JSON and validates against the schema' };
  }
  const errors = (validate.errors ?? [])
    .map((e) => `${e.instancePath} ${e.message ?? ''}`.trim())
    .join('; ');
  return { pass: false, evidence: clip(`schema validation failed: ${errors}`) };
}

function utf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}
