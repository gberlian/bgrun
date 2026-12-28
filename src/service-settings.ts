import { isAbsolute, resolve } from 'node:path';
import { getBgrHome, getDatabasePath } from './paths';
import { DEFAULT_STOP_TIMEOUT_MS } from './process-tree';

export interface ServiceOptions {
  /** Ownership group; kept across restarts, filters list({group}). */
  group?: string;
  /** Restart after a crash and, with the boot entry installed, after a reboot. */
  guard?: boolean;
  /** MiB for the service and everything it starts. Linux ends it at the limit; needs root to place the account. Turns the guard on. null removes it. */
  memoryLimitMb?: number | null;
  /** Swap in MiB, enforced by Linux. Without it a service with a memory limit gets none. null removes it. */
  swapLimitMb?: number | null;
  /** service (default): out of memory ends the whole service and the guard starts it again. program: only the program that ran out ends. */
  outOfMemoryEnds?: 'service' | 'program' | null;
  /** Time between the stop signal and a forced kill. Default 10 000. */
  stopTimeoutMs?: number;
  /** Private KEY=VALUE file, read at every start. bgrun stores its path, never its values. null removes it. */
  envFile?: string | null;
  /** Processor cores, such as 2.5. Enforced by Linux; needs root to place the account. null removes it. */
  cpuLimit?: number | null;
  /** Most processes and threads at once. Enforced by Linux, as cpuLimit. null removes it. */
  processLimit?: number | null;
  /** Read-only system, private /tmp and /dev, no new privileges, other processes hidden (Linux with bubblewrap). null removes it. */
  sandbox?: { writable?: string[]; hide?: string[] } | null;
  /** With sandbox: services of this account whose state and logs the main program may read, and which it may restart, with createServiceControl. Turns the guard on. null removes it. */
  control?: string[] | null;
  /** Such as 0077. null removes it. */
  umask?: string | null;
  /** Shell command run after every start. null removes it. */
  afterStart?: string | null;
  /** Run the command again this many seconds after it ended. Turns the guard on. null removes it. */
  everySeconds?: number | null;
  /** With everySeconds: end a run that takes longer. null removes it. */
  runTimeoutSeconds?: number | null;
}

/** Settings bgrun keeps with a service even when its env is replaced. */
const SETTING_KEYS = [
  'BGR_GROUP',
  'BGR_KEEP_ALIVE',
  'BGR_MEMORY_LIMIT_MB',
  'BGR_MEMORY_LIMIT',
  'BGR_MEMORY_RESTART',
  'BGR_SWAP_LIMIT_MB',
  'BGR_OUT_OF_MEMORY_ENDS',
  'BGR_STOP_TIMEOUT_MS',
  'BGR_ENV_FILE',
  'BGR_DEPENDS_ON',
  'BGR_CPU_LIMIT',
  'BGR_PROCESS_LIMIT',
  'BGR_READ_ONLY',
  'BGR_WRITABLE',
  'BGR_HIDE',
  'BGR_UMASK',
  'BGR_AFTER_START',
  'BGR_EVERY_S',
  'BGR_RUN_TIMEOUT_S',
  'BGR_CONTROL',
];

/** Settings that only a new start can apply. */
export const LAUNCH_KEYS = [
  'BGR_ENV_FILE', 'BGR_READ_ONLY', 'BGR_WRITABLE', 'BGR_HIDE', 'BGR_UMASK', 'BGR_AFTER_START', 'BGR_EVERY_S', 'BGR_RUN_TIMEOUT_S',
];

function positive(name: string, value: number | null, least: number): string | null {
  if (value === null) return null;
  if (!(value >= least)) throw new Error(`${name} must be at least ${least}`);
  return String(value);
}

function pathList(name: string, paths: string[] = []): string | null {
  for (const path of paths)
    if (!isAbsolute(path) || path.includes(':')) throw new Error(`${name} needs absolute paths without a colon: '${path}'`);
  return paths.length ? paths.map((path) => resolve(path)).join(':') : null;
}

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
  if (options.swapLimitMb !== undefined) settings.BGR_SWAP_LIMIT_MB = positive('swapLimitMb', options.swapLimitMb, 0);
  if (options.outOfMemoryEnds !== undefined) {
    if (![null, 'service', 'program'].includes(options.outOfMemoryEnds)) throw new Error("outOfMemoryEnds must be 'service' or 'program'");
    const program = options.outOfMemoryEnds === 'program';
    settings.BGR_OUT_OF_MEMORY_ENDS = program ? 'program' : null;
    if (program) {
      if (guard === false) throw new Error('Ending only the program that ran out of memory needs the guard');
      guard = true;
    }
  }
  if (options.everySeconds !== undefined) {
    settings.BGR_EVERY_S = positive('everySeconds', options.everySeconds, 1);
    if (options.everySeconds !== null) {
      if (guard === false) throw new Error('A repeating job needs the guard');
      guard = true;
    }
  }
  if (options.runTimeoutSeconds !== undefined)
    settings.BGR_RUN_TIMEOUT_S = positive('runTimeoutSeconds', options.runTimeoutSeconds, 1);
  if (options.cpuLimit !== undefined) settings.BGR_CPU_LIMIT = positive('cpuLimit', options.cpuLimit, 0.01);
  if (options.processLimit !== undefined) {
    if (options.processLimit !== null && !Number.isInteger(options.processLimit)) throw new Error('processLimit must be a whole number');
    settings.BGR_PROCESS_LIMIT = positive('processLimit', options.processLimit, 1);
  }
  if (options.sandbox !== undefined) {
    const both = options.sandbox?.hide?.find((path) => options.sandbox!.writable?.includes(path));
    if (both) throw new Error(`'${both}' cannot be both hidden and writable`);
    settings.BGR_READ_ONLY = options.sandbox ? 'true' : null;
    settings.BGR_WRITABLE = pathList('writable', options.sandbox?.writable);
    settings.BGR_HIDE = pathList('hide', options.sandbox?.hide);
  }
  if (options.control !== undefined) {
    for (const name of options.control ?? [])
      if (!name.trim() || name !== name.trim() || /[:/]/.test(name)) throw new Error(`control needs names of services: '${name}'`);
    settings.BGR_CONTROL = [...new Set(options.control ?? [])].join(':') || null;
    if (settings.BGR_CONTROL) {
      if (guard === false) throw new Error('Control of approved services needs the guard');
      guard = true;
    }
  }
  if (options.umask !== undefined) {
    if (options.umask !== null && !/^[0-7]{3,4}$/.test(options.umask)) throw new Error('umask must look like 0077');
    settings.BGR_UMASK = options.umask;
  }
  if (options.afterStart !== undefined) settings.BGR_AFTER_START = options.afterStart || null;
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

/** Approved services need the guard: it answers the requests. */
export function assertControlGuarded(env: Record<string, string>): void {
  if (env.BGR_CONTROL && env.BGR_KEEP_ALIVE !== 'true')
    throw new Error('Control of approved services (--control) needs the guard. Remove the approvals first: control: null');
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
