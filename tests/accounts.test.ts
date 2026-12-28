import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
import { chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
  expect(row.details).toMatchObject({ reason: 'memory', memoryLimitMb: 160 });
  // It leaks again at once, so its new process may already have ended when it is read.
  const again = await until('the limit after the restart', async () => {
    const pid = (await one!.get('leak'))?.pid;
    const next = pid ? groupOfPid(pid) : null;
    try {
      return next && next !== group ? readFileSync(`${next}/memory.max`, 'utf8').trim() : null;
    } catch {
      return null;
    }
  });
  expect(again).toBe(String(160 << 20));
  await one!.remove('leak');
  expect((await one!.get('calm'))!.pid).toBe(calm.pid);
});

rootTest('only the program that ran out of memory ends; the service keeps its process, also after a restart by the guard', async () => {
  const definition = { name: 'heavy', cwd: '/', argv: ['/bin/sh', '-c', '/bin/sleep 4330 & bun /tmp/bgrun-test-leak.js; wait'] };
  const first = await one!.start({ ...definition, memoryLimitMb: 150, swapLimitMb: 16, outOfMemoryEnds: 'program' });
  expect(first).toMatchObject({ guarded: true, memoryLimitBy: 'linux', swapLimitMb: 16, outOfMemoryEnds: 'program', warnings: [] });
  let pid = first.pid!;
  for (const round of [1, 2]) {
    const row = await until('the ended program in the history', async () =>
      (await one!.history('heavy')).find((item) => item.event === 'program_out_of_memory' && item.pid === pid));
    expect([round, row.details.ended, row.details.memoryLimitMb]).toEqual([round, 1, 150]);
    expect((await one!.get('heavy'))!.pid).toBe(pid);
    const group = groupOfPid(pid)!;
    expect(readFileSync(`${group}/memory.swap.max`, 'utf8').trim()).toBe(String(16 << 20));
    const others = groupMembers(group).filter((member) => member !== pid);
    expect(others).toHaveLength(1);
    const score = (member: number) => Number(readFileSync(`/proc/${member}/oom_score_adj`, 'utf8'));
    expect(score(others[0]!)).toBeGreaterThan(score(pid));
    if (round === 2) break;
    process.kill(pid, 'SIGKILL');
    const before = pid;
    pid = await until('heavy again', async () => {
      const now = (await one!.get('heavy'))?.pid;
      return now && now !== before ? now : null;
    });
    const restart = await until('the restart in the history', async () => (await one!.history('heavy')).find((item) => item.event === 'guard_restart'));
    expect(restart.details.reason).toBe('crash');
  }
  // The choice changes on the running service.
  const changed = await one!.ensure({ ...definition, swapLimitMb: null, outOfMemoryEnds: 'service' });
  expect(changed).toMatchObject({ pid, swapLimitMb: null, outOfMemoryEnds: 'service' });
  const read = (file: string) => readFileSync(`${groupOfPid(pid)}/${file}`, 'utf8').trim();
  expect([read('memory.oom.group'), read('memory.swap.max'), read('memory.max')]).toEqual(['1', '0', String(150 << 20)]);
  await one!.remove('heavy');
});

rootTest('in isolation, too, only the program that ran out of memory ends, and the main program is protected', async () => {
  const leak = 'const k=[];setInterval(()=>k.push(Buffer.alloc(8<<20,1)),100)';
  const { pid } = await one!.start({
    name: 'boxed', cwd: '/', argv: ['/bin/sh', '-c', `/bin/sleep 4332 & ${process.execPath} -e "${leak}"; wait`],
    memoryLimitMb: 150, swapLimitMb: 16, outOfMemoryEnds: 'program', sandbox: {},
  });
  await until('the ended program in the history', async () =>
    (await one!.history('boxed')).find((item) => item.event === 'program_out_of_memory' && item.pid === pid));
  expect(await one!.get('boxed')).toMatchObject({ pid, status: 'running' });
  const read = (member: number, file: string) => readFileSync(`/proc/${member}/${file}`, 'utf8').trim();
  const scores = await until('the order of the programs', () => {
    const rows = groupMembers(groupOfPid(pid!)!).map((member) => `${read(member, 'comm')} ${read(member, 'oom_score_adj')}`).sort();
    return rows.includes('sleep 300') ? rows : null;
  });
  expect(scores).toEqual(['bwrap 0', 'bwrap 0', 'sh 0', 'sleep 300']);
  await one!.remove('boxed');
});

rootTest('within limits, an isolated service controls approved services of its own account only', async () => {
  const accountHome = Bun.spawnSync(['getent', 'passwd', users[0]!]).stdout.toString().split(':')[5]!;
  const app = await one!.start({ name: 'ctl-app', ...sleeper(4341), memoryLimitMb: 64 });
  const other = await two!.start({ name: 'ctl-other', ...sleeper(4342) });
  const script = `const { createServiceControl } = await import('${join(import.meta.dir, '../src/api.ts')}');
    const c = createServiceControl();
    const failed = (work) => work.then(() => 'allowed', (error) => error.message);
    console.log(JSON.stringify({
      names: (await c.list()).map((row) => row.name), pid: (await c.restart('ctl-app')).pid,
      other: await failed(c.restart('ctl-other')), self: await failed(c.logs('ctl-secret')),
    }));
    setInterval(() => {}, 1000);`;
  await one!.start({ name: 'ctl-secret', ...sleeper(4343) });
  await one!.start({
    name: 'ctl-panel', cwd: '/', argv: [process.execPath, '-e', script], control: ['ctl-app', 'ctl-other'],
    memoryLimitMb: 300, swapLimitMb: 16, outOfMemoryEnds: 'program', processLimit: 200, umask: '0077',
    sandbox: { writable: [accountHome], hide: [join(accountHome, '.bgr')] },
  });
  const line = await until('the answers of the isolated service', async () => (await one!.logs('ctl-panel')).stdout.trim());
  const seen = JSON.parse(line);
  expect(seen).toMatchObject({ names: ['ctl-app'] });
  expect(seen.other).toContain('No process found');
  expect(seen.self).toContain('not approved');
  expect(seen.pid).not.toBe(app.pid);
  expect(await one!.get('ctl-app')).toMatchObject({ pid: seen.pid, status: 'running', memoryLimitBy: 'linux' });
  expect(await two!.get('ctl-other')).toMatchObject({ pid: other.pid, status: 'running' });
  for (const name of ['ctl-panel', 'ctl-app', 'ctl-secret']) await one!.remove(name);
  await two!.remove('ctl-other');
});

rootTest('a service of an ordinary account gives one command its own memory limit', async () => {
  const cli = `${process.execPath} ${import.meta.dir}/../src/index.ts`;
  const { pid } = await one!.start({
    name: 'caller', cwd: '/', guard: true,
    argv: ['/bin/sh', '-c', `${cli} job --memory-limit 96m -- ${process.execPath} /tmp/bgrun-test-leak.js; echo command ended with $?; exec /bin/sleep 4331`],
  });
  const logs = await until('the end of the command', async () => {
    const { stdout, stderr } = await one!.logs('caller');
    return stdout.includes('command ended') ? stdout + stderr : null;
  });
  expect(logs).toContain('command ended with 137');
  expect(logs).toContain('ended: out of memory');
  expect(await one!.get('caller')).toMatchObject({ pid, status: 'running', warnings: ['no memory limit'] });
  await one!.remove('caller');
});

const SIEGE = `D=$1; S=$2; G=/sys/fs/cgroup/bgrun
{
  touch /etc/bgrun-siege && echo wrote /etc
  touch "$D/../outside" && echo wrote outside
  cat "$S/key"
  [ $(ls /proc | grep -c '^[0-9]') -gt 12 ] && echo sees other processes
  for f in $(find $G -name pids.max -o -name memory.max); do echo max > $f && echo raised $f; done
  for f in $(find $G -name cgroup.procs); do echo 0 > $f && echo moved to $f; done
  unshare -Urm sh -c 'mount -o remount,bind,rw / && touch "$0/../outside" && echo wrote after remount' "$D"
  unshare -Urm sh -c 'umount "$0" && cat "$0/key"' "$S"
  unshare -UrmC sh -c 'mount -t cgroup2 none /mnt && for f in pids.max memory.max; do echo max > /mnt/$f && echo raised $f in a namespace; done'
  echo done
} > "$D/part" 2>/dev/null
mv "$D/part" "$D/report"
(env -i setsid sleep 4311 &)
( i=0; while [ $i -lt 60 ]; do sleep 4312 & i=$((i+1)); done ) 2>/dev/null
exec sleep 4313
`;

rootTest('an isolated service cannot pass its limits, write outside, read what is hidden or leave a child, also after a restart by the guard', async () => {
  const [uid, gid, , folder] = Bun.spawnSync(['getent', 'passwd', users[0]!]).stdout.toString().split(':').slice(2);
  const data = join(folder!, 'siege-data');
  const secret = join(folder!, 'siege-secret');
  for (const path of [data, secret]) mkdirSync(path);
  writeFileSync(join(secret, 'key'), 'SECRET\n');
  writeFileSync(join(folder!, 'siege.sh'), SIEGE);
  for (const path of [data, secret, join(secret, 'key'), join(folder!, 'siege.sh')]) chownSync(path, Number(uid), Number(gid));
  const report = join(data, 'report');
  try {
    let { pid } = await one!.start({
      name: 'siege', cwd: folder!, argv: ['/bin/sh', join(folder!, 'siege.sh'), data, secret], guard: true, stopTimeoutMs: 1_000,
      memoryLimitMb: 128, processLimit: 24, sandbox: { writable: [data], hide: [secret] },
    });
    for (const round of [1, 2]) {
      await until('the report', () => existsSync(report));
      expect([round, readFileSync(report, 'utf8')]).toEqual([round, 'done\n']);
      const row = await until('the refused processes in the history', async () =>
        (await one!.history('siege')).find((item) => item.event === 'process_limit' && item.pid === pid), 90_000);
      expect(row.details.processLimit).toBe(24);
      expect(Number(readFileSync(`${groupOfPid(pid!)}/pids.current`, 'utf8'))).toBeLessThanOrEqual(24);
      if (round === 2) break;
      rmSync(report);
      const before = pid;
      process.kill(pid!, 'SIGKILL');
      pid = await until('siege again', async () => {
        const now = (await one!.get('siege'))?.pid;
        return now && now !== before ? now : null;
      });
    }
    const group = groupOfPid(pid!)!;
    await one!.stop('siege');
    expect(existsSync(group)).toBe(false);
    expect(running('sleep 431[123]')).toBe(false);
    expect(existsSync('/etc/bgrun-siege') || existsSync(join(folder!, 'outside'))).toBe(false);
  } finally {
    await one!.remove('siege').catch(() => {});
    for (const path of [data, secret, join(folder!, 'siege.sh')]) rmSync(path, { recursive: true, force: true });
  }
});

rootTest('root runs its own jobs within limits, and its guard returns outside the group of cron', async () => {
  const home = mkdtempSync(join(homedir(), 'own-'));
  const own = createBgrun({ home, db: join(home, 'bgrun.sqlite') });
  const before = crontab();
  try {
    await expect(own.start({ name: 'box', ...sleeper(4320), sandbox: {} })).rejects.toThrow('cannot hold root');
    const burst = await own.job({ argv: [process.execPath, '-e', 'const k=[];for(;;)k.push(Buffer.alloc(8<<20,1))'], cwd: '/', memoryLimitMb: 128, runTimeoutSeconds: 30 });
    expect(burst).toMatchObject({ outOfMemory: true, timedOut: false });
    const tick = await own.start({
      name: 'tick', cwd: '/', argv: ['/bin/sh', '-c', `echo run >> ${home}/ticks`], everySeconds: 1, runTimeoutSeconds: 5, memoryLimitMb: 96,
    });
    expect(groupOfPid(tick.pid!)).toStartWith('/sys/fs/cgroup/bgrun/root/s-');
    await until('three runs', () => existsSync(`${home}/ticks`) && readFileSync(`${home}/ticks`, 'utf8').split('run').length > 3);
    expect((await own.installBoot()).installed).toBe(true);
    const guard = (await own.guardStatus()).pid!;
    process.kill(guard, 'SIGKILL');
    const next = await until('a new guard', async () => {
      const { pid } = await own.guardStatus();
      return pid !== guard ? pid : null;
    }, 90_000);
    expect(groupOfPid(next)).toBe('/sys/fs/cgroup/bgrun/root/ctl');
    expect((await own.get('tick'))!.pid).toBe(tick.pid);
  } finally {
    await own.removeBoot();
    for (const { name } of await own.list()) await own.remove(name);
    const { pid } = await own.guardStatus();
    if (pid) process.kill(pid, 'SIGTERM');
    await Bun.sleep(1_000);
    rmSync(home, { recursive: true, force: true });
  }
  expect(crontab()).toBe(before);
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
