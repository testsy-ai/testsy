/** Files the request supplies and files the site produces: making them available and viewable. */
import { materialize } from '../files/library.js';
import { inspectFile } from '../files/inspect.js';
import { mkdir, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type RunBasics, type RunFiles } from './context.js';
import { writeFileViewer } from '../files/viewer.js';

// A supplied file by index: the request's own files first, then the QA file library (materialised on first use and
// then listed among originals with its inspection, so the verifier sees exactly what was uploaded).
export const suppliedFile = async (run: RunBasics & RunFiles, index: number) => {
  const known = run.fileAbs.get(index);
  if (known) return known;
  if (index < run.libBase || !run.library) throw Error('File index not supplied: ' + index);
  const e = run.library.files[index - run.libBase];
  if (!e)
    throw Error(
      'File index not supplied: ' +
        index +
        ' (the library has ' +
        run.library.files.length +
        ' files)',
    );
  const abs = await materialize(run.library, e);
  const { fact } = await inspectFile(abs, e.name);
  let path: string | null = null;
  if (fact.bytes <= 5_000_000) {
    await mkdir(join(run.out, 'uploads'), { recursive: true });
    path = 'uploads/' + index + '-' + e.name;
    await copyFile(abs, join(run.out, path));
  }
  run.originals.push({
    id: 'f' + index,
    kind: 'library',
    file: index,
    name: e.name,
    path,
    description: e.description,
    ...fact,
  });
  run.fileAbs.set(index, abs);
  return abs;
};

/** A file this run downloaded (d#), once saved. */
export const downloadedFile = async (run: RunBasics & RunFiles, id: string) => {
  await Promise.allSettled(run.downloadTasks);
  const d = run.downloads.find((x) => x.id === id);
  if (!d)
    throw Error(
      'No download ' +
        id +
        (run.downloads.length
          ? '; downloads: ' + run.downloads.map((x) => x.id + ' ' + x.name).join(', ')
          : '; nothing was downloaded in this run'),
    );
  if (d.status !== 'saved')
    throw Error('Download ' + id + ' was not saved: ' + (d.error ?? d.status));
  return {
    abs: join(run.out, d.path),
    name: d.name as string,
    pageUrl: d.pageUrl as string | undefined,
  };
};

/** A downloaded file under its own name, for an upload (the saved copy's name carries its download number). */
export const uploadableDownload = async (run: RunBasics & RunFiles, id: string) => {
  const d = await downloadedFile(run, id);
  const dir = join(run.out, 'uploads', id);
  await mkdir(dir, { recursive: true });
  await copyFile(d.abs, join(dir, d.name));
  return join(dir, d.name);
};

// File viewer tab for a download (d#) or a supplied/library file (f#).
export const fileViewer = async (run: RunBasics & RunFiles, id: string) => {
  const cachedView = run.viewers.get(id);
  if (cachedView) return cachedView;
  let abs: string, name: string, origin: string, pageUrl: string | undefined;
  if (id.startsWith('d')) {
    ({ abs, name, pageUrl } = await downloadedFile(run, id));
    origin = 'download';
  } else {
    const index = Number(id.slice(1));
    abs = await suppliedFile(run, index);
    const o = run.originals.find((x) => x.file === index);
    name = o?.name ?? id;
    origin = o?.kind === 'library' ? 'library' : 'supplied';
  }
  const { fact, content } = await inspectFile(abs, name);
  const html = await writeFileViewer({
    id,
    name,
    absPath: abs,
    dir: join(run.out, 'files', id),
    origin,
    pageUrl,
    fact,
    content,
  });
  run.viewers.set(id, html);
  return html;
};
