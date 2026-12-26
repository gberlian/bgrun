import { parseEnvString } from './env';
import { serviceOwnerId } from './service-owner';
import { basename } from 'node:path';
import { descendantsOf, endProcessTree, processCwd, processOutputs, readProcessTable, readServiceMarkers } from './process-tree';
import { spawnProcess } from "./process-spawn";
/**
 * Cross-platform utility functions for BGR
 * Provides Windows and Unix compatible process management
 */

import * as fs from "fs";
import * as os from "os";
import { join } from "path";
import { SYSTEM_FOLDER } from "./system-folder";
import { getProcessBirthId } from "./process-identity";

async function processOutput(argv: string[]): Promise<string> {
  // Bun 1.2 can lose the end of an asynchronous child while another check runs one synchronously. The
  // guard then waited forever and brought back only one of several services. ps answers in milliseconds.
  if (argv[0] === "ps")
    return Bun.spawnSync(argv, { cwd: SYSTEM_FOLDER, stdin: "ignore", stdout: "pipe", stderr: "ignore" }).stdout.toString();
  const proc = await spawnProcess(argv, {
    cwd: SYSTEM_FOLDER,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [stdout] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return stdout;
}

// Simple LRU cache for process liveness checks to avoid repeated PowerShell queries
const isRunningCache = new Map<string, { state: ProcessState; checkedAt: number }>();
const CACHE_TTL = 500; // 500ms TTL

function getRunningCacheKey(pid: number, command?: string): string {
  return `${pid}:${command?.trim().toLowerCase() || ""}`;
}

export function clearProcessRunningCache(pid?: number): void {
  if (pid === undefined) {
    isRunningCache.clear();
    return;
  }

  const prefix = `${pid}:`;
  for (const key of isRunningCache.keys()) {
    if (key.startsWith(prefix)) {
      isRunningCache.delete(key);
    }
  }
}

function normalizeCommandText(value: string): string {
  return value
    .toLowerCase()
    .replace(/\\/g, "/")
    .replace(/["'`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const COMMAND_MATCH_IGNORED_TOKENS = new Set([
  "bun",
  "bunx",
  "node",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "deno",
  "python",
  "python3",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "sh",
  "bash",
  "zsh",
  "fish",
  "run",
  "x",
  "exec",
  "start",
  "dev",
  "test",
  "-c",
  "/c",
  "/d",
  "/s",
]);

function splitCommandTokens(value: string): string[] {
  return normalizeCommandText(value)
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean);
}

function basenameToken(token: string): string {
  const normalized = token.replace(/\\/g, "/");
  return normalized.split("/").filter(Boolean).pop() || normalized;
}

function stripTokenDecorations(token: string): string {
  return token
    .replace(/^[=,:;()[\]{}<>]+/, "")
    .replace(/[=,:;()[\]{}<>]+$/, "");
}

function isStrongCommandToken(token: string): boolean {
  return (
    /\.(ts|tsx|js|jsx|mjs|cjs|json|toml|py|rb|go|rs|php|sh|ps1)$/i.test(
      token,
    ) ||
    token.includes("/") ||
    token.includes("\\")
  );
}

function getCommandMatchTokens(command: string): {
  strong: string[];
  weak: string[];
} {
  const strong = new Set<string>();
  const weak = new Set<string>();

  for (const rawToken of splitCommandTokens(command)) {
    const token = stripTokenDecorations(rawToken);
    if (!token || token.startsWith("-") || token.includes("=")) continue;

    const base = basenameToken(token);
    const normalizedBase = stripTokenDecorations(base);
    const lowerBase = normalizedBase.toLowerCase();

    if (
      COMMAND_MATCH_IGNORED_TOKENS.has(token) ||
      COMMAND_MATCH_IGNORED_TOKENS.has(lowerBase)
    ) {
      continue;
    }

    if (isStrongCommandToken(token)) {
      strong.add(token);
      if (normalizedBase && normalizedBase !== token)
        strong.add(normalizedBase);
      continue;
    }

    if (lowerBase.length >= 4) {
      weak.add(lowerBase);
    }
  }

  return {
    strong: [...strong].filter((token) => token.length >= 3),
    weak: [...weak].filter((token) => token.length >= 4),
  };
}

export function commandLineMatchesExpectedCommand(
  actualCommandLine: string,
  expectedCommand: string,
): boolean {
  const actual = normalizeCommandText(actualCommandLine);
  const expected = normalizeCommandText(expectedCommand);

  if (!actual || !expected) return false;
  if (actual.includes(expected)) return true;

  const tokens = getCommandMatchTokens(expectedCommand);
  if (tokens.strong.length > 0) {
    return tokens.strong.some((token) =>
      actual.includes(normalizeCommandText(token)),
    );
  }

  if (tokens.weak.length > 0) {
    const matches = tokens.weak.filter((token) =>
      actual.includes(normalizeCommandText(token)),
    ).length;
    return matches >= Math.min(tokens.weak.length, 2);
  }

  // If there are no meaningful tokens, the command is too generic to prove a match.
  // In that case the caller should rely on PID existence only.
  return true;
}

async function getProcessCommandLine(pid: number): Promise<string> {
  try {
    if (isWindows()) {
      const escapedPid = Math.trunc(pid);
      return await psExec(
        `Get-CimInstance Win32_Process -Filter "ProcessId=${escapedPid}" | Select-Object -ExpandProperty CommandLine`,
        3000,
      );
    }

    return (await processOutput(["ps", "-p", String(pid), "-o", "args="])).trim();
  } catch {
    return "";
  }
}

/**
 * Execute a PowerShell command with -NoProfile asynchronously with timeout.
 * Returns stdout as string, or empty string on error.
 *
 * Uses asynchronous execution to prevent deadlocks on Windows that occur
 * with Bun.spawnSync when multiple processes run simultaneously.
 */
export async function psExec(
  command: string,
  timeoutMs: number = 3000,
): Promise<string> {
  try {
    // Use -Command instead of -File to avoid temp file overhead
    const proc = await spawnProcess(
      [
        "powershell",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        command,
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      },
    );

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<string>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // Process may already have exited.
        }
        reject(new Error("PowerShell command timed out"));
      }, timeoutMs);
    }) as Promise<string>;

    const resultPromise = new Promise<string>(async (resolve, reject) => {
      try {
        const stdoutPromise = proc.stdout
          ? new Response(proc.stdout).text()
          : Promise.resolve("");
        const stderrPromise = proc.stderr
          ? new Response(proc.stderr).text()
          : Promise.resolve("");
        const exitCode = await proc.exited;
        const stdout = await stdoutPromise;
        const stderr = await stderrPromise;
        if (exitCode === 0) {
          resolve(stdout);
        } else {
          resolve(stderr || ""); // Return stderr on failure for easier debugging
        }
      } catch (error) {
        reject(error);
      }
    });

    // Wait for either the process to complete or the timeout. Always clear the
    // timer; on timeout the spawned PowerShell process is terminated above.
    try {
      const result = await Promise.race([resultPromise, timeoutPromise]);
      return result.trim();
    } catch {
      return "";
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  } catch {
    return "";
  }
}

/** Detect if running on Windows - use function to prevent bundler tree-shaking */
export function isWindows(): boolean {
  return process.platform === "win32";
}

/**
 * Get the user's home directory cross-platform
 */
export function getHomeDir(): string {
  return os.homedir();
}

/**
 * Check if a process with the given PID is running
 * For Docker containers, checks container status instead of PID
 */
export async function isProcessRunning(
  pid: number,
  command?: string,
): Promise<boolean> {
  return (await processState(pid, command)) !== "dead";
}

export type ProcessState = "alive" | "dead" | "unknown";

/** "dead" only when that is certain; "unknown" when Docker does not answer. */
export async function processState(
  pid: number,
  command?: string,
): Promise<ProcessState> {
  if (pid <= 0) return "dead";
  const cacheKey = getRunningCacheKey(pid, command);
  const cached = isRunningCache.get(cacheKey);
  if (cached && Date.now() - cached.checkedAt < CACHE_TTL) return cached.state;
  const state = await readProcessState(pid, command);
  isRunningCache.set(cacheKey, { state, checkedAt: Date.now() });
  return state;
}

async function readProcessState(pid: number, command?: string): Promise<ProcessState> {
  if (
    command &&
    (command.includes("docker run") ||
      command.includes("docker-compose up") ||
      command.includes("docker compose up"))
  ) {
    const running = await isDockerContainerRunning(command);
    return running === null ? "unknown" : running ? "alive" : "dead";
  }
  if (!(await isPidAlive(pid))) return "dead";
  if (command?.trim()) {
    const actual = await getProcessCommandLine(pid);
    if (actual.trim() && !commandLineMatchesExpectedCommand(actual, command)) return "dead";
  }
  return "alive";
}

/** The system call decides whenever /proc or ps gives no answer. */
async function isPidAlive(pid: number): Promise<boolean> {
  // A zombie has already exited and only waits for its parent.
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      return !/^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2));
    } catch {}
  } else if (!isWindows()) {
    const stat = (await processOutput(["ps", "-o", "stat=", "-p", String(pid)]).catch(() => "")).trim();
    if (stat) return !stat.startsWith("Z");
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    if (!isWindows()) return false;
    const output = await psExec(
      `Get-Process -Id ${pid} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id`,
    );
    return output === String(pid);
  }
}

export type ManagedProcessInspection =
  "alive" | "dead" | "unknown" | "mismatch";

/** An adopted process keeps the marker of whatever started it, so its record decides. */
async function isAdoptedPid(name: string, pid: number): Promise<boolean> {
  const { getProcess } = await import('./db');
  const proc = getProcess(name);
  return proc?.pid === pid && Boolean(parseEnvString(proc.env).BGR_ADOPTED);
}

/**
 * Older versions left no home marker, and macOS hides the environment of its own programs.
 * Then this home's last recorded start, or its log files open in the process, prove ownership.
 */
async function proveUnmarkedProcess(name: string, pid: number): Promise<"own" | "other" | "unproved"> {
  const { getProcess, lastStartedPid } = await import('./db');
  const proc = getProcess(name);
  // Not saved yet: the caller has just started it.
  if (proc?.pid !== pid) return "own";
  if (lastStartedPid(name) === pid) return "own";
  const real = (path: string) => {
    try {
      return fs.realpathSync(path);
    } catch {
      return path;
    }
  };
  const logs = [proc.stdout_path, proc.stderr_path].filter(Boolean).map(real);
  const outputs = processOutputs(pid);
  if (outputs.some((path) => logs.includes(path))) return "own";
  const names = new Set(logs.map((path) => basename(path)));
  return outputs.some((path) => names.has(basename(path))) ? "other" : "unproved";
}

/**
 * Only for an explicit stop or replacement under the service lock. Version 3 saved a
 * registration timestamp but no birth ID. Never infer ownership from a PID, history
 * or a shared output file. Keep the recovered ID for the final pre-signal check.
 */
export async function legacyBirthId(proc: import('./db').Process): Promise<string> {
  const { pid, name, command } = proc;
  if (isWindows() || pid <= 1 || proc.start_identity || !command || basename(name) !== name) return "";
  try {
    const birth = getProcessBirthId(pid);
    if (!birth) return "";
    const start = Bun.spawnSync(['ps', '-o', 'lstart=', '-p', String(pid)], {
      cwd: SYSTEM_FOLDER, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, stderr: 'ignore',
    }).stdout.toString().trim();
    // ps rounds down to seconds. The v3 launcher registered the child just after spawning it.
    const age = Date.parse(proc.timestamp) - Date.parse(`${start} UTC`);
    if (!Number.isFinite(age) || age < 0 || age > 5000) return "";
    if (!commandLineMatchesExpectedCommand(await getProcessCommandLine(pid), command)) return "";
    if (processCwd(pid) !== fs.realpathSync(proc.workdir)) return "";
    const marker = readServiceMarkers([pid]).get(pid);
    if (marker && (marker.name !== name || (marker.owner && marker.owner !== serviceOwnerId()))) return "";
    const { getBgrHome } = await import('./paths');
    const outputs = processOutputs(pid);
    for (const [file, suffix] of [[proc.stdout_path, 'out'], [proc.stderr_path, 'err']] as const) {
      if (file !== join(getBgrHome(), `${name}-${suffix}.txt`)) return "";
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || !outputs.includes(fs.realpathSync(file))) return "";
    }
    return getProcessBirthId(pid, birth) === birth ? birth : "";
  } catch {
    return "";
  }
}

export async function inspectManagedProcess(
  pid: number,
  processName: string,
  startIdentity: string,
  command?: string,
): Promise<ManagedProcessInspection> {
  const docker = /docker run|docker-compose up|docker compose up/.test(command ?? "");
  const deadline = Date.now() + 5_000;
  while (true) {
    const result = await inspectOnce(pid, processName, startIdentity, command);
    if (result !== "unknown" || docker || !isExiting(pid) || Date.now() > deadline) return result;
    await Bun.sleep(20);
    clearProcessRunningCache(pid);
  }
}

/** Linux hides the environment of a process that is ending, so its markers cannot be read for a moment. */
function isExiting(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const PF_EXITING = 0x4;
    return /^[ZX]/.test(fields[0]!) || (Number(fields[6]) & PF_EXITING) !== 0;
  } catch (error) {
    return ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}

async function inspectOnce(
  pid: number,
  processName: string,
  startIdentity: string,
  command?: string,
): Promise<ManagedProcessInspection> {
  if (!Number.isInteger(pid) || pid <= 0) return "dead";
  const docker = /docker run|docker-compose up|docker compose up/.test(command ?? "");
  // A command can change after exec. Never mistake a live PID without a birth ID for a crash.
  const state = await processState(pid, docker ? command : undefined);
  if (state !== "alive") return state;
  if (
    command &&
    (command.includes("docker run") ||
      command.includes("docker-compose up") ||
      command.includes("docker compose up"))
  ) {
    return "alive";
  }
  if (!startIdentity) return "unknown";

  const currentIdentity = getProcessBirthId(pid, startIdentity);
  if (!currentIdentity) {
    // The process may have exited after the remembered "running" answer.
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        clearProcessRunningCache(pid);
        return "dead";
      }
    }
    return "unknown";
  }
  if (currentIdentity !== startIdentity) return "mismatch";
  if (isWindows()) return "alive";

  // A record may hold the PID of the same service in another bgrun home; its start time then matches too.
  if (!(await isAdoptedPid(processName, pid))) {
    const owner = readServiceMarkers([pid]).get(pid)?.owner;
    if (owner && owner !== serviceOwnerId()) return "mismatch";
    if (!owner) {
      const proof = await proveUnmarkedProcess(processName, pid);
      if (proof !== "own") return proof === "other" ? "mismatch" : "unknown";
    }
  }

  if (process.platform !== "linux") {
    // No /proc on macOS/BSD: a matching start time already proves identity.
    // Best effort: confirm the name marker via ps -E, never fail on it.
    try {
      const out = Bun.spawnSync(["ps", "-E", "-ww", "-o", "command=", "-p", String(pid)], { cwd: SYSTEM_FOLDER }).stdout.toString();
      if (out.includes("BGR_PROCESS_NAME=") && !out.includes(`BGR_PROCESS_NAME=${processName}`) && !(await isAdoptedPid(processName, pid))) return "mismatch";
    } catch {}
    return "alive";
  }

  try {
    const environ = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
    if (environ.includes(`BGR_PROCESS_NAME=${processName}\0`)) return "alive";
    return environ.includes("BGR_PROCESS_NAME=") && !(await isAdoptedPid(processName, pid)) ? "mismatch" : "alive";
  } catch {
    return "unknown";
  }
}

export async function isManagedProcessRunning(
  pid: number,
  processName: string,
  command?: string,
  startIdentity?: string,
): Promise<boolean> {
  if (startIdentity) {
    return (
      (await inspectManagedProcess(
        pid,
        processName,
        startIdentity,
        command,
      )) === "alive"
    );
  }
  if (!(await isProcessRunning(pid, command))) return false;
  if (isWindows()) return true;

  try {
    const environ = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
    return environ.includes(`BGR_PROCESS_NAME=${processName}\0`);
  } catch {
    return false;
  }
}

/**
 * Check if a Docker container from a command is running
 */
async function isDockerContainerRunning(command: string): Promise<boolean | null> {
  const name = command.match(/--name\s+["']?(\S+?)["']?(?:\s|$)/)?.[1];
  if (name) {
    const running = await dockerOutput(["inspect", "-f", "{{.State.Running}}", name]);
    return running === null ? null : running === "true";
  }
  // Without a name, any running container of the same image counts.
  const image = command.match(/docker\s+run\s+.*?(?:-d\s+)?(\S+)\s*$/)?.[1];
  if (!image) return null;
  const ids = await dockerOutput(["ps", "--filter", `ancestor=${image}`, "--format", "{{.ID}}"]);
  return ids === null ? null : ids.length > 0;
}

/** null when Docker gave no answer; empty when it says that there is no such container. */
async function dockerOutput(args: string[]): Promise<string | null> {
  try {
    const proc = await spawnProcess(["docker", ...args], {
      cwd: SYSTEM_FOLDER,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode === 0) return stdout.trim();
    return /no such (object|container)/i.test(stderr) ? "" : null;
  } catch {
    return null;
  }
}

export function selectTerminableDescendants(
  rootPid: number,
  parentByPid: ReadonlyMap<number, number>,
  protectedPids: ReadonlySet<number>,
): number[] {
  const children = new Map<number, number[]>();
  for (const [pid, parent] of parentByPid) {
    const list = children.get(parent) ?? [];
    list.push(pid);
    children.set(parent, list);
  }

  const selected: number[] = [];
  const visit = (parent: number) => {
    for (const child of children.get(parent) ?? []) {
      if (protectedPids.has(child)) continue;
      visit(child);
      selected.push(child);
    }
  };
  visit(rootPid);
  return selected;
}

export async function getOtherRegisteredPids(targetPid: number): Promise<Set<number>> {
  try {
    const { getAllProcesses } = await import("./db");
    return new Set(
      getAllProcesses()
        .map((proc) => proc.pid)
        .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== targetPid),
    );
  } catch {
    return new Set();
  }
}

export type WindowsProcessInfo = { parentPid: number; name: string };

async function getWindowsProcessInfo(): Promise<Map<number, WindowsProcessInfo>> {
  const output = await psExec(
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress",
    10000,
  );
  if (!output.trim()) throw new Error("Windows process tree unavailable");
  const parsed = JSON.parse(output);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return new Map(
    rows
      .map((row): [number, WindowsProcessInfo] => [
        Number(row.ProcessId),
        { parentPid: Number(row.ParentProcessId), name: String(row.Name || "").toLowerCase() },
      ])
      .filter(([pid, info]) => Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(info.parentPid) && info.parentPid >= 0),
  );
}

async function getWindowsProcessTree(): Promise<Map<number, number>> {
  return new Map([...(await getWindowsProcessInfo())].map(([pid, info]) => [pid, info.parentPid]));
}

/**
 * Attribute listeners to their original managed wrapper without changing ownership.
 * A registered descendant is a boundary: it and its descendants belong to another
 * managed process. Ignore conhost console helpers, and bound traversal for safety.
 */
export function attributeWindowsManagedPorts(
  roots: readonly number[],
  processes: ReadonlyMap<number, WindowsProcessInfo>,
  actualListeners: ReadonlyMap<number, number[]>,
  registered: ReadonlySet<number>,
): Map<number, number[]> {
  const children = new Map<number, number[]>();
  for (const [pid, info] of processes) {
    if (pid === info.parentPid) continue;
    const peers = children.get(info.parentPid) ?? [];
    peers.push(pid);
    children.set(info.parentPid, peers);
  }
  const associated = new Map<number, number[]>();
  for (const root of roots) {
    if (!Number.isSafeInteger(root) || root <= 0) continue;
    const found = new Set<number>();
    const seen = new Set<number>();
    const queue = [{ pid: root, depth: 0 }];
    while (queue.length && seen.size < 4096) {
      const { pid, depth } = queue.shift()!;
      if (seen.has(pid) || (pid !== root && registered.has(pid))) continue;
      seen.add(pid);
      if (processes.get(pid)?.name === "conhost.exe") continue;
      for (const port of actualListeners.get(pid) ?? []) found.add(port);
      if (depth >= 32) continue;
      for (const child of children.get(pid) ?? []) queue.push({ pid: child, depth: depth + 1 });
    }
    associated.set(root, [...found].sort((a, b) => a - b));
  }
  return associated;
}

/**
 * Terminate a process and its children
 */
export async function terminateProcess(
  pid: number,
  force: boolean = false,
  startIdentity?: string,
  timeoutMs?: number,
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (startIdentity) {
    const currentIdentity = getProcessBirthId(pid, startIdentity);
    if (!currentIdentity || currentIdentity !== startIdentity) {
      throw new Error(`PID ${pid} ownership changed before termination`);
    }
  }

  clearProcessRunningCache(pid);
  const protectedPids = await getOtherRegisteredPids(pid);
  if (isWindows()) {
    let descendants: number[] = [];
    try {
      descendants = selectTerminableDescendants(
        pid,
        await getWindowsProcessTree(),
        protectedPids,
      );
    } catch {
      // A failed snapshot must not fall back to /T, which could kill another
      // registered process. Killing only the requested PID is the safe fallback.
    }
    for (const childPid of descendants) {
      await processOutput(["taskkill", "/F", "/PID", String(childPid)]);
    }
    await processOutput(["taskkill", "/F", "/PID", String(pid)]);
  } else {
    // TERM first, KILL after timeoutMs; other bgrun services in the tree are left alone.
    await endProcessTree(pid, protectedPids, { force, timeoutMs });
    clearProcessRunningCache(pid);
    return;
  }

  await Bun.sleep(force ? 150 : 500);
  clearProcessRunningCache(pid);
  if (startIdentity) {
    const currentIdentity = getProcessBirthId(pid, startIdentity);
    if (!currentIdentity || currentIdentity !== startIdentity) return;
  }
  if (!(await isProcessRunning(pid))) return;
  if (await isProcessRunning(pid)) {
    throw new Error(`PID ${pid} did not exit`);
  }
}

/**
 * Check if a port is free by attempting to bind to it.
 * On Windows, also checks whether the process holding the port is actually alive
 * (zombie sockets from dead processes don't block new binds on 0.0.0.0).
 */
export async function isPortFree(port: number): Promise<boolean> {
  try {
    if (isWindows()) {
      // On Windows, check netstat for anything LISTENING on this port
      const result = await processOutput(["netstat", "-ano"]);
      for (const line of result.split("\n")) {
        // Only match exact port (avoid :35560 matching :3556)
        const match = line.match(
          new RegExp(`:(${port})\\s+.*LISTENING\\s+(\\d+)`),
        );
        if (match) {
          const pid = parseInt(match[2]);
          // If the PID behind the socket is dead, it's a zombie socket
          // A new process can still bind to the port on 0.0.0.0
          if (pid > 0 && (await isProcessRunning(pid))) {
            return false; // Real process holding the port
          }
          // else: zombie socket — consider port free
        }
      }
      return true;
    } else {
      const result = await processOutput(["ss", "-tln", "sport", "=", `:${port}`]);
      // If output has more than the header line, port is in use
      const lines = result
        .trim()
        .split("\n")
        .filter((l: string) => l.trim());
      return lines.length <= 1;
    }
  } catch {
    // If we can't check, assume it's free
    return true;
  }
}

/**
 * Get info about what's using a port.
 * Returns { inUse: boolean, pid?: number, processName?: string }
 */
export async function getPortInfo(
  port: number,
): Promise<{ inUse: boolean; pid?: number; processName?: string }> {
  try {
    if (isWindows()) {
      const result = await processOutput(["netstat", "-ano"]);
      for (const line of result.split("\n")) {
        const match = line.match(
          new RegExp(`:(${port})\\s+.*LISTENING\\s+(\\d+)`),
        );
        if (match) {
          const pid = parseInt(match[2]);
          if (pid > 0 && (await isProcessRunning(pid))) {
            // Get process name
            const nameResult = await psExec(
              `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).ProcessName`,
            );
            return {
              inUse: true,
              pid,
              processName: nameResult.trim() || "unknown",
            };
          }
        }
      }
      return { inUse: false };
    } else {
      const result = await processOutput(["ss", "-tln", "sport", "=", `:${port}`]);
      const lines = result
        .trim()
        .split("\n")
        .filter((l: string) => l.trim());
      if (lines.length > 1) {
        return { inUse: true };
      }
      return { inUse: false };
    }
  } catch {
    return { inUse: false };
  }
}

/**
 * Wait for a port to become free, polling with timeout.
 * Returns true if port is free, false if timeout reached.
 */
export async function waitForPortFree(
  port: number,
  timeoutMs: number = 5000,
): Promise<boolean> {
  const startTime = Date.now();
  const pollInterval = 300;

  while (Date.now() - startTime < timeoutMs) {
    if (await isPortFree(port)) {
      return true;
    }
    await Bun.sleep(pollInterval);
  }
  return false;
}

/**
 * Kill processes using a specific port.
 * Force-kills all processes bound to the port and verifies they're gone.
 * On Windows, filters out zombie PIDs (sockets orphaned by dead processes)
 * since taskkill can't kill those — they require a reboot or TCP stack reset.
 */
export async function killProcessOnPort(port: number): Promise<void> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;

  try {
    const pids = new Set<number>();

    if (isWindows()) {
      // Only kill PIDs that are LISTENING on the exact local port.
      // Never match ESTABLISHED/remote connections: doing so can kill reverse
      // proxies such as Caddy that merely connect to the managed app port.
      const result = await processOutput(["netstat", "-ano"]);
      for (const line of result.split("\n")) {
        const match = line.match(
          /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/,
        );
        if (!match || Number(match[1]) !== port) continue;
        const pid = Number(match[2]);
        if (Number.isInteger(pid) && pid > 0) pids.add(pid);
      }
    } else {
      // Listener-only. `lsof -ti :PORT` also returns client connections and can
      // therefore select Caddy/nginx/other unrelated processes.
      const result = await processOutput(["lsof", "-nP", `-tiTCP:${port}`, "-sTCP:LISTEN"]);
      for (const line of result.trim().split(/\r?\n/)) {
        const pid = Number(line.trim());
        if (Number.isInteger(pid) && pid > 0) pids.add(pid);
      }
    }

    for (const pid of pids) {
      if (!(await isProcessRunning(pid))) continue;
      if (isWindows()) {
        await processOutput(["taskkill", "/F", "/T", "/PID", String(pid)]);
      } else {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  } catch {
    // Best-effort helper. Callers must not treat port ownership as proof that a
    // process belongs to bgrun.
  }
}

/**
 * Ensure a directory exists, creating it if necessary
 */
export function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

/**
 * Get the shell command array for spawning a process
 * On Windows uses cmd.exe, on Unix uses sh
 */
export function getShellCommand(command: string): string[] {
  if (isWindows()) {
    return [process.env.ComSpec || "cmd.exe", "/c", command];
  } else {
    return ["sh", "-c", command];
  }
}
/**
 * Find the actual child process PID spawned by a shell wrapper.
 * Traverses the process tree to find the deepest (leaf) child.
 * On Windows, bgr spawn creates: cmd.exe → bun.exe (typically 1-2 levels)
 *
 * Uses PowerShell with -NoProfile and a hard timeout to prevent hangs.
 */
export async function findChildPid(parentPid: number): Promise<number> {
  try {
    if (!isWindows()) {
      const table = readProcessTable();
      let current = parentPid;
      for (let depth = 0; depth < 32; depth++) {
        const child = [...table.values()].find((row) => row.ppid === current);
        if (!child) break;
        current = child.pid;
      }
      return current;
    }

    // Prefer the process that listens on a port, then the deepest one.
    const processes = await getWindowsProcessInfo();
    const protectedPids = await getOtherRegisteredPids(parentPid);
    const listeners = (await getListeningPortSnapshot()).portsByPid;
    const children = new Map<number, number[]>();
    for (const [pid, info] of processes) {
      const rows = children.get(info.parentPid) ?? [];
      rows.push(pid);
      children.set(info.parentPid, rows);
    }
    const seen = new Set<number>();
    const queue = [{ pid: parentPid, depth: 0 }];
    let best = { pid: parentPid, depth: 0, listening: false };
    while (queue.length && seen.size < 4096) {
      const { pid, depth } = queue.shift()!;
      if (seen.has(pid) || (pid !== parentPid && protectedPids.has(pid))) continue;
      seen.add(pid);
      if (processes.get(pid)?.name === "conhost.exe") continue;
      const listening = (listeners.get(pid)?.length ?? 0) > 0;
      if ((listening && !best.listening) || (listening === best.listening && depth > best.depth))
        best = { pid, depth, listening };
      if (depth >= 32) continue;
      for (const child of children.get(pid) ?? []) queue.push({ pid: child, depth: depth + 1 });
    }
    return best.pid;
  } catch {
    return parentPid;
  }
}

/** macOS has no /proc: use ps for the marker and lsof for the working folder. */
async function findMarkedGroupLeader(
  processName: string,
  command?: string,
  workdir?: string,
): Promise<number | null> {
  try {
    // bgrun starts every service as the leader of its own process group.
    const leaders = [...readProcessTable().values()]
      .filter((row) => row.pid === row.pgid && !row.zombie && row.pid !== process.pid)
      .map((row) => row.pid);
    const found: number[] = [];
    for (const [pid, marker] of readServiceMarkers(leaders)) {
      if (marker.name !== processName || marker.owner !== serviceOwnerId()) continue;
      if (command && !(await isProcessRunning(pid, command))) continue;
      if (workdir) {
        const out = Bun.spawnSync(["lsof", "-a", "-p", String(pid), "-d", "cwd", "-Fn"], { cwd: SYSTEM_FOLDER }).stdout.toString();
        if (!out.split("\n").includes(`n${workdir}`)) continue;
      }
      found.push(pid);
    }
    return found.length === 1 ? found[0]! : null;
  } catch {
    return null;
  }
}

/**
 * Find a live service of this bgrun home that is not registered, by its exact name
 * and home markers, command and working folder. Unix only.
 */
export async function findManagedProcessPid(
  processName: string,
  command?: string,
  workdir?: string,
): Promise<number | null> {
  if (!processName || isWindows()) return null;
  let cwd = workdir;
  try {
    // The system reports the real folder, also when the service was started through a symlink.
    if (workdir) cwd = fs.realpathSync(workdir);
  } catch {}
  if (process.platform !== "linux") return findMarkedGroupLeader(processName, command, cwd);

  try {
    const marker = `BGR_PROCESS_NAME=${processName}\0`;
    const candidates: number[] = [];
    const entries = fs
      .readdirSync("/proc", { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name));

    for (const entry of entries) {
      const pid = Number(entry.name);
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;

      try {
        const environ = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
        if (!environ.includes(marker)) continue;
        // bgrun starts every service as the leader of its own group. A forked child looks the same otherwise.
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        if (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]) !== pid) continue;
        if (readServiceMarkers([pid]).get(pid)?.owner !== serviceOwnerId()) continue;
        if (cwd && fs.readlinkSync(`/proc/${pid}/cwd`) !== cwd)
          continue;
        if (command && !(await isProcessRunning(pid, command))) continue;
        candidates.push(pid);
      } catch {
        // Process exited or is not inspectable.
      }
    }

    return candidates.length === 1 ? candidates[0] : null;
  } catch {
    return null;
  }
}

/**
 * Reconcile stale PIDs: when a stored PID is dead, search for a live process
 * matching the same command line and update the DB with the correct PID.
 *
 * This handles the case where cmd.exe wrapper PIDs die after spawning the
 * actual bun.exe child process, or after a system reboot where PIDs change.
 *
 * Returns a map of process name → reconciled PID for all matched processes.
 */
export async function reconcileProcessPids(
  processes: Array<{
    name: string;
    pid: number;
    command: string;
    workdir: string;
  }>,
  deadPids: Set<number>,
): Promise<Map<string, number>> {
  const result = new Map<string, number>();

  // Never globally score "similar" commands. Reconcile only when the exact
  // bgrun process-name marker proves identity. On Windows this intentionally
  // returns no matches; a stale row is safer than a guessed PID.
  for (const proc of processes) {
    if (proc.pid <= 0 || !deadPids.has(proc.pid)) continue;
    const pid = await findManagedProcessPid(
      proc.name,
      proc.command,
      proc.workdir,
    );
    if (pid) result.set(proc.name, pid);
  }

  return result;
}

/**
 * Wait for a port to become active and return the PID listening on it.
 * More reliable than findChildPid since it waits for the actual server
 * to bind the port rather than racing the process tree traversal.
 */
export async function findPidByPort(
  port: number,
  maxWaitMs = 8000,
): Promise<number | null> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const start = Date.now();
  const pollMs = 250;

  while (Date.now() - start < maxWaitMs) {
    try {
      if (isWindows()) {
        const result = await processOutput(["netstat", "-ano"]);
        for (const line of result.split("\n")) {
          const match = line.match(
            /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/,
          );
          if (!match || Number(match[1]) !== port) continue;
          const pid = Number(match[2]);
          if (Number.isInteger(pid) && pid > 0) return pid;
        }
      } else {
        const result = await processOutput(["lsof", "-nP", `-tiTCP:${port}`, "-sTCP:LISTEN"]);
        const pid = Number(result.trim().split(/\r?\n/)[0]);
        if (Number.isInteger(pid) && pid > 0) return pid;
      }
    } catch {
      /* retry */
    }

    await Bun.sleep(pollMs);
  }

  return null;
}

export async function readFileTail(
  filePath: string,
  lines?: number,
): Promise<string> {
  try {
    const content = await Bun.file(filePath).text();
    if (!lines) return content;
    // The line break that ends the file is not a line of its own.
    return content.replace(/\r?\n$/, "").split(/\r?\n/).slice(-lines).join("\n");
  } catch (error) {
    throw new Error(`Error reading file: ${error}`);
  }
}

/**
 * Copy a file from source to destination
 */
export function copyFile(src: string, dest: string): void {
  fs.copyFileSync(src, dest);
}

/**
 * Get memory usage of a process in bytes
 */
export async function getProcessMemory(pid: number): Promise<number> {
  const map = await getProcessBatchResources([pid]);
  return map.get(pid)?.memory || 0;
}

/**
 * Get memory and CPU usage for a batch of PIDs.
 * Returns a Map of PID -> { memory: bytes, cpu: number }.
 * On Windows, CPU is cumulative time in seconds.
 * On Unix, CPU is instantaneous percentage.
 *
 * Optimization: Fetches ALL processes in one go and filters in-memory
 * to avoid spawning N subprocesses.
 */
export async function getProcessBatchResources(
  pids: number[],
): Promise<Map<number, { memory: number; cpu: number }>> {
  if (pids.length === 0) return new Map();

  const resourceMap = new Map<number, { memory: number; cpu: number }>();
  const pidSet = new Set(pids);

  try {
    if (isWindows()) {
      const output = await psExec(
        `Get-Process -Id ${pids.join(",")} -ErrorAction SilentlyContinue | Select-Object Id, WorkingSet64 | ForEach-Object { Write-Output "$($_.Id)|$($_.WorkingSet64)" }`,
      );
      for (const line of output.split("\n")) {
        const sepIdx = line.indexOf("|");
        if (sepIdx === -1) continue;
        const pid = parseInt(line.substring(0, sepIdx).trim());
        const memory = parseInt(line.substring(sepIdx + 1).trim()) || 0;
        if (!isNaN(pid) && pidSet.has(pid)) {
          resourceMap.set(pid, { memory, cpu: 0 });
        }
      }
    } else {
      const result = await processOutput(["ps", "-eo", "pid,pcpu,rss"]);
      const lines = result.trim().split("\n");

      for (let i = 1; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        const [pidStr, cpuStr, rssStr] = line.split(/\s+/);
        const pid = parseInt(pidStr);
        const cpu = parseFloat(cpuStr) || 0;
        const rss = parseInt(rssStr) || 0;

        if (pidSet.has(pid)) {
          resourceMap.set(pid, { memory: rss * 1024, cpu });
        }
      }
    }
  } catch {}

  return resourceMap;
}

export type SystemProcessResource = {
  pid: number;
  cpu: number;
  memory: number;
  executable: string;
  command: string;
};

/**
 * Snapshot all system processes in one OS query.
 *
 * On Unix, cpu is instantaneous percent and memory is RSS bytes. On Windows
 * the lightweight Get-Process fallback exposes cumulative CPU seconds; callers
 * should treat that as diagnostic rather than a precise instantaneous percent.
 */
export async function getSystemProcessResources(): Promise<
  SystemProcessResource[]
> {
  try {
    if (isWindows()) {
      const output = await psExec(
        `Get-Process -ErrorAction SilentlyContinue | ForEach-Object { Write-Output "$($_.Id)|$([double]$_.CPU)|$($_.WorkingSet64)|$($_.ProcessName)|$($_.Path)" }`,
        5000,
      );
      const rows: SystemProcessResource[] = [];
      for (const line of output.split("\n")) {
        const parts = line.split("|");
        if (parts.length < 4) continue;
        const pid = parseInt(parts[0]?.trim() || "", 10);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        rows.push({
          pid,
          cpu: Number(parts[1]) || 0,
          memory: Number(parts[2]) || 0,
          executable: parts[3]?.trim() || "",
          command: parts.slice(4).join("|").trim() || parts[3]?.trim() || "",
        });
      }
      return rows;
    }

    const output = await processOutput(["ps", "-eo", "pid=,pcpu=,rss=,comm=,args="]);
    const rows: SystemProcessResource[] = [];
    for (const line of output.split("\n")) {
      const match = line.match(/^\s*(\d+)\s+([0-9.]+)\s+(\d+)\s+(\S+)\s*(.*)$/);
      if (!match) continue;
      const pid = parseInt(match[1], 10);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      rows.push({
        pid,
        cpu: parseFloat(match[2]) || 0,
        memory: (parseInt(match[3], 10) || 0) * 1024,
        executable: match[4] || "",
        command: match[5]?.trim() || match[4] || "",
      });
    }
    return rows;
  } catch {
    return [];
  }
}

function addListeningPort(
  map: Map<number, Set<number>>,
  pid: number,
  port: number,
  filter: Set<number> | null,
) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(port) || port <= 0 || port > 65535) return;
  if (filter && !filter.has(pid)) return;
  const ports = map.get(pid) || new Set<number>();
  ports.add(port);
  map.set(pid, ports);
}

const sortPorts = (ports: Map<number, Set<number>>): Map<number, number[]> =>
  new Map([...ports].map(([pid, items]) => [pid, [...items].sort((a, b) => a - b)]));

export type ListenerScan = {
  /** 'partial' means some listener ownership was hidden by the OS. */
  status: "ok" | "partial" | "unavailable";
  portsByPid: Map<number, number[]>;
  error?: string;
};
export type PortCommandResult = { exitCode: number; stdout: string };

/** Parse the local address, never the peer address; match exact pid= tokens. */
export function parseSsListeners(output: string, pids?: readonly number[]): ListenerScan {
  const filter = pids ? new Set(pids) : null;
  const ports = new Map<number, Set<number>>();
  let hiddenOwners = false;
  for (const line of output.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols[0] !== "LISTEN" || cols.length < 4) continue;
    const match = /:(\d+)$/.exec(cols[3]);
    if (!match) continue;
    const port = Number(match[1]);
    const owners = [...line.matchAll(/(?:^|[,\s(])pid=(\d+)(?=[,\s)]|$)/g)];
    if (!owners.length) hiddenOwners = true;
    for (const owner of owners) addListeningPort(ports, Number(owner[1]), port, filter);
  }
  return { status: hiddenOwners ? "partial" : "ok", portsByPid: sortPorts(ports) };
}

export function parseLsofListeners(output: string, pids?: readonly number[]): Map<number, number[]> {
  const filter = pids ? new Set(pids) : null;
  const ports = new Map<number, Set<number>>();
  for (const line of output.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 9 || !/^\d+$/.test(cols[1] ?? "") || !cols.includes("TCP") || !/\(LISTEN\)\s*$/.test(line)) continue;
    const match = /:(\d+)\s+\(LISTEN\)\s*$/.exec(line);
    if (match) addListeningPort(ports, Number(cols[1]), Number(match[1]), filter);
  }
  return sortPorts(ports);
}

/** Injectable command boundary for exit-status and fallback regression coverage. */
export async function discoverUnixListeners(
  ss: () => Promise<PortCommandResult>,
  lsof: (pids?: readonly number[]) => Promise<PortCommandResult>,
  pids?: readonly number[],
): Promise<ListenerScan> {
  let ssError = "ss unavailable";
  try {
    const result = await ss();
    if (result.exitCode === 0) return parseSsListeners(result.stdout, pids);
    ssError = `ss exit ${result.exitCode}`;
  } catch (error) {
    ssError = `ss: ${String(error)}`;
  }
  try {
    const result = await lsof(pids);
    if (result.exitCode === 0) return { status: "ok", portsByPid: parseLsofListeners(result.stdout, pids) };
    // lsof also fails when one of the requested processes has just ended. What it printed is still true.
    const portsByPid = parseLsofListeners(result.stdout, pids);
    if (portsByPid.size) return { status: "partial", portsByPid, error: `lsof exit ${result.exitCode}` };
    return { status: "unavailable", portsByPid: new Map(), error: `${ssError}; lsof exit ${result.exitCode}` };
  } catch (error) {
    return { status: "unavailable", portsByPid: new Map(), error: `${ssError}; lsof: ${String(error)}` };
  }
}

async function runPortCommand(argv: string[]): Promise<PortCommandResult> {
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { stdout, exitCode };
}

export function parseNetstatListeners(output: string, pids?: readonly number[]): Map<number, number[]> {
  const filter = pids ? new Set(pids) : null;
  const ports = new Map<number, Set<number>>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (match) addListeningPort(ports, Number(match[2]), Number(match[1]), filter);
  }
  return sortPorts(ports);
}

/** System-wide, single-query listener snapshot; unavailable is not known absence. */
export async function getListeningPortSnapshot(pids?: number[]): Promise<ListenerScan> {
  if (pids && !pids.some((pid) => Number.isSafeInteger(pid) && pid > 0))
    return { status: "ok", portsByPid: new Map() };
  if (isWindows()) {
    try {
      const result = await runPortCommand(["netstat", "-ano"]);
      return result.exitCode === 0
        ? { status: "ok", portsByPid: parseNetstatListeners(result.stdout, pids) }
        : { status: "unavailable", portsByPid: new Map(), error: `netstat exit ${result.exitCode}` };
    } catch (error) {
      return { status: "unavailable", portsByPid: new Map(), error: String(error) };
    }
  }
  return discoverUnixListeners(
    () => runPortCommand(["ss", "-ltnpH"]),
    (requested) =>
      runPortCommand(
        requested?.length
          ? ["lsof", "-nP", "-a", "-p", requested.join(","), "-iTCP", "-sTCP:LISTEN"]
          : ["lsof", "-nP", "-iTCP", "-sTCP:LISTEN"],
      ),
    pids,
  );
}

/** Compatibility helper. For availability, use getListeningPortSnapshot instead. */
export async function getListeningPortsByPid(pids?: number[]): Promise<Map<number, number[]>> {
  return (await getListeningPortSnapshot(pids)).portsByPid;
}

/** Parse Unix lsof LISTEN output and return only true listening TCP ports. */
export function parseUnixListeningPorts(output: string): number[] {
  const ports = new Set<number>();
  for (const line of output.split(/\r?\n/)) {
    const match = /:(\d+)\s+\(LISTEN\)\s*$/.exec(line);
    if (match && Number(match[1]) > 0 && Number(match[1]) <= 65535) ports.add(Number(match[1]));
  }
  return [...ports].sort((a, b) => a - b);
}

export async function getProcessPorts(pid: number): Promise<number[]> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return [];
  return (await getListeningPortSnapshot([pid])).portsByPid.get(pid) ?? [];
}

/** Associate listener ownership to managed wrapper PIDs, never replace those PIDs. */
/** Each service with the processes it started, leaving out other bgrun services. */
export async function getManagedTrees(roots: readonly number[]): Promise<Map<number, number[]>> {
  const alone = () => new Map(roots.map((root) => [root, [root]]));
  if (isWindows() || !roots.length) return alone();
  try {
    const table = readProcessTable();
    const registered = new Set([...roots, ...(await getOtherRegisteredPids(0))]);
    return new Map(roots.map((root) => [root, [root, ...descendantsOf(table, root, registered)]]));
  } catch {
    return alone();
  }
}

export async function getManagedListenerSnapshot(roots: number[]): Promise<ListenerScan> {
  if (!isWindows()) {
    // A service such as `bun run start` listens in a child process.
    const trees = await getManagedTrees(roots);
    const scan = await getListeningPortSnapshot([...trees.values()].flat());
    const portsByPid = new Map<number, number[]>();
    for (const [root, pids] of trees) {
      const ports = [...new Set(pids.flatMap((pid) => scan.portsByPid.get(pid) ?? []))];
      if (ports.length) portsByPid.set(root, ports.sort((a, b) => a - b));
    }
    return { ...scan, portsByPid };
  }
  const scan = await getListeningPortSnapshot();
  if (scan.status === "unavailable") return scan;
  try {
    const [processes, registered] = await Promise.all([
      getWindowsProcessInfo(),
      import("./db").then(
        ({ getAllProcesses }) =>
          new Set(getAllProcesses().map((p) => p.pid).filter((pid) => Number.isSafeInteger(pid) && pid > 0)),
      ),
    ]);
    return { ...scan, portsByPid: attributeWindowsManagedPorts(roots, processes, scan.portsByPid, registered) };
  } catch (error) {
    return { ...scan, status: "unavailable", error: `Windows process tree: ${String(error)}` };
  }
}

export async function resolvePidWithPorts(pid: number): Promise<{ pid: number; ports: number[] }> {
  const scan = await getManagedListenerSnapshot([pid]);
  return { pid, ports: scan.portsByPid.get(pid) ?? [] };
}
