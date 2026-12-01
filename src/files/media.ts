/** Reading image metadata (EXIF) and probing audio and video files. */
import { hasTool, run } from './tools.js';

// ---------------------------------------------------------------------------------------------------------- EXIF
export /** Minimal TIFF/EXIF reader: camera make/model, date, orientation, GPS presence and position. */
function readExif(exif: Buffer | undefined) {
  if (!exif || exif.length < 14) return null;
  const b = exif,
    o = b.subarray(0, 6).toString('latin1') === 'Exif\x00\x00' ? 6 : 0;
  const le = b.subarray(o, o + 2).toString('latin1') === 'II';
  if (!le && b.subarray(o, o + 2).toString('latin1') !== 'MM') return null;
  const ok = (p: number, n: number) => o + p >= 0 && o + p + n <= b.length;
  const u16 = (p: number) => (ok(p, 2) ? (le ? b.readUInt16LE(o + p) : b.readUInt16BE(o + p)) : 0),
    u32 = (p: number) => (ok(p, 4) ? (le ? b.readUInt32LE(o + p) : b.readUInt32BE(o + p)) : 0);
  type Tag = { type: number; count: number; at: number };
  const ifd = (p: number) => {
    const out = new Map<number, Tag>();
    if (p <= 0 || !ok(p, 2)) return out;
    const n = Math.min(u16(p), 500);
    for (let i = 0; i < n; i++) {
      const e = p + 2 + i * 12;
      if (!ok(e, 12)) break;
      const type = u16(e + 2),
        count = u32(e + 4),
        size = ([0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8][type] ?? 1) * count;
      out.set(u16(e), { type, count, at: size > 4 ? u32(e + 8) : e + 8 });
    }
    return out;
  };
  const str = (t?: Tag) =>
    t && ok(t.at, t.count)
      ? b
          .subarray(o + t.at, o + t.at + t.count)
          .toString('latin1')
          .replace(/\0+$/, '')
          .trim()
      : undefined;
  const short = (t?: Tag) => (t ? u16(t.at) : undefined);
  const rat = (t: Tag, i: number) => u32(t.at + i * 8) / (u32(t.at + i * 8 + 4) || 1);
  const ifd0 = ifd(u32(4)),
    sub = ifd0.get(0x8769) ? ifd(u32(ifd0.get(0x8769)!.at)) : new Map<number, Tag>(),
    gps = ifd0.get(0x8825) ? ifd(u32(ifd0.get(0x8825)!.at)) : new Map<number, Tag>();
  const out: any = {
    make: str(ifd0.get(0x010f)),
    model: str(ifd0.get(0x0110)),
    software: str(ifd0.get(0x0131)),
    dateTime: str(sub.get(0x9003)) ?? str(ifd0.get(0x0132)),
    orientation: short(ifd0.get(0x0112)),
    gps: gps.size > 0,
  };
  const lat = gps.get(2),
    lon = gps.get(4);
  if (lat && lon && lat.count >= 3 && lon.count >= 3) {
    const dms = (t: Tag) => rat(t, 0) + rat(t, 1) / 60 + rat(t, 2) / 3600;
    out.latitude = Math.round((str(gps.get(1)) === 'S' ? -dms(lat) : dms(lat)) * 1e5) / 1e5;
    out.longitude = Math.round((str(gps.get(3)) === 'W' ? -dms(lon) : dms(lon)) * 1e5) / 1e5;
  }
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

// ---------------------------------------------------------------------------------------------------------- media
export async function probeMedia(path: string) {
  if (!(await hasTool('ffprobe')))
    return { inspection: 'not-decoded', reason: 'ffprobe is not installed on this runner' };
  try {
    const j = JSON.parse(
      await run(
        'ffprobe',
        ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path],
        20000,
      ),
    );
    const streams = j.streams ?? [],
      v = streams.find((s: any) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1),
      a = streams.find((s: any) => s.codec_type === 'audio'),
      sub = streams.filter((s: any) => s.codec_type === 'subtitle');
    const fps = (r: string) => {
      const [n, d] = String(r ?? '')
        .split('/')
        .map(Number);
      return n && d ? Math.round((n / d) * 100) / 100 : undefined;
    };
    const rot = v
      ? Number(
          v.tags?.rotate ??
            (v.side_data_list ?? []).find((d: any) => d.rotation !== undefined)?.rotation ??
            0,
        )
      : 0;
    const tags = j.format?.tags
      ? Object.fromEntries(
          Object.entries(j.format.tags)
            .filter(([k]) => /^(title|artist|album|comment|creation_time)$/i.test(k))
            .map(([k, val]) => [k.toLowerCase(), String(val).slice(0, 120)]),
        )
      : {};
    const dur = Number(j.format?.duration ?? v?.duration ?? a?.duration);
    const f: any = {
      inspection: 'decoded-media',
      decoded: true,
      container: j.format?.format_name,
      durationS: Number.isFinite(dur) ? Math.round(dur * 100) / 100 : undefined,
      bitRate: Number(j.format?.bit_rate) || undefined,
      video: v
        ? {
            codec: v.codec_name,
            profile: v.profile,
            width: v.width,
            height: v.height,
            fps: fps(v.avg_frame_rate || v.r_frame_rate),
            pixelFormat: v.pix_fmt,
            ...(rot ? { rotation: rot } : {}),
          }
        : undefined,
      audio: a
        ? {
            codec: a.codec_name,
            sampleRate: Number(a.sample_rate) || undefined,
            channels: a.channels,
          }
        : undefined,
      subtitles: sub.length ? sub.map((s: any) => s.tags?.language ?? s.codec_name) : undefined,
      tags: Object.keys(tags).length ? tags : undefined,
    };
    if (v) {
      f.width = v.width;
      f.height = v.height;
    }
    for (const k of Object.keys(f)) if (f[k] === undefined) delete f[k];
    return f;
  } catch (e: any) {
    return {
      inspection: 'media-rejected',
      decoded: false,
      reason:
        'ffprobe could not read this file: ' +
        String(e?.stderr || e?.message || e)
          .split('\n')[0]
          .slice(0, 200),
    };
  }
}
