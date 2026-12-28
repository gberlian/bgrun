#!/usr/bin/env bun
import { enterStartFolder } from "./cli-home";
import { spawnProcess } from "./process-spawn";

import { parseArgs } from "util";
import { getVersion } from "./utils";
import { handleRun } from "./commands/run";
import { showAll } from "./commands/list";
import { showTop } from "./commands/top";
import { shouldUseTop } from "./cli-routing";
import { handleMeta } from "./commands/meta";
import { handleDoctor } from "./commands/doctor";
import {
  handleDelete,
  handleClean,
  handleDeleteAll,
  handleStop,
} from "./commands/cleanup";
import { handleWatch } from "./commands/watch";
import { showLogs } from "./commands/logs";
import { showDetails } from "./commands/details";
import { handleEnvit, parseEnvitArgs, type EnvitShell } from "./commands/envit";
import { handleInline, parseInlineArgs } from "./commands/inline";
import { handleGuardToggle } from "./commands/guard";
import type { CommandOptions } from "./types";
import { error, announce } from "./logger";
import { getErrorMessage } from "./error-utils";
// startServer is dynamically imported only when --_serve is used
// to avoid loading melina (which has side-effects) on every bgrun command
import {
  getHomeDir,
  getShellCommand,
  findChildPid,
  inspectManagedProcess,
  isProcessRunning,
  terminateProcess,
  getProcessPorts,
  killProcessOnPort,
  waitForPortFree,
  isPortFree,
  findPidByPort,
  psExec,
  resolvePidWithPorts,
  getSystemProcessResources,
} from "./platform";
import {
  insertProcess,
  removeProcessByName,
  getProcess,
  retryDatabaseOperation,
  getDbInfo,
  updateProcessPid,
} from "./db";
import dedent from "dedent";
import chalk from "chalk";
import { join } from "path";
import { sleep } from "bun";
import { getProcessBirthId } from "./process-identity";
import { parseManagedCommand } from "./managed-command";
import { unknownCommand } from "./unknown-command";
import { bootStatus, installBoot, removeBoot } from "./boot";
import { forwardCommand } from "./forward";
import { runJob } from "./job";
import { parseSince } from "./log-times";
import { getBgrHome } from "./paths";
import { renewGuard } from "./guard-service";
import { dropOwnCronLine, printBootStatus, writeBootScript } from "./boot";
import type { ServiceOptions } from "./service-settings";
import { parseMemoryLimitMb } from "./guard-policy";
import { ensureGuard, getGuardStatus, runGuard } from "./guard-service";
import { serveRpc } from "./rpc";
import { getDefaultBgrun } from "./sdk";
import { toServiceSettings } from "./service-settings";
import { configureDefaultBgrunRuntime } from "./runtime-context";
import { resolveCliHome } from "./cli-home";
import {
  generateAutoProcessName,
  generateCommandBasedProcessName,
  joinCommandArgs,
} from "./cli-helpers";

/**
 * Redirect console.log/warn/error to log files when running detached.
 * The parent spawner passes file paths via BGR_STDOUT/BGR_STDERR env vars.
 * Appends timestamped lines so `bgrun <name> --logs` shows real output.
 */
function redirectConsoleToFiles() {
  const stdoutPath = Bun.env.BGR_STDOUT;
  const stderrPath = Bun.env.BGR_STDERR;
  if (!stdoutPath && !stderrPath) return; // Not detached, keep normal console

  const { appendFileSync } = require("fs");

  // Strip ANSI escape codes for clean log files
  const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

  const timestamp = () =>
    new Date().toISOString().replace("T", " ").substring(0, 19);

  if (stdoutPath) {
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = (...args: unknown[]) => {
      const line = `[${timestamp()}] ${stripAnsi(args.map(String).join(" "))}\n`;
      try {
        appendFileSync(stdoutPath, line);
      } catch {}
      origLog.apply(console, args); // Also keep original (goes to /dev/null when detached, but useful if attached)
    };
    console.warn = (...args: unknown[]) => {
      const line = `[${timestamp()}] WARN: ${stripAnsi(args.map(String).join(" "))}\n`;
      try {
        appendFileSync(stdoutPath, line);
      } catch {}
      origWarn.apply(console, args);
    };
  }

  if (stderrPath) {
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      const line = `[${timestamp()}] ERROR: ${stripAnsi(args.map(String).join(" "))}\n`;
      try {
        appendFileSync(stderrPath, line);
      } catch {}
      origError.apply(console, args);
    };
  }
}

async function findDetachedProcessByArg(
  snippet: string,
): Promise<number | null> {
  if (process.platform !== "win32") return null;

  try {
    const result = await psExec(
      `Get-CimInstance Win32_Process -Filter "Name='bun.exe'" | Where-Object { $_.CommandLine -match '${snippet.replace(/'/g, "''")}' } | Sort-Object -Property CreationDate -Descending | Select-Object -First 1 -ExpandProperty ProcessId`,
      3000,
    );
    const pid = parseInt(result.trim(), 10);
    return !isNaN(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

async function showHelp() {
  const usage = dedent`
    ${chalk.bold("bgrun — Bun Background Runner")}
    ${chalk.gray("═".repeat(50))}

    ${chalk.yellow("Usage:")}
      bunx bgrun [name] [options]

    ${chalk.yellow("Commands:")}
      bunx bgrun                     List processes progressively, one line each
      bunx bgrun --json              Fast JSON process list
      bunx bgrun --json-full         Full JSON list with verified status and ports
      bunx bgrun top                 Continuously monitor CPU/RAM/ports
      bunx bgrun --top               Alias for bgrun top
      bunx bgrun top --once          Print one resource snapshot and exit
      bunx bgrun top --system        Include all system processes
      bunx bgrun --meta              Show DB/runtime metadata only
      bunx bgrun --meta --json       Machine-readable DB/runtime metadata only
      bunx bgrun --doctor            Metadata plus process registry names
      bunx bgrun --doctor --json     Machine-readable diagnostics
      bunx bgrun [name]             Show details for a process
      bunx bgrun -- <cmd>           Start a managed process named from the working directory
      bunx bgrun inline -- <cmd>    Run a command in this terminal with config env loaded
      bunx bgrun --env              Print shell commands to export config env vars
      bunx bgrun --dashboard        Launch web dashboard (managed by bgrun)
      bunx bgrun [name] --guard     Enable crash watcher for a process
      bunx bgrun [name] --guard-off Disable crash watcher for a process
      bunx bgrun [name] --history   Show starts and guard restarts with their reason
      bunx bgrun boot install       Bring guarded services back after a reboot
      bunx bgrun boot remove        Remove that boot entry
      bunx bgrun boot status        Show the boot entry and the guard
      bunx bgrun --restart [name]   Restart a process
      bunx bgrun --restart-all      Restart ALL registered processes
      bunx bgrun --stop [name]      Stop a process (keep in registry)
      bunx bgrun --stop-all         Stop ALL running processes
      bunx bgrun --delete [name]    Delete a process
      bunx bgrun --clean            Remove all stopped processes
      bunx bgrun --nuke             Delete ALL processes
      bunx bgrun --kill-port <n>    Kill whatever is currently listening on a port
      bunx bgrun --kill-pid <pid>   Explicitly terminate a PID (admin command)

    ${chalk.yellow("Options:")}
      --name <string>        Process name (required for new)
      --command <string>     Process command (required for new)
      --directory <path>     Working directory (required for new)
      --home <path>          Process registry home (or [bgr] local_home)
      --config <path>        Config file (default: .config.toml)
      --no-config            Disable automatic .config.toml loading
      --env                  Print shell export commands from config and exit
      --shell <type>         Shell for --env: powershell | cmd | sh | json
      --watch                Watch for file changes and auto-restart
      --hot                  Restart the managed process when files change
      --force                Force restart existing process
      --env-file <path>      Private KEY=VALUE file; its values are never stored or shown
      --memory-limit <size>  Such as 500m (Linux, needs root)
      --swap-limit <size>    Such as 256m; none by default with a memory limit (Linux, needs root)
      --out-of-memory-ends <what>  service (default) | program: only the program that ran out ends (Linux, needs root)
      --cpu-limit <cores>    Such as 2.5 (Linux, needs root)
      --process-limit <n>    Most processes and threads at once (Linux, needs root)
      --read-only            Read-only system, private /tmp, no new privileges (Linux with bubblewrap, not for root)
      --writable <path>      With --read-only: a folder it may write to (repeatable)
      --hide <path>          With --read-only: a file or folder it cannot see (repeatable)
      --control <service>    With --read-only: a service it may list, restart and read the logs of (repeatable)
      --umask <mask>         Such as 0077
      --after-start <cmd>    Shell command to run after every start
      --every <seconds>      Run the command again this long after it ended
      --run-timeout <s>      End a job, or one run of --every, after this time
      --stop-timeout <s>     Seconds between the stop signal and a forced kill (default: 10)
      --group <name>         Group for list and top filters
      --host <ssh host>      Run this command on another machine over SSH
      --user <name>          Run this command as another Linux user (needs root)
      --all-users            List the services of all accounts, or find a service in them (needs root)
      --logs-dir <path>      Directory for derived stdout/stderr logs
      --fetch                Fetch latest git changes before running
      --json                 Output in JSON format
      --filter <group>       Filter list/top by BGR_GROUP
      --cpu                  Sort top by CPU
      --memory               Sort top by memory (default)
      --ports                Show only processes with listening TCP ports
      --system               Top: include all system processes
      --top                  Alias for the top command
      --once                 Top: print one snapshot and exit
      --interval <seconds>   Top refresh interval (default: 2)
      --limit <n>            Top result limit (system default: 30)
      --logs                 Show logs
      --log-stdout           Show only stdout logs
      --log-stderr           Show only stderr logs
      --lines <n>            Number of log lines to show (default: all)
      --tail [n]             Show last n lines and keep following (default: 100)
      --follow               Keep following logs after printing initial lines
      --times                Show the UTC time of every log line (recorded while the guard runs)
      --since <time>         Log lines since 10m, 2h, 3d or a date, with their time; 7 days are kept
      --version              Show version
      --debug                Show debug info (DB path, BGR home, etc.)
      --dashboard            Launch web dashboard as bgrun-managed process
      --guard                Enable per-process crash watcher
      --guard-off            Disable per-process crash watcher
      --kill-port <number>   Kill the process currently using a port
      --kill-pid <pid>       Explicitly terminate a PID; add --force for SIGKILL
      --port <number>        Port for dashboard (default: 3000)
      --help                 Show this help message

    ${chalk.yellow("Examples:")}
      bunx bgrun -- bun run dev
      bunx bgrun --hot -- bun run index.ts
      bunx bgrun -hl -- bun run server.ts
      bunx bgrun --no-config -- bun run script.ts
      bunx bgrun --force -- bun run server.ts
      bunx bgrun inline -- bun run dev
      Invoke-Expression (bunx bgrun --env)
      eval "$(bunx bgrun --env --shell sh)"
      bunx bgrun --dashboard
      bunx bgrun top
      bunx bgrun top --once
      bunx bgrun --top
      bunx bgrun top --system --cpu --limit 20
      bunx bgrun top --ports
      bunx bgrun --kill-port 3000
      bunx bgrun --kill-pid 1234 --force
      bunx bgrun myapp --guard
      bunx bgrun myapp --guard-off
      bunx bgrun --name myapp --command "bun run dev" --directory . --watch
      bunx bgrun --name myapp --logs-dir .data --command "bun run dev" --directory .
      bunx bgrun myapp --logs --lines 50
      bunx bgrun myapp --logs --tail
      bunx bgrun myapp --logs --tail 200
      bunx bgrun myapp --log-stderr --follow --lines 100
  `;
  console.log(usage);
}

const cliArgOptions = {
  name: { type: "string" as const, short: "n" },
  command: { type: "string" as const, short: "c" },
  directory: { type: "string" as const, short: "d" },
  config: { type: "string" as const },
  "no-config": { type: "boolean" as const },
  env: { type: "boolean" as const },
  shell: { type: "string" as const },
  watch: { type: "boolean" as const, short: "w" },
  hot: { type: "boolean" as const, short: "h" },
  force: { type: "boolean" as const, short: "f" },
  "logs-dir": { type: "string" as const },
  fetch: { type: "boolean" as const },
  delete: { type: "boolean" as const },
  nuke: { type: "boolean" as const },
  restart: { type: "boolean" as const },
  "restart-all": { type: "boolean" as const },
  stop: { type: "boolean" as const },
  "stop-all": { type: "boolean" as const },
  clean: { type: "boolean" as const },
  json: { type: "boolean" as const, short: "j" },
  "json-full": { type: "boolean" as const },
  meta: { type: "boolean" as const },
  doctor: { type: "boolean" as const },
  logs: { type: "boolean" as const, short: "l" },
  "log-stdout": { type: "boolean" as const },
  "log-stderr": { type: "boolean" as const },
  lines: { type: "string" as const },
  tail: { type: "boolean" as const },
  follow: { type: "boolean" as const },
  times: { type: "boolean" as const },
  since: { type: "string" as const },
  filter: { type: "string" as const },
  cpu: { type: "boolean" as const },
  memory: { type: "boolean" as const },
  ports: { type: "boolean" as const },
  system: { type: "boolean" as const },
  top: { type: "boolean" as const },
  once: { type: "boolean" as const },
  interval: { type: "string" as const },
  limit: { type: "string" as const },
  version: { type: "boolean" as const, short: "v" },
  help: { type: "boolean" as const },
  db: { type: "string" as const },
  home: { type: "string" as const },
  stdout: { type: "string" as const },
  stderr: { type: "string" as const },
  dashboard: { type: "boolean" as const },
  guard: { type: "boolean" as const },
  "guard-off": { type: "boolean" as const },
  debug: { type: "boolean" as const },
  "kill-port": { type: "string" as const },
  "kill-pid": { type: "string" as const },
  _serve: { type: "boolean" as const },
  "_watch-process": { type: "string" as const },
  group: { type: "string" as const },
  "env-file": { type: "string" as const },
  "memory-limit": { type: "string" as const },
  "swap-limit": { type: "string" as const },
  "out-of-memory-ends": { type: "string" as const },
  "stop-timeout": { type: "string" as const },
  "cpu-limit": { type: "string" as const },
  "process-limit": { type: "string" as const },
  "read-only": { type: "boolean" as const },
  writable: { type: "string" as const, multiple: true as const },
  hide: { type: "string" as const, multiple: true as const },
  control: { type: "string" as const, multiple: true as const },
  umask: { type: "string" as const },
  "after-start": { type: "string" as const },
  every: { type: "string" as const },
  "run-timeout": { type: "string" as const },
  history: { type: "boolean" as const },
  port: { type: "string" as const },
};

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function getTailLineCount(
  rawArgs: string[],
  fallbackLines: unknown,
): number | undefined {
  const inline = rawArgs.find((arg) => arg.startsWith("--tail="));
  if (inline) {
    const parsed = parsePositiveInt(inline.slice("--tail=".length));
    if (parsed) return parsed;
  }

  const tailIndex = rawArgs.indexOf("--tail");
  if (tailIndex >= 0) {
    const next = rawArgs[tailIndex + 1];
    const parsed =
      next && !next.startsWith("-") ? parsePositiveInt(next) : undefined;
    return parsed ?? parsePositiveInt(fallbackLines) ?? 100;
  }

  return parsePositiveInt(fallbackLines);
}

function wantsLogFollow(
  rawArgs: string[],
  values: Record<string, unknown>,
): boolean {
  return (
    values.follow === true ||
    values.tail === true ||
    rawArgs.some((arg) => arg === "--tail" || arg.startsWith("--tail="))
  );
}

function serviceOptions(values: Record<string, unknown>): ServiceOptions {
  const text = (key: string) => values[key] as string | undefined;
  const number = (key: string) => (text(key) === undefined ? undefined : Number(text(key)));
  const limit = text("memory-limit");
  const memoryLimitMb = limit ? parseMemoryLimitMb({ BGR_MEMORY_LIMIT: limit }) : undefined;
  if (memoryLimitMb === 0) error("Use --memory-limit with a size such as 500m or 1g.");
  const swap = text("swap-limit");
  const swapLimitMb = swap === undefined ? undefined : parseMemoryLimitMb({ BGR_MEMORY_LIMIT: swap });
  if (swapLimitMb === 0 && swap !== "0") error("Use --swap-limit with a size such as 256m, or 0.");
  const ends = text("out-of-memory-ends");
  if (ends !== undefined && ends !== "service" && ends !== "program") error("Use --out-of-memory-ends service | program.");
  const seconds = number("stop-timeout");
  const writable = values.writable as string[] | undefined;
  const hide = values.hide as string[] | undefined;
  return {
    group: text("group"),
    guard: values.guard ? true : undefined,
    memoryLimitMb,
    swapLimitMb,
    outOfMemoryEnds: ends as ServiceOptions["outOfMemoryEnds"],
    cpuLimit: number("cpu-limit"),
    processLimit: number("process-limit"),
    stopTimeoutMs: seconds === undefined ? undefined : seconds * 1000,
    envFile: text("env-file"),
    sandbox: values["read-only"] || writable || hide ? { writable, hide } : undefined,
    control: values.control as string[] | undefined,
    umask: text("umask"),
    afterStart: text("after-start"),
    everySeconds: number("every"),
    runTimeoutSeconds: number("run-timeout"),
  };
}

function serviceFlags(values: Record<string, unknown>) {
  return { settings: toServiceSettings(serviceOptions(values)) };
}

async function handleBoot(action = "status") {
  if (!["install", "remove", "status"].includes(action))
    error("Use: bgrun boot install | remove | status");
  if (action === "install") {
    installBoot();
    await renewGuard();
  }
  printBootStatus(action === "remove" ? removeBoot() : bootStatus(), getGuardStatus());
}

/** One step of a boot entry that root installs for this account; the answer is one JSON line. */
async function handleAccountBoot(step: string) {
  if (step === "prepare") writeBootScript(true);
  if (step === "finish") {
    dropOwnCronLine();
    await renewGuard();
  }
  if (step === "remove") removeBoot();
  console.log(JSON.stringify({ home: getBgrHome(), script: join(getBgrHome(), "boot.sh"), guard: getGuardStatus() }));
}

async function handleJob(args: string[]): Promise<number> {
  const at = args.indexOf("--");
  const argv = at < 0 ? [] : args.slice(at + 1);
  if (!argv.length) error("Use: bgrun job [options] -- <command> [args...]");
  const { values } = parseArgs({ args: args.slice(0, at), options: cliArgOptions });
  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => stop.abort());
  const { group: _g, guard: _k, afterStart: _a, everySeconds: _e, ...options } = serviceOptions(values);
  const result = await runJob({ ...options, argv, cwd: values.directory as string | undefined }, { inherit: true, signal: stop.signal });
  if (result.timedOut) console.error(`[bgrun] ended after ${options.runTimeoutSeconds} s`);
  if (result.outOfMemory) console.error(options.outOfMemoryEnds === "program" ? "[bgrun] a program was ended: out of memory" : "[bgrun] ended: out of memory");
  return result.exitCode;
}

// Re-running parseArgs logic properly
async function run() {
  enterStartFolder();
  const rawArgs = Bun.argv.slice(2);
  const forwarded = await forwardCommand(rawArgs);
  if (forwarded !== null) process.exit(forwarded);
  const cliHome = await resolveCliHome(rawArgs);
  if (cliHome) configureDefaultBgrunRuntime({ home: cliHome });
  if (rawArgs[0] === "--_guard") {
    await runGuard();
    process.exit(0);
  }
  if (rawArgs[0] === "--_ensure-guard") {
    await ensureGuard();
    process.exit(0);
  }
  if (rawArgs.at(-1) === "--_rpc") {
    await serveRpc(getDefaultBgrun());
    process.exit(0);
  }
  if (rawArgs.at(-2) === "--_account-boot") {
    await handleAccountBoot(rawArgs.at(-1)!);
    process.exit(0);
  }
  const subcommand = rawArgs[0] === "--home" ? rawArgs.slice(2) : rawArgs[0]?.startsWith("--home=") ? rawArgs.slice(1) : rawArgs;
  if (subcommand[0] === "job") process.exit(await handleJob(subcommand.slice(1)));
  if (subcommand[0] === "boot") {
    await handleBoot(subcommand[1]);
    return;
  }
  const isActionInvocation = (values: Record<string, unknown>) => {
    return Boolean(
      values.dashboard ||
      values.guard ||
      values["guard-off"] ||
      values.version ||
      values.help ||
      values.debug ||
      values["kill-port"] ||
      values["kill-pid"] ||
      values.cpu ||
      values.memory ||
      values.ports ||
      values.system ||
      values.top ||
      values.nuke ||
      values.clean ||
      values["restart-all"] ||
      values["stop-all"] ||
      values.delete ||
      values.restart ||
      values.stop ||
      values.logs ||
      values["log-stdout"] ||
      values["log-stderr"] ||
      values.tail ||
      values.follow ||
      values.watch ||
      values.hot ||
      values.json ||
      values["json-full"] ||
      values.meta ||
      values.history ||
      values.doctor ||
      values.filter,
    );
  };

  if (rawArgs[0] === "inline") {
    const parsed = parseInlineArgs(rawArgs.slice(1));
    if (parsed.help) {
      console.log(dedent`
        ${chalk.bold("bgrun inline")}
        ${chalk.gray("─".repeat(40))}

        Run a command in the current terminal with env vars loaded from a bgrun config file.

        Usage:
          bunx bgrun inline [--directory <path>] [--config <path>] -- <command> [args...]

        Examples:
          bunx bgrun inline -- bun run dev
          bunx bgrun inline --directory apps/api -- node server.js
      `);
      return;
    }

    await handleInline(parsed);
    return;
  }

  const delimiterIndex = rawArgs.lastIndexOf("--");
  if (delimiterIndex !== -1 && delimiterIndex < rawArgs.length - 1) {
    const preArgs = rawArgs.slice(0, delimiterIndex);
    if (subcommand[0] && !subcommand[0].startsWith("-"))
      error(`Unknown command '${subcommand[0]}'. Nothing was started. To name a service: bgrun --name ${subcommand[0]} -- <command>`);
    let commandArgs = rawArgs.slice(delimiterIndex + 1);

    // Parse CLI options that may appear after the command (common pattern: -- "cmd" --option value)
    // We need to split commandArgs into [actualCommand, ...cliOptions]
    // A CLI option starts with --
    let actualCommandArgs: string[] = [];
    let postCommandOptions: string[] = [];
    let foundFirstNonOption = false;

    for (const arg of commandArgs) {
      if (!foundFirstNonOption) {
        if (arg.startsWith("--")) {
          // Still in CLI options section
          postCommandOptions.push(arg);
        } else {
          foundFirstNonOption = true;
          actualCommandArgs.push(arg);
        }
      } else {
        // After we found the command, check if we hit more CLI options
        if (arg.startsWith("--")) {
          postCommandOptions.push(arg);
        } else {
          // If a non-option appears after we started collecting command args,
          // it's part of the command (e.g., --run -- "bun --flag value")
          actualCommandArgs.push(arg);
        }
      }
    }

    // If we found CLI options after the command, parse them
    let values = parseArgs({
      args: preArgs,
      options: cliArgOptions,
      strict: false,
      allowPositionals: true,
    }).values;

    if (postCommandOptions.length > 0) {
      // Merge post-command options with pre-command options
      const postParsed = parseArgs({
        args: postCommandOptions,
        options: cliArgOptions,
        strict: false,
        allowPositionals: true,
      }).values;
      values = { ...values, ...postParsed };
    }

    const inlineCommand =
      actualCommandArgs.length > 0
        ? joinCommandArgs(actualCommandArgs)
        : joinCommandArgs(commandArgs);
    const directory = (values.directory as string | undefined) || process.cwd();
    const autoName =
      (values.name as string | undefined) ||
      generateCommandBasedProcessName(inlineCommand);
    const watchLike = Boolean(values.watch || values.hot);

    const runOptions = {
      action: watchLike ? "watch" : "run",
      name: autoName,
      command: inlineCommand,
      directory,
      configPath: (values["no-config"] as boolean | undefined)
        ? ""
        : (values.config as string | undefined),
      force: values.force as boolean | undefined,
      fetch: values.fetch as boolean | undefined,
      logsDir: values["logs-dir"] as string | undefined,
      remoteName: "",
      dbPath: values.db as string | undefined,
      stdout: values.stdout as string | undefined,
      stderr: values.stderr as string | undefined,
      ...serviceFlags(values),
    } as CommandOptions;

    if (watchLike) {
      await handleWatch(runOptions, {
        showLogs: (values.logs as boolean) || false,
        logType: values["log-stdout"]
          ? "stdout"
          : values["log-stderr"]
            ? "stderr"
            : "both",
        lines: getTailLineCount(rawArgs, values.lines),
      });
    } else {
      await handleRun(runOptions);
    }
    return;
  }

  const { values, positionals } = parseArgs({
    args: rawArgs,
    options: cliArgOptions,
    strict: false,
    allowPositionals: true,
  });

  const wantsJson = values.json === true || rawArgs.includes("--json");
  const wantsJsonFull =
    values["json-full"] === true || rawArgs.includes("--json-full");
  const wantsMeta = values.meta === true || rawArgs.includes("--meta");
  const wantsDoctor = values.doctor === true || rawArgs.includes("--doctor");

  // Top-level metadata/diagnostic commands must run before the default
  // no-positionals branch, otherwise `bgrun --meta` falls through to list.
  if (wantsMeta) {
    handleMeta({ json: wantsJson });
    return;
  }

  if (wantsDoctor) {
    handleDoctor({ json: wantsJson });
    return;
  }

  if (values.env) {
    if (positionals.length > 1) {
      error(
        "Too many positional arguments for --env. Use --config <path> or pass a single config path.",
      );
    }

    await handleEnvit({
      directory: values.directory as string | undefined,
      configPath: (values.config as string | undefined) || positionals[0],
      shell: values.shell as EnvitShell | undefined,
    });
    return;
  }

  if (
    positionals.length > 1 &&
    !values.command &&
    !isActionInvocation(values as Record<string, unknown>)
  ) {
    const directory = (values.directory as string | undefined) || process.cwd();
    const refusal = unknownCommand(positionals, directory);
    if (refusal) error(refusal);
    const implicitCommand = joinCommandArgs(positionals);
    const autoName =
      (values.name as string | undefined) ||
      generateCommandBasedProcessName(implicitCommand);
    const watchLike = Boolean(values.watch || values.hot);

    const runOptions = {
      action: watchLike ? "watch" : "run",
      name: autoName,
      command: implicitCommand,
      directory,
      configPath: (values["no-config"] as boolean | undefined)
        ? ""
        : (values.config as string | undefined),
      force: values.force as boolean | undefined,
      fetch: values.fetch as boolean | undefined,
      logsDir: values["logs-dir"] as string | undefined,
      remoteName: "",
      dbPath: values.db as string | undefined,
      stdout: values.stdout as string | undefined,
      stderr: values.stderr as string | undefined,
      ...serviceFlags(values),
    } as CommandOptions;

    if (watchLike) {
      await handleWatch(runOptions, {
        showLogs: (values.logs as boolean) || false,
        logType: values["log-stdout"]
          ? "stdout"
          : values["log-stderr"]
            ? "stderr"
            : "both",
        lines: getTailLineCount(rawArgs, values.lines),
      });
    } else {
      await handleRun(runOptions);
    }
    return;
  }

  // Internal: actually run the HTTP server (spawned by --dashboard)
  // Port is NOT passed explicitly — Melina auto-detects from BUN_PORT env
  // or defaults to 3000 with fallback to next available port.
  if (values["_serve"]) {
    // Redirect console output to log files when running detached
    // The spawner passes paths via BGR_STDOUT/BGR_STDERR env vars
    redirectConsoleToFiles();
    const { startServer } = await import("./server");
    await startServer();
    return;
  }

  // Internal: watcher loop for a single guarded process
  if (values["_watch-process"]) {
    // Redirect console output to log files when running detached
    redirectConsoleToFiles();
    await ensureGuard();
    return;
  }

  // Dashboard: spawn the dashboard server as a bgr-managed process
  if (values.dashboard) {
    const dashboardName = "bgr-dashboard";
    const homePath = getHomeDir();
    const bgrDir = join(homePath, ".bgr");
    // User can request a specific port via --port or BUN_PORT=XXXX bgrun --dashboard
    // Otherwise Melina picks automatically (3000 → fallback)
    const requestedPort = values.port as string | undefined;
    const explicitPortValue = requestedPort || Bun.env.BUN_PORT || undefined;
    const explicitPort = explicitPortValue
      ? parseInt(explicitPortValue, 10)
      : null;

    // Check if dashboard is already running. Destructive actions require
    // registered birth identity; a PID alone is never treated as ownership.
    const existing = getProcess(dashboardName);
    if (existing) {
      const inspection = await inspectManagedProcess(
        existing.pid,
        existing.name,
        existing.start_identity,
        existing.command,
      );

      if (inspection === "unknown") {
        throw new Error(
          `Cannot prove ownership of dashboard PID ${existing.pid}. Refusing to start a duplicate or terminate it.`,
        );
      }

      if (inspection === "alive" && !values.force) {
        const resolved = await resolvePidWithPorts(existing.pid);
        const existingPid = resolved.pid;
        const existingPorts = resolved.ports;
        const portStr =
          existingPorts.length > 0 ? `:${existingPorts[0]}` : "(detecting...)";
        announce(
          `Dashboard is already running (PID ${existingPid})\n\n` +
            `  🌐  ${chalk.cyan(`http://localhost${portStr}`)}\n\n` +
            `  Use ${chalk.yellow(`bgrun --stop ${dashboardName}`)} to stop it\n` +
            `  Use ${chalk.yellow(`bgrun --dashboard --force`)} to restart`,
          "BGR Dashboard",
        );
        return;
      }

      if (inspection === "alive") {
        await terminateProcess(
          existing.pid,
          false,
          existing.start_identity || undefined,
        );
      }
      await retryDatabaseOperation(() => removeProcessByName(dashboardName));
    }

    // Spawn the dashboard server as a managed process
    // Port is NOT passed as CLI arg — Melina will auto-detect.
    // If user wants a specific port, we pass it via BUN_PORT env var.
    const spawnCommand = `bunx bgrun --_serve`;
    const command = `bunx bgrun --_serve`;
    const stdoutPath = join(bgrDir, `${dashboardName}-out.txt`);
    const stderrPath = join(bgrDir, `${dashboardName}-err.txt`);

    await Bun.write(stdoutPath, "");
    await Bun.write(stderrPath, "");

    // Pass BUN_PORT only when this dashboard launch explicitly requested one.
    const spawnEnv: Record<string, string> = { ...Bun.env } as any;
    if (explicitPortValue) {
      spawnEnv.BUN_PORT = explicitPortValue;
    } else {
      delete spawnEnv.BUN_PORT;
    }
    // Pass log paths so the detached process can redirect its own console output
    spawnEnv.BGR_STDOUT = stdoutPath;
    spawnEnv.BGR_STDERR = stderrPath;

    if (explicitPort && explicitPort > 0) {
      // Never kill an unknown listener just because the requested dashboard port
      // is occupied. Let the server choose/fail cleanly instead.
      const portFree = await isPortFree(explicitPort);
      if (!portFree) {
        console.log(
          `dashboard port ${explicitPort} is busy; leaving its owner untouched`,
        );
      }
    }

    const newProcess = await spawnProcess(getShellCommand(spawnCommand), {
      env: spawnEnv,
      cwd: bgrDir,
      stdout: "ignore",
      stderr: "ignore",
      detached: true, // Windows: new process group outside parent's Job Object — survives terminal close
      windowsHide: true,
    } as any);

    newProcess.unref();

    // With detached: cmd.exe wrapper exits immediately, so findChildPid can miss the real bun child.
    await sleep(2000); // Give the server time to start and bind a port
    let actualPid =
      explicitPort && explicitPort > 0
        ? ((await findPidByPort(explicitPort, 10000)) ??
          (await findChildPid(newProcess.pid)))
        : await findChildPid(newProcess.pid);

    if (!(await isProcessRunning(actualPid))) {
      const detachedPid = await findDetachedProcessByArg("--_serve");
      if (detachedPid) actualPid = detachedPid;
    }

    // Detect the port the server actually bound to.
    // On Windows, the first live PID can still be a wrapper process with no ports,
    // so keep resolving toward the child that actually owns the listener.
    let actualPort: number | null = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      const resolved = await resolvePidWithPorts(actualPid);
      actualPid = resolved.pid;
      if (resolved.ports.length > 0) {
        actualPort = resolved.ports[0];
        break;
      }

      const detachedPid = await findDetachedProcessByArg("--_serve");
      if (detachedPid && detachedPid !== actualPid) {
        actualPid = detachedPid;
      }

      await sleep(1000);
    }

    await retryDatabaseOperation(() =>
      insertProcess({
        pid: actualPid,
        workdir: bgrDir,
        command,
        name: dashboardName,
        env: "",
        configPath: "",
        stdout_path: stdoutPath,
        stderr_path: stderrPath,
        start_identity: getProcessBirthId(actualPid),
      }),
    );

    const portDisplay = actualPort ? String(actualPort) : "(detecting...)";
    const urlDisplay = actualPort
      ? `http://localhost:${actualPort}`
      : "http://localhost (port auto-assigned)";

    const msg = dedent`
      ${chalk.bold("⚡ BGR Dashboard launched")}
      ${chalk.gray("─".repeat(40))}

        🌐  Open in browser: ${chalk.cyan.underline(urlDisplay)}
        📊  Manage all your processes from the web UI
        🔄  Auto-refreshes every 3 seconds

      ${chalk.gray("─".repeat(40))}
        Process: ${chalk.white(dashboardName)}  |  PID: ${chalk.white(String(actualPid))}  |  Port: ${chalk.white(portDisplay)}

        ${chalk.yellow("bgrun bgr-dashboard --logs")}    View dashboard logs
        ${chalk.yellow("bgrun --stop bgr-dashboard")}    Stop the dashboard
        ${chalk.yellow("bgrun --restart bgr-dashboard")} Restart the dashboard
    `;
    announce(msg, "BGR Dashboard");
    return;
  }

  if (shouldUseTop(positionals, values)) {
    const allowedPositionals = positionals[0] === "top" ? 1 : 0;
    if (positionals.length > allowedPositionals) {
      error("bgrun top does not accept process names.");
    }
    if (values.system && values.filter) {
      error("--filter applies to managed processes only; remove --system.");
    }
    const intervalSeconds = parsePositiveInt(values.interval) || 2;
    const explicitLimit = parsePositiveInt(values.limit);
    await showTop({
      once: Boolean(values.once),
      intervalMs: intervalSeconds * 1000,
      system: Boolean(values.system),
      portsOnly: Boolean(values.ports),
      sort: values.cpu ? "cpu" : values.memory ? "memory" : "memory",
      filter: values.filter as string | undefined,
      limit: explicitLimit || (values.system ? 30 : undefined),
      json: wantsJson,
    });
    return;
  }

  if ((values.guard && !values.command) || values["guard-off"]) {
    await handleGuardToggle(
      positionals[0] ?? (values.name as string | undefined),
      Boolean(values.guard),
    );
    return;
  }

  if (values.version) {
    console.log(`bgrun version: ${await getVersion()}`);
    return;
  }

  if (values.help) {
    await showHelp();
    return;
  }

  if (values.debug) {
    const info = getDbInfo();
    const version = await getVersion();
    console.log(dedent`
      ${chalk.bold("bgrun debug info")}
      ${chalk.gray("─".repeat(40))}
      Version:   ${chalk.cyan(version)}
      BGR Home:  ${chalk.yellow(info.bgrHome)}
      DB Path:   ${chalk.yellow(info.dbPath)}
      DB File:   ${info.dbFilename}
      DB Exists: ${info.exists ? chalk.green("✓") : chalk.red("✗")}
      Platform:  ${process.platform}
      Bun:       ${Bun.version}
    `);
    return;
  }

  if (values["kill-pid"]) {
    const pid = parseInt(String(values["kill-pid"]), 10);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
      error("Please provide a valid non-system PID for --kill-pid.");
    }

    const target = (await getSystemProcessResources()).find(
      (proc) => proc.pid === pid,
    );
    if (!target) {
      error(`PID ${pid} is not running.`);
    }

    await terminateProcess(pid, Boolean(values.force));
    console.log(
      `pid=${pid} terminated${target.executable ? ` process=${target.executable}` : ""}`,
    );
    return;
  }

  if (values["kill-port"]) {
    const port = parseInt(String(values["kill-port"]), 10);
    if (isNaN(port) || port <= 0) {
      error("Please provide a valid port number for --kill-port.");
    }

    const wasFree = await isPortFree(port);
    if (wasFree) {
      announce(`Port ${port} is already free.`, "Port Free");
      return;
    }

    await killProcessOnPort(port);
    const freed = await waitForPortFree(port, 5000);
    if (!freed) {
      error(`Port ${port} is still busy after attempted cleanup.`);
    }

    announce(`Freed port ${port}.`, "Port Cleanup");
    return;
  }

  // Commands flow
  if (values.nuke) {
    await handleDeleteAll();
    return;
  }

  if (values.clean) {
    await handleClean();
    return;
  }

  // Restart all registered processes
  if (values["restart-all"]) {
    const { getCurrentProcesses } = await import("./db");
    const all = getCurrentProcesses();
    if (all.length === 0) {
      error("No processes registered.");
      return;
    }
    console.log(chalk.bold(`\n  Restarting ${all.length} processes...\n`));
    for (const proc of all) {
      try {
        console.log(chalk.yellow(`  ↻ Restarting ${proc.name}...`));
        await handleRun({
          action: "run",
          name: proc.name,
          force: true,
          remoteName: "",
        });
      } catch (error: unknown) {
        console.error(
          chalk.red(
            `  ✗ Failed to restart ${proc.name}: ${getErrorMessage(error)}`,
          ),
        );
      }
    }
    console.log(chalk.green(`\n  ✓ All processes restarted.\n`));
    return;
  }

  // Stop all running processes
  if (values["stop-all"]) {
    const { getCurrentProcesses } = await import("./db");
    const all = getCurrentProcesses();
    if (all.length === 0) {
      error("No processes registered.");
      return;
    }
    console.log(chalk.bold(`\n  Stopping ${all.length} processes...\n`));
    for (const proc of all) {
      try {
        if (await isProcessRunning(proc.pid)) {
          console.log(
            chalk.yellow(`  ■ Stopping ${proc.name} (PID ${proc.pid})...`),
          );
          await handleStop(proc.name);
        } else {
          console.log(chalk.gray(`  ○ ${proc.name} already stopped`));
        }
      } catch (error: unknown) {
        console.error(
          chalk.red(
            `  ✗ Failed to stop ${proc.name}: ${getErrorMessage(error)}`,
          ),
        );
      }
    }
    console.log(chalk.green(`\n  ✓ All processes stopped.\n`));
    return;
  }

  const name = (values.name as string) || positionals[0];

  if (values.history) {
    if (!name) error("Please specify a process name to show history for.");
    for (const row of await getDefaultBgrun().history(name, { limit: parsePositiveInt(values.lines) }))
      console.log(`${row.at}  ${row.event}  ${row.pid ?? "-"}  ${JSON.stringify(row.details)}`);
    return;
  }

  // Delete
  if (values.delete) {
    // bgr --delete (bool)
    if (name) {
      await handleDelete(name);
    } else {
      error("Please specify a process name to delete.");
    }
    return;
  }

  // Restart
  if (values.restart) {
    if (!name) {
      error("Please specify a process name to restart.");
    }
    await handleRun({
      action: "run",
      name: name,
      force: true,
      // Everything not given here comes from the saved record.
      remoteName: "",
      ...serviceFlags(values),
    });
    return;
  }

  // Stop
  if (values.stop) {
    if (!name) {
      error("Please specify a process name to stop.");
    }
    await handleStop(name);
    return;
  }

  // Logs
  if (
    values.logs ||
    values["log-stdout"] ||
    values["log-stderr"] ||
    values.tail ||
    values.follow ||
    values.times ||
    values.since
  ) {
    if (!name) {
      error("Please specify a process name to show logs for.");
    }
    const logType = values["log-stdout"]
      ? "stdout"
      : values["log-stderr"]
        ? "stderr"
        : "both";
    const lines = getTailLineCount(rawArgs, values.lines);
    await showLogs(name, logType, lines, {
      follow: wantsLogFollow(rawArgs, values as Record<string, unknown>),
      times: Boolean(values.times || values.since),
      since: values.since ? parseSince(values.since as string) : undefined,
    });
    return;
  }

  // Watch
  if (values.watch || values.hot) {
    await handleWatch(
      {
        action: "watch",
        name: name,
        command: values.command as string | undefined,
        directory: values.directory as string | undefined,
        configPath: values.config as string | undefined,
        force: values.force as boolean | undefined,
        logsDir: values["logs-dir"] as string | undefined,
        remoteName: "",
        dbPath: values.db as string | undefined,
        stdout: values.stdout as string | undefined,
        stderr: values.stderr as string | undefined,
        ...serviceFlags(values),
      },
      {
        showLogs: (values.logs as boolean) || false,
        logType: "both",
        lines: getTailLineCount(rawArgs, values.lines),
      },
    );
    return;
  }

  // Explicit "list" command
  if (name === "list") {
    await showAll({
      json: (values.json as boolean | undefined) || wantsJsonFull,
      jsonFull: wantsJsonFull,
      filter: values.filter as string | undefined,
    });
    return;
  }

  // List or Run or Details
  if (name) {
    // Check if this looks like a command instead of a process name
    // A command typically has spaces (multiple words)
    const looksLikeCommand = name.includes(" ") && !getProcess(name);
    if (looksLikeCommand && !values.command && !isActionInvocation(values as Record<string, unknown>)) {
      const refusal = unknownCommand(parseManagedCommand(name), (values.directory as string | undefined) || process.cwd());
      if (refusal) error(refusal);
    }

    if (!values.command && !values.directory) {
      if (
        looksLikeCommand &&
        !isActionInvocation(values as Record<string, unknown>)
      ) {
        // Treat it as a command with auto-generated name
        const autoName = generateCommandBasedProcessName(name);
        await handleRun({
          action: "run",
          name: autoName,
          command: name,
          directory: (values.directory as string | undefined) || process.cwd(),
          configPath: (values["no-config"] as boolean | undefined)
            ? ""
            : (values.config as string | undefined),
          force: values.force as boolean | undefined,
          fetch: values.fetch as boolean | undefined,
          logsDir: values["logs-dir"] as string | undefined,
          remoteName: "",
          dbPath: values.db as string | undefined,
          stdout: values.stdout as string | undefined,
          stderr: values.stderr as string | undefined,
          ...serviceFlags(values),
        });
      } else {
        await showDetails(name);
      }
    } else if (looksLikeCommand && !values.command) {
      // If directory is set but command is not, and name looks like a command,
      // treat name as the command and generate an auto-name
      const autoName = generateCommandBasedProcessName(name);
      await handleRun({
        action: "run",
        name: autoName,
        command: name,
        directory: (values.directory as string | undefined) || process.cwd(),
        configPath: (values["no-config"] as boolean | undefined)
          ? ""
          : (values.config as string | undefined),
        force: values.force as boolean | undefined,
        fetch: values.fetch as boolean | undefined,
        logsDir: values["logs-dir"] as string | undefined,
        remoteName: "",
        dbPath: values.db as string | undefined,
        stdout: values.stdout as string | undefined,
        stderr: (values.stderr as string) || undefined,
        ...serviceFlags(values),
      });
    } else {
      await handleRun({
        action: "run",
        name: name,
        command: values.command as string | undefined,
        directory: values.directory as string | undefined,
        configPath: (values["no-config"] as boolean | undefined)
          ? ""
          : (values.config as string | undefined),
        force: values.force as boolean | undefined,
        fetch: values.fetch as boolean | undefined,
        logsDir: values["logs-dir"] as string | undefined,
        remoteName: "",
        dbPath: values.db as string | undefined,
        stdout: values.stdout as string | undefined,
        stderr: (values.stderr as string) || undefined,
        ...serviceFlags(values),
      });
    }
  } else {
    if (values.command) {
      error("Process name is required.");
    }
    await showAll({
      json: (values.json as boolean | undefined) || wantsJsonFull,
      jsonFull: wantsJsonFull,
      filter: values.filter as string | undefined,
    });
  }
}

run().catch((err) => {
  // BgrunError was already printed by error() — just exit
  // For unexpected errors, print and exit
  if (err.name !== "BgrunError") {
    console.error(err);
  }
  process.exit(1);
});