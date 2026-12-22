import { statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { addHistoryEntry } from './db';
import { spawnProcess } from './process-spawn';
import { usableGroup } from './service-group';

const AFTER_START_LIMIT_MS = 60_000;

export type LaunchContext = { env: Record<string, string>; directory: string; group: string | null };

const list = (value: string | undefined) => (value ? value.split(':') : []);
const inside = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/** Refuse settings this machine cannot enforce, before a running service is touched. */
export function assertLaunchable(env: Record<string, string>): void {
  if ((env.BGR_CPU_LIMIT || env.BGR_PROCESS_LIMIT) && !usableGroup())
    throw new Error('CPU and process limits need Linux and root: run it as root with --user <account>');
  if (env.BGR_READ_ONLY === 'true' && (process.platform !== 'linux' || !Bun.which('bwrap')))
    throw new Error('A read-only system needs Linux with bubblewrap installed (the bwrap command)');
  if (env.BGR_RUN_TIMEOUT_S && !Bun.which('timeout')) throw new Error('A time limit per run needs the timeout command');
}

function sandboxArgv(env: Record<string, string>, directory: string): string[] {
  const hidden = ['/tmp', '/var/tmp'];
  const writable = list(env.BGR_WRITABLE);
  const mounts = hidden.map((path) => ({ path, argv: ['--tmpfs', path] }));
  for (const path of list(env.BGR_HIDE)) {
    let folder: boolean;
    try {
      folder = statSync(path).isDirectory();
    } catch (error: any) {
      // The account cannot reach it anyway.
      if (error?.code === 'EACCES') continue;
      throw new Error(`Cannot hide '${path}': it does not exist`);
    }
    mounts.push({ path, argv: folder ? ['--tmpfs', path] : ['--ro-bind', '/dev/null', path] });
    hidden.push(path);
  }
  const [cover] = [...writable, ...hidden].filter((path) => inside(directory, path)).sort((x, y) => y.length - x.length);
  if (cover && !writable.includes(cover)) mounts.push({ path: directory, argv: ['--ro-bind', directory, directory] });
  for (const path of writable) mounts.push({ path, argv: ['--bind', path, path] });
  // Outer folders first: a hidden folder inside a writable one stays hidden, and a writable one inside a hidden one stays visible.
  mounts.sort((x, y) => x.path.length - y.path.length);
  // No --die-with-parent: the service must outlive the command or guard that started it.
  return [
    Bun.which('bwrap')!, '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc',
    ...mounts.flatMap((mount) => mount.argv),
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
export function serviceArgv(argv: string[], { env, directory, group }: LaunchContext): string[] {
  let result = env.BGR_EVERY_S ? repeatArgv(argv, env) : argv;
  if (env.BGR_READ_ONLY === 'true') result = [...sandboxArgv(env, directory), ...result];
  if (!group && !env.BGR_UMASK) return result;
  return enterArgv(result, group, env.BGR_UMASK);
}

export function enterArgv(argv: string[], group: string | null, umask = ''): string[] {
  const enter = '[ -z "$1" ] || echo 0 > "$1/cgroup.procs" || exit 126; [ -z "$2" ] || umask "$2"; shift 2; exec "$@"';
  return ['/bin/sh', '-c', enter, 'sh', group ?? '', umask, ...argv];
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
  try {
    const child = await spawnProcess(
      serviceArgv(['/bin/sh', '-c', command], { ...context, env: { ...context.env, BGR_EVERY_S: '' } }),
      { cwd: resolve(context.directory), stdin: 'ignore', detached: true, ...options },
    );
    pid = child.pid;
    const code = await Promise.race([child.exited, Bun.sleep(AFTER_START_LIMIT_MS).then(() => null)]);
    if (code === null) {
      process.kill(-pid, 'SIGKILL');
      failure = { error: `still running after ${AFTER_START_LIMIT_MS / 1000} s` };
    } else if (code !== 0) failure = { exitCode: code };
  } catch (error) {
    failure = { error: error instanceof Error ? error.message : String(error) };
  }
  if (failure) addHistoryEntry(name, 'after_start_failed', pid, failure);
}
