/** Giving files to the page. */
import { type ElementHandle } from 'playwright';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { mimeOf } from '../files/inspect.js';
import {} from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';

// Drop files on a drop zone that has no file input: a DataTransfer with the files, then dragenter/dragover/drop.
export const dropFiles = async (
  run: BrowserSession,
  el: ElementHandle<Element>,
  paths: string[],
) => {
  const files = [];
  let total = 0;
  for (const p of paths) {
    const b = await readFile(p);
    total += b.length;
    if (total > 60_000_000)
      throw Error(
        'Files too large to drop (over 60 MB together); use a file input or a smaller file',
      );
    files.push({
      name: basename(p).replace(/^[0-9a-f]{10}-/, ''),
      type: mimeOf(basename(p)),
      b64: b.toString('base64'),
    });
  }
  const dt = await run.page!.evaluateHandle((fs: any[]) => {
    const d = new DataTransfer();
    for (const f of fs) {
      const bin = atob(f.b64);
      const u = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
      d.items.add(new File([u], f.name, { type: f.type }));
    }
    return d;
  }, files);
  try {
    for (const type of ['dragenter', 'dragover', 'drop'])
      await el.dispatchEvent(type, { dataTransfer: dt });
  } finally {
    await dt.dispose();
  }
};
