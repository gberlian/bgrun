import { join } from 'node:path';
import { runProcess } from './commands/run';
import { addHistoryEntry, getAllProcesses, getCurrentProcesses, getProcess, getProcessHistory, type Process } from './db';
import { getErrorMessage } from './error-utils';
import {
  GUARD_STABILITY_WINDOW_MS,
  MEMORY_LIMIT_HITS_REQUIRED,
  getGuardBackoffMs,
  parseMemoryLimitMb,
} from './guard-policy';
import type { GuardRestartReason } from './history-events';
import { getInternalCliArgv } from './internal-command';
import { rotateAllLogs } from './log-rotation';
import { noteLogGrowth } from './log-times';
import { readLogTail } from './log-io';
import { acquireProcessOperationLock, getProcessLockOwner, isProcessOperationLocked } from './operation-locks';
import { getBgrHome } from './paths';
import { inspectManagedProcess } from './platform';
import { getProcessBirthId } from './process-identity';
import { spawnProcess } from './process-spawn';
import { readProcessTable, treeMemoryBytes, type ProcessTable } from './process-tree';
import { cleanEnvironment } from './service-settings';
import { getWatchedProcessName, isInternalProcessName, parseEnvString } from './utils';
import { stopProcessWatcher } from './watcher';
import { isBootInstalled } from './boot';
import { serveControls } from './control-server';
import { enterArgv } from './launch';
import { orderPrograms, type SeenProgram } from './memory-order';
import { groupMembers, groupOfRun, isMemoryEnforced, outOfMemoryKills, processLimitHits, sweepGroups, usableGroup } from './service-group';

export const GUARD_PROCESS_NAME = 'bgr-guard';
const GUARD_INTERVAL_MS = 2_000;
const LOG_ROTATION_INTERVAL_MS = 60_000;
const IDLE_EXIT_MS = 10_000;
const LIMIT_NOTE_INTERVAL_MS = 60_000;

/** pid: the start these numbers belong to. killsNoted: programs ended for memory that the history has, -1 when not read yet. */
type GuardState = {
  pid: number; restarts: number; nextRestartAt: number; aliveSince: number; memoryHits: number; limitNotedAt: number;
  killsNoted: number; programs: Map<number, SeenProgram>;
};
const newState = (pid: number): GuardState => ({
  pid, restarts: 0, nextRestartAt: 0, aliveSince: 0, memoryHits: 0, limitNotedAt: 0, killsNoted: -1, programs: new Map(),
});

export function getGuardStatus(): { running: boolean; pid: number | null } {
  const running = isProcessOperationLocked(GUARD_PROCESS_NAME);
  return { running, pid: running ? (getProcessLockOwner(GUARD_PROCESS_NAME)?.pid ?? null) : null };
}

/** Start this home's guard unless it already runs. */
export async function ensureGuard(): Promise<number> {
  const current = getGuardStatus();
  if (current.running) return current.pid ?? 0;
  const home = getBgrHome();
  const stderrPath = join(home, 'guard-err.txt');
  // Not in the group of the service, SSH session or cron job that happens to start it.
  const account = usableGroup();
  const argv = getInternalCliArgv(['--_guard', home]);
  const child = await spawnProcess(account ? enterArgv(argv, join(account, 'ctl')) : argv, {
    cwd: home,
    env: { ...cleanEnvironment(), BGR_PROCESS_NAME: GUARD_PROCESS_NAME },
    stdin: 'ignore',
    stdoutPath: join(home, 'guard-out.txt'),
    stderrPath,
    detached: true,
    windowsHide: true,
  });
  child.unref();
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const status = getGuardStatus();
    if (status.pid) return status.pid;
    await Bun.sleep(100);
  }
  throw new Error(`The bgrun guard did not start: ${readLogTail(stderrPath, 10, 16 * 1024).trim()}`);
}

export async function stopGuard(): Promise<boolean> {
  const { pid } = getGuardStatus();
  if (!pid || pid === process.pid) return false;
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 100; i++) {
    if (!getGuardStatus().running) return true;
    await Bun.sleep(100);
  }
  throw new Error(`The bgrun guard (PID ${pid}) did not stop`);
}

/** A guard of this bgrun version, also right after an upgrade. Services keep running. */
export async function renewGuard(): Promise<number> {
  await stopGuard();
  return ensureGuard();
}

function log(message: string): void {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

async function isAlive(proc: Process, table: ProcessTable): Promise<boolean> {
  const row = table.get(proc.pid);
  if (row && !row.zombie && proc.start_identity && getProcessBirthId(proc.pid, proc.start_identity) === proc.start_identity) return true;
  // Slower check, also for Docker commands and records without a start time.
  // Unknown is not a crash: restarting then could make a second copy.
  const state = await inspectManagedProcess(proc.pid, proc.name, proc.start_identity, proc.command);
  return state === 'alive' || state === 'unknown';
}

function memoryUsed(proc: Process, table: ProcessTable): number {
  const others = new Set(getAllProcesses().map((other) => other.pid).filter((pid) => pid > 0 && pid !== proc.pid));
  return treeMemoryBytes(table, proc.pid, others);
}

async function restartService(proc: Process, reason: GuardRestartReason, state: GuardState, memoryBytes: number, memoryLimitMb: number) {
  state.restarts++;
  const backoffMs = getGuardBackoffMs(state.restarts);
  state.nextRestartAt = Date.now() + backoffMs;
  state.aliveSince = 0;
  state.memoryHits = 0;
  state.limitNotedAt = 0;
  state.programs = new Map();
  const details = {
    by: GUARD_PROCESS_NAME,
    count: state.restarts,
    backoffMs,
    reason,
    memoryBytes: memoryBytes || undefined,
    memoryLimitMb: memoryLimitMb || undefined,
  };
  try {
    // expectedPid: do nothing if someone stopped or restarted it in the meantime.
    const result = await runProcess({ name: proc.name, force: true, expectedPid: proc.pid });
    if (result.process.pid === proc.pid || result.process.pid <= 0) return;
    state.pid = result.process.pid;
    state.killsNoted = 0;
    addHistoryEntry(proc.name, 'guard_restart', result.process.pid, details);
    log(`restarted '${proc.name}' (${reason}, restart ${state.restarts}, next delay ${backoffMs / 1000} s)`);
  } catch (error) {
    if (!getProcess(proc.name)) return;
    if (getErrorMessage(error).includes('operation is already in progress')) {
      state.restarts--;
      state.nextRestartAt = 0;
      return;
    }
    addHistoryEntry(proc.name, 'guard_restart_failed', proc.pid, { ...details, error: getErrorMessage(error) });
    log(`restart of '${proc.name}' failed (${reason}, attempt ${state.restarts}, next delay ${backoffMs / 1000} s)`);
  }
}

/** At the process limit Linux refuses new processes and the service runs on, so only the history shows it. */
function noteProcessLimit(proc: Process, env: Record<string, string>, state: GuardState, now: number): void {
  if (!env.BGR_PROCESS_LIMIT || !env.BGR_RUN_ID || now - state.limitNotedAt < LIMIT_NOTE_INTERVAL_MS) return;
  const refused = processLimitHits(groupOfRun(env.BGR_RUN_ID));
  if (!refused) return;
  state.limitNotedAt = now;
  const last = getProcessHistory(proc.name).find((entry) => entry.event === 'process_limit' && entry.pid === proc.pid);
  if (refused > Number(JSON.parse(last?.metadata || '{}').refused ?? 0))
    addHistoryEntry(proc.name, 'process_limit', proc.pid, { refused, processLimit: Number(env.BGR_PROCESS_LIMIT) });
}

function killsNoted(proc: Process, state: GuardState): number {
  if (state.killsNoted < 0) {
    const last = getProcessHistory(proc.name).find((entry) => entry.event === 'program_out_of_memory' && entry.pid === proc.pid);
    state.killsNoted = Number(JSON.parse(last?.metadata || '{}').total ?? 0);
  }
  return state.killsNoted;
}

/** Keep the order in which Linux ends the programs of a service, and record the ones it ended while the service ran on. */
function watchPrograms(proc: Process, env: Record<string, string>, state: GuardState, table: ProcessTable): void {
  if (env.BGR_OUT_OF_MEMORY_ENDS !== 'program' || !env.BGR_RUN_ID) return;
  const group = groupOfRun(env.BGR_RUN_ID);
  const total = outOfMemoryKills(group);
  const noted = killsNoted(proc, state);
  if (total > noted) {
    // Linux does not tell which program it was; the largest one that is gone since the last look is the likely one.
    const left = new Set(groupMembers(group));
    const [likely] = [...state.programs].filter(([pid]) => !left.has(pid)).sort(([, x], [, y]) => y.memoryMb - x.memoryMb);
    addHistoryEntry(proc.name, 'program_out_of_memory', proc.pid, {
      ended: total - noted,
      total,
      memoryLimitMb: parseMemoryLimitMb(env) || undefined,
      likely: likely && { pid: likely[0], program: likely[1].program, lastSeenMb: likely[1].memoryMb },
    });
    log(`'${proc.name}' runs on; Linux ended ${total - noted} of its programs for lack of memory`);
    state.killsNoted = total;
  }
  state.programs = orderPrograms(group, proc.pid, table);
}

async function checkService(proc: Process, table: ProcessTable, state: GuardState): Promise<void> {
  const now = Date.now();
  const env = parseEnvString(proc.env);
  const memoryLimitMb = parseMemoryLimitMb(env);
  noteProcessLimit(proc, env, state, now);
  let reason: GuardRestartReason | null = null;
  let memoryBytes = 0;
  if (!(await isAlive(proc, table))) {
    // Linux ends a service at its limit; its group remembers why.
    reason = env.BGR_RUN_ID && outOfMemoryKills(groupOfRun(env.BGR_RUN_ID)) > killsNoted(proc, state) ? 'memory' : 'crash';
    state.aliveSince = 0;
  } else {
    state.aliveSince ||= now;
    watchPrograms(proc, env, state, table);
    if (now - state.aliveSince >= GUARD_STABILITY_WINDOW_MS) state.restarts = 0;
    if (memoryLimitMb > 0 && env.BGR_MEMORY_RESTART !== 'false' && !isMemoryEnforced(proc.pid)) {
      memoryBytes = memoryUsed(proc, table);
      state.memoryHits = memoryBytes > memoryLimitMb * 1024 * 1024 ? state.memoryHits + 1 : 0;
      if (state.memoryHits >= MEMORY_LIMIT_HITS_REQUIRED) reason = 'memory';
    }
  }
  if (!reason) return;
  if (now < state.nextRestartAt) return;
  if (getProcess(proc.name)?.pid !== proc.pid || isProcessOperationLocked(proc.name)) return;
  await restartService(proc, reason, state, memoryBytes, memoryLimitMb);
}

/** Guard loop: one per bgrun home. Returns when another guard owns the home or nothing is left to guard. */
export async function runGuard(): Promise<void> {
  let release: () => void;
  try {
    release = acquireProcessOperationLock(GUARD_PROCESS_NAME);
  } catch {
    return;
  }
  const quit = () => {
    log('guard stopped; services keep running');
    release();
    process.exit(0);
  };
  process.on('SIGTERM', quit);
  process.on('SIGINT', quit);

  const configured = Number(process.env.BGR_GUARD_INTERVAL_MS);
  const intervalMs = configured >= 100 ? configured : GUARD_INTERVAL_MS;
  const states = new Map<string, GuardState>();
  const busy = new Set<string>();
  let rotatedAt = 0;
  let watching = false;
  let neededAt = Date.now();
  log(`guard started (PID ${process.pid})`);
  for (const { name } of getAllProcesses()) {
    const watched = getWatchedProcessName(name);
    if (watched) await stopProcessWatcher(watched).catch((error) => console.error(getErrorMessage(error)));
  }

  try {
    while (true) {
      try {
        const services = getCurrentProcesses().filter((proc) => !isInternalProcessName(proc.name));
        const guarded = services.filter((proc) => parseEnvString(proc.env).BGR_KEEP_ALIVE === 'true');
        if (guarded.length || busy.size || isBootInstalled()) neededAt = Date.now();
        if (Date.now() - neededAt > IDLE_EXIT_MS) return;

        const table: ProcessTable = guarded.length && process.platform !== 'win32' ? readProcessTable() : new Map();
        for (const proc of guarded) {
          // PID 0 is an intentional stop.
          if (proc.pid <= 0) states.delete(proc.name);
          if (proc.pid <= 0 || busy.has(proc.name) || isProcessOperationLocked(proc.name)) continue;
          // Bun can finish a restart while the process table is read; then this row is outdated.
          if (getProcess(proc.name)?.pid !== proc.pid) continue;
          // A start by anyone else, also of a new service with an old name, begins without a delay.
          const known = states.get(proc.name);
          const state = known?.pid === proc.pid ? known : newState(proc.pid);
          states.set(proc.name, state);
          busy.add(proc.name);
          checkService(proc, table, state)
            .catch((error) => console.error(`${proc.name}: ${getErrorMessage(error)}`))
            .finally(() => busy.delete(proc.name));
        }

        serveControls(services);
        const own = { name: GUARD_PROCESS_NAME, stdout_path: join(getBgrHome(), 'guard-out.txt'), stderr_path: join(getBgrHome(), 'guard-err.txt') };
        for (const { stdout_path, stderr_path } of [...services, own])
          for (const path of new Set([stdout_path, stderr_path])) noteLogGrowth(path, !watching);
        watching = true;
        if (Date.now() - rotatedAt >= LOG_ROTATION_INTERVAL_MS) {
          rotatedAt = Date.now();
          sweepGroups();
          const { rotated } = rotateAllLogs(() => [...services, own]);
          if (rotated.length) log(`rotated ${rotated.join(', ')}`);
        }
      } catch (error) {
        console.error(`guard check failed: ${getErrorMessage(error)}`);
      }
      await Bun.sleep(intervalMs);
    }
  } finally {
    release();
  }
}
