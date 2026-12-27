import { expect, test } from 'bun:test';
import { formatProcessLine } from '../src/commands/list';
import { serviceWarnings } from '../src/guard-policy';
import { programScores } from '../src/memory-order';
import type { ProcessTable } from '../src/process-tree';
import { toServiceSettings } from '../src/service-settings';

const table = (parents: Record<number, number>): ProcessTable =>
  new Map(Object.entries(parents).map(([pid, ppid]) => [Number(pid), { pid: Number(pid), ppid, pgid: 10, rssBytes: 0, zombie: false }]));

test('the main program is protected most, and what its programs started least', () => {
  // 10 main, 11 its child, 12 started by 11, 13 detached from its parent, 14 started by 13, 99 another service
  const rows = table({ 10: 1, 11: 10, 12: 11, 13: 1, 14: 13, 99: 1 });
  expect([...programScores(rows, new Set([10]), [10, 11, 12, 13, 14])]).toEqual([[11, 300], [12, 600], [13, 300], [14, 600]]);
});

test('only a guarded service without a memory limit gets a warning, on Linux', () => {
  const expected = process.platform === 'linux' ? ['no memory limit'] : [];
  expect(serviceWarnings({ BGR_KEEP_ALIVE: 'true' })).toEqual(expected);
  expect(serviceWarnings({ BGR_KEEP_ALIVE: 'true', BGR_MEMORY_LIMIT: '500m' })).toEqual([]);
  expect(serviceWarnings({})).toEqual([]);
  const row = { name: 'api', state: 'running' as const, pid: 7, ports: [], startedAt: new Date(0).toISOString() };
  expect(formatProcessLine({ ...row, warnings: ['no memory limit'] }, 1_000)).toEndWith('<1m  ! no memory limit');
});

test('swap and what ends are saved settings, and wrong values are refused', () => {
  expect(toServiceSettings({ swapLimitMb: 0, outOfMemoryEnds: 'program' })).toEqual({
    BGR_SWAP_LIMIT_MB: '0', BGR_OUT_OF_MEMORY_ENDS: 'program', BGR_KEEP_ALIVE: 'true',
  });
  expect(toServiceSettings({ swapLimitMb: null, outOfMemoryEnds: null })).toEqual({ BGR_SWAP_LIMIT_MB: null, BGR_OUT_OF_MEMORY_ENDS: null });
  expect(() => toServiceSettings({ swapLimitMb: -1 })).toThrow('swapLimitMb');
  expect(() => toServiceSettings({ outOfMemoryEnds: 'all' as never })).toThrow('outOfMemoryEnds');
  expect(() => toServiceSettings({ outOfMemoryEnds: 'program', guard: false })).toThrow('needs the guard');
});
