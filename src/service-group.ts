import { randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { parseMemoryLimitMb } from './guard-policy';
import { serviceOwnerId } from './service-owner';

const CGROUPS = '/sys/fs/cgroup';
const ROOT = join(CGROUPS, 'bgrun');

/** Root gives account $U its own part of the control group tree. ctl holds the bgrun commands root runs for it. */
export const ACCOUNT_GROUP_SETUP = `R=${CGROUPS}; A="$R/bgrun/$U"; C='+cpu +memory +pids'
[ "$(stat -fc %T $R)" = cgroup2fs ] || exit 1
mkdir -p "$A" && echo "$C" > $R/cgroup.subtree_control && echo "$C" > $R/bgrun/cgroup.subtree_control || exit 1
mkdir -p "$A/ctl" && echo "$C" > "$A/cgroup.subtree_control" || exit 1
for d in "$A" "$A/ctl"; do chown "$U" "$d" "$d/cgroup.procs" "$d/cgroup.subtree_control" "$d/cgroup.threads" || exit 1; done`;

/** For root: run a command as $1 inside that account's group, or outside any when Linux has no control groups v2. */
export const ENTER_ACCOUNT_GROUP = `U=$1; shift
if ( ${ACCOUNT_GROUP_SETUP} ) 2>/dev/null; then echo 0 > "${ROOT}/$U/ctl/cgroup.procs"; fi
exec "$@"`;

export function currentUser(): string {
  try {
    return userInfo().username;
  } catch {
    return `uid-${process.getuid?.() ?? 0}`;
  }
}

export const accountGroup = (user = currentUser()) => join(ROOT, user);

/** Needs root and control groups v2; null when either is missing, as in most containers. */
export function prepareAccountGroup(user: string): string | null {
  if (process.platform !== 'linux' || process.getuid!() !== 0) return null;
  const result = Bun.spawnSync(['/bin/sh', '-c', `U=$1
${ACCOUNT_GROUP_SETUP}`, 'sh', user], { stdout: 'ignore', stderr: 'ignore' });
  return result.exitCode === 0 ? accountGroup(user) : null;
}

export function groupOfPid(pid: number): string | null {
  try {
    const path = readFileSync(`/proc/${pid}/cgroup`, 'utf8').match(/^0::(.*)$/m)?.[1];
    return path ? join(CGROUPS, path) : null;
  } catch {
    return null;
  }
}

/** The control group bgrun made for this one service, if it runs in one. */
export function serviceGroupOf(pid: number): string | null {
  const group = groupOfPid(pid);
  return group?.startsWith(`${ROOT}/`) && basename(group).startsWith('s-') ? group : null;
}

/** This account's group, when this process may put services into it. Linux lets only root bring a process in from outside. */
export function usableGroup(): string | null {
  if (process.platform !== 'linux') return null;
  if (process.getuid!() === 0) return prepareAccountGroup('root');
  const own = accountGroup();
  if (!`${groupOfPid(process.pid) ?? ''}/`.startsWith(`${own}/`)) return null;
  try {
    // Read-only inside an isolated service.
    accessSync(join(own, 'cgroup.procs'), constants.W_OK);
    return own;
  } catch {
    return null;
  }
}

export const systemName = () => (({ darwin: 'macOS', win32: 'Windows' }) as Record<string, string>)[process.platform] ?? process.platform;

/** Refuse limits that Linux would not enforce here. */
export function assertLimits(env: Record<string, string>): void {
  const memory = Number(env.BGR_MEMORY_LIMIT_MB) > 0;
  const asked = memory || env.BGR_CPU_LIMIT || env.BGR_PROCESS_LIMIT || env.BGR_SWAP_LIMIT_MB || env.BGR_OUT_OF_MEMORY_ENDS;
  if (!asked || usableGroup()) return;
  const why = process.platform === 'linux' ? 'need root: run bgrun as root with --user <account>' : `are not supported on ${systemName()}`;
  const instead = memory ? '. To let the guard restart a guarded service above a size instead, set memory_limit = "500m" under [bgr] in its .config.toml, or BGR_MEMORY_LIMIT in the env option of the SDK' : '';
  throw new Error(`Memory, CPU and process limits ${why}${instead}`);
}

export const newRunId = () => randomBytes(6).toString('hex');
const groupPrefix = () => `s-${serviceOwnerId().slice(0, 8)}-`;
export const groupOfRun = (runId: string) => join(accountGroup(), `${groupPrefix()}${runId}`);

export function applyLimits(group: string, env: Record<string, string>): void {
  const set = (file: string, value: string) => {
    const path = join(group, file);
    if (existsSync(path)) writeFileSync(path, value);
    else if (value !== 'max' && (file !== 'memory.swap.max' || env.BGR_SWAP_LIMIT_MB)) throw new Error(`Linux offers no ${file} for this account`);
  };
  const memoryMb = env.BGR_MEMORY_RESTART === 'false' && !env.BGR_MEMORY_LIMIT_MB ? 0 : parseMemoryLimitMb(env);
  const bytes = (mb: number) => String(Math.floor(mb * 1024 * 1024));
  // Out of memory ends the whole service, so the guard starts it again complete, unless it asked to lose one program only.
  set('memory.oom.group', env.BGR_OUT_OF_MEMORY_ENDS === 'program' ? '0' : '1');
  // Without a swap limit a leaking service would fill the swap all services share before it reaches its memory limit.
  set('memory.swap.max', env.BGR_SWAP_LIMIT_MB ? bytes(Number(env.BGR_SWAP_LIMIT_MB)) : memoryMb ? '0' : 'max');
  set('memory.max', memoryMb ? bytes(memoryMb) : 'max');
  if (env.BGR_CPU_LIMIT) set('cpu.max', `${Math.round(Number(env.BGR_CPU_LIMIT) * 100_000)} 100000`);
  else set('cpu.max', 'max');
  set('pids.max', env.BGR_PROCESS_LIMIT || 'max');
}

/** A new group for one start of a service, or null when this process may not make one. */
export function createServiceGroup(runId: string, env: Record<string, string>): string | null {
  if (!usableGroup()) {
    assertLimits(env);
    return null;
  }
  const group = groupOfRun(runId);
  mkdirSync(group);
  try {
    applyLimits(group, env);
  } catch (error) {
    removeGroup(group);
    throw error;
  }
  return group;
}

export function groupMembers(group: string): number[] {
  try {
    return readFileSync(join(group, 'cgroup.procs'), 'utf8').split('\n').map(Number).filter((pid) => pid > 0);
  } catch {
    return [];
  }
}

function countOf(group: string, file: string, event: string): number {
  try {
    const line = readFileSync(join(group, file), 'utf8').split('\n').find((item) => item.startsWith(`${event} `));
    return Number(line?.split(' ')[1] ?? 0);
  } catch {
    return 0;
  }
}

/** How often Linux ended a process of this group for lack of memory. */
export const outOfMemoryKills = (group: string) => countOf(group, 'memory.events', 'oom_kill');

/** How often Linux refused this group a new process or thread. It ends nothing. */
export const processLimitHits = (group: string) => countOf(group, 'pids.events', 'max');

export function isMemoryEnforced(pid: number): boolean {
  const group = serviceGroupOf(pid);
  try {
    return group !== null && readFileSync(join(group, 'memory.max'), 'utf8').trim() !== 'max';
  } catch {
    return false;
  }
}

export function killGroup(group: string): void {
  if (existsSync(group)) writeFileSync(join(group, 'cgroup.kill'), '1');
}

/** Linux refuses to remove a group that still has processes. */
export function removeGroup(group: string): void {
  try {
    rmdirSync(group);
  } catch {}
}

/** Remove empty groups that crashed services left behind. */
export function sweepGroups(): void {
  if (process.platform !== 'linux') return;
  const account = accountGroup();
  if (!existsSync(account)) return;
  for (const name of readdirSync(account)) {
    if (!name.startsWith(groupPrefix())) continue;
    const group = join(account, name);
    try {
      if (Date.now() - statSync(group).mtimeMs > 60_000 && !groupMembers(group).length) removeGroup(group);
    } catch {}
  }
}
