/**
 * Where a run's traffic leaves from (a country's proxy, and the phone's time zone, locale and location set to match)
 * belongs to the hosted service. Here a run uses the computer's own network: no plan, no relay.
 */
export type PublicEgress = {
  mode: 'proxy' | 'direct';
  reason: string;
  label: string | null;
  country: string | null;
  locale: string | null;
  timezone: string | null;
  geo: { latitude: number; longitude: number } | null;
};
export type EgressRecord = PublicEgress & {
  applied: {
    network: string;
    timezone: string | null;
    locale: string | null;
    location: string | null;
  };
};
/** No relay: 0 means none (device/manager.ts does not look for one). */
export const RELAY_PORTS = { android: 0, ios: 0 } as const;
export function loadPublicEgress(): PublicEgress | null {
  return null;
}
export async function applyFingerprint(
  _platform: 'ios' | 'android',
  _deviceId: string,
  _appId: string,
  _e: PublicEgress,
  _log: (m: string) => void,
): Promise<EgressRecord['applied'] & { launchArgs: string[]; launchEnv: Record<string, string> }> {
  throw new Error('egress plans are part of the hosted service, not this package');
}
