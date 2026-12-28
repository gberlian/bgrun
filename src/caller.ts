import { dlopen, ptr } from 'bun:ffi';
import { readFileSync } from 'node:fs';
import type { Process } from './db';
import { getProcessBirthId } from './process-identity';
import { isFirstInside } from './process-tree';

const SOL_SOCKET = 1;
const SO_PEERCRED = 17;

let read: ((fd: number) => number | null) | undefined;

/** Reads who opened a connection. Linux notes it at that moment, so the caller cannot choose it. */
export function callerReader(): (fd: number) => number | null {
  if (read) return read;
  const { symbols } = dlopen('libc.so.6', {
    getsockopt: { args: ['i32', 'i32', 'i32', 'ptr', 'ptr'], returns: 'i32' },
  });
  read = (fd) => {
    const caller = new Int32Array(3); // PID, user, group
    const size = new Uint32Array([caller.byteLength]);
    if (symbols.getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ptr(caller), ptr(size)) !== 0) return null;
    return caller[1] === process.getuid!() && caller[0]! > 0 ? caller[0]! : null;
  };
  return read;
}

/** Where Linux lets programs of one account take each other over, a command could act as the main program. */
export function canTakeOver(): boolean {
  try {
    return Number(readFileSync('/proc/sys/kernel/yama/ptrace_scope', 'utf8')) < 1;
  } catch {
    return true;
  }
}

const parentOf = (pid: number) => Number(/^PPid:\s+(\d+)$/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0);

/** Only the program bgrun itself started in the isolation, not what that program starts. */
export function isMainProgram(pid: number, service: Process): boolean {
  try {
    const sandbox = parentOf(pid);
    return service.pid > 0 && sandbox > 0 && parentOf(sandbox) === service.pid && isFirstInside(pid, sandbox) &&
      !!service.start_identity && getProcessBirthId(service.pid, service.start_identity) === service.start_identity;
  } catch {
    return false; // It ended meanwhile.
  }
}
