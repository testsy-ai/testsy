/** The run's own video: Chromium's frames, timed so the review video can be cut to the actions. */
import type { BrowserContext, CDPSession, Page } from 'playwright';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import sharp from 'sharp';
import type { VideoFrame } from '../../report/motion-review.js';

type Recording = {
  session: CDPSession;
  encoder: ChildProcessWithoutNullStreams;
  done: Promise<void>;
  chain: Promise<void>;
  frames: number;
  stopped: boolean;
  error?: string;
};
/** Companion native Chromium frame stream. Playwright's raw video remains intact.
 * Every encoded input frame has its own tab/time/viewport provenance. The shared
 * renderer verifies the final frame counts before using any clip.
 */
export class VisionVideoClock {
  private pages = new Map<Page, { key: string; ready: Promise<Recording | undefined> }>();
  private frames: VideoFrame[] = [];
  private errors: string[] = [];
  private activeKey: string | undefined;
  capturing = false;
  constructor(
    private out: string,
    private started: number,
    private viewport: { width: number; height: number },
  ) {}
  now() {
    return Date.now() - this.started;
  }
  key(page: Page) {
    return this.pages.get(page)?.key;
  }
  activate(page: Page) {
    this.activeKey = this.key(page);
  }
  attach(context: BrowserContext, page: Page) {
    if (this.pages.has(page)) return;
    const key = 'tab-' + this.pages.size;
    const ready = this.start(context, page, key).catch((e) => {
      this.errors.push(String(e));
      return undefined;
    });
    this.pages.set(page, { key, ready });
    this.activate(page);
  }
  async ready(page: Page) {
    await this.pages.get(page)?.ready;
  }
  private async start(context: BrowserContext, page: Page, key: string): Promise<Recording> {
    await mkdir(resolve(this.out, 'video'), { recursive: true });
    const session = await context.newCDPSession(page),
      video = 'video/native-' + key + '.mp4',
      fps = 25;
    const encoder = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'image2pipe',
        '-framerate',
        String(fps),
        '-vcodec',
        'mjpeg',
        '-i',
        'pipe:0',
        '-an',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '23',
        '-pix_fmt',
        'yuv420p',
        '-threads',
        '2',
        '-movflags',
        '+faststart',
        resolve(this.out, video),
      ],
      { stdio: 'pipe' },
    );
    let stderr = '';
    encoder.stderr.on('data', (b) => {
      stderr = (stderr + String(b)).slice(-4000);
    });
    encoder.stdin.on('error', () => {});
    const done = new Promise<void>((ok, fail) => {
      encoder.once('error', fail);
      encoder.once('close', (code) =>
        code === 0 ? ok() : fail(Error('Native video encoder failed: ' + stderr)),
      );
    });
    done.catch(() => {});
    const state: Recording = {
      session,
      encoder,
      done,
      chain: Promise.resolve(),
      frames: 0,
      stopped: false,
    };
    session.on('Page.screencastFrame', (event) => {
      // Background tabs remain in the exact encoded clock, but are excluded from
      // customer clips by the renderer's existing capture-frame filter.
      const atMs = this.now(),
        capture = this.capturing || key !== this.activeKey,
        bytes = Buffer.from(event.data, 'base64');
      const ack = () =>
        session.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {});
      if (state.stopped) {
        void ack();
        return;
      }
      state.chain = state.chain
        .then(async () => {
          if (state.error) return;
          const dimensions = await sharp(bytes).metadata(),
            normal =
              dimensions.width === this.viewport.width &&
              dimensions.height === this.viewport.height;
          const frame = normal
            ? bytes
            : await sharp(bytes)
                .resize(this.viewport.width, this.viewport.height, {
                  fit: 'contain',
                  background: '#000',
                })
                .jpeg()
                .toBuffer();
          await new Promise<void>((ok, fail) =>
            encoder.stdin.write(frame, (e) => (e ? fail(e) : ok())),
          );
          this.frames.push({
            video,
            frame: state.frames++,
            fps,
            atMs,
            targetId: key,
            capture,
            normalViewport: normal,
            width: this.viewport.width,
            height: this.viewport.height,
            sourceWidth: dimensions.width ?? 0,
            sourceHeight: dimensions.height ?? 0,
          });
        })
        .catch((e) => {
          state.error = String(e);
          this.errors.push(state.error);
        })
        .finally(ack);
    });
    try {
      await session.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 80,
        maxWidth: this.viewport.width,
        maxHeight: this.viewport.height,
        everyNthFrame: 1,
      });
    } catch (e) {
      encoder.stdin.end();
      await done.catch(() => {});
      await session.detach().catch(() => {});
      throw e;
    }
    return state;
  }
  async stop() {
    for (const { ready } of this.pages.values()) {
      const s = await ready;
      if (!s) continue;
      s.stopped = true;
      await s.session.send('Page.stopScreencast').catch(() => {});
      await s.chain;
      s.encoder.stdin.end();
      const timer = setTimeout(() => s.encoder.kill('SIGKILL'), 30000);
      try {
        await s.done;
      } catch (e) {
        this.errors.push(String(e));
      } finally {
        clearTimeout(timer);
        await s.session.detach().catch(() => {});
      }
    }
    await writeFile(
      resolve(this.out, 'video-recording.json'),
      JSON.stringify(
        {
          kind: 'native-cdp-frame-clock',
          timing: 'frame-receipt-wall-clock',
          frames: this.frames.length,
          errors: this.errors,
        },
        null,
        2,
      ),
    );
    if (this.errors.length) return; // A partial encoder must never look synchronized.
    await writeFile(
      resolve(this.out, 'video-clock.jsonl'),
      this.frames
        .sort((a, b) => a.atMs - b.atMs)
        .map((f) => JSON.stringify(f))
        .join('\n') + '\n',
    );
  }
}
