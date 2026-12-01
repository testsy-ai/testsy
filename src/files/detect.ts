/** What kind of file this is, and reading delimited text: encoding, delimiter and kind detection. */
import { extname } from 'node:path';
import { parse as parseCsv } from 'csv-parse/sync';

export type FileKind =
  | 'image'
  | 'svg'
  | 'pdf'
  | 'zip'
  | 'xlsx'
  | 'docx'
  | 'pptx'
  | 'odf'
  | 'video'
  | 'audio'
  | 'csv'
  | 'json'
  | 'xml'
  | 'html'
  | 'calendar'
  | 'contact'
  | 'text'
  | 'empty'
  | 'binary';

export const EXT_KIND: Record<string, FileKind> = {
  '.jpg': 'image',
  '.jpeg': 'image',
  '.png': 'image',
  '.gif': 'image',
  '.webp': 'image',
  '.avif': 'image',
  '.heic': 'image',
  '.tif': 'image',
  '.tiff': 'image',
  '.bmp': 'image',
  '.svg': 'svg',
  '.pdf': 'pdf',
  '.zip': 'zip',
  '.xlsx': 'xlsx',
  '.xlsm': 'xlsx',
  '.docx': 'docx',
  '.pptx': 'pptx',
  '.odt': 'odf',
  '.ods': 'odf',
  '.odp': 'odf',
  '.mp4': 'video',
  '.m4v': 'video',
  '.mov': 'video',
  '.webm': 'video',
  '.mkv': 'video',
  '.avi': 'video',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.ogg': 'audio',
  '.oga': 'audio',
  '.m4a': 'audio',
  '.aac': 'audio',
  '.flac': 'audio',
  '.opus': 'audio',
  '.csv': 'csv',
  '.tsv': 'csv',
  '.json': 'json',
  '.geojson': 'json',
  '.xml': 'xml',
  '.html': 'html',
  '.htm': 'html',
  '.ics': 'calendar',
  '.vcf': 'contact',
  '.txt': 'text',
  '.md': 'text',
  '.log': 'text',
  '.vtt': 'text',
  '.srt': 'text',
  '.exe': 'binary',
  '.dmg': 'binary',
  '.bin': 'binary',
};

/** UTF-8 (with/without BOM) or UTF-16 text; ok=false for binary. */
export function decodeText(b: Buffer): {
  ok: boolean;
  text: string;
  encoding: string;
  bom: boolean;
} {
  if (b[0] === 0xff && b[1] === 0xfe)
    return { ok: true, text: b.subarray(2).toString('utf16le'), encoding: 'utf-16le', bom: true };
  if (b[0] === 0xfe && b[1] === 0xff) {
    const c = Buffer.from(b.subarray(2));
    c.swap16();
    return { ok: true, text: c.toString('utf16le'), encoding: 'utf-16be', bom: true };
  }
  const bom = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf,
    body = bom ? b.subarray(3) : b;
  let zeros = 0;
  for (let i = 0; i < Math.min(b.length, 4096); i++) if (b[i] === 0) zeros++;
  if (zeros > 2) return { ok: false, text: '', encoding: 'binary', bom: false };
  try {
    return {
      ok: true,
      text: new TextDecoder('utf-8', { fatal: true }).decode(body),
      encoding: 'utf-8',
      bom,
    };
  } catch {}
  // A window cut mid-character is still UTF-8; anything else with few control bytes is read as Windows-1252.
  try {
    return {
      ok: true,
      text: new TextDecoder('utf-8', { fatal: true }).decode(
        body.subarray(0, Math.max(0, body.length - 3)),
      ),
      encoding: 'utf-8',
      bom,
    };
  } catch {}
  let ctrl = 0;
  for (let i = 0; i < Math.min(b.length, 4096); i++) {
    const c = b[i];
    if (c < 9 || (c > 13 && c < 32)) ctrl++;
  }
  if (ctrl > 8) return { ok: false, text: '', encoding: 'binary', bom: false };
  return {
    ok: true,
    text: new TextDecoder('windows-1252').decode(b),
    encoding: 'windows-1252',
    bom: false,
  };
}

/** Delimiter whose per-line count (outside quotes) is the same and > 0 across the first lines. */
export function sniffDelimiter(text: string) {
  const lines = text
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .slice(0, 20);
  let best = { delimiter: ',', consistent: false, count: 0 };
  if (lines.length < 2) return best;
  for (const d of [',', ';', '\t', '|']) {
    const counts = lines.map((l) => {
      let n = 0,
        q = false;
      for (const ch of l) {
        if (ch === '"') q = !q;
        else if (ch === d && !q) n++;
      }
      return n;
    });
    const first = counts[0],
      same = counts.filter((c) => c === first).length;
    if (first > 0 && same >= Math.ceil(lines.length * 0.8) && first > best.count)
      best = { delimiter: d, consistent: true, count: first };
  }
  return best;
}

/** Content type from the first bytes (and, for text, the text itself). */
export function detectKind(b: Buffer, name = ''): { kind: FileKind; format: string } {
  if (!b.length) return { kind: 'empty', format: 'empty' };
  const s = (o: number, t: string) => b.subarray(o, o + t.length).toString('latin1') === t;
  const ext = EXT_KIND[extname(name).toLowerCase()];
  if (s(0, '%PDF-')) return { kind: 'pdf', format: 'pdf' };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: 'image', format: 'jpeg' };
  if (s(0, '\x89PNG')) return { kind: 'image', format: 'png' };
  if (s(0, 'GIF8')) return { kind: 'image', format: 'gif' };
  if (s(0, 'RIFF') && s(8, 'WEBP')) return { kind: 'image', format: 'webp' };
  if (s(0, 'RIFF') && s(8, 'WAVE')) return { kind: 'audio', format: 'wav' };
  if (s(0, 'RIFF') && s(8, 'AVI ')) return { kind: 'video', format: 'avi' };
  if (s(0, 'II*\x00') || s(0, 'MM\x00*')) return { kind: 'image', format: 'tiff' };
  if (s(0, 'BM') && b.length > 26 && b.readUInt32LE(2) === b.length)
    return { kind: 'image', format: 'bmp' };
  if (s(4, 'ftyp')) {
    const brand = b.subarray(8, 12).toString('latin1');
    if (/^(heic|heix|mif1|msf1|hevc)/.test(brand)) return { kind: 'image', format: 'heic' };
    if (/^avi[fs]/.test(brand)) return { kind: 'image', format: 'avif' };
    if (/^(M4A |M4B )/.test(brand)) return { kind: 'audio', format: 'm4a' };
    if (/^qt/.test(brand)) return { kind: 'video', format: 'mov' };
    return { kind: 'video', format: 'mp4' };
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3)
    return { kind: 'video', format: /\.mkv$/i.test(name) ? 'matroska' : 'webm' };
  if (s(0, 'ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && /\.mp3$/i.test(name)))
    return { kind: 'audio', format: 'mp3' };
  if (s(0, 'OggS')) return { kind: 'audio', format: 'ogg' };
  if (s(0, 'fLaC')) return { kind: 'audio', format: 'flac' };
  if (s(0, 'PK\x03\x04') || s(0, 'PK\x05\x06')) {
    const head = b.subarray(0, Math.min(b.length, 200000)).toString('latin1');
    if (head.includes('xl/workbook.xml') || head.includes('xl/_rels'))
      return { kind: 'xlsx', format: 'xlsx' };
    if (head.includes('word/document.xml') || head.includes('word/_rels'))
      return { kind: 'docx', format: 'docx' };
    if (head.includes('ppt/presentation.xml') || head.includes('ppt/_rels'))
      return { kind: 'pptx', format: 'pptx' };
    if (head.includes('mimetypeapplication/vnd.oasis.opendocument'))
      return { kind: 'odf', format: 'odf' };
    // Office files can list their parts late in a large archive: decide by name then.
    if (ext === 'xlsx' || ext === 'docx' || ext === 'pptx' || ext === 'odf')
      return { kind: ext, format: ext };
    return { kind: 'zip', format: 'zip' };
  }
  if (s(0, '\x1f\x8b')) return { kind: 'binary', format: 'gzip' };
  if (s(0, 'MZ')) return { kind: 'binary', format: 'windows-executable' };
  const text = decodeText(b.subarray(0, 65536));
  if (!text.ok) return { kind: 'binary', format: 'binary' };
  const t = text.text.replace(/^\uFEFF/, '').trimStart(),
    low = t.slice(0, 600).toLowerCase();
  if (
    /^<\?xml[^>]*>\s*(<!--[\s\S]*?-->\s*)*(<!doctype svg[^>]*>\s*)?<svg[\s>]/i.test(t) ||
    /^<svg[\s>]/i.test(t)
  )
    return { kind: 'svg', format: 'svg' };
  if (/^<!doctype html|^<html[\s>]|<head[\s>]|<body[\s>]/i.test(low))
    return { kind: 'html', format: 'html' };
  if (/^<\?xml|^<[a-z_][\w:.-]*[\s>]/i.test(t)) return { kind: 'xml', format: 'xml' };
  if (/^begin:vcalendar/i.test(t)) return { kind: 'calendar', format: 'ics' };
  if (/^begin:vcard/i.test(t)) return { kind: 'contact', format: 'vcf' };
  if (/^[\[{]/.test(t)) {
    try {
      JSON.parse(t);
      return { kind: 'json', format: 'json' };
    } catch {
      if (ext === 'json') return { kind: 'json', format: 'json' };
    }
  }
  if (/^webvtt/i.test(t)) return { kind: 'text', format: 'vtt' };
  const sn = sniffDelimiter(text.text);
  if (ext === 'csv' || sn.consistent)
    return {
      kind: 'csv',
      format: /\.tsv$/i.test(name) || (sn.delimiter === '\t' && sn.consistent) ? 'tsv' : 'csv',
    };
  return { kind: 'text', format: 'text' };
}

export function parseDelimited(text: string, delimiter: string, maxRows: number) {
  const errors: string[] = [];
  let records: string[][] = [];
  const opts = {
    delimiter,
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: true,
    bom: true,
  };
  try {
    records = parseCsv(text, opts) as string[][];
  } catch (e: any) {
    errors.push(
      String(e?.message ?? e)
        .split('\n')[0]
        .slice(0, 200),
    );
    // Keep what parsed before the error (an unclosed quote swallows the rest of the file).
    const lines = text.split(/\r?\n/);
    for (let n = lines.length - 1; n > 0; n--) {
      try {
        records = parseCsv(lines.slice(0, n).join('\n'), opts) as string[][];
        break;
      } catch {}
    }
  }
  const header = records[0] ?? [],
    body = records.slice(1);
  const width = header.length,
    ragged = body
      .map((r, i) => ({ row: i + 2, columns: r.length }))
      .filter((r) => r.columns !== width);
  return {
    header,
    rows: body.slice(0, maxRows),
    rowCount: body.length,
    columnCount: width,
    ragged,
    errors,
  };
}
