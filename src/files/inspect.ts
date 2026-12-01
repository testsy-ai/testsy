/** File inspection: facts about downloaded or supplied files, read from their bytes. */
// file inspection: deterministic facts about downloaded or supplied files, read from the bytes only (no URL fetch,
// no model call). Images (sharp + EXIF), CSV/TSV, Excel, Word, PowerPoint, PDF (poppler when installed, else a basic
// reader), ZIP, JSON/XML/text/calendar/contact, audio and video (ffprobe). Content is detected from magic bytes, so a
// file whose content does not match its name (an "export.csv" that is an HTML error page) is reported as such.
import { readFile, stat, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { inflateRawSync, inflateSync } from 'node:zlib';
import { execFile } from 'node:child_process';
import { extname } from 'node:path';
import sharp from 'sharp';
import { parse as parseCsv } from 'csv-parse/sync';
import { TEXT_PREVIEW, run, hasTool, type Table, type FileContent } from './tools.js';
import { EXT_KIND, decodeText, sniffDelimiter, detectKind, parseDelimited } from './detect.js';
import { zipEntries, zipRead, xmlText, readXlsx, readPptx } from './office.js';
import { inspectPdf } from './pdf.js';
import { readExif, probeMedia } from './media.js';
export { readExif, probeMedia } from './media.js';
export { ascii85, pdfBasicText } from './pdf.js';
export { type ZipEntry, zipEntries, zipRead, xmlText, readXlsx, readPptx } from './office.js';
export { type FileKind, decodeText, sniffDelimiter, detectKind, parseDelimited } from './detect.js';
export { run, hasTool, type Table, type FileContent } from './tools.js';
export const INSPECT_LIMIT = 60_000_000;
export function readDocx(b: Buffer) {
  const e = zipEntries(b).find((x) => x.name === 'word/document.xml');
  if (!e) return '';
  return zipRead(b, e)
    .toString('utf8')
    .split(/<\/w:p>/)
    .map((p) =>
      [...p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>/g)]
        .map((m) => (m[1] === undefined ? '\t' : xmlText(m[1])))
        .join(''),
    )
    .filter((t) => t.trim())
    .join('\n');
}

// ---------------------------------------------------------------------------------------------------------- main
const MIME: Record<string, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  tiff: 'image/tiff',
  bmp: 'image/bmp',
  heic: 'image/heic',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  zip: 'application/zip',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  matroska: 'video/x-matroska',
  avi: 'video/x-msvideo',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  ics: 'text/calendar',
  vcf: 'text/vcard',
  text: 'text/plain',
  vtt: 'text/vtt',
  txt: 'text/plain',
  jpg: 'image/jpeg',
  tif: 'image/tiff',
  md: 'text/markdown',
  exe: 'application/x-msdownload',
};
export const mimeOf = (name: string, format?: string) =>
  MIME[format ?? ''] ?? MIME[extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream';

/** Facts (compact: for the controller, the verifier and reports) and content (tables/text: for the file viewer). */
export async function inspectFile(
  path: string,
  name: string,
  opts: { maxRows?: number; maxText?: number } = {},
): Promise<{ fact: any; content: FileContent }> {
  const maxRows = opts.maxRows ?? 200,
    maxText = opts.maxText ?? 60000;
  const size = (await stat(path)).size,
    ext = extname(name).toLowerCase();
  const fact: any = { source: 'file-bytes', bytes: size, extension: ext || null };
  const content: FileContent = {};
  if (size > INSPECT_LIMIT) {
    const head = Buffer.alloc(4096);
    const fh = await open(path, 'r');
    try {
      await fh.read(head, 0, 4096, 0);
    } finally {
      await fh.close();
    }
    const d = detectKind(head, name);
    return {
      fact: {
        ...fact,
        fileKind: d.kind,
        detected: d.format,
        mime: mimeOf(name, d.format),
        inspection: 'size-limit',
        reason:
          'File exceeds the ' +
          INSPECT_LIMIT / 1e6 +
          ' MB inspection limit; type read from its first bytes only',
      },
      content,
    };
  }
  const b = await readFile(path);
  fact.sha256 = createHash('sha256').update(b).digest('hex');
  const d = detectKind(b, name);
  fact.fileKind = d.kind;
  fact.detected = d.format;
  fact.mime = mimeOf(name, d.format);
  const expected = EXT_KIND[ext];
  const compatible =
    !expected ||
    expected === d.kind ||
    (expected === 'zip' && ['xlsx', 'docx', 'pptx', 'odf'].includes(d.kind)) ||
    (expected === 'text' &&
      ['csv', 'json', 'xml', 'calendar', 'contact', 'text'].includes(d.kind)) ||
    (expected === 'xml' && d.kind === 'svg') ||
    (expected === 'image' && d.kind === 'svg') ||
    (expected === 'csv' && d.kind === 'text') ||
    (expected === 'audio' && d.kind === 'video' && /^(mp4|webm)$/.test(d.format)) ||
    (expected === 'video' && d.kind === 'audio' && /^(m4a|ogg)$/.test(d.format));
  if (!compatible || d.kind === 'empty')
    fact.mismatch =
      d.kind === 'empty'
        ? 'The file is empty (0 bytes)'
        : 'Named ' + ext + ' but the content is ' + d.format.toUpperCase();
  fact.extensionMatches = compatible;
  try {
    switch (d.kind) {
      case 'empty':
        fact.inspection = 'empty';
        break;
      case 'image': {
        try {
          const image = sharp(b, {
            failOn: 'error',
            limitInputPixels: 100_000_000,
            animated: true,
          });
          const m = await image.metadata();
          await image.raw().toBuffer();
          Object.assign(fact, {
            inspection: 'decoded-image',
            decoded: true,
            format: m.format,
            width: m.width,
            height: m.pageHeight ?? m.height,
            pages: m.pages ?? 1,
            hasAlpha: m.hasAlpha,
            colorSpace: m.space,
          });
          const ex = readExif(m.exif);
          fact.exif = ex;
          if (ex?.orientation && ex.orientation >= 5) {
            fact.displayWidth = fact.height;
            fact.displayHeight = fact.width;
          }
        } catch (e: any) {
          Object.assign(fact, {
            inspection: 'image-rejected',
            decoded: false,
            reason:
              'Image decoder rejected these bytes (invalid, truncated or unsupported): ' +
              String(e?.message ?? e)
                .split('\n')[0]
                .slice(0, 160),
          });
        }
        break;
      }
      case 'svg': {
        const t = decodeText(b).text,
          svg = /<svg\b[^>]*>/i.exec(t)?.[0] ?? '';
        Object.assign(fact, {
          inspection: 'svg',
          width: /\swidth="([^"]+)"/.exec(svg)?.[1],
          height: /\sheight="([^"]+)"/.exec(svg)?.[1],
          viewBox: /\sviewBox="([^"]+)"/.exec(svg)?.[1],
          hasScript: /<script\b/i.test(t),
        });
        try {
          const m = await sharp(b).metadata();
          fact.decoded = true;
          fact.renderWidth = m.width;
          fact.renderHeight = m.height;
        } catch {
          fact.decoded = false;
        }
        content.text = t.slice(0, maxText);
        break;
      }
      case 'pdf': {
        const r = await inspectPdf(path, b, maxText);
        Object.assign(fact, { inspection: 'pdf' }, r.fact);
        Object.assign(content, r.content);
        break;
      }
      case 'video':
      case 'audio':
        Object.assign(fact, await probeMedia(path));
        break;
      case 'zip':
      case 'odf': {
        const es = zipEntries(b).filter((e) => !e.name.endsWith('/'));
        fact.inspection = 'zip';
        fact.entries = es.length;
        fact.uncompressedBytes = es.reduce((s, e) => s + e.bytes, 0);
        fact.names = es.slice(0, 30).map((e) => e.name);
        content.entries = es
          .slice(0, 500)
          .map((e) => ({ name: e.name, bytes: e.bytes, compressed: e.compressed }));
        break;
      }
      case 'xlsx': {
        const tables = readXlsx(b, maxRows);
        fact.inspection = 'spreadsheet';
        fact.sheets = tables.map((t) => ({
          name: t.name,
          rows: t.rowCount,
          columns: t.columnCount,
          header: t.header.slice(0, 20),
        }));
        fact.preview = tables[0]
          ? [tables[0].header, ...tables[0].rows.slice(0, 3)]
              .map((r) => r.join(' | '))
              .join('\n')
              .slice(0, TEXT_PREVIEW)
          : '';
        content.tables = tables;
        break;
      }
      case 'docx': {
        const t = readDocx(b);
        fact.inspection = 'document';
        fact.paragraphs = t ? t.split('\n').length : 0;
        fact.textChars = t.length;
        fact.preview = t.slice(0, TEXT_PREVIEW);
        content.text = t.slice(0, maxText);
        break;
      }
      case 'pptx': {
        const slides = readPptx(b);
        fact.inspection = 'presentation';
        fact.slides = slides.length;
        fact.preview = slides
          .map((s, i) => i + 1 + '. ' + s)
          .join('\n')
          .slice(0, TEXT_PREVIEW);
        content.slides = slides;
        break;
      }
      case 'binary':
        fact.inspection = 'binary';
        break;
      default: {
        const t = decodeText(b);
        fact.encoding = t.encoding;
        fact.bom = t.bom;
        const text = t.text.replace(/^\uFEFF/, '');
        fact.lines = text ? text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0) : 0;
        fact.lineEndings = /\r\n/.test(text) ? 'CRLF' : 'LF';
        if (d.kind === 'csv') {
          const sn = sniffDelimiter(text),
            delim = d.format === 'tsv' ? '\t' : sn.consistent ? sn.delimiter : ',',
            p = parseDelimited(text, delim, maxRows);
          Object.assign(fact, {
            inspection: 'table',
            delimiter: delim === '\t' ? 'tab' : delim,
            columns: p.header.slice(0, 40),
            columnCount: p.columnCount,
            rows: p.rowCount,
            ...(p.ragged.length
              ? { raggedRows: p.ragged.length, raggedExamples: p.ragged.slice(0, 5) }
              : {}),
            ...(p.errors.length ? { parseErrors: p.errors } : {}),
            emptyCells: p.rows.reduce((s, r) => s + r.filter((c) => !String(c).trim()).length, 0),
            preview: [p.header, ...p.rows.slice(0, 5)]
              .map((r) => r.join(' | '))
              .join('\n')
              .slice(0, TEXT_PREVIEW),
          });
          content.tables = [
            {
              header: p.header,
              rows: p.rows,
              rowCount: p.rowCount,
              columnCount: p.columnCount,
              truncated: p.rowCount > maxRows,
            },
          ];
        } else if (d.kind === 'json') {
          try {
            const j = JSON.parse(text);
            fact.inspection = 'json';
            fact.valid = true;
            fact.jsonType = Array.isArray(j) ? 'array' : typeof j;
            if (Array.isArray(j)) {
              fact.length = j.length;
              if (j[0] && typeof j[0] === 'object') fact.itemKeys = Object.keys(j[0]).slice(0, 30);
            } else if (j && typeof j === 'object') {
              fact.keys = Object.keys(j).slice(0, 40);
              const arr = Object.entries(j).find(([, v]) => Array.isArray(v));
              if (arr) fact.firstArray = { key: arr[0], length: (arr[1] as unknown[]).length };
            }
          } catch (e: any) {
            fact.inspection = 'json';
            fact.valid = false;
            fact.reason = String(e?.message ?? e).slice(0, 160);
          }
          fact.preview = text.slice(0, TEXT_PREVIEW);
          content.text = text.slice(0, maxText);
        } else if (d.kind === 'calendar') {
          const ev = [...text.matchAll(/BEGIN:VEVENT([\s\S]*?)END:VEVENT/g)].map((m) => {
            const g = (k: string) =>
              new RegExp('^' + k + '[^:\\r\\n]*:(.*)$', 'm').exec(m[1])?.[1]?.trim();
            return {
              summary: g('SUMMARY'),
              start: g('DTSTART'),
              end: g('DTEND'),
              location: g('LOCATION'),
            };
          });
          Object.assign(fact, {
            inspection: 'calendar',
            events: ev.length,
            eventList: ev.slice(0, 10),
          });
          content.text = text.slice(0, maxText);
        } else if (d.kind === 'contact') {
          const cards = [...text.matchAll(/BEGIN:VCARD([\s\S]*?)END:VCARD/g)].map((m) =>
            /^FN[^:\r\n]*:(.*)$/m.exec(m[1])?.[1]?.trim(),
          );
          Object.assign(fact, {
            inspection: 'contact',
            cards: cards.length,
            names: cards.slice(0, 10),
          });
          content.text = text.slice(0, maxText);
        } else {
          fact.inspection = d.kind === 'html' ? 'html' : d.kind === 'xml' ? 'xml' : 'text';
          if (d.kind === 'html')
            fact.title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1]?.trim().slice(0, 160);
          if (d.kind === 'xml')
            fact.rootElement = /<([A-Za-z_][\w:.-]*)[\s>/]/.exec(
              text.replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>/g, ''),
            )?.[1];
          fact.preview = text.slice(0, TEXT_PREVIEW);
          content.text = text.slice(0, maxText);
        }
      }
    }
  } catch (e: any) {
    fact.inspection = fact.inspection ?? 'failed';
    fact.inspectionError = String(e?.message ?? e).slice(0, 200);
  }
  for (const k of Object.keys(fact)) if (fact[k] === undefined) delete fact[k];
  return { fact, content };
}

/** One line per fact set for prompts: what the file is and the headline numbers, without the preview. */
export function fileSummary(f: any) {
  const bits = [
    f.detected ?? f.fileKind,
    f.bytes !== undefined ? f.bytes + ' bytes' : null,
    f.mismatch ? 'MISMATCH: ' + f.mismatch : null,
    f.width && f.height ? f.width + 'x' + f.height : null,
    f.durationS !== undefined ? f.durationS + ' s' : null,
    f.pages !== undefined ? f.pages + ' page(s)' : null,
    f.rows !== undefined ? f.rows + ' data row(s)' : null,
    f.sheets ? f.sheets.length + ' sheet(s)' : null,
    f.entries !== undefined ? f.entries + ' entr(ies)' : null,
    f.decoded === false ? 'NOT DECODABLE' : null,
    f.exif?.gps ? 'EXIF GPS present' : null,
  ];
  return bits.filter(Boolean).join(', ');
}
