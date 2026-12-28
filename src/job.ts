import { resolve } from 'node:path';
import { readPrivateEnvFile } from './env-file';
import { assertLaunchable, serviceArgv } from './launch';
import { ENDED_FIRST } from './memory-order';
import { parseManagedCommand, validateManagedArgv } from './managed-command';
import { getOtherRegisteredPids } from './platform';
import { spawnProcess } from './process-spawn';
import { endGroup, endLeftovers, endOwnProcessGroup, endProcessTree, readProcessTable } from './process-tree';
import { createServiceGroup, newRunId, outOfMemoryKills } from './service-group';
import { serviceOwnerId } from './service-owner';
import { applySettings, cleanEnvironment, stopTimeoutOf, toServiceSettings, type ServiceOptions } from './service-settings';
import { buildManagedProcessEnv, validateDirectory } from './utils';

const MAX_OUTPUT = 1_000_000;

/** Keeps the end of a stream; text() works even while something still holds the stream open. */
function collect(stream: ReadableStream<Uint8Array> | null) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const read = async () => {
    const reader = stream!.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      chunks.push(value);
      size += value.length;
      while (size - chunks[0]!.length >= MAX_OUTPUT) size -= chunks.shift()!.length;
    }
  };
  return {
    done: stream ? read().catch(() => {}) : Promise.resolve(),
    text: () => Buffer.concat(chunks).subarray(-MAX_OUTPUT).toString('utf8'),
  };
}

/** A command that runs once. It is not listed; everything it started has ended when the call returns. */
export interface JobOptions extends Omit<ServiceOptions, 'group' | 'guard' | 'afterStart' | 'everySeconds' | 'control'> {
  command?: string;
  argv?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface JobResult {
  /** 124 after the time limit, as with the timeout command. */
  exitCode: number;
  timedOut: boolean;
  /** Linux ended the job, or with outOfMemoryEnds: 'program' one of its programs, for lack of memory. */
  outOfMemory: boolean;
  /** The last 1 MB. */
  stdout: string;
  stderr: string;
}

export async function runJob(options: JobOptions, io: { inherit?: boolean; signal?: AbortSignal } = {}): Promise<JobResult> {
  if (process.platform === 'win32') throw new Error('Jobs are not supported on Windows');
  const directory = resolve(options.cwd ?? process.cwd());
  validateDirectory(directory);
  const argv = options.argv ? validateManagedArgv(options.argv) : parseManagedCommand(options.command ?? '');
  const limit = options.runTimeoutSeconds;
  if (limit != null && !(limit > 0)) throw new Error('runTimeoutSeconds must be above 0');
  const { memoryLimitMb, runTimeoutSeconds: _, ...rest } = options;
  const env = applySettings({}, toServiceSettings(rest));
  delete env.BGR_KEEP_ALIVE;
  if (memoryLimitMb) env.BGR_MEMORY_LIMIT_MB = String(memoryLimitMb);
  assertLaunchable(env, { opens: env.BGR_ENV_FILE ? [env.BGR_ENV_FILE] : [] });
  const privateEnv = env.BGR_ENV_FILE ? readPrivateEnvFile(env.BGR_ENV_FILE) : {};

  const runId = newRunId();
  const name = `job-${runId}`;
  const group = createServiceGroup(runId, env);
  const output = io.inherit ? 'inherit' : 'pipe';
  const stopTimeout = stopTimeoutOf(env);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pid = 0;
  try {
    const child = await spawnProcess(serviceArgv(argv, { env, directory, group, score: ENDED_FIRST }), {
      cwd: directory,
      env: buildManagedProcessEnv(
        cleanEnvironment(),
        { ...privateEnv, ...options.env, ...env, BGR_PROCESS_NAME: name, BGR_PROCESS_OWNER: serviceOwnerId(), BGR_RUN_ID: runId },
        [],
      ),
      stdin: 'ignore',
      stdout: output,
      stderr: output,
      detached: true,
    });
    pid = child.pid;
    const [out, err] = io.inherit ? [collect(null), collect(null)] : [collect(child.stdout), collect(child.stderr)];
    const ended = await Promise.race([
      child.exited.then((code) => ({ code })),
      new Promise<'timeout'>((done) => {
        if (limit) timer = setTimeout(() => done('timeout'), limit * 1000);
      }),
      new Promise<'aborted'>((done) => {
        if (io.signal?.aborted) done('aborted');
        io.signal?.addEventListener('abort', () => done('aborted'));
      }),
    ]);
    const outOfMemory = group !== null && outOfMemoryKills(group) > 0;
    const registered = await getOtherRegisteredPids(pid);
    if (readProcessTable().get(pid)?.zombie === false) await endProcessTree(pid, registered, { timeoutMs: stopTimeout });
    await child.exited;
    await endOwnProcessGroup(pid, registered, stopTimeout);
    await endLeftovers(name, pid, registered, stopTimeout, undefined, runId);
    await Promise.race([Promise.all([out.done, err.done]), Bun.sleep(2_000)]);
    const exitCode = ended === 'timeout' ? 124 : ended === 'aborted' ? 143 : ended.code;
    return { exitCode, timedOut: ended === 'timeout', outOfMemory, stdout: out.text(), stderr: err.text() };
  } finally {
    clearTimeout(timer);
    if (group) await endGroup(group);
  }
}
