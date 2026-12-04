/**
 * The live view of a run (frames and steps posted to a watcher) belongs to the hosted service; this package has none.
 * `liveConfig` is always null, so `MobileLive` is never built.
 */
export function liveConfig(): { url: string; token: string; fps: number } | null {
  return null;
}
export async function pngFileToJpeg(_file: string, _maxHeight?: number): Promise<Buffer | null> {
  return null;
}
export class MobileLive {
  readonly stats = {
    frames: 0,
    sent: 0,
    dropped: 0,
    failed: 0,
    bytes: 0,
    steps: 0,
    lastError: null as string | null,
  };
  constructor(_o: unknown) {
    throw new Error('the live view is part of the hosted service, not this package');
  }
  setDevice(_deviceId: string): void {}
  start(): void {}
  async around<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }
  tapAt(_x: number, _y: number, _kind: string): void {}
  async step(_meta: unknown, _checks: unknown, _jpeg: Buffer | null): Promise<void> {}
  async stop(_final?: unknown): Promise<void> {}
}
