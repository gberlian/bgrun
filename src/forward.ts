import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { getInternalCliArgv } from './internal-command';

const shellQuote = (value: string) => `'${value.split(`'`).join(`'"'"'`)}'`;

/** ssh with the caller's existing keys and config; never asks for a password. */
export function sshArgv(host: string, argv: string[], tty = false): string[] {
  if (!host.trim() || host.startsWith('-')) throw new Error(`Invalid SSH host '${host}'`);
  return [
    'ssh',
    ...(tty ? ['-t'] : ['-T']),
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15',
    host,
    argv.map(shellQuote).join(' '),
  ];
}

/** This CLI as another user: a clean environment and that user's own bgrun home. Needs root. */
export function userArgv(user: string, args: string[]): { argv: string[]; cwd?: string } {
  const argv = getInternalCliArgv(args);
  if (userInfo().username === user) return { argv };
  if (process.platform !== 'linux') throw new Error('--user works on Linux only');
  if (process.getuid!() !== 0) throw new Error(`Only root can run bgrun as '${user}'`);
  if (user.startsWith('-')) throw new Error(`Invalid user '${user}'`);
  const entry = Bun.spawnSync(['getent', 'passwd', user]).stdout.toString().trim().split(':');
  const home = entry[5];
  if (!home) throw new Error(`User '${user}' does not exist`);
  const env = [
    `HOME=${home}`,
    `USER=${user}`,
    `LOGNAME=${user}`,
    'SHELL=/bin/sh',
    'LANG=C.UTF-8',
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  ];
  return {
    argv: ['runuser', '-u', user, '--', 'env', '-i', ...env, ...argv],
    cwd: existsSync(home) ? home : '/',
  };
}

function takeOption(args: string[], name: string): string | undefined {
  const separator = args.indexOf('--');
  const end = separator < 0 ? args.length : separator;
  for (let i = 0; i < end; i++) {
    if (args[i] === name) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('-')) throw new Error(`${name} needs a value`);
      args.splice(i, 2);
      return value;
    }
    if (args[i]!.startsWith(`${name}=`)) return args.splice(i, 1)[0]!.slice(name.length + 1);
  }
}

/** --host and --user: run the same command there. Returns null when neither was given. */
export async function forwardCommand(rawArgs: string[]): Promise<number | null> {
  const args = [...rawArgs];
  const host = takeOption(args, '--host');
  if (host) {
    const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const command = process.env.BGRUN_REMOTE_COMMAND || 'bgrun';
    return Bun.spawn(sshArgv(host, [command, ...args], tty), { stdio: ['inherit', 'inherit', 'inherit'] }).exited;
  }
  const user = takeOption(args, '--user');
  if (!user) return null;
  const target = userArgv(user, args);
  return Bun.spawn(target.argv, { cwd: target.cwd, stdio: ['inherit', 'inherit', 'inherit'] }).exited;
}

export const forwardCommandArgs = (user?: string) => (user ? ['--user', user] : []);
