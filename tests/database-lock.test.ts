import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addHistoryEntry, clearProcessOwnership, getProcess, getProcessHistory, replaceProcess } from '../src/db';
import { resolveBgrunRuntime, withBgrunRuntime } from '../src/runtime-context';

const home = mkdtempSync(join(tmpdir(), 'bgrun-lock-'));
const db = join(home, 'bgrun.sqlite');
const inHome = <T>(operation: () => T) => withBgrunRuntime(resolveBgrunRuntime({ home, db }), operation);
const row = { name: 'api', pid: 4242, workdir: '/', command: 'sleep 1', env: '', configPath: '', stdout_path: '', stderr_path: '', start_identity: 'birth' };

/** Another process that holds the write lock for 0.7 seconds. */
async function whileLocked(change: () => void) {
  const code = `const { Database } = require('bun:sqlite');
    const db = new Database(process.env.LOCKED_DB);
    db.exec('PRAGMA busy_timeout=5000');
    db.exec('BEGIN IMMEDIATE');
    db.exec("UPDATE process SET workdir = '/held'");
    console.log('locked');
    setTimeout(() => db.exec('COMMIT'), 700);`;
  const holder = Bun.spawn([process.execPath, '-e', code], { env: { ...process.env, LOCKED_DB: db }, stdout: 'pipe', stderr: 'inherit' });
  const { value } = await holder.stdout.getReader().read();
  expect(new TextDecoder().decode(value)).toContain('locked');
  try {
    inHome(change);
  } finally {
    expect(await holder.exited).toBe(0);
  }
}

afterAll(() => rmSync(home, { recursive: true, force: true }));

test('stop, start and history wait while another process writes to the database', async () => {
  inHome(() => replaceProcess(row));
  await whileLocked(() => expect(clearProcessOwnership('api', { pid: 4242, startIdentity: 'birth' })).toBe(true));
  expect(inHome(() => getProcess('api'))).toMatchObject({ pid: 0, start_identity: '', workdir: '/held' });
  await whileLocked(() => void replaceProcess({ ...row, pid: 4343 }));
  expect(inHome(() => getProcess('api'))!.pid).toBe(4343);
  await whileLocked(() => void addHistoryEntry('api', 'stop', 4343));
  expect(inHome(() => getProcessHistory('api')).map((entry) => entry.event)).toEqual(['stop']);
});
