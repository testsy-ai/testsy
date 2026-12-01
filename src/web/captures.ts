/** Recording values as evidence: from elements, and from boxes on a screenshot. */
import { type View, type VisualCapture } from '../evidence/evidence.js';
import { resolveRef, visibleTwins } from './browser/observe.js';
import { present } from './browser/present.js';
import { signatureOf } from '../warm/core.js';
import { dependencyIds } from '../protocol/controller.js';
import { observe } from './observe.js';
import {
  type RunBasics,
  type RunEnvironment,
  type SiteLog,
  type Observation,
  type Evidence,
  type Verdicts,
  type Actors,
  type LoopState,
} from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';
import { domRefsInBox } from './locate.js';
import { HIT_SCRIPT, relPoint } from '../evidence/vision.js';
import { focusRegion } from '../evidence/focus-geometry.js';
const readRef = async (run: BrowserSession, ref: string) => {
  const el = await resolveRef(run.page!, ref);
  try {
    return await el.evaluate((e: any) => {
      const r = e.getBoundingClientRect();
      const tag = e.tagName;
      let value: string;
      if (tag === 'INPUT' || tag === 'TEXTAREA')
        value = e.type === 'password' ? '[PRIVATE]' : String(e.value);
      else if (tag === 'SELECT')
        value = e.selectedOptions[0] ? e.selectedOptions[0].label || e.selectedOptions[0].text : '';
      else {
        const hidden: HTMLElement[] = [];
        for (const d of e.querySelectorAll('*')) {
          const cs = getComputedStyle(d);
          const r2 = d.getBoundingClientRect();
          if (
            cs.position === 'absolute' &&
            ((cs.clip && cs.clip !== 'auto') ||
              cs.clipPath !== 'none' ||
              (r2.width <= 1 && r2.height <= 1 && cs.overflow === 'hidden'))
          ) {
            hidden.push(d);
          }
        }
        const prev = hidden.map((d) => d.style.visibility);
        hidden.forEach((d) => {
          d.style.visibility = 'hidden';
        });
        try {
          value = e.innerText ?? e.textContent ?? '';
        } finally {
          hidden.forEach((d, i) => {
            d.style.visibility = prev[i];
          });
        }
      }
      value = value
        .replace(/[ \t]+/g, ' ')
        .replace(/\s*\n\s*/g, '\n')
        .trim();
      const cs = getComputedStyle(e);
      let op = 1;
      for (let a = e; a && a.nodeType === 1; a = a.parentElement)
        op *= parseFloat(getComputedStyle(a).opacity || '1');
      // Clear = the element (or its own content) is what a user sees at its box: hit-test the centre and two inner points.
      // A sticky header, overlay or opacity-0 layer covering it makes the screenshot crop show something else.
      let clear = false;
      const pts = [
        [r.x + r.width / 2, r.y + r.height / 2],
        [r.x + Math.min(8, r.width / 4), r.y + r.height / 2],
        [r.x + r.width - Math.min(8, r.width / 4), r.y + r.height / 2],
      ];
      // Inside a same-origin iframe: hit-test in that frame's own document, report the box in page coordinates.
      const D = e.ownerDocument,
        W = D.defaultView;
      let ox = 0,
        oy = 0,
        w = W;
      while (w.frameElement) {
        const f = w.frameElement;
        const fr = f.getBoundingClientRect();
        ox += fr.left + f.clientLeft;
        oy += fr.top + f.clientTop;
        w = f.ownerDocument.defaultView;
      }
      // Layers above the element that paint nothing at the point do not change the screenshot and are looked through:
      // a stretched-link pseudo-element over a product card, an empty transparent click-catcher. A layer that paints there
      // (background, image, media, its own text, a visible pseudo-element) covers it.
      for (const [px, py] of pts) {
        if (px < 0 || py < 0 || px >= W.innerWidth || py >= W.innerHeight) continue;
        // an element inside an open shadow root is hit-tested in its own tree (the document only sees the host).
        const R: any = e.getRootNode();
        for (const h of (R && R !== D && R.elementsFromPoint ? R : D).elementsFromPoint(px, py)) {
          if (h === e || e.contains(h) || h.contains(e)) {
            clear = true;
            break;
          }
          const c = W.getComputedStyle(h);
          const hr = h.getBoundingClientRect();
          let paints = false;
          if (c.opacity !== '0') {
            if (px >= hr.left && px <= hr.right && py >= hr.top && py <= hr.bottom)
              paints =
                !(c.backgroundColor === 'transparent' || /,\s*0\)$/.test(c.backgroundColor)) ||
                c.backgroundImage !== 'none' ||
                (c.backdropFilter && c.backdropFilter !== 'none') ||
                /^(img|svg|video|canvas|input|textarea|select|iframe|object|embed|picture)$/i.test(
                  h.tagName,
                ) ||
                [...h.childNodes].some((n) => {
                  if (n.nodeType !== 3 || !(n.textContent || '').trim()) return false;
                  const rg = D.createRange();
                  rg.selectNodeContents(n);
                  return [...rg.getClientRects()].some(
                    (q) => px >= q.left && px <= q.right && py >= q.top && py <= q.bottom,
                  );
                });
            if (!paints)
              for (const ps of ['::before', '::after']) {
                const pc = W.getComputedStyle(h, ps);
                if (pc.content === 'none' || pc.content === 'normal') continue;
                if (
                  !(pc.backgroundColor === 'transparent' || /,\s*0\)$/.test(pc.backgroundColor)) ||
                  pc.backgroundImage !== 'none' ||
                  !/^(""|'')$/.test(pc.content)
                )
                  paints = true;
              }
          }
          if (paints) break;
        }
        if (clear) break;
      }
      // Screen-reader-only (sr-only/visually-hidden): clipped to a 1-2 px box or by clip/clip-path, on the element or a close ancestor.
      let srOnly = r.width <= 2 && r.height <= 2;
      for (let a = e, d = 0; !srOnly && a && a.nodeType === 1 && d < 4; d++, a = a.parentElement) {
        const c = getComputedStyle(a);
        if (c.position !== 'absolute' && c.position !== 'fixed') continue;
        const ar = a.getBoundingClientRect();
        if (
          (ar.width <= 2 && c.overflowX !== 'visible') ||
          (ar.height <= 2 && c.overflowY !== 'visible') ||
          (c.clip && c.clip !== 'auto')
        )
          srOnly = true;
        const m = /inset\(([^)]*)\)/.exec(c.clipPath || '');
        if (m) {
          const v = m[1]
            .split('round')[0]
            .trim()
            .split(/\s+/)
            .map((x) => (x.endsWith('%') ? parseFloat(x) : 0));
          const t = v[0] || 0,
            rr = v[1] ?? t,
            b = v[2] ?? t,
            l = v[3] ?? rr;
          if (t + b >= 100 || l + rr >= 100) srOnly = true;
        }
      }
      return {
        srOnly,
        value,
        tag: tag.toLowerCase(),
        role: e.getAttribute('role'),
        name: e.getAttribute('aria-label') || e.getAttribute('alt') || '',
        rect: { x: r.x + ox, y: r.y + oy, width: r.width, height: r.height },
        visible:
          cs.display !== 'none' &&
          cs.visibility !== 'hidden' &&
          r.width > 0 &&
          r.height > 0 &&
          op > 0.1,
        inView:
          r.top >= 0 &&
          r.bottom <= W.innerHeight &&
          r.height > 0 &&
          r.top + oy >= 0 &&
          r.bottom + oy <= w.innerHeight,
        clear,
      };
    });
  } finally {
    await el.dispose().catch(() => {});
  }
};

export const addCaptures = async (
  run: RunBasics &
    RunEnvironment &
    SiteLog &
    Observation &
    Evidence &
    Verdicts &
    Actors &
    LoopState &
    BrowserSession,
  specs: any[],
  view: View,
) => {
  const saved: VisualCapture[] = [];
  let current = view;
  // One capture = one screenshot crop. A group whose elements do not fit one viewport (e.g. a codec select at the top
  // of a side panel and its Quality label further down) is split into parts, each brought on screen and captured
  // separately, so every captured value is visible in its stored pixels.
  const capGroup = async (
    spec: any,
    refs: string[],
    part: { index: number; of: number } | undefined,
    fresh: boolean,
  ) => {
    let reads = await Promise.all(refs.map((arg) => readRef(run, arg)));
    if (fresh || reads.some((r) => !r.inView || !r.clear)) {
      // Bring the group into view once, centred (block:'start' parks it under sticky headers), then re-read geometry on a fresh frame.
      const el = await resolveRef(run.page!, refs[0]);
      try {
        await present(run.page!, el);
      } finally {
        await el.dispose().catch(() => {});
      }
      await run.page!.waitForTimeout(200);
      current = (await observe(run)).view;
      reads = await Promise.all(refs.map((arg) => readRef(run, arg)));
    }
    const sr = reads.findIndex((r) => r.srOnly);
    if (sr >= 0) {
      const twins = await visibleTwins(run.page!, refs[sr]);
      throw Error(
        `Capture target ${refs[sr]} is screen-reader-only text (in the DOM but clipped off screen), so a screenshot cannot show it.` +
          (twins.length
            ? ` Its on-screen twin: ${twins.map((t) => `${t.ref} "${t.text}"`).join(', ')}. Capture that ref, or the card/row containing it.`
            : ' Capture the on-screen element that shows the same content, or the card/row containing it.'),
      );
    }
    const hidden = reads.find((r) => !r.visible);
    if (hidden)
      throw Error('Capture target is not visibly rendered: ' + refs[reads.indexOf(hidden)]);
    const covered = reads.find((r) => r.inView && !r.clear);
    if (covered)
      throw Error(
        'Capture target is covered by another element that paints over it (a sticky header, banner or overlay), so the screenshot would not show it: ' +
          refs[reads.indexOf(covered)] +
          '. Close the covering panel or scroll so the element is clear, or capture a visible element with the same content.',
      );
    const empty = reads.find((r) => !r.value);
    if (empty)
      throw Error('Capture target has no rendered text or value: ' + refs[reads.indexOf(empty)]);
    const x = Math.max(0, Math.floor(Math.min(...reads.map((r) => r.rect.x)))),
      y = Math.max(0, Math.floor(Math.min(...reads.map((r) => r.rect.y))));
    const width =
        Math.min(current.width, Math.ceil(Math.max(...reads.map((r) => r.rect.x + r.rect.width)))) -
        x,
      height =
        Math.min(
          current.height,
          Math.ceil(Math.max(...reads.map((r) => r.rect.y + r.rect.height))),
        ) - y;
    if (width <= 0 || height <= 0)
      throw Error('Capture targets lie outside the viewport after scrolling: ' + refs.join(','));
    const offscreen = reads.filter(
      (r) => r.rect.y < 0 || r.rect.y + r.rect.height > current.height,
    ).length;
    if (spec.originActionId) {
      const origin = run.trace.find((t) => t.id === spec.originActionId);
      if (!origin?.actual?.dispatched) throw Error('Capture origin must name a dispatched action');
    }
    const value = reads.map((r) => r.value).join('\n');
    const capture = {
      name: part ? spec.name + ' (part ' + part.index + ' of ' + part.of + ')' : spec.name,
      requirements: spec.requirements,
      kind: spec.kind,
      subject: spec.subject,
      property: spec.property,
      value: value.slice(0, 4000),
      context: spec.context,
      source: 'browser' as const,
      uncertainty: [
        value.length > 4000 ? 'Value truncated to 4000 characters' : '',
        offscreen ? 'Part of the group extends beyond the viewport crop' : '',
        part
          ? 'Group was split: its elements do not fit one viewport, so each part was brought on screen and captured separately'
          : '',
      ]
        .filter(Boolean)
        .join('; '),
      bbox: { x, y, width, height },
      contextBox: null,
      originActionId: spec.originActionId,
      ...(spec.sourceCaptureIds ? { sourceCaptureIds: spec.sourceCaptureIds } : {}),
      id: 'c' + run.captures.length,
      observation: current.id,
      screenshot: current.screenshot,
      url: current.url,
      tab: current.tab,
      at: current.at,
      revision: current.revision,
      domRefs: refs,
      targets: refs
        .map((r) => {
          const e = run.fullIndex.find((x) => x.ref === r);
          return e ? signatureOf(e) : null;
        })
        .filter(Boolean),
      facts: {
        elements: reads.map((r) => ({ tag: r.tag, role: r.role, name: r.name })),
        readBy: 'engine-dom-text',
      },
    } as unknown as VisualCapture;
    if (run.actors.length > 1) (capture as any).actor = run.actors[run.active].name;
    run.captures.push(capture);
    saved.push(capture);
  };
  for (const spec of specs) {
    dependencyIds(run.contract, spec.requirements);
    const refs: string[] = spec.refs;
    let groups: string[][] = [refs],
      moved = false;
    if (refs.length > 1) {
      let reads = await Promise.all(refs.map((arg) => readRef(run, arg)));
      if (reads.some((r) => !r.inView)) {
        const el = await resolveRef(run.page!, refs[0]);
        try {
          await present(run.page!, el);
        } finally {
          await el.dispose().catch(() => {});
        }
        moved = true;
        await run.page!.waitForTimeout(200);
        reads = await Promise.all(refs.map((arg) => readRef(run, arg)));
        const top = Math.min(...reads.map((r) => r.rect.y)),
          bottom = Math.max(...reads.map((r) => r.rect.y + r.rect.height));
        if (reads.some((r) => !r.inView) || bottom - top > current.height * 0.9) {
          groups = [];
          let rest = [...refs];
          while (rest.length) {
            const el2 = await resolveRef(run.page!, rest[0]);
            try {
              await present(run.page!, el2);
            } finally {
              await el2.dispose().catch(() => {});
            }
            await run.page!.waitForTimeout(150);
            const rr = await Promise.all(rest.map((arg) => readRef(run, arg)));
            const take = rest.filter((r, i) => i === 0 || (rr[i].inView && rr[i].clear));
            groups.push(take);
            rest = rest.filter((r) => !take.includes(r));
          }
        }
      }
    }
    for (const [i, g] of groups.entries())
      await capGroup(
        spec,
        g,
        groups.length > 1 ? { index: i + 1, of: groups.length } : undefined,
        moved || groups.length > 1,
      );
  }
  return { saved, view: current };
};

export const captureVisualDomFirst = async (
  run: RunBasics &
    RunEnvironment &
    SiteLog &
    Observation &
    Evidence &
    Verdicts &
    Actors &
    LoopState &
    BrowserSession,
  specs: any[],
  view: View,
  replay = false,
) => {
  const dom: any[] = [],
    visual: any[] = [],
    converted: any[] = [];
  for (let spec of specs) {
    const refs = await domRefsInBox(run, spec.bbox);
    if (refs.length) {
      const { bbox, value, uncertainty, anchor, ...rest } = spec;
      dom.push({ ...rest, refs });
      converted.push({ name: spec.name, refs, yourReading: String(value).slice(0, 200) });
    } else {
      // Replay anchor for a screenshot reading: the box relative to the element hosting its centre.
      if (!spec.anchor) {
        const b = spec.bbox;
        const hit: any = await run
          .page!.evaluate(HIT_SCRIPT, {
            x: Math.round(b.x + b.width / 2),
            y: Math.round(b.y + b.height / 2),
            key: '__qaRefs',
          })
          .catch(() => null);
        const h = hit?.host;
        if (h && h.box.width >= 4 && h.box.height >= 4)
          spec = {
            ...spec,
            anchor: {
              host: h,
              rel: {
                ...relPoint(h.box, b),
                fw: b.width / h.box.width,
                fh: b.height / h.box.height,
              },
            },
          };
      }
      visual.push(spec);
    }
  }
  let saved: VisualCapture[] = [];
  if (dom.length) {
    const r = await addCaptures(run, dom, view);
    view = r.view;
    saved = saved.concat(r.saved);
  }
  if (visual.length) saved = saved.concat(addVisualCaptures(run, visual, view, replay));
  return { saved, view, converted };
};

export const addVisualCaptures = (
  run: Observation & Evidence & Verdicts & Actors,
  specs: any[],
  view: View,
  replay = false,
) => {
  if (!run.visionActive && !replay)
    throw Error('capture_visual is accepted only while visionActive=true; use capture with refs');
  const saved: VisualCapture[] = [];
  for (const spec of specs) {
    dependencyIds(run.contract, spec.requirements);
    focusRegion(spec.bbox, view, null);
    if (spec.originActionId) {
      const origin = run.trace.find((t) => t.id === spec.originActionId);
      if (!origin?.actual?.dispatched) throw Error('Capture origin must name a dispatched action');
    }
    const capture = {
      name: spec.name,
      requirements: spec.requirements,
      kind: spec.kind,
      subject: spec.subject,
      property: spec.property,
      value: spec.value,
      context: spec.context,
      source: 'screenshot' as const,
      uncertainty: spec.uncertainty,
      bbox: spec.bbox,
      contextBox: null,
      originActionId: spec.originActionId,
      id: 'c' + run.captures.length,
      observation: view.id,
      screenshot: view.screenshot,
      url: view.url,
      tab: view.tab,
      at: view.at,
      revision: view.revision,
      ...(spec.anchor ? { anchor: spec.anchor } : {}),
      facts: { readBy: replay ? 'warm-vision-reread' : 'model-vision-transcription' },
    } as unknown as VisualCapture;
    if (run.actors.length > 1) (capture as any).actor = run.actors[run.active].name;
    run.captures.push(capture);
    saved.push(capture);
  }
  return saved;
};
