// Test files on the device: the files a test supplies for upload steps ("attach a photo", "import the CSV") are put
// where apps' pickers look before the run — Android: Download/ (every file) and Pictures/ (images), indexed by the media
// scanner so galleries and the photo picker list them; iOS Simulator: photos and videos into the Photos library (other
// file types cannot be placed in the Files app from outside; recorded as not placed).
import path from 'node:path';
import { run } from '../util/exec.js';

const IMAGE = /\.(jpe?g|png|gif|heic|webp)$/i,
  VIDEO = /\.(mp4|mov|m4v)$/i;
export type PlacedFile = { name: string; where: string | null; note?: string };

export async function placeFiles(
  platform: 'ios' | 'android',
  deviceId: string,
  files: string[],
  log: (m: string) => void,
): Promise<PlacedFile[]> {
  const out: PlacedFile[] = [];
  for (const f of files) {
    const name = path.basename(f);
    if (platform === 'android') {
      const dirs = [
        '/sdcard/Download',
        ...(IMAGE.test(name) || VIDEO.test(name) ? ['/sdcard/Pictures'] : []),
      ];
      let ok = false;
      for (const d of dirs) {
        const r = await run('adb', ['-s', deviceId, 'push', f, `${d}/${name}`], {
          timeoutMs: 120_000,
        });
        if (r.code === 0) {
          ok = true;
          await run(
            'adb',
            [
              '-s',
              deviceId,
              'shell',
              'am',
              'broadcast',
              '-a',
              'android.intent.action.MEDIA_SCANNER_SCAN_FILE',
              '-d',
              `file://${d}/${name}`,
            ],
            { timeoutMs: 15_000 },
          );
        }
      }
      out.push({
        name,
        where: ok ? dirs.join(' + ') : null,
        ...(ok ? {} : { note: 'adb push failed' }),
      });
    } else if (IMAGE.test(name) || VIDEO.test(name)) {
      const r = await run('xcrun', ['simctl', 'addmedia', deviceId, f], { timeoutMs: 120_000 });
      out.push({
        name,
        where: r.code === 0 ? 'Photos library' : null,
        ...(r.code === 0 ? {} : { note: r.stderr.trim().slice(0, 120) }),
      });
    } else
      out.push({
        name,
        where: null,
        note: 'iOS Simulator: only photos and videos can be placed (Photos library)',
      });
  }
  if (out.length)
    log(
      `test files: ${out.map((p) => `${p.name} → ${p.where ?? `not placed (${p.note})`}`).join('; ')}`,
    );
  return out;
}
