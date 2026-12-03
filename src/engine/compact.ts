/** The short forms of a step's receipt and of a trace entry that the controller is shown for earlier turns. */
export const pathOf = (u?: string) => {
  try {
    return u ? new URL(u).pathname + new URL(u).search.slice(0, 60) : u;
  } catch {
    return u;
  }
};

// Model-facing receipt: outcome facts only. Readiness diagnostics, boxes and full URLs stay in trace.json.
export const compactReceipt = (r: any, full: boolean) => {
  if (!r) return undefined;
  const out: any = { dispatched: r.dispatched };
  if (r.error) out.error = String(r.error).slice(0, 160);
  if (r.hint) out.hint = r.hint;
  if (r.navigated) out.navigated = true;
  if (r.newTab) out.newTab = true;
  if (r.urlAfter && (r.navigated || r.newTab || full)) out.urlAfter = pathOf(r.urlAfter);
  if (r.input?.committed) out.committed = true;
  if (r.input?.via) out.uploaded = r.input.files + ' file(s) via ' + r.input.via;
  if (r.input?.scroll) out.scroll = r.input.scroll; // where a scroll landed: top, range (px), at (fraction)
  if (r.retry)
    out.retry = {
      trigger: r.retry.trigger,
      via: r.retry.attempts
        ?.map((a: any) => a.via + (a.effect ? ':effect' : a.error ? ':error' : ':none'))
        .join(' > '),
      ...(r.retry.ok ? { recovered: true } : {}),
      ...(r.retry.effect ? { effect: r.retry.effect } : {}),
    };
  if (r.retry?.effect) out.effect = r.retry.effect;
  if (r.resolvedRef) out.resolvedRef = r.resolvedRef;
  if (r.modality) out.modality = r.modality;
  if (r.canvas) out.canvas = r.canvas;
  if (r.dialogs?.length)
    out.dialogs = r.dialogs.map((d: any) =>
      d.kind === 'dialog'
        ? d.type +
          ' dialog' +
          (d.message ? ': ' + d.message.slice(0, 80) : '') +
          ' (' +
          d.handled +
          (d.answer !== undefined ? ' with "' + String(d.answer).slice(0, 60) + '"' : '') +
          ')'
        : d.kind + (d.message ? ': ' + d.message.slice(0, 80) : ''),
    );
  if (r.tabClosed)
    out.tabClosed = 'the page closed its own tab; the run continues on tab ' + r.activeTab;
  if (r.permissions) out.permissions = r.permissions; // V12
  if (full) {
    if (r.target)
      out.target = {
        tag: r.target.tag,
        text: (r.target.text ?? '').slice(0, 60),
        ...(r.target.canvas ? { canvas: true } : {}),
        ...(r.target.stale ? { stale: true } : {}),
      };
    if (r.elementAfter && !r.elementAfter.stale)
      out.elementAfter = {
        text: (r.elementAfter.text ?? '').slice(0, 60),
        value: r.elementAfter.value,
        checked: r.elementAfter.checked,
        expanded: r.elementAfter.expanded,
        visible: r.elementAfter.visible,
      };
    else if (r.elementAfter?.stale) out.elementAfter = 'stale (page changed)';
    if (r.readiness)
      out.readiness = r.readiness.quiet
        ? 'quiet'
        : r.readiness.timedOut
          ? 'still-loading (' + (r.readiness.pendingRequests ?? 0) + ' pending requests)'
          : 'settling';
  }
  return out;
};

export const compactTrace = (t: any, full = true) => ({
  id: t.id,
  op: t.op,
  action:
    t.action?.type === 'drag_ref'
      ? {
          ...t.action,
          to: Object.fromEntries(
            Object.entries(t.action.to ?? {}).filter(([k]) => !k.endsWith('Sig')),
          ),
        }
      : t.action,
  description: t.intent?.description ?? t.caption,
  ...(full ? { intent: t.intent } : {}),
  requirements: t.requirements,
  status: t.status,
  ...(t.error ? { error: String(t.error).slice(0, 160) } : {}),
  receipt: compactReceipt(t.receipt, full),
  before: t.before,
  after: t.after,
  ...(t.verification?.checkpoint ? { checkpoint: true } : {}),
  ...(t.effect ? { effect: t.effect.assessment } : {}),
});
