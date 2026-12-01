/** Canvas content (map zoom, chart transition, drawing) animates without DOM signals: waiting until the host region stops changing after an action on it. */
import { type ActionJob } from './execute-target.js';
import {} from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';
import { type View } from '../evidence/evidence.js';
import { regionChange } from '../evidence/vision.js';

// Canvas content (map zoom, chart transition, drawing) animates without DOM signals: wait until the host region
// stops changing, so the next look shows the result rather than a frame mid-animation (which invites a repeat).
export const settleCanvasHost = async (
  job: ActionJob,
  run: BrowserSession,
  step: any,
  view: View,
) => {
  if (job.point && job.hit?.canvas && (job.hit as any).host) {
    const hb = (job.hit as any).host.box;
    const vp = run.page!.viewportSize()!;
    const clip = {
      x: Math.max(0, Math.floor(hb.x)),
      y: Math.max(0, Math.floor(hb.y)),
      width: 0,
      height: 0,
    };
    clip.width = Math.min(vp.width, Math.ceil(hb.x + hb.width)) - clip.x;
    clip.height = Math.min(vp.height, Math.ceil(hb.y + hb.height)) - clip.y;
    if (clip.width > 8 && clip.height > 8) {
      const t0 = Date.now();
      let prev: Buffer | null = null,
        stable = false,
        frames = 0;
      while (Date.now() - t0 < 2000) {
        let b: Buffer;
        if (run.clock) run.clock.capturing = true;
        try {
          b = await run.page!.screenshot({ clip, type: 'jpeg', quality: 40 });
        } finally {
          if (run.clock) run.clock.capturing = false;
        }
        frames++;
        if (prev && b.equals(prev)) {
          stable = true;
          break;
        }
        prev = b;
        await run.page!.waitForTimeout(120);
      }
      step.visualSettle = { ms: Date.now() - t0, stable, animated: frames > 2 };
      // Did the region visibly change since the look the decision was made on? (presentation overlays hidden)
      const sc = (await run.page!.evaluate('({x:scrollX,y:scrollY})').catch(() => null)) as {
        x: number;
        y: number;
      } | null;
      if (sc && sc.x === view.scrollX && sc.y === view.scrollY) {
        await run
          .page!.evaluate(
            `(()=>{const s=document.createElement('style');s.id='__qa_hide';s.textContent='[data-qa-presentation]{visibility:hidden!important}';document.documentElement.appendChild(s);})()`,
          )
          .catch(() => {});
        let after: Buffer | null = null;
        if (run.clock) run.clock.capturing = true;
        try {
          after = await run.page!.screenshot({ clip });
        } catch {
        } finally {
          if (run.clock) run.clock.capturing = false;
          await run
            .page!.evaluate(`document.getElementById('__qa_hide')?.remove()`)
            .catch(() => {});
        }
        if (after) {
          const diff = await regionChange(view.screenshot, view.width, clip, after);
          if (diff !== null) {
            step.visualSettle.diff = diff;
            step.visualSettle.changed = diff >= 0.0001;
          }
        }
      }
    }
  }
};
