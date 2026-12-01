/** Running the command-line tools file inspection may use (when installed), and the shape of what an inspection returns. */
import { execFile } from 'node:child_process';

export const TEXT_PREVIEW = 1200;

export const run = (cmd: string, args: string[], timeoutMs = 20000, maxBuffer = 8_000_000) =>
  new Promise<string>((ok, fail) =>
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer, encoding: 'utf8' }, (e, out) =>
      e ? fail(e) : ok(out),
    ),
  );

export const toolCache = new Map<string, Promise<boolean>>();

/** True when a command-line tool is installed (pdftotext, pdfinfo, pdftoppm, ffprobe, ffmpeg). */
export const hasTool = (name: string) => {
  let p = toolCache.get(name);
  if (!p) {
    p = run(name, ['-v'], 5000).then(
      () => true,
      (e: any) => e?.code !== 'ENOENT',
    );
    toolCache.set(name, p);
  }
  return p;
};

export type Table = {
  name?: string;
  header: string[];
  rows: string[][];
  rowCount: number;
  columnCount: number;
  truncated: boolean;
};

export type FileContent = {
  text?: string;
  tables?: Table[];
  entries?: { name: string; bytes: number; compressed: number }[];
  slides?: string[];
  pdfPages?: number;
};
