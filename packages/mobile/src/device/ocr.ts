// Text on a screenshot, with where it is: what a person reads on the screen. Used to tap visible text precisely on
// screens the accessibility tree does not cover (system prompts and sheets, other apps). macOS: Apple's Vision
// framework through a small helper compiled once per host (Xcode is there on every Mac runner); elsewhere: tesseract
// when installed. Boxes are fractions of the image (0–1, top-left origin); words carry their own boxes.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../util/exec.js';
import { wordsIn } from '../util/words.js';

export type OcrBox = { x: number; y: number; w: number; h: number };
export type OcrLine = OcrBox & {
  text: string;
  conf: number;
  words: Array<OcrBox & { text: string }>;
};

const SWIFT = `import Vision
import AppKit
import Foundation
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let img = NSImage(contentsOf: url), let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { exit(2) }
let req = VNRecognizeTextRequest(); req.recognitionLevel = .accurate; req.usesLanguageCorrection = false
try VNImageRequestHandler(cgImage: cg).perform([req])
func box(_ b: CGRect) -> [String: Double] { ["x": Double(b.minX), "y": Double(1 - b.maxY), "w": Double(b.width), "h": Double(b.height)] }
var out: [[String: Any]] = []
for o in req.results ?? [] {
  guard let c = o.topCandidates(1).first else { continue }
  var line: [String: Any] = box(o.boundingBox); line["text"] = c.string; line["conf"] = Double(c.confidence)
  var words: [[String: Any]] = []
  c.string.enumerateSubstrings(in: c.string.startIndex..., options: .byWords) { w, r, _, _ in
    if let w = w, let b = try? c.boundingBox(for: r)?.boundingBox { var e: [String: Any] = box(b); e["text"] = w; words.append(e) }
  }
  line["words"] = words; out.append(line)
}
print(String(data: try JSONSerialization.data(withJSONObject: out), encoding: .utf8)!)
`;

let helper: Promise<string> | null = null;
/** The compiled Vision helper (cached by source hash under the runner home). */
function visionHelper(): Promise<string> {
  return (helper ??= (async () => {
    const dir = path.join(
      process.env.QA_RUNNER_HOME ?? path.join(os.homedir(), '.qa-runner'),
      'bin',
    );
    mkdirSync(dir, { recursive: true });
    const bin = path.join(
      dir,
      `qa-ocr-${createHash('sha1').update(SWIFT).digest('hex').slice(0, 10)}`,
    );
    if (existsSync(bin)) return bin;
    const src = `${bin}.swift`;
    writeFileSync(src, SWIFT);
    const r = await run('xcrun', ['swiftc', '-O', src, '-o', bin], { timeoutMs: 180_000 });
    if (r.code !== 0) {
      helper = null;
      throw new Error(`text recognition helper did not build: ${r.stderr.slice(0, 300)}`);
    }
    return bin;
  })());
}

export async function ocr(png: string): Promise<OcrLine[]> {
  if (process.platform === 'darwin') {
    const r = await run(await visionHelper(), [png], { timeoutMs: 30_000 });
    if (r.code !== 0) throw new Error(`text recognition failed: ${r.stderr.slice(0, 200)}`);
    return JSON.parse(r.stdout) as OcrLine[];
  }
  // tesseract TSV: level 5 = word, grouped into lines by block/paragraph/line numbers.
  const r = await run('tesseract', [png, 'stdout', 'tsv'], { timeoutMs: 60_000 }).catch(() => null);
  if (!r || r.code !== 0)
    throw new Error('text recognition is not available on this host (no tesseract)');
  const rows = r.stdout
    .split('\n')
    .slice(1)
    .map((l) => l.split('\t'))
    .filter((c) => c.length >= 12 && c[0] === '5' && c[11]!.trim());
  // The image's own size, from the PNG header (sips is macOS only: on Linux the words' extent stood in for it, so every
  // position came out stretched)
  let size: { stdout: string } | null = null;
  try {
    const b = readFileSync(png);
    if (b.length > 24 && b.readUInt32BE(12) === 0x49484452)
      size = { stdout: `pixelWidth: ${b.readUInt32BE(16)}\npixelHeight: ${b.readUInt32BE(20)}` };
  } catch {
    /* below */
  }
  size ??= await run('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', png]).catch(() => null);
  const W =
      Number(/pixelWidth: (\d+)/.exec(size?.stdout ?? '')?.[1]) ||
      Math.max(...rows.map((c) => Number(c[6]) + Number(c[8]))),
    H =
      Number(/pixelHeight: (\d+)/.exec(size?.stdout ?? '')?.[1]) ||
      Math.max(...rows.map((c) => Number(c[7]) + Number(c[9])));
  const lines = new Map<string, OcrLine>();
  for (const c of rows) {
    const key = c.slice(2, 5).join('.'),
      w = {
        text: c[11]!,
        x: Number(c[6]) / W,
        y: Number(c[7]) / H,
        w: Number(c[8]) / W,
        h: Number(c[9]) / H,
      };
    const l = lines.get(key);
    if (!l) {
      lines.set(key, { ...w, conf: Number(c[10]) / 100, words: [w] });
      continue;
    }
    const x2 = Math.max(l.x + l.w, w.x + w.w),
      y2 = Math.max(l.y + l.h, w.y + w.h);
    l.x = Math.min(l.x, w.x);
    l.y = Math.min(l.y, w.y);
    l.w = x2 - l.x;
    l.h = y2 - l.y;
    l.text += ` ${w.text}`;
    l.words.push(w);
  }
  return [...lines.values()];
}

const norm = (s: string) =>
  s
    .normalize('NFKC')
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
/** Where `text` is on the screen: a whole line equal to it first, then a run of words equal to it, then a line that
 *  contains it. Several equally good matches: an error naming them (the controller then uses the grid). */
export function findText(
  lines: OcrLine[],
  text: string,
): { box: OcrBox; matched: string } | { error: string } {
  const q = norm(text);
  if (!q) return { error: 'tapText needs the text to tap' };
  const exact = lines.filter((l) => norm(l.text) === q);
  if (exact.length === 1) return { box: exact[0]!, matched: exact[0]!.text };
  const runs: Array<{ box: OcrBox; matched: string }> = [];
  const qw = q.split(' ');
  for (const l of lines)
    for (let i = 0; i + qw.length <= l.words.length; i++) {
      const ws = l.words.slice(i, i + qw.length);
      if (ws.map((w) => norm(w.text)).join(' ') !== q) continue;
      const x = Math.min(...ws.map((w) => w.x)),
        y = Math.min(...ws.map((w) => w.y)),
        x2 = Math.max(...ws.map((w) => w.x + w.w)),
        y2 = Math.max(...ws.map((w) => w.y + w.h));
      runs.push({ box: { x, y, w: x2 - x, h: y2 - y }, matched: ws.map((w) => w.text).join(' ') });
    }
  if (exact.length === 0 && runs.length === 1) return runs[0]!;
  const many =
    exact.length > 1
      ? exact.map((l) => ({ box: l as OcrBox, matched: l.text }))
      : runs.length > 1
        ? runs
        : [];
  if (many.length)
    return {
      error: `"${text}" is on the screen ${many.length} times (at ${many.map((m) => `${Math.round((m.box.x + m.box.w / 2) * 100)}%,${Math.round((m.box.y + m.box.h / 2) * 100)}%`).join('; ')}): tap it with tapCell`,
    };
  const contains = lines.filter((l) => wordsIn(norm(l.text), q));
  if (contains.length === 1) return { box: contains[0]!, matched: contains[0]!.text };
  return {
    error: contains.length
      ? `"${text}" is part of ${contains.length} lines on the screen: give the whole text, or use tapBox`
      : `no text "${text}" on the screen (seen: ${lines
          .slice(0, 12)
          .map((l) => `"${l.text}"`)
          .join(', ')})`,
  };
}
