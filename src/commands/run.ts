import { assertSupportedManagedRuntime, spawnProcess } from "../process-spawn";
import { parseManagedCommand, validateManagedArgv } from "../managed-command";
import { joinCommandArgs } from "../cli-helpers";
import type { CommandOptions } from "../types";
import {
  addHistoryEntry,
  getProcess,
  replaceProcess,
  retryDatabaseOperation,
  updateProcessOwnership,
} from "../db";
import {
  findManagedProcessPid,
  getOtherRegisteredPids,
  inspectManagedProcess,
  legacyBirthId,
  isManagedProcessRunning,
  isProcessRunning,
  terminateProcess,
  getShellCommand,
} from "../platform";
import { getProcessBirthId } from "../process-identity";
import { announce } from "../logger";
import {
  validateDirectory,
  buildManagedProcessEnv,
  acquireProcessOperationLock,
  isInternalProcessName,
  parseEnvString,
  stringifyEnvString,
} from "../utils";
import { parseConfigFile } from "../config";
import { existsSync, mkdirSync, openSync, closeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { syncProcessWatcher } from "../watcher";
import { getBgrHome, getDatabasePath, canonicalPath } from "../paths";
import { readLogTail } from "../log-io";
import { noteLogGrowth } from "../log-times";
import { resolveInternalBgrunCommand } from "../internal-command";
import {
  acquireCheckoutOperationLock,
  waitForProcessOperationLock,
} from "../operation-locks";
import { ProcessMonitoringSetupError } from "../lifecycle-state";
import { cleanupOwnedChild, type OwnedChild } from "../spawn-cleanup";
import {
  readEnvironmentSources,
  resolveProcessEnvironment,
  updateEnvironmentSources,
} from "../process-environment";
import { readPrivateEnvFile } from "../env-file";
import { serviceOwnerId } from "../service-owner";
import { endGroup, endLeftovers } from "../process-tree";
import { createServiceGroup, newRunId } from "../service-group";
import { assertLaunchable, runAfterStart, serviceArgv } from "../launch";
import { controlSocket } from "../control";
import {
  applySettings,
  cleanEnvironment,
  pickSettings,
  stopTimeoutOf,
} from "../service-settings";

export { resolveInternalBgrunCommand } from "../internal-command";

export function validateName(name: string | undefined): asserts name is string {
  const maxBytes = name && isInternalProcessName(name) ? 240 : 160;
  if (
    !name?.trim() ||
    name !== name.trim() ||
    /[\\/<>:"|?*\x00-\x1f\x7f]/.test(name) ||
    name.endsWith(".") ||
    Buffer.byteLength(name) > maxBytes
  ) {
    throw new Error(
      "Process name must be nonempty, at most 160 bytes (240 for internal names), and contain no path separators, control characters, or characters invalid in Windows filenames",
    );
  }
}

function startupGrace(): number {
  const raw = Number(process.env.BGR_STARTUP_HEALTH_GRACE_MS ?? 1500);
  return Number.isFinite(raw) && raw >= 0 && raw <= 60000 ? raw : 1500;
}

async function waitForStartupHealth(
  pid: number,
  name: string,
  birth: string,
  command: string,
): Promise<boolean> {
  const deadline = Date.now() + startupGrace();
  do {
    const alive = birth
      ? (await inspectManagedProcess(pid, name, birth, command)) === "alive"
      : await isProcessRunning(pid, command);
    if (!alive) return false;
    if (Date.now() >= deadline) return true;
    await Bun.sleep(Math.min(100, deadline - Date.now()));
  } while (true);
}

function startupFailure(name: string, stdout: string, stderr: string, exitCode?: number | null): Error {
  const tail = (path: string) => {
    try {
      return readLogTail(path, 20, 64 * 1024).trim();
    } catch {
      return "";
    }
  };
  return new Error(
    `Process "${name}" failed to stay running after launch${exitCode === undefined || exitCode === null ? "" : ` (exit code ${exitCode})`}.\nstdout: ${stdout}\nstderr: ${stderr}\n${tail(stderr)}\n${tail(stdout)}`,
  );
}

async function runGit(directory: string, args: string[]): Promise<string> {
  const proc = await spawnProcess(["git", ...args], {
    cwd: directory,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdoutText, stderrText] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(stderrText.trim() || `git ${args.join(" ")} failed`);
  }
  return stdoutText.trim();
}

async function updateGitCheckout(directory: string): Promise<boolean> {
  if (!existsSync(join(directory, ".git"))) {
    throw new Error(`Cannot --fetch: '${directory}' is not a Git repository.`);
  }
  await runGit(directory, ["fetch", "origin"]);
  const localHash = await runGit(directory, ["rev-parse", "HEAD"]);
  const branch = await runGit(directory, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const remoteHash = await runGit(directory, ["rev-parse", `origin/${branch}`]);
  if (localHash === remoteHash) return false;
  await runGit(directory, ["pull", "--ff-only", "origin", branch]);
  return true;
}

/** Saved with the settings, so later restarts keep the link or its absence. */
function setParent(
  env: Record<string, string>,
  sources: ReturnType<typeof readEnvironmentSources>,
  parent: string | null,
): void {
  for (const layer of [env, sources.defaults, sources.legacy, sources.overrides]) {
    delete layer.BGR_PARENT_NAME;
    delete layer.BGRUN_PARENT_NAME;
  }
  if (!parent) return;
  env.BGR_PARENT_NAME = parent;
  sources.defaults.BGR_PARENT_NAME = parent;
  sources.removed = sources.removed.filter((key) => key !== 'BGR_PARENT_NAME');
}

/** Check the options, fill gaps from the saved record, and return what is saved and started. */
export async function prepareService(
  name: string,
  options: CommandOptions,
  existing: ReturnType<typeof getProcess>,
) {
  const directory = resolve(
    options.directory || existing?.workdir || process.cwd(),
  );
  validateDirectory(directory);

  const rawArgv: unknown =
    options.argv ??
    (options.command === undefined && existing?.argv
      ? JSON.parse(existing.argv)
      : undefined);
  if (
    rawArgv !== undefined &&
    (!Array.isArray(rawArgv) || rawArgv.some((arg) => typeof arg !== "string"))
  )
    throw new Error("argv must be a string array");
  const label =
    options.command ??
    existing?.command ??
    (rawArgv ? joinCommandArgs(rawArgv as string[]) : "");
  const command =
    rawArgv !== undefined ? label : resolveInternalBgrunCommand(label);
  if (!command.trim() || command.includes("\0"))
    throw new Error("A nonempty command is required");
  const spawnArgs =
    rawArgv !== undefined
      ? validateManagedArgv(rawArgv as string[])
      : parseManagedCommand(command);

  const configPath =
    options.configPath ?? existing?.configPath ?? ".config.toml";
  const defaults: Record<string, string> = {};
  if (!existing && !isInternalProcessName(name)) {
    if (Bun.env.BGR_DEPENDS_ON) {
      defaults.BGR_DEPENDS_ON = Bun.env.BGR_DEPENDS_ON;
    }
    if (Bun.env.BGR_GROUP) defaults.BGR_GROUP = Bun.env.BGR_GROUP;
    const parent = options.parent?.trim() || Bun.env.BGR_PROCESS_NAME;
    if (parent && parent !== name && !isInternalProcessName(parent))
      defaults.BGR_PARENT_NAME = parent;
  }

  let configEnv: Record<string, string> = {};
  if (configPath) {
    const fullPath = resolve(directory, configPath);
    if (existsSync(fullPath)) {
      configEnv = await parseConfigFile(fullPath);
    } else if (options.configPath) {
      throw new Error(`Config file '${fullPath}' not found`);
    }
  }

  // A new env replaces the old one, but not bgrun's own settings of the service.
  const kept = existing && options.env ? readEnvironmentSources(existing) : null;
  let { env, sources } = resolveProcessEnvironment(
    existing,
    configEnv,
    kept
      ? { ...pickSettings({ ...kept.legacy, ...kept.overrides }), ...options.env }
      : options.env,
    defaults,
  );
  if (options.settings && Object.keys(options.settings).length) {
    const next = applySettings(env, options.settings);
    sources = JSON.parse(
      updateEnvironmentSources(
        { env: stringifyEnvString(env), env_sources: JSON.stringify(sources) },
        next,
      ),
    );
    env = next;
  }
  const privateEnv = env.BGR_ENV_FILE
    ? readPrivateEnvFile(resolve(directory, env.BGR_ENV_FILE))
    : {};
  if (options.detached || options.parent === null) {
    setParent(env, sources, null);
  } else if (options.parent !== undefined) {
    const parent = options.parent.trim();
    if (!parent || parent === name || isInternalProcessName(parent)) {
      throw new Error("Parent must name a different, non-internal process");
    }
    setParent(env, sources, parent);
  }
  env.BGR_PROCESS_NAME = name;
  const storedEnv = stringifyEnvString(env);

  const stdoutPath = resolve(
    options.stdout ||
      (options.logsDir
        ? join(options.logsDir, `${name}-out.txt`)
        : existing?.stdout_path || join(getBgrHome(), `${name}-out.txt`)),
  );
  const stderrPath = resolve(
    options.stderr ||
      (options.logsDir
        ? join(options.logsDir, `${name}-err.txt`)
        : existing?.stderr_path || join(getBgrHome(), `${name}-err.txt`)),
  );
  mkdirSync(dirname(stdoutPath), { recursive: true });
  mkdirSync(dirname(stderrPath), { recursive: true });

  const definition = {
    name,
    pid: 0,
    command,
    workdir: directory,
    env: storedEnv,
    env_sources: JSON.stringify(sources),
    configPath,
    stdout_path: stdoutPath,
    stderr_path: stderrPath,
    start_identity: "",
    argv: JSON.stringify(spawnArgs),
  };
  return { directory, command, spawnArgs, env, sources, privateEnv, storedEnv, stdoutPath, stderrPath, definition };
}

export type RunProcessResult = {
  process: NonNullable<ReturnType<typeof getProcess>>;
  restarted: boolean;
};

export async function runProcess(
  options: CommandOptions,
): Promise<RunProcessResult> {
  const name = options.name;
  validateName(name);
  assertSupportedManagedRuntime();

  if (
    options.dbPath &&
    canonicalPath(resolve(getBgrHome(), options.dbPath)) !==
      canonicalPath(getDatabasePath())
  ) {
    throw new Error(
      "Set BGRUN_DB before importing the API; a running API instance cannot switch databases",
    );
  }

  const release =
    options.expectedPid === undefined
      ? await waitForProcessOperationLock(name)
      : acquireProcessOperationLock(name);
  try {
    let existing = getProcess(name);
    if (options.expectedPid !== undefined && existing?.pid !== options.expectedPid) {
      if (!existing) throw new Error(`No process found named '${name}'`);
      return { process: existing, restarted: false };
    }
    const { directory, command, spawnArgs, env, sources, privateEnv, storedEnv, stdoutPath, stderrPath, definition } =
      await prepareService(name, options, existing);
    const configFile = definition.configPath && resolve(directory, definition.configPath);
    assertLaunchable(env, {
      saved: parseEnvString(existing?.env),
      opens: [
        stdoutPath,
        stderrPath,
        ...(env.BGR_ENV_FILE ? [resolve(directory, env.BGR_ENV_FILE)] : []),
        ...(configFile && existsSync(configFile) ? [configFile] : []),
      ],
    });

    // Never let a guard turn a live legacy PID into an automatic restart.
    if (existing && !existing.start_identity && options.force && options.expectedPid === undefined) {
      const birth = await legacyBirthId(existing);
      if (birth) existing = { ...existing, start_identity: birth };
    }
    let observed = existing
      ? await inspectManagedProcess(
          existing.pid,
          name,
          existing.start_identity,
          existing.command,
        )
      : "dead";

    if (existing && (observed === "dead" || observed === "mismatch")) {
      const recoveredPid = await findManagedProcessPid(
        existing.name,
        existing.command,
        existing.workdir,
      );
      if (recoveredPid && recoveredPid !== existing.pid) {
        const recoveredBirth = getProcessBirthId(recoveredPid);
        await retryDatabaseOperation(() =>
          updateProcessOwnership(name, recoveredPid, recoveredBirth),
        );
        existing = getProcess(name);
        observed = existing
          ? await inspectManagedProcess(
              existing.pid,
              name,
              existing.start_identity,
              existing.command,
            )
          : "dead";
      }
    }

    const owned = observed === "alive";

    if (owned && !options.force) {
      throw new Error(
        `Process '${name}' is currently running. Use --force to restart.`,
      );
    }
    if (existing && observed === "unknown") {
      throw new Error(
        `Cannot prove ownership of stored PID ${existing.pid} for '${name}'. Refusing to stop it or start a duplicate.`,
      );
    }

    const { getDependencyStartPlan } = await import("../deps");
    const dependencies = getDependencyStartPlan(name, storedEnv);
    for (const dependency of dependencies) {
      const proc = getProcess(dependency);
      if (!proc) {
        throw new Error(`Dependency '${dependency}' is no longer registered`);
      }
      if (
        !(await isManagedProcessRunning(
          proc.pid,
          proc.name,
          proc.command,
          proc.start_identity,
        ))
      ) {
        await runProcess({ name: dependency });
      }
    }

    if (options.fetch) {
      const releaseCheckout = acquireCheckoutOperationLock(directory);
      try {
        await updateGitCheckout(directory);
      } finally {
        releaseCheckout();
      }
    }

    const outFd = openSync(stdoutPath, "a", 0o600);
    let errFd: number | undefined;
    let spawnedPid = 0;
    let birth = "";
    let registered = false;
    let child: OwnedChild | undefined;
    let group: string | null = null;
    let childEnv: Record<string, string | undefined> = {};
    const runId = newRunId();

    try {
      errFd = openSync(stderrPath, "a", 0o600);
      for (const path of new Set([stdoutPath, stderrPath])) noteLogGrowth(path, true);

      if (owned) {
        const currentState = await inspectManagedProcess(
          existing!.pid,
          name,
          existing!.start_identity,
          existing!.command,
        );
        if (currentState === "unknown") {
          throw new Error(
            `Ownership of PID ${existing!.pid} became uncertain before replacement`,
          );
        }
        if (currentState === "alive") {
          await terminateProcess(
            existing!.pid,
            false,
            existing!.start_identity || undefined,
            stopTimeoutOf(parseEnvString(existing!.env)),
          );
        }
      } else if (existing) {
        await endLeftovers(
          name,
          existing.pid,
          await getOtherRegisteredPids(existing.pid),
          stopTimeoutOf(parseEnvString(existing.env)),
          parseEnvString(existing.env).BGR_ADOPTED,
          parseEnvString(existing.env).BGR_RUN_ID,
        );
      }

      const control = env.BGR_CONTROL ? controlSocket(name) : undefined;
      if (control) mkdirSync(dirname(control), { recursive: true, mode: 0o700 });
      group = createServiceGroup(runId, env);
      childEnv = buildManagedProcessEnv(
        env.BGR_KEEP_ALIVE === "true" ? cleanEnvironment() : Bun.env,
        {
          ...privateEnv, ...env, BGR_PROCESS_OWNER: serviceOwnerId(), BGR_RUN_ID: runId,
          ...(control ? { BGRUN_CONTROL: control } : {}),
        },
        sources.removed,
      );
      const spawnedChild = (await spawnProcess(
        serviceArgv(spawnArgs, { env, directory, group }),
        {
          cwd: directory,
          env: childEnv,
          stdin: "ignore",
          stdout: outFd,
          stderr: errFd,
          stdoutPath,
          stderrPath,
          detached: true,
          windowsHide: true,
        },
      )) as OwnedChild;
      child = spawnedChild;
      spawnedPid = spawnedChild.pid;
      birth = getProcessBirthId(spawnedPid);

      if (!(await waitForStartupHealth(spawnedPid, name, birth, command))) {
        const code = await Promise.race([
          (child as any).exited as Promise<number>,
          Bun.sleep(300).then(() => null),
        ]).catch(() => null);
        throw startupFailure(name, stdoutPath, stderrPath, code);
      }

      await retryDatabaseOperation(() =>
        replaceProcess({
          ...definition,
          // Only in env, not in env_sources: every start gets its own.
          env: stringifyEnvString({ ...env, BGR_RUN_ID: runId }),
          pid: spawnedPid,
          start_identity: birth,
        }),
      );
      registered = true;
      child.unref();
    } catch (error) {
      if (!registered && child) {
        try {
          await cleanupOwnedChild(child, birth, terminateProcess);
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            `Launch failed and cleanup of locally-owned process '${name}' could not be confirmed`,
          );
        }
      }
      if (!registered && group) await endGroup(group);
      throw error;
    } finally {
      for (const fd of [outFd, errFd]) {
        if (fd !== undefined) closeSync(fd);
      }
    }

    addHistoryEntry(name, existing ? "restart" : "start", spawnedPid);

    if (!isInternalProcessName(name)) {
      try {
        await syncProcessWatcher(name, env);
      } catch (error) {
        throw new ProcessMonitoringSetupError(name, spawnedPid, error);
      }
    }

    await runAfterStart(name, { env, directory, group }, { env: childEnv, stdoutPath, stderrPath });

    const current = getProcess(name);
    if (!current) {
      throw new Error(
        `Process '${name}' was launched but not found in the registry`,
      );
    }
    return { process: current, restarted: Boolean(existing) };
  } finally {
    release();
  }
}

export async function handleRun(options: CommandOptions): Promise<void> {
  const result = await runProcess(options);
  announce(
    `${result.restarted ? "Restarted" : "Launched"} process "${result.process.name}" with PID ${result.process.pid}`,
    "Process Started",
  );
}