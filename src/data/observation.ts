/** An observation of a page as the engine records it, and the keys it matches elements by. Plain data: no browser here. */
/** DOM-first observation. The engine assigns refs (e1, e2…) to rendered
 * elements and keeps them stable for the lifetime of the document. The model
 * only ever names a ref; it never supplies selectors, code or coordinates.
 * Hidden elements (display:none, visibility:hidden, zero size, decorative or
 * modal-background aria-hidden text) are excluded; screen-reader-only text is flagged. Offscreen-but-rendered elements are included with inViewport=false,
 * so finding text does not require scrolling and looking.
 */
export type ElementSignature = {
  id?: string;
  classes?: string[];
  testid?: string;
  attrName?: string;
  type?: string;
};

export type ObservedElement = {
  ref: string;
  tag: string;
  role: string | null;
  name: string;
  text: string;
  value?: string;
  href?: string;
  state?: string[];
  box: { x: number; y: number; width: number; height: number };
  inViewport: boolean;
  occluded?: boolean;
  interactive: boolean;
  frame?: string;
  landmark?: string;
  group?: string;
  sig?: ElementSignature;
  ordinal?: number;
  anchorIndex?: number;
};

export type PageObservation = {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  scroll: { x: number; y: number };
  documentHeight: number;
  dialogs: { ref: string; name: string }[];
  elements: CompactElement[];
  truncation: {
    listed: number;
    total: number;
    omitted: number;
    omittedInteractive: number;
    note: string;
  };
  canvases: number;
  canvasCoverage: number;
  iframes: number;
  shadowRoots: number;
  nativeSelects: number;
};

/** Canvas-dominant pages need vision: a canvas covers a meaningful share of the viewport, or almost nothing is addressable in the DOM. */
export function needsVision(
  o: Pick<PageObservation, 'canvasCoverage' | 'elements' | 'truncation'>,
) {
  const interactive = o.elements.filter((e) => (e as any).interactive).length;
  return (
    o.canvasCoverage >= 0.1 || o.truncation.total < 4 || (o.canvasCoverage > 0 && interactive < 3)
  );
}

/** Observation offered to the model. Text budget is explicit; truncation is
 * reported and never treated as absence. Interactive elements in the viewport
 * come first, then viewport text, then the rest in document order.
 */
export /** Structural key used for ordinals and warm matching: same tag/role/classes/landmark. */
const structureKey = (e: ObservedElement) =>
  [e.tag, e.role ?? '', (e.sig?.classes ?? []).join('.'), e.landmark ?? '', e.frame ?? ''].join(
    '|',
  );

/** Class-free anchor: same tag/role inside the same labelled group and landmark. Generated class names change
 * between builds/visits, so warm matching also records the element's position among these (document order). */
export const anchorKey = (
  e: Pick<ObservedElement, 'tag' | 'role' | 'group' | 'landmark' | 'frame'>,
) => [e.tag, e.role ?? '', e.group ?? '', e.landmark ?? '', e.frame ?? ''].join('|');

/** Model-facing element record: same facts, fewer bytes. `at` is [x,y,w,h] in document pixels;
 * only true flags are present (offscreen, interactive, occluded); href keeps path+query only. */
export type CompactElement = {
  ref: string;
  tag: string;
  role?: string;
  name?: string;
  text: string;
  value?: string;
  href?: string;
  state?: string[];
  group?: string;
  landmark?: string;
  frame?: string;
  at: [number, number, number, number];
  offscreen?: true;
  interactive?: true;
  occluded?: true;
  matchScore?: number;
};
