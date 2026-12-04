// Where each finger goes during an action, for the review video: a tap is one point, a double tap two touches 0.18 s
// apart, a long press a finger resting, a drag / slide / swipe one moving finger, a pinch or rotate two. Positions are
// percent of the screen; times are ms after the finger lands. The paths follow the drivers' real timing (hold, then move).
import {
  dragStart,
  edgeSwipePoints,
  twoFingerPaths,
  pointOf,
  dragEnd,
  sliderFraction,
  slidePoint,
  type Action,
  type Observation,
  type UiNode,
} from '../surface.js';

export type TrailPoint = { dt: number; x: number; y: number };
/** One finger: its positions over time (a single point = a tap). */
export type FingerPath = TrailPoint[];

/** The fingers of an action on this observation (empty for actions without touch). */
export function fingerPaths(
  a: Action,
  obs: Observation,
  node: (r: string) => UiNode,
): FingerPath[] {
  const v = obs.viewport,
    pc = (p: { x: number; y: number }) => ({ x: (100 * p.x) / v.w, y: (100 * p.y) / v.h });
  const at = (p: { x: number; y: number }, dt: number): TrailPoint => ({ dt, ...pc(p) });
  /** Straight moves through points, each segment taking time in proportion to its length. */
  const through = (pts: Array<{ x: number; y: number }>, t0: number, ms: number): TrailPoint[] => {
    const len = pts.slice(1).map((p, i) => Math.hypot(p.x - pts[i]!.x, p.y - pts[i]!.y)),
      total = len.reduce((s, x) => s + x, 0) || 1;
    let t = t0;
    return [
      at(pts[0]!, t0),
      ...pts.slice(1).map((p, i) => {
        t += (ms * len[i]!) / total;
        return at(p, t);
      }),
    ];
  };
  switch (a.kind) {
    case 'tap':
    case 'tapAt': {
      const p =
        a.kind === 'tap' ? pointOf({ ref: a.ref }, v, node) : pointOf({ x: a.x, y: a.y }, v, node);
      return a.double
        ? [[at(p, 0)], [at(p, 180)]]
        : a.long
          ? [[at(p, 0), at(p, 800)]]
          : [[at(p, 0)]];
    }
    case 'slide': {
      const n = node(a.ref),
        from = slidePoint(n.bounds, sliderFraction(n) ?? 0.5),
        to = slidePoint(n.bounds, a.to);
      return [through([from, to], 0, 900)];
    }
    case 'drag': {
      const p1 = dragStart(a, v, node),
        pts = [p1, ...(a.via ?? []).map((p) => pointOf(p, v, node)), dragEnd(a, v, node)];
      return [
        a.hold
          ? [at(p1, 0), ...through(pts, 1000, 1000)]
          : through(pts, 0, a.via?.length ? 1200 : 600),
      ];
    }
    case 'pinch': {
      const c = a.at ? pointOf(a.at, v, node) : { x: v.w / 2, y: v.h / 2 },
        area = a.at && 'ref' in a.at ? node(a.at.ref).bounds : undefined;
      return twoFingerPaths(c, v, a.zoom, a.degrees ?? 0, area, 12).map((p) =>
        p.map((q, i) => at(q, (600 * i) / 12)),
      );
    }
    case 'edgeSwipe': {
      const p = edgeSwipePoints(a.edge, v);
      return [
        through(
          [
            { x: p.x1, y: p.y1 },
            { x: p.x2, y: p.y2 },
          ],
          0,
          300,
        ),
      ];
    }
    case 'swipe': {
      const b = a.ref ? node(a.ref).bounds : { x: 0, y: 0, w: v.w, h: v.h },
        cx = b.x + b.w / 2,
        cy = b.y + b.h / 2,
        dx = b.w * 0.3,
        dy = b.h * 0.2;
      const [s, e] =
        a.direction === 'up'
          ? [
              { x: cx, y: cy + dy },
              { x: cx, y: cy - dy },
            ]
          : a.direction === 'down'
            ? [
                { x: cx, y: cy - dy },
                { x: cx, y: cy + dy },
              ]
            : a.direction === 'left'
              ? [
                  { x: cx + dx, y: cy },
                  { x: cx - dx, y: cy },
                ]
              : [
                  { x: cx - dx, y: cy },
                  { x: cx + dx, y: cy },
                ];
      return [through([s, e], 0, 400)];
    }
    default:
      return [];
  }
}
