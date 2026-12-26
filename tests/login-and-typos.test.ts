import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CLI = resolve(import.meta.dir, '../src/index.ts');
const BOOT = resolve(import.meta.dir, '../src/boot.ts');
const unix = process.platform === 'win32' ? test.skip : test;
let root = '';

function setup() {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bgrun-login-')));
  for (const dir of ['home', 'app']) mkdirSync(join(root, dir));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^(BGR|BGRUN)_|^DB_NAME$/.test(key)) env[key] = value;
  return { ...env, HOME: root, BGRUN_HOME: join(root, 'home') };
}
function run(argv: string[], env: Record<string, string>) {
  const result = Bun.spawnSync(argv, { cwd: join(root, 'app'), env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  return { code: result.exitCode, text: result.stdout.toString() + result.stderr.toString() };
}
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
function guardPid(): number {
  const out = Bun.spawnSync(['ps', '-A', '-ww', '-o', 'pid=,command=']).stdout.toString();
  const line = out.split('\n').find((row) => row.includes(`--_guard ${join(root, 'home')}`));
  return line ? parseInt(line.trim(), 10) : 0;
}
const starts = (name: string) => {
  const file = join(root, 'app', `${name}.starts`);
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(Number) : [];
};
async function until(ok: () => boolean, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) if (ok()) return true;
  return ok();
}
afterEach(async () => {
  if (!root) return;
  const guard = guardPid();
  if (guard) process.kill(guard, 'SIGKILL');
  for (const name of ['one', 'two', 'stopped', 'plain']) for (const pid of starts(name)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  await Bun.sleep(200);
  rmSync(root, { recursive: true, force: true });
  root = '';
});

test('a mistyped or unknown command starts nothing and leaves no files', () => {
  const env = setup();
  for (const words of [['bot', 'status'], ['stop', 'demo'], ['kill', 'demo'], ['logs', 'demo'], ['start', 'demo'], ['bot status'], ['boot', 'statu'], ['jbo', '--run-timeout', '5', '--', 'echo', 'hi']]) {
    const { code, text } = run([process.execPath, CLI, ...words], env);
    expect(`${words.join(' ')}: ${code}`).toBe(`${words.join(' ')}: 1`);
    expect(text).toMatch(/Unknown command|Use: bgrun boot/);
  }
  expect(run([process.execPath, CLI, 'stop', 'demo'], env).text).toContain('bgrun demo --stop');
  expect(readdirSync(join(root, 'home')).filter((file) => file.endsWith('.txt'))).toEqual([]);
  expect(run([process.execPath, CLI, '--json'], env).text.trim()).toBe('[]');
}, 60_000);

unix('after a restart the login entry brings guarded services back once and leaves stopped ones stopped', async () => {
  const env = setup();
  const worker = join(root, 'app', 'worker.js');
  writeFileSync(worker, `require('fs').appendFileSync(process.argv[2] + '.starts', process.pid + '\\n'); setInterval(() => {}, 1000);`);
  for (const name of ['one', 'two', 'stopped']) {
    const { code, text } = run([process.execPath, CLI, '--name', name, '--command', `${process.execPath} ${worker} ${name}`, '--directory', join(root, 'app'), '--no-config', '--guard'], env);
    expect(`${name} ${code} ${code ? text : ''}`).toBe(`${name} 0 `);
  }
  expect(run([process.execPath, CLI, '--stop', 'stopped'], env).code).toBe(0);
  const entry = run([process.execPath, '-e', `const { writeBootScript } = await import(${JSON.stringify(BOOT)}); console.log(writeBootScript())`], env).text.trim();
  expect(entry).toBe(join(root, 'home', 'boot.sh'));

  // The power goes: the guard and every service are gone at once.
  const guard = guardPid();
  expect(guard).toBeGreaterThan(0);
  process.kill(guard, 'SIGKILL');
  for (const name of ['one', 'two']) for (const pid of starts(name)) process.kill(pid, 'SIGKILL');
  expect(await until(() => !guardPid() && !starts('one').some(alive) && !starts('two').some(alive))).toBe(true);

  // Login, then the same entry again a minute later.
  expect(run(['/bin/sh', entry], { PATH: '/usr/bin:/bin' }).code).toBe(0);
  expect(await until(() => starts('one').filter(alive).length === 1 && starts('two').filter(alive).length === 1)).toBe(true);
  const second = guardPid();
  expect(run(['/bin/sh', entry], { PATH: '/usr/bin:/bin' }).code).toBe(0);
  await Bun.sleep(5000);
  expect(guardPid()).toBe(second);
  expect(starts('one').length).toBe(2);
  expect(starts('two').length).toBe(2);
  expect(starts('stopped').length).toBe(1);
  expect(starts('stopped').some(alive)).toBe(false);
}, 90_000);
