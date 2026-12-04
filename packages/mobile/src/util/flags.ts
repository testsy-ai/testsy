// Switches for work under trial. Each is read from the engine's environment, or baked into a bench bundle
// for runs through the fleet, where a job cannot set the engine's environment.
declare const __QA_BUILD_ANDROID_INPUT__: string | undefined;
/** How plain taps and typed text reach an Android device: 'maestro' (a flow per action: it finds the element again and
 *  waits for the screen to settle, 2.5-4 s a tap and 7-11 s a typed field on run-android-01) or 'adb' (the input
 *  command at the place the engine already knows, about 25 ms; the engine's own settle wait and screen read follow as
 *  they do today). Reading the screen stays with Maestro either way. A/B: docs/android-input-ab-2026-11-13.md. */
export function androidInput(env: NodeJS.ProcessEnv = process.env): 'maestro' | 'adb' {
  const v = (
    env.QA_ANDROID_INPUT ??
    (typeof __QA_BUILD_ANDROID_INPUT__ === 'string' ? __QA_BUILD_ANDROID_INPUT__ : '')
  )
    .trim()
    .toLowerCase();
  return v === 'adb' ? 'adb' : 'maestro';
}

/** How the tester aims at a target the element list does not have: 'box' (the target's bounding box in pixels of the
 *  attached screenshot, tapped at its centre; the screenshot is sent clean, and the numbered grid only when a drag,
 *  stroke or pinch by cells asks for it) or 'grid' (the earlier way: every such screenshot carries the 6 × 12 grid and
 *  a tap is a cell's centre). Test: docs/point-vs-grid-2026-11-13.md. */
export function tapMode(env: NodeJS.ProcessEnv = process.env): 'box' | 'grid' {
  return (env.QA_TAP_MODE ?? '').trim().toLowerCase() === 'grid' ? 'grid' : 'box';
}
