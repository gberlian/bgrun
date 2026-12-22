import { createHash } from 'node:crypto';
import { canonicalPath, getBgrHome, getDatabasePath } from './paths';

/** Every service carries the id of the bgrun home that started it, so another home with the same names never touches it. */
export function serviceOwnerId(): string {
  const key = JSON.stringify([canonicalPath(getBgrHome()), canonicalPath(getDatabasePath())]);
  return createHash('sha256').update(key).digest('hex').slice(0, 24);
}
