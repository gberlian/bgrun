import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBgrun, createServiceControl } from '../src/api';
import { controlSocket } from '../src/control';
import { stopGuard } from '../src/guard-service';
import { resolveBgrunRuntime, withBgrunRuntime } from '../src/runtime-context';
import { toServiceSettings } from '../src/service-settings';

setDefaultTimeout(120_000);
const unix = test.skipIf(process.platform === 'win32');
const sandboxed = test.skipIf(process.platform !== 'linux' || !Bun.which('bwrap'));
// Not under /tmp, which an isolated service does not see.
const root = realpathSync(mkdtempSync(join(process.platform === 'linux' ? homedir() : tmpdir(), 'bgrun-control-')));
// As on a server: the bgrun home lies inside the folder the isolated service may write to.
const home = join(root, '.bgr');
const db = join(home, 'bgrun.sqlite');
const b = createBgrun({ home, db });
const inHome = <T>(work: () => T) => withBgrunRuntime(resolveBgrunRuntime({ home, db }), work);
const graceBefore = process.env.BGR_STARTUP_HEALTH_GRACE_MS;

async function until<T>(read: () => Promise<T> | T, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await read();
    if (value || Date.now() > deadline) return value;
    await Bun.sleep(100);
  }
}

beforeAll(() => {
  process.env.BGR_STARTUP_HEALTH_GRACE_MS = '200';
  mkdirSync(home, { recursive: true });
});
afterAll(async () => {
  await inHome(() => stopGuard()).catch(() => {});
  for (const { name } of await b.list()) await b.remove(name).catch(() => {});
  if (graceBefore === undefined) delete process.env.BGR_STARTUP_HEALTH_GRACE_MS;
  else process.env.BGR_STARTUP_HEALTH_GRACE_MS = graceBefore;
  rmSync(root, { recursive: true, force: true });
});

/** Runs in the isolation and does what the test asks through a file. With an argument it is a command of that program. */
const PROGRAM = `
import net from 'node:net';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServiceControl } from '${join(import.meta.dir, '../src/api.ts')}';
const raw = (request) => new Promise((done) => {
  let text = '';
  const socket = net.connect(process.env.BGRUN_CONTROL, () => socket.write(JSON.stringify(request) + String.fromCharCode(10)));
  socket.on('data', (part) => { text += part; });
  socket.on('end', () => done(JSON.parse(text)));
  socket.on('error', (error) => done({ error: String(error) }));
});
const act = async ({ raw: request, look, method, args = [] }) => {
  if (request) return raw(request);
  if (look) return { value: readdirSync(look, { recursive: true }).sort() };
  try { return { value: await createServiceControl()[method](...args) }; } catch (error) { return { error: error.message }; }
};
if (process.argv[2]) console.log(JSON.stringify(await act(JSON.parse(process.argv[2]))));
else while (true) {
  if (existsSync('ask')) {
    const ask = JSON.parse(readFileSync('ask', 'utf8'));
    rmSync('ask');
    const result = ask.command
      ? JSON.parse(Bun.spawnSync([process.execPath, import.meta.path, JSON.stringify(ask.command)]).stdout.toString())
      : await act(ask);
    writeFileSync('answer.part', JSON.stringify(result));
    renameSync('answer.part', 'answer');
  }
  await Bun.sleep(50);
}`;

async function ask(request: Record<string, unknown>): Promise<{ value?: any; error?: string }> {
  rmSync(join(root, 'answer'), { force: true });
  writeFileSync(join(root, 'ask.part'), JSON.stringify(request));
  renameSync(join(root, 'ask.part'), join(root, 'ask'));
  if (!(await until(() => existsSync(join(root, 'answer')), 40_000))) throw new Error('The isolated program did not answer');
  return JSON.parse(readFileSync(join(root, 'answer'), 'utf8'));
}
const names = async () => (await ask({ method: 'list' })).value?.map((row: { name: string }) => row.name).sort();

test('approved services are a saved setting, and wrong values are refused', () => {
  expect(toServiceSettings({ control: ['shop', 'mail', 'shop'] })).toEqual({ BGR_CONTROL: 'shop:mail', BGR_KEEP_ALIVE: 'true' });
  expect(toServiceSettings({ control: null })).toEqual({ BGR_CONTROL: null });
  expect(() => toServiceSettings({ control: ['shop:mail'] })).toThrow('names of services');
  expect(() => toServiceSettings({ control: ['shop'], guard: false })).toThrow('needs the guard');
  expect(process.env.BGRUN_CONTROL).toBeUndefined();
  expect(() => createServiceControl()).toThrow('No services are approved');
});

test('two databases in one home never share a connection', () => {
  const socketOf = (file: string) => withBgrunRuntime(resolveBgrunRuntime({ home, db: join(home, file) }), () => controlSocket('panel'));
  expect(socketOf('bgrun.sqlite')).toBe(inHome(() => controlSocket('panel')));
  expect(socketOf('other.sqlite')).not.toBe(socketOf('bgrun.sqlite'));
});

unix('control without isolation is refused, and on macOS always', async () => {
  const service = { name: 'open', argv: ['/bin/sleep', '4401'], cwd: root, control: ['shop'] };
  await expect(b.start(service)).rejects.toThrow('add --read-only');
  if (process.platform === 'darwin') await expect(b.start({ ...service, sandbox: {} })).rejects.toThrow('not supported on macOS');
  expect(await b.get('open')).toBeNull();
});

sandboxed('an isolated program controls exactly its approved services, and nothing else can use its connection', async () => {
  writeFileSync(join(root, 'panel.ts'), PROGRAM);
  const app = (n: number) => ({ argv: ['/bin/sh', '-c', `echo open; exec sleep ${n}`], cwd: root });
  const shop = await b.start({ name: 'shop', group: 'sales', env: { SECRET: 'value' }, ...app(4402) });
  const hidden = await b.start({ name: 'private', ...app(4403) });
  const panel = await b.start({
    name: 'panel', argv: [process.execPath, 'panel.ts'], cwd: root,
    sandbox: { writable: [root], hide: [home] }, control: ['shop', 'missing'],
  });
  expect(panel).toMatchObject({ control: ['shop', 'missing'], guarded: true });

  // Only the approved service, without its command or environment.
  const { value: rows } = await ask({ method: 'list' });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ name: 'shop', group: 'sales', status: 'running', pid: shop.pid, cwd: root });
  expect(Object.keys(rows[0]).sort()).toEqual(['cwd', 'group', 'guarded', 'name', 'pid', 'ports', 'startedAt', 'status', 'warnings']);
  expect((await ask({ method: 'get', args: ['private'] })).value).toBeNull();
  expect((await ask({ method: 'logs', args: ['shop', { lines: 5 }] })).value.stdout.trim()).toBe('open');

  const restarted = (await ask({ method: 'restart', args: ['shop'] })).value;
  expect(restarted.status).toBe('running');
  expect(restarted.pid).not.toBe(shop.pid);
  expect((await b.history('shop')).find((row) => row.event === 'restart_requested')?.details).toEqual({ by: 'panel' });
  await b.stop('shop');
  expect((await ask({ method: 'get', args: ['shop'] })).value.status).toBe('stopped');
  expect((await ask({ method: 'restart', args: ['shop'] })).value.status).toBe('running');

  // Old logs stay out, whatever is asked for.
  const old = await ask({ raw: { method: 'logs', name: 'shop', options: { lines: 1, since: 0, times: true } } });
  expect(old.value.stdout.trim()).toBe('open');

  // Not approved, not existing, not offered.
  for (const method of ['logs', 'restart']) expect((await ask({ method, args: ['private'] })).error).toContain('not approved');
  expect((await ask({ method: 'restart', args: ['missing'] })).error).toContain('No process found');
  for (const method of ['stop', 'remove', 'start', 'job', 'adopt', 'history'])
    expect((await ask({ raw: { method, name: 'shop' } })).error).toContain('can only list, restart and read logs');
  const loaded = await ask({ raw: { method: 'restart', name: 'shop', options: { command: 'sleep 4409', env: { A: '1' } } } });
  expect(loaded.value.status).toBe('running');
  expect((await b.get('shop'))!.command).not.toContain('4409');

  // A command of the isolated program, and any other program of the account.
  for (const command of [{ method: 'list' }, { raw: { method: 'restart', name: 'shop' } }])
    expect((await ask({ command })).error).toContain('Only the main program');
  const socket = inHome(() => controlSocket('panel'));
  await expect(createServiceControl({ socket }).list()).rejects.toThrow('Only the main program');

  // Of the bgrun home the isolation shows the connection and nothing more.
  const seen = (await ask({ look: home })).value as string[];
  expect(seen).toHaveLength(3);
  expect(seen.at(-1)).toBe(socket.slice(home.length + 1));
  expect((await b.get('private'))!.pid).toBe(hidden.pid);

  // Approval changes without a restart of the isolated service.
  expect((await b.ensure({ name: 'panel', control: ['private'] })).pid).toBe(panel.pid);
  expect(await names()).toEqual(['private']);
  expect((await ask({ method: 'restart', args: ['shop'] })).error).toContain('not approved');

  // A new guard, then a new start of the isolated service by the guard.
  process.kill((await b.guardStatus()).pid!, 'SIGKILL');
  await until(async () => !(await b.guardStatus()).running);
  expect((await b.ensure({ name: 'panel' })).pid).toBe(panel.pid);
  expect(await names()).toEqual(['private']);
  process.kill(panel.pid!, 'SIGKILL');
  const again = await until(async () => {
    const row = await b.get('panel');
    return row?.status === 'running' && row.pid !== panel.pid ? row : null;
  });
  expect(again?.control).toEqual(['private']);
  expect(await names()).toEqual(['private']);

  // The guard answers the requests, so it stays on.
  await expect(b.ensure({ name: 'panel', guard: false })).rejects.toThrow('needs the guard');
  const off = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/index.ts'), '--home', home, 'panel', '--guard-off'],
    { env: { ...process.env, BGRUN_DB: db }, stdout: 'pipe', stderr: 'pipe' });
  expect(off.exitCode).not.toBe(0);
  expect(off.stderr.toString() + off.stdout.toString()).toContain('needs the guard');
  expect(await b.get('panel')).toMatchObject({ guarded: true, pid: again!.pid, control: ['private'] });

  // Withdrawn while it runs.
  expect((await b.ensure({ name: 'panel', control: null })).pid).toBe(again!.pid);
  expect((await ask({ method: 'restart', args: ['private'] })).error).toBeString();
  expect((await b.get('private'))!.pid).toBe(hidden.pid);

  await expect(b.restart('panel', { control: ['shop'], everySeconds: 5 })).rejects.toThrow('--every');
  expect((await b.get('panel'))!.pid).toBe(again!.pid);
  await b.remove('panel');
  expect(await until(() => !existsSync(socket))).toBe(true);
});

sandboxed('a program that asks at once waits until a slow start is confirmed', async () => {
  await b.start({ name: 'slow-app', argv: ['/bin/sleep', '4405'], cwd: root });
  process.env.BGR_STARTUP_HEALTH_GRACE_MS = '35000'; // longer than the program waits by itself
  try {
    const script = `const { createServiceControl } = await import('${join(import.meta.dir, '../src/api.ts')}');
      console.log(JSON.stringify((await createServiceControl().list()).map((row) => row.name)));
      setInterval(() => {}, 1000);`;
    await b.start({ name: 'eager', argv: [process.execPath, '-e', script], cwd: root, sandbox: {}, control: ['slow-app'] });
  } finally {
    process.env.BGR_STARTUP_HEALTH_GRACE_MS = '200';
  }
  expect(await until(async () => (await b.logs('eager')).stdout.trim())).toBe('["slow-app"]');
  await b.remove('eager');
  await b.remove('slow-app');
});
