/** Files: uploading to the page and opening a file the site produced. */
import { type ElementHandle } from 'playwright';
import { dropFiles } from '../files.js';
import { pathToFileURL } from 'node:url';
import { suppliedFile, uploadableDownload, fileViewer } from '../../engine/supplied-files.js';
import { type ActionHandlers } from './types.js';

export const filesActions = {
  upload: async (run, action, el) => {
    const paths: string[] = [];
    for (const i of [...new Set([action.file, ...(action.files ?? [])])])
      paths.push(
        typeof i === 'string' ? await uploadableDownload(run, i) : await suppliedFile(run, i),
      );
    if (el) {
      // The ref may be the file input itself, its label, a wrapper containing it, or a drop zone without one.
      const input = (
        await el.evaluateHandle((e: any) =>
          e.tagName === 'INPUT' && e.type === 'file'
            ? e
            : e.tagName === 'LABEL' && e.control && e.control.type === 'file'
              ? e.control
              : e.querySelector('input[type=file]'),
        )
      ).asElement();
      if (input) {
        try {
          await (input as ElementHandle<HTMLInputElement>).setInputFiles(paths, {
            timeout: 5000,
          });
        } finally {
          if (input !== el) await input.dispose().catch(() => {});
        }
        return { via: 'file-input', files: paths.length };
      }
      await dropFiles(run, el, paths);
      return { via: 'drop', files: paths.length };
    }
    if (!run.chooser || run.chooser.page() !== run.page)
      throw Error(
        'No pending file chooser on this tab; click the upload control first, or give the ref of the file input, its label or the drop zone',
      );
    await run.chooser.setFiles(paths);
    run.chooser = undefined;
    return { via: 'file-chooser', files: paths.length };
  },
  open_file: async (run, action) => {
    const html = await fileViewer(run, action.file);
    const np = await run.context!.newPage();
    await np.goto(pathToFileURL(html).href, { waitUntil: 'load', timeout: 15000 });
    run.page = np;
    await np.bringToFront();
    return;
  },
} satisfies Partial<ActionHandlers>;
