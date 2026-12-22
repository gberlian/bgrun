import { resolve } from 'node:path';
import { getBgrHome, getDatabasePath } from './paths';
import { DEFAULT_STOP_TIMEOUT_MS } from './process-tree';

export interface ServiceOptions {
  /** Ownership group; kept across restarts, filters list({group}). */
  group?: string;
  /** Restart after a crash and, with the boot entry installed, after a reboot. */
  guard?: boolean;
  /** Restart when the whole process tree stays above this many MiB. Turns the guard on. null removes it. */
  memoryLimitMb?: number | null;
  /** Time between the stop signal and a forced kill. Default 10 000. */
  stopTimeoutMs?: number;
  /** Private KEY=VALUE file, read at every start. bgrun stores its path, never its values. null removes it. */
  envFile?: string | null;
}

/** Settings bgrun keeps with a service even when its env is replaced. */
const SETTING_KEYS = [
  'BGR_GROUP',
  'BGR_KEEP_ALIVE',
  'BGR_MEMORY_LIMIT_MB',
  'BGR_MEMORY_LIMIT',
  'BGR_MEMORY_RESTART',
  'BGR_STOP_TIMEOUT_MS',
  'BGR_ENV_FILE',
  'BGR_DEPENDS_ON',
];

export type ServiceSettings = Record<string, string | null>;

export function toServiceSettings(options: ServiceOptions): ServiceSettings {
  const settings: ServiceSettings = {};
  if (options.group) settings.BGR_GROUP = options.group;
  let guard = options.guard;
  if (options.memoryLimitMb === null) {
    settings.BGR_MEMORY_LIMIT_MB = null;
    settings.BGR_MEMORY_LIMIT = null;
  } else if (options.memoryLimitMb !== undefined) {
    if (!(options.memoryLimitMb > 0)) throw new Error('memoryLimitMb must be above 0');
    if (guard === false) throw new Error('A memory limit needs the guard');
    settings.BGR_MEMORY_LIMIT_MB = String(options.memoryLimitMb);
    guard = true;
  }
  if (guard !== undefined) settings.BGR_KEEP_ALIVE = guard ? 'true' : null;
  if (options.stopTimeoutMs !== undefined) {
    if (!(options.stopTimeoutMs >= 0)) throw new Error('stopTimeoutMs must be 0 or more');
    settings.BGR_STOP_TIMEOUT_MS = String(options.stopTimeoutMs);
  }
  if (options.envFile !== undefined)
    settings.BGR_ENV_FILE = options.envFile === null ? null : resolve(options.envFile);
  return settings;
}

export function applySettings(env: Record<string, string>, settings: ServiceSettings): Record<string, string> {
  const next = { ...env };
  for (const [key, value] of Object.entries(settings)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

export function pickSettings(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => SETTING_KEYS.includes(key)));
}

export function stopTimeoutOf(env: Record<string, string>): number {
  const value = Number(env.BGR_STOP_TIMEOUT_MS || NaN);
  return value >= 0 ? value : DEFAULT_STOP_TIMEOUT_MS;
}

/**
 * What a guarded service inherits. It is the same at the first start and at every restart by the
 * guard, so a service cannot work once because of a variable that only one shell had.
 */
export function cleanEnvironment(): Record<string, string> {
  const keep = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_.*|TZ|TMPDIR|BUN_INSTALL|XDG_.*|BGR_STARTUP_HEALTH_GRACE_MS|BGR_GUARD_INTERVAL_MS)$/;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && (process.platform === 'win32' || keep.test(key))) env[key] = value;
  }
  return { ...env, BGRUN_HOME: getBgrHome(), BGRUN_DB: getDatabasePath() };
}
