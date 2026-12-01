/** Warm replay: comparing where a replayed step left the page with the checkpoint saved from the passed run. */
import { type ActStep } from '../warm/core.js';
import { type SurfaceAccess } from './context.js';

export const checkpointDiff = async (run: SurfaceAccess, step: ActStep, executed: any) => {
  const exp = step.expect;
  const expected: any = {},
    actual: any = {};
  // The saved step navigated (URL changed or a new tab opened) but the replayed one did not: it hit the wrong control
  // or the click was lost.
  if (exp.navigated && !executed.receipt?.navigated && !executed.receipt?.newTab) {
    expected.navigated = true;
    actual.navigated = false;
  }
  if (exp.params) {
    let u: URL | undefined;
    try {
      u = new URL(run.surface.url());
    } catch {}
    // Value-based: a redesign may rename a parameter (q -> query); the check fails only when the expected VALUE is
    // nowhere in the URL (a different date, a missing filter).
    const values = u
      ? [...new Set(u.searchParams.keys())].map((k) => u!.searchParams.getAll(k).join(','))
      : [];
    // Structured lists ("fc=2;review_score=80") are sets: a later filter adds to them and order varies.
    const parts = (x: string) =>
      x
        .split(/[;,|]/)
        .map((p) => p.trim())
        .filter(Boolean);
    const allParts = new Set(values.flatMap(parts));
    for (const [k, v] of Object.entries(exp.params)) {
      const a = u ? u.searchParams.getAll(k).join(',') : '';
      if (
        a !== v &&
        !values.includes(v) &&
        !(/[=:]/.test(v) && parts(v).every((p) => allParts.has(p)))
      ) {
        expected['url.' + k] = v;
        actual['url.' + k] = a || null;
      }
    }
  }
  if (exp.state && executed.resolvedRef && executed.receipt && !executed.receipt.newTab) {
    const d: any = await run.surface.describe(executed.resolvedRef);
    if (!d.stale)
      for (const [k, v] of Object.entries(exp.state)) {
        const a = k === 'value' ? String(d.value ?? '') : d[k];
        if (
          k === 'value'
            ? String(a).trim().toLowerCase() !== String(v).trim().toLowerCase()
            : a !== v
        ) {
          expected['state.' + k] = v;
          actual['state.' + k] = a ?? null;
        }
      }
  }
  return Object.keys(expected).length ? { expected, actual } : null;
};
