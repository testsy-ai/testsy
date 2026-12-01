import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  inspectFile,
  detectKind,
  sniffDelimiter,
  pdfBasicText,
  fileSummary,
  hasTool,
} from '../src/files/inspect.js';
import { loadLibrary, materialize, UPLOAD_HINT, jpegPdf } from '../src/files/library.js';
import { writeFileViewer } from '../src/files/viewer.js';

const LIB = 'fixtures/qa-files';
const facts = async (name: string) => (await inspectFile(join(LIB, name), name)).fact;

test('library manifest lists every committed file with a matching hash', async () => {
  const lib = await loadLibrary();
  assert.ok(lib, 'library.json found');
  const { createHash } = await import('node:crypto');
  for (const e of lib!.files.filter((f) => !f.generate)) {
    const b: Buffer = await readFile(join(lib!.dir, String(e.name)));
    assert.equal(createHash('sha256').update(b).digest('hex'), e.sha256, e.name);
  }
  assert.ok(lib!.files.length >= 45);
});

test('images: format, size, EXIF camera, GPS and orientation; corrupt and fake images are rejected', async () => {
  const gps = await facts('photo-with-gps.jpg');
  assert.equal(gps.detected, 'jpeg');
  assert.equal(gps.decoded, true);
  assert.equal(gps.width, 1200);
  assert.equal(gps.exif.gps, true);
  assert.equal(gps.exif.latitude, -33.85681);
  assert.equal(gps.exif.make, 'QA Camera Co');
  const rot = await facts('photo-exif-rotated.jpg');
  assert.equal(rot.exif.orientation, 6);
  assert.equal(rot.displayWidth, 900);
  assert.equal(rot.displayHeight, 1200);
  assert.equal((await facts('photo-landscape.jpg')).exif.gps, false);
  assert.equal((await facts('logo-transparent.png')).hasAlpha, true);
  const corrupt = await facts('corrupt-image.jpg');
  assert.equal(corrupt.decoded, false);
  assert.equal(corrupt.inspection, 'image-rejected');
  const fake = await facts('not-an-image.jpg');
  assert.equal(fake.extensionMatches, false);
  assert.match(fake.mismatch, /Named \.jpg but the content is TEXT/);
  const html = await facts('fake-document.pdf');
  assert.match(html.mismatch, /HTML/);
  assert.equal((await facts('animation.gif')).pages, 6);
});

test('CSV/TSV: delimiter, header, row counts, Unicode with BOM, ragged rows, header-only', async () => {
  const c = await facts('contacts.csv');
  assert.equal(c.rows, 25);
  assert.equal(c.columnCount, 7);
  assert.deepEqual(c.columns.slice(0, 3), ['id', 'first_name', 'last_name']);
  assert.equal(c.delimiter, ',');
  assert.equal((await facts('contacts.tsv')).delimiter, 'tab');
  const semi = await facts('products-semicolon.csv');
  assert.equal(semi.delimiter, ';');
  assert.equal(semi.rows, 20);
  const uni = await inspectFile(join(LIB, 'contacts-unicode.csv'), 'contacts-unicode.csv');
  assert.equal(uni.fact.bom, true);
  assert.equal(uni.fact.rows, 5);
  assert.equal(uni.content.tables![0].rows[1][1], '美咲');
  assert.equal(uni.content.tables![0].rows[1][5], 'Multi-line\nnote');
  const bad = await facts('invalid-columns.csv');
  assert.ok(bad.raggedRows >= 1 || bad.parseErrors);
  assert.equal((await facts('headers-only.csv')).rows, 0);
  assert.equal((await facts('contacts-1000.csv')).rows, 1000);
  assert.equal(sniffDelimiter('a|b|c\n1|2|3\n4|5|6').delimiter, '|');
});

test('Office, ZIP, JSON, XML, calendar, contact and text files', async () => {
  const x = await inspectFile(join(LIB, 'spreadsheet.xlsx'), 'spreadsheet.xlsx');
  assert.deepEqual(
    x.fact.sheets.map((s: any) => s.name),
    ['Products', 'Summary'],
  );
  assert.equal(x.fact.sheets[0].rows, 20);
  assert.equal(x.content.tables![1].rows[1][1], '=SUM(Products!E2:E21)');
  const d = await facts('resume.docx');
  assert.match(d.preview, /Alex Example/);
  const p = await facts('slides.pptx');
  assert.equal(p.slides, 3);
  const z = await facts('archive.zip');
  assert.equal(z.entries, 3);
  assert.ok(z.names.includes('data/contacts.csv'));
  const j = await facts('data.json');
  assert.equal(j.valid, true);
  assert.deepEqual(j.firstArray, { key: 'products', length: 10 });
  assert.equal((await facts('data.xml')).rootElement, 'products');
  const ics = await facts('event.ics');
  assert.equal(ics.events, 1);
  assert.equal(ics.eventList[0].summary, 'QA review meeting');
  assert.equal((await facts('contact.vcf')).names[0], 'Alex Example');
  const e = await facts('empty.txt');
  assert.equal(e.inspection, 'empty');
  assert.match(e.mismatch, /empty/);
  assert.match((await facts('disallowed-type.exe')).mismatch, /Named \.exe/);
  assert.equal(
    detectKind(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'x.svg').kind,
    'svg',
  );
});

test('PDF: pages and text (poppler or the basic reader); image-only PDF has no text layer', async () => {
  const pdf = await facts('document.pdf');
  assert.equal(pdf.pages, 2);
  assert.equal(pdf.hasTextLayer, true);
  assert.match(pdf.preview, /Invoice INV-1001/);
  assert.match(pdf.preview, /Total: \$160\.35/);
  const scan = await facts('scanned-document.pdf');
  assert.equal(scan.pages, 1);
  assert.equal(scan.hasTextLayer, false);
  assert.match(pdfBasicText(await readFile(join(LIB, 'document.pdf'))), /USB-C charger 30W/);
  const big = jpegPdf(await readFile(join(LIB, 'avatar-square.png')), 10, 10);
  assert.equal(detectKind(big, 'a.pdf').kind, 'pdf');
});

test('audio and video via ffprobe when installed', async (t) => {
  if (!(await hasTool('ffprobe'))) return t.skip('ffprobe not installed');
  const v = await facts('video-h264.mp4');
  assert.equal(v.video.codec, 'h264');
  assert.equal(v.width, 1280);
  assert.ok(Math.abs(v.durationS - 5) < 0.2);
  assert.equal(v.audio.codec, 'aac');
  assert.equal((await facts('video-vp9.webm')).video.codec, 'vp9');
  const a = await facts('audio.mp3');
  assert.equal(a.audio.codec, 'mp3');
  assert.equal(a.tags.title, 'QA Tone');
  assert.match(fileSummary(v), /1280x720, 5(\.\d+)? s/);
});

test('generated library files and the upload hint', async () => {
  const lib = (await loadLibrary())!;
  const e = lib.files.find((f) => f.name === 'contacts-100k.csv')!;
  const p = await materialize(lib, e);
  const f = (await inspectFile(p, e.name)).fact;
  assert.equal(f.rows, 100000);
  assert.ok(UPLOAD_HINT.test('Upload a profile photo and check the preview'));
  assert.ok(UPLOAD_HINT.test('drag and drop a file onto the zone'));
  assert.ok(!UPLOAD_HINT.test('Download the invoice and check its total'));
});

test('file viewer page shows facts, rows and warnings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'v12-viewer-'));
  try {
    for (const name of ['contacts.csv', 'not-an-image.jpg', 'spreadsheet.xlsx', 'document.pdf']) {
      const { fact, content } = await inspectFile(join(LIB, name), name);
      const html = await readFile(
        await writeFileViewer({
          id: 'd0',
          name,
          absPath: join(LIB, name),
          dir: join(dir, name),
          origin: 'download',
          pageUrl: 'https://example.com/export',
          fact,
          content,
        }),
        'utf8',
      );
      assert.match(html, new RegExp('<h1>' + name.replace('.', '\\.')));
      if (name === 'contacts.csv') {
        assert.match(html, /25 data row\(s\)/);
        assert.match(html, /alex\.|@example\.com/);
      }
      if (name === 'not-an-image.jpg')
        assert.match(html, /class="warn"[^>]*>Content check: Named \.jpg/);
      if (name === 'spreadsheet.xlsx') assert.match(html, /Sheet: Summary/);
      if (name === 'document.pdf') assert.match(html, /Invoice INV-1001/);
    }
    await writeFile(join(dir, 'x.txt'), '<script>alert(1)</script>');
    const { fact, content } = await inspectFile(join(dir, 'x.txt'), 'x.txt');
    const html = await readFile(
      await writeFileViewer({
        id: 'd1',
        name: 'x.txt',
        absPath: join(dir, 'x.txt'),
        dir: join(dir, 'v'),
        origin: 'download',
        fact,
        content,
      }),
      'utf8',
    );
    assert.ok(!html.includes('<script>alert'), 'content is escaped');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
