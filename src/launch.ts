import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { callerReader, canTakeOver } from './caller';
import { controlSocket } from './control';
import { addHistoryEntry } from './db';
import { getBgrHome, getDatabasePath } from './paths';
import { spawnProcess } from './process-spawn';
import { assertLimits, systemName } from './service-group';

const AFTER_START_LIMIT_MS = 60_000;

/** score: how early Linux ends it when memory runs out; 0 for a service. */
export type LaunchContext = { env: Record<string, string>; directory: string; group: string | null; score?: number };

const list = (value: string | undefined) => (value ? value.split(':') : []);
const inside = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};
/** The innermost of these folders that holds the path. */
const coverOf = (path: string, folders: string[]) =>
  folders.filter((folder) => inside(path, folder)).sort((x, y) => y.length - x.length)[0];

/** saved: the settings of the last start. opens: files bgrun itself reads or writes for the service. */
export type LaunchCheck = { saved?: Record<string, string>; opens?: string[] };

/** Refuse settings this machine cannot enforce, before a running service is touched. */
export function assertLaunchable(env: Record<string, string>, { saved = {}, opens = [] }: LaunchCheck = {}): void {
  assertLimits(env);
  if (env.BGR_RUN_TIMEOUT_S && !Bun.which('timeout')) throw new Error('A time limit per run needs the timeout command');
  if (env.BGR_CONTROL && env.BGR_READ_ONLY !== 'true') throw new Error('Control of approved services (--control) is for an isolated service: add --read-only');
  if (env.BGR_READ_ONLY !== 'true') return;
  if (process.platform !== 'linux') throw new Error(`Isolation (--read-only) is not supported on ${systemName()}`);
  if (!Bun.which('bwrap')) throw new Error('Isolation (--read-only) needs bubblewrap (the bwrap command)');
  // Root could still ask other programs, such as Docker, over their sockets to act outside the isolation.
  if (process.getuid!() === 0) throw new Error('Isolation (--read-only) cannot hold root: run the service as another account with --user <account>');
  // A wrong path is refused when it is given. One that is removed later has nothing left to hide.
  const known = list(saved.BGR_HIDE);
  for (const path of list(env.BGR_HIDE)) {
    if (!known.includes(path) && kindOf(path) === 'missing') throw new Error(`Cannot hide '${path}': it does not exist`);
  }
  assertOutOfReach([getDatabasePath(), ...opens], env);
  if (env.BGR_CONTROL) assertControl(env);
}

/** The guard answers, and only to the one program it can recognise. */
function assertControl(env: Record<string, string>): void {
  if (!env.BGR_PROCESS_NAME) throw new Error('A job cannot control services (--control)');
  if (env.BGR_KEEP_ALIVE !== 'true') throw new Error('Control of approved services (--control) needs the guard');
  if (env.BGR_EVERY_S) throw new Error('Control of approved services (--control) cannot be combined with --every');
  const path = controlSocket(env.BGR_PROCESS_NAME);
  if (Buffer.byteLength(path) > 107) throw new Error(`Control of approved services (--control) needs a shorter bgrun home: Linux allows 107 characters for '${path}'`);
  if (canTakeOver()) throw new Error('Control of approved services (--control) needs kernel.yama.ptrace_scope=1 or higher: otherwise any command of the service could act as its main program');
  callerReader();
}

/** What bgrun opens before it isolates the service must not be the service's to change. */
function assertOutOfReach(paths: string[], env: Record<string, string>): void {
  const homes = [getBgrHome(), real(getBgrHome())];
  const writable = list(env.BGR_WRITABLE).flatMap((path) => [path, real(path)]);
  if (homes.some((home) => writable.includes(home)))
    throw new Error(`An isolated service cannot write to the bgrun home '${homes[0]}'`);
  for (const path of paths) {
    for (const place of [path, join(real(dirname(path)), basename(path)), real(path)]) {
      const cover = coverOf(place, [...writable, ...homes]);
      if (cover && writable.includes(cover))
        throw new Error(`The isolated service could change '${path}', which bgrun opens outside the isolation. Keep it out of the writable folders, or use --no-config for a config file`);
    }
  }
}

function kindOf(path: string): 'folder' | 'file' | 'missing' | 'unreachable' {
  try {
    return statSync(path).isDirectory() ? 'folder' : 'file';
  } catch (error: any) {
    return error?.code === 'EACCES' ? 'unreachable' : 'missing';
  }
}

function sandboxArgv(env: Record<string, string>, folder: string): string[] {
  const directory = real(folder);
  const writable = list(env.BGR_WRITABLE).map(real);
  const mounts = new Map<string, string[]>();
  // The bgrun home decides what the guard starts outside the isolation.
  for (const path of ['/tmp', '/var/tmp', real(getBgrHome())]) mounts.set(path, ['--tmpfs', path]);
  for (const path of list(env.BGR_HIDE).map(real)) {
    const kind = kindOf(path);
    if (kind === 'folder') mounts.set(path, ['--tmpfs', path]);
    if (kind === 'file') mounts.set(path, ['--ro-bind', '/dev/null', path]);
  }
  if (env.BGR_CONTROL) {
    // The folder and not the socket in it: a new guard makes a new socket.
    const control = dirname(controlSocket(env.BGR_PROCESS_NAME!));
    mounts.set(control, ['--ro-bind', control, control]);
  }
  const cover = coverOf(directory, [...writable, ...mounts.keys()]);
  if (cover && !writable.includes(cover)) mounts.set(directory, ['--ro-bind', directory, directory]);
  for (const path of writable) mounts.set(path, ['--bind', path, path]);
  // Linux refuses to rename a mounted folder. Mount every folder between a writable one and what lies
  // inside it, or the service could move a hidden folder away and put its own in that place.
  const paths = [...mounts.keys()];
  for (const path of paths) {
    const outer = coverOf(path, paths.filter((other) => other !== path));
    if (!outer || !writable.includes(outer)) continue;
    for (let between = dirname(path); between !== outer; between = dirname(between)) mounts.set(between, ['--bind', between, between]);
  }
  // Outer folders first: a hidden folder inside a writable one stays hidden, and a writable one inside a hidden one stays visible.
  const ordered = [...mounts].sort(([x], [y]) => x.length - y.length);
  // No --die-with-parent: the service must outlive the command or guard that started it.
  return [
    Bun.which('bwrap')!, '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc',
    ...ordered.flatMap(([, argv]) => argv),
    '--chdir', directory, '--',
  ];
}

/** The next run starts only after the last one ended, so runs never overlap. */
function repeatArgv(argv: string[], env: Record<string, string>): string[] {
  const limited = env.BGR_RUN_TIMEOUT_S ? ['timeout', '-k', '10', env.BGR_RUN_TIMEOUT_S, ...argv] : argv;
  const loop = 'while :; do "$@"; c=$?; [ $c = 0 ] || echo "[bgrun] run ended with exit code $c" >&2; sleep "$0"; done';
  return ['/bin/sh', '-c', loop, env.BGR_EVERY_S!, ...limited];
}

/** What is really executed: enter the group, set umask, isolate, repeat. exec keeps the PID of the service. */
export function serviceArgv(argv: string[], { env, directory, group, score }: LaunchContext): string[] {
  let result = env.BGR_EVERY_S ? repeatArgv(argv, env) : argv;
  if (env.BGR_READ_ONLY === 'true') result = [...sandboxArgv(env, directory), ...result];
  if (!group && !env.BGR_UMASK) return result;
  return enterArgv(result, group, env.BGR_UMASK, score);
}

export function enterArgv(argv: string[], group: string | null, umask = '', score = 0): string[] {
  // The score is inherited: a service started from a command that is to end first must not end first itself.
  const enter = '[ -z "$1" ] || echo 0 > "$1/cgroup.procs" || exit 126; [ -z "$2" ] || umask "$2" || exit 126; ' +
    's=/proc/self/oom_score_adj; [ ! -w $s ] || echo "$3" 2>/dev/null > $s || :; shift 3; exec "$@"';
  return ['/bin/sh', '-c', enter, 'sh', group ?? '', umask, String(score), ...argv];
}

/** Runs in the same group and isolation as the service. A failure goes to the history; the service stays up. */
export async function runAfterStart(
  name: string,
  context: LaunchContext,
  options: { env: Record<string, string | undefined>; stdoutPath: string; stderrPath: string },
): Promise<void> {
  const command = context.env.BGR_AFTER_START;
  if (!command) return;
  let pid = 0;
  let failure: Record<string, unknown> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const child = await spawnProcess(
      serviceArgv(['/bin/sh', '-c', command], { ...context, env: { ...context.env, BGR_EVERY_S: '' } }),
      { cwd: resolve(context.directory), stdin: 'ignore', detached: true, ...options },
    );
    pid = child.pid;
    const late = new Promise<null>((done) => {
      timer = setTimeout(() => done(null), AFTER_START_LIMIT_MS);
    });
    const code = await Promise.race([child.exited, late]);
    if (code === null) {
      process.kill(-pid, 'SIGKILL');
      failure = { error: `still running after ${AFTER_START_LIMIT_MS / 1000} s` };
    } else if (code !== 0) failure = { exitCode: code };
  } catch (error) {
    failure = { error: error instanceof Error ? error.message : String(error) };
  } finally {
    // A pending timer would keep the command line open until the limit.
    clearTimeout(timer);
  }
  if (failure) addHistoryEntry(name, 'after_start_failed', pid, failure);
}
