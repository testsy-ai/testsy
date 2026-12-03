/** The controller's memory of earlier turns: a short record per turn and a journal line, kept so the prompt's start stays the same. */
import { type ControllerTurn } from './request.js';

export const shortJson = (v: any, n: number) => {
  const t = JSON.stringify(v) ?? '';
  return t.length > n ? t.slice(0, n) + '…' : t;
};

/** Journal memory (the only controller memory since 2026-10-07): the controller sees the last JOURNAL_KEEP exchanges
 * in full and every earlier turn as one journal line. Each turn is a compact record (turn, observation id/url/title,
 * vision flag, short feedback) plus, for the current turn only, the full observation. The provider showed no
 * partial-prefix cache reuse, so a flat input beats an append-only transcript. */
export function turnRecord(t: { observation: string; user: any }) {
  const u = t.user ?? {},
    fb = u.feedback;
  return {
    turn: u.turn,
    observation: { id: t.observation, url: u.observation?.url, title: u.observation?.title },
    ...(u.visionActive ? { vision: u.visionReason } : {}),
    ...(u.mode ? { mode: u.mode } : {}),
    feedback:
      fb == null
        ? null
        : JSON.stringify(fb).length <= 600
          ? fb
          : { operation: fb.operation, summary: shortJson(fb, 500) },
  };
}

export function journalLine(t: ControllerTurn) {
  const d = t.assistant ?? {},
    n = d.next ?? {};
  const what =
    n.type === 'act'
      ? n.type + ' ' + shortJson(n.browser, 120)
      : n.type === 'batch'
        ? 'batch of ' + (n.operations?.length ?? 0)
        : n.type === 'find'
          ? 'find ' + JSON.stringify(n.query)
          : (n.type ?? 'invalid');
  const said = d.state
    ? `prev effect ${d.state.previousActionEffect ?? '?'}: ${String(d.state.effectEvidence ?? '').slice(0, 140)}`
    : `note: ${String(d.note ?? '').slice(0, 140)}`; // act mode's lean decision
  return `${t.observation} ${t.user?.observation?.url ?? ''} | ${what} | ${said}`;
}

export const JOURNAL_KEEP = 3;

export function conversationFor(
  turns: ControllerTurn[],
  current: { observation: string; user: any },
) {
  const folded = Math.max(0, turns.length - JOURNAL_KEEP);
  return {
    journal: turns.slice(0, folded).map(journalLine),
    turns: turns.slice(folded).map((t) => ({ user: turnRecord(t), assistant: t.assistant })),
    currentRecord: turnRecord(current),
  };
}
