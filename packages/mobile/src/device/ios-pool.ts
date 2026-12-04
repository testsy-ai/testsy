/**
 * A brand-new iPhone Simulator for every run, cloned from a prepared one, belongs to the hosted service's device pool.
 * Here a run uses the simulator the request names, or a booted one (device/manager.ts); the pool is never on.
 */
const hosted = (): never => {
  throw new Error('the iOS device pool is part of the hosted service, not this package');
};
export const isUsed = (_udid: string): boolean => false;
export function markUsed(_udid: string): void {}
export async function freshPhone(
  _name: string,
  _log: (m: string) => void,
  _opts: { scenario?: string; build?: string; from?: { type: string; runtime: string } } = {},
): Promise<string> {
  return hosted();
}
export async function slimFor(
  _udid: string,
  _scenario: string | undefined,
  _log: (m: string) => void,
  _build?: string,
): Promise<void> {}
