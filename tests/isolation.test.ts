import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { createBgrun } from '../src/api';
import { parseConfigFile } from '../src/config';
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

test.skipIf(process.platform === 'win32' || process.getuid!() === 0)('a limit that cannot be enforced refuses the start and leaves the running service alone', async () => {
  const { pid } = await b.start({ name: 'plain', argv: ['/bin/sleep', '4210'], cwd: root });
  const why = process.platform === 'linux' ? 'need root' : 'not supported on macOS';
  for (const limit of [{ memoryLimitMb: 64 }, { cpuLimit: 1 }, { processLimit: 8 }, { swapLimitMb: 64 }, { outOfMemoryEnds: 'program' as const }]) {
    await expect(b.restart('plain', limit)).rejects.toThrow(why);
    await expect(b.ensure({ name: 'plain', argv: ['/bin/sleep', '4210'], cwd: root, ...limit })).rejects.toThrow(why);
    await expect(b.job({ argv: ['/bin/sleep', '0'], cwd: root, ...limit })).rejects.toThrow(why);
  }
  await expect(b.restart('plain', { memoryLimitMb: 64 })).rejects.toThrow('set memory_limit = "500m" under [bgr] in its .config.toml, or BGR_MEMORY_LIMIT in the env option of the SDK');
  if (process.platform === 'darwin') await expect(b.restart('plain', { sandbox: {} })).rejects.toThrow('not supported on macOS');
  expect(await b.get('plain')).toMatchObject({ status: 'running', pid, memoryLimitMb: null, cpuLimit: null, processLimit: null, sandbox: null });
  await b.remove('plain');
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
  const { BGRUN_HOME: _h, BGRUN_DB: _d, DB_NAME: _n, BGRUN_DISABLE_LEGACY_MIGRATION: _m, ...env } = process.env;
  const cli = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, '../src/index.ts'), 'job', '--directory', root, '--', '/bin/sh', '-c', 'echo hi'],
    { env: { ...env, HOME: account }, stdout: 'pipe', stderr: 'pipe' },
  );
  expect(cli.stderr.toString()).toContain('Migrated database');
  expect([cli.exitCode, cli.stdout.toString()]).toEqual([0, 'hi\n']);
});

const cliPath = join(import.meta.dir, '../src/index.ts');

// On macOS Bun itself does not start in such a folder.
test.skipIf(process.platform !== 'linux')('a running service is not shown as stopped from a folder the account cannot enter', async () => {
  await b.start({ name: 'seen', argv: ['/bin/sleep', '4207'], cwd: root });
  const pid = (await b.get('seen'))!.pid!;
  const locked = join(root, 'locked');
  mkdirSync(locked);
  for (const args of [[], ['--json'], ['--json-full'], ['seen']]) {
    const run = Bun.spawnSync(
      ['/bin/sh', '-c', 'cd "$1" && chmod 000 . && shift && exec "$@"', 'sh', locked, process.execPath, cliPath, '--home', home, ...args],
      { env: { ...process.env, BGRUN_DB: db }, stdout: 'pipe', stderr: 'pipe' },
    );
    chmodSync(locked, 0o700);
    const row = args[0]?.startsWith('--json')
      ? JSON.stringify(JSON.parse(run.stdout.toString()).find((item: any) => item.name === 'seen'))
      : run.stdout.toString().split('\n').filter((line) => args.length || line.startsWith('seen ')).join('\n');
    expect([args, row]).toEqual([args, expect.stringContaining(String(pid))]);
    expect(row).toMatch(/running/i);
    expect(await b.get('seen')).toMatchObject({ status: 'running', pid });
  }
  await b.stop('seen');
});

unix('a container is unknown, not stopped, while Docker does not answer', () => {
  const bin = join(root, 'bin');
  const up = join(root, 'docker-up');
  mkdirSync(bin);
  writeFileSync(up, '');
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
case $1 in
  run) exec sleep 4208 ;;
  *) if [ -e '${up}' ]; then echo true; else echo 'Cannot connect to the Docker daemon' >&2; exit 1; fi ;;
esac
`, { mode: 0o755 });
  const cli = (...args: string[]) => {
    const run = Bun.spawnSync([process.execPath, cliPath, '--home', home, ...args], {
      env: { ...process.env, BGRUN_DB: db, PATH: `${bin}:${process.env.PATH}` }, stdout: 'pipe', stderr: 'pipe',
    });
    return run.stdout.toString() + run.stderr.toString();
  };
  const line = () => cli().split('\n').find((item) => item.startsWith('box-docker '));
  cli('--no-config', '--name', 'box-docker', '--directory', root, '--command', 'docker run --name fake image');
  expect(line()).toContain('running');
  rmSync(up);
  expect(line()).toContain('unknown');
  writeFileSync(up, '');
  expect(line()).toContain('running');
  cli('--delete', 'box-docker');
  expect(running('sleep 4208')).toBe(false);
});

unix('a config file that is a link to a script is not run', async () => {
  writeFileSync(join(root, 'evil.js'), 'globalThis.configRan = true; export default { A: 1 };');
  symlinkSync('evil.js', join(root, 'linked.toml'));
  await expect(parseConfigFile(join(root, 'linked.toml'))).rejects.toThrow();
  expect((globalThis as any).configRan).toBeUndefined();
});

sandboxed('an isolated service cannot change what bgrun uses outside the isolation', async () => {
  const own = join(root, 'own');
  const ownHome = join(own, 'x', 'bgr');
  const gone = join(root, 'gone');
  for (const path of [ownHome, gone]) mkdirSync(path, { recursive: true });
  const client = createBgrun({ home: ownHome, db: join(ownHome, 'bgrun.sqlite') });
  const service = {
    name: 'mover', cwd: own, sandbox: { writable: [own], hide: [gone] },
    argv: ['/bin/sh', '-c', 'r=held; mv x y 2>/dev/null && r=moved; echo $r $(ls -A x/bgr | wc -l) > result; exec sleep 4209'],
  };
  try {
    await client.start(service);
    expect(await until(() => text(join(own, 'result')))).toBe('held 0\n');
    expect(existsSync(join(ownHome, 'bgrun.sqlite'))).toBe(true);

    // Removed after the first start: nothing is left to hide.
    rmdirSync(gone);
    expect((await client.restart('mover')).status).toBe('running');
    await expect(client.start({ ...service, name: 'typo', sandbox: { hide: [join(root, 'typo')] } })).rejects.toThrow('does not exist');

    writeFileSync(join(own, 'env'), 'A=1', { mode: 0o600 });
    const plain = { ...service, sandbox: { writable: [own] } };
    await expect(client.start({ ...plain, name: 'env', envFile: join(own, 'env') })).rejects.toThrow('could change');
    await expect(client.start({ ...plain, name: 'log', stdout: join(own, 'log') })).rejects.toThrow('could change');
    await expect(client.start({ ...plain, name: 'home', sandbox: { writable: [ownHome] } })).rejects.toThrow('bgrun home');
  } finally {
    for (const { name } of await client.list()) await client.remove(name);
  }
  expect(running('sleep 4209')).toBe(false);
});

test.skipIf(process.platform !== 'linux')('a service that is just ending is never unknown and can be removed', async () => {
  writeFileSync(join(root, 'big.js'), `const kept = []; for (let i = 0; i < 32; i++) kept.push(Buffer.alloc(8 << 20, 1));
require('fs').writeFileSync('full', ''); setInterval(() => kept.length, 1000);`);
  for (let round = 0; round < 4; round++) {
    rmSync(join(root, 'full'), { force: true });
    const { pid } = await b.start({ name: 'ending', command: 'bun big.js', cwd: root });
    await until(() => existsSync(join(root, 'full')));
    await b.get('ending');
    process.kill(pid!, 'SIGKILL');
    const seen = new Set<string>();
    const deadline = Date.now() + 5_000;
    while (!seen.has('stopped') && Date.now() < deadline) seen.add((await b.get('ending'))!.status);
    expect([...seen]).toContain('stopped');
    expect([...seen]).not.toContain('unknown');
    await b.remove('ending');
  }
});
