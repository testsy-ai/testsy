/** Captures: values the controller records as evidence, validated as a batch before any is kept. */
import { z } from 'zod';
export const captureSchema = z
  .object({
    name: z.string().min(1).max(120),
    requirements: z.array(z.string()).min(1),
    kind: z.enum(['value', 'element']),
    subject: z.string().min(1).max(250),
    property: z.string().min(1).max(150),
    value: z.string().min(1).max(4000),
    context: z.string().max(600),
    source: z.enum(['screenshot', 'browser']),
    uncertainty: z.string().max(400).default(''),
  })
  .strict();
export type RealCapture = z.infer<typeof captureSchema> & {
  id: string;
  observation: string;
  screenshot: string;
  url: string;
  tab: number;
  at: string;
  facts?: any;
};
export type Observation = {
  id: string;
  screenshot: string;
  url: string;
  tab: number;
  at: string;
  facts?: any;
};
export function recordCaptures(
  raw: unknown[],
  observation: Observation,
  contract: any,
  existing: RealCapture[],
) {
  const ids = new Set(contract.obligations.map((o: any) => o.id));
  // Validate the entire batch before adding any of it. Source identity is assigned
  // by the engine to the current observation, never invented by the navigator.
  return raw.map((r, i) => {
    const c = captureSchema.parse(r);
    if (c.requirements.some((id) => !ids.has(id))) throw Error('Unknown capture requirement');
    if (c.source === 'browser' && !observation.facts)
      throw Error('No current browser facts for this capture');
    return {
      ...c,
      id: 'c' + (existing.length + i),
      observation: observation.id,
      screenshot: observation.screenshot,
      url: observation.url,
      tab: observation.tab,
      at: observation.at,
      ...(c.source === 'browser' ? { facts: observation.facts } : {}),
    };
  });
}
