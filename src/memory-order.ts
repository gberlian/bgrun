import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { sandboxPids, type ProcessTable } from './process-tree';
import { groupMembers } from './service-group';

// Linux ends the program with the most memory first, where every 10 points count as 1% more of the limit, or of the
// whole machine when that runs short. A main program has 0, so only one much larger than the others can end first.
// Scores are only raised, which needs no root.
const STARTED_BY_MAIN = 300;
/** Also the score of a one-time job. */
export const ENDED_FIRST = 600;

export type SeenProgram = { program: string; memoryMb: number };

/** Programs the main one started end before it, and what those started ends before them. */
export function programScores(table: ProcessTable, main: ReadonlySet<number>, members: readonly number[]): Map<number, number> {
  const inGroup = new Set(members);
  const scores = new Map<number, number>();
  for (const pid of members) {
    if (main.has(pid)) continue;
    const parent = table.get(pid)?.ppid ?? 0;
    scores.set(pid, inGroup.has(parent) && !main.has(parent) ? ENDED_FIRST : STARTED_BY_MAIN);
  }
  return scores;
}

/** The registered process. In isolation that is the sandbox, so also the first program inside it, which has PID 2 there. */
function mainPids(table: ProcessTable, root: number): Set<number> {
  const main = sandboxPids(table, root);
  if (!main.size) return new Set([root]);
  const inside = [...table.values()].filter((row) => main.has(row.ppid) && !main.has(row.pid));
  for (const { pid } of inside) {
    try {
      if (/^NSpid:.*[ \t]2$/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'))) main.add(pid);
    } catch {}
  }
  return main;
}

/** Program and script only: other arguments may hold a password. */
function programName(pid: number): string {
  const [path = '', script = ''] = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split(String.fromCharCode(0));
  const name = basename(path);
  return (/^(bun|node|deno|python[0-9.]*)$/.test(name) && script && !script.startsWith('-') ? `${name} ${script}` : name).slice(0, 120);
}

/** Set the order for the programs a service runs now, and return them. */
export function orderPrograms(group: string, root: number, table: ProcessTable): Map<number, SeenProgram> {
  const seen = new Map<number, SeenProgram>();
  for (const [pid, score] of programScores(table, mainPids(table, root), groupMembers(group))) {
    try {
      const path = `/proc/${pid}/oom_score_adj`;
      if (Number(readFileSync(path, 'utf8')) < score) writeFileSync(path, String(score));
      seen.set(pid, { program: programName(pid), memoryMb: Math.round((table.get(pid)?.rssBytes ?? 0) / 1024 / 1024) });
    } catch {} // It ended meanwhile.
  }
  return seen;
}
