/** Short captions for verdicts and changes, as the report and the video show them. */
export function isLayoutChange(change: any): boolean {
  if (change.kind === 'layout_changed') return true;
  if (!change.expected?.target?.rect || !change.actual?.target?.rect) return false;
  const project = (v: any) => ({ ...v, target: { ...v.target, rect: null } });
  return (
    JSON.stringify(project(change.expected)) === JSON.stringify(project(change.actual)) &&
    JSON.stringify(change.expected.target.rect) !== JSON.stringify(change.actual.target.rect)
  );
}
export function verdictCaption(result: any) {
  if (result.status === 'passed') return 'Test passed — all required checks verified';
  if (result.replay?.reason === 'layout_evidence_unavailable')
    return 'Test failed — layout evidence could not be captured; no functional defect established';
  if (result.category === 'baseline_changed')
    return result.replay?.changes?.some(isLayoutChange)
      ? 'Layout check failed — remaining functional checks were not executed'
      : 'Strict replay stopped — monitored baseline changed or target could not be resolved';
  if (result.verification?.coverageComplete === false)
    return 'Test failed — final requirement coverage was not confirmed';
  return 'Test failed — required checks did not all pass';
}
