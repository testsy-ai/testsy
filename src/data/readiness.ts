/** What a readiness check reports about a page. Plain data: no browser here. */
export type ReadinessOptions = {
  timeoutMs?: number;
  minWaitMs?: number;
  quietMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
};

export type ReadinessSnapshot = {
  quiet: boolean;
  elapsedMs: number;
  remainingMs: number;
  pendingRequests: number;
  priorPendingRequests: number;
  domQuietMs: number | null;
  networkQuietMs: number;
  readyState: string | null;
  busyElements: number | null;
  finiteAnimations: number | null;
  signalsFresh: boolean;
  signalsObservedAtMs: number | null;
  timedOut: boolean;
  bounded: true;
  errors: string[];
};

export type ReadinessReceipt = ReadinessSnapshot & { waitedMs: number; additionalWaitMs: number };
