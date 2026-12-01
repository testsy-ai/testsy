/** What the live view of a run reports. Plain data: no browser here. */
export type LiveStats = {
  frames: number;
  sent: number;
  dropped: number;
  failed: number;
  bytes: number;
  lastError: string | null;
  stopped: boolean;
  idleSends: number;
  steps: number;
  stepsFailed: number;
};
