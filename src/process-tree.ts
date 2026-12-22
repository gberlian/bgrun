import { readFileSync } from 'node:fs';
import { getProcessBirthId } from './process-identity';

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
    { stdout: 'pipe', stderr: 'ignore' },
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

/** The bgrun service name each process carries in its environment, when readable. */
export function readServiceMarkers(pids: readonly number[]): Map<number, string> {
  const markers = new Map<number, string>();
  if (!pids.length) return markers;
  const key = 'BGR_PROCESS_NAME=';
  if (process.platform === 'linux') {
    for (const pid of pids) {
      try {
        const entry = readFileSync(`/proc/${pid}/environ`, 'utf8')
          .split('\0')
          .find((item) => item.startsWith(key));
        if (entry) markers.set(pid, entry.slice(key.length));
      } catch {}
    }
    return markers;
  }
  const output = Bun.spawnSync(
    ['ps', '-E', '-ww', '-o', 'pid=', '-o', 'command=', '-p', pids.join(',')],
    { stdout: 'pipe', stderr: 'ignore' },
  ).stdout.toString();
  for (const line of output.split('\n')) {
    const marker = line.match(/ BGR_PROCESS_NAME=(.*?)(?= [A-Za-z_][A-Za-z0-9_]*=|$)/);
    if (marker) markers.set(parseInt(line.trim(), 10), marker[1]!.trim());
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

/** TERM, wait up to timeoutMs, then KILL what is left. Returns true when KILL was needed. */
async function endProcesses(
  pids: number[],
  force: boolean,
  timeoutMs: number,
): Promise<boolean> {
  const births = new Map(pids.map((pid) => [pid, getProcessBirthId(pid)]));
  let left = pids;
  if (!force) {
    for (const pid of pids) send(pid, 'SIGTERM');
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
  for (const pid of candidates) {
    const marker = markers.get(pid);
    if (marker && marker !== markers.get(root)) skip.add(pid);
  }
  skip.delete(root);
  const own = ownAncestry(table);
  const targets = [...new Set([...descendantsOf(table, root, skip), ...group])].filter(
    (pid) => pid !== root && !own.has(pid) && !skip.has(pid),
  );
  return endProcesses(
    [...targets, root],
    Boolean(options.force),
    options.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS,
  );
}

/** After a crash, end children the dead service left behind; they may still hold its port. */
export async function endLeftovers(
  name: string,
  deadPid: number,
  registered: ReadonlySet<number>,
  timeoutMs = DEFAULT_STOP_TIMEOUT_MS,
): Promise<number> {
  if (process.platform === 'win32' || deadPid <= 1) return 0;
  const table = readProcessTable();
  const own = ownAncestry(table);
  const group = [...table.values()]
    .filter((row) => row.pgid === deadPid && !row.zombie)
    .map((row) => row.pid)
    .filter((pid) => !own.has(pid) && !registered.has(pid));
  const markers = readServiceMarkers(group);
  const leftovers = group.filter((pid) => markers.get(pid) === name);
  if (leftovers.length) await endProcesses(leftovers, false, timeoutMs);
  return leftovers.length;
}
