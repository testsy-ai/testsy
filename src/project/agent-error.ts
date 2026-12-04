/** What an agent step logs, and the error an agent step fails with: shared by the browser and the device agents. */
export interface StepLog {
  kind: 'act' | 'assert' | 'extract' | 'waitFor' | 'step';
  text: string;
  status: 'passed' | 'failed';
  /** act: how it was done. */
  how?: 'code' | 'replay' | 'agent' | 'healed';
  reason?: string;
  actions?: string[];
  proof?: string;
  ms: number;
}

export class AgentError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'ASSERT_FAILED'
      | 'ASSERT_BLOCKED'
      | 'ACT_FAILED'
      | 'REPLAY_STALE'
      | 'REPLAY_MISSING'
      | 'EXTRACT_FAILED'
      | 'WAIT_TIMEOUT',
  ) {
    super(message);
    this.name = 'AgentError';
  }
}
