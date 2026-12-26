import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { createBgrun } from '../src/api';
import { writeBootScript } from '../src/boot';
import { getDb, getProcess, updateProcessOwnership } from '../src/db';
import { stopGuard } from '../src/guard-service';
import { getProcessBirthId } from '../src/process-identity';
import { resolveBgrunRuntime, withBgrunRuntime } from '../src/runtime-context';

// Real processes in separate bgrun homes, first started by something that is not bgrun.
setDefaultTimeout(60_000);
const unix = test.skipIf(process.platform === 'win32');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'bgrun-adoption-')));
const app = join(root, 'app');
const home = join(root, 'home');
const db = join(home, 'bgrun.sqlite');
const b = createBgrun({ home, db });
const inHome = <T>(operation: () => T) => withBgrunRuntime(resolveBgrunRuntime({ home, db }), operation);
const saved = { ...process.env };
const started: number[] = [];

function freePort(): number {
  const server = Bun.serve({ port: 0, fetch: () => new Response('') });
  const port = server.port!;
  server.stop(true);
  return port;
}
const answer = (port: number) =>
  fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000), keepalive: false })
    .then((response) => response.text())
    .catch(() => null);
async function until<T>(label: string, read: () => Promise<T> | T): Promise<NonNullable<T>> {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out: ${label}`);
}
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** A shell that expands $PORT and pipes the output to a log, started by a manager that itself runs under bgrun. */
async function launchedElsewhere(label: string) {
  const port = freePort();
  const out = join(root, `${label}.log`);
  const child = Bun.spawn(['/bin/bash', '-c', 'exec > >(tee -a $OUT >/dev/null) 2>&1; set -o posix; eval $SERVICE_CMD'], {
    cwd: app,
    env: { ...process.env, BGR_PROCESS_NAME: 'manager', PORT: String(port), LABEL: label, OUT: out, SERVICE_CMD: 'bun srv.js --port $PORT' },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
    detached: true,
  });
  child.unref();
  started.push(child.pid);
  const first = await until(`${label} answers`, () => answer(port));
  const adoption = {
    name: label,
    pid: child.pid,
    expect: { command: 'eval $SERVICE_CMD', cwd: app, port },
    argv: ['/bin/sh', '-c', 'exec bun srv.js --port $PORT'],
    env: { PORT: String(port), LABEL: label },
    group: 'project-1',
    stdout: out,
    stderr: join(root, `${label}.err.log`),
  };
  return { pid: child.pid, port, out, first, adoption };
}

beforeAll(() => {
  process.env.BGR_STARTUP_HEALTH_GRACE_MS = '300';
  process.env.BGR_GUARD_INTERVAL_MS = '250';
  mkdirSync(app);
  writeFileSync(
    join(app, 'srv.js'),
    `const port=Number(process.argv.at(-1));
Bun.serve({port,fetch:()=>new Response(process.env.LABEL+' '+process.pid)});
console.log('start '+process.env.LABEL);`,
  );
  writeFileSync(join(app, 'worker.js'), 'setInterval(()=>{},1000)');
});

afterAll(async () => {
  await inHome(() => stopGuard()).catch(() => {});
  for (const { name } of await b.list()) await b.remove(name).catch(() => {});
  for (const pid of started) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {}
  }
  for (const key of ['BGR_STARTUP_HEALTH_GRACE_MS', 'BGR_GUARD_INTERVAL_MS', 'BGR_PROCESS_NAME', 'BGRUN_DB']) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

unix('a running service is taken over, released, taken over again and recovered with its saved settings', async () => {
  const web = await launchedElsewhere('web');
  const taken = await b.adopt({ ...web.adoption, guard: true });
  expect(taken).toMatchObject({
    pid: web.pid, status: 'running', adopted: true, guarded: true, group: 'project-1', parent: null, ports: [web.port], cwd: app,
  });
  expect(Math.abs(Date.now() - Date.parse(taken.startedAt!))).toBeLessThan(30_000);
  expect(await answer(web.port)).toBe(web.first);
  expect((await b.logs('web')).stdout).toContain('start web');

  const released = await b.release('web');
  expect(released).toMatchObject({ pid: web.pid, status: 'running' });
  expect(await b.get('web')).toBeNull();
  await Bun.sleep(1_000);
  expect(await answer(web.port)).toBe(web.first);
  expect(existsSync(web.out)).toBe(true);
  await b.adopt({ ...web.adoption, guard: true });
  expect(await answer(web.port)).toBe(web.first);

  // The shell dies and leaves the server holding the port.
  process.kill(web.pid, 'SIGKILL');
  const next = await until('restart by the guard', async () => {
    const text = await answer(web.port);
    return text && text !== web.first ? text : null;
  });
  expect(next).toStartWith('web ');
  const after = await until('registered restart', async () => {
    const p = await b.get('web');
    return p?.status === 'running' && p.pid !== web.pid ? p : null;
  });
  expect(after).toMatchObject({ adopted: false, guarded: true, group: 'project-1', parent: null, ports: [web.port], stdoutPath: web.out });
  expect(readFileSync(web.out, 'utf8').split('start web').length - 1).toBe(2);

  // A stop outlives a reboot: every process gone, then what the boot entry runs.
  await b.stop('web');
  expect(await answer(web.port)).toBeNull();
  const guard = (await b.guardStatus()).pid!;
  process.kill(guard, 'SIGKILL');
  await until('guard gone', async () => !(await b.guardStatus()).running);
  const boot = inHome(() => writeBootScript());
  expect(Bun.spawnSync(['/bin/sh', boot], { env: { PATH: '/usr/bin:/bin' }, cwd: '/' }).exitCode).toBe(0);
  await until('new guard', async () => (await b.guardStatus()).running);
  await Bun.sleep(3_000);
  expect((await b.get('web'))!.status).toBe('stopped');
  expect(await answer(web.port)).toBeNull();

  const again = await b.start({ name: 'web' });
  expect(again).toMatchObject({ status: 'running', guarded: true, group: 'project-1' });
  expect(await until('answer after start', () => answer(web.port))).toStartWith('web ');
  await expect(b.start({ name: 'web' })).rejects.toThrow('currently running');
  expect((await b.ensure({ name: 'web' })).pid).toBe(again.pid);
  await b.stop('web');
  rmSync(boot);
});

unix('a takeover that fails a check changes nothing', async () => {
  const one = await launchedElsewhere('one');
  const refused = async (change: object, reason: string) => {
    await expect(b.adopt({ ...one.adoption, ...change })).rejects.toThrow(reason);
    expect(await b.get('one')).toBeNull();
  };
  await refused({ expect: { command: 'nginx' } }, 'not the expected process');
  await refused({ expect: { port: freePort() } }, 'not the expected process');
  await refused({ expect: { port: one.port, cwd: root } }, 'not the expected process');
  await refused({ expect: {} }, 'how to recognize');
  await refused({ argv: undefined, command: 'bun srv.js --port $PORT' }, 'variable/substitution');
  await refused({ argv: undefined }, 'command is required');
  await refused({ envFile: join(root, 'missing.env') }, 'not found');

  await b.adopt(one.adoption);
  await expect(b.adopt({ ...one.adoption, name: 'other' })).rejects.toThrow('already registered as');
  const two = await launchedElsewhere('two');
  await expect(b.adopt({ ...two.adoption, name: 'one' })).rejects.toThrow('already registered');
  expect((await b.get('one'))!.pid).toBe(one.pid);
  expect(await answer(one.port)).toBe(one.first);
  expect(await answer(two.port)).toBe(two.first);

  // Stopping ends the server behind the shell too, also where the shell hides its environment.
  await b.stop('one');
  expect(await answer(one.port)).toBeNull();
});

unix('taking over and releasing work through a separate bgrun process', async () => {
  process.env.BGRUN_DB = db;
  const remote = createBgrun({ user: userInfo().username, home });
  const far = await launchedElsewhere('far');
  expect((await remote.adopt(far.adoption)).pid).toBe(far.pid);
  expect((await remote.release('far')).pid).toBe(far.pid);
  expect(await remote.get('far')).toBeNull();
  expect(await answer(far.port)).toBe(far.first);
  delete process.env.BGRUN_DB;
});

unix('restarting a service never touches the same service of another bgrun home', async () => {
  const other = createBgrun({ home: join(root, 'other'), db: join(root, 'other', 'bgrun.sqlite') });
  const options = { name: 'twin', command: 'bun worker.js', cwd: app, detached: true };
  await b.start(options);
  const twin = await other.start(options);
  await b.stop('twin');
  await b.restart('twin');
  expect(alive(twin.pid!)).toBe(true);
  expect((await other.get('twin'))!.pid).toBe(twin.pid);
  await b.stop('twin');
  expect(alive(twin.pid!)).toBe(true);
  await other.stop('twin');
});

unix('a record that points at a service of another bgrun home never stops that service', async () => {
  const other = createBgrun({ home: join(root, 'other'), db: join(root, 'other', 'bgrun.sqlite') });
  const options = { name: 'pointed', command: 'bun worker.js', cwd: app, detached: true };
  const twin = await other.start(options);
  await b.start(options);
  for (const act of ['stop', 'restart', 'remove'] as const) {
    await b.stop('pointed');
    inHome(() => updateProcessOwnership('pointed', twin.pid!, getProcessBirthId(twin.pid!)));
    await b[act]('pointed');
    expect([act, alive(twin.pid!)]).toEqual([act, true]);
  }
  expect((await other.get('pointed'))!.pid).toBe(twin.pid);
  await other.stop('pointed');
  await until('the service to stop', () => !alive(twin.pid!));
});

unix('a process without a home marker is stopped only with proof that this home started it', async () => {
  const name = 'unmarked';
  await b.start({ name, command: 'bun worker.js', cwd: app, detached: true });
  await b.stop(name);
  const ownLog = inHome(() => getProcess(name))!.stdout_path;
  mkdirSync(join(root, 'older'), { recursive: true });
  const launch = (log: string) => {
    const fd = openSync(log, 'a');
    const child = Bun.spawn(['bun', 'worker.js'], {
      cwd: app, env: { ...process.env, BGR_PROCESS_NAME: name, BGR_PROCESS_OWNER: undefined }, stdin: 'ignore', stdout: fd, stderr: fd, detached: true,
    });
    closeSync(fd);
    started.push(child.pid);
    inHome(() => updateProcessOwnership(name, child.pid, getProcessBirthId(child.pid)));
    return child.pid;
  };
  const sibling = launch(join(root, 'older', `${name}-out.txt`));
  await b.restart(name);
  expect(alive(sibling)).toBe(true);
  await b.stop(name);
  const unclear = launch(join(root, 'older', 'elsewhere.log'));
  await expect(b.stop(name)).rejects.toThrow('Cannot prove ownership');
  await expect(b.restart(name)).rejects.toThrow('Cannot prove ownership');
  expect(alive(unclear)).toBe(true);
  // The other home's service has died, but a child it started still runs.
  const leader = Bun.spawn(['/bin/sh', '-c', 'bun worker.js >/dev/null 2>&1 & echo $!; wait'], {
    cwd: app, env: { ...process.env, BGR_PROCESS_NAME: name, BGR_PROCESS_OWNER: undefined }, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', detached: true,
  });
  const orphan = Number(new TextDecoder().decode((await leader.stdout.getReader().read()).value));
  started.push(leader.pid, orphan);
  inHome(() => updateProcessOwnership(name, leader.pid, getProcessBirthId(leader.pid)));
  process.kill(leader.pid, 'SIGKILL');
  await leader.exited;
  await b.stop(name);
  expect(alive(orphan)).toBe(true);
  const own = launch(ownLog);
  await b.stop(name);
  await until('own process to stop', () => !alive(own));
  for (const pid of [sibling, unclear, orphan]) process.kill(pid, 'SIGKILL');
});

unix('a service that an older version recorded without a start time is recognized by its log files', async () => {
  const name = 'undated';
  await b.start({ name, command: 'bun worker.js', cwd: app, detached: true, guard: true });
  await b.stop(name);
  const ownLog = inHome(() => getProcess(name))!.stdout_path;
  const launch = (log: string, stale = false) => {
    const fd = openSync(log, 'a');
    const err = openSync(inHome(() => getProcess(name))!.stderr_path, 'a');
    const child = Bun.spawn(['bun', 'worker.js'], {
      cwd: app, env: { ...process.env, BGR_PROCESS_NAME: undefined, BGR_PROCESS_OWNER: undefined }, stdin: 'ignore', stdout: fd, stderr: err, detached: true,
    });
    closeSync(fd);
    closeSync(err);
    started.push(child.pid);
    inHome(() => getDb().process.update(getProcess(name)!.id, {
      pid: child.pid, start_identity: '', timestamp: new Date(stale ? 0 : Date.now()).toISOString(),
    }));
    return child.pid;
  };
  const failures = async () => (await b.history(name)).filter((entry) => /^guard_restart/.test(entry.event)).length;

  // The guard sees a healthy service, not a crash.
  const old = launch(ownLog);
  await Bun.sleep(5_000);
  expect(alive(old)).toBe(true);
  expect(inHome(() => getProcess(name))!.pid).toBe(old);
  expect(await failures()).toBe(0);

  // A restart replaces it once and saves the start time.
  const next = await b.restart(name);
  await until('old service exited', () => !alive(old));
  expect(alive(old)).toBe(false);
  expect(alive(next.pid!)).toBe(true);
  expect(inHome(() => getProcess(name))!.start_identity).not.toBe('');

  // Stop works too, and a crash is still noticed.
  await b.stop(name);
  const again = launch(ownLog);
  await b.stop(name);
  await until('second service exited', () => !alive(again));
  expect(alive(again)).toBe(false);
  const crashed = launch(ownLog);
  process.kill(crashed, 'SIGKILL');
  const back = await until('the guard to restart it', () => {
    const pid = inHome(() => getProcess(name))!.pid;
    return pid > 0 && pid !== crashed && pid;
  });
  expect(alive(back)).toBe(true);
  await b.stop(name);

  // Even both matching logs cannot authorize a reused PID.
  const reused = launch(ownLog, true);
  await expect(b.stop(name)).rejects.toThrow('Cannot prove ownership');
  await expect(b.restart(name)).rejects.toThrow('Cannot prove ownership');
  expect(alive(reused)).toBe(true);
  process.kill(reused, 'SIGKILL');

  // Without that proof bgrun still leaves the process alone.
  const unclear = launch(join(root, 'undated-elsewhere.log'));
  await expect(b.stop(name)).rejects.toThrow('Cannot prove ownership');
  await expect(b.restart(name)).rejects.toThrow('Cannot prove ownership');
  await Bun.sleep(3_000);
  expect(alive(unclear)).toBe(true);
  process.kill(unclear, 'SIGKILL');
  inHome(() => updateProcessOwnership(name, 0, ''));
});

unix('a service can be restarted right after it was killed', async () => {
  const first = await b.start({ name: 'killed', command: 'bun worker.js', cwd: app, detached: true });
  await b.get('killed');
  process.kill(first.pid!, 'SIGKILL');
  await until('exit', () => !alive(first.pid!));
  const second = await b.restart('killed');
  expect(alive(second.pid!)).toBe(true);
  await b.stop('killed');
});

unix('a detached service stays detached after a restart', async () => {
  process.env.BGR_PROCESS_NAME = 'manager';
  const options = { command: 'bun worker.js', cwd: app };
  expect((await b.start({ ...options, name: 'child' })).parent).toBe('manager');
  expect((await b.restart('child')).parent).toBe('manager');
  expect((await b.start({ ...options, name: 'free', detached: true })).parent).toBeNull();
  expect((await b.restart('free')).parent).toBeNull();
  delete process.env.BGR_PROCESS_NAME;
  await b.stop('child');
  await b.stop('free');
});

unix('the time zone and language of the caller do not change how a process is recognized', () => {
  const zone = process.env.TZ;
  const language = process.env.LC_ALL;
  const before = getProcessBirthId(process.pid);
  process.env.TZ = 'Asia/Tokyo';
  process.env.LC_ALL = 'de_DE.UTF-8';
  const after = getProcessBirthId(process.pid);
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
  if (language === undefined) delete process.env.LC_ALL;
  else process.env.LC_ALL = language;
  expect(before).not.toBe('');
  expect(after).toBe(before);
  expect(getProcessBirthId(process.pid, 'unix:saved by an older version')).toStartWith('unix:');
});
