/**
 * Slim iPhone Simulators (system daemons a test does not need turned off, so a phone boots and runs faster) belong to
 * the hosted service. Here every simulator is a stock one: `slimOn` is false and the reports say so.
 */
export type SlimLookup = {
  service: string;
  label: string;
  category: string;
  requestor: string;
  times: number;
  benign?: boolean;
};
export type SlimRelated = {
  service: string;
  category: string;
  requestor: string;
  requestorCategory: string;
  times: number;
};
export type SlimReport = {
  mode: 'off' | 'safe' | 'app';
  categories: string[] | 'stock' | null;
  lookups: SlimLookup[];
  related?: SlimRelated[];
  tainted: boolean;
};
export type AppDeclares = {
  plist: Set<string>;
  entitlements: Set<string>;
  frameworks: Set<string>;
  extensions: Set<string>;
};
export type AppProfile = { mode: 'safe' | 'app'; stock: boolean; reason: string };

export const slimOn = (): boolean => false;
export async function appExecutable(_build: string | undefined): Promise<string | null> {
  return null;
}
export async function currentCategories(
  _udid: string,
  _evenWhenOff = false,
): Promise<string[] | 'stock' | null> {
  return 'stock';
}
export async function scanFailedLookups(
  _udid: string,
  _since: Date,
  _app: { pids: Iterable<number>; executable?: string | null },
  categories: string[] | 'stock' | null,
): Promise<SlimReport> {
  return { mode: 'off', categories, lookups: [], tainted: false };
}
const hosted = (): never => {
  throw new Error('slim simulators are part of the hosted service, not this package');
};
export async function readAppDeclares(_appPath: string): Promise<AppDeclares> {
  return hosted();
}
export function profileForApp(
  _d: AppDeclares | null,
  _scenario: string | undefined,
  _mode?: 'safe' | 'app',
): AppProfile {
  return hosted();
}
