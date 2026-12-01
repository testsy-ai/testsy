/** Only the final assistant message is an executable decision. */
export function decisionText(output: any[]): string {
  const messages = output.filter((o) => o.type === 'message' && o.role === 'assistant');
  const final =
    messages.filter((o) => o.phase === 'final_answer').at(-1) ??
    messages.filter((o) => !o.phase).at(-1);
  if (!final) return '';
  return (final.content ?? [])
    .filter((c: any) => c.type === 'output_text')
    .map((c: any) => c.text)
    .join('');
}
