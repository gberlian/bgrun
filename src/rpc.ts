import { accountBoot, isOtherUser, userArgv } from './accounts';
import { sshArgv } from './forward';
import { getErrorMessage } from './error-utils';
import type { Bgrun } from './sdk';

/** The answer line; anything else on stdout (login banners, notices) is ignored. */
const MARK = '@bgrun-rpc ';

const METHODS = [
  'start', 'ensure', 'restart', 'stop', 'remove', 'get', 'list', 'logs', 'resources', 'hostMemory',
  'adopt', 'release', 'history', 'guardStatus', 'bootStatus', 'installBoot', 'removeBoot',
  'job',
] as const satisfies readonly (keyof Bgrun)[];

export interface RemoteOptions {
  /** SSH destination, such as root@server or a name from ~/.ssh/config. */
  host?: string;
  /** Linux user whose services are managed; needs root on that machine. */
  user?: string;
  /** One list of the services of all accounts; needs root on that machine. */
  allUsers?: boolean;
  /** bgrun home on that machine. Default: ~/.bgr of the user. */
  home?: string;
  /** bgrun command on the SSH host. Default: bgrun. */
  command?: string;
}

/** One request on stdin, one answer on stdout. Whoever can log in over SSH could run bgrun anyway. */
export async function serveRpc(client: Bgrun, request?: string): Promise<void> {
  let answer: unknown;
  try {
    const { method, args } = JSON.parse(request ?? (await Bun.stdin.text()));
    if (!METHODS.includes(method)) throw new Error(`Unknown bgrun method '${method}'`);
    const call = (client as any)[method] as (...args: unknown[]) => Promise<unknown>;
    answer = { ok: true, value: await call.apply(client, args.map((arg: unknown) => arg ?? undefined)) };
  } catch (error) {
    answer = { ok: false, error: getErrorMessage(error) };
  }
  await Bun.write(Bun.stdout, `\n${MARK}${JSON.stringify(answer)}\n`);
}

export function createRpcClient(options: RemoteOptions): Bgrun {
  const { host, user, home } = options;
  const scope = options.allUsers ? ['--all-users'] : user ? ['--user', user] : [];
  const args = [...(home ? ['--home', home] : []), '--_rpc'];
  const call = async (method: string, params: unknown[]) => {
    const target = host
      ? { argv: sshArgv(host, [options.command ?? 'bgrun', ...scope, ...args]), cwd: undefined }
      : userArgv(user!, args);
    const child = Bun.spawn(target.argv, {
      cwd: target.cwd,
      stdin: Buffer.from(JSON.stringify({ method, args: params })),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const line = stdout.split('\n').findLast((item) => item.startsWith(MARK));
    if (!line)
      throw new Error(`bgrun on ${host ?? user} did not answer (exit code ${exitCode}): ${stderr.trim().slice(-500)}`);
    const answer = JSON.parse(line.slice(MARK.length));
    if (!answer.ok) throw new Error(answer.error);
    return answer.value;
  };
  const client: Record<string, unknown> = { home: home ?? '', dbPath: '' };
  for (const method of METHODS) client[method] = (...params: unknown[]) => call(method, params);
  if (!host && user && isOtherUser(user)) {
    const boot = async (action: string) => (await accountBoot(user, action, home)).status;
    Object.assign(client, { bootStatus: () => boot('status'), installBoot: () => boot('install'), removeBoot: () => boot('remove') });
  }
  return client as unknown as Bgrun;
}
