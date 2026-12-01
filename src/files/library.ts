/** The QA file library: synthetic files a test can upload (photos, documents, spreadsheets, deliberately bad files). */
// QA file library: synthetic test files (photos, videos, audio, CSV, Excel, PDF, Word, ZIP, deliberately bad files)
// that a test can upload when its request needs "a photo", "a CSV of contacts" or "a file that is too large".
// Files live in fixtures/qa-files (repository, local runs) or /opt/qa/files (container image rt4+), described by
// library.json. Large files are generated on first use into a cache directory instead of being stored.
import { readFile, stat, mkdir, writeFile, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import sharp from 'sharp';

export type LibraryEntry = {
  name: string;
  kind: string;
  description: string;
  use: string[];
  bytes?: number;
  sha256?: string;
  generate?: { type: string; [k: string]: unknown };
  [k: string]: unknown;
};
export type Library = { dir: string; files: LibraryEntry[] };

/** Request words that make the library relevant: the controller sees the catalogue only then. */
export const UPLOAD_HINT =
  /\b(upload(s|ed|ing)?|attach(es|ed|ing|ment|ments)?|import(s|ed|ing)?|drag(ged|ging)? (and|&|n) drop|drop (a |the |an )?(file|image|photo|video)|choose (a |the |an )?file|select (a |the |an )?file|browse for|file (input|picker|chooser)|profile (photo|picture|image)|avatar|cover (photo|image))\b/i;

export function libraryDir() {
  const candidates = [
    process.env.QA_FILES_DIR,
    resolve('fixtures/qa-files'),
    fileURLToPath(new URL('../../fixtures/qa-files', import.meta.url)),
    '/opt/qa/files',
  ].filter((d): d is string => !!d);
  return candidates.find((d) => existsSync(join(d, 'library.json'))) ?? null;
}
let cached: Promise<Library | null> | undefined;
export function loadLibrary(): Promise<Library | null> {
  cached ??= (async () => {
    const dir = libraryDir();
    if (!dir) return null;
    const j = JSON.parse(await readFile(join(dir, 'library.json'), 'utf8'));
    return { dir, files: [...(j.files ?? []), ...(j.generated ?? [])] as LibraryEntry[] };
  })();
  return cached;
}
/** Compact catalogue line for the controller. */
export const catalogueItem = (e: LibraryEntry, index: number) => ({
  file: index,
  name: e.name,
  kind: e.kind,
  description: e.description,
  ...(e.use.includes('negative') ? { negative: true } : {}),
});

/** Absolute path of a library file, generating it first when it is a generated entry. */
export async function materialize(lib: Library, e: LibraryEntry): Promise<string> {
  if (!e.generate) {
    const p = join(lib.dir, e.name);
    await stat(p);
    return p;
  }
  const dir = join(process.env.QA_FILES_CACHE ?? join(tmpdir(), 'qa-files-cache'));
  await mkdir(dir, { recursive: true });
  const key = createHash('sha256').update(JSON.stringify(e.generate)).digest('hex').slice(0, 10);
  const path = join(dir, key + '-' + e.name);
  if (existsSync(path)) return path;
  const g = e.generate as any;
  let bytes: Buffer;
  if (g.type === 'noise-jpeg') bytes = await noiseJpeg(g.width, g.height, g.quality);
  else if (g.type === 'noise-pdf')
    bytes = jpegPdf(await noiseJpeg(g.width, g.height, g.quality), g.width, g.height);
  else if (g.type === 'contacts-csv') bytes = contactsCsv(g.rows);
  else throw Error('Unknown generated file type ' + g.type);
  const tmp = path + '.part';
  await writeFile(tmp, bytes);
  await rename(tmp, path);
  return path;
}
/** Deterministic pseudo-random noise (incompressible, so the JPEG really is large). */
async function noiseJpeg(width: number, height: number, quality: number) {
  const raw = Buffer.allocUnsafe(width * height * 3);
  let x = 0x9e3779b9;
  for (let i = 0; i < raw.length; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    raw.writeUInt32LE(x >>> 0, Math.min(i, raw.length - 4));
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality, chromaSubsampling: '4:4:4' })
    .toBuffer();
}
/** One-page PDF showing a JPEG (DCTDecode image XObject). */
export function jpegPdf(jpeg: Buffer, w: number, h: number) {
  const pw = 595,
    ph = Math.round((595 * h) / w);
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  let len = 0;
  const push = (b: Buffer | string) => {
    const buf = typeof b === 'string' ? Buffer.from(b, 'latin1') : b;
    parts.push(buf);
    len += buf.length;
  };
  const obj = (n: number, body: (Buffer | string)[]) => {
    offsets[n] = len;
    push(n + ' 0 obj\n');
    body.forEach(push);
    push('\nendobj\n');
  };
  push('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
  obj(1, ['<< /Type /Catalog /Pages 2 0 R >>']);
  obj(2, ['<< /Type /Pages /Kids [3 0 R] /Count 1 >>']);
  obj(3, [
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`,
  ]);
  obj(4, [
    `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
    jpeg,
    '\nendstream',
  ]);
  const content = `q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`;
  obj(5, [`<< /Length ${content.length} >>\nstream\n${content}\nendstream`]);
  const xref = len;
  push(
    `xref\n0 6\n0000000000 65535 f \n` +
      [1, 2, 3, 4, 5].map((n) => String(offsets[n]).padStart(10, '0') + ' 00000 n \n').join('') +
      `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
  );
  return Buffer.concat(parts);
}
function contactsCsv(rows: number) {
  const F = [
      'Alex',
      'Sam',
      'Jordan',
      'Taylor',
      'Casey',
      'Riley',
      'Morgan',
      'Jamie',
      'Avery',
      'Quinn',
    ],
    L = ['Example', 'Sample', 'Tester', 'Demo', 'Mock', 'Fixture'],
    C = ['Sydney', 'Melbourne', 'Brisbane', 'Perth', 'Adelaide'];
  const out = ['id,first_name,last_name,email,phone,city,signup_date'];
  for (let i = 0; i < rows; i++) {
    const f = F[i % F.length],
      l = L[(i * 7) % L.length];
    out.push(
      `${i + 1},${f},${l},${f.toLowerCase()}.${l.toLowerCase()}${i + 1}@example.com,0491 570 ${String(100 + (i % 900)).padStart(3, '0')},${C[(i * 3) % C.length]},2026-${String(1 + (i % 9)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`,
    );
  }
  return Buffer.from(out.join('\n') + '\n');
}
