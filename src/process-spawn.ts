import { closeSync, openSync } from "fs";

export interface ProcessSpawnOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: "ignore" | "inherit";
  stdout?: "ignore" | "inherit" | "pipe" | number;
  stderr?: "ignore" | "inherit" | "pipe" | number;
  stdoutPath?: string;
  stderrPath?: string;
  detached?: boolean;
  windowsHide?: boolean;
}
export interface SpawnedProcess {
  pid: number;
  stdout: ReadableStream<Uint8Array> | null;
  stderr: ReadableStream<Uint8Array> | null;
  exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
  unref(): void;
}

/** Managed Windows launches need Bun >= 1.4.2; other platforms are unrestricted. */
export function assertSupportedManagedRuntime(
  platform: NodeJS.Platform = process.platform,
  version: string = Bun.version,
): void {
  if (platform !== "win32") return;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\D|$)/.exec(version);
  if (
    !match ||
    Number(match[1]) < 1 ||
    (Number(match[1]) === 1 &&
      (Number(match[2]) < 4 || (Number(match[2]) === 4 && Number(match[3]) < 2)))
  ) {
    throw new Error(
      `bgrun managed Windows launches require Bun >=1.4.2 (current: ${version}). ` +
        "Upgrade Bun before starting or restarting a managed process; no process was launched.",
    );
  }
}

export async function spawnProcess(
  argv: string[],
  options: ProcessSpawnOptions = {},
): Promise<SpawnedProcess> {
  if (options.detached) assertSupportedManagedRuntime();
  if (!argv.length || argv.some((arg) => arg.includes("\0")))
    throw new Error("Process arguments must be nonempty and contain no NUL");
  if (options.cwd?.includes("\0")) throw new Error("Process cwd contains NUL");
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (!key || key.includes("=") || key.includes("\0") || value?.includes("\0"))
      throw new Error("Invalid process environment entry");
  }
  if (process.platform === "win32")
    return (await import("./windows-spawn")).spawnWindowsProcess(argv, options);

  const ownedFds: number[] = [];
  try {
    const output = (kind: "stdout" | "stderr") => {
      const value = options[kind];
      const path = options[`${kind}Path`];
      if (value !== undefined) return value;
      if (path) {
        const fd = openSync(path, "a", 0o600);
        ownedFds.push(fd);
        return fd;
      }
      return "pipe" as const;
    };
    return Bun.spawn(argv, {
      cwd: options.cwd,
      env: options.env,
      stdin: options.stdin ?? "ignore",
      stdout: output("stdout"),
      stderr: output("stderr"),
      detached: options.detached,
      windowsHide: options.windowsHide,
    }) as SpawnedProcess;
  } finally {
    for (const fd of ownedFds) closeSync(fd);
  }
}
