// How a run starts: the app launched by the engine (retried while the emulator's adb link settles after an install), or,
// for a step of a test file, the screen the test brought the app to. Either way the run's first step, step-00.
import type { ActionReceipt, Surface } from '../surface.js';
import type { MobileRequest } from '../run/request.js';
import type { StepRecord } from '../run/result.js';

/** The app launched; the emulator's adb transport can report "device offline" for a few seconds right after the
 *  reset's install even though get-state said "device", so the launch is retried before the device counts as unavailable. */
export async function launchWithRetries(
  s: Surface,
  req: MobileRequest,
  log: (m: string) => void,
): Promise<ActionReceipt> {
  const launch = () =>
    s.act({
      kind: 'launch',
      appId: req.appId,
      reset: false,
      permissions: req.launch.permissions,
      args: req.launch.args,
      env: req.launch.env,
      extras: req.launch.extras,
      activity: req.launch.activity,
    });
  let r = await launch();
  for (
    let attempt = 1;
    !r.applied && /offline|unreachable|not found|no devices/i.test(r.error ?? '') && attempt <= 4;
    attempt++
  ) {
    log(`launch: ${r.error?.slice(0, 80)} — retrying in 5 s (${attempt}/4)`);
    await new Promise((res) => setTimeout(res, 5000));
    r = await launch();
  }
  return r;
}

/** step-00: the launch, or the screen the test is on (warm locks skip it either way). */
export const startStep = (attached: boolean): StepRecord => ({
  id: 'step-00',
  index: 0,
  kind: 'act',
  label: attached ? 'start: the screen the test is on' : 'launch',
  status: 'done',
  requirements: [],
  action: { kind: 'launch' },
  at: new Date().toISOString(),
  ms: 0,
});

/** The screen the test opened, arrived: two reads of it alike, 250 ms apart (at most eight reads). A test file's step
 *  replayed from its recording acts at once otherwise, and a long press during the screen's slide-in was dropped (e2e's
 *  Gestures replay). */
export async function heldStill(s: Surface): Promise<void> {
  let prev = '';
  for (let k = 0; k < 8; k++) {
    const key = (await s.observe()).screenKey;
    if (key === prev) return;
    prev = key;
    await new Promise((r) => setTimeout(r, 250));
  }
}
