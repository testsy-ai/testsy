/** A small argument parser for the testsy command: `--flag`, `--key value`, `--key=value`, repeatable keys, positionals. */
export interface Parsed {
  positional: string[];
  flags: Set<string>;
  values: Map<string, string[]>;
}
export function parseArgs(args: string[], valued: string[]): Parsed {
  const p: Parsed = { positional: [], flags: new Set(), values: new Map() };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      p.positional.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith('--')) {
      p.positional.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (valued.includes(key)) {
      const v = eq > 0 ? a.slice(eq + 1) : args[++i];
      if (v === undefined) throw Error(`--${key} needs a value`);
      p.values.set(key, [...(p.values.get(key) ?? []), v]);
    } else p.flags.add(key);
  }
  return p;
}
export const one = (p: Parsed, k: string) => p.values.get(k)?.at(-1);
export const many = (p: Parsed, k: string) =>
  (p.values.get(k) ?? []).flatMap((v) => v.split(',')).filter(Boolean);
