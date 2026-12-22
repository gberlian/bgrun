import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBgrun } from '../src/api';
import { stopGuard } from '../src/guard-service';
import { rotateLogFile } from '../src/log-rotation';
import { noteLogGrowth, parseSince, pruneArchives, readTimedLog, removeLog } from '../src/log-times';
import { resolveBgrunRuntime, withBgrunRuntime } from '../src/runtime-context';

setDefaultTimeout(30_000);
const root = realpathSync(mkdtempSync(join(tmpdir(), 'bgrun-times-')));
const home = join(root, 'home');
const db = join(home, 'bgrun.sqlite');
const b = createBgrun({ home, db });
afterAll(async () => {
  await withBgrunRuntime(resolveBgrunRuntime({ home, db }), () => stopGuard()).catch(() => {});
  for (const { name } of await b.list()) await b.remove(name).catch(() => {});
  rmSync(root, { recursive: true, force: true });
});
const timeOf = (line: string) => Date.parse(line.replace('≤', '').split(' ')[0]!);

test('every line keeps its time through rotation, and old archives go', async () => {
  const path = join(root, 'app.log');
  writeFileSync(path, 'old\n');
  noteLogGrowth(path, true);
  appendFileSync(path, Array.from({ length: 3_000 }, (_, i) => `first ${i}\n`).join(''));
  noteLogGrowth(path);
  const between = Date.now();
  await Bun.sleep(2_100);
  appendFileSync(path, Array.from({ length: 1_000 }, (_, i) => `second ${i}\n`).join(''));
  noteLogGrowth(path);
  const check = (rows: string[]) => {
    for (const row of rows.filter((line) => line.includes(' first '))) expect(timeOf(row)).toBeLessThanOrEqual(between);
    for (const row of rows.filter((line) => line.includes(' second '))) expect(timeOf(row)).toBeGreaterThan(between);
  };
  const before = readTimedLog(path).split('\n');
  expect(before).toHaveLength(4_001);
  expect(before[0]).toMatch(/^≤20[0-9-]+T[0-9:]+Z old$/);
  check(before);

  expect(rotateLogFile(path, 20_000, 1_200)).toBe(true);
  appendFileSync(path, 'last\n');
  noteLogGrowth(path);
  const all = readTimedLog(path, { since: 0 }).split('\n');
  expect(all.filter((row) => !row.includes('[bgrun] Log rotated')).map((row) => row.slice(row.indexOf(' ') + 1))).toEqual([
    ...before.map((row) => row.slice(row.indexOf(' ') + 1)), 'last',
  ]);
  check(all);
  expect(readTimedLog(path, { since: between + 1_000 })).not.toContain(' first ');
  expect(readTimedLog(path, { lines: 2 }).split('\n').map((row) => row.split(' ').slice(1).join(' '))).toEqual(['second 999', 'last']);

  writeFileSync(`${path}.2020-01-01T00-00-00-000Z.gz`, '');
  writeFileSync(`${path}.keep.gz`, '');
  pruneArchives(path);
  expect(readdirSync(root).filter((name) => name.endsWith('.gz'))).toHaveLength(2);
  removeLog(path);
  expect(readdirSync(root).filter((name) => name.startsWith('app.log'))).toEqual(['app.log.keep.gz']);
});

test('since takes a duration or a date', () => {
  expect(Date.now() - parseSince('2h')).toBeWithin(7_199_000, 7_201_000);
  expect(parseSince('2026-12-23T05:00:00Z')).toBe(Date.UTC(2026, 11, 23, 5));
  expect(() => parseSince('soon')).toThrow('10m');
});

test.skipIf(process.platform === 'win32')('the guard records times for a running service, and removing it removes them', async () => {
  writeFileSync(join(root, 'talk.js'), "let n=0;setInterval(()=>console.log('line',n++),300)");
  const { stdoutPath } = await b.start({ name: 'talk', command: 'bun talk.js', cwd: root, guard: true });
  await Bun.sleep(6_000);
  const rows = (await b.logs('talk', { times: true })).stdout.split('\n');
  const exact = rows.filter((row) => /^20[0-9-]+T[0-9:]+Z line [0-9]+$/.test(row));
  expect(exact.length).toBeGreaterThan(5);
  expect(new Set(exact.map(timeOf)).size).toBeGreaterThan(1);
  expect((await b.logs('talk', { since: new Date(Date.now() + 60_000) })).stdout).toBe('');
  await b.remove('talk');
  expect(existsSync(`${stdoutPath}.times`)).toBe(false);
});
