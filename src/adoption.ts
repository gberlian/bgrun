import { closeSync, openSync, realpathSync } from 'node:fs';
import { prepareService, validateName } from './commands/run';
import {
  addHistoryEntry,
  getAllProcesses,
  getDb,
  getProcess,
  insertProcess,
  removeProcessByName,
  retryDatabaseOperation,
  type Process,
} from './db';
import { stringifyEnvString } from './env';
import { waitForProcessOperationLock } from './operation-locks';
import { getManagedListenerSnapshot, isProcessRunning } from './platform';
import { SYSTEM_FOLDER } from './system-folder';
import { getProcessBirthId } from './process-identity';
import { processCwd } from './process-tree';
import { toServiceSettings, type ServiceOptions } from './service-settings';
import { isInternalProcessName } from './utils';
import { stopProcessWatcher, syncProcessWatcher } from './watcher';

/** What must be true of the running process. Every given field is checked; command or port is required. */
export interface ProcessProof {
  /** Text that must appear in its command line. */
  command?: string;
  /** Its working folder. */
  cwd?: string;
  /** A port that it, or a process it started, listens on. */
  port?: number;
}

/** Everything except pid and expect is the saved way to start the service again, as in start(). */
export interface AdoptOptions extends ServiceOptions {
  name: string;
  pid: number;
  /** Default: command must appear in the command line of the process. */
  expect?: ProcessProof;
  command?: string;
  argv?: string[];
  /** Default: the working folder of the process. */
  cwd?: string;
  env?: Record<string, string>;
  config?: string;
  logsDir?: string;
  /** The files the process already writes to. */
  stdout?: string;
  stderr?: string;
  /** Default: no parent. */
  parent?: string | null;
}

function ps(pid: number, field: string): string {
  return Bun.spawnSync(['ps', '-ww', '-o', `${field}=`, '-p', String(pid)], {
    cwd: SYSTEM_FOLDER,
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    stdout: 'pipe',
    stderr: 'ignore',
  }).stdout.toString().trim();
}

async function proveProcess(pid: number, expected: ProcessProof): Promise<string> {
  const birth = Number.isSafeInteger(pid) && pid > 1 ? getProcessBirthId(pid) : '';
  if (!birth || !(await isProcessRunning(pid))) throw new Error(`PID ${pid} is not running`);
  if (!expected.command && !expected.port)
    throw new Error('Say how to recognize the process: expect.command or expect.port');
  if (Number(ps(pid, 'uid')) !== process.getuid!())
    throw new Error(`PID ${pid} runs as another user. Adopt it as that user: createBgrun({ user })`);
  const line = ps(pid, 'command');
  if (expected.command && !line.includes(expected.command))
    throw new Error(`PID ${pid} is not the expected process (command line: ${line})`);
  if (expected.cwd) {
    const cwd = processCwd(pid);
    if (cwd !== realpathSync(expected.cwd))
      throw new Error(`PID ${pid} is not the expected process (working folder: ${cwd ?? 'unreadable'})`);
  }
  if (expected.port) {
    const ports = (await getManagedListenerSnapshot([pid])).portsByPid.get(pid) ?? [];
    if (!ports.includes(expected.port))
      throw new Error(`PID ${pid} is not the expected process (ports: ${ports.join(', ') || 'none'})`);
  }
  return birth;
}

function refuseConflict(name: string, pid: number): void {
  if (getProcess(name)) throw new Error(`'${name}' is already registered. Release or remove it first.`);
  const other = getAllProcesses().find(
    (proc) => proc.pid === pid && (!proc.start_identity || proc.start_identity === getProcessBirthId(pid, proc.start_identity)),
  );
  if (other) throw new Error(`PID ${pid} is already registered as '${other.name}'`);
}

/** Register a running process. Nothing is signalled, and nothing is saved unless every check passes. */
export async function adoptProcess(options: AdoptOptions): Promise<Process> {
  const { name, pid } = options;
  if (process.platform === 'win32') throw new Error('Adopting a running process is not supported on Windows');
  validateName(name);
  if (isInternalProcessName(name)) throw new Error(`'${name}' is a name bgrun uses itself`);
  const unlock = await waitForProcessOperationLock(name);
  try {
    const birth = await proveProcess(pid, options.expect ?? { command: options.command });
    refuseConflict(name, pid);
    const cwd = processCwd(pid);
    const { definition, env } = await prepareService(
      name,
      {
        command: options.command,
        argv: options.argv,
        directory: options.cwd ?? cwd ?? undefined,
        env: options.env,
        settings: toServiceSettings(options),
        configPath: options.config,
        logsDir: options.logsDir,
        stdout: options.stdout,
        stderr: options.stderr,
        parent: options.parent,
        detached: !options.parent,
      },
      null,
    );
    for (const path of [definition.stdout_path, definition.stderr_path]) closeSync(openSync(path, 'a', 0o600));
    const startedAt = Date.parse(`${ps(pid, 'lstart')} UTC`);
    await retryDatabaseOperation(() =>
      getDb().transaction(() => {
        refuseConflict(name, pid);
        if (getProcessBirthId(pid) !== birth) throw new Error(`PID ${pid} is not running`);
        const row = insertProcess({
          ...definition,
          // Only in env, not in env_sources: the first restart by bgrun drops it.
          env: stringifyEnvString({ ...env, BGR_ADOPTED: cwd ?? 'true' }),
          pid,
          start_identity: birth,
        });
        if (startedAt) getDb().process.update(row.id, { timestamp: new Date(startedAt).toISOString() });
      }),
    );
    addHistoryEntry(name, 'adopt', pid);
    try {
      await syncProcessWatcher(name, env);
    } catch (error) {
      removeProcessByName(name);
      throw error;
    }
    return getProcess(name)!;
  } finally {
    unlock();
  }
}

/** Forget a service without signalling it. Its log files stay. */
export async function releaseProcess<T>(name: string, describe: (proc: Process) => Promise<T>): Promise<T> {
  const unlock = await waitForProcessOperationLock(name);
  try {
    const proc = getProcess(name);
    if (!proc) throw new Error(`No process found named '${name}'`);
    const last = await describe(proc);
    await stopProcessWatcher(name);
    removeProcessByName(name);
    addHistoryEntry(name, 'release', proc.pid);
    return last;
  } finally {
    unlock();
  }
}
