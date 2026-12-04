// Data the device agent puts on the phone before or during a test (device knowledge pack, step 1): a sample photo, a
// contact card, a parsed contact/event/route/permission request. Pure helpers; the platform code is in hardware.ts.
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b: Buffer) => {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** A small solid-colour PNG (64×64), enough for a gallery, a picker or an upload; colour from the name so files differ. */
export function samplePng(file: string, name = 'qa'): string {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const rgb = [64 + (h & 127), 64 + ((h >> 7) & 127), 64 + ((h >> 14) & 127)],
    w = 64;
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.from(Array.from({ length: w }, () => rgb).flat()),
  ]);
  const chunk = (t: string, d: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(d.length);
    const td = Buffer.concat([Buffer.from(t), d]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(w, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  writeFileSync(
    file,
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: w }, () => row)))),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  );
  return file;
}

export type Contact = { name: string; phone?: string; email?: string };
/** "Name; phone; email" (phone and email optional, any order after the name). */
export function parseContact(v: string | undefined): Contact {
  const parts = (v ?? '')
    .split(/[;|]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length || !/[a-z]/i.test(parts[0]!))
    throw new Error('addContact needs text "Name; phone; email" (phone and email optional)');
  const c: Contact = { name: parts[0]!.slice(0, 80) };
  for (const p of parts.slice(1)) {
    if (/@/.test(p)) c.email = p.slice(0, 120);
    else if (/^[+\d][\d\s().-]{3,}$/.test(p)) c.phone = p.replace(/[^\d+]/g, '');
  }
  return c;
}
export function vcard(c: Contact): string {
  const [first, ...rest] = c.name.split(/\s+/);
  const last = rest.join(' ');
  return [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `N:${last};${first};;;`,
    `FN:${c.name}`,
    ...(c.phone ? [`TEL;TYPE=CELL:${c.phone}`] : []),
    ...(c.email ? [`EMAIL:${c.email}`] : []),
    'END:VCARD',
    '',
  ].join('\r\n');
}
export function contactFact(list: Contact[], want?: string): string {
  const w = (want ?? '').toLowerCase(),
    hit = w
      ? list.filter((c) =>
          [c.name, c.phone, c.email].some((x) => (x ?? '').toLowerCase().includes(w)),
        )
      : list;
  if (!list.length) return 'The phone has no contacts';
  return hit.length
    ? `Contacts${w ? ` matching "${want}"` : ''}: ${hit
        .slice(0, 20)
        .map((c) => [c.name, c.phone, c.email].filter(Boolean).join(', '))
        .join(' | ')}`
    : `No contact matches "${want}" (the phone has ${list.length}: ${list
        .slice(0, 8)
        .map((c) => c.name)
        .join(', ')})`;
}

/** "grant photos" | "revoke location" | "reset all" → action + a service name the platform maps. */
export const PERMISSION_SERVICES = [
  'camera',
  'photos',
  'location',
  'location-always',
  'contacts',
  'calendar',
  'reminders',
  'microphone',
  'motion',
  'notifications',
  'media-library',
  'phone',
  'sms',
  'nearby',
  'all',
] as const;
export function parsePermission(v: string | undefined): {
  action: 'grant' | 'revoke' | 'reset';
  service: (typeof PERMISSION_SERVICES)[number];
} {
  const m = /^\s*(grant|allow|revoke|deny|reset)\s+([a-z-]+)\s*$/i.exec(v ?? '');
  const service = (m?.[2] ?? '').toLowerCase() as (typeof PERMISSION_SERVICES)[number];
  if (!m || !PERMISSION_SERVICES.includes(service))
    throw new Error(
      `permission needs text "grant|revoke|reset <${PERMISSION_SERVICES.join('|')}>", got "${v ?? ''}"`,
    );
  const a = m[1]!.toLowerCase();
  return {
    action: a === 'allow' ? 'grant' : a === 'deny' ? 'revoke' : (a as 'grant' | 'revoke' | 'reset'),
    service,
  };
}
/** Android runtime permissions behind each service (API 35). */
export const ANDROID_PERMISSIONS: Record<string, string[]> = {
  camera: ['android.permission.CAMERA'],
  photos: [
    'android.permission.READ_MEDIA_IMAGES',
    'android.permission.READ_MEDIA_VIDEO',
    'android.permission.READ_MEDIA_VISUAL_USER_SELECTED',
  ],
  location: [
    'android.permission.ACCESS_FINE_LOCATION',
    'android.permission.ACCESS_COARSE_LOCATION',
  ],
  'location-always': [
    'android.permission.ACCESS_FINE_LOCATION',
    'android.permission.ACCESS_COARSE_LOCATION',
    'android.permission.ACCESS_BACKGROUND_LOCATION',
  ],
  contacts: ['android.permission.READ_CONTACTS', 'android.permission.WRITE_CONTACTS'],
  calendar: ['android.permission.READ_CALENDAR', 'android.permission.WRITE_CALENDAR'],
  microphone: ['android.permission.RECORD_AUDIO'],
  motion: ['android.permission.ACTIVITY_RECOGNITION', 'android.permission.BODY_SENSORS'],
  notifications: ['android.permission.POST_NOTIFICATIONS'],
  'media-library': ['android.permission.READ_MEDIA_AUDIO'],
  phone: ['android.permission.CALL_PHONE', 'android.permission.READ_PHONE_STATE'],
  sms: [
    'android.permission.SEND_SMS',
    'android.permission.RECEIVE_SMS',
    'android.permission.READ_SMS',
  ],
  nearby: [
    'android.permission.BLUETOOTH_SCAN',
    'android.permission.BLUETOOTH_CONNECT',
    'android.permission.NEARBY_WIFI_DEVICES',
  ],
  reminders: [],
};
/** iOS Simulator privacy services (simctl privacy, iOS 27); camera, notifications, phone, sms, nearby have none. */
export const IOS_PRIVACY: Record<string, string | undefined> = {
  photos: 'photos',
  location: 'location',
  'location-always': 'location-always',
  contacts: 'contacts',
  calendar: 'calendar',
  reminders: 'reminders',
  microphone: 'microphone',
  motion: 'motion',
  'media-library': 'media-library',
  all: 'all',
};

/** "lat,lon; lat,lon; … @ 15" (metres per second, default 15) — at least two points. */
export function parseRoute(v: string | undefined): {
  points: { lat: number; lon: number }[];
  speed: number;
} {
  const [pts, sp] = (v ?? '').split('@');
  const points = (pts ?? '')
    .split(';')
    .map((p) => /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(p))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ lat: Number(m[1]), lon: Number(m[2]) }));
  if (points.length < 2 || points.some((p) => Math.abs(p.lat) > 90 || Math.abs(p.lon) > 180))
    throw new Error(
      'locationRoute needs text "lat,lon; lat,lon; … @ speed m/s" with at least two points',
    );
  // "10", "10 m/s", "10 metres per second", "36 km/h", "22 mph" → metres per second (15 when none is given)
  const m =
    /(\d+(?:\.\d+)?)\s*(km\s*\/\s*h|kph|kilometres? per hour|kilometers? per hour|mph|miles? per hour)?/i.exec(
      sp ?? '',
    );
  const raw = m ? Number(m[1]) * (!m[2] ? 1 : /mph|mile/i.test(m[2]) ? 0.44704 : 1 / 3.6) : 15;
  const speed = Math.min(300, Math.max(1, Math.round(raw * 10) / 10 || 15));
  return { points, speed };
}
/** What a started route means for the next steps: its length and how long the phone takes to cover it (it keeps moving
 *  after the action returns; starting it again begins at the first point). */
export function routeFact(r: { points: { lat: number; lon: number }[]; speed: number }): string {
  const rad = (d: number) => (d * Math.PI) / 180;
  let m = 0;
  for (let i = 1; i < r.points.length; i++) {
    const a = r.points[i - 1]!,
      b = r.points[i]!;
    const h =
      Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
      Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
    m += 2 * 6371000 * Math.asin(Math.sqrt(h));
  }
  const sec = Math.ceil(m / r.speed);
  return `Moving along ${r.points.length} points at ${r.speed} m/s: about ${Math.round(m)} m, which takes about ${sec} s. The phone keeps moving after this action returns — wait about ${sec} s before reading the result; starting the route again begins at its first point`;
}
/** "Title; 2026-11-03T10:00; 60" (start local ISO, minutes, default 60). */
export function parseEvent(v: string | undefined): {
  title: string;
  start: number;
  minutes: number;
} {
  const [title, start, mins] = (v ?? '').split(';').map((s) => s.trim());
  const t = Date.parse(start ?? '');
  if (!title || Number.isNaN(t))
    throw new Error('addEvent needs text "Title; 2026-11-03T10:00; minutes"');
  return {
    title: title.slice(0, 120),
    start: t,
    minutes: Math.min(24 * 60, Math.max(5, Number(mins ?? 60) || 60)),
  };
}

// ---- Bundled sample media (fixtures/media; the runner kit ships it as media/ and sets QA_MEDIA_DIR) ----
// What a test can ask for by name: a video, a Live Photo (photo + clip sharing a content identifier), a photo of a
// receipt (printed text), geotagged trip photos on different days, a picture, a 3-page PDF form, contacts (.vcf).
export const MEDIA_SETS: Record<string, string[]> = {
  video: ['qa-clip.mp4'],
  'live photo': ['qa-live.jpg', 'qa-live.mov'],
  receipt: ['qa-receipt.jpg'],
  picture: ['qa-picture.png'],
  trip: [
    'qa-trip-sydney-1.jpg',
    'qa-trip-sydney-2.jpg',
    'qa-trip-sydney-3.jpg',
    'qa-trip-melbourne-1.jpg',
    'qa-trip-melbourne-2.jpg',
  ],
  pdf: ['qa-form.pdf'],
  contacts: ['qa-contacts.vcf'],
  // AndroidWorld's Chrome task pages (Apache 2.0): a maze, a drawing pad, a memory sum; each shows "Success!" when solved.
  'web tasks': ['qa-aw-maze.html', 'qa-aw-draw.html', 'qa-aw-multiply.html'],
};
export function mediaDir(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const d of [
    process.env.QA_MEDIA_DIR,
    path.resolve(here, '../../fixtures/media'),
    path.resolve(here, 'media'),
    path.resolve(process.cwd(), 'media'),
    path.resolve(process.cwd(), 'fixtures/media'),
  ])
    if (d && existsSync(path.join(d, 'qa-clip.mp4'))) return d;
  return null;
}
/** The bundled files a value names: a set ("video", "live photo", "receipt", "trip photos", "picture", "pdf", "contacts")
 *  or a bundled file name ("qa-form.pdf"). null when it names none (the caller makes a plain sample instead). */
export function bundledMedia(value?: string, exact = false): string[] | null {
  const dir = mediaDir();
  if (!dir || !value) return null;
  const v = value.trim().toLowerCase();
  if (existsSync(path.join(dir, path.basename(v))) && /^qa-[\w.-]+$/.test(path.basename(v)))
    return [path.join(dir, path.basename(v))];
  if (exact) return null; // (a file name that is not a bundled one gets sample content under that name)
  const key = /live/.test(v)
    ? 'live photo'
    : /video|clip|movie/.test(v)
      ? 'video'
      : /receipt|text/.test(v)
        ? 'receipt'
        : /trip|travel|geotag|places|memor/.test(v)
          ? 'trip'
          : /androidworld|web task|maze|html/.test(v)
            ? 'web tasks'
            : /\bpdf\b|form/.test(v)
              ? 'pdf'
              : /vcf|vcard|contacts? file/.test(v)
                ? 'contacts'
                : /picture|image/.test(v)
                  ? 'picture'
                  : null;
  return key ? MEDIA_SETS[key]!.map((f) => path.join(dir, f)).filter((f) => existsSync(f)) : null;
}
export const isVideo = (f: string) => /\.(mp4|mov|m4v)$/i.test(f);
