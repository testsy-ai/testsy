/** The file viewer: a local page that shows a downloaded or supplied file, so the run can look at it like any page. */
// File viewer: an engine-generated local page that shows a downloaded or supplied file (facts, table rows, document
// text, PDF pages, image, media player and frames), opened in a browser tab by the open_file action. The controller
// captures values from it exactly as from any page, so file contents get DOM readings plus screenshot evidence.
import { mkdir, writeFile, copyFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { hasTool, run, type FileContent } from './inspect.js';

const esc = (s: unknown) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
const human = (n: number) =>
  n < 1024
    ? n + ' B'
    : n < 1048576
      ? (n / 1024).toFixed(1) + ' KB'
      : (n / 1048576).toFixed(2) + ' MB';
const CSS = `*{box-sizing:border-box}body{margin:0;font:15px/1.5 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1a202c;background:#f7f8fa}
main{max-width:1180px;margin:0 auto;padding:20px}header{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:16px 20px;margin-bottom:16px}
h1{font-size:22px;margin:0 0 6px;word-break:break-all}h2{font-size:17px;margin:22px 0 8px}.badges span{display:inline-block;background:#edf2f7;border-radius:12px;padding:2px 10px;margin:2px 6px 2px 0;font-size:13px}
.warn{background:#fff5f5;border:1px solid #feb2b2;color:#9b2c2c;border-radius:8px;padding:10px 14px;margin:10px 0;font-weight:600}
table{border-collapse:collapse;background:#fff;width:100%;font-size:14px}th,td{border:1px solid #e2e8f0;padding:5px 8px;text-align:left;vertical-align:top;word-break:break-word}
th{background:#edf2f7;position:sticky;top:0}table.facts th{width:220px;position:static}.wrap{overflow:auto;max-height:none;border:1px solid #e2e8f0;border-radius:8px}
pre{background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:12px;white-space:pre-wrap;word-break:break-word;font:13px/1.45 ui-monospace,Menlo,Consolas,monospace}
img.preview,video,.page img{max-width:100%;height:auto;border:1px solid #cbd5e0;background:repeating-conic-gradient(#eee 0 25%,#fff 0 50%) 50%/20px 20px}
.frames{display:flex;gap:10px;flex-wrap:wrap}.frames figure{margin:0;background:#fff;border:1px solid #e2e8f0;padding:6px;border-radius:6px}.frames img{width:280px;height:auto;display:block}
.page{margin:0 0 16px;background:#fff;padding:8px;border:1px solid #e2e8f0;border-radius:8px}figcaption{font-size:13px;color:#4a5568}`;

export type ViewerInput = {
  id: string;
  name: string;
  absPath: string;
  dir: string;
  origin: string;
  pageUrl?: string;
  fact: any;
  content: FileContent;
};

function factRows(f: any): [string, string][] {
  const rows: [string, unknown][] = [
    ['File name', f.name],
    [
      'Detected type',
      f.detected
        ? String(f.detected).toUpperCase() +
          (f.fileKind && f.fileKind !== f.detected ? ' (' + f.fileKind + ')' : '')
        : '',
    ],
    ['MIME type', f.mime],
    ['Size', f.bytes !== undefined ? human(f.bytes) + ' (' + f.bytes + ' bytes)' : ''],
    [
      'Extension matches content',
      f.extensionMatches === undefined ? '' : f.extensionMatches ? 'yes' : 'no',
    ],
    ['SHA-256', f.sha256],
    ['Width × height', f.width && f.height ? f.width + ' × ' + f.height + ' px' : ''],
    [
      'Displayed as (EXIF orientation)',
      f.displayWidth ? f.displayWidth + ' × ' + f.displayHeight + ' px' : '',
    ],
    ['Decodes as an image', f.fileKind === 'image' ? (f.decoded ? 'yes' : 'no') : ''],
    ['Frames / pages', f.pages && f.fileKind === 'image' && f.pages > 1 ? f.pages : ''],
    [
      'Transparency (alpha)',
      f.fileKind === 'image' && f.hasAlpha !== undefined ? (f.hasAlpha ? 'yes' : 'no') : '',
    ],
    [
      'Camera',
      f.exif && (f.exif.make || f.exif.model)
        ? [f.exif.make, f.exif.model].filter(Boolean).join(' ')
        : '',
    ],
    ['Taken', f.exif?.dateTime],
    [
      'GPS location in EXIF',
      f.exif
        ? f.exif.gps
          ? 'yes' +
            (f.exif.latitude !== undefined
              ? ' (' + f.exif.latitude + ', ' + f.exif.longitude + ')'
              : '')
          : 'no'
        : '',
    ],
    ['Duration', f.durationS !== undefined ? f.durationS + ' s' : ''],
    [
      'Video',
      f.video
        ? [
            f.video.codec?.toUpperCase(),
            f.video.width && f.video.width + '×' + f.video.height,
            f.video.fps && f.video.fps + ' fps',
            f.video.rotation && 'rotation ' + f.video.rotation + '°',
          ]
            .filter(Boolean)
            .join(', ')
        : '',
    ],
    [
      'Audio',
      f.audio
        ? [
            f.audio.codec?.toUpperCase(),
            f.audio.sampleRate && f.audio.sampleRate + ' Hz',
            f.audio.channels && f.audio.channels + ' channel(s)',
          ]
            .filter(Boolean)
            .join(', ')
        : '',
    ],
    ['Container', f.container],
    ['Pages', f.fileKind === 'pdf' ? f.pages : ''],
    ['Title', f.title],
    ['Author', f.author],
    ['Page size', f.pageSize],
    [
      'Text layer',
      f.fileKind === 'pdf' ? (f.hasTextLayer ? 'yes (' + f.textChars + ' characters)' : 'no') : '',
    ],
    ['Encrypted', f.fileKind === 'pdf' ? (f.encrypted ? 'yes' : 'no') : ''],
    ['Rows (excluding header)', f.rows],
    ['Columns', f.columns ? f.columnCount + ': ' + f.columns.join(', ') : ''],
    ['Delimiter', f.delimiter],
    ['Rows with a different column count', f.raggedRows],
    ['Parse errors', f.parseErrors?.join('; ')],
    [
      'Sheets',
      f.sheets ? f.sheets.map((s: any) => s.name + ' (' + s.rows + ' rows)').join(', ') : '',
    ],
    ['Slides', f.slides],
    ['Entries', f.entries],
    ['Valid JSON', f.inspection === 'json' ? (f.valid ? 'yes' : 'no — ' + f.reason) : ''],
    ['Events', f.events],
    ['Contacts', f.cards],
    ['Encoding', f.encoding ? f.encoding + (f.bom ? ' with BOM' : '') : ''],
    ['Lines', f.fileKind === 'text' || f.fileKind === 'csv' ? f.lines : ''],
    ['Note', f.note ?? f.reason ?? f.inspectionError],
  ];
  return rows
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => [k, String(v)]);
}
const tableHtml = (header: string[], rows: string[][], caption: string) =>
  `<div class="wrap"><table aria-label="${esc(caption)}"><thead><tr><th>#</th>${header.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r, i) => `<tr><td>${i + 1}</td>${Array.from({ length: Math.max(header.length, r.length) }, (_, c) => `<td>${esc(r[c] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;

/** Writes <dir>/index.html (plus copies/renders it shows) and returns its path. */
export async function writeFileViewer(v: ViewerInput): Promise<string> {
  await mkdir(v.dir, { recursive: true });
  const f = { ...v.fact, name: v.name },
    c = v.content;
  const parts: string[] = [];
  if (f.mismatch) parts.push(`<p class="warn" role="alert">Content check: ${esc(f.mismatch)}</p>`);
  if (f.decoded === false && f.fileKind !== 'pdf')
    parts.push(
      `<p class="warn" role="alert">This file could not be decoded: ${esc(f.reason ?? 'invalid or unsupported content')}</p>`,
    );
  parts.push(
    `<h2>File facts</h2><table class="facts" aria-label="File facts"><tbody>${factRows(f)
      .map(([k, val]) => `<tr><th scope="row">${esc(k)}</th><td>${esc(val)}</td></tr>`)
      .join('')}</tbody></table>`,
  );
  const local = async (suffix: string) => {
    const dest = 'file' + suffix;
    await copyFile(v.absPath, join(v.dir, dest));
    return dest;
  };
  const ext = extname(v.name).toLowerCase() || '.' + (f.detected ?? 'bin');
  if ((f.fileKind === 'image' && f.decoded) || (f.fileKind === 'svg' && f.decoded))
    parts.push(
      `<h2>Image</h2><img class="preview" src="${await local(ext)}" alt="${esc(v.name)}">`,
    );
  if (f.fileKind === 'video' || f.fileKind === 'audio') {
    const src = await local(ext);
    parts.push(
      f.fileKind === 'video'
        ? `<h2>Player</h2><video controls preload="metadata" src="${src}"></video>`
        : `<h2>Player</h2><audio controls preload="metadata" src="${src}"></audio>`,
    );
    if (f.fileKind === 'video' && f.durationS && (await hasTool('ffmpeg'))) {
      const frames: string[] = [];
      for (const [i, t] of [0.05, 0.5, 0.9].map(
        (p, i) => [i, Math.max(0, f.durationS * p)] as const,
      )) {
        try {
          await run(
            'ffmpeg',
            [
              '-v',
              'error',
              '-y',
              '-ss',
              t.toFixed(2),
              '-i',
              v.absPath,
              '-frames:v',
              '1',
              '-vf',
              'scale=560:-2',
              join(v.dir, 'frame-' + i + '.jpg'),
            ],
            20000,
          );
          frames.push(
            `<figure><img src="frame-${i}.jpg" alt="Frame at ${t.toFixed(1)} s"><figcaption>Frame at ${t.toFixed(1)} s</figcaption></figure>`,
          );
        } catch {}
      }
      if (frames.length) parts.push(`<h2>Frames</h2><div class="frames">${frames.join('')}</div>`);
    }
  }
  if (f.fileKind === 'pdf') {
    if (await hasTool('pdftoppm')) {
      try {
        await run(
          'pdftoppm',
          ['-png', '-r', '72', '-l', '6', v.absPath, join(v.dir, 'page')],
          60000,
        );
        const { readdir } = await import('node:fs/promises');
        const pages = (await readdir(v.dir))
          .filter((n) => /^page-\d+\.png$/.test(n))
          .sort((a, b) => Number(/\d+/.exec(a)![0]) - Number(/\d+/.exec(b)![0]));
        if (pages.length)
          parts.push(
            `<h2>Pages${(f.pages ?? 0) > pages.length ? ' (first ' + pages.length + ' of ' + f.pages + ')' : ''}</h2>` +
              pages
                .map(
                  (p, i) =>
                    `<figure class="page"><img src="${p}" alt="Page ${i + 1}"><figcaption>Page ${i + 1}</figcaption></figure>`,
                )
                .join(''),
          );
      } catch {}
    }
    if (c.text)
      parts.push(
        `<h2>Extracted text</h2><pre aria-label="Extracted text">${esc(c.text.replace(/\f/g, '\n— page break —\n'))}</pre>`,
      );
  }
  for (const t of c.tables ?? [])
    parts.push(
      `<h2>${esc(t.name ? 'Sheet: ' + t.name : 'Rows')} — ${t.rowCount} data row(s)${t.truncated ? ', first ' + t.rows.length + ' shown' : ''}</h2>` +
        tableHtml(t.header, t.rows, t.name ?? 'Rows'),
    );
  if (c.slides)
    parts.push(
      '<h2>Slides</h2><ol>' + c.slides.map((s) => `<li>${esc(s)}</li>`).join('') + '</ol>',
    );
  if (c.entries)
    parts.push(
      `<h2>Archive entries</h2>` +
        tableHtml(
          ['Name', 'Size (bytes)', 'Compressed'],
          c.entries.map((e) => [e.name, String(e.bytes), String(e.compressed)]),
          'Archive entries',
        ),
    );
  if (c.text && f.fileKind !== 'pdf' && f.fileKind !== 'csv')
    parts.push(
      `<h2>${f.fileKind === 'docx' ? 'Document text' : 'Content'}</h2><pre aria-label="Content">${esc(c.text)}</pre>`,
    );
  const origin =
    v.origin === 'download'
      ? `Downloaded${v.pageUrl ? ' from ' + esc(v.pageUrl) : ''}`
      : v.origin === 'library'
        ? 'QA file library (synthetic test file)'
        : 'Supplied with the test request';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="qa-file-viewer" content="${esc(v.id)}"><title>File ${esc(v.id)}: ${esc(v.name)}</title><style>${CSS}</style></head>
<body><main><header><h1>${esc(v.name)}</h1><div class="badges"><span>File ${esc(v.id)}</span><span>${esc(String(f.detected ?? f.fileKind ?? 'unknown').toUpperCase())}</span><span>${f.bytes !== undefined ? esc(human(f.bytes)) : ''}</span><span>${origin}</span></div></header>
${parts.join('\n')}</main></body></html>`;
  const path = join(v.dir, 'index.html');
  await writeFile(path, html);
  return path;
}
