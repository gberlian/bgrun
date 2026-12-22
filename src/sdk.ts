import { join, resolve } from "node:path";
import { getProcessHistory, replaceProcess, updateProcessEnv } from "./db";
import { bootStatus, installBoot, removeBoot, type BootStatus } from "./boot";
import { parseMemoryLimitMb } from "./guard-policy";
import { ensureGuard, getGuardStatus } from "./guard-service";
import { createRpcClient, type RemoteOptions } from "./rpc";
import {
  applySettings,
  stopTimeoutOf,
  toServiceSettings,
  type ServiceOptions,
} from "./service-settings";
import { syncProcessWatcher } from "./watcher";
import { getProcessBirthId } from "./process-identity";
import { isProcessRunning } from "./platform";
import { getCurrentProcesses, getProcess, type Process } from "./db";
import { runProcess } from "./commands/run";
import { parseManagedCommand, validateManagedArgv } from "./managed-command";
import { deleteProcess, stopProcess } from "./commands/cleanup";
import {
  inspectManagedProcessSnapshot,
  inspectManagedProcessSnapshots,
  type ManagedProcessSnapshot,
} from "./process-snapshot";
import { sampleHostMemory, type HostMemorySnapshot } from "./host-memory";
import { readFileTail } from "./platform";
import {
  sampleManagedResources,
  type ResourceSnapshotOptions,
  type ResourceSnapshotRow,
} from "./resource-monitor";
import { isInternalProcessName, parseEnvString, stringifyEnvString } from "./utils";
import {
  configureDefaultBgrunRuntime,
  getDefaultBgrunRuntime,
  resolveBgrunRuntime,
  withBgrunRuntime,
  type BgrunRuntimeOptions,
  type ResolvedBgrunRuntime,
} from "./runtime-context";

/** With host or user, every call runs on that machine or as that user. */
export interface BgrunOptions extends BgrunRuntimeOptions, RemoteOptions {}

export interface StartOptions extends ServiceOptions {
  name: string;
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  config?: string;
  fetch?: boolean;
  logsDir?: string;
  stdout?: string;
  stderr?: string;
  argv?: string[];
  /** Explicit lifecycle parent override. */
  parent?: string | null;
  /** Do not link this process to the calling managed process. */
  detached?: boolean;
}

export interface RestartOptions extends ServiceOptions {
  command?: string;
  cwd?: string;
  env?: Record<string, string>;
  config?: string;
  fetch?: boolean;
  logsDir?: string;
  stdout?: string;
  stderr?: string;
  argv?: string[];
  /** Set a lifecycle parent, or pass null to clear an existing link. */
  parent?: string | null;
  /** Clear an existing parent link and keep the process independent. */
  detached?: boolean;
}

export interface AdoptOptions {
  name: string;
  pid: number;
  command?: string;
  cwd?: string;
  group?: string;
  stdout?: string;
  stderr?: string;
}

export interface ListOptions {
  group?: string;
  status?: "running" | "stopped";
}

export interface LogOptions {
  lines?: number;
}

export interface ProcessLogs {
  stdout: string;
  stderr: string;
}

export interface ManagedProcess {
  name: string;
  status: "running" | "stopped";
  pid: number | null;
  ports: number[];
  portStatus: "ok" | "partial" | "unavailable";
  command: string;
  cwd: string;
  startedAt: string | null;
  stdoutPath: string;
  stderrPath: string;
  group: string | null;
  parent: string | null;
  guarded: boolean;
  memoryLimitMb: number | null;
  stopTimeoutMs: number;
  envFile: string | null;
}

export interface HistoryEntry {
  at: string;
  event: string;
  pid: number | null;
  details: Record<string, unknown>;
}

export interface Bgrun {
  readonly home: string;
  readonly dbPath: string;
  start(options: StartOptions): Promise<ManagedProcess>;
  ensure(options: StartOptions): Promise<ManagedProcess>;
  restart(name: string, options?: RestartOptions): Promise<ManagedProcess>;
  stop(name: string): Promise<ManagedProcess>;
  remove(name: string): Promise<void>;
  get(name: string): Promise<ManagedProcess | null>;
  list(options?: ListOptions): Promise<ManagedProcess[]>;
  logs(name: string, options?: LogOptions): Promise<ProcessLogs>;
  resources(options?: ResourceSnapshotOptions): Promise<ResourceSnapshotRow[]>;
  hostMemory(): Promise<HostMemorySnapshot>;
  /** Register an already-running process without restarting it. If command is given it must appear in the process command line. */
  adopt(options: AdoptOptions): Promise<ManagedProcess>;
  /** Newest first: starts, restarts by the guard with their reason, guard changes. */
  history(name: string, options?: { limit?: number }): Promise<HistoryEntry[]>;
  guardStatus(): Promise<{ running: boolean; pid: number | null }>;
  /** The one operating system entry that brings the guard back after a reboot or if it dies. */
  bootStatus(): Promise<BootStatus>;
  installBoot(): Promise<BootStatus>;
  removeBoot(): Promise<BootStatus>;
}

export interface BgrunSingleton extends Bgrun {
  configure(options: BgrunOptions): void;
}

function commandOptions(
  name: string,
  options: StartOptions | RestartOptions,
  force: boolean,
) {
  return {
    name,
    command: options.command,
    directory: options.cwd,
    env: options.env,
    settings: toServiceSettings(options),
    configPath: options.config,
    fetch: options.fetch,
    logsDir: options.logsDir,
    stdout: options.stdout,
    stderr: options.stderr,
    argv: options.argv,
    parent: options.parent,
    detached: options.detached,
    force,
  };
}

function definitionMatches(proc: Process, options: StartOptions): boolean {
  const cwd = resolve(options.cwd || process.cwd());
  const sameCommand = options.argv
    ? proc.argv
      ? proc.argv === JSON.stringify(options.argv)
      : false
    : proc.command === options.command;
  return sameCommand && resolve(proc.workdir) === cwd;
}

class BgrunClient implements Bgrun {
  constructor(private readonly runtime: ResolvedBgrunRuntime) {}

  get home(): string {
    return this.runtime.home;
  }

  get dbPath(): string {
    return this.runtime.dbPath;
  }

  private run<T>(operation: () => T): T {
    return withBgrunRuntime(this.runtime, operation);
  }

  private async describe(
    proc: Process,
    supplied?: ManagedProcessSnapshot,
  ): Promise<ManagedProcess> {
    return this.run(async () => {
      const snapshot = supplied ?? (await inspectManagedProcessSnapshot(proc));
      const env = parseEnvString(proc.env || "");
      return {
        name: proc.name,
        status: snapshot.state,
        pid: snapshot.pid,
        ports: snapshot.ports,
        portStatus: snapshot.portStatus,
        command: proc.command,
        cwd: proc.workdir,
        startedAt: snapshot.state === "running" ? proc.timestamp : null,
        stdoutPath: proc.stdout_path,
        stderrPath: proc.stderr_path,
        group: env.BGR_GROUP || null,
        parent: env.BGR_PARENT_NAME || env.BGRUN_PARENT_NAME || null,
        guarded: env.BGR_KEEP_ALIVE === "true",
        memoryLimitMb: parseMemoryLimitMb(env) || null,
        stopTimeoutMs: stopTimeoutOf(env),
        envFile: env.BGR_ENV_FILE || null,
      };
    });
  }

  async start(options: StartOptions): Promise<ManagedProcess> {
    return this.run(async () => {
      const result = await runProcess(
        commandOptions(options.name, options, false),
      );
      return this.describe(result.process);
    });
  }

  async ensure(options: StartOptions): Promise<ManagedProcess> {
    return this.run(async () => {
      // Refuse an invalid command before touching a running service.
      if (options.argv) validateManagedArgv(options.argv);
      else parseManagedCommand(options.command ?? "");
      const existing = getProcess(options.name);
      if (!existing) return this.start(options);

      const current = await this.describe(existing);
      if (
        current.status === "running" &&
        definitionMatches(existing, options)
      ) {
        const env = parseEnvString(existing.env);
        const settings = toServiceSettings(options);
        const changed = Object.keys(settings).filter(
          (key) => (env[key] ?? null) !== settings[key],
        );
        // Only a new env file needs a restart; bgrun reads the other settings itself.
        if (!changed.includes("BGR_ENV_FILE")) {
          const next = applySettings(env, settings);
          if (changed.length) updateProcessEnv(options.name, stringifyEnvString(next));
          await syncProcessWatcher(options.name, next);
          return this.describe(getProcess(options.name)!);
        }
      }

      const result = await runProcess(
        commandOptions(options.name, options, true),
      );
      return this.describe(result.process);
    });
  }

  async restart(
    name: string,
    options: RestartOptions = {},
  ): Promise<ManagedProcess> {
    return this.run(async () => {
      if (!getProcess(name))
        throw new Error(`No process found named '${name}'`);
      const result = await runProcess(commandOptions(name, options, true));
      return this.describe(result.process);
    });
  }

  async stop(name: string): Promise<ManagedProcess> {
    return this.run(async () => {
      await stopProcess(name);
      const proc = getProcess(name);
      if (!proc) throw new Error(`No process found named '${name}'`);
      return this.describe(proc);
    });
  }

  async remove(name: string): Promise<void> {
    return this.run(() => deleteProcess(name));
  }

  async get(name: string): Promise<ManagedProcess | null> {
    return this.run(async () => {
      const proc = getProcess(name);
      return proc ? this.describe(proc) : null;
    });
  }

  async list(options: ListOptions = {}): Promise<ManagedProcess[]> {
    return this.run(async () => {
      const processes = getCurrentProcesses().filter((proc) => {
        if (isInternalProcessName(proc.name)) return false;
        if (!options.group) return true;
        return parseEnvString(proc.env || "").BGR_GROUP === options.group;
      });
      const snapshots = await inspectManagedProcessSnapshots(processes);
      const rows = await Promise.all(
        processes.map((proc, i) => this.describe(proc, snapshots[i])),
      );
      return options.status
        ? rows.filter((row) => row.status === options.status)
        : rows;
    });
  }

  async logs(name: string, options: LogOptions = {}): Promise<ProcessLogs> {
    return this.run(async () => {
      const proc = getProcess(name);
      if (!proc) throw new Error(`No process found named '${name}'`);
      const lines = Math.max(0, options.lines ?? 100);
      const [stdout, stderr] = await Promise.all([
        readFileTail(proc.stdout_path, lines),
        readFileTail(proc.stderr_path, lines),
      ]);
      return { stdout, stderr };
    });
  }

  async adopt(options: AdoptOptions): Promise<ManagedProcess> {
    return this.run(async () => {
      const { pid, name } = options;
      if (!Number.isInteger(pid) || pid <= 0 || !(await isProcessRunning(pid)))
        throw new Error(`PID ${pid} is not running`);
      const line = Bun.spawnSync(["ps", "-o", "command=", "-p", String(pid)]).stdout.toString().trim();
      if (options.command && !line.includes(options.command))
        throw new Error(`PID ${pid} is not the expected process (command line: ${line})`);
      const birth = getProcessBirthId(pid);
      if (!birth) throw new Error(`Cannot read the start time of PID ${pid}`);
      const home = this.runtime.home;
      replaceProcess({
        name, pid, command: options.command ?? line,
        workdir: resolve(options.cwd || process.cwd()),
        env: options.group ? `BGR_GROUP=${options.group}` : "",
        env_sources: "{}", configPath: "",
        stdout_path: resolve(options.stdout || join(home, `${name}-out.txt`)),
        stderr_path: resolve(options.stderr || join(home, `${name}-err.txt`)),
        start_identity: birth, argv: "",
      } as any);
      return this.describe(getProcess(name)!);
    });
  }

  async history(name: string, options: { limit?: number } = {}): Promise<HistoryEntry[]> {
    return this.run(async () =>
      getProcessHistory(name, options.limit ?? 50).map((row) => ({
        at: row.timestamp,
        event: row.event,
        pid: row.pid ?? null,
        details: JSON.parse(row.metadata || "{}"),
      })),
    );
  }

  async guardStatus() {
    return this.run(async () => getGuardStatus());
  }

  async bootStatus(): Promise<BootStatus> {
    return this.run(async () => bootStatus());
  }

  async installBoot(): Promise<BootStatus> {
    return this.run(async () => {
      const status = installBoot();
      await ensureGuard();
      return status;
    });
  }

  async removeBoot(): Promise<BootStatus> {
    return this.run(async () => removeBoot());
  }

  async hostMemory(): Promise<HostMemorySnapshot> {
    return this.run(() => sampleHostMemory());
  }

  async resources(
    options: ResourceSnapshotOptions = {},
  ): Promise<ResourceSnapshotRow[]> {
    return this.run(() => sampleManagedResources(options));
  }
}

export function createBgrun(options: BgrunOptions = {}): Bgrun {
  if (options.host || options.user) {
    if (options.db) throw new Error("db cannot be combined with host or user; use home");
    return createRpcClient(options);
  }
  return new BgrunClient(resolveBgrunRuntime(options));
}

let defaultInstance: Bgrun | undefined;

export function configureDefaultBgrun(options: BgrunOptions): void {
  if (defaultInstance) {
    throw new Error("Default bgrun instance has already been initialized");
  }
  if (options.host || options.user)
    throw new Error("Use createBgrun({ host, user }) for another machine or user");
  configureDefaultBgrunRuntime(options);
}

export function getDefaultBgrun(): Bgrun {
  return (defaultInstance ??= new BgrunClient(getDefaultBgrunRuntime()));
}

export const configure = configureDefaultBgrun;

export const bgrun = new Proxy({} as BgrunSingleton, {
  get(_target, property) {
    if (property === "configure") return configureDefaultBgrun;
    if (property === "then") return undefined;
    if (property === Symbol.toStringTag) return "Bgrun";
    if (typeof property === "symbol") return undefined;
    const instance = getDefaultBgrun() as unknown as Record<
      PropertyKey,
      unknown
    >;
    const value = Reflect.get(instance, property);
    return typeof value === "function" ? value.bind(instance) : value;
  },
});

export const start: Bgrun["start"] = (...args) =>
  getDefaultBgrun().start(...args);
export const ensure: Bgrun["ensure"] = (...args) =>
  getDefaultBgrun().ensure(...args);
export const restart: Bgrun["restart"] = (...args) =>
  getDefaultBgrun().restart(...args);
export const stop: Bgrun["stop"] = (...args) => getDefaultBgrun().stop(...args);
export const remove: Bgrun["remove"] = (...args) =>
  getDefaultBgrun().remove(...args);
export const get: Bgrun["get"] = (...args) => getDefaultBgrun().get(...args);
export const list: Bgrun["list"] = (...args) => getDefaultBgrun().list(...args);
export const logs: Bgrun["logs"] = (...args) => getDefaultBgrun().logs(...args);
export const resources: Bgrun["resources"] = (...args) =>
  getDefaultBgrun().resources(...args);
export const hostMemory: Bgrun["hostMemory"] = (...args) =>
  getDefaultBgrun().hostMemory(...args);
