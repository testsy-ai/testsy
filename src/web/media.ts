/** Reading the state of audio and video on the page. */
import { type ElementHandle } from 'playwright';
import { resolveRef } from './browser/observe.js';
import {} from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';

// Playback state of a video/audio element (the ref, or the largest player on the page or in any frame), sampled twice
// 1.2 s apart so "playing" means the time really advanced.
export const mediaReading = async (run: BrowserSession, ref: string | null): Promise<string> => {
  const READ = (e: any) => {
    const m =
      e && (e.tagName === 'VIDEO' || e.tagName === 'AUDIO') ? e : e?.querySelector?.('video,audio');
    if (!m) return null;
    const b = m.buffered,
      r = m.getBoundingClientRect();
    return {
      tag: m.tagName.toLowerCase(),
      paused: m.paused,
      ended: m.ended,
      t: Math.round(m.currentTime * 100) / 100,
      duration: Number.isFinite(m.duration)
        ? Math.round(m.duration * 100) / 100
        : m.duration === Infinity
          ? 'live'
          : null,
      readyState: m.readyState,
      networkState: m.networkState,
      error: m.error
        ? { code: m.error.code, message: String(m.error.message || '').slice(0, 120) }
        : null,
      muted: m.muted,
      volume: m.volume,
      rate: m.playbackRate,
      width: m.videoWidth || 0,
      height: m.videoHeight || 0,
      shown: Math.round(r.width) + 'x' + Math.round(r.height),
      src: String(m.currentSrc || m.src || '').slice(-120),
      loop: m.loop,
      controls: m.hasAttribute('controls'),
      bufferedS: b && b.length ? Math.round(b.end(b.length - 1) * 10) / 10 : 0,
      playedS: (() => {
        let t = 0;
        const p = m.played;
        for (let i = 0; p && i < p.length; i++) t += p.end(i) - p.start(i);
        return Math.round(t * 10) / 10;
      })(),
      tracks: [...(m.textTracks || [])].map(
        (t: any) => (t.label || t.language || t.kind) + ' ' + t.kind + ' ' + t.mode,
      ),
      support: m.error
        ? {
            mp4h264: document
              .createElement('video')
              .canPlayType('video/mp4; codecs="avc1.42E01E, mp4a.40.2"'),
            webmVp9: document.createElement('video').canPlayType('video/webm; codecs="vp9, opus"'),
          }
        : undefined,
    };
  };
  let handle: ElementHandle<Element> | null = null,
    where = '';
  if (ref) handle = await resolveRef(run.page!, ref);
  else
    for (const f of run.page!.frames()) {
      const h = await f
        .evaluateHandle(() => {
          const ms = [...document.querySelectorAll('video,audio')] as any[];
          ms.sort((a, b) => {
            const ra = a.getBoundingClientRect(),
              rb = b.getBoundingClientRect();
            return rb.width * rb.height - ra.width * ra.height;
          });
          return ms[0] ?? null;
        })
        .catch(() => null);
      const el = h?.asElement() ?? null;
      if (el) {
        handle = el as ElementHandle<Element>;
        where = f === run.page!.mainFrame() ? '' : ' (in frame ' + f.url().slice(0, 80) + ')';
        break;
      }
      await h?.dispose().catch(() => {});
    }
  if (!handle)
    return 'no video or audio element found on this page or its frames (a canvas or closed-shadow player cannot be read: judge from screenshots)';
  try {
    const a: any = await handle.evaluate(READ);
    if (!a) return 'the ref is not a video/audio element and contains none';
    await run.page!.waitForTimeout(1200);
    const b: any = await handle.evaluate(READ);
    const advanced = b.t > a.t + 0.2,
      state = b.error
        ? 'error'
        : b.ended
          ? b.playedS > 0
            ? 'ended (it played to the end)'
            : 'ended'
          : advanced
            ? 'playing'
            : b.paused
              ? 'paused'
              : 'stalled';
    const parts = [
      state + where,
      'time ' + a.t + '→' + b.t + ' s' + (advanced ? ' (advancing)' : ' (not advancing)'),
      'duration ' + (b.duration ?? 'unknown') + (typeof b.duration === 'number' ? ' s' : ''),
      b.tag + (b.width ? ' ' + b.width + 'x' + b.height + ' shown ' + b.shown : ''),
      'muted=' + b.muted + ' volume=' + b.volume + (b.rate !== 1 ? ' rate=' + b.rate : ''),
      'readyState=' + b.readyState,
      'played ' + b.playedS + ' s in total',
      'buffered to ' + b.bufferedS + ' s',
      ...(b.tracks.length ? ['text tracks: ' + b.tracks.join(', ')] : []),
      ...(b.error
        ? [
            'MEDIA_ERROR code ' +
              b.error.code +
              ' ' +
              b.error.message +
              '; this browser can play mp4/h264: ' +
              (b.support?.mp4h264 || 'no') +
              ', webm/vp9: ' +
              (b.support?.webmVp9 || 'no'),
          ]
        : []),
      'src …' + b.src,
    ];
    return parts.join('; ');
  } finally {
    await handle.dispose().catch(() => {});
  }
};
