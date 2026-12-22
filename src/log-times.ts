import { appendFileSync, closeSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

/** Everything before offset was written by this time. late: written while no guard was watching, so possibly much earlier. */
export type LogMark = { offset: number; at: number; late: boolean };
export type TimedLogOptions = { lines?: number; since?: number };

const KEEP_MS = 7 * 24 * 60 * 60_000;
const KEEP_BYTES = 200 * 1024 * 1024;
const PART_BYTES = 50 * 1024 * 1024;
const ARCHIVE = /^[.]([0-9]{4}-[0-9]{2}-[0-9]{2})T([0-9]{2})-([0-9]{2})-([0-9]{2})-([0-9]{3})Z[.]gz$/;

const seen = new Map<string, number>();
const timesPath = (path: string) => `${path}.times`;
const formatMark = (mark: LogMark) => `${mark.offset} ${mark.at}${mark.late ? ' late' : ''}\n`;

export function readMarks(path: string): LogMark[] {
  let text: string;
  try {
    text = readFileSync(timesPath(path), 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').flatMap((line) => {
    const [offset, at, late] = line.split(' ');
    return at ? [{ offset: Number(offset), at: Number(at), late: Boolean(late) }] : [];
  });
}

export function writeMarks(path: string, marks: LogMark[]): void {
  writeFileSync(timesPath(path), marks.map(formatMark).join(''), { mode: 0o600 });
  seen.set(path, marks.at(-1)?.offset ?? 0);
}

/** Services write straight to their log file, so the guard notes how far it has grown and when. */
export function noteLogGrowth(path: string, late = false): void {
  try {
    const { size } = statSync(path);
    let last = seen.get(path);
    if (last === undefined || size < last) last = readMarks(path).at(-1)?.offset ?? 0;
    if (size < last) return writeMarks(path, [{ offset: size, at: Date.now(), late: true }]);
    if (size > last) appendFileSync(timesPath(path), formatMark({ offset: size, at: Date.now(), late }), { mode: 0o600 });
    seen.set(path, size);
  } catch {}
}

export function readPart(path: string, start: number, end: number): Buffer {
  const part = Buffer.alloc(Math.max(0, end - start));
  const fd = openSync(path, 'r');
  try {
    return part.subarray(0, readSync(fd, part, 0, part.length, start));
  } finally {
    closeSync(fd);
  }
}

type Row = { at: number; text: string };

function timedRows(path: string, start: number, end: number): Row[] {
  let part = readPart(path, start, end);
  if (start > 0) {
    const skip = part.indexOf(10) + 1;
    part = part.subarray(skip);
    start += skip;
  }
  const marks = readMarks(path);
  const unmarked: LogMark = { offset: end, at: Math.round(statSync(path).mtimeMs), late: true };
  const rows: Row[] = [];
  let next = 0;
  for (let from = 0; from < part.length; ) {
    const newline = part.indexOf(10, from);
    const to = newline < 0 ? part.length : newline + 1;
    while (next < marks.length && marks[next]!.offset < start + to) next++;
    const { at, late } = marks[next] ?? unmarked;
    const line = part.toString('utf8', from, to).replace(/\r?\n$/, '');
    rows.push({ at, text: `${late ? '≤' : ''}${new Date(at).toISOString().slice(0, 19)}Z ${line}` });
    from = to;
  }
  return rows;
}

function archivesOf(path: string): { file: string; at: number; size: number }[] {
  const name = basename(path);
  try {
    return readdirSync(dirname(path))
      .flatMap((entry) => {
        const match = entry.startsWith(name) ? entry.slice(name.length).match(ARCHIVE) : null;
        if (!match) return [];
        const file = join(dirname(path), entry);
        const [, day, hour, minute, second, ms] = match;
        return [{ file, at: Date.parse(`${day}T${hour}:${minute}:${second}.${ms}Z`), size: statSync(file).size }];
      })
      .sort((a, b) => a.at - b.at);
  } catch {
    return [];
  }
}

/** Keep the start of a log, which is about to be cut off, as a compressed file with a time on every line. */
export function archiveLogStart(path: string, end: number): void {
  const rows = timedRows(path, Math.max(0, end - PART_BYTES), end);
  if (!rows.length) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  writeFileSync(`${path}.${stamp}.gz`, gzipSync(`${rows.map((row) => row.text).join('\n')}\n`), { mode: 0o600 });
}

/** Archives stay for 7 days, and at most 200 MB of them for each log. */
export function pruneArchives(path: string, now = Date.now()): void {
  let total = 0;
  for (const archive of archivesOf(path).reverse()) {
    total += archive.size;
    if (now - archive.at > KEEP_MS || total > KEEP_BYTES) rmSync(archive.file, { force: true });
  }
}

/** Log lines with their UTC time. since also reads the archives. */
export function readTimedLog(path: string, { lines, since }: TimedLogOptions = {}): string {
  const rows: Row[] = [];
  if (since !== undefined) {
    for (const archive of archivesOf(path)) {
      if (archive.at < since) continue;
      for (const text of gunzipSync(readFileSync(archive.file)).toString('utf8').split('\n'))
        if (text) rows.push({ at: Date.parse(text.slice(text.startsWith('≤') ? 1 : 0).split(' ', 1)[0]!), text });
    }
  }
  try {
    const { size } = statSync(path);
    for (const row of timedRows(path, Math.max(0, size - PART_BYTES), size)) rows.push(row);
  } catch (error: any) {
    if (error?.code !== 'ENOENT') throw error;
  }
  // Times are kept in whole seconds.
  const found = since === undefined ? rows : rows.filter((row) => row.at >= Math.floor(since / 1000) * 1000);
  return (lines ? found.slice(-lines) : found).map((row) => row.text).join('\n');
}

/** 30s, 10m, 2h, 3d or a date. */
export function parseSince(value: string): number {
  const match = value.match(/^([0-9]+(?:[.][0-9]+)?)([smhd])$/);
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  const at = match ? Date.now() - Number(match[1]) * unit[match[2] as keyof typeof unit] : Date.parse(value);
  if (!Number.isFinite(at)) throw new Error(`Use a time such as 10m, 2h, 3d or 2026-12-23T05:00:00Z, not '${value}'`);
  return at;
}

/** The log file with its times and archives. */
export function removeLog(path: string): void {
  for (const { file } of archivesOf(path)) rmSync(file, { force: true });
  rmSync(timesPath(path), { force: true });
  seen.delete(path);
  rmSync(path);
}
