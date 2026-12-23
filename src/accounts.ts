import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { replaceCronLine, readCrontab, shellQuote, type BootStatus } from './boot';
import { getInternalCliArgv } from './internal-command';
import { readServiceMarkers } from './process-tree';
import { createRpcClient } from './rpc';
import { START_FOLDER } from './cli-home';
import type { Bgrun, ManagedProcess } from './sdk';
import { ENTER_ACCOUNT_GROUP, accountGroup, groupMembers } from './service-group';

type Account = { user: string; uid: number; gid: number; home: string };

function readAccounts(user?: string): Account[] {
  const text = Bun.spawnSync(['getent', 'passwd', ...(user ? [user] : [])]).stdout.toString();
  return text.split('\n').filter(Boolean).map((line) => {
    const [name, , uid, gid, , home] = line.split(':');
    return { user: name!, uid: Number(uid), gid: Number(gid), home: home! };
  });
}

function requireAccount(user: string): Account {
  if (process.platform !== 'linux') throw new Error('--user works on Linux only');
  if (process.getuid!() !== 0) throw new Error(`Only root can run bgrun as '${user}'`);
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(user)) throw new Error(`Invalid user '${user}'`);
  const account = readAccounts(user).find((item) => item.user === user);
  if (!account?.home) throw new Error(`User '${user}' does not exist`);
  return account;
}

/** A command as another account: its own control group, no root rights, a clean environment. */
function accountArgv(account: Account, argv: string[]): string[] {
  return [
    '/bin/sh', '-c', ENTER_ACCOUNT_GROUP, 'sh', account.user,
    'setpriv', `--reuid=${account.uid}`, `--regid=${account.gid}`, '--init-groups', '--',
    'env', '-i',
    `HOME=${account.home}`,
    // Named here, so a .config.toml that a service leaves in the account's home cannot choose another list.
    `BGRUN_HOME=${join(account.home, '.bgr')}`,
    `USER=${account.user}`,
    `LOGNAME=${account.user}`,
    'SHELL=/bin/sh',
    'LANG=C.UTF-8',
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    ...argv,
  ];
}

export const isOtherUser = (user: string) => userInfo().username !== user;

/** This CLI as another user, with that user's own bgrun home. Needs root. */
export function userArgv(user: string, args: string[]): { argv: string[]; cwd?: string } {
  const argv = getInternalCliArgv(args);
  if (!isOtherUser(user)) return { argv };
  const account = requireAccount(user);
  // Bun runs the preload scripts of a bunfig.toml in the folder it starts in, and an isolated service
  // may write to its home. So Bun starts in / and bgrun moves to the home afterwards.
  return { argv: accountArgv(account, [`${START_FOLDER}=${account.home}`, ...argv]), cwd: '/' };
}

const CRON_GROUPS = ['cron', 'crond'].map((name) => `/sys/fs/cgroup/system.slice/${name}.service`);

/** Services an older guard started inside cron's group move out of it; they keep running. */
function leaveCronGroup(account: Account): void {
  const pids = CRON_GROUPS.flatMap(groupMembers).filter((pid) => {
    try {
      return statSync(`/proc/${pid}`).uid === account.uid;
    } catch {
      return false;
    }
  });
  for (const pid of readServiceMarkers(pids).keys()) {
    try {
      writeFileSync(join(accountGroup(account.user), 'ctl', 'cgroup.procs'), String(pid));
    } catch (error: any) {
      if (error?.code !== 'ESRCH') throw error;
    }
  }
}

/**
 * The boot entry of an account, kept in root's crontab. Only root can start a guard outside cron's
 * group; the guard itself still runs as the account.
 */
export async function accountBoot(user: string, action: string, home?: string): Promise<{ status: BootStatus; guard: { running: boolean; pid: number | null } }> {
  if (!['install', 'remove', 'status'].includes(action)) throw new Error('Use: bgrun boot install | remove | status');
  const account = requireAccount(user);
  const inAccount = (step: string) => {
    const { argv, cwd } = userArgv(user, [...(home ? ['--home', home] : []), '--_account-boot', step]);
    const result = Bun.spawnSync(argv, { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim() || `bgrun as '${user}' ended with exit code ${result.exitCode}`);
    return JSON.parse(result.stdout.toString().trim().split('\n').at(-1)!);
  };
  const info = inAccount(action === 'install' ? 'prepare' : 'status');
  const id = createHash('sha256').update(info.home).digest('hex').slice(0, 8);
  const folder = join(homedir(), '.bgr', 'accounts');
  const script = join(folder, `${user}-${id}.sh`);
  const marker = `# bgrun boot ${info.home}`;
  const entry = `* * * * * /bin/sh ${shellQuote(script)} >/dev/null 2>&1 ${marker}`;
  let guard = info.guard;
  if (action === 'install') {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const command = accountArgv(account, ['/bin/sh', info.script]).map(shellQuote).join(' ');
    writeFileSync(script, `#!/bin/sh\ncd /\nexec ${command}\n`, { mode: 0o700 });
    chmodSync(script, 0o700);
    replaceCronLine(marker, entry);
    guard = inAccount('finish').guard;
    leaveCronGroup(account);
  } else if (action === 'remove') {
    replaceCronLine(marker, null);
    rmSync(script, { force: true });
    guard = inAccount('remove').guard;
  }
  const installed = existsSync(script) && readCrontab().includes(entry);
  return { status: { installed, kind: 'crontab', script, entry }, guard };
}

/** Accounts that have a bgrun list of their own in the default place. */
export function accountsWithServices(): string[] {
  if (process.platform !== 'linux' || process.getuid!() !== 0) throw new Error('Services of all accounts need root on Linux');
  return readAccounts()
    .filter(({ uid, home }) => {
      try {
        return statSync(join(home, '.bgr', 'bgrun.sqlite')).uid === uid;
      } catch {
        return false;
      }
    })
    .map(({ user }) => user);
}

const BY_NAME = ['restart', 'stop', 'remove', 'release', 'get', 'logs', 'history'] as const;

/** One list over all accounts. A call that names a service goes to the account that has it. */
export function createAccountsClient(users: string[] = accountsWithServices()): Bgrun {
  const list = async (options?: { group?: string; status?: ManagedProcess['status'] }): Promise<ManagedProcess[]> =>
    (
      await Promise.all(
        users.map((user) =>
          createRpcClient({ user }).list(options).catch((error) => {
            throw new Error(`Account '${user}': ${error.message}`);
          }),
        ),
      )
    ).flat();
  const find = async (name: string): Promise<Bgrun | null> => {
    const owners = (await list()).filter((row) => row.name === name).map((row) => row.user);
    if (owners.length > 1) throw new Error(`'${name}' exists in several accounts: ${owners.join(', ')}. Name one with --user.`);
    return owners.length ? createRpcClient({ user: owners[0] }) : null;
  };
  const need = async (name: string) => {
    const client = await find(name);
    if (!client) throw new Error(`No process found named '${name}' in any account`);
    return client;
  };
  const client: Record<string, unknown> = { home: '', dbPath: '', list };
  for (const method of BY_NAME)
    client[method] = async (name: string, ...rest: unknown[]) => {
      if (method === 'get' && !(await find(name))) return null;
      return ((await need(name)) as any)[method](name, ...rest);
    };
  for (const method of ['start', 'ensure'] as const)
    client[method] = async (options: any) => (await need(options.name))[method](options);
  return new Proxy(client, {
    get(target, key) {
      if (key in target || typeof key !== 'string' || key === 'then') return target[key as string];
      return async () => {
        throw new Error(`Choose one account for '${key}'`);
      };
    },
  }) as unknown as Bgrun;
}
