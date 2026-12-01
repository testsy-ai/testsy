/** Screenshot statistics of a run, for its timing report. Plain data: no browser here. */
/** Per-run screenshot statistics (read by the engine's timing report). */
export const screenshotStats = {
  playwright: 0,
  cdp: 0,
  retries: 0,
  fontWaits: 0,
  errors: [] as string[],
};
