import { existsSync, mkdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import { dirname } from 'node:path';
import { callerReader, isMainProgram, isRegisteredRunning } from './caller';
import { controlSocket, type ControlledService } from './control';
import { addHistoryEntry, getProcess, type Process } from './db';
import { getErrorMessage } from './error-utils';
import { readLogTail } from './log-io';
import { isProcessOperationLocked } from './operation-locks';
import { getDefaultBgrun, type ManagedProcess } from './sdk';
import { isInternalProcessName, parseEnvString } from './utils';

const REQUEST_LIMIT = 4_096;
const REQUEST_WAIT_MS = 5_000;
const START_WAIT_MS = 150_000;
const MOST_LINES = 1_000;
const MOST_LOG_BYTES = 1024 * 1024;

const servers = new Map<string, net.Server>();

function approvedFor(service: Process | null): string[] {
  const env = parseEnvString(service?.env || '');
  if (env.BGR_READ_ONLY !== 'true' || !env.BGR_CONTROL) return [];
  return env.BGR_CONTROL.split(':').filter((name) => !isInternalProcessName(name));
}

const visible = ({ name, group, status, pid, ports, startedAt, cwd, guarded, warnings }: ManagedProcess): ControlledService =>
  ({ name, group, status, pid, ports, startedAt, cwd, guarded, warnings });

/** A service is registered only once its start succeeded, so a caller that is still starting waits. */
async function requireMainProgram(owner: string, caller: number | null): Promise<void> {
  const deadline = Date.now() + START_WAIT_MS;
  while (true) {
    const locked = isProcessOperationLocked(owner);
    const service = getProcess(owner);
    if (caller && service && isMainProgram(caller, service)) return;
    const starting = locked && Date.now() < deadline && !(service && isRegisteredRunning(service));
    if (!caller || !starting) throw new Error(`Only the main program of '${owner}' may control its approved services`);
    await Bun.sleep(100);
  }
}

async function answer(owner: string, caller: number | null, text: string): Promise<unknown> {
  await requireMainProgram(owner, caller);
  const { method, name, options } = JSON.parse(text);
  // Read at every request: a changed approval counts at once.
  const approved = approvedFor(getProcess(owner));
  const client = getDefaultBgrun();
  if (method === 'list') return (await client.list()).filter((row) => approved.includes(row.name)).map(visible);
  if (method !== 'logs' && method !== 'restart') throw new Error(`An isolated service can only list, restart and read logs, not '${method}'`);
  if (!approved.includes(name)) throw new Error(`'${name}' is not approved for '${owner}'`);
  if (method === 'restart') {
    const row = await client.restart(name);
    addHistoryEntry(name, 'restart_requested', row.pid ?? undefined, { by: owner });
    return visible(row);
  }
  const proc = getProcess(name);
  if (!proc) throw new Error(`No process found named '${name}'`);
  // Only the end of the current files: the guard has other services to look after.
  const lines = Math.min(Math.max(1, Math.floor(Number(options?.lines)) || 100), MOST_LINES);
  const tail = (path: string) => (existsSync(path) ? readLogTail(path, lines, MOST_LOG_BYTES) : '');
  return { stdout: tail(proc.stdout_path), stderr: tail(proc.stderr_path) };
}

function open(owner: string): net.Server {
  const path = controlSocket(owner);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Left by an earlier guard; only one guard runs per home.
  rmSync(path, { force: true });
  const readCaller = callerReader();
  const server = net.createServer((socket) => {
    const fd = (socket as unknown as { _handle?: { fd?: number } })._handle?.fd;
    const caller = typeof fd === 'number' && fd >= 0 ? readCaller(fd) : null;
    const timer = setTimeout(() => socket.destroy(), REQUEST_WAIT_MS);
    let text = '';
    let asked = false;
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('close', () => clearTimeout(timer));
    socket.on('data', (part) => {
      if (asked) return;
      text += part;
      if (text.length > REQUEST_LIMIT) return void socket.destroy();
      if (!text.includes('\n')) return;
      asked = true;
      clearTimeout(timer);
      answer(owner, caller, text)
        .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error: getErrorMessage(error) }))
        .then((result) => socket.end(`${JSON.stringify(result)}\n`));
    });
  });
  server.on('error', (error) => {
    console.error(`control of '${owner}': ${getErrorMessage(error)}`);
    if (servers.get(owner) === server) servers.delete(owner);
  });
  return server.listen(path);
}

/** One private connection per isolated service that has approved services. The guard calls this at every look. */
export function serveControls(services: Process[]): void {
  const wanted = new Set(services.filter((service) => approvedFor(service).length).map((service) => service.name));
  for (const name of wanted) {
    if (servers.has(name)) continue;
    try {
      servers.set(name, open(name));
    } catch (error) {
      console.error(`control of '${name}': ${getErrorMessage(error)}`);
    }
  }
  for (const [name, server] of servers) {
    if (wanted.has(name)) continue;
    servers.delete(name);
    server.close();
    if (!getProcess(name) && !isProcessOperationLocked(name)) rmSync(dirname(controlSocket(name)), { recursive: true, force: true });
  }
}
