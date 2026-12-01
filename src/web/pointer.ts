/** Pointer geometry: where an element can be pressed, and the path of a drag (sliders, drop targets, free drags). */
import { type ElementHandle } from 'playwright';
import { type BrowserSession } from './browser-state.js';
import { type BrowserAction } from '../protocol/controller.js';
import { resolveRef } from './browser/observe.js';
import { planOffsetDrag, planSliderDrag, type DragShared } from './drag-plans.js';

// In-page helpers for ref-anchored gestures (plain function bodies: the bundler must not rename or wrap them).
// The slider track: the given element, the range input itself, or the nearest untransformed ancestor that is much longer
// than the thumb along the slider's axis; plus the value range across every thumb on that track (each thumb of a
// two-thumb slider reports a range limited by the other thumb).
export const SLIDER_GEOMETRY = new Function(
  'e',
  't',
  "var vert=e.getAttribute('aria-orientation')==='vertical';var r=e.getBoundingClientRect();var tr=t||null;var isIn=e.tagName==='INPUT';if(!tr){if(isIn)tr=e;else{var a=e.parentElement;for(var i=0;a&&i<6;i++,a=a.parentElement){var cs=getComputedStyle(a);if(cs.transform&&cs.transform!=='none')continue;var ar=a.getBoundingClientRect();if(vert?ar.height>=Math.max(60,r.height*2.5):ar.width>=Math.max(60,r.width*2.5)){tr=a;break;}}}}if(!tr)return null;var R=tr.getBoundingClientRect();var num=function(x){var n=parseFloat(x);return isFinite(n)?n:null};var mn=num(isIn?(e.min||0):e.getAttribute('aria-valuemin')),mx=num(isIn?(e.max||100):e.getAttribute('aria-valuemax'));if(!isIn&&tr!==e){var ts=tr.querySelectorAll('[role=slider]');for(var j=0;j<ts.length;j++){var a1=num(ts[j].getAttribute('aria-valuemin')),a2=num(ts[j].getAttribute('aria-valuemax'));if(a1!==null&&(mn===null||a1<mn))mn=a1;if(a2!==null&&(mx===null||a2>mx))mx=a2;}}return {axis:vert?'y':'x',thumb:{x:r.x,y:r.y,width:r.width,height:r.height},track:{x:R.x,y:R.y,width:R.width,height:R.height},native:isIn,min:mn,max:mx,value:num(isIn?e.value:e.getAttribute('aria-valuenow')),step:isIn?num(e.step||1):null};",
) as (e: Element, t: Element | null) => any;

export const SLIDER_VALUE = new Function(
  'e',
  "var n=parseFloat(e.tagName==='INPUT'?e.value:e.getAttribute('aria-valuenow'));return isFinite(n)?n:null;",
) as (e: Element) => number | null;

export const TARGET_VIEW = new Function(
  'e',
  "var r=e.getBoundingClientRect();var c={l:0,t:0,r:innerWidth,b:innerHeight};var a=e.parentElement;while(a&&a!==document.body&&a!==document.documentElement){var cs=getComputedStyle(a);if(/(auto|scroll|overlay)/.test(cs.overflowY+' '+cs.overflowX)&&(a.scrollHeight>a.clientHeight+1||a.scrollWidth>a.clientWidth+1)){var ar=a.getBoundingClientRect();c={l:Math.max(0,ar.left),t:Math.max(0,ar.top),r:Math.min(innerWidth,ar.right),b:Math.min(innerHeight,ar.bottom)};break;}a=a.parentElement;}var p=e.parentElement,row=false;if(p){var cs2=getComputedStyle(p);row=(cs2.display.indexOf('flex')>=0&&cs2.flexDirection.indexOf('row')===0)||(e.previousElementSibling&&Math.abs(e.previousElementSibling.getBoundingClientRect().top-r.top)<2&&e.previousElementSibling.getBoundingClientRect().left<r.left)||(e.nextElementSibling&&Math.abs(e.nextElementSibling.getBoundingClientRect().top-r.top)<2&&e.nextElementSibling.getBoundingClientRect().left>r.left);}return {r:{x:r.x,y:r.y,w:r.width,h:r.height},clip:c,row:!!row};",
) as (e: Element) => any;

// The centre of the part of the element a person can see: a wide table or a map larger than the viewport (or than
// the scrolling area holding it) is pointed at inside the visible part, never at an off-screen centre.
export const centreOf = async (run: BrowserSession, e: ElementHandle<Element>) => {
  await e.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
  const b = await e.boundingBox();
  if (!b || b.width <= 0 || b.height <= 0) throw Error('The element has no visible box to act on');
  const vp = run.page!.viewportSize()!,
    v: any = await e.evaluate(TARGET_VIEW as any).catch(() => null);
  const ox = v ? b.x - v.r.x : 0,
    oy = v ? b.y - v.r.y : 0,
    clip = v
      ? { l: v.clip.l + ox, t: v.clip.t + oy, r: v.clip.r + ox, b: v.clip.b + oy }
      : { l: 0, t: 0, r: vp.width, b: vp.height };
  const l = Math.max(b.x, clip.l, 0),
    t = Math.max(b.y, clip.t, 0),
    r = Math.min(b.x + b.width, clip.r, vp.width),
    bt = Math.min(b.y + b.height, clip.b, vp.height);
  return r - l >= 2 && bt - t >= 2
    ? { x: (l + r) / 2, y: (t + bt) / 2 }
    : { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};

export type Pt = { x: number; y: number };

export type DragPlan = {
  from: Pt;
  to: Pt;
  mode: 'element' | 'offset' | 'slider';
  note?: string;
  edge?: { at: Pt; target: () => Promise<Pt | null>; follow?: () => Promise<Pt | null> };
  adjust?: (at: Pt) => Promise<Pt | null>;
};
const locate = async (
  tgt: ElementHandle<Element>,
  side: 'before' | 'after' | undefined,
  inside: (p: Pt) => boolean,
  from: { x: number; y: number },
  vp: { width: number; height: number },
): Promise<{
  centre: Pt;
  visible: boolean;
  comfortable: boolean;
  edge: Pt;
} | null> => {
  const b = await tgt.boundingBox().catch(() => null);
  const v: any = await tgt.evaluate(TARGET_VIEW as any).catch(() => null);
  if (!b || !v || b.width <= 0 || b.height <= 0) return null;
  const ox = b.x - v.r.x,
    oy = b.y - v.r.y;
  let c = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  // before/after: a quarter of the way in from the target's start or end, along its longer axis (a row of cards is wide,
  // a list item in a column is usually wide too, so a row is recognised by its siblings sitting side by side).
  if (side) {
    const row = !!v.row;
    const k = side === 'before' ? 0.25 : 0.75;
    c = row ? { x: b.x + b.width * k, y: c.y } : { x: c.x, y: b.y + b.height * k };
  }
  const clip = { l: v.clip.l + ox, t: v.clip.t + oy, r: v.clip.r + ox, b: v.clip.b + oy };
  const visible =
    c.x > clip.l + 2 && c.x < clip.r - 2 && c.y > clip.t + 2 && c.y < clip.b - 2 && inside(c);
  // Well inside the visible area (clear of the auto-scroll zone at its edges), so stopping there stops the scroll.
  const mx = Math.min(60, (clip.r - clip.l) / 4),
    my = Math.min(60, (clip.b - clip.t) / 4),
    comfortable =
      visible && c.x > clip.l + mx && c.x < clip.r - mx && c.y > clip.t + my && c.y < clip.b - my;
  const edgeY = c.y >= clip.b ? clip.b - 10 : c.y <= clip.t ? clip.t + 10 : c.y,
    edgeX =
      c.x >= clip.r
        ? clip.r - 10
        : c.x <= clip.l
          ? clip.l + 10
          : Math.min(clip.r - 10, Math.max(clip.l + 10, from.x));
  return {
    centre: c,
    visible,
    comfortable,
    edge: {
      x: Math.min(vp.width - 4, Math.max(4, edgeX)),
      y: Math.min(vp.height - 4, Math.max(4, edgeY)),
    },
  };
};

export const dragPlan = async (
  run: BrowserSession,
  src: ElementHandle<Element>,
  action: Extract<BrowserAction, { type: 'drag_ref' }>,
): Promise<DragPlan> => {
  const plan = {} as DragShared;
  const c0 = await centreOf(run, src),
    to: any = action.to,
    vp = run.page!.viewportSize()!,
    g0 = action.grip ?? 'center';
  plan.from = c0;
  if (g0 !== 'center') {
    const b = (await src.boundingBox())!;
    const ix = Math.min(3, b.width / 4),
      iy = Math.min(3, b.height / 4);
    plan.from = {
      x: /left/.test(g0) ? b.x + ix : /right/.test(g0) ? b.x + b.width - ix : c0.x,
      y: /top/.test(g0) ? b.y + iy : /bottom/.test(g0) ? b.y + b.height - iy : c0.y,
    };
  }
  const inside = (p: Pt) => p.x >= 0 && p.y >= 0 && p.x < vp.width && p.y < vp.height;
  if ('dx' in to) {
    {
      const r = await planOffsetDrag(src, plan, to, inside, g0, vp);
      if (r) return r.done;
    }
  }
  if ('fraction' in to) {
    {
      const r = await planSliderDrag(run, src, plan, to, c0, vp);
      if (r) return r.done;
    }
  }
  const tgt = await resolveRef(run.page!, to.ref);
  const side: 'before' | 'after' | undefined = to.side;
  const first = await locate(tgt, side, inside, plan.from, vp);
  if (!first)
    throw Error('The drop target ' + to.ref + ' has no box on the page (hidden or removed)');
  if (first.visible) return { from: plan.from, to: first.centre, mode: 'element' };
  // Rest at the edge until the target is well inside the view, or visible and no longer moving (the list's end).
  let lastC: Pt | null = null,
    stillSince = 0;
  const target = async () => {
    const l = await locate(tgt, side, inside, plan.from, vp);
    if (!l || !l.visible) {
      lastC = null;
      return null;
    }
    if (l.comfortable) return l.centre;
    const now = Date.now();
    if (lastC && Math.hypot(l.centre.x - lastC.x, l.centre.y - lastC.y) < 1) {
      if (now - stillSince > 500) return l.centre;
    } else stillSince = now;
    lastC = l.centre;
    return null;
  };
  return {
    from: plan.from,
    to: first.edge,
    mode: 'element',
    note: 'drop target was out of view; the drag waited at the edge for auto-scroll',
    edge: {
      at: first.edge,
      target,
      follow: async () => {
        const l = await locate(tgt, side, inside, plan.from, vp);
        return l && l.visible ? l.centre : null;
      },
    },
  };
};
