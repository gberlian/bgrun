import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { getBgrHome } from './paths';
import { getActiveBgrunRuntime } from './runtime-context';
import type { ManagedProcess, ProcessLogs } from './sdk';

const CONNECT_LIMIT_MS = 30_000;
const ANSWER_LIMIT_MS = 180_000;

/** What an isolated service may know about an approved one. The command stays out: it may hold a password. */
export type ControlledService = Pick<
  ManagedProcess,
  'name' | 'group' | 'status' | 'pid' | 'ports' | 'startedAt' | 'cwd' | 'guarded' | 'warnings'
>;

export interface ServiceControl {
  /** The approved services that exist. */
  list(): Promise<ControlledService[]>;
  get(name: string): Promise<ControlledService | null>;
  /** The last lines, 100 unless given and at most 1000. */
  logs(name: string, options?: { lines?: number }): Promise<ProcessLogs>;
  /** Also starts a stopped service. */
  restart(name: string): Promise<ControlledService>;
}

/** The same path inside and outside the isolation. Each service sees only its own folder; as with locks, each database has its own. */
export function controlSocket(name: string): string {
  let home = getBgrHome();
  try {
    home = realpathSync(home);
  } catch {}
  return join(home, 'control', createHash('sha256').update(`${getActiveBgrunRuntime().key}:${name}`).digest('hex').slice(0, 12), 'bgrun.sock');
}

function send(path: string, request: string): Promise<{ answer: string } | { unreachable: Error }> {
  return new Promise((resolve, reject) => {
    let connected = false;
    let text = '';
    const socket = net.connect(path, () => {
      connected = true;
      socket.write(`${request}\n`);
    });
    const timer = setTimeout(() => {
      reject(new Error('bgrun did not answer in time'));
      socket.destroy();
    }, ANSWER_LIMIT_MS);
    const finish = () => {
      clearTimeout(timer);
      if (text.endsWith('\n')) resolve({ answer: text });
      else reject(new Error('The bgrun guard ended before it answered. Read the state before you repeat a restart'));
    };
    socket.setEncoding('utf8');
    socket.on('data', (part) => { text += part; });
    socket.on('end', finish);
    socket.on('close', finish);
    socket.on('error', (error) => {
      clearTimeout(timer);
      if (connected) reject(error);
      else resolve({ unreachable: error });
    });
  });
}

/** For a service started with --read-only and --control: the approved services, through the guard outside the isolation. */
export function createServiceControl(options: { socket?: string } = {}): ServiceControl {
  const path = options.socket ?? process.env.BGRUN_CONTROL;
  if (!path) throw new Error('No services are approved for this program: bgrun must start it with --read-only and --control <name>');
  const call = async (method: string, name?: string, settings?: { lines?: number }) => {
    const request = JSON.stringify({ method, name, options: settings });
    // The guard opens the connection once a first start is confirmed, and again after its own restart.
    const deadline = Date.now() + CONNECT_LIMIT_MS + (Number(process.env.BGR_STARTUP_HEALTH_GRACE_MS) || 0);
    while (true) {
      const result = await send(path, request);
      if ('answer' in result) {
        const answer = JSON.parse(result.answer);
        if (!answer.ok) throw new Error(answer.error);
        return answer.value;
      }
      if (Date.now() > deadline) throw new Error(`The bgrun guard does not answer: ${result.unreachable.message}`);
      await Bun.sleep(200);
    }
  };
  return {
    list: () => call('list'),
    get: async (name) => ((await call('list')) as ControlledService[]).find((row) => row.name === name) ?? null,
    logs: (name, settings) => call('logs', name, settings),
    restart: (name) => call('restart', name),
  };
}
