import { accountBoot, createAccountsClient, isOtherUser, userArgv } from './accounts';
import { printBootStatus, shellQuote } from './boot';
import { formatProcessLine } from './commands/list';
import { serveRpc } from './rpc';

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

function optionEnd(args: string[]): number {
  const separator = args.indexOf('--');
  return separator < 0 ? args.length : separator;
}

function takeOption(args: string[], name: string): string | undefined {
  for (let i = 0; i < optionEnd(args); i++) {
    if (args[i] === name) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('-')) throw new Error(`${name} needs a value`);
      args.splice(i, 2);
      return value;
    }
    if (args[i]!.startsWith(`${name}=`)) return args.splice(i, 1)[0]!.slice(name.length + 1);
  }
}

function takeFlag(args: string[], name: string): boolean {
  const at = args.indexOf(name);
  if (at < 0 || at >= optionEnd(args)) return false;
  args.splice(at, 1);
  return true;
}

/** Signals reach the forwarded command, so a job is cleaned up when its caller is stopped. */
async function passThrough(argv: string[], cwd?: string, stdin?: string): Promise<number> {
  const child = Bun.spawn(argv, { cwd, stdio: [stdin === undefined ? 'inherit' : Buffer.from(stdin), 'inherit', 'inherit'] });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => child.kill(signal));
  return child.exited;
}

async function runForUser(user: string, args: string[]): Promise<number> {
  if (isOtherUser(user)) {
    const rest = [...args];
    const home = takeOption(rest, '--home');
    if (rest[0] === 'boot') {
      const { status, guard } = await accountBoot(user, rest[1] ?? 'status', home);
      printBootStatus(status, guard);
      return 0;
    }
    if (rest.at(-1) === '--_rpc') {
      const request = await Bun.stdin.text();
      const boot = async (action: string) => (await accountBoot(user, action, home)).status;
      if (/^[{]"method":"(bootStatus|installBoot|removeBoot)"/.test(request)) {
        await serveRpc(
          { bootStatus: () => boot('status'), installBoot: () => boot('install'), removeBoot: () => boot('remove') } as any,
          request,
        );
        return 0;
      }
      const { argv, cwd } = userArgv(user, args);
      return passThrough(argv, cwd, request);
    }
  }
  const { argv, cwd } = userArgv(user, args);
  return passThrough(argv, cwd);
}

async function runForAllUsers(args: string[]): Promise<number> {
  const client = createAccountsClient();
  if (args.at(-1) === '--_rpc') {
    await serveRpc(client);
    return 0;
  }
  const rest = [...args];
  const json = takeFlag(rest, '--json') || takeFlag(rest, '-j');
  const group = takeOption(rest, '--filter');
  const rows = await client.list({ group });
  if (!rest.length || (rest.length === 1 && rest[0] === 'list')) {
    if (json) console.log(JSON.stringify(rows, null, 2));
    else if (!rows.length) console.log('no processes');
    else
      for (const row of rows)
        console.log(`${row.user}  ${formatProcessLine({ ...row, state: row.status, startedAt: row.startedAt ?? '' })}`);
    return 0;
  }
  const found = rows.filter((row) => rest.slice(0, optionEnd(rest)).includes(row.name));
  if (found.length !== 1)
    throw new Error(found.length ? `Several services match: ${found.map((row) => `${row.name} (${row.user})`).join(', ')}` : 'No service of any account has that name');
  return runForUser(found[0]!.user, args);
}

/** --host, --user and --all-users: run the same command there. Returns null when none was given. */
export async function forwardCommand(rawArgs: string[]): Promise<number | null> {
  const args = [...rawArgs];
  const host = takeOption(args, '--host');
  if (host) {
    const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    return passThrough(sshArgv(host, [process.env.BGRUN_REMOTE_COMMAND || 'bgrun', ...args], tty));
  }
  const all = takeFlag(args, '--all-users');
  const user = takeOption(args, '--user');
  if (all && user) throw new Error('Use --user or --all-users, not both');
  if (all) return runForAllUsers(args);
  return user ? runForUser(user, args) : null;
}
