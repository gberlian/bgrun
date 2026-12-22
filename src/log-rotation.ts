/**
 * Log rotation for bgrun process output files.
 *
 * Ensures log files don't grow unbounded by:
 * 1. Truncating on rotation (restart) — keeping last N lines
 * 2. Size-based rotation — when file exceeds maxBytes, trim to last N lines
 * 3. Periodic rotation check — runs on an interval in the dashboard
 */

import { statSync, writeFileSync } from "fs";
import { archiveLogStart, pruneArchives, readMarks, readPart, writeMarks } from "./log-times";

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_KEEP_LINES = 5000; // Keep last 5000 lines on rotation
const DEFAULT_CHECK_INTERVAL_MS = 60_000; // Check every 60s

/** When a log exceeds maxBytes, keep its last lines: at most keepLines and half of maxBytes. The rest is archived. */
export function rotateLogFile(
  filePath: string,
  maxBytes: number = DEFAULT_MAX_BYTES,
  keepLines: number = DEFAULT_KEEP_LINES,
): boolean {
  try {
    const { size } = statSync(filePath);
    if (size <= maxBytes) return false;
    // Read only the part that is kept, however large the file has grown.
    const tail = readPart(filePath, size - Math.floor(maxBytes / 2), size);
    const first = tail.indexOf(10) + 1;
    let cut = tail.length;
    for (let n = 0; n < keepLines; n++) {
      const newline = cut - 2 > first ? tail.lastIndexOf(10, cut - 2) : -1;
      cut = Math.max(first, newline + 1);
      if (cut === first) break;
    }
    const kept = tail.subarray(cut);
    const start = size - kept.length;
    try {
      archiveLogStart(filePath, start);
    } catch (error) {
      // A full disk must not keep the log from being cut.
      console.error(`Cannot archive '${filePath}': ${error}`);
    }
    const marks = readMarks(filePath).filter((mark) => mark.offset > start);
    const header = Buffer.from(`--- [bgrun] Log rotated at ${new Date().toISOString()} (was ${formatBytes(size)}) ---\n`);
    // The service keeps appending to the same file, so it is rewritten in place.
    writeFileSync(filePath, Buffer.concat([header, kept]));
    writeMarks(filePath, [
      { offset: header.length, at: Date.now(), late: false },
      ...marks.map((mark) => ({ ...mark, offset: mark.offset - start + header.length })),
    ]);
    return true;
  } catch {
    return false;
  }
}

/** Rotate all log files for all processes */
export function rotateAllLogs(
  getProcesses: () => Array<{
    name: string;
    stdout_path: string;
    stderr_path: string;
  }>,
  maxBytes: number = DEFAULT_MAX_BYTES,
  keepLines: number = DEFAULT_KEEP_LINES,
): { rotated: string[]; checked: number } {
  const processes = getProcesses();
  const rotated: string[] = [];
  let checked = 0;

  for (const proc of processes) {
    if (proc.stdout_path) {
      checked++;
      if (rotateLogFile(proc.stdout_path, maxBytes, keepLines)) {
        rotated.push(`${proc.name}/stdout`);
      }
      pruneArchives(proc.stdout_path);
    }
    if (proc.stderr_path) {
      checked++;
      if (rotateLogFile(proc.stderr_path, maxBytes, keepLines)) {
        rotated.push(`${proc.name}/stderr`);
      }
      pruneArchives(proc.stderr_path);
    }
  }

  return { rotated, checked };
}

/** Start periodic log rotation */
export function startLogRotation(
  getProcesses: () => Array<{
    name: string;
    stdout_path: string;
    stderr_path: string;
  }>,
  intervalMs: number = DEFAULT_CHECK_INTERVAL_MS,
  maxBytes: number = DEFAULT_MAX_BYTES,
  keepLines: number = DEFAULT_KEEP_LINES,
): ReturnType<typeof setInterval> {
  console.log(
    `[logs] Log rotation active: max ${formatBytes(maxBytes)}/file, keep ${keepLines} lines, check every ${intervalMs / 1000}s`,
  );

  return setInterval(() => {
    const { rotated } = rotateAllLogs(getProcesses, maxBytes, keepLines);
    if (rotated.length > 0) {
      console.log(
        `[logs] Rotated ${rotated.length} log(s): ${rotated.join(", ")}`,
      );
    }
  }, intervalMs);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)}MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(0)}KB`;
  return `${bytes}B`;
}
