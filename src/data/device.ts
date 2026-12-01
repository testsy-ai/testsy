/** The device a run emulates (desktop, tablet, mobile or a custom viewport), as a request field and as resolved. Plain data: no browser here. */
import { z } from 'zod';

/** Emulated device for a run: desktop (default), tablet, mobile, or a custom viewport. Tablet and mobile are touch
 * devices: clicks become taps, there is no hover or mouse wheel, swipes are touch drags and zoom is a pinch. The user
 * agent keeps the real Chromium version and names a matching Android device (the engine is Chromium). */
export const deviceSchema = z
  .union([
    z.enum(['desktop', 'tablet', 'mobile']),
    z
      .object({
        width: z.number().int().min(320).max(3840),
        height: z.number().int().min(320).max(2400),
        touch: z.boolean().default(false),
        mobile: z.boolean().default(false),
      })
      .strict(),
  ])
  .default('desktop');

export type DeviceRequest = z.infer<typeof deviceSchema>;

export type Device = {
  name: string;
  viewport: { width: number; height: number };
  touch: boolean;
  mobile: boolean;
  userAgent: string;
};

export function resolveDevice(d: DeviceRequest | undefined, baseUserAgent: string): Device {
  const v = /Chrome\/([\d.]+)/.exec(baseUserAgent)?.[1] ?? '141.0.0.0';
  const phoneUA = `Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Mobile Safari/537.36`;
  const tabletUA = `Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`;
  if (!d || d === 'desktop')
    return {
      name: 'desktop',
      viewport: { width: 1280, height: 800 },
      touch: false,
      mobile: false,
      userAgent: baseUserAgent,
    };
  if (d === 'mobile')
    return {
      name: 'mobile',
      viewport: { width: 412, height: 914 },
      touch: true,
      mobile: true,
      userAgent: phoneUA,
    };
  if (d === 'tablet')
    return {
      name: 'tablet',
      viewport: { width: 820, height: 1180 },
      touch: true,
      mobile: true,
      userAgent: tabletUA,
    };
  // The review video encoder needs even dimensions: an odd custom size is rounded down by one pixel.
  const w = d.width - (d.width % 2),
    h = d.height - (d.height % 2);
  return {
    name: `custom ${w}x${h}${d.touch ? ' touch' : ''}`,
    viewport: { width: w, height: h },
    touch: d.touch,
    mobile: d.mobile,
    userAgent: d.mobile ? (d.width >= 768 ? tabletUA : phoneUA) : baseUserAgent,
  };
}
