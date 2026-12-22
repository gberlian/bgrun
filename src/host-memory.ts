import { readFile } from "fs/promises";
import { freemem, totalmem } from "os";

export type FieldStatus = "ok" | "unavailable" | "unsupported";
export type MemoryPressure = {
    /** PSI percent of wall time stalled in the 10/60/300-second windows. */
    avg10: number;
    avg60: number;
    avg300: number;
    /** Cumulative stall time in microseconds since boot. */
    totalStallMicroseconds: number;
};
export type HostMemorySnapshot = {
    /** ISO-8601 wall clock at the start of the sample (not a cache lifetime). */
    sampledAt: string;
    platform: NodeJS.Platform;
    status: "ok" | "partial" | "unavailable";
    physicalStatus: FieldStatus;
    totalPhysicalBytes: number | null;
    availablePhysicalBytes: number | null;
    swapStatus: FieldStatus;
    /** Only Linux kernel swap; never Windows pagefile commitment. */
    swapKind: "linux-swap" | null;
    swapTotalBytes: number | null;
    swapFreeBytes: number | null;
    pressureStatus: FieldStatus;
    /** Linux PSI; percentages and cumulative microseconds, not bytes. */
    pressure: {
        some: MemoryPressure;
        full: MemoryPressure;
    } | null;
    errors: string[];
};
/** Linux /proc/meminfo kB means 1024 bytes. Missing values remain null. */
export type HostMemorySources = {
    platform: NodeJS.Platform;
    now: () => Date;
    read: (path: string) => Promise<string>;
    total: () => number;
    free: () => number;
};
/** Injectable sources keep platform/error behavior testable without mocking globals. */


function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
export function parseLinuxMeminfo(text: string): Map<string, number> {
  const fields = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^(\w+):\s*(\d+)\s+kB\s*$/.exec(line);
    if (!match)
      continue;
    const count = Number(match[2]);
    if (nonnegative(count) && nonnegative(count * 1024))
      fields.set(match[1], count * 1024);
  }
  return fields;
}
export function parseLinuxPressure(text: string): HostMemorySnapshot["pressure"] {
  const rows = new Map<string, MemoryPressure>();
  for (const line of text.split(/\r?\n/)) {
    const [kind, ...fields] = line.trim().split(/\s+/);
    if (kind !== "some" && kind !== "full")
      continue;
    const values = new Map<string, string>();
    for (const field of fields) {
      const equals = field.indexOf("=");
      if (equals <= 0)
        return null;
      const key = field.slice(0, equals);
      if (values.has(key))
        return null;
      values.set(key, field.slice(equals + 1));
    }
    const averages = ["avg10", "avg60", "avg300"].map((key) => values.get(key));
    if (averages.some((value) => value === undefined || !/^\d+(?:\.\d+)?$/.test(value)))
      return null;
    const a = averages.map((value) => Number(value));
    const rawTotal = values.get("total");
    const total = rawTotal && /^\d+$/.test(rawTotal) ? Number(rawTotal) : NaN;
    if (a.some((n) => !Number.isFinite(n) || n < 0 || n > 100) || !nonnegative(total))
      return null;
    rows.set(kind, {
      avg10: a[0],
      avg60: a[1],
      avg300: a[2],
      totalStallMicroseconds: total
    });
  }
  const some = rows.get("some"), full = rows.get("full");
  return some && full ? { some, full } : null;
}
export async function sampleHostMemoryWithSources(sources: HostMemorySources): Promise<HostMemorySnapshot> {
  const errors: string[] = [];
  const snapshot: HostMemorySnapshot = {
    sampledAt: sources.now().toISOString(),
    platform: sources.platform,
    status: "unavailable",
    physicalStatus: "unavailable",
    totalPhysicalBytes: null,
    availablePhysicalBytes: null,
    swapStatus: sources.platform === "linux" ? "unavailable" : "unsupported",
    swapKind: sources.platform === "linux" ? "linux-swap" : null,
    swapTotalBytes: null,
    swapFreeBytes: null,
    pressureStatus: sources.platform === "linux" ? "unavailable" : "unsupported",
    pressure: null,
    errors
  };
  if (sources.platform === "linux") {
    try {
      const fields = parseLinuxMeminfo(await sources.read("/proc/meminfo"));
      const total = fields.get("MemTotal"), available = fields.get("MemAvailable");
      if (total !== undefined && total > 0 && available !== undefined && available <= total) {
        snapshot.totalPhysicalBytes = total;
        snapshot.availablePhysicalBytes = available;
        snapshot.physicalStatus = "ok";
      } else
        errors.push("Linux MemTotal/MemAvailable missing or invalid; MemFree is not a substitute");
      const swapTotal = fields.get("SwapTotal"), swapFree = fields.get("SwapFree");
      if (swapTotal !== undefined && swapFree !== undefined && swapFree <= swapTotal) {
        snapshot.swapTotalBytes = swapTotal;
        snapshot.swapFreeBytes = swapFree;
        snapshot.swapStatus = "ok";
      } else
        errors.push("Linux SwapTotal/SwapFree missing or invalid");
    } catch (error2) {
      errors.push(`/proc/meminfo: ${String(error2)}`);
    }
    try {
      const pressure = parseLinuxPressure(await sources.read("/proc/pressure/memory"));
      if (pressure) {
        snapshot.pressure = pressure;
        snapshot.pressureStatus = "ok";
      } else
        errors.push("Linux memory PSI missing or invalid");
    } catch (error2) {
      errors.push(`/proc/pressure/memory: ${String(error2)}`);
    }
  } else if (sources.platform === "win32") {
    try {
      const total = sources.total(), available = sources.free();
      if (nonnegative(total) && total > 0 && nonnegative(available) && available <= total) {
        snapshot.totalPhysicalBytes = total;
        snapshot.availablePhysicalBytes = available;
        snapshot.physicalStatus = "ok";
      } else
        errors.push("Windows physical memory counters missing or invalid");
    } catch (error2) {
      errors.push(`Windows physical memory counters: ${String(error2)}`);
    }
  } else if (sources.platform === "darwin") {
    try {
      const total = sources.total();
      if (nonnegative(total) && total > 0)
        snapshot.totalPhysicalBytes = total;
      else
        errors.push("macOS total physical memory counter missing or invalid");
    } catch (error2) {
      errors.push(`macOS total physical memory counter: ${String(error2)}`);
    }
    errors.push("macOS available physical RAM requires VM statistics; unsupported");
  } else {
    errors.push(`Host memory counters unsupported on ${sources.platform}`);
  }
  snapshot.status = snapshot.physicalStatus !== "ok" ? "unavailable" : snapshot.swapStatus === "unavailable" || snapshot.pressureStatus === "unavailable" ? "partial" : "ok";
  return snapshot;
}
export async function sampleHostMemory(): Promise<HostMemorySnapshot> {
  return sampleHostMemoryWithSources({
    platform: process.platform,
    now: () => new Date,
    read: (path: string) => readFile(path, "utf8"),
    total: totalmem,
    free: freemem
  });
}

