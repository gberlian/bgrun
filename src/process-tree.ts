import { SYSTEM_FOLDER } from './system-folder';
import { existsSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { getProcessBirthId } from './process-identity';
import { groupMembers, groupOfRun, killGroup, removeGroup, serviceGroupOf } from './service-group';
import { serviceOwnerId } from './service-owner';

export type ProcessRow = {
  pid: number;
  ppid: number;
  pgid: number;
  rssBytes: number;
  zombie: boolean;
};
export type ProcessTable = Map<number, ProcessRow>;

export const DEFAULT_STOP_TIMEOUT_MS = 10_000;
const KILL_WAIT_MS = 3_000;

export function parseProcessTable(output: string): ProcessTable {
  const table: ProcessTable = new Map();
  for (const line of output.split('\n')) {
    const [pid, ppid, pgid, rss, stat] = line.trim().split(/ +/);
    if (!Number(pid) || !stat) continue;
    table.set(Number(pid), {
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      rssBytes: Number(rss) * 1024,
      zombie: stat.startsWith('Z'),
    });
  }
  return table;
}

/** One snapshot of all processes (Unix). Throws instead of returning a partial view. */
export function readProcessTable(): ProcessTable {
  const result = Bun.spawnSync(
    ['ps', '-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'rss=', '-o', 'stat='],
    { cwd: SYSTEM_FOLDER, stdout: 'pipe', stderr: 'ignore' },
  );
  const table = parseProcessTable(result.stdout.toString());
  if (result.exitCode !== 0 || !table.has(process.pid))
    throw new Error('Cannot read the process table');
  return table;
}

/** Descendants of root, leaf first. A pid in skip is left out with everything below it. */
export function descendantsOf(
  table: ProcessTable,
  root: number,
  skip: ReadonlySet<number> = new Set(),
): number[] {
  const children = new Map<number, number[]>();
  for (const row of table.values()) {
    const list = children.get(row.ppid) ?? [];
    list.push(row.pid);
    children.set(row.ppid, list);
  }
  const found: number[] = [];
  const visit = (parent: number) => {
    for (const child of children.get(parent) ?? []) {
      if (child === parent || skip.has(child)) continue;
      visit(child);
      found.push(child);
    }
  };
  visit(root);
  return found;
}

export function treeMemoryBytes(
  table: ProcessTable,
  root: number,
  skip?: ReadonlySet<number>,
): number {
  return [root, ...descendantsOf(table, root, skip)].reduce(
    (sum, pid) => sum + (table.get(pid)?.rssBytes ?? 0),
    0,
  );
}

export function processCwd(pid: number): string | null {
  try {
    if (process.platform === 'linux') return readlinkSync(`/proc/${pid}/cwd`);
    const output = Bun.spawnSync(['lsof', '-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
      cwd: SYSTEM_FOLDER,
      stdout: 'pipe',
      stderr: 'ignore',
    }).stdout.toString();
    return output.match(/^n(.*)$/m)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** The files a process writes its output and errors to. */
export function processOutputs(pid: number): string[] {
  if (process.platform === 'linux') {
    return [1, 2].flatMap((fd) => {
      try {
        const path = readlinkSync(`/proc/${pid}/fd/${fd}`);
        return path.startsWith('/') ? [path] : [];
      } catch {
        return [];
      }
    });
  }
  const output = Bun.spawnSync(['lsof', '-a', '-p', String(pid), '-d', '1,2', '-Fn'], {
    cwd: SYSTEM_FOLDER,
    stdout: 'pipe',
    stderr: 'ignore',
  }).stdout.toString();
  return [...output.matchAll(/^n([/].*)$/gm)].map((match) => match[1]!);
}

/** run is the id of one start; empty for services started by an older bgrun. */
export type ServiceMarker = { name: string; owner: string; run: string };

/** The service name and bgrun home each process carries in its environment, when readable. */
export function readServiceMarkers(pids: readonly number[]): Map<number, ServiceMarker> {
  const markers = new Map<number, ServiceMarker>();
  if (!pids.length) return markers;
  const key = 'BGR_PROCESS_NAME=';
  if (process.platform === 'linux') {
    for (const pid of pids) {
      try {
        const entries = readFileSync(`/proc/${pid}/environ`, 'utf8').split(String.fromCharCode(0));
        const value = (name: string) => entries.find((item) => item.startsWith(name))?.slice(name.length);
        const name = value(key);
        if (name) markers.set(pid, { name, owner: value('BGR_PROCESS_OWNER=') ?? '', run: value('BGR_RUN_ID=') ?? '' });
      } catch {}
    }
    return markers;
  }
  const output = Bun.spawnSync(
    ['ps', '-E', '-ww', '-o', 'pid=', '-o', 'command=', '-p', pids.join(',')],
    { cwd: SYSTEM_FOLDER, stdout: 'pipe', stderr: 'ignore' },
  ).stdout.toString();
  for (const line of output.split('\n')) {
    const marker = line.match(/ BGR_PROCESS_NAME=(.*?)(?= [A-Za-z_][A-Za-z0-9_]*=|$)/);
    if (marker) {
      const owner = line.match(/ BGR_PROCESS_OWNER=([0-9a-f]+)/)?.[1] ?? '';
      const run = line.match(/ BGR_RUN_ID=([0-9a-f]+)/)?.[1] ?? '';
      markers.set(parseInt(line.trim(), 10), { name: marker[1]!.trim(), owner, run });
    }
  }
  return markers;
}

function isPresent(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === 'EPERM';
  }
}

function send(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error: any) {
    if (error?.code !== 'ESRCH') throw error;
  }
}

async function waitForExit(pids: number[], timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    let left = pids.filter(isPresent);
    if (left.length) {
      const table = readProcessTable();
      left = left.filter((pid) => table.has(pid) && !table.get(pid)!.zombie);
    }
    if (!left.length || Date.now() >= deadline) return left;
    await Bun.sleep(100);
  }
}

/** Processes of one start of a service, also those that detached and lost their parent (Linux). */
function pidsOfRun(table: ProcessTable, name: string, run: string | undefined): number[] {
  if (process.platform !== 'linux' || !run) return [];
  return [...readServiceMarkers([...table.keys()])]
    .filter(([pid, marker]) => marker.run === run && marker.name === name && !table.get(pid)!.zombie)
    .map(([pid]) => pid);
}

/** The first program in an isolation, which has PID 2 there. One in another isolation made inside it does not count. */
export function isFirstInside(pid: number, sandbox: number): boolean {
  const ids = (id: number) => (/^NSpid:(.*)$/m.exec(readFileSync(`/proc/${id}/status`, 'utf8'))?.[1] ?? '').trim().split(/[^0-9]+/);
  try {
    const [inner, outer] = [ids(pid), ids(sandbox)];
    return inner.at(-1) === '2' && outer.at(-1) === '1' && inner.length === outer.length;
  } catch {
    return false; // It ended meanwhile.
  }
}

/** The sandbox itself ends at once on TERM and takes the program with it, so only the program is asked. */
export function sandboxPids(table: ProcessTable, root: number): Set<number> {
  if (process.platform !== 'linux') return new Set();
  const isSandbox = (pid: number) => {
    try {
      return readFileSync(`/proc/${pid}/comm`, 'utf8').trim() === 'bwrap';
    } catch {
      return false;
    }
  };
  if (!isSandbox(root)) return new Set();
  const children = [...table.values()].filter((row) => row.ppid === root).map((row) => row.pid);
  return new Set([root, ...children.filter(isSandbox)]);
}

/** End whatever is still in a service's control group, then remove the group. */
export async function endGroup(group: string, own: ReadonlySet<number> = new Set()): Promise<void> {
  const left = () => groupMembers(group).filter((pid) => !own.has(pid));
  const deadline = Date.now() + KILL_WAIT_MS;
  while (left().length) {
    if (groupMembers(group).some((pid) => own.has(pid))) for (const pid of left()) send(pid, 'SIGKILL');
    else killGroup(group);
    if (Date.now() >= deadline) throw new Error(`PID ${left().join(', ')} did not exit`);
    await Bun.sleep(50);
  }
  removeGroup(group);
}

/** TERM, wait up to timeoutMs, then KILL what is left. Returns true when KILL was needed. */
async function endProcesses(
  pids: number[],
  force: boolean,
  timeoutMs: number,
  sandbox: ReadonlySet<number> = new Set(),
): Promise<boolean> {
  const births = new Map(pids.map((pid) => [pid, getProcessBirthId(pid)]));
  let left = pids;
  if (!force) {
    const asked = pids.filter((pid) => !sandbox.has(pid));
    for (const pid of asked.length ? asked : pids) send(pid, 'SIGTERM');
    left = await waitForExit(pids, timeoutMs);
  }
  // A pid can be reused while waiting, so only KILL the process seen at the start.
  left = left.filter((pid) => births.get(pid) && getProcessBirthId(pid) === births.get(pid));
  if (!left.length) return false;
  for (const pid of left) send(pid, 'SIGKILL');
  const stuck = await waitForExit(left, KILL_WAIT_MS);
  if (stuck.length) throw new Error(`PID ${stuck.join(', ')} did not exit`);
  return !force;
}

/** This process and its parents, so a service can restart itself through bgrun. */
function ownAncestry(table: ProcessTable): Set<number> {
  const own = new Set<number>();
  let pid = process.pid;
  while (pid > 1 && !own.has(pid)) {
    own.add(pid);
    pid = table.get(pid)?.ppid ?? 0;
  }
  return own;
}

/** End a service with everything it started, except other bgrun services and their children. */
export async function endProcessTree(
  root: number,
  registered: ReadonlySet<number>,
  options: { force?: boolean; timeoutMs?: number } = {},
): Promise<boolean> {
  const table = readProcessTable();
  const group = [...table.values()].filter((row) => row.pgid === root).map((row) => row.pid);
  const candidates = [...new Set([...descendantsOf(table, root), ...group])];
  const markers = readServiceMarkers([root, ...candidates]);
  const skip = new Set(registered);
  // macOS hides the environment of its own programs, such as /bin/bash; the rest of the group shares it.
  const rootMarker = markers.get(root) ?? group.map((pid) => markers.get(pid)).find(Boolean);
  for (const pid of candidates) {
    const marker = markers.get(pid);
    // bgrun starts every service as the leader of its own group.
    if (!marker || table.get(pid)?.pgid !== pid) continue;
    if (marker.name !== rootMarker?.name || marker.owner !== rootMarker?.owner) skip.add(pid);
  }
  skip.delete(root);
  const own = ownAncestry(table);
  const serviceGroup = serviceGroupOf(root);
  const detached = [
    ...(rootMarker ? pidsOfRun(table, rootMarker.name, rootMarker.run) : []),
    ...(serviceGroup ? groupMembers(serviceGroup) : []),
  ];
  const targets = [...new Set([...descendantsOf(table, root, skip), ...group, ...detached])].filter(
    (pid) => pid !== root && !own.has(pid) && !skip.has(pid),
  );
  const killed = await endProcesses(
    [...targets, root],
    Boolean(options.force),
    options.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS,
    sandboxPids(table, root),
  );
  if (serviceGroup) await endGroup(serviceGroup, own);
  return killed;
}

/** End what is left in a process group the caller started itself, so its processes need no marker. */
export async function endOwnProcessGroup(pgid: number, registered: ReadonlySet<number>, timeoutMs: number): Promise<void> {
  const table = readProcessTable();
  if (table.has(pgid) && !table.get(pgid)!.zombie) return;
  const pids = [...table.values()]
    .filter((row) => row.pgid === pgid && !row.zombie && !registered.has(row.pid))
    .map((row) => row.pid);
  if (pids.length) await endProcesses(pids, false, timeoutMs);
}

/** After a crash, end children the dead service left behind; they may still hold its port. */
export async function endLeftovers(
  name: string,
  deadPid: number,
  registered: ReadonlySet<number>,
  timeoutMs = DEFAULT_STOP_TIMEOUT_MS,
  adoptedCwd?: string,
  runId?: string,
): Promise<number> {
  if (process.platform === 'win32' || deadPid <= 1) return 0;
  const table = readProcessTable();
  let ended = 0;
  if (runId && process.platform === 'linux') {
    const ancestry = ownAncestry(table);
    const serviceGroup = groupOfRun(runId);
    const detached = [...new Set([...pidsOfRun(table, name, runId), ...groupMembers(serviceGroup)])].filter(
      (pid) => !ancestry.has(pid) && !registered.has(pid),
    );
    if (detached.length) await endProcesses(detached, false, timeoutMs);
    await endGroup(serviceGroup, ancestry);
    ended = detached.length;
  }
  // The PID belongs to a newer process, and so does its group.
  if (table.has(deadPid) && !table.get(deadPid)!.zombie) return ended;
  const own = ownAncestry(table);
  const group = [...table.values()]
    .filter((row) => row.pgid === deadPid && !row.zombie)
    .map((row) => row.pid)
    .filter((pid) => !own.has(pid) && !registered.has(pid));
  const markers = readServiceMarkers(group);
  const owner = serviceOwnerId();
  // Children without a home marker are ours only if this home started the dead process.
  const { getProcess, lastStartedPid } = await import('./db');
  const ownStart = lastStartedPid(name) === deadPid;
  const saved = getProcess(name);
  const logs = new Set([saved?.stdout_path, saved?.stderr_path].flatMap((path) => (path && existsSync(path) ? [realpathSync(path)] : [])));
  const leftovers = group.filter((pid) => {
    // An adopted service has no marker of its own; its group and working folder identify it.
    if (adoptedCwd) return processCwd(pid) === adoptedCwd;
    const marker = markers.get(pid);
    // macOS hides the environment of its own programs, such as /bin/sh. The open log files prove them.
    if (!marker) return ownStart && processOutputs(pid).some((path) => logs.has(path));
    return marker.name === name && (marker.owner ? marker.owner === owner : ownStart);
  });
  if (leftovers.length) await endProcesses(leftovers, false, timeoutMs);
  return ended + leftovers.length;
}
