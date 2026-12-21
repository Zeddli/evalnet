import { z } from 'zod';

// --- IF-5 Brief (docs/interfaces.md §IF-5) ---

/** Mechanical check specs. `test_cmd` is never executed in MVP. */
export const mechSpecSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('mime'),
      mime: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('max_bytes'),
      max_bytes: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('json_schema'),
      schema: z.unknown(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('regex'),
      pattern: z.string().min(1),
      flags: z.string().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('contains'),
      needles: z.array(z.string().min(1)).min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('test_cmd'),
      cmd: z.string().min(1),
    })
    .strict(),
]);

export const criterionSchema = z
  .object({
    id: z.string().min(1),
    text: z.string().min(1),
    must: z.boolean(),
    check: z.enum(['mech', 'llm']),
    mech_spec: mechSpecSchema.optional(),
  })
  .strict()
  .refine((c) => c.check !== 'mech' || c.mech_spec !== undefined, {
    message: 'check "mech" requires mech_spec',
  });

export const briefSchema = z
  .object({
    v: z.literal(1),
    title: z.string().min(1),
    criteria: z.array(criterionSchema).min(1),
    format: z
      .object({
        mime: z.array(z.string().min(1)).min(1),
        max_bytes: z.number().int().positive(),
      })
      .strict(),
    deadline: z.number().int().positive(),
  })
  .strict();

// --- IF-5 Evaluator output ---

const evidence = z.string().max(500);

export const perCriterionSchema = z
  .object({
    id: z.string().min(1),
    pass: z.boolean(),
    evidence,
  })
  .strict();

export const evaluatorOutputSchema = z
  .object({
    v: z.literal(1),
    case_id: z.string().min(1),
    per_criterion: z.array(perCriterionSchema).min(1),
    vote: z.union([z.literal(0), z.literal(1)]),
    model: z
      .object({
        family: z.string().min(1),
        id: z.string().min(1),
      })
      .strict(),
  })
  .strict();

// --- Structured verdict a judge model must return for one criterion ---

export const judgeVerdictSchema = z
  .object({
    pass: z.boolean(),
    evidence: z.string(),
  })
  .strict();

// --- Inferred types ---

export type MechSpec = z.infer<typeof mechSpecSchema>;
export type Criterion = z.infer<typeof criterionSchema>;
export type Brief = z.infer<typeof briefSchema>;
export type PerCriterion = z.infer<typeof perCriterionSchema>;
export type EvaluatorOutput = z.infer<typeof evaluatorOutputSchema>;
export type JudgeVerdict = z.infer<typeof judgeVerdictSchema>;
