/**
 * What the hunt is for, fetched from the relay and remembered on this device.
 *
 * FR-004c promises the remembered hunt reopens offline and FR-004b promises the frequency is in
 * the primary view — which together mean the target cannot live only in a fetch. Cached here so
 * the second promise survives the first.
 */
import type { Target } from '../ui/target.js';
import { getMeta, setMeta, type FoxmapperDb } from './store.js';

/** The relay answered 404: the hunt was purged, or the code never existed. */
export const HUNT_GONE = 'gone';

function targetKey(huntCode: string): string {
  return `target:${huntCode}`;
}

function cachedTarget(db: FoxmapperDb, huntCode: string): Promise<Target | undefined> {
  return getMeta<Target>(db, targetKey(huntCode));
}

/**
 * The target, or `undefined` when this device has never been told it, or {@link HUNT_GONE}.
 *
 * Never throws: any failure short of a 404 falls back to the last target this device was told.
 */
export async function fetchTarget(
  db: FoxmapperDb,
  apiOrigin: string,
  huntCode: string,
): Promise<Target | typeof HUNT_GONE | undefined> {
  try {
    const response = await fetch(`${apiOrigin}/api/hunts/${huntCode}`);

    // 404 is the one answer that means something rather than nothing: this hunt is gone.
    if (response.status === 404) return HUNT_GONE;

    // Any other bad answer — a 5xx, a captive portal's login page — tells us nothing about the
    // target, so it falls back to what this device was last told. **Bad network is the more
    // common field failure than no network**, and it was the one case the cache did not cover.
    if (!response.ok) return cachedTarget(db, huntCode);

    const detail = (await response.json()) as { target: Target };
    await setMeta(db, targetKey(huntCode), detail.target);
    return detail.target;
  } catch {
    // Offline, or a body that would not parse. Whatever this device was last told still stands —
    // and if it was never told, the primary view says the target is unknown rather than
    // inventing a plausible one.
    return cachedTarget(db, huntCode);
  }
}
