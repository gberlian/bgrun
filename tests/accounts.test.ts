import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createBgrun } from '../src/api';
import { accountsWithServices, createAccountsClient } from '../src/accounts';
import { groupMembers, groupOfPid } from '../src/service-group';

// Needs root, cron, control groups v2 and two throwaway accounts: BGRUN_TEST_ACCOUNTS=one,two
setDefaultTimeout(180_000);
const users = (process.env.BGRUN_TEST_ACCOUNTS ?? '').split(',').filter(Boolean);
const rootTest = test.skipIf(process.platform !== 'linux' || process.getuid!() !== 0 || users.length !== 2);
const [one, two] = users.map((user) => createBgrun({ user }));
const crontab = () => Bun.spawnSync(['crontab', '-l']).stdout.toString();
const running = (pattern: string) => Bun.spawnSync(['pgrep', '-f', pattern]).exitCode === 0;
const sleeper = (n: number) => ({ argv: ['/bin/sleep', String(n)], cwd: '/' });

async function until<T>(label: string, read: () => Promise<T> | T, timeoutMs = 30_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    await Bun.sleep(300);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

afterAll(async () => {
  if (!one || !two || process.getuid!() !== 0) return;
  for (const client of [one, two]) {
    await client.removeBoot();
    for (const { name } of await client.list()) await client.remove(name);
  }
});

rootTest('Linux enforces the limits, and running out of memory touches only that service', async () => {
  const calm = await one!.start({ name: 'calm', ...sleeper(4301), guard: true });
  writeFileSync('/tmp/bgrun-test-leak.js', 'const kept=[];setInterval(()=>kept.push(Buffer.alloc(8<<20,1)),100)');
  const leak = await one!.start({
    name: 'leak', command: 'bun /tmp/bgrun-test-leak.js', cwd: '/', memoryLimitMb: 160, cpuLimit: 0.5, processLimit: 64,
  });
  expect(leak).toMatchObject({ memoryLimitBy: 'linux', cpuLimit: 0.5, processLimit: 64, user: users[0] });
  const group = groupOfPid(leak.pid!)!;
  const read = (file: string) => readFileSync(`${group}/${file}`, 'utf8').trim();
  expect([read('memory.max'), read('cpu.max'), read('pids.max')]).toEqual([String(160 << 20), '50000 100000', '64']);
  const row = await until('restart for memory', async () => (await one!.history('leak')).find((item) => item.event === 'guard_restart'));
  expect(row.details.reason).toBe('memory');
  await one!.remove('leak');
  expect((await one!.get('calm'))!.pid).toBe(calm.pid);
});

rootTest('stop ends every process in the group of a service, whatever it did to its environment', async () => {
  await one!.start({ name: 'daemon', cwd: '/', argv: ['/bin/sh', '-c', '(env -i setsid sleep 4302 &); exec sleep 4303'] });
  await until('detached child', () => running('sleep 4302'));
  await one!.stop('daemon');
  expect(running('sleep 4302')).toBe(false);
});

rootTest('one list holds the services of all accounts, and a name is enough to control one', async () => {
  await two!.start({ name: 'other', ...sleeper(4304) });
  expect(accountsWithServices()).toEqual(expect.arrayContaining(users));
  const all = createAccountsClient(users);
  const rows = await all.list();
  expect(rows.map((item) => `${item.user}/${item.name}`)).toEqual(expect.arrayContaining([`${users[0]}/calm`, `${users[1]}/other`]));
  expect((await all.stop('other')).status).toBe('stopped');
  expect((await all.start({ name: 'other' })).user).toBe(users[1]!);
  await one!.start({ name: 'other', ...sleeper(4305) });
  await expect(all.stop('other')).rejects.toThrow('several accounts');
  await one!.remove('other');
  await expect(all.stop('missing')).rejects.toThrow('in any account');
});

rootTest('settings files that a service leaves in its home do not act on bgrun', async () => {
  const folder = Bun.spawnSync(['getent', 'passwd', users[1]!]).stdout.toString().split(':')[5]!;
  const files = { 'bunfig.toml': 'preload = ["./planted.js"]', 'planted.js': "require('fs').writeFileSync(__dirname + '/planted-ran', '')", '.config.toml': '[bgr]\nlocal_home = "planted-home"' };
  for (const [file, content] of Object.entries(files)) writeFileSync(`${folder}/${file}`, content);
  try {
    expect((await two!.list()).map((row) => row.name)).toContain('other');
    const cli = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/index.ts`, '--user', users[1]!], { stdout: 'pipe' });
    expect(cli.stdout.toString()).toContain('other');
    expect(existsSync(`${folder}/planted-ran`)).toBe(false);
    expect(existsSync(`${folder}/planted-home`)).toBe(false);
  } finally {
    for (const file of [...Object.keys(files), 'planted-ran']) rmSync(`${folder}/${file}`, { force: true });
  }
});

rootTest('a job runs as the account within its limits', async () => {
  const done = await two!.job({ argv: ['/bin/sh', '-c', 'id -un; (env -i setsid sleep 4306 &); sleep 4306'], cwd: '/', runTimeoutSeconds: 2, memoryLimitMb: 64 });
  expect(done).toMatchObject({ exitCode: 124, timedOut: true, stdout: `${users[1]}\n` });
  expect(running('sleep 4306')).toBe(false);
});

rootTest('cron brings a killed guard back outside its own group, and services keep running', async () => {
  const before = crontab();
  expect((await one!.installBoot()).installed).toBe(true);
  const calm = (await one!.get('calm'))!;
  const guard = (await one!.guardStatus()).pid!;
  process.kill(guard, 'SIGKILL');
  const next = await until('a new guard', async () => {
    const { pid } = await one!.guardStatus();
    return pid !== guard ? pid : null;
  }, 90_000);
  for (const pid of [next, calm.pid!]) expect(groupOfPid(pid)).toStartWith(`/sys/fs/cgroup/bgrun/${users[0]}/`);
  expect(groupMembers('/sys/fs/cgroup/system.slice/cron.service')).not.toContain(next);
  process.kill(calm.pid!, 'SIGKILL');
  const back = await until('calm again', async () => {
    const row = await one!.get('calm');
    return row?.pid && row.pid !== calm.pid ? row : null;
  });
  expect(groupOfPid(back.pid!)).toStartWith(`/sys/fs/cgroup/bgrun/${users[0]}/s-`);
  expect((await one!.removeBoot()).installed).toBe(false);
  expect(crontab()).toBe(before);
});
