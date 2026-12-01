/** Reads the page under a box on a screenshot, inside the browser. */
import type { Page } from 'playwright';
export type VisionBox = {
  id: string;
  kind: 'action' | 'observe' | 'capture';
  bbox: { x: number; y: number; width: number; height: number };
  label?: string;
  requirements?: string[];
};
export type ScreenshotGeometry = {
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
  url: string;
};
export type VisionBoxRead = {
  id: string;
  kind: VisionBox['kind'];
  label?: string;
  requirements?: string[];
  visionBox: VisionBox['bbox'];
  status:
    | 'invalid-box'
    | 'frame-boundary'
    | 'no-match'
    | 'occluded'
    | 'visual-only'
    | 'partial-frame'
    | 'matched';
  reason?: string;
  element?: { tag: string; id: string | null; role: string | null; label: string | null };
  elementBox?: VisionBox['bbox'];
  ancestorDepth?: number;
  areaRatio?: number;
  matchMethod?:
    | 'overlap'
    | 'blank-margin'
    | 'width-fallback'
    | 'height-fallback'
    | 'contained-subtree'
    | 'context-recovery';
  text?: string;
  html?: string;
  htmlTruncated?: boolean;
  controls?: Record<string, any>[];
  controlCount?: number;
  truncated?: boolean;
  limitations?: string[];
  alternatives?: unknown[];
  nearby?: unknown[];
  occluders?: unknown[];
};
export type BoxReadOptions = {
  maxEdgeExpansion?: number;
  maxEdgeMismatch?: number;
  maxBlankMargin?: number;
  minOverlap?: number;
  maxAreaRatio?: number;
  maxTextChars?: number;
  maxControls?: number;
};
/** Self-contained browser function: can also be serialized for a direct CDP execution.
 * Coordinates are CSS viewport pixels, not device pixels. No model or network calls.
 */
export function readVisionBoxesInBrowser(input: {
  boxes: VisionBox[];
  screenshot: ScreenshotGeometry;
  options?: BoxReadOptions;
}) {
  const { boxes, screenshot } = input;
  const options = {
    maxEdgeMismatch: 6,
    maxBlankMargin: 32,
    minOverlap: 0.85,
    maxAreaRatio: 2.5,
    maxTextChars: 12000,
    maxControls: 100,
    ...input.options,
  };
  const geometry = { width: innerWidth, height: innerHeight, scrollX, scrollY, url: location.href };
  if (
    Object.values(options).some((v) => v !== undefined && (!Number.isFinite(v) || v <= 0)) ||
    !Number.isInteger(options.maxControls) ||
    !Number.isInteger(options.maxTextChars)
  )
    throw Error('Invalid reader limits');
  if (options.minOverlap > 1) throw Error('Overlap fraction cannot exceed one');
  if (boxes.length > 64) throw Error('Too many vision boxes');
  if (
    geometry.width !== screenshot.width ||
    geometry.height !== screenshot.height ||
    geometry.scrollX !== screenshot.scrollX ||
    geometry.scrollY !== screenshot.scrollY ||
    geometry.url !== screenshot.url
  )
    return {
      status: 'stale-screenshot',
      geometry,
      reads: [],
      reason:
        'Viewport, scroll position or URL changed. Obtain a fresh screenshot before matching.',
    };
  const parent = (e: Element): Element | null =>
    e.parentElement ?? (e.getRootNode() as ShadowRoot).host ?? null;
  const inside = (container: Element, child: Element | null): boolean => {
    for (let e = child; e; e = parent(e)) if (e === container) return true;
    return false;
  };
  const rect = (e: Element) => {
    const r = e.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  // Screen-reader-only text can have large Range rectangles despite zero painted
  // area. Ignore fully clipped boxes for geometry, never aria-hidden visual text.
  const fullyClipped = (style: CSSStyleDeclaration) => {
    const clip = style.clip.match(/^rect\(([^)]+)\)$/);
    if (clip && ['absolute', 'fixed'].includes(style.position)) {
      const edges = clip[1]
        .split(/[,\s]+/)
        .filter(Boolean)
        .map(Number.parseFloat);
      if (
        edges.length === 4 &&
        edges.every(Number.isFinite) &&
        (edges[1] <= edges[3] || edges[2] <= edges[0])
      )
        return true;
    }
    const inset = style.clipPath.match(/^inset\((\d+(?:\.\d+)?)%\)$/);
    return !!inset && Number(inset[1]) >= 50;
  };
  const visible = (e: Element) => {
    for (let a: Element | null = e; a; a = parent(a)) {
      const s = getComputedStyle(a);
      if (
        s.display === 'none' ||
        s.visibility === 'hidden' ||
        s.visibility === 'collapse' ||
        Number(s.opacity) === 0 ||
        fullyClipped(s)
      )
        return false;
    }
    const r = e.getBoundingClientRect();
    return (
      r.width > 0 &&
      r.height > 0 &&
      r.right > 0 &&
      r.bottom > 0 &&
      r.left < innerWidth &&
      r.top < innerHeight
    );
  };
  const hit = (x: number, y: number) => {
    let e = document.elementFromPoint(x, y);
    for (let n = 0; e?.shadowRoot && n < 20; n++) {
      const next = e.shadowRoot.elementFromPoint(x, y);
      if (!next || next === e) break;
      e = next;
    }
    return e;
  };
  const desc = (e: Element) => ({
    tag: e.tagName.toLowerCase(),
    id: e.id || null,
    role: e.getAttribute('role'),
    label: e.getAttribute('aria-label'),
  });
  const walk = (e: Element, fn: (e: Element) => void) => {
    fn(e);
    if (e.shadowRoot) {
      for (const c of e.shadowRoot.children) walk(c, fn);
    } else for (const c of e.children) walk(c, fn);
  };
  const reads = boxes.map<VisionBoxRead>((box) => {
    const b = box.bbox,
      base = {
        id: box.id,
        kind: box.kind,
        label: box.label,
        requirements: box.requirements,
        visionBox: b,
      };
    if (
      !b ||
      ![b.x, b.y, b.width, b.height].every(Number.isFinite) ||
      b.width <= 0 ||
      b.height <= 0 ||
      b.x < 0 ||
      b.y < 0 ||
      b.x + b.width > innerWidth ||
      b.y + b.height > innerHeight
    )
      return {
        ...base,
        status: 'invalid-box',
        reason: 'Box must fit the current CSS viewport; no clipping or silent coordinate scaling.',
      };
    const points = [0.1, 0.5, 0.9]
      .flatMap((fx) =>
        [0.1, 0.5, 0.9].map((fy) => ({ x: b.x + b.width * fx, y: b.y + b.height * fy })),
      )
      .map((p) => ({ ...p, element: hit(p.x, p.y) }));
    if (points.some((p) => p.element?.tagName === 'IFRAME'))
      return {
        ...base,
        status: 'frame-boundary',
        reason:
          'Box intersects an iframe. Resolve its frame and transform coordinates explicitly before reading.',
      };
    // elementsFromPoint includes visible text beneath transparent stretched-link
    // pseudo elements. Keep the top hit for obstruction checks; never alter CSS.
    const seeds = [
      ...new Set(
        points
          .flatMap((p) => [p.element, ...document.elementsFromPoint(p.x, p.y)])
          .filter((e): e is Element => !!e),
      ),
    ];
    const transparentStretchedLink = (
      top: Element | null,
      target: Element,
      x: number,
      y: number,
    ) => {
      if (!top?.matches('a[href]')) return false;
      const r = top.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return false;
      let common: Element | null = parent(top);
      while (common && !inside(common, target)) common = parent(common);
      if (!common || common === document.body || common === document.documentElement) return false;
      const clear = (s: CSSStyleDeclaration) =>
        s.backgroundImage === 'none' &&
        /^(transparent|rgba\(0, 0, 0, 0\))$/.test(s.backgroundColor) &&
        s.boxShadow === 'none' &&
        [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth].every(
          (v) => parseFloat(v) === 0,
        );
      return ['::before', '::after'].some((pseudo) => {
        const s = getComputedStyle(top, pseudo);
        return ['""', "''"].includes(s.content) && s.position === 'absolute' && clear(s);
      });
    };
    const marginIsBlank = (target: Element, r: ReturnType<typeof rect>) => {
      // Examine the excluded strips, not just the nearest element's distance.
      // An incomplete scan is a rejection, never permission to guess.
      const strips = [
        { x: b.x, y: b.y, width: Math.max(0, r.x - b.x), height: b.height },
        {
          x: r.x + r.width,
          y: b.y,
          width: Math.max(0, b.x + b.width - r.x - r.width),
          height: b.height,
        },
        { x: b.x, y: b.y, width: b.width, height: Math.max(0, r.y - b.y) },
        {
          x: b.x,
          y: r.y + r.height,
          width: b.width,
          height: Math.max(0, b.y + b.height - r.y - r.height),
        },
      ].filter((s) => s.width > 0 && s.height > 0);
      const intersects = (a: { x: number; y: number; width: number; height: number }) =>
        strips.some(
          (s) =>
            a.x < s.x + s.width &&
            a.x + a.width > s.x &&
            a.y < s.y + s.height &&
            a.y + a.height > s.y,
        );
      let visited = 0,
        blocked = false;
      const inspect = (node: Element) => {
        if (blocked || inside(target, node)) return;
        if (++visited > 12000) {
          blocked = true;
          return;
        }
        if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(node.tagName)) return;
        const bounds = rect(node);
        if (intersects(bounds) && visible(node)) {
          if (
            !inside(node, target) &&
            node.matches(
              'a[href],button,input:not([type="hidden"]),textarea,select,[contenteditable="true"],[role="button"],[role="tab"],[role="checkbox"],[role="radio"],[role="switch"],img,video,canvas,svg,iframe,object,embed',
            )
          ) {
            blocked = true;
            return;
          }
          // Generated content/background imagery cannot be called blank from text.
          if (getComputedStyle(node).backgroundImage !== 'none') {
            blocked = true;
            return;
          }
          for (const pseudo of ['::before', '::after']) {
            const style = getComputedStyle(node, pseudo);
            if (!['none', 'normal', '""', "''"].includes(style.content)) {
              blocked = true;
              return;
            }
          }
          for (const text of node.childNodes) {
            if (text.nodeType !== Node.TEXT_NODE || !text.textContent?.trim()) continue;
            const range = document.createRange();
            range.selectNodeContents(text);
            if ([...range.getClientRects()].some(intersects)) {
              blocked = true;
              return;
            }
          }
        }
        for (const child of node.children) inspect(child);
        if (node.shadowRoot) for (const child of node.shadowRoot.children) inspect(child);
      };
      inspect(document.body);
      return !blocked;
    };
    // A fitting parent must contain the entire rendered subtree, including siblings
    // of the starting hit. CSS overflow and offscreen descendants cannot be hidden
    // by a small parent rectangle. Cache the bounded walk across hit-test seeds.
    const rendered = (e: Element) => {
      for (let a: Element | null = e; a; a = parent(a)) {
        const style = getComputedStyle(a);
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.visibility === 'collapse' ||
          Number(style.opacity) === 0 ||
          fullyClipped(style)
        )
          return false;
      }
      return true;
    };
    const within = (
      r: ReturnType<typeof rect>,
      limit: ReturnType<typeof rect>,
      tolerance: number,
    ) =>
      r.x >= Math.max(0, limit.x - tolerance) &&
      r.y >= Math.max(0, limit.y - tolerance) &&
      r.x + r.width <= Math.min(innerWidth, limit.x + limit.width + tolerance) &&
      r.y + r.height <= Math.min(innerHeight, limit.y + limit.height + tolerance);
    const subtreeCache = new Map<Element, boolean>();
    const subtreeFits = (root: Element, skipRoot = false, limit = b) => {
      const cached = subtreeCache.get(root);
      if (!skipRoot && limit === b && cached !== undefined) return cached;
      let visited = 0;
      const inspect = (node: Element): boolean => {
        if (++visited > 2000) return false;
        if (!rendered(node) || ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(node.tagName))
          return true;
        const r = rect(node);
        if (
          !(skipRoot && node === root) &&
          r.width > 0 &&
          r.height > 0 &&
          !within(r, limit, options.maxEdgeMismatch)
        )
          return false;
        for (const text of node.childNodes) {
          if (text.nodeType !== Node.TEXT_NODE || !text.textContent?.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(text);
          if ([...range.getClientRects()].some((r) => !within(r, limit, options.maxEdgeMismatch)))
            return false;
        }
        const children = node.shadowRoot ? node.shadowRoot.children : node.children;
        return [...children].every(inspect);
      };
      const result = inspect(root);
      if (!skipRoot && limit === b) subtreeCache.set(root, result);
      return result;
    };
    const expansionAllowed = (r: ReturnType<typeof rect>) => {
      if (r.width * r.height > b.width * b.height * options.maxAreaRatio) return false;
      // Default expansion is area-based: 150% larger means 2.5x area. A caller
      // may opt into an additional pixel cap, but no hidden 24/32px cap applies.
      return (
        options.maxEdgeExpansion === undefined ||
        Math.max(
          b.x - r.x,
          b.y - r.y,
          r.x + r.width - b.x - b.width,
          r.y + r.height - b.y - b.height,
        ) <= options.maxEdgeExpansion
      );
    };
    const rootFits = (node: Element) => {
      const r = rect(node);
      if (
        !expansionAllowed(r) ||
        !within(r, { x: 0, y: 0, width: innerWidth, height: innerHeight }, 0)
      )
        return false;
      // The accepted parent is the expanded evidence region. Its children must
      // fit that region, not the original smaller vision box. Extraction owns relevance.
      return subtreeFits(node) || subtreeFits(node, true) || subtreeFits(node, false, r);
    };
    type Candidate = {
      element: Element;
      depth: number;
      bounds: ReturnType<typeof rect>;
      area: number;
      matchMethod: NonNullable<VisionBoxRead['matchMethod']>;
    };
    const contained = new Map<Element, Candidate>();
    for (const seed of seeds) {
      let latest: Candidate | undefined,
        depth = 0;
      for (let node: Element | null = seed; node && depth < 40; node = parent(node), depth++) {
        if (
          node === document.body ||
          node === document.documentElement ||
          !visible(node) ||
          !rootFits(node)
        )
          break;
        const bounds = rect(node);
        latest = {
          element: node,
          depth,
          bounds,
          area: bounds.width * bounds.height,
          matchMethod: 'contained-subtree',
        };
      }
      if (latest) {
        const previous = contained.get(latest.element);
        if (!previous || latest.depth < previous.depth) contained.set(latest.element, latest);
      }
    }
    // Keep the last fitting ancestor. Independent roots mean no single subtree
    // represents the requested box; do not silently drop another record/paragraph.
    const containedRoots = [...contained.values()].filter(
      (c) =>
        ![...contained.values()].some(
          (other) => other.element !== c.element && inside(other.element, c.element),
        ),
    );
    const containedChoice =
      containedRoots.length === 1 &&
      containedRoots[0].area / (b.width * b.height) >= 0.6 &&
      marginIsBlank(containedRoots[0].element, containedRoots[0].bounds)
        ? containedRoots[0]
        : undefined;
    const candidates = new Map<Element, Candidate>();
    const fallbackCandidates = new Map<
      Element,
      typeof candidates extends Map<Element, infer T> ? T : never
    >();
    for (const seed of seeds) {
      let depth = 0;
      for (let e: Element | null = seed; e && depth < 40; e = parent(e), depth++) {
        if (e === document.body || e === document.documentElement || !visible(e)) continue;
        const r = rect(e);
        if (!subtreeFits(e, true) && !subtreeFits(e, false, r)) continue;
        // Small vision localization errors may put an edge just outside the DOM
        // rectangle. Bound both absolute drift and missing proportion, while still
        // rejecting a large ancestor or a neighboring fragment of the target.
        const toleranceX = Math.min(options.maxEdgeMismatch, b.width * 0.12),
          toleranceY = Math.min(options.maxEdgeMismatch, b.height * 0.12);
        const shortfall = [
          Math.max(0, r.x - b.x),
          Math.max(0, r.y - b.y),
          Math.max(0, b.x + b.width - r.x - r.width),
          Math.max(0, b.y + b.height - r.y - r.height),
        ];
        const ordinary =
          shortfall[0] <= toleranceX &&
          shortfall[2] <= toleranceX &&
          shortfall[1] <= toleranceY &&
          shortfall[3] <= toleranceY;
        const overlapWidth = Math.max(
            0,
            Math.min(r.x + r.width, b.x + b.width) - Math.max(r.x, b.x),
          ),
          overlapHeight = Math.max(
            0,
            Math.min(r.y + r.height, b.y + b.height) - Math.max(r.y, b.y),
          );
        const overlap = (overlapWidth * overlapHeight) / (b.width * b.height);
        if (overlap < 0.6) continue;
        if (!expansionAllowed(r)) continue;
        const blankX = Math.min(options.maxBlankMargin, b.width * 0.12),
          blankY = Math.min(options.maxBlankMargin, b.height * 0.12);
        const blankAllowed =
          box.kind !== 'action' &&
          shortfall[0] <= blankX &&
          shortfall[2] <= blankX &&
          shortfall[1] <= blankY &&
          shortfall[3] <= blankY;
        const normal = overlap >= options.minOverlap && (ordinary || blankAllowed);
        const widthMatches =
          Math.abs(r.width - b.width) <= Math.max(options.maxEdgeMismatch, b.width * 0.12) &&
          Math.abs(r.x - b.x) <= Math.max(options.maxEdgeMismatch, b.width * 0.12);
        const heightMatches =
          Math.abs(r.height - b.height) <= Math.max(options.maxEdgeMismatch, b.height * 0.12) &&
          Math.abs(r.y - b.y) <= Math.max(options.maxEdgeMismatch, b.height * 0.12);
        if (!normal && !widthMatches && !heightMatches) continue;
        // Even a small excluded strip may contain another value or control.
        if (box.kind !== 'action' && shortfall.some((v) => v > 0) && !marginIsBlank(e, r)) continue;
        const pool = normal ? candidates : fallbackCandidates;
        const prev = pool.get(e);
        if (!prev || depth < prev.depth)
          pool.set(e, {
            element: e,
            depth,
            bounds: r,
            area: r.width * r.height,
            matchMethod: normal
              ? ordinary
                ? 'overlap'
                : 'blank-margin'
              : widthMatches
                ? 'width-fallback'
                : 'height-fallback',
          });
      }
    }
    // Axis fallback is considered only when every normal/blank-margin candidate failed.
    const ranked = [...(candidates.size ? candidates : fallbackCandidates).values()].sort(
      (a, b) => a.area - b.area || a.depth - b.depth,
    );
    let chosen: Candidate | undefined = containedChoice ?? ranked[0];
    // Existing slightly-larger/axis fallbacks must not return offscreen content.
    if (chosen && !within(chosen.bounds, { x: 0, y: 0, width: innerWidth, height: innerHeight }, 0))
      chosen = undefined;
    if (
      !containedChoice &&
      chosen &&
      ranked.some(
        (c) =>
          c.element !== chosen.element &&
          !inside(c.element, chosen.element) &&
          !inside(chosen.element, c.element),
      )
    )
      return {
        ...base,
        status: 'no-match',
        reason:
          'Multiple unrelated DOM regions fit this box; reobserve or split the target instead of guessing the closest.',
      };
    if (!chosen) {
      const nearby = [...new Set([...seeds, ...containedRoots.map((c) => c.element)])]
        .filter((e) => e !== document.body && e !== document.documentElement && visible(e))
        .map((e) => ({
          element: desc(e),
          box: rect(e),
          text: ((e as HTMLElement).innerText ?? '').slice(0, 180),
        }))
        .map((c) => {
          const inset = {
            x: Math.ceil(c.box.x) + 1,
            y: Math.ceil(c.box.y) + 1,
            width: Math.floor(c.box.x + c.box.width) - Math.ceil(c.box.x) - 2,
            height: Math.floor(c.box.y + c.box.height) - Math.ceil(c.box.y) - 2,
          };
          const requiresScroll = !within(
            c.box,
            { x: 0, y: 0, width: innerWidth, height: innerHeight },
            0,
          );
          return {
            ...c,
            requiresScroll,
            ...(!requiresScroll &&
            inset.width > 0 &&
            inset.height > 0 &&
            within(inset, { x: 0, y: 0, width: innerWidth, height: innerHeight }, 0)
              ? { insideBox: inset }
              : {}),
          };
        })
        .filter((c) => c.box.width * c.box.height <= b.width * b.height * 6)
        .sort((a, c) => {
          const d = (r: typeof b) =>
            Math.abs(r.x - b.x) +
            Math.abs(r.y - b.y) +
            Math.abs(r.width - b.width) +
            Math.abs(r.height - b.height);
          return d(a.box) - d(c.box);
        })
        .slice(0, 6);
      return {
        ...base,
        status: 'no-match',
        nearby,
        reason:
          'No single bounded subtree represents the vision box. Split visible sibling regions into separate capture boxes, or scroll to reveal a partially visible parent. Nearby requiresScroll candidates intentionally have no insideBox.',
      };
    }
    const e = chosen.element;
    const region = {
      x: Math.max(b.x, chosen.bounds.x),
      y: Math.max(b.y, chosen.bounds.y),
      right: Math.min(b.x + b.width, chosen.bounds.x + chosen.bounds.width),
      bottom: Math.min(b.y + b.height, chosen.bounds.y + chosen.bounds.height),
    };
    const checkPoints = [0.1, 0.5, 0.9]
      .flatMap((fx) =>
        [0.1, 0.5, 0.9].map((fy) => ({
          x: region.x + (region.right - region.x) * fx,
          y: region.y + (region.bottom - region.y) * fy,
        })),
      )
      .map((p) => ({ ...p, element: hit(p.x, p.y) }));
    const blocked = checkPoints.filter(
      (p) =>
        !inside(e, p.element) &&
        !(box.kind !== 'action' && transparentStretchedLink(p.element, e, p.x, p.y)),
    );
    if (blocked.length)
      return {
        ...base,
        status: 'occluded',
        element: desc(e),
        elementBox: chosen.bounds,
        reason: 'Some sampled points are covered by an element outside the matched region.',
        occluders: blocked.map((p) => ({
          x: p.x,
          y: p.y,
          element: p.element ? desc(p.element) : null,
        })),
      };
    // Avoid claiming DOM content for visual-only surfaces.
    if (['CANVAS', 'IMG', 'VIDEO', 'SVG'].includes(e.tagName.toUpperCase()))
      return {
        ...base,
        status: 'visual-only',
        element: desc(e),
        elementBox: chosen.bounds,
        reason: 'Visual content has no complete textual DOM equivalent.',
      };
    const controls: any[] = [];
    let controlCount = 0,
      hasShadow = false,
      hasFrame = false;
    walk(e, (n) => {
      if (n.shadowRoot) hasShadow = true;
      if (n.tagName === 'IFRAME') hasFrame = true;
      if (
        !visible(n) ||
        !n.matches(
          'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="checkbox"],[role="radio"],[role="switch"],[role="textbox"],[role="combobox"],[role="slider"],[role="spinbutton"]',
        )
      )
        return;
      const h = n as HTMLInputElement,
        type = n.getAttribute('type')?.toLowerCase() ?? null;
      if (type === 'hidden') return;
      controlCount++;
      if (controls.length >= options.maxControls) return;
      const label =
        n.getAttribute('aria-label') ?? [...(h.labels ?? [])].map((l) => l.innerText).join(' ');
      const referenced = n
        .getAttribute('aria-labelledby')
        ?.split(/\s+/)
        .map(
          (id) => (n.getRootNode() as Document | ShadowRoot).getElementById(id)?.textContent ?? '',
        )
        .join(' ');
      const item: any = {
        ...desc(n),
        type,
        name: n.getAttribute('name'),
        label: referenced || label || null,
        box: rect(n),
        disabled: 'disabled' in n ? !!h.disabled : n.getAttribute('aria-disabled') === 'true',
        readOnly: 'readOnly' in n ? !!h.readOnly : null,
      };
      if (type === 'password') {
        item.value = '[REDACTED]';
        item.redacted = true;
      } else if (type === 'file')
        item.files = [...(h.files ?? [])].map((f) => ({
          name: f.name,
          size: f.size,
          type: f.type,
        }));
      else if (n.tagName === 'SELECT') {
        const s = n as HTMLSelectElement;
        item.value = s.value;
        item.selectedOptions = [...s.selectedOptions].map((o) => ({
          value: o.value,
          label: o.label,
        }));
      } else if (['INPUT', 'TEXTAREA'].includes(n.tagName)) item.value = h.value;
      else
        item.value = (n as HTMLElement).isContentEditable
          ? (n as HTMLElement).innerText
          : (n.getAttribute('aria-valuetext') ??
            n.getAttribute('aria-valuenow') ??
            (n as HTMLElement).innerText);
      if (type === 'checkbox' || type === 'radio') {
        item.checked = h.checked;
        item.indeterminate = h.indeterminate;
      }
      const checked = n.getAttribute('aria-checked');
      if (checked !== null) item.ariaChecked = checked;
      controls.push(item);
    });
    let text = (e as HTMLElement).innerText ?? '';
    // innerText on the host may omit its open shadow text; read rendered leaf text
    // separately only in that case. Preserve control values in their own records.
    if (hasShadow) {
      const pieces: string[] = [];
      walk(e, (n) => {
        if (!visible(n) || ['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(n.tagName)) return;
        for (const node of n.childNodes)
          if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim())
            pieces.push(node.textContent.trim());
      });
      text = pieces.join('\n');
    }
    const textTruncated = text.length > options.maxTextChars;
    // Diagnostic HTML is stored separately from model input. Live form state is
    // authoritative in controls; cloned attributes can contain old default values.
    const clone = e.cloneNode(true) as Element;
    const scrub = (node: Element) => {
      if (node.matches('input[type="password"],input[type="hidden"]'))
        node.removeAttribute('value');
    };
    scrub(clone);
    for (const n of clone.querySelectorAll('*')) scrub(n);
    for (const n of clone.querySelectorAll('script,noscript')) n.remove();
    const html = clone.outerHTML;

    return {
      ...base,
      status: hasFrame ? 'partial-frame' : 'matched',
      element: desc(e),
      elementBox: chosen.bounds,
      ancestorDepth: chosen.depth,
      areaRatio: chosen.area / (b.width * b.height),
      matchMethod: chosen.matchMethod,
      text: text.slice(0, options.maxTextChars),
      html: html.slice(0, 200000),
      htmlTruncated: html.length > 200000,
      controls,
      controlCount,
      truncated: textTruncated || controlCount > controls.length,
      limitations: [
        ...(hasFrame ? ['Iframe contents were not read.'] : []),
        'Geometry match is not semantic proof; no assertion verdict. Occlusion is sampled, not exhaustive. Same-position content changes since the screenshot require caller freshness handling.',
      ],
      alternatives: ranked
        .slice(1, 4)
        .filter((c) => !inside(c.element, e) && !inside(e, c.element))
        .map((c) => ({ element: desc(c.element), box: c.bounds })),
    };
  });
  return { status: 'read', geometry, reads, readAt: new Date().toISOString() };
}
/** Match and read ALL regions in one synchronous browser evaluation before a mutation.
 * Does not click, alter attributes, or call an AI. Caller decides how to handle gaps.
 */
export async function readVisionBoxes(
  page: Page,
  boxes: VisionBox[],
  screenshot: ScreenshotGeometry,
  options?: BoxReadOptions,
) {
  return page.evaluate<ReturnType<typeof readVisionBoxesInBrowser>>(
    '(()=>{const __name=(fn)=>fn;return (' +
      readVisionBoxesInBrowser.toString() +
      ')(' +
      JSON.stringify({ boxes, screenshot, options }) +
      ');})()',
  );
}
