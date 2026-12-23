import { clearProcessOwnership, type Process } from "./db";
import { parseEnvString } from "./env";
import {
  inspectManagedProcess,
  processState,
  getManagedListenerSnapshot,
  type ListenerScan,
} from "./platform";

/** unknown: bgrun could not find out. It is never reported as stopped. */
export type ServiceStatus = "running" | "stopped" | "unknown";

export type ManagedProcessSnapshot = {
  name: string;
  state: ServiceStatus;
  /** The registered wrapper PID. Never replace it with a listener's PID. */
  pid: number | null;
  ports: number[];
  portStatus: ListenerScan["status"];
  startedAt: string;
};

/** Inspect ownership per process, but batch port and Windows tree discovery. */
export async function inspectManagedProcessSnapshots(
  processes: readonly Process[],
): Promise<ManagedProcessSnapshot[]> {
  const states = await Promise.all(
    processes.map(async (proc): Promise<ServiceStatus> => {
      const inspection = proc.start_identity
        ? await inspectManagedProcess(proc.pid, proc.name, proc.start_identity, proc.command)
        : await processState(proc.pid, proc.command);
      if (inspection === "alive") return "running";
      if (inspection === "unknown") return "unknown";
      // PID 0 means stopped on purpose, so a dead guarded service keeps its PID until the guard restarts it.
      if (parseEnvString(proc.env).BGR_KEEP_ALIVE !== "true")
        clearProcessOwnership(proc.name, { pid: proc.pid, startIdentity: proc.start_identity });
      return "stopped";
    }),
  );
  const roots = processes.filter((_, i) => states[i] === "running").map((proc) => proc.pid);
  const scan: ListenerScan = roots.length
    ? await getManagedListenerSnapshot(roots)
    : { status: "ok", portsByPid: new Map() };
  return processes.map((proc, i) => ({
    name: proc.name,
    state: states[i]!,
    pid: states[i] === "stopped" ? null : proc.pid,
    ports: states[i] === "running" ? (scan.portsByPid.get(proc.pid) ?? []) : [],
    portStatus: states[i] === "running" ? scan.status : "ok",
    startedAt: proc.timestamp,
  }));
}

export async function inspectManagedProcessSnapshot(proc: Process): Promise<ManagedProcessSnapshot> {
  return (await inspectManagedProcessSnapshots([proc]))[0];
}

export function formatShortRuntime(
  startedAt: string,
  now = Date.now(),
): string {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return "?";

  const totalMinutes = Math.max(0, Math.floor((now - started) / 60_000));
  if (totalMinutes < 1) return "<1m";
  if (totalMinutes < 60) return `${totalMinutes}m`;

  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) {
    return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`;
  }

  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}
