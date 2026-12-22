import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { createBgrun } from '../src/api';
import { resolveBgrunRuntime, withBgrunRuntime } from '../src/runtime-context';
import { stopGuard } from '../src/guard-service';

setDefaultTimeout(60_000);
const unix = test.skipIf(process.platform === 'win32');
const sandboxed = test.skipIf(process.platform !== 'linux' || !Bun.which('bwrap'));
// Not under /tmp, which an isolated service does not see.
const root = realpathSync(mkdtempSync(join(process.platform === 'linux' ? homedir() : tmpdir(), 'bgrun-isolation-')));
const home = join(root, 'home');
const db = join(home, 'bgrun.sqlite');
const b = createBgrun({ home, db });
const graceBefore = process.env.BGR_STARTUP_HEALTH_GRACE_MS;

async function until<T>(read: () => T, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = read();
    if (value || Date.now() > deadline) return value;
    await Bun.sleep(100);
  }
}
const text = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
const running = (pattern: string) => Bun.spawnSync(['pgrep', '-f', pattern]).exitCode === 0;

beforeAll(() => {
  process.env.BGR_STARTUP_HEALTH_GRACE_MS = '200';
});
afterAll(async () => {
  await withBgrunRuntime(resolveBgrunRuntime({ home, db }), () => stopGuard()).catch(() => {});
  for (const { name } of await b.list()) await b.remove(name).catch(() => {});
  if (graceBefore === undefined) delete process.env.BGR_STARTUP_HEALTH_GRACE_MS;
  else process.env.BGR_STARTUP_HEALTH_GRACE_MS = graceBefore;
  rmSync(root, { recursive: true, force: true });
});

unix('umask and the command after a start apply at every start', async () => {
  const started = await b.start({
    name: 'mask', argv: ['/bin/sh', '-c', 'echo x > made; exec sleep 4201'], cwd: root,
    umask: '0077', afterStart: 'echo after >> after.txt',
  });
  expect(started).toMatchObject({ umask: '0077', afterStart: 'echo after >> after.txt' });
  expect(statSync(join(root, 'made')).mode & 0o777).toBe(0o600);
  expect(text(join(root, 'after.txt'))).toBe('after\n');
  await b.restart('mask');
  expect(text(join(root, 'after.txt'))).toBe('after\nafter\n');
  await b.restart('mask', { afterStart: 'exit 7' });
  const failed = (await b.history('mask')).find((row) => row.event === 'after_start_failed');
  expect(failed?.details.exitCode).toBe(7);
  expect((await b.stop('mask')).status).toBe('stopped');
});

unix('a repeating job never overlaps itself', async () => {
  await b.start({
    name: 'tick', cwd: root, everySeconds: 1,
    argv: ['/bin/sh', '-c', 'mkdir busy || echo overlap >> ticks; echo run >> ticks; sleep 1.5; rmdir busy'],
  });
  await until(() => text(join(root, 'ticks')).split('run').length > 3);
  const ticks = text(join(root, 'ticks')).trim().split('\n');
  expect(ticks.length).toBeGreaterThanOrEqual(3);
  expect(ticks).not.toContain('overlap');
  await b.stop('tick');
  const before = text(join(root, 'ticks'));
  await Bun.sleep(2_000);
  expect(text(join(root, 'ticks'))).toBe(before);
});

unix('a job returns its exit code and output, ends at its time limit and leaves nothing running', async () => {
  const done = await b.job({ argv: ['/bin/sh', '-c', 'echo out; echo err >&2; sleep 4202 & exit 3'], cwd: root });
  expect(done).toEqual({ exitCode: 3, timedOut: false, outOfMemory: false, stdout: 'out\n', stderr: 'err\n' });
  expect(running('sleep 4202')).toBe(false);
  const late = await b.job({ argv: ['/bin/sh', '-c', 'sleep 4203 & sleep 4203'], cwd: root, runTimeoutSeconds: 1 });
  expect(late).toMatchObject({ exitCode: 124, timedOut: true });
  expect(running('sleep 4203')).toBe(false);
  const cli = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/index.ts'), 'job', '--directory', root, '--', '/bin/sh', '-c', 'echo hi; exit 5'], { stdout: 'pipe', stderr: 'pipe' });
  expect([cli.exitCode, cli.stdout.toString()]).toEqual([5, 'hi\n']);
  expect(await b.list().then((rows) => rows.filter((row) => row.name.startsWith('job')))).toEqual([]);
});

test.skipIf(process.platform !== 'linux')('a process that detached and lost its parent ends with its service', async () => {
  await b.start({ name: 'daemon', cwd: root, argv: ['/bin/sh', '-c', '(setsid sleep 4204 &); exec sleep 4205'] });
  expect(await until(() => running('sleep 4204'))).toBe(true);
  await b.stop('daemon');
  expect(running('sleep 4204')).toBe(false);
});

sandboxed('an isolated service sees a read-only system, its writable folder and nothing hidden, and stops cleanly', async () => {
  const data = join(root, 'data');
  const secret = join(root, 'secret');
  const inner = join(data, 'private');
  for (const path of [data, secret, inner]) mkdirSync(path);
  for (const path of [secret, inner]) writeFileSync(join(path, 'key'), 'value');
  writeFileSync(
    join(root, 'app.js'),
    `const fs = require('fs');
const attempt = (f) => { try { f(); return true } catch { return false } };
const server = Bun.serve({ port: 0, fetch: () => new Response('ok') });
fs.writeFileSync('${data}/seen.json', JSON.stringify({
  system: attempt(() => fs.writeFileSync('${root}/no', '')), secret: [...fs.readdirSync('${secret}'), ...fs.readdirSync('${inner}')],
  tmp: fs.readdirSync('/tmp').length, processes: fs.readdirSync('/proc').filter((n) => +n).length,
  privileges: /NoNewPrivs:.1/.test(fs.readFileSync('/proc/self/status', 'utf8')), port: server.port }));
process.on('SIGTERM', async () => { await Bun.sleep(500); fs.writeFileSync('${data}/clean', 'yes'); process.exit(0) });`,
  );
  const started = await b.start({ name: 'box', command: 'bun app.js', cwd: root, sandbox: { writable: [data], hide: [secret, inner] } });
  await until(() => text(join(data, 'seen.json')));
  const seen = JSON.parse(text(join(data, 'seen.json')));
  expect(seen).toMatchObject({ system: false, secret: [], tmp: 0, privileges: true });
  expect(seen.processes).toBeLessThan(6);
  expect(started.sandbox).toEqual({ writable: [data], hide: [secret, inner] });
  expect((await b.get('box'))!.ports).toEqual([seen.port]);
  await b.stop('box');
  expect(text(join(data, 'clean'))).toBe('yes');
  expect(running(join(root, 'app.js'))).toBe(false);
});

sandboxed('an isolated service outlives the command and the guard that started it', async () => {
  const copies = () => Bun.spawnSync(['pgrep', '-fx', 'sleep 4206']).stdout.toString().trim().split('\n').filter(Boolean).length;
  const cli = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, '../src/index.ts'), '--home', home, '--no-config', '--name', 'stay', '--directory', root, '--command', 'sleep 4206', '--read-only', '--guard'],
    { env: { ...process.env, BGRUN_DB: db }, stdout: 'pipe', stderr: 'pipe' },
  );
  expect([cli.exitCode, cli.stderr.toString()]).toEqual([0, '']);
  const first = (await b.get('stay'))!.pid!;
  await Bun.sleep(1_000);
  expect(await b.get('stay')).toMatchObject({ status: 'running', pid: first });

  process.kill(first, 'SIGKILL');
  let second = first;
  for (let i = 0; i < 100 && second === first; i++) {
    await Bun.sleep(200);
    const row = await b.get('stay');
    if (row?.status === 'running' && row.pid) second = row.pid;
  }
  expect(second).not.toBe(first);
  expect(copies()).toBe(1);
  process.kill((await b.guardStatus()).pid!, 'SIGKILL');
  await Bun.sleep(1_000);
  expect(await b.get('stay')).toMatchObject({ status: 'running', pid: second });
  await b.stop('stay');
  expect(copies()).toBe(0);
});

unix('the notice about a migrated database stays out of the output of a job', () => {
  const account = join(root, 'account');
  mkdirSync(join(account, '.bgr'), { recursive: true });
  const legacy = new Database(join(account, '.bgr', 'bgr_v2.sqlite'));
  legacy.exec('CREATE TABLE records(value TEXT)');
  legacy.close();
  const { BGRUN_HOME: _h, BGRUN_DB: _d, DB_NAME: _n, ...env } = process.env;
  const cli = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, '../src/index.ts'), 'job', '--directory', root, '--', '/bin/sh', '-c', 'echo hi'],
    { env: { ...env, HOME: account }, stdout: 'pipe', stderr: 'pipe' },
  );
  expect(cli.stderr.toString()).toContain('Migrated database');
  expect([cli.exitCode, cli.stdout.toString()]).toEqual([0, 'hi\n']);
});
