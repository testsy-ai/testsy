/** Reading a PDF's text and structure without a PDF library. */
import { inflateSync } from 'node:zlib';
import { type FileContent, hasTool, run, TEXT_PREVIEW } from './tools.js';

// ---------------------------------------------------------------------------------------------------------- PDF
export function ascii85(b: Buffer): Buffer {
  const t = b
    .toString('latin1')
    .replace(/^\s*<~/, '')
    .replace(/~>[\s\S]*$/, '')
    .replace(/\s/g, '');
  const out: number[] = [];
  let group: number[] = [];
  const flush = (n: number) => {
    while (group.length < 5) group.push(84);
    let v = 0;
    for (const c of group) v = v * 85 + c;
    const bytes = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    out.push(...bytes.slice(0, n));
    group = [];
  };
  for (const ch of t) {
    if (ch === 'z' && !group.length) {
      out.push(0, 0, 0, 0);
      continue;
    }
    const c = ch.charCodeAt(0) - 33;
    if (c < 0 || c > 84) continue;
    group.push(c);
    if (group.length === 5) flush(4);
  }
  if (group.length) flush(group.length - 1);
  return Buffer.from(out);
}

/** Basic PDF text reader for when poppler is not installed: Flate-compressed or plain content streams, literal and hex
 * strings of Tj/TJ/'/" operators, single-byte fonts. Text in CID fonts or object streams is not recovered. */
export function pdfBasicText(b: Buffer) {
  const raw = b.toString('latin1');
  const parts: string[] = [];
  const str = (lit: string) =>
    lit.replace(/\\(\r?\n|[nrtbf()\\]|[0-7]{1,3})/g, (_, c) =>
      c === 'n'
        ? '\n'
        : c === 't'
          ? '\t'
          : c === '(' || c === ')' || c === '\\'
            ? c
            : /^[0-7]/.test(c)
              ? String.fromCharCode(parseInt(c, 8))
              : '',
    );
  const hex = (h: string) => {
    const x = h.replace(/\s/g, '');
    let o = '';
    for (let i = 0; i < x.length; i += 2)
      o += String.fromCharCode(parseInt((x.slice(i, i + 2) + '0').slice(0, 2), 16));
    return o;
  };
  for (const m of raw.matchAll(
    /<<((?:[^<>]|<<[^<>]*>>|<[0-9a-fA-F]*>){0,1200}?)>>\s*stream\r?\n/g,
  )) {
    const dict = m[1],
      start = m.index! + m[0].length,
      end = raw.indexOf('endstream', start);
    if (end < 0) continue;
    if (
      /\/Subtype\s*\/(Image|Type1C|CIDFontType0C|OpenType)|\/Type\s*\/(XObject|Font|XRef|ObjStm|Metadata|EmbeddedFile)|\/Length[123]\b/.test(
        dict,
      )
    )
      continue;
    let data: Buffer | null = b.subarray(start, end);
    const fm = /\/Filter\s*(\[[^\]]*\]|\/\w+)/.exec(dict),
      filters = fm ? [...fm[1].matchAll(/\/(\w+)/g)].map((x) => x[1]) : [];
    for (const f of filters) {
      if (!data) break;
      if (f === 'FlateDecode' || f === 'Fl') {
        const d: Buffer = data;
        try {
          data = inflateSync(d);
        } catch {
          try {
            data = inflateSync(d.subarray(0, Math.max(0, d.length - 2)));
          } catch {
            data = null;
          }
        }
      } else if (f === 'ASCII85Decode' || f === 'A85') data = ascii85(data);
      else if (f === 'ASCIIHexDecode' || f === 'AHx')
        data = Buffer.from(data.toString('latin1').replace(/[^0-9a-fA-F]/g, ''), 'hex');
      else data = null;
    }
    if (!data) continue;
    const s = data.toString('latin1');
    if (!/\bBT\b/.test(s)) continue;
    let line = '';
    for (const t of s.matchAll(
      /\[((?:\((?:\\[\s\S]|[^\\)])*\)|<[0-9a-fA-F\s]*>|[^\]])*)\]\s*TJ|\(((?:\\[\s\S]|[^\\)])*)\)\s*(Tj|'|")|<([0-9a-fA-F\s]*)>\s*Tj|\b(T\*|Td|TD|Tm|ET)\b/g,
    )) {
      if (t[1] !== undefined) {
        for (const p of t[1].matchAll(
          /\(((?:\\[\s\S]|[^\\)])*)\)|<([0-9a-fA-F\s]*)>|(-?\d+(?:\.\d+)?)/g,
        )) {
          if (p[1] !== undefined) line += str(p[1]);
          else if (p[2] !== undefined) line += hex(p[2]);
          else if (Number(p[3]) < -180) line += ' ';
        }
      } else if (t[2] !== undefined) {
        if (t[3] !== 'Tj') {
          if (line.trim()) parts.push(line);
          line = '';
        }
        line += str(t[2]);
      } else if (t[4] !== undefined) line += hex(t[4]);
      else if (t[5] === 'Td' || t[5] === 'TD') line += ' ';
      else {
        if (line.trim()) parts.push(line);
        line = '';
      }
    }
    if (line.trim()) parts.push(line);
  }
  return parts
    .map((p) => p.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

export async function inspectPdf(path: string, b: Buffer, maxText: number) {
  const fact: any = {},
    content: FileContent = {};
  const raw = b.subarray(0, Math.min(b.length, 8_000_000)).toString('latin1');
  fact.pdfVersion = /^%PDF-(\d\.\d)/.exec(raw)?.[1];
  fact.encrypted = /\/Encrypt\b/.test(raw);
  if (await hasTool('pdfinfo')) {
    try {
      const info = await run('pdfinfo', [path]);
      const g = (k: string) => new RegExp('^' + k + ':\\s*(.+)$', 'm').exec(info)?.[1]?.trim();
      fact.pages = Number(g('Pages')) || undefined;
      fact.title = g('Title') || undefined;
      fact.author = g('Author') || undefined;
      fact.pageSize = g('Page size') || undefined;
      fact.producer = g('Producer') || undefined;
    } catch (e: any) {
      fact.pdfError = String(e?.stderr || e?.message || e)
        .split('\n')[0]
        .slice(0, 200);
    }
  }
  if (!fact.pages) {
    const c = [...raw.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,300}?\/Count\s+(\d+)/g)].map((m) =>
      Number(m[1]),
    );
    const n = (raw.match(/\/Type\s*\/Page(?![a-zA-Z])/g) ?? []).length;
    fact.pages = Math.max(n, ...c, 0) || undefined;
    const title = /\/Title\s*\(((?:\\[\s\S]|[^\\)])*)\)/.exec(raw)?.[1];
    if (title) fact.title = title.replace(/\\(.)/g, '$1');
  }
  let text = '';
  if (await hasTool('pdftotext')) {
    try {
      text = await run('pdftotext', ['-layout', '-l', '50', path, '-']);
      fact.textMethod = 'pdftotext';
    } catch (e: any) {
      fact.pdfError =
        fact.pdfError ??
        String(e?.stderr || e?.message || e)
          .split('\n')[0]
          .slice(0, 200);
    }
  } else {
    try {
      text = pdfBasicText(b);
      fact.textMethod = 'basic (poppler not installed on this runner)';
    } catch {}
  }
  fact.textChars = text.replace(/\s/g, '').length;
  fact.hasTextLayer = fact.textChars > 0;
  if (!fact.hasTextLayer)
    fact.note =
      'No extractable text: the PDF is image-only (scanned) or its fonts could not be decoded' +
      (fact.textMethod?.startsWith('basic') ? ' by the basic reader' : '');
  fact.preview = text
    .replace(/\f/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim()
    .slice(0, TEXT_PREVIEW);
  content.text = text.slice(0, maxText);
  content.pdfPages = fact.pages;
  return { fact, content };
}
