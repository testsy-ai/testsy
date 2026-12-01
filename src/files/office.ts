/** Reading Office files (xlsx, pptx) from their zip entries, without Office. */
import { type Table } from './tools.js';
import { inflateRawSync } from 'node:zlib';

// ---------------------------------------------------------------------------------------------------------- ZIP
export type ZipEntry = {
  name: string;
  method: number;
  compressed: number;
  bytes: number;
  offset: number;
};

export function zipEntries(b: Buffer): ZipEntry[] {
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 66000); i--)
    if (b.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) throw Error('ZIP end record not found (truncated or not a ZIP)');
  const count = b.readUInt16LE(eocd + 10),
    cdOffset = b.readUInt32LE(eocd + 16);
  if (cdOffset === 0xffffffff || count === 0xffff) throw Error('ZIP64 archives are not supported');
  const out: ZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < count && p + 46 <= b.length; i++) {
    if (b.readUInt32LE(p) !== 0x02014b50) throw Error('Corrupt ZIP central directory');
    const flags = b.readUInt16LE(p + 8),
      method = b.readUInt16LE(p + 10),
      compressed = b.readUInt32LE(p + 20),
      bytes = b.readUInt32LE(p + 24),
      nl = b.readUInt16LE(p + 28),
      xl = b.readUInt16LE(p + 30),
      cl = b.readUInt16LE(p + 32),
      offset = b.readUInt32LE(p + 42);
    out.push({
      name: b.subarray(p + 46, p + 46 + nl).toString(flags & 0x800 ? 'utf8' : 'latin1'),
      method,
      compressed,
      bytes,
      offset,
    });
    p += 46 + nl + xl + cl;
  }
  return out;
}

export function zipRead(b: Buffer, e: ZipEntry, limit = 40_000_000): Buffer {
  if (e.bytes > limit) throw Error('ZIP entry too large to inspect');
  const p = e.offset;
  if (b.readUInt32LE(p) !== 0x04034b50) throw Error('Corrupt ZIP local header');
  const start = p + 30 + b.readUInt16LE(p + 26) + b.readUInt16LE(p + 28),
    data = b.subarray(start, start + e.compressed);
  if (e.method === 0) return Buffer.from(data);
  if (e.method === 8) return inflateRawSync(data);
  throw Error('Unsupported ZIP compression method ' + e.method);
}

export const xmlText = (s: string) =>
  s
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');

export const colIndex = (ref: string) => {
  const m = /^([A-Z]+)/.exec(ref);
  if (!m) return 0;
  let n = 0;
  for (const c of m[1]) n = n * 26 + c.charCodeAt(0) - 64;
  return n - 1;
};

export function readXlsx(b: Buffer, maxRows = 200): Table[] {
  const entries = zipEntries(b),
    get = (n: string) => {
      const e = entries.find((x) => x.name === n);
      return e ? zipRead(b, e).toString('utf8') : null;
    };
  const shared: string[] = [];
  const ss = get('xl/sharedStrings.xml');
  if (ss)
    for (const m of ss.matchAll(/<si>([\s\S]*?)<\/si>/g))
      shared.push(
        [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => xmlText(t[1])).join(''),
      );
  const wb = get('xl/workbook.xml') ?? '',
    rels = get('xl/_rels/workbook.xml.rels') ?? '';
  const target = (id: string) => {
    for (const r of rels.matchAll(/<Relationship\b[^>]*>/g)) {
      if (new RegExp('Id="' + id + '"').test(r[0])) {
        const t = /Target="([^"]+)"/.exec(r[0])?.[1] ?? '';
        return t.startsWith('/') ? t.slice(1) : 'xl/' + t;
      }
    }
    return null;
  };
  const tables: Table[] = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = xmlText(/name="([^"]*)"/.exec(m[0])?.[1] ?? 'Sheet'),
      rid = /r:id="([^"]+)"/.exec(m[0])?.[1] ?? '';
    const xml = get(target(rid) ?? '') ?? '';
    const rows: string[][] = [];
    let rowCount = 0;
    for (const r of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      rowCount++;
      if (rows.length > maxRows) continue;
      const row: string[] = [];
      for (const c of (r[1] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1],
          inner = c[2] ?? '',
          ref = /r="([A-Z]+\d+)"/.exec(attrs)?.[1],
          t = /t="(\w+)"/.exec(attrs)?.[1];
        const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1],
          f = /<f[^>]*>([\s\S]*?)<\/f>/.exec(inner)?.[1];
        let val =
          t === 's'
            ? (shared[Number(v)] ?? '')
            : t === 'inlineStr'
              ? xmlText(/<is>([\s\S]*?)<\/is>/.exec(inner)?.[1] ?? '')
              : t === 'b'
                ? v === '1'
                  ? 'TRUE'
                  : 'FALSE'
                : xmlText(v ?? '');
        if (!val && f) val = '=' + xmlText(f);
        const i = ref ? colIndex(ref) : row.length;
        while (row.length < i) row.push('');
        row[i] = val;
      }
      rows.push(row);
    }
    const header = rows[0] ?? [],
      body = rows.slice(1);
    tables.push({
      name,
      header,
      rows: body.slice(0, maxRows),
      rowCount: Math.max(0, rowCount - 1),
      columnCount: Math.max(header.length, 0, ...body.map((r) => r.length)),
      truncated: rowCount - 1 > maxRows,
    });
  }
  return tables;
}

export function readPptx(b: Buffer) {
  const n = (s: string) => Number(/slide(\d+)\.xml$/.exec(s)?.[1] ?? 0);
  return zipEntries(b)
    .filter((x) => /^ppt\/slides\/slide\d+\.xml$/.test(x.name))
    .sort((a, c) => n(a.name) - n(c.name))
    .map((e) =>
      [
        ...zipRead(b, e)
          .toString('utf8')
          .matchAll(/<a:t>([\s\S]*?)<\/a:t>/g),
      ]
        .map((m) => xmlText(m[1]))
        .join(' ')
        .trim(),
    );
}
